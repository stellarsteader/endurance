/**
 * Compaction, one way for every chat, with or without a project. Nothing is done while a model writes: the window
 * is checked right before each call (before the first, between a task's calls, before an answer cut at the window
 * goes on), and a request is made smaller when it crosses the compaction start. Sizes are the
 * runtime's own counts where there are any (budget.measuredTokens, lib/message-tokens) and estimates otherwise.
 *
 * Two things are summarized, oldest first, by the chosen summary model or the chat model:
 * - the conversation before this request (compactHistory): everything before the message being answered. The
 *   summary is stored on the reply, so later requests reuse it instead of summarizing again;
 * - a task's own steps (compactSteps), when its tool calls and results fill the window. The summary rides on the
 *   request's last user message for the rest of the task.
 * The user's own messages are kept as written beside the summary, newest first, within a share of the window, as
 * Codex keeps recent user messages; older ones are left to the summary (decision log, 2026-10-25 05:30).
 *
 * A summary call reads as much as the model's window leaves beside the output kept free, the instructions and the
 * summary so far, cut only between messages, and a message too long for one call between paragraphs or lines. Each
 * piece is folded into the summary so far. A piece the runtime refuses is retried in smaller pieces in order.
 */
import type { UIMessageStreamWriter } from "ai";
import { request as makeRequest } from "./vendor/llm/llm";
import { Message, type ContentPart, type LLMEvent } from "./vendor/llm/schema";
import type { AppUIMessage, CompactionData } from "../lib/types";
import { decisionTimeline, isApprovalPart } from "../lib/approval-checkpoint";
import { isQuestionPart } from "../lib/questions";
import { formatTodos, type TodoList } from "../lib/todos";
import { countedMessageTokens } from "../lib/message-tokens";
import { applyStored, estimateText, estimateTokens, textOf } from "../lib/token-estimate";
import { capsFor, guardedStream, type CallInfo } from "./guarded";
import { budgetFor, charsFor, measuredTokens, requestTokens, RESULT_PREFIX, type Budget } from "./budget";
import { layer, modelFor, thinkingOff, type ChatRequest } from "./chat";
import { measure, withLiveWindow } from "./profile/models";
import { failureKind } from "./failure";
import { resolveCompactionStart, shouldCompact, type ResolvedCompactionStart } from "../lib/compaction-settings";
import { compactionPrompt as PROMPT } from "../lib/compaction-instructions";
import { withBody } from "./output";
import { tuned } from "./sampling";
import { thinkingRequest } from "./thinking";
import { appNote, quoteTags } from "./app-note";
import { inlineDecisionHistory, noteChars } from "./earlier";

export { applyStored, estimateTokens };

/** The summary's size, as a share of the window: it is sent with every later request. */
const SUMMARY = 1 / 8;
/** The user's own messages kept as written beside a summary, as a share of the window (decision log, 2026-10-25 05:30). */
const USER_SHARE = 0.1;
/** A window assumed for /compact when the runtime reports none, as small local models load by default. */
const UNKNOWN_WINDOW = 4096;

type FinishUsage = Extract<LLMEvent, { type: "finish" }>["usage"];

/**
 * The summary as the message before the newest one, marked where it starts and ends. Framed as background: a model
 * that takes the summary's open items for the request resumes old work instead of answering, and one that reads it as
 * a closed transcript may stop calling tools (Hermes Agent saw both). The end mark matters because the summary and the
 * newest message often go as one message (a chat template takes no two user messages in a row), and without it the
 * earlier requests the summary keeps read as part of the new one.
 */
export function summaryMessage(summary: string, tools = false) {
  return Message.user(
    appNote(
      [
        `Summary of the earlier conversation, which is no longer shown in full. It is background, not a new request.${tools ? " Your tools work as before." : ""}`,
        "",
        summary,
        "",
        "End of the summary. The user's new message comes after this note: reply to it, and take up work the summary lists only when that message asks for it.",
      ].join("\n")
    )
  );
}

/** The runtime's counts of the conversation's messages put on the messages sent for them, by ID. */
export function carryCounts(sent: readonly Message[], messages: readonly AppUIMessage[]) {
  const counts = countedMessageTokens(messages);
  for (const message of sent) {
    const tokens = message.id ? counts.get(message.id) : undefined;
    if (tokens !== undefined) measuredTokens.set(message, tokens);
  }
}

interface SummaryOptions {
  body: ChatRequest;
  signal: AbortSignal;
  /** The chat model's plan, also used for the size of the ledger that the chat receives. */
  budget: Budget;
  ratio: number;
  thinks: boolean;
  /** The chat model was asked to stop thinking after a loop. */
  forceThinkingOff?: boolean;
  onUsage?: (usage: FinishUsage, call: CallInfo) => void;
  focus?: string;
}

interface Options extends SummaryOptions {
  messages: AppUIMessage[];
  /** An interrupted reply can carry the stored summary and is sent separately as the continuation's prefix. */
  stored?: ReturnType<typeof applyStored>;
  /** Estimated tokens the request adds besides the conversation: system prompt, tool definitions, run steps. */
  system: number;
  start: ResolvedCompactionStart;
  /** Input after lowering to the model protocol, when already measured. */
  input?: number;
  /** Receives the `data-compaction` part; a forced compaction returns it instead. */
  writer?: UIMessageStreamWriter<AppUIMessage>;
  /** Summarize now, as /compact asks, even when the history still fits. */
  force?: boolean;
}

/** Why a history was left as it was: too little to summarize, small enough, or the summary was unusable. */
export type CompactSkip = "short" | "fits" | "failed";

// ------------------------------------------------------------------ the ledger

/** Where the app's own record starts in a stored summary; the model's summary is what comes before it. */
const LEDGER = "\n\n[Kept by the app as written, not summarized]";
/** Heads the user's earlier messages; "The user wrote:" in summaries stored before it, still read back. */
const SAID = "The user's earlier messages, as written (each was answered at the time):";

interface Ledger {
  said: string[];
  changed: string[];
}

function ledgerText(ledger: Ledger) {
  const sections = [
    ledger.said.length ? `${SAID}\n${ledger.said.map((line) => `- ${line.replace(/\n/g, "\n  ")}`).join("\n")}` : "",
    ledger.changed.length ? `Files changed:\n${ledger.changed.map((line) => `- ${line}`).join("\n")}` : "",
  ].filter(Boolean);
  // A blank line between the lists, or markdown reads the next heading as part of the last item.
  return sections.length ? `${LEDGER}\n${sections.join("\n\n")}` : "";
}

/** A stored summary split back into the model's part and the app's ledger, which is carried on by the app, not the model. */
function splitSummary(text: string | undefined): { prose: string; ledger: Ledger } {
  const ledger: Ledger = { said: [], changed: [] };
  if (!text) return { prose: "", ledger };
  const at = text.indexOf(LEDGER);
  if (at < 0) return { prose: text, ledger };
  let section: keyof Ledger | undefined;
  for (const line of text.slice(at + LEDGER.length).split("\n")) {
    if (line === SAID || line === "The user wrote:") section = "said";
    else if (line === "Files changed:") section = "changed";
    else if (section && line.startsWith("- ")) ledger[section].push(line.slice(2));
    else if (section === "said" && line.startsWith("  ") && ledger.said.length) ledger.said[ledger.said.length - 1] += `\n${line.slice(2)}`;
  }
  return { prose: text.slice(0, at), ledger };
}

/** The user's messages kept as written, newest first within the share of the window, back in their order. */
function keepSaid(said: { text: string; tokens: number }[], window: number) {
  const kept: string[] = [];
  let room = Math.floor(window * USER_SHARE);
  for (let at = said.length - 1; at >= 0 && said[at].tokens <= room; at--) {
    kept.unshift(said[at].text);
    room -= said[at].tokens;
  }
  return kept;
}

/** A tool call in a line: its name and the argument that says what it worked on. */
function callLine(name: string, input: unknown) {
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const target = [args.path, args.paths, args.command, args.url, args.query, args.pattern, args.skill]
    .map((value) => (Array.isArray(value) ? value.join(", ") : value))
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return target ? `${name} ${target}` : name;
}

// ------------------------------------------------------------------ summarizing

/** Cuts at a paragraph or line break in the latter half when possible. */
function splitAt(text: string, size: number): [string, string] | undefined {
  const head = text.slice(0, size);
  const at = head.lastIndexOf("\n") + 1;
  let cut = at > size / 2 ? at : size;
  // Do not split a Unicode character between its two UTF-16 code units.
  if (/[\uD800-\uDBFF]$/.test(text.slice(0, cut)) && /^[\uDC00-\uDFFF]/.test(text.slice(cut))) cut--;
  return cut > 0 && cut < text.length ? [text.slice(0, cut), text.slice(cut)] : undefined;
}

/** Finds the longest prefix that fits; an unsplittable character fails the summary. */
function splitToFit(text: string, free: number, cost: (text: string) => number) {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (cost(text.slice(0, middle)) <= free) low = middle;
    else high = middle - 1;
  }
  return splitAt(text, low);
}

async function summarize(items: string[], previous: string, call: SummaryOptions) {
  if (!items.length) return undefined;
  const target = call.body.summaryModel;
  if (target?.connection && target.runtimeModelId) {
    try {
      const body = await withLiveWindow({
        ...target,
        approval: call.body.approval,
        webSearch: false,
        messages: [],
        compaction: call.body.compaction,
      });
      const thinks = Boolean(body.reasoningSupported) && !thinkingOff(body);
      const { budget, ratio } = await measure(body, "", [], thinks, { track: false });
      return await foldSummary(items, previous, { ...call, body, thinks, budget, ratio, forceThinkingOff: false });
    } catch (error) {
      if (call.signal.aborted || failureKind(error) !== "missing") throw error;
    }
  }
  const { budget, ratio } = await measure(call.body, "", [], call.thinks, { track: false });
  return foldSummary(items, previous, { ...call, budget, ratio });
}

/** Folds as many projected text items as fit into each summary call. */
async function foldSummary(items: string[], previous: string, call: SummaryOptions) {
  const { body, budget, ratio, signal, thinks } = call;
  const window = budget.window || UNKNOWN_WINDOW;
  const room = budget.window ? budget.reserve : window - resolveCompactionStart({
    window, model: body, reserve: budgetFor(window, undefined, thinks).reserve, auto: false,
  }).hardCeiling!;
  const length = Math.min(room, Math.floor(window * SUMMARY));
  if (!length) return undefined;
  // Thinking takes what the summary leaves of the output.
  const caps = thinks && room > length ? { reasoning: room - length, text: length, total: room } : { ...capsFor(room), text: length };
  const words = Math.max(60, Math.floor(length * 0.6));
  const instructions = body.compaction?.instructions;
  const prompt = PROMPT(words, typeof instructions === "string" ? instructions : undefined, call.focus);
  const thinking = await thinkingRequest(body, thinks, call.forceThinkingOff);
  const sent = tuned(body, thinks, { maxTokens: room });
  const model = modelFor(body);
  const cost = (text: string) => Math.ceil(estimateText(`${text}\n\n`) * ratio);
  const queue = [...items];
  let summary = previous;
  while (queue.length) {
    const prefix = `${summary ? `Earlier summary:\n${summary}\n\n` : ""}Conversation:\n`;
    const free = window - room - requestTokens(prompt, [Message.user(prefix)], ratio);
    if (cost(queue[0]) > free) {
      const parts = splitToFit(queue[0], free, cost);
      if (!parts) return undefined;
      queue.splice(0, 1, ...parts);
    }
    const piece: string[] = [];
    let used = 0;
    while (queue.length && used + cost(queue[0]) <= free) {
      used += cost(queue[0]);
      piece.push(queue.shift()!);
    }
    let response: Awaited<ReturnType<typeof guardedStream>> | undefined;
    while (!response) {
      try {
        response = await guardedStream({
          input: makeRequest(
            withBody(
              {
                model,
                system: prompt,
                messages: [Message.user(prefix + piece.join("\n\n"))],
                ...thinking,
                ...(sent.generation ? { generation: sent.generation } : {}),
              },
              sent.body
            )
          ),
          layer,
          connection: body.connection,
          signal,
          caps,
          onUsage: call.onUsage,
        });
      } catch (error) {
        if (signal.aborted || failureKind(error) !== "overflow") throw error;
        // Retry the oldest prefix and return all of the remainder to the front of the queue.
        if (piece.length > 1) queue.unshift(...piece.splice(Math.ceil(piece.length / 2)));
        else {
          const parts = splitAt(piece[0], Math.floor(piece[0].length / 2));
          if (!parts) return undefined;
          piece[0] = parts[0];
          queue.unshift(parts[1]);
        }
      }
    }
    const next = response.stopped ? "" : response.text.trim();
    if (!next) return undefined;
    summary = next;
  }
  return summary;
}

// ------------------------------------------------------------------ the conversation before the request

/** A message as the summary reads it: its text, and the tools a reply used, which later requests no longer carry. */
function conversationLine(message: AppUIMessage) {
  const used: string[] = [];
  const { parts, inline } = decisionTimeline(message.parts);
  const text = parts.flatMap((part) => {
    if (part.type === "text") return [part.text];
    if (isApprovalPart(part) && inline.has(part.toolCallId)) {
      const note = inlineDecisionHistory(part, noteChars(undefined));
      if (note) return [note];
      return isQuestionPart(part) ? [] : [`[Used ${callLine(part.toolName, part.input)}]`];
    }
    if (part.type === "dynamic-tool") used.push(`[Used ${callLine(part.toolName, part.input)}]`);
    return [];
  }).filter(Boolean).concat(used).join("\n");
  return `${message.role === "user" ? "User" : "Assistant"}: ${text}`;
}

/** Files a reply changed, by the paths of its edits. */
const changedIn = (messages: readonly AppUIMessage[]) =>
  messages.flatMap((message) =>
    message.parts.flatMap((part) => {
      if (part.type !== "dynamic-tool" || part.toolName !== "edit_file") return [];
      const target = part.input && typeof part.input === "object" ? (part.input as Record<string, unknown>).path : undefined;
      return typeof target === "string" ? [target] : [];
    })
  );

/**
 * Returns the history to send: the stored or new summary, then the message being answered and what follows it.
 * `data` is set when a new summary was made, and `skipped` says why not otherwise.
 */
export async function compactHistory({ messages, stored = applyStored(messages), system, start, input, writer, force, ...call }: Options): Promise<{
  summary?: string;
  rest: AppUIMessage[];
  data?: CompactionData;
  skipped?: CompactSkip;
}> {
  const { budget, ratio } = call;
  const counts = countedMessageTokens(messages);
  const tokens = (message: AppUIMessage) => counts.get(message.id) ?? Math.ceil(estimateTokens(message) * ratio);
  const limit = budget.window;
  const size = (list: AppUIMessage[]) => list.reduce((total, message) => total + tokens(message), 0);
  const summaryTokens = stored.summary ? Math.ceil(estimateText(stored.summary) * ratio) : 0;
  const total = Math.ceil(system * ratio) + summaryTokens + size(stored.rest);
  const unchanged = (skipped: CompactSkip) => ({ summary: stored.summary, rest: stored.rest, skipped });
  if (stored.rest.length < 3) return unchanged("short");
  if (!force && !shouldCompact(input ?? total, start)) return unchanged("fits");

  // Everything before the message being answered is summarized; that message and what follows stay word for word.
  const latest = stored.rest.findLastIndex((message) => message.role === "user");
  const kept = stored.rest.length - (latest >= 0 ? latest : stored.rest.length - 1);
  const older = stored.rest.slice(0, stored.rest.length - kept);
  if (!older.length) return unchanged("short");

  const earlier = splitSummary(stored.summary);
  const prose = await summarize(older.map(conversationLine), earlier.prose, call);
  if (!prose) return unchanged("failed");
  const said = [
    ...earlier.ledger.said,
    ...older.filter((message) => message.role === "user").map(textOf),
  ].filter((text) => text.trim()).map((text) => ({ text, tokens: Math.ceil(estimateText(text) * ratio) }));
  const ledger: Ledger = { said: keepSaid(said, limit || UNKNOWN_WINDOW), changed: [...new Set([...earlier.ledger.changed, ...changedIn(older)])] };
  const summary = `${prose}${ledgerText(ledger)}`;
  const rest = stored.rest.slice(stored.rest.length - kept);
  const after = Math.ceil(system * ratio) + Math.ceil(estimateText(summary) * ratio) + size(rest);
  // A summary that leaves the request as large as it was would only be made again on the next request.
  if (!force && after >= total) return unchanged("failed");
  const data: CompactionData = { summary, compacted: older.length, before: total, after, limit, upTo: older.at(-1)!.id };
  writer?.write({ type: "data-compaction", id: `compaction-${data.upTo}`, data });
  return { summary, rest, data };
}

// ------------------------------------------------------------------ a task's own steps

/** How a summary of a task's steps starts, in the request's last user message, so a later one can find and replace it. */
const STEPS_NOTE = "<app-note>\nYour earlier steps in this task were summarized to make room in the context window.";
const STEPS_END = "\n</app-note>";

const partText = (part: ContentPart) => {
  if (part.type === "text") return part.text;
  if (part.type === "tool-call") return `Called ${callLine(part.name, part.input)}`;
  if (part.type === "tool-result") return `Result of ${part.name}:\n${part.result.type === "text" ? String(part.result.value) : JSON.stringify(part.result.value)}`;
  return "";
};

/** A step's message as the summary reads it. Thinking is left out: it is not what the next call needs. */
function stepLine(message: Message) {
  const text = message.content.map(partText).filter(Boolean).join("\n");
  if (!text) return "";
  if (message.role === "assistant") return `Assistant: ${text}`;
  if (message.role === "tool") return text;
  return text.startsWith(RESULT_PREFIX) ? text : `User: ${text}`;
}

/** What the user wrote in a task's steps: the answers they gave to its questions and plans. */
const answersIn = (steps: Message[]) =>
  steps.flatMap((message) =>
    message.content.flatMap((part) =>
      part.type === "tool-result" && (part.name === "ask_user" || part.name === "propose_plan")
        ? [part.result.type === "text" ? String(part.result.value) : JSON.stringify(part.result.value)]
        : []
    )
  );

const isStepsSummary = (part: Message["content"][number]) => part.type === "text" && part.text.startsWith(STEPS_NOTE);

export function stepsSummaryText(message?: Message) {
  const part = message?.content.find(isStepsSummary);
  return part?.type === "text" ? part.text : undefined;
}

/** The summary note and the message it was taken out of, when the request's last user message carries one. */
function stepsNoteOf(message: Message | undefined) {
  if (message?.role !== "user") return undefined;
  const index = message.content.findIndex(isStepsSummary);
  if (index < 0) return undefined;
  const part = message.content[index];
  const text = part.type === "text" ? part.text.slice(STEPS_NOTE.length).replace(/^ Summary:\n/, "").replace(STEPS_END, "") : "";
  return { text, without: Message.make({ ...message, content: message.content.filter((_, at) => at !== index) }) };
}

interface StepsOptions extends SummaryOptions {
  history: Message[];
  /** Messages before this index are the conversation; the steps follow. */
  from: number;
  /** Files the task changed, kept in the ledger. */
  written: string[];
  /** What the app puts back after the summary: the current state of changed files, the plan and the to-do list. */
  state?: string;
}

/**
 * Summarizes a task's steps so far, as Codex summarizes everything but the user's messages: the request's last user
 * message carries the summary from then on. Returns the new history, or undefined when there were no steps or the
 * summary failed.
 */
export async function compactSteps({ history, from, written, state, ...call }: StepsOptions): Promise<Message[] | undefined> {
  const steps = history.slice(from);
  if (!steps.some((message) => message.role === "assistant")) return undefined;
  const { budget, ratio } = call;
  const prefix = history.slice(0, from);
  const carried = stepsNoteOf(prefix.at(-1));
  const earlier = splitSummary(carried?.text);
  const prose = await summarize(steps.map(stepLine).filter(Boolean), earlier.prose, call);
  if (!prose) return undefined;
  const said = [...earlier.ledger.said, ...answersIn(steps)].map((text) => ({ text, tokens: Math.ceil(estimateText(text) * ratio) }));
  const ledger: Ledger = { said: keepSaid(said, budget.window || UNKNOWN_WINDOW), changed: [...new Set([...earlier.ledger.changed, ...written])] };
  const note = `${STEPS_NOTE} Summary:\n${prose}${ledgerText(ledger)}${state ? `\n\n${state}` : ""}${STEPS_END}`;
  const last = carried?.without ?? prefix.at(-1);
  // Riding on the last user message keeps the roles in turn, as chat templates expect.
  return last?.role === "user" ? [...prefix.slice(0, -1), Message.make({ ...last, content: [...last.content, Message.text(note)] })] : [...prefix, Message.user(note)];
}

// ------------------------------------------------------------------ what is put back

/** Recently changed files put back after a summary, and each one's share of the window, as claude-code does (5 files, 5K of 200K). */
const FILES_BACK = 5;
const FILE_SHARE = 5000 / 200_000;

export interface State {
  /** Changed files, newest last. */
  changed: string[];
  /** The file's text from its start, at most `chars` characters, and whether more of it was left out. */
  read: (path: string, chars: number) => Promise<{ content: string; truncated: boolean; lines: number } | undefined>;
  plan?: string;
  todos?: TodoList;
  contextWindow?: number;
  ratio?: number;
}

/**
 * What the app puts back with a summary, so the model goes on from the current state rather than from memory: the
 * approved plan, the to-do list and the recently changed files as they are now.
 */
export async function stateNote({ changed, read, plan, todos, contextWindow, ratio = 1 }: State) {
  const window = contextWindow ?? UNKNOWN_WINDOW;
  const chars = charsFor(window * FILE_SHARE, ratio);
  const files = [...new Set([...changed].reverse())].slice(0, FILES_BACK);
  const shown: string[] = [];
  for (const file of files) {
    const text = await read(file, chars).catch(() => undefined);
    if (!text) continue;
    shown.push(`${file}${text.truncated ? ` (its start; ${text.lines} lines in all)` : ""}:\n${text.content}`);
  }
  const sections = [
    plan ? `The approved plan:\n${plan}` : "",
    todos ? quoteTags(formatTodos(todos)) : "",
    shown.length ? `Recently changed files as they are now:\n\n${shown.join("\n\n")}` : "",
  ].filter(Boolean);
  return sections.length ? `The current state, put back by the app after the summary:\n${sections.join("\n\n")}` : "";
}

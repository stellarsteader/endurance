import { isQuestionPart, questionRecord, type QuestionPart } from "../lib/questions";
import { decisionTimeline, type ApprovalPart } from "../lib/approval-checkpoint";
/**
 * What earlier replies did, read back from the parts the chat keeps. The conversation sent to the model holds each
 * reply's text only, not its tool calls and results, so without this a model would not know on the next message
 * which files it changed, what it ran, which plan was approved or where its to-do list stood. Shared by the chat and
 * the agent; pure, so a note comes out the same on every request and the prompt before it stays cached.
 */
import { charsFor } from "./budget";
import { appNote, quoteTags } from "./app-note";
import { Message } from "./vendor/llm/schema";
import { LEAST_TODOS, todoState } from "../lib/todos";
import { approvedPlan, planKey, todosMatchPlan, type PlanContent, type PlanRevision } from "../lib/plans";
import type { AppUIMessage } from "../lib/types";

/**
 * A note's share of the window. Every reply leaves one and they stay until the conversation is summarized, so the
 * share is small; within it a note says what matters most first (./replyNote). The floor still names a few files
 * in a small window; the ceiling keeps a large window from carrying a long list in every later message, as Hermes
 * Agent bounds its window shares.
 */
const NOTE_SHARE = 1 / 50;
const LEAST_NOTE = 400;
const MOST_NOTE = 3000;
/** The window assumed when none is known, as compaction assumes it. */
const UNKNOWN_WINDOW = 4096;

/** Characters one reply's note may take in a request to a window of `window` tokens. */
export const noteChars = (window: number | undefined, ratio = 1) =>
  Math.min(MOST_NOTE, Math.max(LEAST_NOTE, charsFor((window || UNKNOWN_WINDOW) * NOTE_SHARE, ratio)));

/** As many of `items` as fit in `room` characters, newest kept, then how many were left out. */
function fitList(items: string[], room: number, separator: string) {
  const whole = items.join(separator);
  if (whole.length <= room) return whole;
  // Room is kept for saying how many were left out.
  const limit = room - `${separator}and ${items.length} more`.length;
  const kept: string[] = [];
  let used = 0;
  for (const item of [...items].reverse()) {
    if (used + item.length + separator.length > limit) break;
    kept.unshift(item);
    used += item.length + separator.length;
  }
  const left = items.length - kept.length;
  return kept.join(separator) + (left ? `${kept.length ? separator : ""}and ${left} more` : "");
}

const HEADER = "What your previous reply did:";
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length)}…` : text);

function questionHistoryLines(part: QuestionPart) {
  if (part.state !== "output-available") return [];
  const output = record(part.output);
  if (!("answer" in output || Array.isArray(output.answers) || output.skipped)) return [];
  return questionRecord(part).map(({ question, answer }) => {
    const given = answer ? [...answer.labels, answer.text, ...answer.files.map((file) => `Attached ${file.filename ?? "a file"}`)].filter(Boolean).join("\n") : "";
    return `${clip(question, 300)} — ${given ? `they answered: ${clip(given, 600)}` : "they skipped it"}`;
  });
}

/** A plan as text, for what a summary or a note puts back. */
export const planText = (plan: PlanContent) =>
  quoteTags([plan.title, plan.summary, ...plan.steps.map((step, index) => `${index + 1}. ${step.title}${step.detail ? `: ${step.detail}` : ""}`)].filter(Boolean).join("\n"));

const approvedPlanNote = (plan: PlanRevision) =>
  `It worked to a plan the user approved; take it up again only if the new message asks:\n${planText(plan)}`;

function commandHistory(part: Extract<AppUIMessage["parts"][number], { type: "dynamic-tool" }>) {
  const input = record(part.input);
  const output = record(part.output);
  if (part.toolName !== "run_shell" || typeof input.command !== "string" || !("exitCode" in output || output.timedOut)) return;
  const end = output.timedOut ? "timed out" : typeof output.exitCode === "number" ? `exit code ${output.exitCode}` : "stopped";
  return `\`${clip(input.command.replace(/\s+/g, " "), 160)}\` (${end})`;
}

export function inlineDecisionHistory(part: ApprovalPart, chars: number, latestPlan = true) {
  if (isQuestionPart(part)) {
    const lines = questionHistoryLines(part);
    return lines.length ? `Asked the user: ${fitList(lines, chars - 16, "; ")}` : undefined;
  }
  const command = commandHistory(part);
  if (command) return clip(`Commands run: ${command}.`, chars);
  const plan = latestPlan && approvedPlan(part);
  if (plan) return clip(approvedPlanNote(plan), chars);
}

export const continuingPlanNote = (plan: PlanRevision) =>
  `The user approved this plan (revision ${plan.revision}). Continue its remaining steps when the user asks.
${planText(plan)}`;

export function addTodoNote(messages: Message[], note: string) {
  const at = messages.findLastIndex((message) => message.role === "user");
  if (note && at >= 0) {
    const text = appNote(note);
    const message = messages[at];
    messages[at] = Message.make({ ...message, content: [...message.content, Message.text(text)] });
    return text;
  }
}

export const todoDismissalNote = (ids: string[]) => ids.length ? "The user closed the to-do list." : "";

export function earlierState(messages: AppUIMessage[]) {
  const changed: string[] = [];
  const completed = new Set<string>();
  let latest: { plan: PlanRevision; legacy: boolean; interrupted: boolean } | undefined;
  for (const message of messages)
    for (const part of message.parts) {
      if (part.type === "data-child-results") changed.push(...part.data.flatMap(({ written }) => written));
      if (message.role !== "assistant") continue;
      if (part.type === "data-plan-completed") completed.add(planKey(part.data));
      if (part.type !== "dynamic-tool") continue;
      const path = record(part.input).path;
      if (part.toolName === "edit_file" && typeof path === "string") changed.push(path);
      const plan = approvedPlan(part);
      if (plan) latest = { plan, legacy: typeof record(part.input).planId !== "string", interrupted: Boolean(message.metadata?.interrupted) };
    }
  const todos = todoState(messages);
  const plan = latest?.plan;
  const tracked = plan && todos.planLists.has(planKey(plan));
  let activePlan: PlanRevision | undefined;
  if (plan && latest && plan.steps.length && !completed.has(planKey(plan))) {
    if (tracked ? todosMatchPlan(plan, todos.active) : !latest.legacy || latest.interrupted) activePlan = plan;
  }
  const needsPlanTodos = activePlan && !tracked && activePlan.steps.length >= LEAST_TODOS;
  return { changed, plan: plan && planText(plan), activePlan, needsPlanTodos, todos: todos.active, dismissals: todos.dismissals };
}

/**
 * One reply's actions as a short note for the message that follows it: questions asked and answered, the plan
 * approved, files changed, commands run and how they ended — in that order, within `chars` (noteChars), the latest of
 * each list kept when it does not all fit. Names only, never file contents; undefined for a reply that did none of
 * these. Its to-do list is left out: it was that request's, and the approved plan says what was meant to be done.
 */
export function replyNote(reply: AppUIMessage, chars = noteChars(undefined)): string | undefined {
  const { parts, inline } = decisionTimeline(reply.parts);
  const changed = new Map<string, boolean>();
  const commands: string[] = [];
  const questions: string[] = [];
  let plan: PlanRevision | undefined;
  for (const part of parts) {
    if (part.type !== "dynamic-tool") continue;
    const input = record(part.input);
    const output = "output" in part ? record(part.output) : {};
    if (part.toolName === "edit_file" && typeof input.path === "string") changed.set(input.path, output.deleted === true);
    // Only a command that ran has an exit code (or a time-out); one denied or still waiting did nothing.
    const embedded = inline.has(part.toolCallId);
    const command = !embedded && commandHistory(part);
    if (command) commands.push(command);
    if (isQuestionPart(part) && !embedded) {
      questions.push(...questionHistoryLines(part));
    }
    const proposal = approvedPlan(part);
    if (proposal) plan = embedded ? undefined : proposal;
  }
  const files = [...changed].map(([path, deleted]) => (deleted ? `${path} (deleted)` : path));
  const lines: string[] = [];
  // The app-note tag around it counts too.
  let room = chars - HEADER.length - appNote("\n").length;
  // Each line takes its own length and the line break before it.
  const add = (line: string) => {
    const space = room - 1;
    if (!line || space <= 1) return;
    const fitted = line.length <= space ? line : `${line.slice(0, space - 1)}…`;
    lines.push(fitted);
    room -= fitted.length + 1;
  };
  // What the person said comes first; then what was agreed and where it stands; then what was done.
  if (questions.length) add(`Asked the user: ${fitList(questions, room - 16, "; ")}`);
  // Framed as what happened, not what to do: written as "approved this plan", a model took an unrelated message as
  // the next step of it.
  if (plan) add(approvedPlanNote(plan));
  if (files.length) add(`Files changed: ${fitList(files, room - 16, ", ")}.`);
  if (commands.length) add(`Commands run: ${fitList(commands, room - 16, "; ")}.`);
  return lines.length ? appNote(`${HEADER}\n${lines.join("\n")}`) : undefined;
}

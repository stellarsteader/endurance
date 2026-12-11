/**
 * Continuing an answer the window cut off, in the same answer. Output stops only at the window (./output), so
 * an answer that ends with `length` filled it. Room is made the usual way (older tool results cleared, older
 * turns summarized, each at most once per request), then the answer so far goes back as the last assistant
 * message, which the runtime continues instead of starting a new turn, and what comes back is appended to the
 * same answer on screen.
 *
 * - Only runtimes known to continue a trailing assistant message are asked: Ollama's /api/chat and llama.cpp
 *   do it by default, vLLM and SGLang with continue_final_message. Elsewhere the answer stays cut, with a note
 *   and the Continue button, which asks in a new message.
 * - The answer's thinking is not sent back, which frees its room, and the continuation is asked without
 *   thinking, so it goes on writing instead of starting to deliberate again.
 * - A model often repeats the last words it was given; that overlap is cut before it is shown.
 * - It ends when there is too little room to go on, a round adds almost nothing, the loop guard stops it, or
 *   after MAX_ROUNDS rounds.
 */
import { abilitiesOf } from "../model-server/abilities";
import type { FinishReason } from "ai";
import { request as makeRequest } from "./vendor/llm/llm";
import { Message, type LLMEvent } from "./vendor/llm/schema";
import { layer, modelFor, type ChatRequest } from "./chat";
import type { CallInfo } from "./guarded";
import { streamMeasured } from "./context-stream";
import type { UIMessageStreamWriter } from "ai";
import type { AppUIMessage } from "../lib/types";
import type { SystemParts } from "./breakdown";
import type { Stopped } from "./loop-guard";
import { outputPlan, withBody } from "./output";
import { tuned } from "./sampling";
import { thinkingRequest } from "./thinking";
import { measure, recheckWindow, windowFromError } from "./profile/models";
import { estimateText } from "../lib/token-estimate";
import type { RuntimeId } from "../lib/models";
import { failureKind, requireContextFit, CompactionRequired } from "./failure";
import { messageTokens } from "./budget";

type FinishUsage = Extract<LLMEvent, { type: "finish" }>["usage"];

export const continues = (runtime: RuntimeId, managed?: boolean) => Boolean(abilitiesOf(runtime, managed).continuation);

/** Rounds one answer may be continued. */
const MAX_ROUNDS = 4;
/** A round that adds fewer tokens than this ends it: the model has nothing more, or no room to say it. */
const LEAST_ROUND = 16;
/** Text held back at the start of a round, to cut what repeats the answer's end. */
const HOLD = 200;
/** A shorter repeat may be the text itself; it is kept. */
const LEAST_OVERLAP = 12;

/** How many characters at the start of `next` repeat the end of `previous`. */
export function overlap(previous: string, next: string) {
  for (let size = Math.min(previous.length, next.length, HOLD); size >= LEAST_OVERLAP; size--) if (previous.endsWith(next.slice(0, size))) return size;
  return 0;
}

/** The room a round needs: an eighth of the window, as the output reserve at its least. */
const roomNeeded = (window: number) => Math.max(256, Math.floor(window / 8));

export interface ContinueOptions {
  body: ChatRequest;
  system: string;
  /** The conversation the answer replies to. */
  messages: Message[];
  /** The answer so far, as shown. */
  answer: string;
  signal: AbortSignal;
  writer?: UIMessageStreamWriter<AppUIMessage>;
  contextParts?: SystemParts;
  contextFrom?: number;
  contextSummary?: Message;
  onText: (delta: string) => void;
  onAssistantOutput?: () => void;
  onResponse?: () => void;
  onUsage?: (usage: FinishUsage, call?: CallInfo) => void;
  /** Frees room for an answer of this many tokens: the conversation to send now, or undefined to keep it. */
  makeRoom: (answerTokens: number, plan: Awaited<ReturnType<typeof measure>>) => Promise<Message[] | undefined>;
  onRefit?: (fit: Awaited<ReturnType<typeof recheckWindow>>) => void;
}

export interface ContinueEnd {
  finishReason: FinishReason;
  stopped?: Stopped;
  /** The answer still ends at the window: it could not go on, or ran out of rounds. */
  full?: boolean;
}

export async function continueAnswer(options: ContinueOptions): Promise<ContinueEnd> {
  const { system, signal } = options;
  let { body } = options;
  const continuation = abilitiesOf(body.runtime, body.connection.managed).continuation;
  if (!continuation) return { finishReason: "length", full: true };
  const fields = continuation === "explicit" ? { continue_final_message: true, add_generation_prompt: false } : {};
  let answer = options.answer;
  let messages = options.messages;
  let refitted = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const ending = Message.assistant(answer);
    let sent = [...messages, ending];
    const thinking = await thinkingRequest(body, false);
    const measureSent = () => measure(body, system, sent, false, {
      request: makeRequest(withBody({ model: modelFor(body), system, messages: sent, ...thinking }, fields)),
      signal, parts: options.contextParts, from: options.contextFrom, summary: options.contextSummary, response: ending,
    });
    let measured = await measureSent();
    const fitted = await options.makeRoom(Math.ceil(messageTokens(ending) * measured.ratio), measured);
    if (fitted) {
      messages = fitted;
      sent = [...messages, ending];
      measured = await measureSent();
    }
    requireContextFit(body.compaction?.auto, measured.budget, measured.input);
    const window = measured.budget.window;
    if (window && window - measured.input < roomNeeded(window)) return { finishReason: "length", full: true };
    const output = outputPlan(body.runtime, measured.budget, measured.input, measured.cap, false);
    // Continuing without thinking, so with the set for thinking off.
    const tuning = tuned(body, false, output);
    const input = makeRequest(
      withBody(
        {
          model: modelFor(body),
          system,
          messages: sent,
          ...thinking,
          ...(tuning.generation ? { generation: tuning.generation } : {}),
        },
        { ...tuning.body, ...fields }
      )
    );
    let held = "";
    let flushed = false;
    let added = "";
    const show = (text: string) => {
      if (!text) return;
      added += text;
      options.onText(text);
    };
    const flush = () => {
      if (flushed) return;
      flushed = true;
      show(held.slice(overlap(answer, held)));
    };
    const result = await streamMeasured(measured, {
      input,
      layer,
      connection: body.connection,
      signal,
      caps: output.caps,
      maxTokens: output.maxTokens,
      onAssistantOutput: options.onAssistantOutput,
      onResponse: options.onResponse,
      onUsage: options.onUsage,
      // Thinking asked off but sent anyway is not shown: it would split the answer it continues.
      onPart: (part, text) => {
        if (part !== "text") return;
        if (flushed) return show(text);
        held += text;
        if (held.length >= HOLD) flush();
      },
    }, { writer: options.writer, continued: () => {
      if (!signal.aborted) flush();
      return added;
    } }).catch(async (error: unknown) => {
      const named = windowFromError(error instanceof Error ? error.message : String(error));
      if (signal.aborted || (!named && failureKind(error) !== "overflow")) throw error;
      flush();
      if (named && !refitted) {
        answer += added;
        refitted = true;
        const fit = await recheckWindow(body, named);
        body = { ...body, contextWindow: fit.window };
        options.onRefit?.(fit);
        round--;
        return undefined;
      }
      if (body.compaction?.auto === false) throw new CompactionRequired();
      return null;
    });
    if (result === undefined) continue;
    flush();
    if (!result) return { finishReason: "length", full: true };
    answer += added;
    if (result.stopped) return { finishReason: "other", stopped: result.stopped };
    if (result.finishReason !== "length") return { finishReason: result.finishReason };
    if (estimateText(added) < LEAST_ROUND) return { finishReason: "length", full: true };
  }
  return { finishReason: "length", full: true };
}

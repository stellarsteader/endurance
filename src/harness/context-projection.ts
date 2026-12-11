import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { ContextCount } from "../lib/types";
import { estimateTextParts } from "../lib/token-estimate";
import { breakdownOf, type Breakdown, type SystemParts } from "./breakdown";
import { wholePrompt } from "./budget";
import type { ChatRequest } from "./chat";
import { countOnServer } from "./context-counter";
import { estimateRequest, imageTokens, learnCalibration, textTokens, tokensOfEstimate, validationEstimate } from "./context-calibration";
import { contextModelKey, learnedCalibration, measurementGeneration, rememberCalibration } from "./context-memory";
import { currentCall } from "./limit";
import * as OllamaChat from "./ollama-chat";
import * as OpenAIChat from "./vendor/llm/protocols/openai-chat";
import { LLMRequest, Message, type Usage } from "./vendor/llm/schema";

type WireMessage = {
  role: string;
  content?: string | null | readonly { type: string; text?: string; image_url?: { url: string } }[];
  images?: readonly string[];
  thinking?: string;
  reasoning?: string;
  reasoning_content?: string;
  tool_calls?: readonly unknown[];
};

export type WirePrompt = Record<string, unknown> & { messages: readonly WireMessage[] };

export async function lowerPrompt(runtime: ChatRequest["runtime"], input: LLMRequest): Promise<WirePrompt> {
  const lowered = await (runtime === "ollama"
    ? Effect.runPromise(OllamaChat.protocol.body.from(input))
    : Effect.runPromise(OpenAIChat.protocol.body.from(input)));
  return { ...lowered, ...input.http?.body };
}

export const estimatePrompt = (prompt: WirePrompt) =>
  tokensOfEstimate(estimateRequest(prompt.messages, prompt.tools, false));

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Boundary {
  model: string;
  generation?: symbol;
  signature: string;
  messages: string[];
  tokens: number;
  measuredAt: number;
  kind: "counter" | "usage";
  /** A repeated fit of this counted prompt can still learn from the previous boundary. */
  previous?: { length: number; tokens: number };
}

const anchors = new Map<string | symbol, Boundary>();

export function clearContextAnchors(model?: string) {
  for (const [chat, anchor] of anchors) if (model === undefined || anchor.model === model) anchors.delete(chat);
}

export const invalidateContext = (chat?: string | symbol) => { if (chat) anchors.delete(chat); };

interface ProjectOptions {
  window?: number;
  thinking: boolean;
  signal?: AbortSignal;
  parts?: SystemParts;
  from?: number;
  summary?: Message;
  response?: Message;
  track?: boolean | "read";
}

function scaledBreakdown(parts: Breakdown, tokens: number, reply = 0): Breakdown {
  const names = Object.keys(parts) as (keyof Breakdown)[];
  const estimated = names.reduce((total, name) => total + (parts[name] ?? 0), 0);
  const scaled: Breakdown = Object.fromEntries(names.map((name) => [name, estimated ? (parts[name] ?? 0) * tokens / estimated : 0]));
  if (reply > 0) scaled.reply = (scaled.reply ?? 0) + reply;
  return scaled;
}

export async function projectRequest(body: ChatRequest, input: LLMRequest, options: ProjectOptions) {
  const prompt = await lowerPrompt(body.runtime, input);
  const { window, thinking, signal } = options;
  const model = contextModelKey(body);
  const generation = measurementGeneration(model);
  const { messages: wire, tools } = prompt;
  const template = input.http?.body;
  // Codex tracks measured history separately from the estimated tail in codex-rs/core/src/context_manager/history.rs.
  const signature = digest([model, body.connection.version, body.connection.instance, window, thinking, prompt.think, prompt.reasoning_effort, prompt.response_format, prompt.format,
    wire.filter((item) => item.role === "system"), tools, template]);
  const messages = wire.map(digest);
  const call = currentCall();
  const chat = options.track === false ? undefined : call?.kind === "subagent" ? call.contextId : body.id;
  let anchor = chat ? anchors.get(chat) : undefined;
  if (anchor && (anchor.generation !== generation || anchor.signature !== signature ||
      anchor.messages.length > messages.length || !anchor.messages.every((hash, index) => hash === messages[index]))) {
    if (options.track !== "read") invalidateContext(chat);
    anchor = undefined;
  }

  const calibration = learnedCalibration(model) ?? {};
  const full = estimateRequest(wire, tools);
  const estimated = tokensOfEstimate(full);
  const validation = validationEstimate(full);
  const correctedText = (text: string) => {
    const { total, ...classes } = estimateTextParts(text);
    return textTokens({ ...classes, text: total }, calibration);
  };
  const pieces = breakdownOf(options.parts ?? { system: input.system.map((part) => part.text).join("\n") },
    tools ? correctedText(JSON.stringify(tools)) : 0, input.messages, options.from ?? input.messages.length, options.summary, options.response,
    { text: correctedText, images: imageTokens(full, calibration) });
  const previous = anchor?.kind === "counter" && anchor.messages.length === messages.length
    ? anchor.previous : anchor && { length: anchor.messages.length, tokens: anchor.tokens };
  const tail = previous && estimateRequest(wire.slice(previous.length));
  if (signal && anchor?.messages.length !== messages.length) {
    const tokens = await countOnServer(body, prompt, signal);
    if (tokens !== undefined) {
      anchor = { model, generation, signature, messages, tokens, measuredAt: Date.now(), kind: "counter", previous };
      if (chat && options.track !== "read" && generation === measurementGeneration(model)) anchors.set(chat, anchor);
    }
  }

  const remaining = !anchor ? tokensOfEstimate(full, calibration)
    : anchor.messages.length < messages.length && tail ? tokensOfEstimate(tail, calibration) : 0;
  const tokens = (anchor?.tokens ?? 0) + Math.ceil(remaining);
  const context: ContextCount = {
    tokens, window, source: anchor ? (anchor.messages.length === messages.length ? "server" : "measured+estimate") : "estimate",
    ...(anchor ? { measuredAt: anchor.measuredAt } : {}),
    breakdown: scaledBreakdown(pieces, tokens),
  };
  const counterTokens = anchor?.kind === "counter" && anchor.messages.length === messages.length ? anchor.tokens : undefined;
  return {
    body, input, prompt, context, estimated, validation, calibration, pieces, model, generation, signature, messages, counterTokens,
    sample: previous && tail ? { estimate: tail, baseline: previous.tokens } : { estimate: full },
    chat: options.track === "read" ? undefined : chat,
  };
}

export type RequestProjection = Awaited<ReturnType<typeof projectRequest>>;

export function learnProjection(projection: RequestProjection, measured: number | undefined) {
  const { generation, model, sample } = projection;
  if (measured === undefined || generation !== measurementGeneration(model)) return;
  const previous = learnedCalibration(model) ?? {};
  const learned = learnCalibration(previous, sample.estimate, measured - (sample.baseline ?? 0), sample.baseline !== undefined);
  if (learned !== previous) rememberCalibration(model, learned);
}

export async function finishProjection(projection: RequestProjection, usage: Usage | undefined, reply: Message | undefined, thought: boolean, continuation?: { trimmed: boolean }) {
  const { body, input, context, messages, model, generation, signature, chat } = projection;
  const { trusted } = wholePrompt(usage, projection.estimated, projection.validation);
  // OpenCode normalizes usage buckets before compaction. Endurance's adapters already include cached input in inputTokens.
  const measured = trusted ? usage?.inputTokens : undefined;
  const base = measured ?? context.tokens;
  let output = 0;
  let exactOutput = true;
  let boundary = messages;
  if (reply) {
    const ending = input.messages.at(-1);
    const history = continuation && ending
      ? [...input.messages.slice(0, -1), Message.assistant([...ending.content, ...reply.content].map((item) => item.type === "text" ? item.text : "").join(""))]
      : [...input.messages, reply];
    const replay = await lowerPrompt(body.runtime, LLMRequest.make({ ...LLMRequest.input(input), messages: history }));
    const suffix = replay.messages.slice(continuation ? messages.length - 1 : messages.length);
    const before = continuation
      ? tokensOfEstimate(estimateRequest(projection.prompt.messages.slice(-1)), projection.calibration)
      : 0;
    boundary = replay.messages.map(digest);
    const replaysThought = suffix.some((item) => item.thinking || item.reasoning || item.reasoning_content);
    // Ollama reports one output bucket. With discarded thinking, only the replayed text can be estimated.
    const canUseOutput = measured !== undefined && !continuation?.trimmed && usage?.outputTokens !== undefined &&
      Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0 &&
      (!thought || replaysThought || usage.reasoningTokens !== undefined);
    const retained = canUseOutput ? (replaysThought ? usage.outputTokens : usage.visibleOutputTokens) : undefined;
    exactOutput = retained !== undefined;
    output = retained ?? Math.ceil(Math.max(0, tokensOfEstimate(estimateRequest(suffix), projection.calibration) - before));
  }
  const measuredAt = measured !== undefined ? Date.now() : context.measuredAt;
  if (chat && measured !== undefined && measuredAt !== undefined && generation === measurementGeneration(model)) {
    // Retain the observed prompt even when output was missing or could only be estimated.
    anchors.set(chat, { model, generation, signature, messages: exactOutput ? boundary : messages,
      tokens: measured + (exactOutput ? output : 0), measuredAt, kind: "usage" });
  }
  return {
    ...context, tokens: base + output, measuredAt,
    source: measuredAt === undefined ? "estimate" : exactOutput && (measured !== undefined || context.source === "server") ? "server" : "measured+estimate",
    breakdown: scaledBreakdown(projection.pieces, base, output),
  } satisfies ContextCount;
}

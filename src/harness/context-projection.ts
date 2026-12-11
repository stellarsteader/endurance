import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { ContextCount } from "../lib/types";
import { estimateText, IMAGE_TOKENS } from "../lib/token-estimate";
import { breakdownOf, type Breakdown, type SystemParts } from "./breakdown";
import { MESSAGE_OVERHEAD, wholePrompt } from "./budget";
import type { ChatRequest } from "./chat";
import { countOnServer } from "./context-counter";
import { contextModelKey, measurementGeneration } from "./context-memory";
import { currentCall } from "./limit";
import * as OllamaChat from "./ollama-chat";
import * as OpenAIChat from "./vendor/llm/protocols/openai-chat";
import { LLMRequest, Message, type Usage } from "./vendor/llm/schema";

type WireMessage = {
  role: string;
  content?: string | null | readonly { type: string; text?: string }[];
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

function wireTokens(message: WireMessage) {
  const content = typeof message.content === "string" ? estimateText(message.content) : (message.content ?? []).reduce(
    (total, part) => total + (part.type === "image_url" ? IMAGE_TOKENS : estimateText(part.text ?? "")), 0
  );
  return content + (message.images?.length ?? 0) * IMAGE_TOKENS + estimateText(message.thinking ?? message.reasoning ?? message.reasoning_content ?? "") +
    (message.tool_calls ? estimateText(JSON.stringify(message.tool_calls)) : 0) + (message.role === "system" ? 0 : MESSAGE_OVERHEAD);
}

export const estimatePrompt = (prompt: WirePrompt) =>
  prompt.messages.reduce((sum, item) => sum + wireTokens(item), 0) +
  (prompt.tools ? estimateText(JSON.stringify(prompt.tools)) : 0);

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Boundary {
  model: string;
  generation?: symbol;
  signature: string;
  messages: string[];
  tokens: number;
  measuredAt: number;
  kind: "counter" | "usage";
}

const anchors = new Map<string | symbol, Boundary>();

export function clearContextAnchors(model?: string) {
  for (const [chat, anchor] of anchors) if (model === undefined || anchor.model === model) anchors.delete(chat);
}

export const invalidateContext = (chat?: string | symbol) => { if (chat) anchors.delete(chat); };

interface ProjectOptions {
  window?: number;
  ratio: number;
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
  const { window, ratio, thinking, signal } = options;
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

  const estimated = estimatePrompt(prompt);
  const pieces = breakdownOf(options.parts ?? { system: input.system.map((part) => part.text).join("\n") },
    tools ? estimateText(JSON.stringify(tools)) : 0, input.messages, options.from ?? input.messages.length, options.summary, options.response);
  if (signal && anchor?.messages.length !== messages.length) {
    const tokens = await countOnServer(body, prompt, signal);
    if (tokens !== undefined) {
      anchor = { model, generation, signature, messages, tokens, measuredAt: Date.now(), kind: "counter" };
      if (chat && options.track !== "read" && generation === measurementGeneration(model)) anchors.set(chat, anchor);
    }
  }

  const delta = anchor ? wire.slice(anchor.messages.length).reduce((total, item) => total + wireTokens(item), 0) : estimated;
  const tokens = (anchor?.tokens ?? 0) + Math.ceil(delta * ratio);
  const context: ContextCount = {
    tokens, window, source: anchor ? (anchor.messages.length === messages.length ? "server" : "measured+estimate") : "estimate",
    ...(anchor ? { measuredAt: anchor.measuredAt } : {}),
    breakdown: scaledBreakdown(pieces, tokens),
  };
  const counterTokens = anchor?.kind === "counter" && anchor.messages.length === messages.length ? anchor.tokens : undefined;
  return { body, input, prompt, context, estimated, ratio, pieces, model, generation, signature, messages, counterTokens, chat: options.track === "read" ? undefined : chat };
}

export type RequestProjection = Awaited<ReturnType<typeof projectRequest>>;

export async function finishProjection(projection: RequestProjection, usage: Usage | undefined, reply: Message | undefined, thought: boolean, continuation?: { trimmed: boolean }) {
  const { body, input, context, messages, model, generation, signature, chat } = projection;
  const { trusted } = wholePrompt(usage, projection.estimated);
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
    const before = continuation ? wireTokens(projection.prompt.messages.at(-1)!) : 0;
    boundary = replay.messages.map(digest);
    const replaysThought = suffix.some((item) => item.thinking || item.reasoning || item.reasoning_content);
    // Ollama reports one output bucket. With discarded thinking, only the replayed text can be estimated.
    const canUseOutput = measured !== undefined && !continuation?.trimmed && usage?.outputTokens !== undefined &&
      Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0 &&
      (!thought || replaysThought || usage.reasoningTokens !== undefined);
    const retained = canUseOutput ? (replaysThought ? usage.outputTokens : usage.visibleOutputTokens) : undefined;
    exactOutput = retained !== undefined;
    output = retained ?? Math.ceil(Math.max(0, suffix.reduce((total, item) => total + wireTokens(item), 0) - before) * projection.ratio);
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

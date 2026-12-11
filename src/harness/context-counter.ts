import type { ChatRequest } from "./chat";
import type { WirePrompt } from "./context-projection";
import { FAST_PROBE_MS } from "./server-identity";
import { endpoint, headers, runtimeUrl, serverRoot } from "./runtime";

type Method = "vllm" | "llama-chat" | "llama-template";
type Capability = { identity: string; method?: Method; textProbe?: boolean };
const capabilities = new Map<string, Capability>();

export async function countOnServer(body: ChatRequest, prompt: WirePrompt, signal: AbortSignal) {
  signal.throwIfAborted();
  const { runtime, connection } = body;
  if (runtime !== "vllm" && runtime !== "llamacpp") return undefined;
  const base = endpoint(connection);
  const root = serverRoot(base);
  const key = body.connectionId ?? base;
  const identity = JSON.stringify([runtime, base, connection.version, connection.instance]);
  const known = capabilities.get(key);
  const previous = known?.identity === identity ? known : undefined;
  const hasImages = prompt.messages.some(({ content }) => Array.isArray(content) && content.some((part) => part.type === "image_url"));
  if (previous && !previous.method && (!previous.textProbe || hasImages)) return undefined;
  const capability: Capability = previous ?? { identity };
  const textProbe = capability.textProbe;
  capability.textProbe = false;
  capabilities.set(key, capability);
  const timed = AbortSignal.any([signal, AbortSignal.timeout(FAST_PROBE_MS)]);
  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await fetch(runtimeUrl(connection, url), {
      method: "POST", headers: { ...headers(connection), "Content-Type": "application/json" },
      body: JSON.stringify(payload), redirect: "error", signal: timed,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {};
    }
    const data: unknown = await response.json();
    return data && typeof data === "object" ? data as Record<string, unknown> : {};
  };
  const exact = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const count = async (method: Method) => {
    // vLLM's TokenizeChatRequest uses the same chat template parameters as Chat Completions.
    if (method === "vllm") {
      const fields = [
        "model", "messages", "tools", "chat_template_kwargs", "add_generation_prompt", "continue_final_message",
        "chat_template", "add_special_tokens", "documents", "reasoning_effort", "response_format", "media_io_kwargs", "mm_processor_kwargs",
      ];
      const payload = Object.fromEntries(fields.map((key) => [key, prompt[key]]));
      return exact((await post(root + "/tokenize", payload)).count);
    }
    // llama.cpp's request-aware endpoint also counts multimodal input. Its text tokenizer cannot count media.
    if (method === "llama-chat") return exact((await post(base + "/chat/completions/input_tokens", prompt)).input_tokens);
    if (hasImages) return undefined;
    const { prompt: formatted } = await post(root + "/apply-template", prompt);
    if (typeof formatted !== "string") return undefined;
    const { tokens } = await post(root + "/tokenize", { model: prompt.model, content: formatted, add_special: true, parse_special: true });
    return Array.isArray(tokens) && tokens.every((token) => exact(token) !== undefined) ? tokens.length : undefined;
  };
  try {
    if (capability.method) return await count(capability.method);
    const methods: Method[] = runtime === "vllm" ? ["vllm"] : textProbe ? ["llama-template"] : ["llama-chat", "llama-template"];
    for (const method of methods) {
      const tokens = await count(method);
      if (tokens === undefined) continue;
      capability.method = method;
      return tokens;
    }
    // A media request cannot detect the text-only fallback. Let the next text request test it.
    if (runtime === "llamacpp" && hasImages) capability.textProbe = true;
  } catch {
    if (signal.aborted && !capability.method && capabilities.get(key) === capability) capabilities.delete(key);
  } finally {
    signal.throwIfAborted();
  }
}

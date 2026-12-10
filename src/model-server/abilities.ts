import type { RuntimeId } from "../lib/models";
import type { ServerAbilities } from "./types";

const templateRuntimes = new Set<RuntimeId>(["llamacpp", "vllm", "sglang", "lmstudio", "mlx", "jan", "docker"]);

export function abilitiesOf(runtime: RuntimeId, managed = false): ServerAbilities {
  const ollama = !managed && runtime === "ollama";
  const lmstudio = !managed && runtime === "lmstudio";
  const llama = !managed && runtime === "llamacpp";
  const vllm = managed || runtime === "vllm";
  const explicitContinuation = vllm || runtime === "sglang";
  return {
    protocol: ollama ? "ollama" : "openai-chat",
    thinking: (managed || templateRuntimes.has(runtime)) ? "template" : "native",
    contextStore: ollama ? "runtime" : lmstudio ? "load" : "cap",
    setContext: managed || ollama || lmstudio,
    deleteModel: managed || ollama,
    preload: ollama || lmstudio,
    download: managed ? "repository" : ollama ? "ollama-tag" : lmstudio || llama ? "gguf-file" : false,
    ggufSelector: managed ? false : ollama ? "root-file" : lmstudio || llama ? "quantization" : false,
    cancelDownload: ollama || llama,
    metrics: vllm,
    queueDepth: vllm,
    measuresParallel: ollama,
    customImage: managed,
    parallelToolCalls: explicitContinuation || llama,
    reportsCapabilities: ollama || lmstudio,
    continuation: explicitContinuation ? "explicit" : ollama || llama ? "implicit" : false,
    thinkingBudget: vllm ? "thinking_token_budget" : llama ? "reasoning_budget_tokens" : undefined,
  };
}

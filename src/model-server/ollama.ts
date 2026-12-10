import { abilitiesOf } from "./abilities";
import type { ModelServer, RuntimeTarget } from "./types";
import { Ollama } from "../harness/vendor/schema/ollama";
import { connectionTransport, headers, runtimeUrl } from "../harness/runtime";
import { OLLAMA_DEFAULTS, ollamaSampling, type SamplingField } from "../lib/sampling";
import type { HFProgress, RuntimeModelDetails } from "../features/model-settings/types";
import { ask, base, checkContext, detailFacts, emptyDetails, list, positive, record, request, shared, text } from "./shared";
import { managementURL, MAX_LINE, runtimeHeaders } from "./download";
import { bytes, cancelled, fail, json, read, request as downloadRequest, selectedFile, uniqueQuantization } from "../features/model-settings/huggingface";
import { ollamaModelId, parseOllamaReference } from "../features/model-settings/ollama-library";

/**
 * KV cache bytes per token at f16 (2 bytes per value), from GGUF metadata as Ollama's /api/show reports it:
 * (key_length + value_length) × KV heads × 2, summed over the layers that keep KV. A per-layer head_count_kv
 * array (LFM2) marks conv layers with 0; a hybrid model's full_attention_interval N keeps KV in every Nth layer
 * (Qwen3.5). Missing keys mean no figure; sliding-window layers make it an upper bound.
 */
function kvCache(info: Record<string, unknown>): { kvPerToken?: number; kvUpperBound?: boolean } {
  const arch = text(info["general.architecture"]);
  if (!arch) return {};
  const key = (name: string) => info[`${arch}.${name}`];
  const first = (value: unknown) => (Array.isArray(value) ? positive(value.find((item) => positive(item))) : positive(value));
  const blocks = positive(key("block_count"));
  const heads = first(key("attention.head_count"));
  const embedding = positive(key("embedding_length"));
  const width = heads && embedding ? embedding / heads : undefined;
  const keyLength = positive(key("attention.key_length")) ?? width;
  const valueLength = positive(key("attention.value_length")) ?? width;
  if (!blocks || !keyLength || !valueLength) return {};
  const headsKv = key("attention.head_count_kv") ?? key("attention.head_count");
  let total: number | undefined;
  if (Array.isArray(headsKv)) total = headsKv.reduce<number>((sum, item) => sum + (positive(item) ?? 0), 0);
  else {
    const perLayer = positive(headsKv);
    const interval = positive(key("full_attention_interval"));
    total = perLayer ? perLayer * (interval ? Math.floor(blocks / interval) : blocks) : undefined;
  }
  if (!total) return {};
  return { kvPerToken: (keyLength + valueLength) * total * 2, kvUpperBound: key("attention.sliding_window") !== undefined || undefined };
}

/** Ollama's own limit on a stalled load is five minutes (OLLAMA_LOAD_TIMEOUT); a slow disk can take most of it. */
const LOAD_TIMEOUT = 300_000;

/** What Ollama samples the model with when nothing is sent: its Modelfile's values, else Ollama's defaults. */
function ollamaSamplingOf(show: unknown): Pick<RuntimeModelDetails, "sampling"> {
  const parameters = show && typeof show === "object" ? (show as { parameters?: unknown }).parameters : undefined;
  const values = ollamaSampling(typeof parameters === "string" ? parameters : undefined);
  return { sampling: { values: { ...OLLAMA_DEFAULTS, ...values }, own: Object.keys(values) as SamplingField[] } };
}

const MAX_LAYERS = 20_000;

async function ollamaVersion(target: RuntimeTarget, signal: AbortSignal, transport: typeof fetch) {
  transport = connectionTransport(target.connection, transport);
  const data = record(
    await json(
      await downloadRequest(`${managementURL(target)}/api/version`, { headers: runtimeHeaders(target.connection), signal }, transport),
      signal,
    ),
  );
  return typeof data.version === "string" && /^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(data.version) ? data.version : undefined;
}

/** Streams Ollama's /api/pull for one model reference and resolves only once Ollama confirms success. */
async function pullOllamaModel(
  base: string,
  headers: Record<string, string>,
  apiKey: string,
  installed: string,
  progress: (p: HFProgress) => void,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<void> {
  const response = await downloadRequest(
    `${base}/api/pull`,
    {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({ model: installed, stream: true }),
    },
    transport,
  );
  if (!response.body) fail("Ollama returned an empty progress stream.");
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  const layers = new Map<string, { completed: number; total: number }>();
  let pending = "";
  let success = false;
  const line = (text: string) => {
    if (!text.trim()) return;
    if (text.length > MAX_LINE) fail("Ollama progress line is too large.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail("Ollama returned invalid progress JSON.");
    }
    const data = record(parsed);
    // A server may echo authorization credentials: show Ollama's reason only with secrets removed.
    if (data.error !== undefined) {
      // Registry errors arrive as embedded JSON; show their message rather than escaped quotes.
      const raw = typeof data.error === "string" ? data.error : "";
      const embedded = raw.match(/\{\s*"error"\s*:\s*("(?:[^"\\]|\\.)*")\s*\}/);
      let message = raw;
      if (embedded) {
        try {
          message = raw.replace(embedded[0], String(JSON.parse(embedded[1])));
        } catch {
          message = raw;
        }
      }
      const reason =
        message
          ? message
              .split(apiKey || "\u0000")
              .join("[redacted]")
              .replace(/bearer\s+\S+/gi, "[redacted]")
              .replace(/[^\x20-\x7e]/g, "")
              .slice(0, 160)
          : "";
      fail(`Ollama could not download the selected model${reason ? `: ${reason}` : "."}`);
    }
    if (typeof data.status !== "string")
      fail("Ollama returned invalid download progress.");
    if (data.status === "success") {
      success = true;
      return;
    }
    const key = typeof data.digest === "string" ? data.digest : data.status;
    const total = bytes(data.total);
    if (total && key) {
      // MLX tags ship one layer per tensor, so a pull can track hundreds of layers.
      if (!layers.has(key) && layers.size >= MAX_LAYERS)
        fail("Ollama returned too many download layers.");
      layers.set(key, {
        total,
        completed: Math.min(bytes(data.completed) ?? 0, total),
      });
    }
    const sizes = [...layers.values()];
    progress({
      status: total ? "downloading" : "preparing",
      completed: sizes.reduce((sum, item) => sum + item.completed, 0),
      total: sizes.reduce((sum, item) => sum + item.total, 0),
    });
  };
  try {
    while (true) {
      cancelled(signal);
      const chunk = await read(reader, signal);
      cancelled(signal);
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        line(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
      if (pending.length > MAX_LINE) fail("Ollama progress line is too large.");
      if (chunk.done) break;
    }
    line(pending);
    cancelled(signal);
    if (!success)
      fail("Ollama stream ended before confirming download success.");
    progress({ status: "completed", done: true, model: installed });
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => undefined);
  }
}

export function ollamaServer(target: RuntimeTarget, downloadTransport: typeof fetch = fetch): ModelServer {
  const can = abilitiesOf(target.runtime);
  const server: ModelServer = {
    version: (signal) => ollamaVersion(target, signal, downloadTransport),
    async download(input, progress, signal) {
      if ("model" in input) {
        cancelled(signal);
        const reference = typeof input.model === "string" ? parseOllamaReference(input.model) : undefined;
        if (!reference) fail("Invalid Ollama model tag.");
        return pullOllamaModel(managementURL(target), runtimeHeaders(target.connection), target.connection.apiKey,
          ollamaModelId(reference), progress, signal, connectionTransport(target.connection, downloadTransport));
      }
      cancelled(signal);
      const base = managementURL(target);
      const headers = runtimeHeaders(target.connection);
      const transport = connectionTransport(target.connection, downloadTransport);
      const { model, file } = await selectedFile(input.repository, input.filename, signal, downloadTransport);
      if (!/^[\w.-]+\.gguf$/i.test(file.name))
        fail("Ollama supports a single GGUF filename at the repository root.");
      // A unique quantization is the shorter tag Ollama lists afterwards; both select the same file.
      const tag = file.quantization && uniqueQuantization(model, file) ? file.quantization : file.name;
      const pull = (reference: string) =>
        pullOllamaModel(base, headers, target.connection.apiKey, `hf.co/${input.repository}:${reference}`, progress, signal, transport);
      if (tag === file.name) return pull(file.name);
      try {
        return await pull(tag);
      } catch (error) {
        // The Hub resolves a quantization tag only for some filename layouts (not gemma-4-E4B_q4_0-it.gguf);
        // it rejects the manifest before any bytes move, and the exact filename always selects the file.
        if (signal.aborted || !(error instanceof Error) || !/tag is not available/i.test(error.message)) throw error;
        return pull(file.name);
      }
    },
    can,
    protocol: can.protocol,
    thinking: can.thinking,
    async prepare(modelId, _window, transport = fetch) {
      // A generate request without a prompt only loads the model. Loading reads the weights, so allow for it.
      const response = await transport(runtimeUrl(target.connection, `${Ollama.baseURL(base(target))}/api/generate`), {
        method: "POST",
        headers: { ...headers(target.connection), "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId, stream: false }),
        redirect: "error",
        signal: AbortSignal.timeout(LOAD_TIMEOUT),
      });
      if (response.ok) return void response.body?.cancel().catch(() => undefined);
      const reason = text(record(await response.json().catch(() => ({}))).error);
      throw new Error(`Ollama could not load ${modelId}${reason ? `: ${reason}` : ` (HTTP ${response.status})`}.`);
    },
    async facts(modelId, transport = fetch) {
      const api = Ollama.baseURL(base(target));
      const [show, ps, tags] = await Promise.all([
        ask(target, `${api}/api/show`, { model: modelId }, transport),
        ask(target, `${api}/api/ps`, undefined, transport),
        ask(target, `${api}/api/tags`, undefined, transport),
      ]);
      const listed = list(tags.models).find((item) => typeof item.name === "string" && Ollama.tagKey(item.name) === Ollama.tagKey(modelId));
      const parameters = text(show.parameters) ?? "";
      const active = list(ps.models).find((item) => typeof item.name === "string" && Ollama.tagKey(item.name) === Ollama.tagKey(modelId));
      const size = positive(active?.size);
      return {
        loaded: positive(active?.context_length),
        configured: positive(Number(parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)/)?.[1])),
        max: positive(Object.entries(record(show.model_info)).find(([key]) => key.endsWith(".context_length"))?.[1]),
        template: text(show.template),
        family: text(record(show.details).family),
        capabilities: Array.isArray(show.capabilities) ? show.capabilities.filter((item): item is string => typeof item === "string") : undefined,
        quantization: text(record(show.details).quantization_level),
        memory: size ? { total: size, gpu: typeof active?.size_vram === "number" ? active.size_vram : 0 } : undefined,
        weights: positive(listed?.size),
        ...kvCache(record(show.model_info)),
      };
    },
    async details(modelId, transport = fetch) {
      const result = emptyDetails(modelId);
      const once = shared(transport);
      const api = Ollama.baseURL(base(target));
      // The strict reads go first so the shared requests use their longer timeouts.
      const show = request(target, api + "/api/show", { model: modelId }, once);
      const ps = request(target, api + "/api/ps", undefined, once).catch(() => ({}));
      const [shown, loaded, value] = await Promise.all([show, ps, server.facts(modelId, once)]);
      const listed = record(loaded).models;
      const active = Array.isArray(listed)
        ? listed
            .map(record)
            .some(
              (item) =>
                typeof item.name === "string" &&
                Ollama.tagKey(item.name) === Ollama.tagKey(modelId),
            )
        : undefined;
      return {
        ...result,
        ...detailFacts(value),
        loaded: active,
        canSetContext: can.setContext,
        canDelete: can.deleteModel,
        ...ollamaSamplingOf(shown),
      };
    },
    async setContext(modelId, context, transport = fetch) {
      checkContext(modelId, context);
      const api = Ollama.baseURL(base(target));
      if (!Ollama.validTag(modelId)) throw new Error("Invalid Ollama model tag");
      const result = await request(
        target,
        api + "/api/create",
        { from: modelId, model: modelId, parameters: { num_ctx: context }, stream: false },
        transport,
      );
      if (result.status !== "success")
        throw new Error("The runtime did not confirm the context setting.");
    },
    async remove(modelId, transport = fetch) {
      const api = Ollama.baseURL(base(target));
      if (typeof modelId !== "string" || !Ollama.validTag(modelId))
        throw new Error("Invalid Ollama model tag");
      // Release it from memory first; a model that is not loaded simply confirms.
      await request(
        target,
        api + "/api/generate",
        { model: modelId, keep_alive: 0, stream: false },
        transport,
      ).catch(() => undefined);
      const response = await transport(
        new URL(runtimeUrl(target.connection, api + "/api/delete")),
        {
          method: "DELETE",
          headers: { ...headers(target.connection), "Content-Type": "application/json" },
          body: JSON.stringify({ model: modelId }),
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        },
      );
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 404)
        throw new Error("This model is no longer installed. Refresh the list.");
      if (!response.ok)
        throw new Error(
          response.status === 401 || response.status === 403
            ? "Authentication required"
            : `Runtime returned HTTP ${response.status}`,
        );
    },
  };
  return server;
}

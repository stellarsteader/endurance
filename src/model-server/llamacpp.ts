import { abilitiesOf } from "./abilities";
import type { ModelServer, RuntimeTarget } from "./types";
import { ask, base, compatibleDetails, list, positive, record, root, text } from "./shared";
import { connectionTransport } from "../harness/runtime";
import { managementURL, MAX_LINE, runtimeHeaders } from "./download";
import type { HFProgress } from "../features/model-settings/types";
import { bytes, cancelled, fail, json, read, request, selectedFile, uniqueQuantization } from "../features/model-settings/huggingface";

/** Port of native.downloadLlama: subscribe before admission, correlate model, then verify inventory. */
async function downloadLlama(
  base: string,
  headers: Record<string, string>,
  model: string,
  progress: (p: HFProgress) => void,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<void> {
  const subscription = new AbortController();
  const subscribedSignal = AbortSignal.any([signal, subscription.signal]);
  const response = await request(
    `${base}/models/sse`,
    { headers, signal: subscribedSignal },
    transport,
  );
  if (!response.body) fail("llama.cpp returned an empty model event stream.");
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  let admissionAttempted = false;
  let operationError: unknown;
  let cancellationFailed = false;
  const decoder = new TextDecoder();
  let pending = "";
  const line = async (text: string): Promise<boolean> => {
    if (text.length > MAX_LINE) fail("llama.cpp event line is too large.");
    if (!text.startsWith("data:")) return false;
    let decoded: unknown;
    try {
      decoded = JSON.parse(text.slice(5).trim());
    } catch {
      return fail("llama.cpp returned invalid model event JSON.");
    }
    const event = record(decoded);
    // The router publishes every model on one SSE stream: unrelated jobs cannot complete this one.
    if (event.model !== model) return false;
    if (event.event === "download_failed")
      fail("llama.cpp could not download the selected model.");
    if (event.event === "download_finished") {
      const inventory = record(
        await json(
          await request(`${base}/models`, { headers, signal }, transport),
          signal,
        ),
      );
      if (
        !Array.isArray(inventory.data) ||
        !inventory.data.some((item) => record(item).id === model)
      )
        fail(
          "llama.cpp reported completion but the selected model is absent from its inventory.",
        );
      cancelled(signal);
      progress({ status: "completed", done: true });
      return true;
    }
    if (event.event !== "download_progress") return false;
    const parts = Object.values(record(event.data));
    if (parts.length > 1024)
      fail("llama.cpp returned too many download parts.");
    let completed = 0;
    let total = 0;
    for (const part of parts) {
      const item = record(part);
      const size = bytes(item.total) ?? 0;
      total += size;
      completed += Math.min(bytes(item.done) ?? 0, size);
    }
    progress({ status: "downloading", completed, total });
    return false;
  };
  try {
    admissionAttempted = true;
    const admitted = record(
      await json(
        await request(
          `${base}/models`,
          {
            method: "POST",
            headers,
            signal,
            body: JSON.stringify({ model }),
          },
          transport,
        ),
        signal,
      ),
    );
    if (admitted.success !== true)
      fail("llama.cpp did not accept the selected model download.");
    while (true) {
      cancelled(signal);
      const chunk = await read(reader, signal);
      cancelled(signal);
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const finished = await line(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (finished) return;
      }
      if (pending.length > MAX_LINE) fail("llama.cpp event line is too large.");
      if (chunk.done) {
        if (pending && (await line(pending))) return;
        fail(
          "llama.cpp event stream ended before confirming download success.",
        );
      }
    }
  } catch (error) {
    operationError = error;
  } finally {
    signal.removeEventListener("abort", abort);
    subscription.abort();
    void reader.cancel().catch(() => undefined);
    // Native router unload also cancels an in-progress download. Use a fresh bounded signal for cleanup.
    if (signal.aborted && admissionAttempted) {
      try {
        const cleanup = await request(
          `${base}/models/unload`,
          {
            method: "POST",
            headers,
            signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ model }),
          },
          transport,
        );
        void cleanup.body?.cancel().catch(() => undefined);
      } catch {
        cancellationFailed = true;
      }
    }
  }
  if (cancellationFailed)
    throw new DOMException(
      "Download tracking cancelled. llama.cpp cancellation failed, so its remote download may continue.",
      "AbortError",
    );
  throw operationError;
}

export function llamacppServer(target: RuntimeTarget, downloadTransport: typeof fetch = fetch): ModelServer {
  const can = abilitiesOf(target.runtime);
  const server: ModelServer = {
    async download(input, progress, signal) {
      if (!("repository" in input)) fail("Ollama library models install only in Ollama.");
      cancelled(signal);
      const base = managementURL(target);
      const headers = runtimeHeaders(target.connection);
      const transport = connectionTransport(target.connection, downloadTransport);
      const { model, file } = await selectedFile(input.repository, input.filename, signal, downloadTransport);
      if (!uniqueQuantization(model, file)) fail("llama.cpp cannot select this exact file by a unique quantization.");
      return downloadLlama(base, headers, `${input.repository}:${file.quantization}`, progress, signal, transport);
    },
    can,
    protocol: can.protocol,
    thinking: can.thinking,
    async facts(modelId, transport = fetch) {
      const [props, models] = await Promise.all([
        ask(target, `${root(target)}/props?model=${encodeURIComponent(modelId)}&autoload=false`, undefined, transport),
        ask(target, `${base(target)}/models`, undefined, transport),
      ]);
      const listed = list(models.data);
      // A server with one model answers /props for it whatever the name.
      const item = listed.find((entry) => entry.id === modelId) ?? (listed.length === 1 ? listed[0] : undefined);
      return {
        loaded: positive(record(props.default_generation_settings).n_ctx),
        max: positive(record(item?.meta).n_ctx_train),
        template: text(props.chat_template),
      };
    },
    details: (modelId, transport = fetch) => compatibleDetails(target, server.facts, modelId, transport, false),
  };
  return server;
}

import { abilitiesOf } from "./abilities";
import type { ModelServer, RuntimeTarget } from "./types";
import { headers, runtimeUrl } from "../harness/runtime";
import { ask, checkContext, detailFacts, emptyDetails, list, positive, record, request, root, shared, text } from "./shared";
import { connectionTransport } from "../harness/runtime";
import { managementURL, runtimeHeaders } from "./download";
import { bytes, cancelled, fail, json, request as downloadRequest, selectedFile, uniqueQuantization } from "../features/model-settings/huggingface";

async function pause(signal: AbortSignal) {
  cancelled(signal);
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 750);
    signal.addEventListener("abort", done, { once: true });
  });
  cancelled(signal);
}

export function lmstudioServer(target: RuntimeTarget, downloadTransport: typeof fetch = fetch): ModelServer {
  const can = abilitiesOf(target.runtime);
  const server: ModelServer = {
    async download(input, progress, signal) {
      if (!("repository" in input)) fail("Ollama library models install only in Ollama.");
      cancelled(signal);
      const base = managementURL(target);
      const headers = runtimeHeaders(target.connection);
      const transport = connectionTransport(target.connection, downloadTransport);
      const { model, file } = await selectedFile(input.repository, input.filename, signal, downloadTransport);
      if (!uniqueQuantization(model, file))
        fail("LM Studio cannot select this exact file by a unique quantization.");
      try {
        const admitted = record(
          await json(
            await downloadRequest(
              `${base}/api/v1/models/download`,
              {
                method: "POST",
                headers,
                signal,
                body: JSON.stringify({
                  model: `https://huggingface.co/${input.repository}`,
                  quantization: file.quantization,
                }),
              },
              transport,
            ),
            signal,
          ),
        );
        if (
          admitted.status === "already_downloaded" ||
          admitted.status === "completed"
        ) {
          progress({ status: "completed", done: true });
          return;
        }
        if (
          typeof admitted.job_id !== "string" ||
          !admitted.job_id ||
          admitted.job_id.length > 256
        )
          fail("LM Studio returned an invalid download job.");
        // The native API has no cancellation endpoint: abort stops tracking; its remote download may continue.
        while (true) {
          const status = record(
            await json(
              await downloadRequest(
                `${base}/api/v1/models/download/status/${encodeURIComponent(admitted.job_id)}`,
                { headers, signal },
                transport,
              ),
              signal,
            ),
          );
          if (status.status === "completed") {
            progress({ status: "completed", done: true });
            return;
          }
          if (status.status !== "downloading" && status.status !== "paused")
            fail("LM Studio download failed or returned an unknown status.");
          progress({
            status: status.status,
            completed: bytes(status.downloaded_bytes),
            total: bytes(status.total_size_bytes),
          });
          await pause(signal);
        }
      } catch (error) {
        if (signal.aborted)
          throw new DOMException(
            "Download tracking cancelled. LM Studio may continue its download because its API has no cancellation endpoint.",
            "AbortError",
          );
        throw error;
      }
    },
    can,
    protocol: can.protocol,
    thinking: can.thinking,
    async prepare(modelId, window, transport = fetch) {
      if (!window) return;
      // Loading takes as long as reading the weights; a failure leaves LM Studio to load it with its default.
      await transport(runtimeUrl(target.connection, `${root(target)}/api/v1/models/load`), {
        method: "POST",
        headers: { ...headers(target.connection), "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId, context_length: window }),
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      })
        .then((response) => void response.body?.cancel().catch(() => undefined))
        .catch(() => undefined);
    },
    async facts(modelId, transport = fetch) {
      const inventory = await ask(target, `${root(target)}/api/v1/models`, undefined, transport);
      const model = list(inventory.models).find(
        (item) => item.key === modelId || item.id === modelId || list(item.loaded_instances).some((instance) => instance.id === modelId)
      );
      if (!model) return {};
      const instances = list(model.loaded_instances);
      const instance = instances.find((item) => item.id === modelId) ?? instances[0];
      const flags = record(model.capabilities);
      return {
        loaded: positive(record(instance?.config).context_length) ?? positive(model.loaded_context_length),
        max: positive(model.max_context_length),
        capabilities: Object.entries(flags)
          .filter(([, value]) => value === true || Object.keys(record(value)).length > 0)
          .map(([key]) => key),
        quantization: text(record(model.quantization).name) ?? text(model.quantization),
      };
    },
    async details(modelId, transport = fetch) {
      const result = emptyDetails(modelId);
      const once = shared(transport);
      const [inventory, value] = await Promise.all([
        request(target, root(target) + "/api/v1/models", undefined, once),
        server.facts(modelId, once),
      ]);
      const model = Array.isArray(inventory.models)
        ? inventory.models
            .map(record)
            .find(
              (item) =>
                item.key === modelId ||
                (Array.isArray(item.loaded_instances) &&
                  item.loaded_instances.some(
                    (instance) => record(instance).id === modelId,
                  )),
            )
        : undefined;
      if (!model) return result;
      const instances = Array.isArray(model.loaded_instances)
        ? model.loaded_instances.map(record)
        : [];
      const instance =
        instances.find((item) => item.id === modelId) ?? instances[0];
      return {
        ...result,
        ...detailFacts(value),
        modelId: typeof model.key === "string" ? model.key : modelId,
        loaded: instances.length > 0,
        loadId: typeof instance?.id === "string" ? instance.id : undefined,
        canSetContext: can.setContext,
      };
    },
    async setContext(modelId, context, transport = fetch) {
      checkContext(modelId, context);
      const detail = await server.details(modelId, transport);
      if (!detail.loaded) return;
      if (!detail.loadId) throw new Error("The runtime did not report a loaded instance ID.");
      const unloaded = await request(target, root(target) + "/api/v1/models/unload", { instance_id: detail.loadId }, transport);
      if (unloaded.instance_id !== detail.loadId) throw new Error("The runtime did not confirm unload.");
      const loaded = await request(target, root(target) + "/api/v1/models/load", { model: detail.modelId, context_length: context }, transport);
      if (loaded.status !== "loaded" || typeof loaded.instance_id !== "string")
        throw new Error("The runtime did not confirm load.");
    },
  };
  return server;
}

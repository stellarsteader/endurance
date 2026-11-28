/** Portions derived from opencode (MIT; notice: ../harness/vendor/LICENSE). */
import { checkTimeout, endpoint, headers, runtimeUrl, serverRoot } from "../harness/runtime";
import type { RuntimeModelDetails } from "../features/model-settings/types";
import type { ModelFacts, RuntimeTarget } from "./types";

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
export const positive = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
export const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
export const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

/** Detail requests are best effort: a slow, failing or unexpected answer reads as nothing reported. */
export async function ask(target: RuntimeTarget, url: string, body: unknown, transport: typeof fetch) {
  try {
    const response = await transport(runtimeUrl(target.connection, url), {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers(target.connection), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {};
    }
    return record(await response.json());
  } catch {
    return {};
  }
}

export const base = (target: RuntimeTarget) => endpoint(target.connection);
export const root = (target: RuntimeTarget) => serverRoot(base(target));

export async function request(
  target: RuntimeTarget,
  url: string,
  body?: unknown,
  transport: typeof fetch = fetch,
) {
  const response = await transport(new URL(runtimeUrl(target.connection, url)), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...headers(target.connection),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(checkTimeout(target.connection, 0), body === undefined ? 10000 : 120000)),
  });
  if (!response.ok)
    throw new Error(
      response.status === 401 || response.status === 403
        ? "Authentication required"
        : `Runtime returned HTTP ${response.status}`,
    );
  const data = record(await response.json());
  if (data.error)
    throw new Error("The runtime could not complete the model operation.");
  return data;
}
/** Details and facts can ask for the same inventory. Clone one response for both readers. */
export function shared(transport: typeof fetch): typeof fetch {
  const pending = new Map<string, Promise<Response>>();
  return ((input: URL | RequestInfo, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const key = JSON.stringify([init?.method ?? "GET", new URL(url).href, typeof init?.body === "string" ? init.body : null]);
    let response = pending.get(key);
    if (!response) {
      response = transport(input, init);
      pending.set(key, response);
    }
    return response.then((value) => value.clone());
  }) as typeof fetch;
}
export function emptyDetails(modelId: string): RuntimeModelDetails {
  if (typeof modelId !== "string" || !modelId.trim() || modelId.length > 512) throw new Error("Invalid model ID");
  return { modelId, capabilities: [], canSetContext: false, canDelete: false };
}

export function detailFacts(value: ModelFacts, fixedWindow = false) {
  return {
    context: value.loaded ?? value.configured,
    loadedContext: value.loaded,
    configured: value.configured,
    maxContext: value.max ?? (fixedWindow ? value.loaded : undefined),
    capabilities: value.capabilities ?? [],
    quantization: value.quantization,
    memory: value.memory,
    weights: value.weights,
    kvPerToken: value.kvPerToken,
    kvUpperBound: value.kvUpperBound,
  };
}

export function checkContext(modelId: string, context: number) {
  if (typeof modelId !== "string" || !modelId.trim() || modelId.length > 512) throw new Error("Invalid model operation");
  if (!Number.isSafeInteger(context) || context < 512 || context > 1048576)
    throw new Error("Context must be a whole number between 512 and 1048576 tokens.");
}

export async function compatibleDetails(target: RuntimeTarget, facts: (id: string, transport: typeof fetch) => Promise<ModelFacts>, modelId: string, transport: typeof fetch, fixedWindow: boolean): Promise<RuntimeModelDetails> {
  const result = emptyDetails(modelId);
  const once = shared(transport);
  const listed = once(runtimeUrl(target.connection, `${base(target)}/models`), {
    headers: headers(target.connection),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  const [response, value] = await Promise.all([listed, facts(modelId, once)]);
  void response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error(`Runtime returned HTTP ${response.status}`);
  return { ...result, ...detailFacts(value, fixedWindow) };
}

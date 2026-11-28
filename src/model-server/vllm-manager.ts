import { endpoint, headers, runtimeUrl, serverRoot } from "../harness/runtime";
import type { RuntimeConnection } from "../lib/models";
import type { ManagedDownload, ManagedModel, ManagedServerInfo, ManagedProbe, ModelManagement, StartPlan } from "./types";

interface InfoResponse {
  version: string;
  image: string;
  gpu: { name: string; memoryBytes: number };
}

type ModelResponse = Omit<ManagedModel, "state" | "memoryShare" | "saved"> & {
  status: ManagedModel["state"];
  share?: number;
  saved: ManagedModel["saved"] & { args?: string[] };
};
type PlanResponse = Omit<StartPlan, "memoryShare" | "largestWindow"> & { share: number; largestWindow?: number | null };

const managerUrl = (connection: RuntimeConnection, route: string) =>
  runtimeUrl(connection, `${serverRoot(endpoint(connection))}/manager${route}`);

function readInfo(value: unknown): ManagedServerInfo | undefined {
  const data = value as Partial<InfoResponse> | null;
  if (typeof data?.version !== "string" || typeof data.image !== "string") return undefined;
  const gpu = data.gpu;
  const gpus = gpu && typeof gpu.name === "string" && typeof gpu.memoryBytes === "number"
    ? [{ name: gpu.name, memoryBytes: gpu.memoryBytes }]
    : [];
  return { version: data.version, defaultImage: data.image, gpus };
}

export async function probeManagement(connection: RuntimeConnection, transport: typeof fetch = fetch): Promise<ManagedProbe> {
  try {
    const response = await transport(managerUrl(connection, "/info"), {
      headers: headers(connection),
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { status: response.status === 401 || response.status === 403 || response.status === 408 || response.status === 429 || response.status >= 500 ? "unknown" : "unmanaged" };
    }
    const info = readInfo(await response.json().catch(() => undefined));
    return info ? { status: "managed", info } : { status: "unmanaged" };
  } catch {
    return { status: "unknown" };
  }
}

async function call<T>(connection: RuntimeConnection, route: string, init: { method?: string; body?: unknown; text?: boolean; timeout?: number } = {}, transport: typeof fetch = fetch): Promise<T> {
  const response = await transport(managerUrl(connection, route), {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { ...headers(connection), ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    redirect: "error",
    signal: AbortSignal.timeout(init.timeout ?? 15_000),
  });
  if (!response.ok) {
    const value = (await response.json().catch(() => ({}))) as { error?: { message?: string }; detail?: string };
    throw new Error(value.error?.message ?? value.detail ?? `The manager answered ${response.status}.`);
  }
  return (init.text ? await response.text() : await response.json()) as T;
}

const repo = (id: string) => {
  if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(id) || id.includes("..")) throw new Error("Name a model as owner/name, as on Hugging Face.");
  return id;
};

export function managerManagement(connection: RuntimeConnection, transport: typeof fetch = fetch): ModelManagement {
  const send = <T>(route: string, init?: Parameters<typeof call>[2]) => call<T>(connection, route, init, transport);
  return {
    async info() {
      const info = readInfo(await send("/info", { timeout: 4000 }));
      if (!info) throw new Error("The server did not return its management information.");
      return info;
    },
    async models() {
      const { models } = await send<{ models: ModelResponse[] }>("/models");
      return models.map(({ status, share, saved, ...model }) => ({
        ...model, state: status, memoryShare: share, saved: { window: saved.window, image: saved.image },
      }));
    },
    async plan(model, window) {
      const { share, largestWindow, ...plan } = await send<PlanResponse>(`/plan?model=${encodeURIComponent(repo(model))}${window === undefined ? "" : `&window=${window}`}`);
      return { ...plan, memoryShare: share, largestWindow: largestWindow ?? undefined };
    },
    async start(model, settings) {
      const body = {
        window: settings.window === "largest" ? null : settings.window,
        ...(settings.image === undefined ? {} : { image: settings.image }),
      };
      const { status, window, share } = await send<{ status: "starting"; window: number; share: number }>(
        `/models/${repo(model)}/start`, { body },
      );
      return { state: status, window, memoryShare: share };
    },
    async stop(model) { await send(`/models/${repo(model)}/stop`, { body: {} }); },
    async remove(model) { await send(`/models/${repo(model)}`, { method: "DELETE" }); },
    logs: (model) => send(`/models/${repo(model)}/logs?tail=300`, { text: true }),
    download: (model, { hfToken }) => send("/downloads", { body: { model: repo(model), ...(hfToken ? { token: hfToken } : {}) }, timeout: 60_000 }),
    downloads: () => send<{ downloads: ManagedDownload[] }>("/downloads").then((value) => value.downloads),
  };
}

import type { HFProgress, RuntimeModelDetails } from "../features/model-settings/types";
import type { ModelKind, RuntimeConnection, RuntimeId } from "../lib/models";
import type { Sampling } from "../lib/sampling";

/** Resolved in main or the worker. Renderer requests identify the connection by ID. */
export interface RuntimeTarget {
  runtime: RuntimeId;
  connection: RuntimeConnection;
}

/** What a runtime reports about one model now. Anything it does not report stays undefined. */
export interface ModelFacts {
  /** The window the model is loaded with. */
  loaded?: number;
  /** The window it will be loaded with when it is not loaded, as configured on the runtime (Ollama num_ctx). */
  configured?: number;
  /** The window the model was trained for. */
  max?: number;
  /** The model's chat template, where the runtime shares it. */
  template?: string;
  /** Model family as the runtime names it, such as Ollama's "qwen35". */
  family?: string;
  capabilities?: string[];
  quantization?: string;
  /** The loaded model's size and how much of it sits in GPU memory, in bytes. */
  memory?: { total: number; gpu: number };
  /** The model's files in bytes (Ollama: its listed size, vision projector included). */
  weights?: number;
  /** f16 KV cache bytes per token of context, from the model's metadata. */
  kvPerToken?: number;
  /** kvPerToken counts every layer at the full window; sliding-window layers keep less, so it is at most this. */
  kvUpperBound?: boolean;
}

export type ThinkingSwitch = "native" | "template";
export type ContextStore = "runtime" | "load" | "cap";
export type ServerProtocol = "ollama" | "openai-chat";

export interface ServerAbilities {
  protocol: ServerProtocol;
  thinking: ThinkingSwitch;
  contextStore: ContextStore;
  setContext: boolean;
  deleteModel: boolean;
  preload: boolean;
  download: "gguf-file" | "ollama-tag" | "repository" | false;
  ggufSelector: "root-file" | "quantization" | false;
  cancelDownload: boolean;
  metrics: boolean;
  queueDepth: boolean;
  measuresParallel: boolean;
  customImage: boolean;
  parallelToolCalls: boolean;
  reportsCapabilities: boolean;
  continuation: "implicit" | "explicit" | false;
  thinkingBudget?: "thinking_token_budget" | "reasoning_budget_tokens";
}

export type ModelDownloadRequest = { repository: string; filename: string } | { model: string };

export interface ModelServer {
  readonly protocol: ServerProtocol;
  readonly thinking: ThinkingSwitch;
  readonly can: ServerAbilities;
  facts(modelId: string, transport?: typeof fetch): Promise<ModelFacts>;
  details(modelId: string, transport?: typeof fetch): Promise<RuntimeModelDetails>;
  version?(signal: AbortSignal): Promise<string | undefined>;
  prepare?(modelId: string, window?: number, transport?: typeof fetch): Promise<void>;
  setContext?(modelId: string, window: number, transport?: typeof fetch): Promise<void>;
  remove?(modelId: string, transport?: typeof fetch): Promise<void>;
  download?(request: ModelDownloadRequest, progress: (value: HFProgress) => void, signal: AbortSignal): Promise<void>;
  management?: ModelManagement;
}

export type ManagedProbe =
  | { status: "managed"; info: ManagedServerInfo }
  | { status: "unmanaged" | "unknown" };

export interface ManagedServerInfo {
  version: string;
  gpus: { name: string; memoryBytes: number }[];
  defaultImage?: string;
}

export interface ManagedModel {
  id: string;
  sizeBytes: number;
  kind: ModelKind;
  sampling: Sampling;
  maxWindow?: number;
  kvBytesPerToken?: number;
  weightsBytes: number;
  state: "stopped" | "starting" | "ready";
  window?: number;
  memoryShare?: number;
  image?: string;
  saved: { window?: number | null; image?: string | null };
}

export interface LaunchSettings {
  window: number | "largest";
  image?: string | null;
}

export interface StartPlan {
  window: number;
  memoryShare: number;
  needBytes: number;
  fits: boolean;
  largestWindow?: number;
  stop: string[];
  message: string;
}

export interface StartResult {
  state: "starting";
  window: number;
  memoryShare: number;
}

export interface ManagedDownload {
  id: string;
  state: "downloading" | "done" | "failed";
  doneBytes: number;
  totalBytes: number;
  error: string;
}

export interface ModelManagement {
  info(): Promise<ManagedServerInfo>;
  models(): Promise<ManagedModel[]>;
  plan(model: string, window?: number): Promise<StartPlan>;
  start(model: string, settings: LaunchSettings): Promise<StartResult>;
  stop(model: string): Promise<void>;
  remove(model: string): Promise<void>;
  logs(model: string): Promise<string>;
  download(model: string, credentials: { hfToken?: string }): Promise<{ state: string; totalBytes: number }>;
  downloads(): Promise<ManagedDownload[]>;
}

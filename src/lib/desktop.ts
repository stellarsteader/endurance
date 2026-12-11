import type { ShellView } from "./shell-session";
import type { ChildView } from "./children";
import type { ApprovalNotificationAnswer } from "./approval-notification";
import type { RuntimeId } from "./models";
export type SecretChange<T> = { keep: true } | { replace: T } | { remove: true };
import type { ModelInfo } from "./models";
import type { CompactionData } from "./types";
import type { FileUndo, UndoResult } from "./file-undo";
import type { PlanEdit, PlanProposal } from "./plans";
import type { ChatExportFormat } from "./chat-export";
import type { ServerInfo } from "../harness/server-info";
import type { ConnectionState, ConnectionView, LegacySettings, ServerHosting } from "./connections";

import type { ManagedProbe } from "../model-server/types";

export interface CatalogResult {
  connectionId: string;
  /** The connection's kind: the protocol and native endpoints used for it. */
  runtime: RuntimeId;
  models: ModelInfo[];
  version?: string;
  error?: string;
  reason?: ProbeReason;
  status?: number;
  detected?: RuntimeProbe["detected"];
  /** Set by the main process from the result and the connection's history. */
  state?: ConnectionState;
  /**
   * The runtime the server's own endpoints name, or "unknown" when none does. Read when the server answers at
   * a new address or answers again after being away, since another runtime may have taken the port.
   */
  identified?: RuntimeId | "unknown";
  management?: ManagedProbe;
}
/** A server answering at a runtime's default address on localhost that is not listed yet. */
export interface FoundServer {
  baseUrl: string;
  /** The runtime its own endpoints confirm, else "openai". */
  kind: RuntimeId;
  confirmed: boolean;
  models: number;
  /** It asked for an API key, so neither its runtime nor its models could be read. */
  needsKey?: boolean;
}
/**
 * Why a runtime did not answer, from the transport error or HTTP status. "starting" is 502/503/504;
 * "insecure" is a plain http:// address to another computer, which is never asked.
 */
export type ProbeReason = "refused" | "host" | "timeout" | "auth" | "not-api" | "tls" | "address" | "insecure" | "starting" | "other" | "error";
export interface RuntimeProbe {
  ok: boolean;
  /** Round trip of the first request. */
  latencyMs?: number;
  version?: string;
  models?: number;
  loaded?: { name: string; bytes?: number; context?: number }[];
  /** Largest context a served model accepts, when the runtime reports it. */
  maxContext?: number;
  reason?: ProbeReason;
  status?: number;
  /** For reason "other": the runtime that answered instead, or macOS AirPlay Receiver. */
  detected?: RuntimeId | "airplay";
}
export type ChatEvent =
  | { id: string; type: "headers"; status: number; headers: Record<string, string> }
  | { id: string; type: "chunk"; chunk: string }
  | { id: string; type: "done" }
  | { id: string; type: "error"; message: string };
/** What /compact did: a summary to store on the conversation, or why there was none. */
export type CompactResult = { data: CompactionData } | { skipped: "short" | "failed" };
/** The chat worker's answer to a compaction request. */
export type CompactEvent = { id: string; type: "compacted"; result: CompactResult };
/** The chat worker's answer to a title request: the name its model wrote, or none. */
export type TitleEvent = { id: string; type: "titled"; title?: string };
/** A system notification for a chat, shown only while the window is in the background. */
export interface ChatNotice {
  chatId: string;
  title: string;
  body: string;
  sound: boolean;
  approvalId?: string;
}
/** A sent document read to be shown: its bytes, or why there are none. */
export type AttachmentRead = { state: "ok"; bytes: Uint8Array } | { state: "missing" } | { state: "too-large"; size: number };
/** The text the model read from a sent document, kept with it; "unread" until a chat has read it whole. */
export type AttachmentText = { state: "ok"; text: string } | { state: "missing" } | { state: "unread" };
/** A server added by URL or curl command, before it is saved. Typed secrets travel to the main process once. */
export interface ServerDraft {
  /** The pasted address or curl command; the main process parses it again. */
  input: string;
  /** A typed key, used instead of one found in the command. */
  apiKey?: string;
  headers?: Record<string, string>;
  name?: string;
  concurrency?: number;
  /**
   * The runtime the person chose from Add server. It is saved as that runtime even when the server is not
   * running yet; the server is still asked what it is, and a different answer is offered on its row.
   */
  runtime?: RuntimeId;
}
export interface ServerCheck {
  probe: RuntimeProbe;
  baseUrl: string;
  kind: RuntimeId;
  /** Set when the server was added. */
  connection?: ConnectionView;
  /** Set when this address is already listed. */
  duplicate?: string;
}
/** Changes to a saved connection. Omitted fields and secrets stay as saved. */
export interface ConnectionEdit {
  baseUrl?: string;
  name?: string;
  concurrency?: number;
  /** Self-hosted or third-party; null goes back to the default, self-hosted. */
  hosting?: ServerHosting | null;
  apiKey?: SecretChange<string>;
  headers?: SecretChange<Record<string, string>>;
  /** Send the secrets saved for the previous address to the new one. */
  moveSecrets?: boolean;
}
/** Values being edited for a test; null uses the saved secret, when it may be sent to this address. */
export interface ConnectionTest {
  baseUrl: string;
  apiKey: string | null;
  headers: Record<string, string> | null;
  moveSecrets?: boolean;
}

export interface AgentBrowserNavigation {
  id: string;
  kind: "new" | "navigate";
}

export interface DesktopAPI {
  platform: string;
  /** The saved connections. The first call after an update moves settings from `legacy` once. */
  connections(legacy?: LegacySettings): Promise<ConnectionView[]>;
  onConnections(listener: (connections: ConnectionView[]) => void): () => void;
  /** Checks every connection, or only the one named, and returns all their models; also pushed after automatic re-checks. */
  catalog(connectionId?: string): Promise<CatalogResult[]>;
  onCatalog(listener: (catalog: CatalogResult[]) => void): () => void;
  /**
   * Looks for servers at the runtimes' default addresses. One whose own endpoints confirm a runtime is listed
   * as that runtime, unless the person removed it before. The rest are returned as suggestions.
   */
  detect(): Promise<FoundServer[]>;
  /** Lists a found server: as its runtime when confirmed, else as an OpenAI-compatible server. */
  addFound(baseUrl: string): Promise<ConnectionView | undefined>;
  /** Stops suggesting a found server at this address. */
  ignoreFound(baseUrl: string): Promise<void>;
  /** Sets a connection up as the runtime its server identified as. Returns the connection, which may have a new ID. */
  switchToIdentified(id: string): Promise<ConnectionView>;
  /** Keeps the connection's runtime although its server identified as another; asks again only for a different one. */
  keepRuntime(id: string): Promise<void>;
  /** Lists a runtime at its default address, chosen from Add server. */
  addRuntime(id: RuntimeId): Promise<void>;
  checkServer(draft: ServerDraft): Promise<ServerCheck>;
  /** Checks, then saves the server when it answers or is starting. */
  addServer(draft: ServerDraft): Promise<ServerCheck>;
  updateConnection(id: string, edit: ConnectionEdit): Promise<ConnectionView>;
  /** Saves the order the person dragged the servers into; the model lists follow it. */
  reorderConnections(ids: string[]): Promise<void>;
  /** A vLLM server's load and cache, for display; undefined for other runtimes. */
  serverInfo(id: string): Promise<ServerInfo | undefined>;
  /** What was last measured for each model of an Ollama connection: replies it wrote at once, up to `cap`. */
  ollamaMeasured(id: string): Promise<{ model: string; cap: number; served: number }[]>;
  /** Removes a server with its saved key, headers and signed query. */
  removeConnection(id: string): Promise<void>;
  testConnection(id: string, test: ConnectionTest): Promise<RuntimeProbe>;
  shellView(chatId: string, ephemeral?: boolean): Promise<ShellView[]>;
  onShellUpdate(listener: (event: { chatId: string; record: ShellView }) => void): () => void;
  stopShell(chatId: string, id: string): Promise<void>;
  childView(chatId: string, ephemeral?: boolean): Promise<ChildView>;
  readyChildChats(): Promise<string[]>;
  onChildChanged(listener: (event: { chatId: string; view: ChildView }) => void): () => void;
  stopChildren(chatId: string, request: string, id?: string): Promise<void>;
  startChat(id: string, body: string): Promise<void>;
  /** Summarizes a runtime conversation's older turns now. `body` is a chat request without settings. */
  compactChat(body: string): Promise<CompactResult>;
  /**
   * Undoes the agent's edits to files in a chat (lib/file-undo), in its project's folders as saved in the main
   * process. Each file is put back, deleted or skipped with the reason.
   */
  undoEdits(chatId: string, projectId: string | undefined, files: FileUndo[]): Promise<UndoResult[]>;
  cancelChat(id: string): void;
  stopApproval(chatId: string, ephemeral?: boolean): Promise<void>;
  dismissTodos(chatId: string, listId: string): void;
  editPlan(edit: PlanEdit): Promise<PlanProposal | undefined>;
  /** The chats on screen now (the open chat and an open side chat), so their requests go first. */
  showChats(ids: string[]): void;
  /** Keeps an attached document in the app's data folder; the message then refers to it as `attachment:<id>`. */
  saveAttachment(name: string, mediaType: string, data: ArrayBuffer): Promise<{ id: string; size: number }>;
  /** HEIC or TIFF bytes as PNG, converted by macOS (the window cannot decode them). Refused on other systems. */
  convertImage(data: Uint8Array): Promise<Uint8Array>;
  /** A sent document's bytes, to show it; nothing for one no longer kept or too large to show. */
  readAttachment(id: string): Promise<AttachmentRead>;
  /** The text the model read from a sent document, when it was kept. */
  readAttachmentText(id: string): Promise<AttachmentText>;
  /** Saves a copy of a sent document where the person chooses in the save dialog. */
  saveAttachmentCopy(id: string, filename: string): Promise<"saved" | "canceled" | "missing">;
  /** Saves an exported chat (lib/chat-export) where the person chooses in the save dialog; the copy is not encrypted. */
  exportChat(filename: string, format: ChatExportFormat, text: string): Promise<"saved" | "canceled">;
  onChatEvent(listener: (event: ChatEvent) => void): () => void;
  /** Names a chat with its own model from its first exchange (harness/title); undefined when it could not. */
  titleChat(body: string): Promise<string | undefined>;
  /** Shows a system notification when the window is in the background; nothing when it is in front. */
  notify(notice: ChatNotice): void;
  /** A notification was clicked: the chat it was about should open. */
  notificationChat(): Promise<string | undefined>;
  takeApprovalAction(chatId: string): Promise<ApprovalNotificationAnswer | undefined>;
  onOpenChat(listener: (chatId: string) => void): () => void;
  onCloseActive(listener: () => void): () => void;
  setTerminalFocused(focused: boolean): void;
  onAgentBrowserNavigation(listener: (event: AgentBrowserNavigation) => void): () => void;
}
declare global {
  interface Window { endurance?: DesktopAPI }
}

/** Electron prefixes errors from the main process; people only need the reason. */
export const ipcMessage = (error: Error) => error.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "");

/** Keep the existing AI SDK stream contract while replacing the Next.js HTTP route. */
export const chatFetch: typeof fetch = async (input, init) => {
  const desktop = window.endurance;
  if (!desktop) throw new Error("Endurance chats run in the desktop app.");
  const id = crypto.randomUUID();
  const signal = init?.signal;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  return new Promise<Response>((resolve, reject) => {
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let finished = false;
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      cancel() { desktop.cancelChat(id); cleanup(); },
    });
    const cleanup = () => { finished = true; unsubscribe(); signal?.removeEventListener("abort", abort); };
    const fail = (error: Error) => { if (finished) return; controller.error(error); reject(error); cleanup(); };
    const abort = () => { desktop.cancelChat(id); fail(new DOMException("Aborted", "AbortError")); };
    const unsubscribe = desktop.onChatEvent((event) => {
      if (event.id !== id || finished) return;
      if (event.type === "headers") resolve(new Response(stream, { status: event.status, headers: event.headers }));
      if (event.type === "chunk") controller.enqueue(encoder.encode(event.chunk));
      if (event.type === "done") { controller.close(); cleanup(); }
      if (event.type === "error") fail(new Error(event.message));
    });
    signal?.addEventListener("abort", abort, { once: true });
    // The main process refuses some requests before they start, such as one to a plain http:// server; the
    // chat shows its reason without Electron's "Error invoking remote method" wrapper.
    desktop.startChat(id, String(init?.body ?? "{}")).catch((error: Error) => fail(new Error(ipcMessage(error))));
    if (signal?.aborted) abort();
  });
};

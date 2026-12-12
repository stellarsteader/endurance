import { CHAT_MIN_WIDTH } from "../src/lib/panel-layout";
import { changeShellState, closeShellState, emptyShellState, mergeShellRecords, validShellControl, type ShellRecord, type ShellState, type ShellView } from "../src/lib/shell-session";
import { childActive, childView, emptyChildren, inMemoryChildren, volatileChildren, type ChildOperation, type ChildRoute, type ChildView } from "../src/lib/children";
import type { ChildWorkerRequest, ShellWorkerEvent } from "./worker";
import { bindBrowserRun, browserMessage, closeBrowserRuns, endBrowserRun, registerBrowserIPC } from "./browser-ipc";
import { browsersRunning, closeBrowsers, sendCloseActive, watchCloseActive } from "./browser-manager";
import { app, BrowserWindow, ipcMain, Menu, MessageChannelMain, nativeImage, net, Notification, protocol, shell, utilityProcess } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent, UtilityProcess, WebContents } from "electron";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { registerModelSettingsIPC } from "./model-settings-ipc";
import { attachWorkspace, registerWorkspaceIPC } from "./workspace-ipc";
import { deleteEphemeralBrowser, history, recordCancel, recordEvent, recordStart, registerHistoryIPC } from "./history-ipc";
import { registerConnectionsIPC, resolveConnection } from "./connections-ipc";
import { InsecureAddressError, validConnectionId } from "../src/lib/connections";
import { answerAttachment, registerAttachmentsIPC } from "./attachments-ipc";
import { registerHfTokenIPC } from "./hf-token";
import { registerFileUndoIPC, routeFileUndo } from "./file-undo-ipc";
import { answerTranscription, audioOnly, failTranscriptions, registerVoiceIPC } from "./voice-ipc";
import { configureIdentity } from "./identity";
import { registerExportIPC } from "./export-ipc";
import { registerTerminalIPC, stopTerminals, terminalsRunning } from "./terminal-ipc";
import { registerUpdatesIPC } from "./updates-ipc";
import { registerStorageIPC } from "./storage-ipc";
import type { ChatEvent, ChatNotice, CompactEvent, CompactResult, TitleEvent } from "../src/lib/desktop";
import type { TextCalibration } from "../src/lib/token-estimate";
import { IMAGE_SIDE } from "../src/lib/attachments";
import { approvalNotification, type ApprovalNotificationAnswer } from "../src/lib/approval-notification";
import { approvalResponse, isApprovalPart, sameApproval, type ApprovalRequest } from "../src/lib/approval-checkpoint";
import type { AttachmentAsk } from "../src/harness/attachments";
import { editPlanRevision, planApprovalId, planKey, validPlanDraft, type PlanEdit, type PlanProposal } from "../src/lib/plans";

const identity = configureIdentity(app);
protocol.registerSchemesAsPrivileged([{ scheme: "endurance", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const clients = new Map<string, WebContents>();
const chatClients = new Map<string, string>();
const childChats = new Map<string, { persistent: boolean; owner: WebContents; projectId?: string }>();
let quitting = false;

function publishChildren(chatId: string, view: ChildView) {
  const savedOwner = childChats.get(chatId)?.owner;
  const owner = savedOwner && !savedOwner.isDestroyed() ? savedOwner : mainWindow?.webContents;
  if (owner && !owner.isDestroyed()) owner.send("child:changed", { chatId, view });
  else if (view.ready && childChats.get(chatId)?.persistent !== false && !quitting && process.platform === "darwin")
    void openWindow(false).catch(() => {});
}

async function changeChildChat(chatId: string, operation: ChildOperation) {
  const chat = childChats.get(chatId);
  if (!chat) throw new Error("This chat is closed.");
  if (chat.persistent) {
    const value = await history("changeChildren", chatId, operation);
    if (operation.op !== "deliver" || ("reports" in value.result && value.result.reports.length)) publishChildren(chatId, value.view);
    return value.result;
  }
  const result = await volatileChildren(chatId, operation);
  if (operation.op !== "deliver" || ("reports" in result && result.reports.length)) publishChildren(chatId, childView(inMemoryChildren.get(chatId)!));
  return result;
}

function childrenOf(chatId: string) {
  return childChats.get(chatId)?.persistent === false
    ? Promise.resolve(childView(inMemoryChildren.get(chatId) ?? emptyChildren()))
    : history("childView", chatId);
}

function clearChildChat(chatId: string) {
  childChats.delete(chatId);
  inMemoryChildren.delete(chatId);
  worker?.postMessage({ type: "child:abort", id: chatId });
}

const localShells = new Map<string, ShellState>();
const shellSnapshots = new Map<string, ShellView[]>();

function publishShell(chatId: string, record: ShellView) {
  const owner = childChats.get(chatId)?.owner;
  const contents = owner && !owner.isDestroyed() ? owner : mainWindow?.webContents;
  shellSnapshots.set(chatId, mergeShellRecords(shellSnapshots.get(chatId) ?? [], [record]));
  if (contents && !contents.isDestroyed()) contents.send("shell:update", { chatId, record });
}

async function shellRecordsOf(chatId: string, ephemeral?: boolean) {
  const stored = ephemeral || childChats.get(chatId)?.persistent === false
    ? localShells.get(chatId)?.records ?? []
    : await history("shellRecords", chatId);
  return mergeShellRecords(stored, shellSnapshots.get(chatId) ?? []);
}

async function workerShellRequest(target: UtilityProcess, chatId: string, type: "shell:stop" | "shell:delete", body?: string) {
  const { port1, port2 } = new MessageChannelMain();
  try {
    await new Promise<void>((resolve) => {
      const exited = () => resolve();
      target.once("exit", exited);
      port1.once("message", () => { target.removeListener("exit", exited); resolve(); });
      port1.start();
      target.postMessage({ type, id: chatId, body }, [port2]);
    });
  } finally { port1.close(); }
}

async function clearChatShells(chatId: string) {
  const target = worker;
  if (target) await workerShellRequest(target, chatId, "shell:delete");
  localShells.delete(chatId);
  shellSnapshots.delete(chatId);
}

function childTarget(target: Partial<ChildRoute> | undefined) {
  if (!target || typeof target.connectionId !== "string" || typeof target.runtimeModelId !== "string") return;
  try {
    const found = resolveConnection(target.connectionId);
    if (found) return { ...target, runtime: found.runtime, connection: found.value, location: found.location, host: found.host };
  } catch {
    // A missing or unavailable feature model leaves the chat model in use.
  }
}
const approvalPorts = new Map<string, Electron.MessagePortMain>();
const closeApprovalPort = (id: string) => {
  approvalPorts.get(id)?.close();
  approvalPorts.delete(id);
  for (const [chatId, request] of chatClients) if (request === id) chatClients.delete(chatId);
};
const startingTodoDismissals = new Map<string, Set<string>>();
const focusedTerminals = new WeakSet<WebContents>();
/** /compact requests waiting for the worker, with the window that asked. */
const compactions = new Map<string, { owner: WebContents; resolve: (result: CompactResult) => void; reject: (error: Error) => void }>();
/** Chat names the worker is writing (harness/title), by request. Each settles with a name or none. */
const titles = new Map<string, { owner: WebContents; resolve: (title: string | undefined) => void }>();
let worker: UtilityProcess | undefined;
/** The chats on screen, as the window last said; a worker started later is told at once. */
let visibleChats: string[] = [];
let mainWindow: BrowserWindow | undefined;
let notificationChat: string | undefined;
const notificationAnswers = new Map<string, ApprovalNotificationAnswer>();
const approvalNotices = new Map<string, Notification>();
function closeApprovalNotice(chatId: string) {
  const notice = approvalNotices.get(chatId);
  approvalNotices.delete(chatId);
  notice?.close();
  notificationAnswers.delete(chatId);
}
const devURL = process.env.ELECTRON_RENDERER_URL;

function trusted(event: IpcMainInvokeEvent | IpcMainEvent) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) throw new Error("Unsupported frame");
  const url = new URL(frame.url);
  if (!(url.protocol === "endurance:" && url.hostname === "app") && !(devURL && url.origin === new URL(devURL).origin)) throw new Error("Unsupported origin");
}
function engine() {
  if (worker) return worker;
  // The worker keeps what it measures about runtimes (such as Ollama's parallel requests) in the app's data folder.
  const child = utilityProcess.fork(join(import.meta.dirname, "worker.js"), [], { serviceName: "Endurance local chat", stdio: "pipe", env: { ...process.env, ENDURANCE_STATE_DIR: app.getPath("userData") } });
  child.on("message", (event: ChatEvent | CompactEvent | TitleEvent | AttachmentAsk | ChildWorkerRequest | ShellWorkerEvent) => {
    // The worker asks for attached documents here: only this process holds the key that opens them.
    if (event.type === "shell:update") {
      if (childChats.has(event.chatId)) publishShell(event.chatId, event.record);
      return;
    }
    if (event.type === "shell:change") {
      void (async () => {
        const chat = childChats.get(event.chatId);
        if (!chat) throw new Error("This chat is closed.");
        if (chat.persistent) return history("changeShells", event.chatId, event.operation);
        const state = localShells.get(event.chatId) ?? emptyShellState();
        localShells.set(event.chatId, state);
        return changeShellState(state, event.operation);
      })().then(
        (record) => {
          if (record && childChats.has(event.chatId)) publishShell(event.chatId, record);
          child.postMessage({ type: "shell:answer", request: event.request, record });
        },
        (error: unknown) => child.postMessage({ type: "shell:answer", request: event.request, error: error instanceof Error ? error.message : "The shell session could not be saved." }),
      ).catch(() => {});
      return;
    }
    if (event.type === "child:request") {
      void changeChildChat(event.chatId, event.operation).then(
        (result) => child.postMessage({ type: "child:answer", request: event.request, result }),
        (error: unknown) => child.postMessage({ type: "child:answer", request: event.request, error: error instanceof Error ? error.message : "The subagent state could not be saved." }),
      ).catch(() => {});
      return;
    }
    if (event.type === "attachment") { void answerAttachment(event).then((answer) => child.postMessage(answer)); return; }
    if (browserMessage(event, child)) return;
    if (answerTranscription(event)) return;
    // Copies of files from before the agent's edits, and undoing those edits (file-undo-ipc).
    if (routeFileUndo(event, child)) return;
    const title = titles.get(event.id);
    if (title) {
      titles.delete(event.id);
      title.resolve(event.type === "titled" ? event.title : undefined);
      return;
    }
    if (event.type === "titled") return;
    const compaction = compactions.get(event.id);
    if (compaction) {
      compactions.delete(event.id);
      if (event.type === "compacted") compaction.resolve(event.result);
      else if (event.type === "error") compaction.reject(new Error(event.message));
      return;
    }
    if (event.type === "compacted") return;
    recordEvent(event);
    const owner = clients.get(event.id);
    if (owner && !owner.isDestroyed()) owner.send("chat:event", event);
    if (event.type === "done" || event.type === "error") { clients.delete(event.id); closeApprovalPort(event.id); endBrowserRun(event.id); }
  });
  child.once("exit", () => {
    worker = undefined;
    for (const [id, owner] of clients) {
      const message = "The local chat process stopped. Retry to reconnect.";
      recordEvent({ id, type: "error", message });
      if (!owner.isDestroyed()) owner.send("chat:event", { id, type: "error", message });
    }
    clients.clear();
    chatClients.clear();
    void history("closeShells").then((entries) => {
      for (const { chatId, records } of entries) for (const record of records) publishShell(chatId, record);
    }).catch(() => {});
    for (const [chatId, state] of localShells) for (const record of closeShellState(state)) publishShell(chatId, record);
    for (const [chatId, records] of shellSnapshots) for (const record of records)
      if (!record.id && record.status === "running") publishShell(chatId, { ...record, running: false, status: "closed", exitCode: null });
    for (const id of approvalPorts.keys()) closeApprovalPort(id);
    void history("interruptChildren").then((entries) => {
      for (const { chatId, view } of entries) publishChildren(chatId, view);
    }).catch(() => {});
    for (const [chatId, state] of inMemoryChildren) if (state.children.some(childActive))
      void changeChildChat(chatId, { op: "interrupt" }).catch(() => {});
    closeBrowserRuns();
    for (const compaction of compactions.values()) compaction.reject(new Error("The local chat process stopped. Try /compact again."));
    compactions.clear();
    for (const title of titles.values()) title.resolve(undefined);
    titles.clear();
    failTranscriptions();
  });
  // Never log request bodies or runtime credentials.
  child.stderr?.on("data", () => {});
  worker = child;
  child.postMessage({ type: "visible", ids: visibleChats });
  return child;
}
/**
 * Images are made ready when they are sent (src/lib/prepare-image), so this only shrinks large ones kept by chats from
 * before that, to the same side. nativeImage reads PNG and JPEG only; any other format is left as it is, and the chat
 * worker sends a note in its place when it is not one runtimes take (harness/chat toMessages).
 */
function prepareImages(request: Record<string, unknown>) {
  if (!Array.isArray(request.messages)) return;
  for (const message of request.messages as { parts?: { type?: string; mediaType?: string; url?: string }[] }[])
    for (const part of message.parts ?? []) {
      if (part.type !== "file" || !part.mediaType?.startsWith("image/") || !part.url?.startsWith("data:")) continue;
      const image = nativeImage.createFromDataURL(part.url);
      if (image.isEmpty()) continue;
      const { width, height } = image.getSize();
      if (Math.max(width, height) <= IMAGE_SIDE) continue;
      const scale = IMAGE_SIDE / Math.max(width, height);
      const resized = image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: "best" });
      // A PNG may be transparent, which JPEG would turn black.
      const png = part.mediaType === "image/png";
      part.url = png ? resized.toDataURL() : `data:image/jpeg;base64,${resized.toJPEG(85).toString("base64")}`;
      part.mediaType = png ? "image/png" : "image/jpeg";
    }
}
function approvalPort(id: string, chatId: string) {
  const { port1, port2 } = new MessageChannelMain();
  approvalPorts.set(id, port1);
  port1.on("message", async ({ data }: { data: ApprovalRequest }) => {
    try {
      let value: unknown;
      if (data.kind === "read") value = await history("pendingApproval", chatId);
      else if (data.kind === "discard") await history("discardApproval", chatId);
      else if (data.kind === "save" && data.checkpoint.chatId === chatId && clients.has(id)) {
        await history("saveApproval", data.checkpoint);
        if (!clients.has(id)) await history("replaceApproval", data.checkpoint);
      } else if (("expected" in data) && data.expected.chatId === chatId && (!data.checkpoint || data.checkpoint.chatId === chatId))
        value = await history("replaceApproval", data.expected, data.checkpoint);
      else throw new Error("This approval does not belong to the chat.");
      if (data.kind === "consume" && value === true) {
        closeApprovalNotice(chatId);
        const next = notificationAnswers.keys().next().value;
        if (next) clients.get(id)?.send("chat:open", next);
      }
      port1.postMessage({ ok: true, value });
    } catch (error) {
      port1.postMessage({ ok: false, error: error instanceof Error ? error.message : "Could not save the approval." });
    }
  });
  port1.start();
  return port2;
}
function cancelOwned(owner: WebContents) {
  for (const [id, client] of clients) if (client === owner) { worker?.postMessage({ id, type: "cancel" }); recordCancel(id); clients.delete(id); closeApprovalPort(id); endBrowserRun(id); }
  for (const [id, compaction] of compactions)
    if (compaction.owner === owner) { worker?.postMessage({ id, type: "cancel" }); compaction.reject(new Error("Cancelled")); compactions.delete(id); }
  for (const [id, title] of titles)
    if (title.owner === owner) { worker?.postMessage({ id, type: "cancel" }); title.resolve(undefined); titles.delete(id); }
}
/**
 * The renderer names a connection; its address, secrets and location come from the saved copy.
 * Folder access and skill text are removed here and only ever filled in by this process.
 * A saved plain http:// address to another computer throws the HTTPS refusal, so nothing is sent to it.
 */
function resolveRuntime(request: Record<string, unknown>) {
  const connectionId = typeof request.connectionId === "string" ? request.connectionId : typeof request.runtime === "string" ? request.runtime : "";
  const resolved = resolveConnection(connectionId);
  if (!resolved) throw new Error("This model's server is no longer listed. Choose another model.");
  Object.assign(request, { connectionId, runtime: resolved.runtime, connection: resolved.value, location: resolved.location, host: resolved.host });
  // Optional feature targets use the same saved connection lookup.
  // An unavailable summary target falls back to the chat model. A refused reader reports the error.
  for (const key of ["reader", "summaryModel"]) {
    const target = request[key] as Record<string, unknown> | undefined;
    delete request[key];
    if (!target || typeof target !== "object" || typeof target.connectionId !== "string" || typeof target.runtimeModelId !== "string") continue;
    try {
      const found = resolveConnection(target.connectionId);
      if (found) request[key] = { ...target, runtime: found.runtime, connection: found.value };
    } catch (error) {
      if (key !== "summaryModel" || !(error instanceof InsecureAddressError)) throw error;
    }
  }
}
async function openWindow(show = true) {
  let bounds: { width?: number; height?: number; x?: number; y?: number } = {};
  try { bounds = JSON.parse(readFileSync(join(app.getPath("userData"), "window.json"), "utf8")); } catch { /* First launch. */ }
  const window = new BrowserWindow({
    width: bounds.width ?? 1360, height: bounds.height ?? 900, x: bounds.x, y: bounds.y,
    minWidth: CHAT_MIN_WIDTH, minHeight: 640, show: false, title: identity.name, backgroundColor: "#1b1b1b",
    titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 14 },
    webPreferences: { preload: join(import.meta.dirname, "../preload/index.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
  });
  mainWindow = window;
  watchCloseActive(window.webContents, window.webContents, () => process.platform !== "darwin" && focusedTerminals.has(window.webContents));
  window.on("page-title-updated", (event) => { event.preventDefault(); window.setTitle(identity.name); });
  if (show) window.once("ready-to-show", () => window.show());
  window.on("close", () => {
    if (!window.isMaximized() && !window.isFullScreen()) writeFileSync(join(app.getPath("userData"), "window.json"), JSON.stringify(window.getBounds()));
    cancelOwned(window.webContents);
  });
  window.webContents.on("render-process-gone", () => {
    focusedTerminals.delete(window.webContents);
    cancelOwned(window.webContents);
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // The app's own window may use the microphone (voice input) and write to the clipboard (copy buttons).
  // Reading the clipboard and everything else stays denied.
  const allowed = new Set(["media", "clipboard-sanitized-write"]);
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => callback(contents === window.webContents && allowed.has(permission) && (permission !== "media" || audioOnly(details))));
  if (devURL) await window.loadURL(devURL);
  else await window.loadURL("endurance://app/index.html");
}
async function revealNotificationChat(chatId: string, show: boolean) {
  notificationChat = chatId;
  if (!mainWindow || mainWindow.isDestroyed()) await openWindow(show);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (show) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  mainWindow.webContents.send("chat:open", chatId);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (mainWindow?.isMinimized()) mainWindow.restore(); mainWindow?.show(); });
  app.whenReady().then(async () => {
    const renderer = resolve(import.meta.dirname, "../renderer");
    protocol.handle("endurance", async (request) => {
      const url = new URL(request.url);
      const file = resolve(renderer, "." + decodeURIComponent(url.pathname));
      if (url.host !== "app" || !file.startsWith(renderer + sep)) return new Response("Not found", { status: 404 });
      const response = await net.fetch(pathToFileURL(file).href);
      const headers = new Headers(response.headers);
      headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https:; connect-src 'self' blob: data:; media-src 'self' blob: data:; frame-src https: http: about: blob:");
      return new Response(response.body, { status: response.status, headers });
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      {
        role: "windowMenu",
        submenu: [
          { role: "minimize" },
          ...(process.platform === "darwin" ? [{ role: "zoom" } as const] : []),
          {
            label: "Close Active",
            accelerator: "CommandOrControl+W",
            // Windows and Linux use before-input-event so a focused shell can receive Ctrl+W.
            registerAccelerator: false,
            click: () => {
              const focused = BrowserWindow.getFocusedWindow();
              if (focused) sendCloseActive(focused.webContents);
            },
          },
          ...(process.platform === "darwin" ? [{ type: "separator" } as const, { role: "front" } as const] : []),
        ],
      },
    ]));
    // Development runs inside the stock Electron.app, whose bundle carries Electron's icon. Packaged builds get
    // resources/icons/icon.icns from electron-builder instead.
    if (!app.isPackaged) app.dock?.setIcon(resolve(import.meta.dirname, "../../resources/icons/icon-dev.png"));
    ipcMain.on("window:terminal-focus", (event, focused: unknown) => {
      trusted(event);
      if (focused === true) focusedTerminals.add(event.sender);
      if (focused === false) focusedTerminals.delete(event.sender);
    });
    registerConnectionsIPC(trusted);
    ipcMain.handle("chat:start", async (event, id: string, body: string) => {
      trusted(event);
      if (typeof id !== "string" || !/^[a-z0-9-]{1,80}$/i.test(id) || typeof body !== "string" || body.length > 32 * 1024 * 1024 || clients.has(id)) throw new Error("Invalid chat request");
      clients.set(id, event.sender);
      let chatId: string | undefined;
      const dismissedTodos = new Set<string>();
      try {
        const request = JSON.parse(body) as Record<string, unknown>;
        chatId = typeof request.id === "string" ? request.id : undefined;
        if (chatId) {
          if (chatClients.has(chatId)) throw new Error("This chat is already replying.");
          chatClients.set(chatId, id);
          startingTodoDismissals.set(chatId, dismissedTodos);
          childChats.set(chatId, {
            persistent: request.approvalEphemeral !== true,
            owner: event.sender,
            projectId: typeof request.projectId === "string" ? request.projectId : undefined,
          });
        }
        // Folder access and skill text come from this process, never from the renderer request.
        const messages = Array.isArray(request.messages) ? request.messages : [];
        const decision = approvalResponse(messages);
        const persistent = request.approvalEphemeral === true ? undefined : chatId;
        if (chatId) {
          const [view, routes] = persistent
            ? await Promise.all([childrenOf(chatId), history("childRoutes", chatId)])
            : [await childrenOf(chatId), Object.fromEntries((inMemoryChildren.get(chatId)?.children ?? []).map(({ id, route }) => [id, route]))];
          const models = request.childModels as Record<string, ChildRoute> | undefined;
          request.childModels = { explore: childTarget(models?.explore), work: childTarget(models?.work) };
          request.childRoutes = Object.fromEntries(Object.entries(routes).map(([id, route]) => [id, childTarget(route)]));
          request.childReady = view.unread || view.active;
          request.shellHistory = (await shellRecordsOf(chatId, !persistent)).filter((record): record is ShellRecord => record.id !== undefined);
        }
        const checkpoint = decision && persistent ? await history("pendingApproval", persistent) : undefined;
        if (checkpoint) {
          const session = await history("session", checkpoint.chatId);
          if (session) request.projectId = session.projectId;
        }
        delete request.approvalUnavailable;
        if (request.runtime || request.connectionId || decision) {
          try {
            resolveRuntime(request);
          } catch (error) {
            if (!decision) throw error;
            request.approvalUnavailable = true;
          }
          await attachWorkspace(request);
          prepareImages(request);
          if (!request.approvalUnavailable) recordStart(id, request);
        }
        const last = messages.at(-1);
        if (last && decision && persistent) {
          const trustedDecision = sameApproval(checkpoint, { ...decision, chatId: persistent });
          const browserRequest = { ...request, browserAvailable: false, messages: [...messages.slice(0, -1), {
            ...last, parts: last.parts.flatMap((part: Parameters<typeof isApprovalPart>[0]) => {
              if (!isApprovalPart(part) || part.toolCallId !== decision.toolCallId) return [part];
              return checkpoint && trustedDecision && !request.approvalUnavailable ? [{ ...part, input: checkpoint.input }] : [];
            }),
          }] };
          bindBrowserRun(id, event.sender, browserRequest);
          request.browserAvailable = browserRequest.browserAvailable;
        } else {
          bindBrowserRun(id, event.sender, request);
        }
        const ports = persistent ? [approvalPort(id, persistent)] : [];
        if (persistent && !decision) {
          await history("discardApproval", persistent).catch(() => {});
          closeApprovalNotice(persistent);
        }
        if (clients.get(id) !== event.sender) {
          closeApprovalPort(id);
          endBrowserRun(id);
          return;
        }
        engine().postMessage({ id, type: "chat", body: JSON.stringify(request), dismissedTodos: [...dismissedTodos] }, ports);
      } catch (error) { clients.delete(id); closeApprovalPort(id); endBrowserRun(id); throw error; }
      finally {
        if (chatId && startingTodoDismissals.get(chatId) === dismissedTodos) startingTodoDismissals.delete(chatId);
      }
    });
    // /compact for a runtime model: the worker writes and returns the summary.
    ipcMain.handle("chat:compact", async (event, body: string) => {
      trusted(event);
      if (typeof body !== "string" || body.length > 32 * 1024 * 1024) throw new Error("Invalid compaction request");
      const request = JSON.parse(body) as Record<string, unknown>;
      if (!request.runtime && !request.connectionId) throw new Error("Only local runtime models can compact a conversation.");
      for (const key of ["workspace", "skills", "skillCatalog", "projectInstructions"]) delete request[key];
      resolveRuntime(request);
      const id = crypto.randomUUID();
      const result = new Promise<CompactResult>((resolve, reject) => compactions.set(id, { owner: event.sender, resolve, reject }));
      engine().postMessage({ id, type: "compact", body: JSON.stringify(request) });
      return result;
    });
    ipcMain.on("chat:visible", (event, ids: unknown) => {
      trusted(event);
      if (!Array.isArray(ids) || ids.length > 8 || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)) return;
      visibleChats = ids;
      worker?.postMessage({ type: "visible", ids });
    });
    // A chat's name from its own model, after its first reply. Only the chat's connection is used; folders,
    // skills and project instructions are not sent.
    ipcMain.handle("chat:title", async (event, body: string) => {
      trusted(event);
      if (typeof body !== "string" || body.length > 4 * 1024 * 1024) throw new Error("Invalid title request");
      const request = JSON.parse(body) as Record<string, unknown>;
      if (!request.runtime && !request.connectionId) return undefined;
      for (const key of ["workspace", "skills", "skillCatalog", "projectInstructions"]) delete request[key];
      resolveRuntime(request);
      const id = crypto.randomUUID();
      const result = new Promise<string | undefined>((resolve) => titles.set(id, { owner: event.sender, resolve }));
      engine().postMessage({ id, type: "title", body: JSON.stringify(request) });
      return result;
    });
    // Notifications only while the window is in the background; in front, the chat itself shows what happened.
    ipcMain.handle("chat:notification-chat", (event) => {
      trusted(event);
      const chatId = notificationChat ?? notificationAnswers.keys().next().value;
      notificationChat = undefined;
      return chatId;
    });
    ipcMain.handle("chat:notification-answer", async (event, chatId: string) => {
      trusted(event);
      const answer = notificationAnswers.get(chatId);
      if (!answer) return;
      notificationAnswers.delete(chatId);
      const current = await history("pendingApproval", chatId);
      if (current?.approvalId === answer.approvalId) return answer;
    });
    ipcMain.on("chat:notify", (event, notice: ChatNotice) => {
      trusted(event);
      if (!Notification.isSupported() || (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())) return;
      if (typeof notice?.chatId !== "string" || typeof notice.title !== "string" || typeof notice.body !== "string") return;
      void (async () => {
        const checkpoint = notice.approvalId && process.platform === "darwin" ? await history("pendingApproval", notice.chatId) : undefined;
        if (notice.approvalId && checkpoint && checkpoint.approvalId !== notice.approvalId) return;
        const preview = notice.approvalId && process.platform === "darwin"
          ? approvalNotification(checkpoint, notice.body.slice(0, 200), app.isPackaged)
          : { title: notice.title.slice(0, 120), body: notice.body.slice(0, 200), actions: [] };
        const shown = new Notification({
          title: preview.title, body: preview.body, silent: notice.sound !== true,
          ...(preview.actions.length ? { actions: preview.actions.map((text) => ({ type: "button" as const, text })) } : {}),
        });
        shown.on("click", () => { void revealNotificationChat(notice.chatId, true); });
        if (notice.title === "Action required") {
          closeApprovalNotice(notice.chatId);
          approvalNotices.set(notice.chatId, shown);
          const forget = () => { if (approvalNotices.get(notice.chatId) === shown) approvalNotices.delete(notice.chatId); };
          shown.once("close", forget);
          shown.once("failed", forget);
        }
        if (checkpoint && preview.actions.length) {
          let answered = false;
          shown.on("action", ({ actionIndex: index }) => {
            if (answered || !preview.actions[index]) return;
            answered = true;
            void (async () => {
              const current = await history("pendingApproval", notice.chatId);
              if (current?.approvalId !== checkpoint.approvalId || notificationAnswers.has(notice.chatId)) return;
              notificationAnswers.set(notice.chatId, { approvalId: current.approvalId, approved: index === 0 });
              await revealNotificationChat(notice.chatId, false);
            })().catch(() => {});
          });
        }
        shown.show();
      })().catch(() => {});
    });
    ipcMain.on("chat:cancel", (event, id: string) => {
      trusted(event);
      if (clients.get(id) !== event.sender) return;
      worker?.postMessage({ id, type: "cancel" }); recordCancel(id); clients.delete(id); closeApprovalPort(id); endBrowserRun(id);
    });
    ipcMain.handle("shell:view", (event, chatId: string, ephemeral?: boolean) => {
      trusted(event);
      return shellRecordsOf(chatId, ephemeral);
    });
    ipcMain.handle("shell:stop", async (event, chatId: string, id: string) => {
      trusted(event);
      if (!validShellControl(id) || childChats.get(chatId)?.owner !== event.sender || !worker) return;
      await workerShellRequest(worker, chatId, "shell:stop", id);
    });
    ipcMain.handle("child:view", (event, chatId: string, ephemeral?: boolean) => {
      trusted(event);
      if (ephemeral && !childChats.has(chatId)) return childView(emptyChildren());
      return childrenOf(chatId);
    });
    ipcMain.handle("child:ready", (event) => {
      trusted(event);
      return history("readyChildren");
    });
    ipcMain.handle("child:stop", async (event, chatId: string, request: string, id?: string) => {
      trusted(event);
      if (childChats.get(chatId)?.owner !== event.sender) return;
      const result = await changeChildChat(chatId, { op: "stop", id, byUser: true, request });
      if ("children" in result) for (const child of result.children ?? [])
        if (child.status === "stopped") worker?.postMessage({ type: "child:abort", id: chatId, body: child.attempt });
    });
    ipcMain.on("chat:dismiss-todos", (event, chatId: unknown, listId: unknown) => {
      trusted(event);
      if (typeof chatId !== "string" || typeof listId !== "string") return;
      const starting = startingTodoDismissals.get(chatId);
      if (starting) starting.add(listId);
      else worker?.postMessage({ type: "dismiss-todos", id: chatId, body: listId });
    });
    ipcMain.handle("chat:stop-approval", async (event, chatId: string, ephemeral?: boolean) => {
      trusted(event);
      if (!ephemeral) await history("discardApproval", chatId);
      closeApprovalNotice(chatId);
      worker?.postMessage({ type: "stop-approval", id: chatId });
    });
    ipcMain.handle("chat:edit-plan", async (event, edit: PlanEdit) => {
      trusted(event);
      const target = worker;
      if (!edit || typeof edit.chatId !== "string" || typeof edit.toolCallId !== "string" ||
          typeof edit.planId !== "string" || !Number.isSafeInteger(edit.revision) || !validPlanDraft(edit.draft)) return;
      const waiting = await history("pendingApproval", edit.chatId);
      if (waiting) {
        if (!waiting.plan || waiting.toolCallId !== edit.toolCallId || planKey(waiting.plan) !== planKey(edit)) return;
        const plan = editPlanRevision(waiting.plan, edit.draft);
        if (plan && await history("replaceApproval", waiting, { ...waiting, input: plan, plan, approvalId: planApprovalId(plan) })) {
          closeApprovalNotice(edit.chatId);
          return plan;
        }
        return;
      }
      if (!target) return;
      const { port1, port2 } = new MessageChannelMain();
      try {
        return await new Promise<PlanProposal | undefined>((resolve) => {
          port1.once("message", ({ data }) => resolve(data));
          port1.once("close", () => resolve(undefined));
          port1.start();
          target.postMessage({ type: "edit-plan", body: JSON.stringify(edit) }, [port2]);
        });
      } finally {
        port1.close();
      }
    });
    ipcMain.handle("models:token-estimate", async (event, connectionId: unknown, model: unknown, reset: unknown) => {
      trusted(event);
      if (!validConnectionId(connectionId) || typeof model !== "string" || !model.trim()) throw new Error("Invalid model.");
      const resolved = resolveConnection(connectionId);
      if (!resolved) throw new Error("This server is no longer listed.");
      const { port1, port2 } = new MessageChannelMain();
      const target = { connectionId, runtime: resolved.runtime, connection: { baseUrl: resolved.value.baseUrl, apiKey: "" }, runtimeModelId: model };
      try {
        return await new Promise<TextCalibration>((resolve, reject) => {
          port1.once("message", ({ data }) => {
            if (data.error) reject(new Error(data.error));
            else resolve(data);
          });
          port1.once("close", () => reject(new Error("The local chat process stopped.")));
          port1.start();
          engine().postMessage({ type: "token-estimate", body: JSON.stringify({ target, reset: reset === true }) }, [port2]);
        });
      } finally {
        port1.close();
      }
    });
    registerModelSettingsIPC(trusted, () => {
      if (clients.size || compactions.size) throw new Error("Stop active generations before changing runtime models.");
    }, resolveConnection);
    ipcMain.on("workspace:move-temporary", (event, id: string, projectId?: string) => {
      trusted(event);
      const chat = childChats.get(id);
      if (chat?.owner === event.sender && !chat.persistent) chat.projectId = typeof projectId === "string" ? projectId : undefined;
    });
    registerWorkspaceIPC(trusted, () => resolveConnection("ollama")?.value, (id, event) => {
      const run = childChats.get(id);
      return run?.owner === event.sender && !run.persistent ? run.projectId : undefined;
    });
    registerHistoryIPC(trusted, () => {
      if (clients.size || compactions.size || [...shellSnapshots.values()].some((records) => records.some(({ status }) => status === "running")) || [...inMemoryChildren.values()].some((state) => state.children.some(childActive)))
        throw new Error("Stop active replies before changing the key.");
    }, async (id) => {
      closeApprovalNotice(id);
      clearChildChat(id);
      const request = chatClients.get(id);
      if (request) { worker?.postMessage({ type: "cancel", id: request }); recordCancel(request); clients.delete(request); closeApprovalPort(request); endBrowserRun(request); }
      worker?.postMessage({ type: "stop-approval", id });
      await clearChatShells(id);
    }, (id) => chatClients.has(id));
    registerAttachmentsIPC(trusted);
    registerFileUndoIPC(trusted, engine);
    registerHfTokenIPC(trusted);
    registerVoiceIPC(trusted, engine);
    registerExportIPC(trusted);
    registerTerminalIPC(trusted);
    registerBrowserIPC(trusted, async (id, owner) => {
      clearChildChat(id);
      await clearChatShells(id);
      return deleteEphemeralBrowser(id, owner);
    });
    registerUpdatesIPC(trusted);
    registerStorageIPC(trusted);
    await openWindow();
    app.on("activate", () => { if (!mainWindow || mainWindow.isDestroyed()) void openWindow(); else mainWindow.show(); });
  });
  // Quitting asks the worker to end its running commands first (they are detached and would outlive it), then ends it.
  // The terminal process ends the person's shells at the same time (terminal-ipc).
  app.on("before-quit", (event) => {
    const child = worker;
    if ((!child && !terminalsRunning() && !browsersRunning()) || quitting) return;
    quitting = true;
    event.preventDefault();
    const chats = new Promise<void>((done) => {
      if (!child) return done();
      const timer = setTimeout(() => { child.kill(); done(); }, 1500);
      child.once("exit", () => { clearTimeout(timer); done(); });
      child.postMessage({ type: "shutdown" });
    });
    void Promise.all([chats, stopTerminals(), closeBrowsers()]).then(() => app.quit());
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}

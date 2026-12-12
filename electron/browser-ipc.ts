import { ipcMain } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent, UtilityProcess, WebContents } from "electron";
import { AccessDenied, Workspace } from "../src/harness/workspace-tools";
import { sanitizePolicy } from "../src/lib/workspace-policy";
import type { AppUIMessage } from "../src/lib/types";
import { browserChat, browserDeadline, deleteBrowserChat, existingBrowserChat, setBrowserLocalGrants, validBrowserChat } from "./browser-manager";
import { browserInput } from "../src/browser/commands";
import { sitesIn } from "../src/browser/policy";
import { PageError } from "../src/browser/page";
import { isBrowserTool } from "../src/browser/types";
import type { BrowserAnswer, BrowserAsk, BrowserCancel } from "../src/browser/bridge";
import type { BrowserBounds } from "../src/lib/browser-api";

type Trust = (event: IpcMainInvokeEvent | IpcMainEvent) => void;
const runs = new Map<string, { chat: string; owner: WebContents; workspace: Workspace; controller: AbortController; requests: Map<number, AbortController> }>();
// Match the workspace search cap before the prompt budget trims the result.
const MAX_RESULT = 1_000_000;

export function bindBrowserRun(run: string, owner: WebContents, request: Record<string, unknown>) {
  request.browserAvailable = false;
  if (!validBrowserChat(request.id)) return;
  setBrowserLocalGrants(request.id, sitesIn(Array.isArray(request.messages) ? request.messages as AppUIMessage[] : [], true));
  if (request.webSearch !== true) return;
  runs.set(run, { chat: request.id, owner, workspace: new Workspace(sanitizePolicy(request.workspace)), controller: new AbortController(), requests: new Map() });
  request.browserAvailable = true;
}

export function endBrowserRun(run: string) {
  const active = runs.get(run);
  runs.delete(run);
  active?.controller.abort();
}

export function forgetBrowserChat(chat: string, owner?: WebContents) {
  for (const active of runs.values()) if (active.chat === chat && (!owner || active.owner === owner)) active.controller.abort();
  return deleteBrowserChat(chat, owner);
}

export function closeBrowserRuns() {
  for (const run of runs.keys()) endBrowserRun(run);
}

export function browserMessage(event: { type: string }, child: UtilityProcess) {
  if (event.type !== "browser:ask" && event.type !== "browser:cancel") return false;
  const message = event as BrowserAsk | BrowserCancel;
  const active = runs.get(message.run);
  if (message.type === "browser:cancel") { active?.requests.get(message.request)?.abort(); return true; }
  const answer = (reply: BrowserAnswer["reply"]) => {
    if (runs.get(message.run) === active) child.postMessage({ type: "browser:answer", request: message.request, reply } satisfies BrowserAnswer);
  };
  if (!active || active.owner.isDestroyed()) {
    answer({ text: "Browser access is unavailable for this request.", failed: true });
    return true;
  }
  if (!Number.isSafeInteger(message.request) || active.requests.has(message.request)) return true;
  const controller = new AbortController();
  active.requests.set(message.request, controller);
  const operation = message.operation;
  const waiting = operation.kind === "run" && operation.tool === "browser_wait_for";
  const signal = browserDeadline(AbortSignal.any([controller.signal, active.controller.signal]), waiting);
  void Promise.resolve().then(() => {
    signal.throwIfAborted();
    const chat = browserChat(active.chat, active.owner);
    return chat.serialize(async () => {
      signal.throwIfAborted();
      if (!isBrowserTool(operation.tool)) throw new Error("Unknown browser tool.");
      const input = browserInput(operation.tool, operation.input);
      if (operation.kind === "check") return chat.check(operation.tool, input, signal);
      const files = operation.tool === "browser_file_upload"
        ? await Promise.all((input.paths ?? []).map((file) => active.workspace.uploadPath(file)))
        : undefined;
      const size = Number.isFinite(operation.size) ? Math.min(MAX_RESULT, Math.max(0, operation.size)) : 0;
      return chat.run(operation.tool, input, operation.stamp, signal, size, operation.grants, files);
    });
  }).then(answer, (error) => {
    let text = "The browser could not complete the request.";
    if (error instanceof AccessDenied || error instanceof PageError) text = error.message;
    else if (signal.aborted) text = "The browser operation timed out or was cancelled.";
    const tabUrl = existingBrowserChat(active.chat, active.owner)?.tabAddress();
    answer(operation.kind === "check" ? { stamp: "", error: text, tabUrl } : { text, failed: true, tabUrl });
  }).finally(() => active.requests.delete(message.request));
  return true;
}

function bounds(value: unknown): BrowserBounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { x, y, width, height, inDrawer } = value as BrowserBounds;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height, inDrawer: inDrawer === true };
}

export function registerBrowserIPC(trusted: Trust, deleteProfile: (id: string, owner: WebContents) => Promise<void>) {
  const get = (event: IpcMainInvokeEvent | IpcMainEvent, id: unknown) => {
    trusted(event);
    if (!validBrowserChat(id)) throw new Error("Invalid browser chat.");
    return browserChat(id, event.sender);
  };
  ipcMain.handle("browser:state", (event, id: unknown) => {
    const chat = get(event, id);
    return { id: chat.id, ...chat.state() };
  });
  ipcMain.on("browser:place", (event, id: unknown, value: unknown) => {
    trusted(event);
    if (validBrowserChat(id)) existingBrowserChat(id, event.sender)?.place(bounds(value));
  });
  ipcMain.handle("browser:control", (event, id: unknown, action: unknown, value: unknown) => {
    if (typeof action !== "string" || !["new", "private", "select", "close", "navigate", "back", "forward", "reload", "stop", "accept", "dismiss"].includes(action))
      throw new Error("Unknown browser control.");
    const chat = get(event, id);
    const input = typeof value === "string" ? value : undefined;
    const signal = browserDeadline(new AbortController().signal);
    // Stop and dialog controls must reach the guest while an agent action is waiting there.
    if (action === "stop" || action === "accept" || action === "dismiss") return chat.control(action, input, signal);
    return chat.serialize(() => chat.control(action, input, signal));
  });
  ipcMain.on("browser:close-chat", (event, id: unknown) => {
    trusted(event);
    if (validBrowserChat(id)) void deleteProfile(id, event.sender).catch(() => {});
  });
}

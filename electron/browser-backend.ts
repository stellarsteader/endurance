import { app, net, session, webContents, WebContentsView } from "electron";
import type { Session, WebContents } from "electron";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PageError, PAGE_TIMEOUT } from "../src/browser/page";
import { browserAddress, browserHost, browserPartition, browserRequest, verifiedBrowserHost, type BrowserHost, type BrowserNavigation } from "../src/browser/policy";
import { Redactor } from "../src/browser/redact";
import { urlKey } from "../src/harness/web";
import type { BrowserBackend, CdpSession } from "../src/browser/types";

export interface EmbeddedContext {
  session: Session;
  private: boolean;
  downloadPath: string;
}

const configured = new WeakMap<Session, { localAllowed: () => ReadonlySet<string> }>();
const navigating = new WeakMap<WebContents, { action: BrowserNavigation; from?: string }>();
const topRequests = new WeakMap<WebContents, { url: string; host: BrowserHost }>();
const running = new WeakMap<Session, Set<BrowserNavigation>>();
const persistentSessions = new Map<string, Session>();

export function resolveBrowserHost(host: string, network: Session | typeof net = net, signal = AbortSignal.timeout(PAGE_TIMEOUT)) {
  return verifiedBrowserHost(host, (address) => new Promise<string[]>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void network.resolveHost(address).then(({ endpoints }) => resolve(endpoints.map((endpoint) => endpoint.address)), reject)
      .finally(() => signal.removeEventListener("abort", abort));
  }));
}

export function startBrowserNavigation(contents: WebContents, action: BrowserNavigation, from?: string) {
  navigating.set(contents, { action, from });
  const actions = running.get(contents.session) ?? new Set<BrowserNavigation>();
  actions.add(action);
  running.set(contents.session, actions);
  return () => { action.finished = true; actions.delete(action); };
}

async function clearSession(isolated: Session) {
  const closed = await Promise.allSettled([isolated.closeAllConnections()]);
  const cleared = await Promise.allSettled([isolated.clearStorageData(), isolated.clearCache(), isolated.clearAuthCache()]);
  const failure = [...closed, ...cleared].find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

export async function clearBrowserProfile(chat: string) {
  const active = persistentSessions.get(chat);
  if (active) {
    await clearSession(active);
    // Electron keeps opened storage contexts alive until quit, even after their tabs close.
    return false;
  }
  const name = browserPartition(chat).slice("persist:".length);
  await rm(join(app.getPath("sessionData"), "Partitions", name), { recursive: true, force: true });
  return true;
}

export function browserURL(value: string) {
  const url = browserAddress(value);
  if (!url) throw new PageError("Enter a full http:// or https:// address.");
  return url;
}

export function embeddedTab(context: EmbeddedContext, opener?: WebContents) {
  const tab = new WebContentsView({
    webPreferences: { session: context.session, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false },
  });
  tab.setVisible(false);
  const contents = tab.webContents;
  const parent = opener && navigating.get(opener);
  if (parent && !parent.action.finished) navigating.set(contents, { action: parent.action, from: parent.from });
  contents.on("will-frame-navigate", (event) => { if (!browserAddress(event.url, event.isMainFrame)) event.preventDefault(); });
  contents.on("will-redirect", (event) => { if (!browserAddress(event.url, event.isMainFrame)) event.preventDefault(); });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const channel = contents.debugger;
  const listeners = new Map<string, Set<Parameters<CdpSession["on"]>[1]>>();
  channel.on("message", (_event, method, params, child) => {
    for (const listener of listeners.get(method) ?? []) listener(params, child || undefined);
  });
  channel.on("detach", () => {
    for (const listener of listeners.get("detach") ?? []) listener({});
    listeners.clear();
  });
  const cdp: CdpSession = {
    async send(method, params, child) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([channel.sendCommand(method, params, child), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new PageError("The browser did not respond in time.")), PAGE_TIMEOUT);
        })]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    on(event, listener) {
      const subscribers = listeners.get(event) ?? new Set();
      subscribers.add(listener);
      listeners.set(event, subscribers);
      return () => { subscribers.delete(listener); };
    },
    detach() { if (channel.isAttached()) channel.detach(); },
  };
  try { channel.attach(); }
  catch (error) { contents.close({ waitForBeforeUnload: false }); throw error; }
  return { tab, session: cdp };
}

export const embeddedBackend: BrowserBackend<EmbeddedContext, WebContentsView> = {
  async createContext(chat, privateMode, localAllowed) {
    const isolated = session.fromPartition(privateMode ? `browser-${randomUUID()}` : browserPartition(chat));
    if (!privateMode) persistentSessions.set(chat, isolated);
    const settings = configured.get(isolated);
    if (settings) settings.localAllowed = localAllowed;
    else {
      const settings = { localAllowed };
      const requests = new Map<number, { action: BrowserNavigation; from?: string }>();
      isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
      isolated.setPermissionCheckHandler(() => false);
      isolated.setDevicePermissionHandler(() => false);
      isolated.setDisplayMediaRequestHandler((_request, answer) => answer({}));
      const checkRequest = async (details: Pick<Electron.OnBeforeRequestListenerDetails, "id" | "url" | "resourceType" | "webContents" | "webContentsId" | "frame" | "initiatorOrigin">, redirect?: string) => {
        const main = details.resourceType === "mainFrame";
        const contents = details.webContents ?? (details.webContentsId === undefined ? undefined : webContents.fromId(details.webContentsId));
        const tab = contents && navigating.get(contents);
        const active = tab && !tab.action.finished ? tab : undefined;
        const request = main ? requests.get(details.id) ?? active : undefined;
        const action = request?.action ?? (main && !contents ? running.get(isolated)?.values().next().value : undefined);
        const top = contents && topRequests.get(contents);
        const from = main ? request?.from ?? active?.from
          : urlKey(details.frame?.top?.url) ?? top?.url ?? details.initiatorOrigin;
        const target = redirect ?? details.url;
        const address = main && action ? new Redactor().url(target) : target;
        const timeout = AbortSignal.timeout(PAGE_TIMEOUT);
        const signal = action ? AbortSignal.any([action.signal, timeout]) : timeout;
        let destination: BrowserHost | undefined;
        const resolve = async (host: string, source?: boolean) => {
          if (source && top && browserHost(top.url) === host) return top.host;
          const location = await resolveBrowserHost(host, isolated, signal);
          if (!source) destination = location;
          return location;
        };
        const allow = await browserRequest(target, main, from, resolve, settings.localAllowed(), action, address);
        const opened = allow && main && !redirect && urlKey(target);
        if (opened) {
          if (contents && destination) topRequests.set(contents, { url: target, host: destination });
          if (action?.signal.aborted) return { cancel: true };
          if (action) {
            action.opened.add(opened);
            requests.set(details.id, { action, from: target });
            if (tab?.action === action) tab.from = target;
          }
        }
        return { cancel: !allow };
      };
      // Electron holds these callbacks while DNS runs. Check redirects before Chromium can follow the response.
      isolated.webRequest.onBeforeRequest((details, answer) => {
        void checkRequest(details).then(answer, () => answer({ cancel: true }));
      });
      isolated.webRequest.onHeadersReceived((details, answer) => {
        const location = [300, 301, 302, 303, 305, 307, 308].includes(details.statusCode) &&
          Object.entries(details.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === "location")?.[1][0];
        if (!location) { answer({}); return; }
        let target: string;
        try { target = new URL(location, details.url).href; } catch { answer({ cancel: true }); return; }
        void checkRequest(details, target).then(answer, () => answer({ cancel: true }));
      });
      isolated.webRequest.onCompleted(({ id }) => { requests.delete(id); });
      isolated.webRequest.onErrorOccurred(({ id }) => { requests.delete(id); });
      configured.set(isolated, settings);
    }
    const downloadPath = privateMode ? await mkdtemp(join(app.getPath("temp"), "endurance-browser-")) : app.getPath("downloads");
    isolated.setDownloadPath(downloadPath);
    return { session: isolated, private: privateMode, downloadPath };
  },
  async closeContext(context) {
    if (!context.private) return;
    try { await clearSession(context.session); }
    finally { await rm(context.downloadPath, { recursive: true, force: true }); }
  },
  async createTab(context) {
    const created = embeddedTab(context);
    // A new view has no renderer until it loads something, and page commands wait for one.
    await created.tab.webContents.loadURL("about:blank");
    return created;
  },
  closeTab(tab) { if (!tab.webContents.isDestroyed()) tab.webContents.close({ waitForBeforeUnload: false }); },
};

import { createHash, randomUUID } from "node:crypto";
import { Redactor } from "../src/browser/redact";
import { BrowserWindow, nativeImage } from "electron";
import type { DownloadItem, WebContents, WebContentsView } from "electron";
import { basename, join } from "node:path";
import { BrowserPage, NavigationError, PAGE_TIMEOUT, PageError, StaleRef } from "../src/browser/page";
import { browserAccess, BrowserNavigation, browserSiteNotFound, localBrowserHost, type BrowserGrants, type BrowserHost } from "../src/browser/policy";
import { fitBrowserText } from "../src/browser/snapshot";
import { urlKey } from "../src/harness/web";
import { base64Size, IMAGE_BYTES, IMAGE_SIDE } from "../src/lib/attachments";
import { MAX_TERMINALS } from "../src/lib/terminal-api";
import type { AgentBrowserNavigation } from "../src/lib/desktop";
import { resolveBrowserHost, browserURL, clearBrowserProfile, embeddedBackend, embeddedTab, startBrowserNavigation, type EmbeddedContext } from "./browser-backend";
import type { BrowserCheck, BrowserInput, BrowserResult, BrowserTabInfo, BrowserTool } from "../src/browser/types";

type Box = import("../src/lib/browser-api").BrowserBounds;
interface Tab {
  id: string;
  page: BrowserPage;
  view: WebContentsView;
  context: EmbeddedContext;
  ready: Promise<void>;
  downloads: Set<DownloadItem>;
  gone?: () => void;
}

const chats = new Map<string, BrowserChat>();
const localGrants = new Map<string, ReadonlySet<string>>();
const deleting = new Map<string, Promise<boolean>>();
const retired = new Set<string>();
const clearedInProcess = new Map<string, boolean>();
const watched = new WeakSet<WebContents>();
const visibleChats = new WeakMap<WebContents, BrowserChat>();
const CLEANUP = new Set<Promise<unknown>>();
// Match the terminal's four live sessions per project.
const MAX_TABS = MAX_TERMINALS;
let nextRef = 0;

export function sendCloseActive(owner: WebContents) {
  if (!owner.isDestroyed()) owner.send("window:close-active");
}

export function watchCloseActive(contents: WebContents, owner: WebContents, passThrough?: () => boolean) {
  contents.on("before-input-event", (event, input) => {
    const mod = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    if (input.type !== "keyDown" || !mod || input.alt || input.shift || input.key.toLowerCase() !== "w" || passThrough?.()) return;
    event.preventDefault();
    if (!input.isAutoRepeat) sendCloseActive(owner);
  });
}

export function setBrowserLocalGrants(id: string, grants: ReadonlySet<string>) {
  if (!retired.has(id)) localGrants.set(id, grants);
}

export function validBrowserChat(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_-]{1,80}$/i.test(value);
}

export class BrowserChat {
  private normal?: Promise<EmbeddedContext>;
  private tabs = new Map<string, Tab>();
  private selected?: string;
  private box?: Box;
  private next = 0;
  private disposed = false;
  private queued = Promise.resolve();

  constructor(readonly id: string, readonly owner: WebContents) {}

  serialize<T>(action: () => Promise<T>) {
    const next = this.queued.then(action);
    this.queued = next.then(() => {}, () => {});
    return next;
  }

  private active() { return this.selected && this.tabs.get(this.selected) || undefined; }

  private publish() {
    if (this.owner.isDestroyed()) return;
    this.owner.send("browser:state", { id: this.id, ...this.state() });
  }

  state(): { tabs: BrowserTabInfo[]; active?: string } {
    const tabs = [...this.tabs.values()].map(({ id, context, view: { webContents: contents }, page }) => {
      const live = !contents.isDestroyed();
      return {
        id, private: context.private, ...page.panelLocation(live ? contents.getTitle() : ""),
        loading: live && contents.isLoading(),
        back: live && contents.navigationHistory.canGoBack(),
        forward: live && contents.navigationHistory.canGoForward(),
        ...(page.dialog ? { dialog: page.redact.text(page.dialog.message), dialogType: page.dialog.type } : {}),
      };
    });
    return { tabs, active: this.selected };
  }

  place(box?: Box) {
    if (box) {
      const previous = visibleChats.get(this.owner);
      if (previous !== this) previous?.place();
      visibleChats.set(this.owner, this);
    } else if (visibleChats.get(this.owner) === this) visibleChats.delete(this.owner);
    this.box = box;
    const window = this.owner.isDestroyed() ? null : BrowserWindow.fromWebContents(this.owner);
    const zoom = this.owner.isDestroyed() ? 1 : this.owner.getZoomFactor();
    const content = window?.getContentBounds();
    for (const tab of this.tabs.values()) {
      const visible = Boolean(content && box && tab.id === this.selected);
      if (!visible && window?.isFocused() && !tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused()) this.owner.focus();
      tab.view.setVisible(visible);
      if (!visible || !box || !content) continue;
      const x = Math.max(0, Math.round(box.x * zoom));
      const y = Math.max(0, Math.round(box.y * zoom));
      tab.view.setBounds({ x, y, width: Math.max(0, Math.min(Math.round(box.width * zoom), content.width - x)), height: Math.max(0, Math.min(Math.round(box.height * zoom), content.height - y)) });
    }
  }

  private select(id: string) {
    if (!this.tabs.has(id)) throw new PageError("That tab is closed or does not exist.");
    this.selected = id;
    this.place(this.box);
    this.publish();
    return this.tabs.get(id)!;
  }

  private install(context: EmbeddedContext, view: WebContentsView, cdp: Awaited<ReturnType<typeof embeddedBackend.createTab>>["session"], popup = false) {
    const window = this.owner.isDestroyed() ? null : BrowserWindow.fromWebContents(this.owner);
    if (this.disposed || !window || this.tabs.size >= MAX_TABS) {
      embeddedBackend.closeTab(view);
      throw new PageError("Close a browser tab before opening another.");
    }
    const { width, height } = window.getContentBounds();
    view.setBounds({ x: 0, y: 0, width: Math.round(width * 0.4), height });
    view.setVisible(false);
    window.contentView.addChildView(view);
    const id = `t${++this.next}`;
    const page = new BrowserPage(cdp, () => `e${++nextRef}`);
    const ready = page.start();
    const tab: Tab = { id, page, view, context, ready, downloads: new Set() };
    void ready.catch(() => { if (this.tabs.has(id)) this.close(id); });
    this.tabs.set(id, tab);
    const contents = view.webContents;
    watchCloseActive(contents, this.owner);
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.alt || input.shift) return;
      const mod = process.platform === "darwin" ? input.meta : input.control;
      const escape = input.key === "Escape" && !mod && this.box?.inDrawer;
      if (!escape && !(mod && ["b", "j"].includes(input.key.toLowerCase()))) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      this.owner.focus();
      if (escape) sendCloseActive(this.owner);
      else this.owner.sendInputEvent({ type: "keyDown", keyCode: input.key.toUpperCase(), modifiers: [process.platform === "darwin" ? "meta" : "control"] });
    });
    contents.on("page-title-updated", () => this.publish());
    contents.on("did-start-loading", () => this.publish());
    contents.on("did-stop-loading", () => this.publish());
    let firstPage = true;
    contents.on("did-navigate", (_event, url) => {
      if (firstPage && urlKey(url)) {
        firstPage = false;
        const history = contents.navigationHistory;
        const entries = history.getAllEntries();
        if (entries.length === 2 && history.getActiveIndex() === 1 && entries[0].url === "about:blank") history.removeEntryAtIndex(0);
      }
      this.publish();
    });
    contents.on("did-navigate-in-page", () => this.publish());
    contents.on("render-process-gone", () => { page.end("The page crashed."); this.publish(); });
    cdp.on("Page.frameNavigated", (event, session) => { if (!session && !event.frame.parentId) this.publish(); });
    for (const event of ["Page.javascriptDialogOpening", "Page.javascriptDialogClosed", "detach"])
      cdp.on(event, () => this.publish());
    contents.setWindowOpenHandler(({ url }) => {
      try { browserURL(url); } catch { return { action: "deny" }; }
      if (this.tabs.size >= MAX_TABS) { page.event("Close a browser tab to open the popup."); return { action: "deny" }; }
      return {
        action: "allow",
        createWindow: () => {
          const opened = embeddedTab(context, contents);
          const child = this.install(context, opened.tab, opened.session, true);
          page.event(`Opened tab ${child.id}.`);
          return opened.tab.webContents;
        },
      };
    });
    const download = (_event: Electron.Event, item: DownloadItem, source: WebContents) => {
      if (source !== contents) return;
      const name = basename(item.getFilename());
      if (context.private) item.setSavePath(join(context.downloadPath, `${randomUUID()}-${name}`));
      tab.downloads.add(item);
      page.event("A download started.", `Download filename: ${name}`);
      item.once("done", () => { tab.downloads.delete(item); this.publish(); });
      this.publish();
    };
    context.session.on("will-download", download);
    tab.gone = () => context.session.removeListener("will-download", download);
    this.select(id);
    if (popup) page.event("A popup opened this tab.");
    return tab;
  }

  private async create(privateMode: boolean) {
    if (this.tabs.size >= MAX_TABS) throw new PageError("Close a browser tab before opening another.");
    const localAllowed = () => localGrants.get(this.id) ?? new Set<string>();
    const context = privateMode ? await embeddedBackend.createContext(this.id, true, localAllowed)
      : await (this.normal ??= embeddedBackend.createContext(this.id, false, localAllowed));
    try {
      const created = await embeddedBackend.createTab(context);
      const tab = this.install(context, created.tab, created.session);
      await tab.ready;
      return tab;
    } catch (error) {
      if (context.private && ![...this.tabs.values()].some((item) => item.context === context)) await embeddedBackend.closeContext(context);
      throw error;
    }
  }

  private close(id: string) {
    const tab = this.tabs.get(id);
    if (!tab) throw new PageError("That tab is closed or does not exist.");
    this.tabs.delete(id);
    tab.gone?.();
    if (tab.context.private) for (const item of tab.downloads) item.cancel();
    if (!this.owner.isDestroyed()) {
      const window = BrowserWindow.fromWebContents(this.owner);
      if (window?.isFocused() && !tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused()) this.owner.focus();
      window?.contentView.removeChildView(tab.view);
    }
    tab.page.detach();
    embeddedBackend.closeTab(tab.view);
    if (tab.context.private && ![...this.tabs.values()].some((other) => other.context === tab.context)) {
      const done = embeddedBackend.closeContext(tab.context).catch(() => {});
      CLEANUP.add(done);
      void done.finally(() => CLEANUP.delete(done));
    }
    if (this.selected === id) this.selected = [...this.tabs.keys()].at(-1);
    this.place(this.box);
    this.publish();
  }

  destroy() {
    this.disposed = true;
    this.place();
    const closed = [...this.tabs.values()].map(({ view: { webContents } }) => webContents.isDestroyed()
      ? Promise.resolve()
      : new Promise<void>((resolve) => webContents.once("destroyed", resolve)));
    for (const id of [...this.tabs.keys()]) this.close(id);
    return Promise.all(closed);
  }

  private target(tool: BrowserTool, input: BrowserInput) {
    return tool === "browser_tabs" && input.action !== "list" ? this.tabs.get(input.tab ?? "") : this.active();
  }

  tabAddress(tab = this.active()) {
    if (!tab || tab.view.webContents.isDestroyed()) return null;
    if (tab.page.errorPage) return "chrome-error:";
    return tab.page.redact.url(tab.page.url);
  }

  async check(tool: BrowserTool, input: BrowserInput, signal: AbortSignal): Promise<BrowserCheck> {
    const tab = this.target(tool, input);
    const create = tool === "browser_navigate" && (!tab || input.new_tab);
    const url = tool === "browser_navigate" ? browserURL(input.url ?? "") : tab?.page.url;
    const key = (tool === "browser_navigate" || !tab?.page.errorPage) && urlKey(url);
    const host = key ? new URL(key).hostname : undefined;
    const state = () => JSON.stringify([tool, input, tab?.id, tab?.page.generation, tab?.page.url, Boolean(tab?.page.dialog), this.selected, host]);
    const before = state();
    const stampOf = (...facts: unknown[]) => createHash("sha256").update(JSON.stringify(facts)).digest("hex");
    const stamp = stampOf(before);
    if (tool === "browser_tabs" && input.action === "list") return { stamp, tabUrl: this.tabAddress() };
    if (!tab && !create) return { stamp, tabUrl: this.tabAddress(), error: "Open a page with browser_navigate or choose an open tab." };
    const address = url && (tab?.page.redact.url(url) ?? new Redactor().url(url));
    const location = host && (await resolveBrowserHost(host, tab?.context.session, signal)).kind;
    signal.throwIfAborted();
    if (host && location === "not-found") return { stamp, host, tabUrl: this.tabAddress(tab), error: browserSiteNotFound(host) };
    const local = location === "local";
    const sensitive = await tab?.page.sensitivity(tool, input).catch((error) => {
      if (error instanceof StaleRef) return undefined;
      throw error;
    });
    if (state() !== before) return { stamp, tabUrl: this.tabAddress(), error: "The browser changed. Take a fresh snapshot." };
    return { stamp: stampOf(stamp, local, sensitive), host, url: address, local, sensitive, tabUrl: this.tabAddress(tab) };
  }

  async run(tool: BrowserTool, input: BrowserInput, stamp: string, signal: AbortSignal, size: number, grants: BrowserGrants, files?: string[]): Promise<BrowserResult> {
    const check = await this.check(tool, input, signal);
    if (check.error) return { text: check.error, failed: true, tabUrl: check.tabUrl };
    if (check.stamp !== stamp) return { text: "The browser changed while this action was waiting. Check the page again.", failed: true, tabUrl: check.tabUrl };
    signal.throwIfAborted();
    if (tool === "browser_tabs" && input.action === "list") return { text: [...this.tabs.values()].map((tab) =>
      `${tab.id}${tab.id === this.selected ? " selected" : ""}${tab.context.private ? " private" : ""}`).join("\n") || "No browser tabs are open." };
    let tab = this.target(tool, input);
    const oldUrl = tab?.page.url;
    const generation = tab?.page.generation;
    let opened = false;
    let sent = false;
    let previous: string | undefined;
    const access = browserAccess(grants);
    const navigation = new BrowserNavigation(access, signal);
    let stop: (() => void) | undefined;
    const openedAddress = ({ page }: Tab) => navigation.opened.has(urlKey(page.url) ?? "") ? page.redact.url(page.url) : undefined;
    const fail = (text: string, incomplete = false): BrowserResult => ({ text, failed: true, incomplete, tabUrl: this.tabAddress(tab) });
    const blocked = () => {
      const block = navigation.blocked;
      if (!block) return undefined;
      const current = tab && !tab.page.errorPage && urlKey(tab.page.url);
      const committed = current && current === urlKey(input.url) && tab?.page.generation !== generation;
      return fail(block.notFound ? browserSiteNotFound(block.notFound) : `The browser stopped before opening ${block.url}. Navigate to that address to open it there.`,
        sent && (tool !== "browser_navigate" || Boolean(committed)));
    };
    const checkedHosts = new Map<string, Promise<BrowserHost>>();
    const read = async (value: string, address?: string, remoteAddress?: string) => {
      const key = urlKey(value);
      if (!key) return false;
      const host = new URL(key).hostname;
      const resolved = checkedHosts.get(host) ?? resolveBrowserHost(host, tab?.context.session, signal);
      checkedHosts.set(host, resolved);
      const location = await resolved;
      signal.throwIfAborted();
      if (location.kind === "not-found") return false;
      const local = location.kind === "local" || Boolean(remoteAddress && localBrowserHost(remoteAddress));
      return access(host, local, address ?? tab?.page.redact.url(value) ?? value);
    };
    try {
      if (tab && tool !== "browser_navigate") stop = startBrowserNavigation(tab.view.webContents, navigation, oldUrl);
      if (tool === "browser_navigate") {
        if (tab?.page.dialog && !input.new_tab) throw new PageError("Handle the pending dialog first with browser_handle_dialog.");
        if (!tab || input.new_tab) {
          tab = await this.create(Boolean(input.private));
          opened = true;
        }
        signal.throwIfAborted();
        stop = startBrowserNavigation(tab.view.webContents, navigation);
        const url = browserURL(input.url!);
        if (!this.owner.isDestroyed()) {
          this.owner.send("browser:agent-navigation", { id: this.id, kind: opened ? "new" : "navigate" } satisfies AgentBrowserNavigation);
        }
        sent = true;
        await tab.page.navigate(url, signal);
      } else if (tool === "browser_tabs") {
        if (this.active()?.page.dialog) throw new PageError("Handle the pending dialog first with browser_handle_dialog.");
        if (input.action === "select") tab = this.select(input.tab!);
        else { this.close(input.tab!); return { text: `Closed tab ${input.tab}.`, needsSnapshot: Boolean(this.active()), changed: true }; }
      } else if (tab && tool === "browser_snapshot") {
        const before = tab.page.url;
        const snapshot = await tab.page.snapshot({ id: tab.id, private: tab.context.private }, Boolean(input.full), size, read);
        const stopped = blocked();
        if (stopped) return stopped;
        if (before !== tab.page.url || generation !== tab.page.generation)
          return fail("The page changed during the snapshot.");
        return { ...snapshot, host: check.host };
      } else if (tab && tool === "browser_take_screenshot") {
        const { image, withheld } = await tab.page.screenshot(Boolean(input.full), read);
        if (tab.page.url !== oldUrl || generation !== tab.page.generation)
          return fail("The page changed during the screenshot.");
        if (!image) return fail(withheld ?? "The browser did not return a screenshot.");
        const snapshot = await tab.page.snapshot({ id: tab.id, private: tab.context.private }, false, size, read);
        const stopped = blocked();
        if (stopped) return stopped;
        if (tab.page.url !== oldUrl || generation !== tab.page.generation)
          return fail("The page changed during the screenshot.");
        const native = nativeImage.createFromDataURL(`data:${image.mediaType};base64,${image.data}`);
        const { width, height } = native.getSize();
        if (!width || !height) return fail("The browser returned an empty screenshot.");
        const scale = Math.min(1, IMAGE_SIDE / Math.max(width, height));
        if (scale === 1 && image.data.length <= IMAGE_BYTES) return { ...snapshot, image, host: check.host };
        const bytes = (scale < 1 ? native.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }) : native).toJPEG(85);
        return bytes.length && base64Size(bytes.length) <= IMAGE_BYTES
          ? { ...snapshot, image: { mediaType: "image/jpeg", data: bytes.toString("base64") }, host: check.host }
          : fail("The screenshot could not fit. Take a viewport screenshot.");
      } else if (tab && ["browser_page_source", "browser_console_messages", "browser_network_requests"].includes(tool)) {
        const result = await tab.page.inspect(tool, input, size, read);
        const stopped = blocked();
        if (stopped) return stopped;
        if (tab.page.url !== oldUrl || generation !== tab.page.generation)
          return fail("The page changed while it was being read.");
        return { ...(tool === "browser_page_source" ? result : fitBrowserText(result, size)), host: check.host };
      } else if (tab) {
        previous = await tab.page.signature();
        if (tab.page.url !== oldUrl || tab.page.generation !== generation)
          return fail("The page changed before the action was sent.");
        sent = true;
        await tab.page.act(tool, input, signal, files, Boolean(check.sensitive), read);
      }
      if (!tab) return fail("The browser action had no active tab.");
      const stopped = blocked();
      if (stopped) return stopped;
      const settled = tool === "browser_tabs" || await tab.page.settle(signal);
      const stoppedWhileLoading = blocked();
      if (stoppedWhileLoading) return stoppedWhileLoading;
      const active = this.active() ?? tab;
      if (tool !== "browser_tabs" && active.page.closed) return fail("The browser driver disconnected. Close this tab and open another one.", sent);
      if (tool !== "browser_tabs" && active.page.errorPage)
        return fail(tool === "browser_navigate" ? "The browser could not open that address." : "The tab is showing a browser error page.", sent && tool !== "browser_navigate");
      if (!settled) return fail("The page did not settle before the deadline.", sent);

      const summary = active !== tab || opened ? `Opened tab ${active.id}.`
        : active.page.url !== oldUrl ? "The browser navigated."
        : tool === "browser_wait_for" ? (input.text || input.text_gone ? "The text condition was met." : "The wait finished.")
        : tool === "browser_tabs" ? `Selected tab ${tab.id}.`
        : active.page.hasEvents || (previous !== undefined && previous !== await active.page.signature()) ? "The page changed."
        : "No page change was detected.";
      this.publish();
      return { text: summary, host: check.host, tabUrl: this.tabAddress(active), openedUrl: openedAddress(active), needsSnapshot: true, changed: true };
    } catch (error) {
      const stopped = blocked();
      if (stopped) return stopped;
      if (signal.aborted) return fail(signal.reason?.name === "TimeoutError" ? "The action did not finish in time." : "The browser operation was cancelled.", sent);
      return fail(error instanceof PageError ? error.message : "The browser could not complete that action.",
        sent && !(error instanceof NavigationError || (error instanceof StaleRef && error.missing)));
    } finally { stop?.(); }
  }

  async control(action: string, value: string | undefined, signal: AbortSignal) {
    const active = this.active();
    if (action === "new" || action === "private") { await this.create(action === "private"); return; }
    if (action === "select") { this.select(value ?? ""); return; }
    if (action === "close") { this.close(value ?? ""); return; }
    if (action === "navigate") {
      const url = browserURL(value ?? "");
      const tab = active ?? await this.create(false);
      await tab.page.navigate(url, signal);
      return;
    }
    if (!active || active.view.webContents.isDestroyed()) return;
    const contents = active.view.webContents;
    if (action === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    if (action === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    if (action === "reload") contents.reload();
    if (action === "stop") contents.stop();
    if (action === "accept" || action === "dismiss") await active.page.act("browser_handle_dialog", { accept: action === "accept", text: value }, signal);
    this.publish();
  }
}


export function existingBrowserChat(id: string, owner: WebContents) {
  const chat = chats.get(id);
  return chat?.owner === owner ? chat : undefined;
}

export function browserChat(id: string, owner: WebContents) {
  if (retired.has(id)) throw new PageError("This chat was deleted.");
  const existing = chats.get(id);
  if (existing) {
    if (existing.owner !== owner) throw new Error("This browser belongs to another window.");
    return existing;
  }
  if (!watched.has(owner)) {
    watched.add(owner);
    const close = () => { for (const [id, chat] of chats) if (chat.owner === owner) closeBrowserChat(id, owner); };
    owner.once("destroyed", close);
    owner.on("render-process-gone", close);
  }
  const chat = new BrowserChat(id, owner);
  chats.set(id, chat);
  return chat;
}

export function closeBrowserChat(id: string, owner?: WebContents) {
  const chat = chats.get(id);
  if (!chat || (owner && chat.owner !== owner)) return;
  chats.delete(id);
  return chat.destroy();
}

export async function deleteBrowserChat(id: string, owner?: WebContents) {
  const chat = chats.get(id);
  if (chat && owner && chat.owner !== owner) return false;
  const pending = deleting.get(id);
  if (pending) return pending;
  const cleared = clearedInProcess.get(id);
  if (cleared !== undefined) return cleared;
  retired.add(id);
  localGrants.delete(id);
  const done = Promise.resolve(closeBrowserChat(id, owner)).then(() => clearBrowserProfile(id)).then((removed) => {
    clearedInProcess.set(id, removed);
    return removed;
  });
  deleting.set(id, done);
  CLEANUP.add(done);
  const finish = () => { deleting.delete(id); CLEANUP.delete(done); };
  void done.then(finish, finish);
  return done;
}

export const browsersRunning = () => chats.size > 0 || CLEANUP.size > 0;
export async function closeBrowsers() {
  const closing = [...chats.keys()].map((id) => closeBrowserChat(id));
  await Promise.allSettled([...closing, ...CLEANUP]);
}

export const browserDeadline = (signal: AbortSignal, waiting = false) => AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT + (waiting ? PAGE_TIMEOUT : 0))]);

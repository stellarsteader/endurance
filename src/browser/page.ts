import { BODY_BYTES, Capture, originOf, RECENT } from "./capture";
import { decodeDom, type DomSnapshot } from "./dom";
import { Redactor } from "./redact";
import { browserHost, browserSiteNotFound, withheldBrowserContent, type BrowserRead } from "./policy";
import { fitBrowserText, Refs, serializeFrame, type AxNode, type BrowserRef } from "./snapshot";
import { urlKey } from "../harness/web";
import { IMAGE_SIDE } from "../lib/attachments";
import type { BrowserInput, BrowserText, BrowserTool, CdpSession } from "./types";

// Match web_fetch's request timeout and the wait poll used for runtime slots.
export const PAGE_TIMEOUT = 30_000;
const POLL_MS = 1000;
// A guess for the quiet period after an input event.
const QUIET_MS = 100;

const keys: Record<string, [string, number]> = {
  Enter: ["Enter", 13], Tab: ["Tab", 9], Escape: ["Escape", 27], Backspace: ["Backspace", 8],
  Delete: ["Delete", 46], Space: ["Space", 32], ArrowUp: ["ArrowUp", 38], ArrowDown: ["ArrowDown", 40],
  ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39], Home: ["Home", 36], End: ["End", 35],
  PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
};
export const BROWSER_KEYS = Object.keys(keys);

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted();
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
  signal.addEventListener("abort", stop, { once: true });
});

export class PageError extends Error {}
export class NavigationError extends PageError {}
export class StaleRef extends PageError {
  constructor(readonly missing = false) { super("The page changed. Use a reference from the fresh snapshot."); }
}

type Frame = { id: string; parent?: string; session?: string; url?: string };
type Dialog = { type: string; message: string; session?: string; url?: string };
export class BrowserPage {
  readonly redact = new Redactor();
  readonly capture: Capture;
  readonly refs: Refs;
  readonly frames = new Map<string, Frame>();
  private attached = new Map<string, string>();
  private pending = new Set<Promise<void>>();
  private mainFrame = "";
  url = "about:blank";
  generation = 0;
  loading = false;
  errorPage = false;
  private unreachableUrl?: string;
  closed = false;
  dialog?: Dialog;
  private events: { text: string; origin: string; observation?: string }[] = [];

  constructor(private cdp: CdpSession, allocate?: () => string) {
    this.refs = new Refs(allocate);
    this.capture = new Capture(cdp, this.redact, () => originOf(this.url), () => this.mainFrame, (id) => this.frameAddress(id));
    cdp.on("Target.attachedToTarget", (p) => {
      const id = p.sessionId as string;
      if (p.targetInfo?.type !== "iframe") return;
      this.attached.set(p.targetInfo.targetId, id);
      const work = this.enable(id).catch(() => { this.event("An embedded frame could not be inspected."); });
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    });
    cdp.on("Target.detachedFromTarget", (p) => {
      for (const [frame, id] of this.attached) if (id === p.sessionId) {
        this.attached.delete(frame);
        this.invalidate(frame, true);
      }
    });
    cdp.on("Page.frameAttached", (p, session) => {
      const existing = this.frames.get(p.frameId);
      this.frames.set(p.frameId, { ...existing, id: p.frameId, parent: p.parentFrameId, session: existing?.session ?? session });
    });
    cdp.on("Page.frameNavigated", (p, session) => {
      const frame = p.frame;
      if (!session && !frame.parentId && this.mainFrame && this.mainFrame !== frame.id) this.invalidate(this.mainFrame, true);
      this.invalidate(frame.id);
      this.frames.set(frame.id, { id: frame.id, parent: frame.parentId ?? this.frames.get(frame.id)?.parent, session, url: frame.url });
      if (!session && !frame.parentId) this.commitMainFrame(frame);
    });
    cdp.on("Page.navigatedWithinDocument", (p, session) => {
      const frame = this.frames.get(p.frameId);
      if (frame) frame.url = p.url;
      if (!session && p.frameId === this.mainFrame) this.url = p.url;
    });
    cdp.on("Page.frameDetached", (p) => this.invalidate(p.frameId, p.reason !== "swap"));
    cdp.on("Page.frameStartedLoading", (p, session) => { if (!session && p.frameId === this.mainFrame) this.loading = true; });
    cdp.on("Page.frameStoppedLoading", (p, session) => { if (!session && p.frameId === this.mainFrame) this.loading = false; });
    cdp.on("Page.javascriptDialogOpening", (p, session) => {
      this.dialog = { type: p.type, message: p.message, session, url: p.url };
      this.event(`Dialog opened: ${p.type}`);
    });
    cdp.on("Page.javascriptDialogClosed", () => { this.dialog = undefined; this.event("Dialog closed."); });
    cdp.on("Inspector.targetCrashed", () => this.end("The page crashed."));
    cdp.on("detach", () => this.end("The browser driver disconnected."));
  }

  event(text: string, observation?: string) {
    this.events.push({ text, origin: originOf(this.url), observation });
    if (this.events.length > RECENT) this.events.shift();
  }
  get hasEvents() { return this.events.some((event) => event.origin === originOf(this.url)); }

  panelLocation(title: string) {
    if (this.errorPage) {
      const address = this.unreachableUrl;
      return { title: address ? browserHost(address) ?? "" : "", url: address ? this.redact.url(address) : "" };
    }
    return { title: this.url === "about:blank" ? "" : this.redact.text(title), url: this.redact.url(this.url) };
  }

  private takeEvents() {
    const origin = originOf(this.url);
    const current = this.events.filter((event) => event.origin === origin);
    this.events = this.events.filter((event) => event.origin !== origin);
    return current;
  }
  end(reason: string) { this.closed = true; this.loading = false; this.changed(); this.event(reason); }
  detach() { this.cdp.detach(); }
  private changed() { this.generation++; this.refs.reset(); }

  private invalidate(frame: string, remove = false) {
    this.generation++;
    this.refs.drop(frame);
    for (const child of [...this.frames.values()]) if (child.parent === frame) this.invalidate(child.id, true);
    if (remove) this.frames.delete(frame);
  }

  async navigate(url: string, signal: AbortSignal) {
    const result = await this.untilDialog(this.cdp.send<{ errorText?: string; isDownload?: boolean }>("Page.navigate", { url }), signal);
    if (!result) throw new PageError("A dialog interrupted navigation.");
    if (result.isDownload) throw new NavigationError("The address started a download.");
    const host = browserHost(url);
    if (host && result.errorText === "net::ERR_NAME_NOT_RESOLVED") throw new NavigationError(browserSiteNotFound(host));
    if (result.errorText) throw new NavigationError(result.errorText === "net::ERR_ABORTED"
      ? "Navigation stopped before the page loaded." : "The browser could not open that address.");
  }

  private async untilDialog<T>(work: Promise<T>, signal: AbortSignal) {
    const stop = () => { off(); signal.removeEventListener("abort", abort); };
    let off = () => {};
    let abort = () => {};
    const interrupted = new Promise<undefined>((resolve, reject) => {
      if (this.dialog) { resolve(undefined); return; }
      off = this.cdp.on("Page.javascriptDialogOpening", () => resolve(undefined));
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try { return await Promise.race([work, interrupted]); }
    finally { stop(); }
  }

  async start() {
    await this.enable();
  }

  private async enable(session?: string) {
    await Promise.all(["Page", "DOM", "Accessibility", "Runtime", "Log", "Network"].map((domain) =>
      this.cdp.send(`${domain}.enable`, domain === "Network" ? { maxTotalBufferSize: BODY_BYTES, maxResourceBufferSize: BODY_BYTES } : undefined, session)));
    const { frameTree } = await this.cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree", undefined, session);
    this.addFrames(frameTree, session);
    await this.cdp.send("Target.setAutoAttach", {
      autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: "iframe" }, { exclude: true }],
    }, session);
  }

  private addFrames(tree: FrameTree, session?: string) {
    const { id, parentId: parent, url } = tree.frame;
    const current = this.frames.get(id);
    this.frames.set(id, { id, parent: parent ?? current?.parent, session, url });
    if (!session && !parent) this.commitMainFrame(tree.frame);
    for (const child of tree.childFrames ?? []) this.addFrames(child, session);
  }

  private commitMainFrame({ id, url, unreachableUrl }: FrameTree["frame"]) {
    this.mainFrame = id;
    this.url = url || "about:blank";
    this.errorPage = Boolean(unreachableUrl) || this.url.startsWith("chrome-error:");
    this.unreachableUrl = urlKey(unreachableUrl) ? unreachableUrl : undefined;
  }

  private assertPage() {
    if (this.closed) throw new PageError("The browser driver disconnected. Close this tab and open another one.");
    if (this.errorPage) throw new PageError("The tab is showing a browser error page.");
  }

  private ref(id?: string) {
    const node = this.refs.get(id);
    if (!node) throw new StaleRef(true);
    return node;
  }

  private async object<T>(node: BrowserRef, fn: string, args: unknown[] = []): Promise<T> {
    const { executionContextId } = await this.cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: node.frame, worldName: "Endurance" }, node.session).catch(() => { throw new StaleRef(); });
    const { object } = await this.cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node.backend, executionContextId }, node.session).catch(() => { throw new StaleRef(); });
    try {
      const result = await this.cdp.send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.callFunctionOn", {
        objectId: object.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true,
      }, node.session);
      if (result.exceptionDetails) throw new PageError("The page could not complete that action.");
      return result.result.value;
    } finally {
      void this.cdp.send("Runtime.releaseObject", { objectId: object.objectId }, node.session).catch(() => {});
    }
  }

  private async evaluate<T>(frame: Frame, expression: string) {
    const { executionContextId } = await this.cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frame.id, worldName: "Endurance" }, frame.session);
    const result = await this.cdp.send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression, contextId: executionContextId, returnByValue: true,
    }, frame.session);
    if (result.exceptionDetails) throw new PageError("The page could not be read.");
    return result.result.value;
  }

  async title() {
    if (this.closed || this.dialog || !this.mainFrame) return "";
    return this.redact.text(await this.evaluate<string>({ id: this.mainFrame }, "document.title").catch(() => ""));
  }

  private async dom() {
    await Promise.all([...this.pending]);
    const sessions = [undefined, ...new Set(this.attached.values())];
    const results = await Promise.allSettled(sessions.map(async (session) => {
      const metrics = await this.cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", undefined, session);
      const { clientWidth, clientHeight } = metrics.cssLayoutViewport;
      const capture = await this.cdp.send<DomSnapshot>("DOMSnapshot.captureSnapshot", { computedStyles: ["cursor"] }, session);
      return decodeDom(capture, clientWidth, clientHeight, this.redact).map((doc) => ({ ...doc, session }));
    }));
    if (results[0]?.status === "rejected") throw results[0].reason;
    return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  }

  private frameAddress(id: string) {
    let frame = this.frames.get(id);
    while (frame?.url && /^(about:(?:blank|srcdoc)$|data:)/i.test(frame.url) && frame.parent)
      frame = this.frames.get(frame.parent);
    const address = frame?.url;
    return address?.startsWith("blob:") ? originOf(address) : address;
  }

  private async frameAccess(id: string, read?: BrowserRead) {
    if (!read || id === this.mainFrame) return { allowed: true };
    const address = this.frameAddress(id);
    return { allowed: Boolean(address && await read(address)), host: address && browserHost(address) };
  }

  async snapshot(tab: { id: string; private: boolean }, full: boolean, size: number, read?: BrowserRead): Promise<BrowserText> {
    this.assertPage();
    const notes = [`URL: ${this.redact.url(this.url)}`, `Tab: ${tab.id}`, `Private: ${tab.private ? "yes" : "no"}`];
    const lines: string[] = [];
    const title = await this.title();
    if (title.trim()) lines.push(`Title: ${title}`);
    if (this.dialog) {
      const { type, message, url, session } = this.dialog;
      notes.push(`A page dialog is open (${type}).`);
      if (!read || (url ? url === this.url || await read(url) : !session)) {
        if (message.trim()) lines.push(message);
      } else notes.push(withheldBrowserContent(url && browserHost(url)));
      return this.snapshotText(notes, lines, size, "Use browser_handle_dialog for the pending dialog.");
    }
    const generation = this.generation;
    const dom = await this.dom();
    const shown = await this.visibleFrames(dom, full);
    const trees = await Promise.all(shown.map(async (doc) => {
      const access = await this.frameAccess(doc.frame, read);
      if (!access.allowed) return { ...doc, nodes: undefined, host: access.host };
      const { nodes } = await this.cdp.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: doc.frame }, doc.session)
        .catch((error) => {
          if (doc.frame === this.mainFrame) throw error;
          return { nodes: [] };
        });
      return { ...doc, nodes, host: undefined };
    }));
    if (generation !== this.generation) throw new PageError("The page changed while it was being read. Take a fresh snapshot.");
    const withheld = new Set<string>();
    for (const doc of trees) {
      if (!doc.nodes) { withheld.add(withheldBrowserContent(doc.host)); continue; }
      const frame = doc.frame !== this.mainFrame;
      if (!full && !frame && (doc.above || doc.below)) notes.push(`Viewport: ${doc.above} px above and ${doc.below} px below.`);
      const tree = serializeFrame(doc.nodes, doc.dom, this.refs, doc.frame, doc.session, full, this.redact);
      if (frame && tree.length) {
        lines.push("- Embedded frame");
        if (!full && (doc.above || doc.below)) lines.push(`  Viewport: ${doc.above} px above and ${doc.below} px below.`);
      }
      lines.push(...(frame ? tree.map((line) => "  " + line) : tree));
    }
    return this.snapshotText([...notes, ...withheld], lines, size,
      full ? "More lines remain. Scroll and take a viewport snapshot." : "More lines remain. Scroll or use browser_snapshot with full set to true.");
  }

  private snapshotText(notes: string[], lines: string[], size: number, cue: string) {
    for (const event of this.takeEvents()) {
      notes.push(`Event: ${event.text}`);
      if (event.observation) lines.push(event.observation);
    }
    return fitBrowserText({ text: this.redact.text(notes.join("\n")), observation: this.redact.text(lines.join("\n")) }, size, cue);
  }

  private async visibleFrames<T extends { frame: string; session?: string; dom: { backend: number; visible: boolean; laidOut: boolean }[] }>(docs: T[], full: boolean) {
    const byFrame = new Map(docs.map((doc) => [doc.frame, doc]));
    const isVisible = async (doc: T): Promise<boolean> => {
      if (doc.frame === this.mainFrame) return true;
      const parentId = this.frames.get(doc.frame)?.parent;
      const parent = parentId && byFrame.get(parentId);
      if (!parent) return full;
      const owner = await this.cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: doc.frame }, parent.session).catch(() => undefined);
      const element = parent.dom.find((item) => owner?.backendNodeId === item.backend);
      return Boolean(element && (full ? element.laidOut : element.visible) && await isVisible(parent));
    };
    const visibility = await Promise.all(docs.map(isVisible));
    return docs.filter((_, index) => visibility[index]);
  }

  async sensitivity(tool: BrowserTool, input: BrowserInput) {
    if (tool === "browser_file_upload") return "Upload project files";
    if (this.closed || this.dialog || !["browser_type", "browser_click", "browser_press_key", "browser_select_option"].includes(tool)) return undefined;
    if (tool === "browser_press_key") {
      if (!["Enter", "Space", "Backspace", "Delete"].includes(input.key ?? "")) return undefined;
      for (const frame of this.frames.values()) {
        if (await this.evaluate<boolean>(frame, `(${sensitiveAction})(document.activeElement, ${JSON.stringify(tool)})`)) return "Use a sensitive form";
      }
      return undefined;
    }
    const node = this.refs.get(input.ref);
    if (!node) return undefined;
    const result = await this.object<boolean>(node, `function (tool) { return (${sensitiveAction})(this, tool); }`, [tool]);
    return result ? "Use a sensitive form" : undefined;
  }

  private async key(name: string, signal: AbortSignal) {
    const info = keys[name];
    if (!info) throw new PageError(`Use one of these keys: ${BROWSER_KEYS.join(", ")}.`);
    const [code, windowsVirtualKeyCode] = info;
    const key = name === "Space" ? " " : name;
    const params = { key, code, windowsVirtualKeyCode };
    await this.untilDialog(this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyDown", ...(name === "Space" ? { text: " " } : name === "Enter" ? { text: "\r" } : {}) }), signal);
    if (this.dialog) return;
    await this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  }

  private async point(node: BrowserRef) {
    const backendNodeId = node.backend;
    await this.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, node.session).catch(() => { throw new StaleRef(); });
    const { quads } = await this.cdp.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId }, node.session);
    for (const quad of quads) {
      const x = quad.filter((_, i) => i % 2 === 0).reduce((sum, value) => sum + value, 0) / 4;
      const y = quad.filter((_, i) => i % 2 === 1).reduce((sum, value) => sum + value, 0) / 4;
      const point = { x: Math.round(x), y: Math.round(y) };
      const hit = await this.cdp.send<{ backendNodeId: number; frameId: string }>("DOM.getNodeForLocation", point, node.session).catch(() => undefined);
      if (!hit) continue;
      if (hit.backendNodeId === backendNodeId || await this.containsHit(node, hit.backendNodeId)) {
        if (!node.session) return point;
        return this.toRoot(node, point);
      }
      const { node: cover } = await this.cdp.send<{ node: { nodeName: string } }>("DOM.describeNode", { backendNodeId: hit.backendNodeId }, node.session);
      throw new PageError(`A ${cover.nodeName.toLowerCase()} covers that element.`);
    }
    throw new PageError("That element has no reachable point. Scroll or use a different reference.");
  }

  private async containsHit(node: BrowserRef, hit: number) {
    const { executionContextId } = await this.cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: node.frame, worldName: "Endurance" }, node.session);
    const objects: string[] = [];
    try {
      for (const backendNodeId of [node.backend, hit]) {
        const { object } = await this.cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId, executionContextId }, node.session);
        objects.push(object.objectId);
      }
      const { result } = await this.cdp.send<{ result: { value: boolean } }>("Runtime.callFunctionOn", {
        objectId: objects[0], functionDeclaration: "function (hit) { for (let el = hit; el; el = el.parentNode ?? el.host) if (el === this) return true; return false; }",
        arguments: [{ objectId: objects[1] }], returnByValue: true,
      }, node.session);
      return result.value;
    } catch {
      return false;
    } finally {
      for (const objectId of objects) void this.cdp.send("Runtime.releaseObject", { objectId }, node.session).catch(() => {});
    }
  }

  private async toRoot(node: BrowserRef, point: { x: number; y: number }) {
    const mapped = { ...point };
    let frame = this.frames.get(node.frame);
    while (frame?.session) {
      const child = [...this.frames.values()].find((item) => this.attached.get(item.id) === frame?.session);
      if (!child) throw new PageError("The embedded frame moved. Take a fresh snapshot.");
      const parent = child.parent ? this.frames.get(child.parent) : undefined;
      const { backendNodeId } = await this.cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: child.id }, parent?.session);
      const { model } = await this.cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId }, parent?.session);
      mapped.x += model.content[0];
      mapped.y += model.content[1];
      const hit = await this.cdp.send<{ backendNodeId: number; frameId: string }>("DOM.getNodeForLocation",
        { x: Math.round(mapped.x), y: Math.round(mapped.y) }, parent?.session);
      if (hit.backendNodeId !== backendNodeId && hit.frameId !== child.id) throw new PageError("Another element covers the embedded frame.");
      frame = parent;
    }
    return { x: Math.round(mapped.x), y: Math.round(mapped.y) };
  }

  async act(tool: BrowserTool, input: BrowserInput, signal: AbortSignal, files?: string[], sensitiveAllowed = true, read?: BrowserRead) {
    this.assertPage();
    signal.throwIfAborted();
    if (this.dialog && tool !== "browser_handle_dialog") throw new PageError("Handle the pending dialog first with browser_handle_dialog.");
    if (tool === "browser_handle_dialog") {
      if (!this.dialog) throw new PageError("There is no pending dialog.");
      await this.cdp.send("Page.handleJavaScriptDialog", { accept: input.accept, ...(input.text !== undefined ? { promptText: input.text } : {}) }, this.dialog.session);
      return;
    }
    const start = this.generation;
    const url = this.url;
    const confirm = async () => {
      signal.throwIfAborted();
      if (!sensitiveAllowed && await this.sensitivity(tool, input))
        throw new PageError("The page now requires approval for this action.");
      if (this.generation !== start || this.url !== url) throw new StaleRef();
      signal.throwIfAborted();
    };
    if (tool === "browser_press_key") {
      await confirm();
      return this.key(input.key ?? "", signal);
    }
    if (tool === "browser_wait_for") return this.wait(input, signal, read);
    if (tool === "browser_scroll") {
      const point = input.ref ? await this.point(this.ref(input.ref)) : await this.wheelPoint();
      const amount = input.amount ?? (await this.wheelPoint()).height;
      const dx = input.direction === "left" ? -amount : input.direction === "right" ? amount : 0;
      const dy = input.direction === "up" ? -amount : input.direction === "down" ? amount : 0;
      signal.throwIfAborted();
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX: dx, deltaY: dy });
      return;
    }
    const node = this.ref(input.ref);
    if (tool === "browser_click" || tool === "browser_hover") {
      const point = await this.point(node);
      signal.throwIfAborted();
      await this.untilDialog(this.cdp.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved" }), signal);
      if (tool === "browser_hover") return;
      for (let clickCount = 1; clickCount <= (input.double ? 2 : 1); clickCount++) {
        if (this.dialog) return;
        await confirm();
        await this.untilDialog(this.cdp.send("Input.dispatchMouseEvent", { ...point, button: "left", type: "mousePressed", clickCount }), signal);
        if (this.dialog) return;
        await this.untilDialog(this.cdp.send("Input.dispatchMouseEvent", { ...point, button: "left", type: "mouseReleased", clickCount }), signal);
        if (this.dialog) break;
      }
      return;
    }
    if (tool === "browser_type") {
      await confirm();
      const selected = await this.object<boolean>(node, `function () {
        if (!this.isContentEditable && !this.matches("input:not([type=file]),textarea")) return false;
        this.focus();
        if (this.isContentEditable) {
          const selection = this.ownerDocument.getSelection();
          const range = this.ownerDocument.createRange();
          range.selectNodeContents(this);
          selection.removeAllRanges();
          selection.addRange(range);
        } else { try { this.select(); } catch { return false; } }
        return this.matches(":focus");
      }`);
      if (!selected) throw new PageError("That reference is not a focused text field.");
      await confirm();
      if (input.text) await this.untilDialog(this.cdp.send("Input.insertText", { text: input.text }), signal);
      else await this.key("Backspace", signal);
      if (input.submit && !this.dialog) {
        if (this.generation !== start || this.url !== url) return;
        if (!sensitiveAllowed && await this.sensitivity("browser_press_key", { key: "Enter" }))
          throw new PageError("Text was entered. The form changed and submitting it now requires approval.");
        signal.throwIfAborted();
        await this.key("Enter", signal);
      }
    } else if (tool === "browser_select_option") {
      await confirm();
      const selected = await this.object<boolean>(node, `function (values) {
        if (this.localName !== "select" || this.disabled || (!this.multiple && values.length !== 1)) return false;
        const options = [...this.options];
        if (values.some(value => !options.some(option => option.value === value && !option.matches(":disabled")))) return false;
        for (const option of options) option.selected = values.includes(option.value);
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }`, [input.values]);
      if (!selected) throw new PageError("The select does not offer those values.");
    } else if (tool === "browser_file_upload" && files?.length) {
      signal.throwIfAborted();
      await this.cdp.send("DOM.setFileInputFiles", { backendNodeId: node.backend, files }, node.session);
    }
  }

  private async wheelPoint() {
    const { cssLayoutViewport: view } = await this.cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
    return { x: Math.floor(view.clientWidth / 2), y: Math.floor(view.clientHeight / 2), height: view.clientHeight };
  }

  async wait(input: BrowserInput, signal: AbortSignal, read?: BrowserRead) {
    const start = Date.now(), timeout = Math.min(PAGE_TIMEOUT, (input.seconds ?? PAGE_TIMEOUT / 1000) * 1000);
    do {
      signal.throwIfAborted();
      if (this.dialog) return;
      const tests = [input.text, input.text_gone];
      if (tests.some((text) => text !== undefined)) {
        const matches = await Promise.all([...this.frames.values()].map(async (frame) =>
          (await this.frameAccess(frame.id, read)).allowed ? this.evaluate<boolean[]>(frame,
            `(${JSON.stringify(tests)}).map(value => value !== null && (document.body?.innerText ?? "").includes(value))`).catch(() => [false, false]) : [false, false]));
        if ((!input.text || matches.some(([found]) => found)) && (!input.text_gone || !matches.some(([, found]) => found))) return;
      } else if (Date.now() - start >= timeout) return;
      const remaining = timeout - (Date.now() - start);
      if (remaining <= 0) break;
      await sleep(Math.min(POLL_MS, remaining), signal);
    } while (true);
    throw new PageError("The wait ended before the requested text condition was met.");
  }

  async signature() {
    if (!this.mainFrame || this.closed || this.dialog) return undefined;
    return this.evaluate<string>({ id: this.mainFrame }, `(${documentSignature})()`).catch(() => undefined);
  }

  async settle(signal: AbortSignal) {
    const end = Date.now() + PAGE_TIMEOUT;
    let previous = "";
    for (;;) {
      await sleep(QUIET_MS, signal);
      if (this.dialog || this.closed || this.errorPage) return true;
      if (!this.loading) {
        const state = await this.signature() ?? "";
        if (state && state === previous && !this.loading) return true;
        previous = state;
      } else previous = "";
      if (Date.now() >= end) return false;
    }
  }

  async source(ref: string | undefined, size: number, read?: BrowserRead): Promise<BrowserText> {
    await this.dom();
    const node = ref ? this.ref(ref) : undefined;
    if (node) {
      const access = await this.frameAccess(node.frame, read);
      if (!access.allowed) return { text: withheldBrowserContent(access.host) };
    }
    const fn = `function (cap) { return (${cleanSource})(this).slice(0, cap); }`;
    const text = node ? await this.object<string>(node, fn, [BODY_BYTES])
      : await this.evaluate<string>({ id: this.mainFrame }, `(${cleanSource})(document.documentElement).slice(0, ${BODY_BYTES})`);
    const clean = this.redact.text(text);
    if (clean.length <= size && text.length < BODY_BYTES) return { text: "", observation: clean };
    const notice = "Page source was shortened. Use a reference to read a smaller element.";
    return { text: notice, observation: clean.slice(0, Math.max(0, size - notice.length - 1)) };
  }

  async screenshot(full: boolean, read: BrowserRead) {
    this.assertPage();
    if (this.dialog) throw new PageError("Handle the pending dialog first with browser_handle_dialog.");
    await Promise.all([...this.pending]);
    const generation = this.generation;
    const frames = [...this.frames.values()];
    const access = await Promise.all(frames.map((frame) => this.frameAccess(frame.id, read)));
    if (generation !== this.generation) throw new PageError("The page changed during the screenshot.");
    const withheld = access.filter((frame) => !frame.allowed).map((frame) => withheldBrowserContent(frame.host));
    if (withheld.length) return { withheld: [...new Set(withheld)].join("\n") };
    const mask = (frame: Frame, hide: boolean) => this.evaluate(frame, `(${maskFields})(${hide})`);
    try {
      await Promise.all(frames.map((frame) => mask(frame, true)));
      const image = await this.captureImage(full);
      if (generation !== this.generation) throw new PageError("The page changed during the screenshot.");
      return { image };
    } finally {
      await Promise.allSettled(frames.map((frame) => mask(frame, false)));
    }
  }

  private async captureImage(full: boolean) {
    const { cssContentSize, cssVisualViewport } = await this.cdp.send<{
      cssContentSize: { width: number; height: number };
      cssVisualViewport: { width?: number; height?: number; clientWidth: number; clientHeight: number; pageX: number; pageY: number };
    }>("Page.getLayoutMetrics");
    const width = Math.max(1, full ? cssContentSize.width : cssVisualViewport.clientWidth);
    const height = Math.max(1, full ? cssContentSize.height : cssVisualViewport.clientHeight);
    const { data } = await this.cdp.send<{ data: string }>("Page.captureScreenshot", {
      format: "jpeg", quality: 85, fromSurface: true, captureBeyondViewport: full,
      clip: { x: full ? 0 : cssVisualViewport.pageX, y: full ? 0 : cssVisualViewport.pageY, width, height, scale: Math.min(1, IMAGE_SIDE / Math.max(width, height)) },
    });
    return { mediaType: "image/jpeg" as const, data };
  }

  async inspect(tool: BrowserTool, input: BrowserInput, size: number, read?: BrowserRead) {
    this.assertPage();
    if (this.dialog) throw new PageError("Handle the pending dialog first with browser_handle_dialog.");
    if (tool === "browser_page_source") return this.source(input.ref, size, read);
    await this.dom();
    return tool === "browser_console_messages" ? this.capture.messages(input, read) : this.capture.requests(input, read);
  }
}

interface FrameTree {
  frame: { id: string; parentId?: string; url: string; unreachableUrl?: string };
  childFrames?: FrameTree[];
}

export function sensitiveAction(element: Element | null, tool: string) {
  if (!element) return false;
  while (element.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const control = element.closest("button,input,select,textarea");
  const form = (control as HTMLInputElement | null)?.form ?? element.closest("form");
  const field = 'input[type="password" i], [autocomplete~="current-password" i], [autocomplete~="new-password" i], [autocomplete~="one-time-code" i], [autocomplete*="cc-" i]';
  if (tool === "browser_click" && !(control?.matches('button:not([type]), button[type=submit i], input[type=submit i], input[type=image i]') ||
    control?.matches(field) || element.closest('[role="button"],[onclick]') || (element === form))) return false;
  return element.matches(field) || Boolean(form && ([...form.elements].some((input) => input.matches(field)) || form.querySelector(field)));
}

function cleanSource(element: Element) {
  const copy = element.cloneNode(true) as Element;
  for (const node of [copy, ...copy.querySelectorAll("*")]) {
    const name = node.getAttribute("name") ?? "";
    const autocomplete = node.getAttribute("autocomplete") ?? "";
    if (/password|one-time-code|cc-/i.test(autocomplete) || /password/i.test(node.getAttribute("type") ?? "") ||
      /password|passwd|secret|credential|token|api[-_]?key|cookie|otp/i.test(name)) {
      if (node.hasAttribute("value")) node.setAttribute("value", "<redacted>");
      if (node.localName === "textarea") node.textContent = "<redacted>";
    }
    for (const attr of [...node.attributes]) if (/authorization|api[-_]?key|token|secret|credential|password|cookie/i.test(attr.name)) node.setAttribute(attr.name, "<redacted>");
  }
  return copy.outerHTML;
}

function maskFields(hide: boolean) {
  const world = globalThis as typeof globalThis & { enduranceMasks?: [HTMLElement, string, string][] };
  if (!hide) {
    for (const [element, previous, priority] of world.enduranceMasks ?? []) {
      if (previous) element.style.setProperty("visibility", previous, priority);
      else element.style.removeProperty("visibility");
    }
    delete world.enduranceMasks;
    return;
  }
  const masks: [HTMLElement, string, string][] = [];
  world.enduranceMasks = masks;
  const roots: (Document | ShadowRoot)[] = [document];
  for (const root of roots) {
    for (const node of root.querySelectorAll<HTMLElement>("*")) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (!node.matches('input[type="password" i], [autocomplete~="current-password" i], [autocomplete~="new-password" i], [autocomplete~="one-time-code" i], [autocomplete*="cc-" i]')) continue;
      masks.push([node, node.style.getPropertyValue("visibility"), node.style.getPropertyPriority("visibility")]);
      node.style.setProperty("visibility", "hidden", "important");
    }
  }
}

function documentSignature() {
  const world = globalThis as typeof globalThis & { enduranceChanges?: { count: number } };
  if (!world.enduranceChanges) {
    const changes = { count: 0 };
    new MutationObserver(() => { changes.count++; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener("input", () => { changes.count++; }, true);
    world.enduranceChanges = changes;
  }
  return JSON.stringify([document.readyState, world.enduranceChanges.count, scrollX, scrollY]);
}

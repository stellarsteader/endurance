import { Redactor, credentialName } from "./redact";
import { browserHost, withheldBrowserContent, type BrowserRead } from "./policy";
import type { CdpSession, BrowserInput, BrowserText } from "./types";

// A guess for how much recent activity remains useful after a page loads.
export const RECENT = 512;
// The desktop's model-service JSON limit also bounds text bodies pulled from CDP.
export const BODY_BYTES = 4 * 1024 * 1024;
// Match the default workspace file excerpt.
const LOG_CHARS = 16_000;

function add<T>(list: T[], entry: T) {
  list.push(entry);
  if (list.length > RECENT) list.shift();
}

interface NetworkEntry {
  id: string;
  scope: string;
  requestId: string;
  session?: string;
  url: string;
  address: string;
  remoteAddress?: string;
  method: string;
  started: number;
  time?: number;
  size?: number;
  status?: number;
  type?: string;
  mime?: string;
  request?: Record<string, string>;
  response?: Record<string, string>;
  sent?: boolean;
  finished?: boolean;
  failed?: string;
}

export class Capture {
  private console: { scope: string; level: string; text: string; address?: string }[] = [];
  private network: NetworkEntry[] = [];
  private next = 0;
  private headerExtra = new Map<string, Record<string, string>>();
  private responseExtra = new Map<string, Record<string, string>>();

  constructor(private cdp: CdpSession, private redact: Redactor, private scope: () => string, rootFrame: () => string, frameAddress: (id: string) => string | undefined) {
    const log = (level: string, text: unknown, address?: string) => add(this.console, { scope: scope(), level, text: String(text ?? "").slice(0, LOG_CHARS), address });
    const key = (id: unknown, session?: string) => JSON.stringify([id, session]);
    const frames = new Map<string, string>();
    const consoleAddress = (id: unknown, session?: string) => {
      const frame = frames.get(key(id, session));
      return frame && frameAddress(frame);
    };
    const find = (id: string, session?: string) => this.network.findLast((entry) => entry.requestId === id && entry.session === session);
    const extra = (cache: Map<string, Record<string, string>>, id: string, headers: Record<string, unknown>, session?: string) => {
      const clean = redact.headers(headers);
      cache.set(key(id, session), clean);
      if (cache.size > RECENT) cache.delete(cache.keys().next().value!);
      return clean;
    };
    cdp.on("Runtime.executionContextCreated", (p, session) => {
      if (p.context?.auxData?.frameId) frames.set(key(p.context.id, session), p.context.auxData.frameId);
    });
    cdp.on("Runtime.executionContextDestroyed", (p, session) => frames.delete(key(p.executionContextId, session)));
    cdp.on("Runtime.executionContextsCleared", (_p, session) => {
      for (const id of frames.keys()) if (JSON.parse(id)[1] === (session ?? null)) frames.delete(id);
    });
    cdp.on("Runtime.consoleAPICalled", (p, session) => log(p.type, (p.args ?? []).map((arg: { value?: unknown; description?: string }) =>
      typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value) ?? arg.description).join(" "), consoleAddress(p.executionContextId, session)));
    cdp.on("Runtime.exceptionThrown", (p, session) => log("error", p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text,
      consoleAddress(p.exceptionDetails?.executionContextId, session)));
    cdp.on("Log.entryAdded", (p) => log(p.entry?.level ?? "info", p.entry?.text));
    cdp.on("Network.requestWillBeSentExtraInfo", (p, session) => {
      const clean = extra(this.headerExtra, p.requestId, p.headers, session);
      const entry = find(p.requestId, session);
      if (entry) entry.request = { ...entry.request, ...clean };
    });
    cdp.on("Network.responseReceivedExtraInfo", (p, session) => {
      const clean = extra(this.responseExtra, p.requestId, p.headers, session);
      const entry = find(p.requestId, session);
      if (entry) entry.response = { ...entry.response, ...clean };
    });
    cdp.on("Network.requestWillBeSent", (p, session) => {
      const previous = find(p.requestId, session);
      if (previous && p.redirectResponse) {
        previous.status = p.redirectResponse.status;
        previous.time = (p.timestamp - previous.started) * 1000;
        previous.response = redact.headers(p.redirectResponse.headers);
      }
      const k = key(p.requestId, session);
      add(this.network, {
        id: `r${++this.next}`, requestId: p.requestId, session,
        scope: !session && p.type === "Document" && p.frameId === rootFrame() ? originOf(p.request.url) : scope(),
        url: redact.url(p.request.url), address: p.request.url, method: p.request.method, started: p.timestamp, type: p.type,
        request: { ...redact.headers(p.request.headers), ...this.headerExtra.get(k) },
        sent: Boolean(p.request.hasPostData),
      });
      this.headerExtra.delete(k);
    });
    cdp.on("Network.responseReceived", (p, session) => {
      const entry = find(p.requestId, session);
      if (!entry) return;
      const k = key(p.requestId, session);
      Object.assign(entry, { status: p.response.status, mime: p.response.mimeType, type: p.type, remoteAddress: p.response.remoteIPAddress,
        response: { ...redact.headers(p.response.headers), ...this.responseExtra.get(k) },
      });
      this.responseExtra.delete(k);
    });
    cdp.on("Network.loadingFinished", (p, session) => {
      const entry = find(p.requestId, session);
      if (entry) Object.assign(entry, { size: p.encodedDataLength, time: (p.timestamp - entry.started) * 1000, finished: true });
    });
    cdp.on("Network.loadingFailed", (p, session) => {
      const entry = find(p.requestId, session);
      if (entry) Object.assign(entry, { failed: p.errorText, time: (p.timestamp - entry.started) * 1000 });
    });
  }

  async messages(input: BrowserInput, read?: BrowserRead): Promise<BrowserText> {
    const level = input.level?.toLowerCase();
    const entries = this.console.filter((entry) => entry.scope === this.scope());
    const access = read && await Promise.all(entries.map((entry) => entry.address ? read(entry.address) : false));
    const lines = entries.filter((_, index) => !access || access[index]).map(({ level, text }) => ({ level, text: this.redact.text(text) }))
      .filter((entry) => (!level || entry.level === level || (level === "warning" && entry.level === "warn"))
        && (!input.contains || entry.text.toLowerCase().includes(input.contains.toLowerCase())))
      .map(({ level, text }) => `${level}: ${text}`);
    const withheld = access ? [...new Set(entries.flatMap((entry, index) => access[index] ? [] : [withheldBrowserContent(entry.address && browserHost(entry.address))]))] : [];
    return { text: withheld.join("\n") || (lines.length ? "" : "No matching console messages."), observation: lines.join("\n") };
  }

  async requests(input: BrowserInput, read?: BrowserRead): Promise<BrowserText> {
    const summary = (entry: NetworkEntry) => this.redact.text(
      `${entry.id} ${entry.method} ${entry.url} ${entry.status ?? entry.failed ?? "pending"} ${entry.type ?? ""} ${entry.size === undefined ? "" : `${entry.size} bytes`} ${entry.time === undefined ? "" : `${Math.round(entry.time)} ms`}`.trim(),
    );
    const current = this.network.filter((entry) => entry.scope === this.scope());
    const canRead = (entry: NetworkEntry) => !read || read(entry.address, entry.url, entry.remoteAddress);
    if (!input.id) {
      const access = await Promise.all(current.map(canRead));
      const lines = current.filter((entry, index) => access[index] &&
        (!input.contains || summary(entry).toLowerCase().includes(input.contains.toLowerCase())) &&
        (!input.method || entry.method.toUpperCase() === input.method.toUpperCase()) &&
        (!input.status || entry.status === input.status)).map(summary);
      const withheld = [...new Set(current.flatMap((entry, index) => access[index] ? [] : [withheldBrowserContent(browserHost(entry.address))]))];
      return { text: withheld.join("\n") || (lines.length ? "" : "No matching network requests."), observation: lines.join("\n") };
    }
    const entry = current.find((item) => item.id === input.id);
    if (!entry) return { text: "That request is no longer in the network log." };
    if (!await canRead(entry)) return { text: withheldBrowserContent(browserHost(entry.address)) };
    const latest = this.network.findLast((item) => item.requestId === entry.requestId && item.session === entry.session) === entry;
    const header = (values: Record<string, string> | undefined) => Object.entries(values ?? {})
      .map(([name, value]) => `${name}: ${credentialName(name) ? "<redacted>" : this.redact.text(value)}`).join("\n");
    const contentType = Object.entries(entry.request ?? {}).find(([key]) => key.toLowerCase() === "content-type")?.[1] ?? "";
    const readable = (mime: string) => /^(text\/|application\/(?:[^;]+\+)?(?:json|xml|javascript|x-www-form-urlencoded)(?:;|$))/i.test(mime);
    const notes: string[] = [];
    const observed = [summary(entry)];
    const requestHeaders = header(entry.request), responseHeaders = header(entry.response);
    if (requestHeaders) observed.push(`Request headers:\n${requestHeaders}`);
    if (responseHeaders) observed.push(`Response headers:\n${responseHeaders}`);
    if (entry.sent) {
      if (!readable(contentType)) {
        const length = Object.entries(entry.request ?? {}).find(([key]) => key.toLowerCase() === "content-length")?.[1];
        notes.push(`Request body: ${contentType || "unknown type"}. ${length ? `${length} bytes.` : "Size unavailable."}`);
      }
      else if (latest) {
        const { postData } = await this.cdp.send<{ postData: string }>("Network.getRequestPostData", { requestId: entry.requestId }, entry.session).catch(() => ({ postData: "" }));
        if (Buffer.byteLength(postData) > BODY_BYTES) notes.push("Request body is too large.");
        else if (postData) observed.push(`Request body:\n${this.redact.body(postData)}`);
        else notes.push("Request body unavailable.");
      }
    }
    if (entry.finished) {
      const mime = entry.mime ?? "unknown type";
      if (!readable(mime)) notes.push(`Response body: ${mime}. ${entry.size ?? 0} transferred bytes.`);
      else if (latest && (entry.size ?? BODY_BYTES) <= BODY_BYTES) {
        const result = await this.cdp.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: entry.requestId }, entry.session).catch(() => undefined);
        const size = result && Buffer.byteLength(result.body, result.base64Encoded ? "base64" : "utf8");
        if (!result || !size) notes.push("Response body unavailable.");
        else if (size > BODY_BYTES) notes.push("Response body is too large.");
        else observed.push(`Response body:\n${this.redact.body(result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body)}`);
      } else notes.push("Response body is unavailable or too large.");
    }
    return { text: notes.join("\n"), observation: observed.join("\n") };
  }
}

export function originOf(value: string) {
  try { return new URL(value).origin; } catch { return ""; }
}

/**
 * Web search and page fetch. Portions derived from opencode (MIT; notice: vendor/LICENSE). Search calls Exa's hosted MCP endpoint, which needs no key; an EXA_API_KEY in the
 * environment is used when present. Fetch reads public pages only, so a model cannot reach local services.
 */
export interface WebResult {
  title: string;
  url: string;
  text: string;
}

// dynamicHighlights shares one excerpt budget among all results instead of a fixed amount per page.
const EXA_URL = `https://mcp.exa.ai/mcp?dynamicHighlights=true${process.env.EXA_API_KEY ? `&exaApiKey=${encodeURIComponent(process.env.EXA_API_KEY)}` : ""}`;
const MAX_RESPONSE = 5 * 1024 * 1024;

function payload(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  const data = JSON.parse(trimmed) as { result?: { content?: { text?: string }[] }; error?: { message?: string } };
  if (data.error) throw new Error(`Web search failed: ${String(data.error.message ?? "unknown error").slice(0, 200)}`);
  return data.result?.content?.find((item) => item.text)?.text;
}

/** The hosted endpoint answers as JSON or as server-sent events. */
export function parseSearchResponse(body: string) {
  const direct = payload(body);
  if (direct) return direct;
  for (const line of body.split("\n")) if (line.startsWith("data: ")) {
    const value = payload(line.slice(6));
    if (value) return value;
  }
  return undefined;
}

/** Splits Exa's text answer into results: each starts with "Title:" and has a "URL:" line. */
export function parseResults(text: string): WebResult[] {
  const blocks = text.split(/\n(?=Title: )/);
  return blocks.flatMap((block) => {
    const title = /^Title: (.*)$/m.exec(block)?.[1]?.trim();
    const url = /^URL: (\S+)$/m.exec(block)?.[1]?.trim();
    if (!title || !url || !/^https?:\/\//.test(url)) return [];
    // Exa separates results with a line of dashes.
    const body = block.replace(/^(Title|URL|Published|Author): .*$/gm, "").replace(/^Highlights:\s*$/m, "").replace(/\n-{3,}\s*$/, "").trim();
    return [{ title: title.slice(0, 300), url, text: body }];
  });
}

export async function webSearch(query: string, signal: AbortSignal, transport: typeof fetch = fetch, count = 6) {
  const text = String(query ?? "").trim().slice(0, 400);
  if (text.length < 2) throw new Error("Search for at least two characters.");
  const response = await transport(EXA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      // The hosted tool's schema lists only these two; it picks the search type and excerpt length itself.
      params: { name: "web_search_exa", arguments: { query: text, numResults: count } },
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  });
  if (!response.ok) throw new Error(`Web search failed (HTTP ${response.status}).`);
  const answer = parseSearchResponse(await response.text());
  return { query: text, results: answer ? parseResults(answer) : [], raw: answer ?? "" };
}

/** A host without a leading "www.", which a site adds or drops when it redirects to itself. */
export const siteName = (host: string) => host.toLowerCase().replace(/^www\./, "");

export function urlKey(value: string | undefined) {
  try {
    const url = new URL((value ?? "").trim());
    if (!/^https?:$/.test(url.protocol)) return undefined;
    url.hash = "";
    return url.href;
  } catch { return undefined; }
}

/** Hosts a page fetch may not reach: localhost, private networks and link-local metadata services. */
export function publicHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (host === "::1" || host === "::" || /^(fc|fd|fe80)/.test(host) || host.startsWith("::ffff:")) return false;
  return true;
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (text: string) =>
  text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (match, code: string) =>
    code.startsWith("#") ? String.fromCodePoint(parseInt(code.slice(code[1].toLowerCase() === "x" ? 2 : 1), code[1].toLowerCase() === "x" ? 16 : 10)) : (entities[code.toLowerCase()] ?? match)
  );

/** A link's absolute http(s) address, or none. */
function linkOf(href: string, base: string | undefined) {
  if (href.trim().startsWith("#")) return undefined;
  try {
    const url = new URL(decode(href.trim()), base);
    return /^https?:$/.test(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Links stay as markdown links with absolute addresses, so the model can follow them (agent fetchNeedsApproval). */
export function htmlToText(html: string, base?: string) {
  const text = html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "")
    // The link text is capped so an anchor that is never closed does not make each search run to the end of the page.
    .replace(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]{0,2000}?)<\/a>/gi, (match, double: string | undefined, single: string | undefined, inner: string) => {
      const link = linkOf(double ?? single ?? "", base);
      const label = inner.replace(/<[^>]+>/g, "").trim();
      return link ? (label ? `[${label}](${link})` : link) : inner;
    })
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decode(text)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}

/**
 * A public page as text, whole; the caller takes as much of it as its context has room for. `acrossSites` follows
 * redirects to other sites: safe only for an address the model did not write, since an open redirect passes on
 * whatever the address carries.
 */
export async function webFetch(input: string, signal: AbortSignal, transport: typeof fetch = fetch, redirects = 0, acrossSites = false): Promise<{ url: string; title: string; text: string }> {
  let url: URL;
  try {
    url = new URL(String(input ?? "").trim());
  } catch {
    throw new Error("Use a full http:// or https:// address.");
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Use a public http:// or https:// address.");
  if (!publicHost(url.hostname)) throw new Error("Pages on localhost or a private network cannot be fetched.");
  const response = await transport(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
      Accept: "text/markdown;q=1.0, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1",
    },
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status >= 300 && response.status < 400) {
    const next = response.headers.get("location");
    if (!next || redirects >= 5) throw new Error("The page redirected too many times.");
    const target = new URL(next, url);
    if (!acrossSites && siteName(target.hostname) !== siteName(url.hostname)) throw new Error(`The page moved to ${target.href}, on another site. Fetch that address to open it there.`);
    return webFetch(target.href, signal, transport, redirects + 1, acrossSites);
  }
  if (!response.ok) throw new Error(`The page returned HTTP ${response.status}.`);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_RESPONSE) throw new Error("The page is larger than 5 MB.");
  const type = response.headers.get("content-type") ?? "";
  if (!/text|json|xml|markdown/.test(type)) throw new Error(`This address returns ${type || "binary data"}, not a page.`);
  const raw = new TextDecoder().decode(buffer);
  const text = /html/.test(type) ? htmlToText(raw, url.href) : raw;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1]?.trim().slice(0, 200) ?? url.hostname;
  return { url: url.href, title: htmlToText(title), text };
}

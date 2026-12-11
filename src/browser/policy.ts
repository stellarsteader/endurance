import { isIP } from "node:net";
import { classifyHost } from "../lib/connections";
import { publicHost, siteName, urlKey } from "../harness/web";
import type { AppUIMessage } from "../lib/types";
import type { BrowserCheck } from "./types";

export interface BrowserGrants {
  mode?: string;
  known: string[];
  allowed: string[];
  local: string[];
}

export function sitesIn(messages: AppUIMessage[], local = false) {
  const sites = new Set<string>();
  for (const message of messages)
    if (message?.role === "assistant" && !message.metadata?.copied && Array.isArray(message.parts))
      for (const part of message.parts)
        if (part?.type === "dynamic-tool" && (part.toolName === "fetch_access" || part.toolName === "browser_access") && part.state !== "output-error" && "approval" in part && part.approval?.approved && part.approval.reason !== "once") {
          const input = part.input as { host?: unknown; local?: boolean } | undefined;
          if (typeof input?.host === "string" && input.host && Boolean(input.local) === local) sites.add(input.host);
        }
  return sites;
}

export function localBrowserHost(host: string) {
  return classifyHost(host) !== "public" || !publicHost(host);
}

export function browserHostNeedsApproval(
  target: Pick<BrowserCheck, "host" | "local">,
  mode: string | undefined,
  knownAddress: boolean,
  allowed: ReadonlySet<string>,
  localAllowed: ReadonlySet<string>,
) {
  return Boolean(target.host && (target.local
    ? !localAllowed.has(target.host)
    : mode !== "full" && !knownAddress && !allowed.has(target.host)));
}

export const browserPartition = (chat: string) => `persist:browser-${Buffer.from(chat).toString("hex")}`;

export interface BrowserHost {
  kind: "public" | "local" | "not-found";
  localSource: boolean;
}

export async function verifiedBrowserHost(host: string, resolve: (host: string) => Promise<string[]>): Promise<BrowserHost> {
  const address = host.replace(/^\[|\]$/g, "");
  const addresses = isIP(address) ? [address] : await resolve(address).catch(() => []);
  if (!addresses.length || addresses.some((address) => !isIP(address))) return { kind: "not-found", localSource: false };
  return { kind: localBrowserHost(host) || addresses.some(localBrowserHost) ? "local" : "public", localSource: addresses.every(localBrowserHost) };
}

export const browserSiteNotFound = (host: string) => `No site was found at ${host}.`;

export function browserAccess(grants: BrowserGrants) {
  const known = new Set(grants.known);
  const allowed = new Set(grants.allowed);
  const localAllowed = new Set(grants.local);
  return (host: string, local: boolean, url: string, from?: string) =>
    !browserHostNeedsApproval({ host, local }, grants.mode,
      known.has(urlKey(url) ?? "") || Boolean(from && urlKey(from) && siteName(host) === siteName(new URL(from).hostname)), allowed, localAllowed);
}

type BrowserAccess = ReturnType<typeof browserAccess>;
export type BrowserRead = (url: string, address?: string, remoteAddress?: string) => Promise<boolean>;

export function browserHost(value: string) {
  try { return new URL(value).hostname || undefined; } catch { return undefined; }
}

export const withheldBrowserContent = (host?: string) => host
  ? `Content from ${host} was withheld.`
  : "Content from an unidentified site was withheld.";

export class BrowserNavigation {
  blocked?: { url: string; notFound?: string };
  finished = false;
  readonly opened = new Set<string>();
  constructor(readonly access: BrowserAccess, readonly signal: AbortSignal) {}
}

export function browserAddress(value: string, main = true) {
  if (value === "about:blank" || (!main && /^(about:srcdoc$|blob:|data:)/i.test(value))) return value;
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* An invalid URL has no origin to remember. */ }
  return undefined;
}

export async function browserRequest(
  value: string, main: boolean, from: string | undefined, resolve: (host: string, source?: boolean) => Promise<BrowserHost>,
  localAllowed: ReadonlySet<string>, action?: BrowserNavigation, address = value,
) {
  const target = browserAddress(value, main);
  if (!target) return false;
  const host = browserHost(target);
  if (!host) return true;
  const { kind } = await resolve(host);
  if (kind === "not-found") {
    if (main && action) action.blocked ??= { url: address, notFound: host };
    return false;
  }
  if (main && !action) return true;
  if (main && action) {
    if (action.signal.aborted) return false;
    if (action.access(host, kind === "local", address, from)) return true;
    action.blocked ??= { url: address };
    return false;
  }
  if (kind === "public" || localAllowed.has(host)) return true;
  const top = urlKey(from);
  if (!top) return false;
  const source = await resolve(new URL(top).hostname, true);
  return source.kind === "local" && source.localSource;
}

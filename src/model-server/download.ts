import type { RuntimeConnection } from "../lib/models";
import { requireSecureAddress } from "../lib/connections";
import { fail } from "../features/model-settings/huggingface";

export const MAX_LINE = 64 * 1024;

export function managementURL(input: { connection: RuntimeConnection }): string {
  let url: URL;
  try {
    url = new URL(input.connection.baseUrl);
  } catch {
    return fail("Invalid connected runtime URL.");
  }
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    fail("Invalid connected runtime URL.");
  // Downloads and pulls are built from here rather than from endpoint(), so the HTTPS rule is checked here too.
  requireSecureAddress(url.href);
  // Preserve reverse proxy prefixes, removing only a known inference API suffix.
  return url.href.replace(/\/+$/, "").replace(/\/(?:api\/)?v1$/, "");
}

export function runtimeHeaders(connection: RuntimeConnection): Record<string, string> {
  if (/[\r\n]/.test(connection.apiKey)) fail("Invalid runtime credentials.");
  return {
    ...(connection.headers ?? {}),
    "Content-Type": "application/json",
    ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
  };
}

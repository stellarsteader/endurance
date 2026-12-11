import { parseCompactionStart, type CompactionStart, type ResolvedCompactionStart } from "./compaction-settings";
import { compactLine } from "./models";

const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, minimumSignificantDigits: 1 });
const local = new Intl.NumberFormat();

export type CompactionStartDraft = { unit: CompactionStart["unit"]; text: string };

export function compactionStartDraft(start?: CompactionStart): CompactionStartDraft {
  return {
    unit: start?.unit ?? "percent",
    text: start ? decimal.format(start.value) : "",
  };
}

export function parseCompactionStartDraft({ unit, text }: CompactionStartDraft) {
  const number = text.trim();
  if (!number) return {};
  if (unit === "percent") return parseCompactionStart(`${number}%`);
  if (/^\d{1,3}(?:[,\p{Zs}]\d{3})+$/u.test(number)) {
    return parseCompactionStart(number.replace(/[,\p{Zs}]/gu, ""));
  }
  return number.endsWith("%") ? { error: "invalid-tokens" as const } : parseCompactionStart(number);
}

export const contextTokens = (value: number) => local.format(value);

export function contextPercent(value: number) {
  const text = local.format(value);
  return value > 0 && text === local.format(0) ? value.toLocaleString(undefined, { notation: "scientific" }) : text;
}

export const initialReplyReserve = (window: number | undefined, thinking: boolean) =>
  Math.round((window ?? 0) * (1 - compactLine(thinking)));

export function compactionDescription(start: ResolvedCompactionStart, auto: boolean) {
  if (!auto) return "Automatic compaction is off.";
  if (start.reserveFallback) return "This window is smaller than the reserved tokens. Automatic is used.";
  if (start.pending || start.effectiveTokens === undefined) return "Waiting for this server's context length.";
  const tokens = contextTokens(start.effectiveTokens);
  if (start.limitedBy === "reply-reserve") return `Compacts at ${tokens} tokens to leave room for the response.`;
  if (start.effectivePercent === undefined) return `Compacts at ${tokens} tokens. The server did not report a context length.`;
  return `Compacts at ${tokens} tokens, ${contextPercent(start.effectivePercent)}% of this model's context.`;
}

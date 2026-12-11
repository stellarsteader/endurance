/** The start is stored in the unit the person applied it in. */
export type CompactionStart = { unit: "percent" | "tokens"; value: number };

export interface CompactionSettings {
  auto: boolean;
  start?: CompactionStart;
  instructions?: string;
  /** Display only. The harness uses the serving window of the chat model. */
  referenceWindow?: number;
}

export interface ModelCompactionPreferences {
  /** An input threshold that takes precedence over the general setting. */
  compactionStart?: CompactionStart;
  /** Output tokens reserved for planning. Unset follows the adaptive policy. */
  replyReserve?: number;
}

export type ParsedCompactionStart =
  | { start?: CompactionStart }
  | { error: "invalid-percent" | "invalid-tokens" };

export const isPositiveTokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function isCompactionStart(value: unknown): value is CompactionStart {
  if (!value || typeof value !== "object") return false;
  const start = value as Partial<CompactionStart>;
  if (start.unit === "tokens") return isPositiveTokenCount(start.value);
  return start.unit === "percent" && typeof start.value === "number" && start.value > 0 && start.value <= 100;
}

/** Empty input selects Automatic. Percent accepts decimals and tokens accept whole numbers. */
export function parseCompactionStart(text: string): ParsedCompactionStart {
  const input = text.trim();
  if (!input) return {};
  const percent = input.endsWith("%");
  const number = percent ? input.slice(0, -1).trimEnd() : input;
  const digits = percent ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/;
  const start: CompactionStart = { unit: percent ? "percent" : "tokens", value: Number(number) };
  return digits.test(number) && isCompactionStart(start) ? { start } : { error: percent ? "invalid-percent" : "invalid-tokens" };
}

/** Undefined when the point cannot be represented in the requested unit. */
export function convertCompactionStart(
  start: CompactionStart,
  unit: CompactionStart["unit"],
  window: number
): CompactionStart | undefined {
  if (!isCompactionStart(start)) return undefined;
  if (start.unit === unit) return start;
  if (!isPositiveTokenCount(window)) return undefined;
  let value = unit === "tokens" ? tokensAt(window, start.value) : (start.value * 100) / window;
  // Keep token → percent → token stable when the exact percentage rounds down.
  if (unit === "percent" && tokensAt(window, value) < start.value) value += value * Number.EPSILON;
  const converted = { unit, value };
  return isCompactionStart(converted) ? converted : undefined;
}

const tokensAt = (window: number, percent: number) => Math.floor((window * percent) / 100);

export interface ResolveCompactionStartOptions {
  general?: CompactionStart;
  model?: ModelCompactionPreferences;
  window?: number;
  /** Adaptive reserve, used when the model has no valid manual reserve. */
  reserve: number;
  auto?: boolean;
}

export interface ResolvedCompactionStart {
  source: "model" | "general" | "automatic";
  configured?: CompactionStart;
  effectiveTokens?: number;
  effectivePercent?: number;
  limitedBy?: "reply-reserve" | "window";
  pending?: "unknown-window";
  hardCeiling?: number;
  reserveFallback?: boolean;
}

/** With auto off, the saved choice and hard ceiling remain available and there is no effective start. */
export function resolveCompactionStart({
  general, model, window, reserve, auto = true,
}: ResolveCompactionStartOptions): ResolvedCompactionStart {
  const override = isCompactionStart(model?.compactionStart) ? model.compactionStart : undefined;
  const configured = override ?? (isCompactionStart(general) ? general : undefined);
  const result: ResolvedCompactionStart = {
    source: override ? "model" : configured ? "general" : "automatic",
    ...(configured ? { configured } : {}),
  };
  if (!isPositiveTokenCount(window)) {
    if (auto && configured?.unit === "percent") result.pending = "unknown-window";
    if (auto && configured?.unit === "tokens") result.effectiveTokens = configured.value;
    return result;
  }

  const manual = isPositiveTokenCount(model?.replyReserve) ? model.replyReserve : undefined;
  const fallback = manual !== undefined && manual >= window;
  if (fallback) result.reserveFallback = true;
  const hardCeiling = Math.max(0, window - (manual !== undefined && !fallback ? manual : reserve));
  result.hardCeiling = hardCeiling;
  if (!auto) return result;

  const wanted = configured?.unit === "percent"
    ? tokensAt(window, configured.value)
    : configured?.value;
  const effective = Math.min(wanted ?? hardCeiling, hardCeiling);
  result.effectiveTokens = effective;
  result.effectivePercent = (effective * 100) / window;
  if (configured?.unit === "tokens" && configured.value >= window) result.limitedBy = "window";
  else if (wanted !== undefined && wanted > hardCeiling) result.limitedBy = "reply-reserve";
  return result;
}

/** A windowless token threshold triggers at equality. Known windows allow exactly the resolved input size. */
export function shouldCompact(input: number, start: ResolvedCompactionStart): boolean {
  const threshold = start.effectiveTokens;
  return threshold !== undefined && (start.hardCeiling === undefined ? input >= threshold : input > threshold);
}

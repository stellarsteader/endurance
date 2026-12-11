import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TokenCalibration } from "../lib/token-estimate";
import { MAX_TOKEN_RATIO, MIN_TOKEN_RATIO } from "./budget";
import type { ChatRequest } from "./chat";
import { endpoint } from "./runtime";

export type ContextTarget = Pick<ChatRequest, "connection" | "connectionId" | "runtime" | "runtimeModelId">;
export const contextModelKey = (body: ContextTarget) =>
  JSON.stringify([body.connectionId, endpoint(body.connection), body.runtime, body.runtimeModelId]);

let calibrations: Map<string, TokenCalibration> | undefined;
const generations = new Map<string, symbol>();
const file = () => process.env.ENDURANCE_STATE_DIR && join(process.env.ENDURANCE_STATE_DIR, "token-estimates.json");

const validRatio = (value: unknown): value is number =>
  typeof value === "number" && value >= MIN_TOKEN_RATIO && value <= MAX_TOKEN_RATIO;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

function readCalibration(value: unknown): TokenCalibration | undefined {
  // Legacy totals were dominated by the system prompt and tool JSON, so migrate that number to ASCII.
  if (validRatio(value)) return { ascii: value };
  if (!value || typeof value !== "object") return undefined;
  const record = value as TokenCalibration;
  const calibration: TokenCalibration = {};
  if (validRatio(record.ascii)) calibration.ascii = record.ascii;
  if (validRatio(record.nonAscii)) calibration.nonAscii = record.nonAscii;
  const image = record.image;
  if (positive(image?.tokensPerMegapixel) && Number.isSafeInteger(image.ratePixels) && image.ratePixels > 0) {
    calibration.image = {
      tokensPerMegapixel: image.tokensPerMegapixel,
      ratePixels: image.ratePixels,
      ...(positive(image.maxTokens) ? { maxTokens: image.maxTokens } : {}),
    };
  }
  return Object.keys(calibration).length ? calibration : undefined;
}

function measurements() {
  if (calibrations) return calibrations;
  calibrations = new Map();
  const where = file();
  if (where) {
    try {
      for (const [key, value] of Object.entries(JSON.parse(readFileSync(where, "utf8")))) {
        const calibration = readCalibration(value);
        if (calibration) calibrations.set(key, calibration);
      }
    } catch {
      // A missing or unreadable profile starts without measurements.
    }
  }
  return calibrations;
}

function save() {
  const where = file();
  if (!where) return;
  writeFileSync(where + ".tmp", JSON.stringify(Object.fromEntries(measurements())));
  renameSync(where + ".tmp", where);
}

export const learnedCalibration = (key: string) => measurements().get(key);
export function measurementGeneration(key: string) {
  const generation = generations.get(key) ?? Symbol();
  generations.set(key, generation);
  return generation;
}

export function rememberCalibration(key: string, calibration: TokenCalibration) {
  measurements().set(key, calibration);
  try {
    save();
  } catch {
    // Automatic calibration can continue in memory if the profile is unavailable.
  }
}

export function resetCalibration(key: string) {
  const known = measurements();
  const previous = known.get(key);
  if (previous !== undefined) {
    known.delete(key);
    try {
      save();
    } catch (error) {
      known.set(key, previous);
      throw error;
    }
  }
  generations.set(key, Symbol());
}

export function clearMeasurements() {
  calibrations = undefined;
  generations.clear();
}

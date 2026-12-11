import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatRequest } from "./chat";
import { endpoint } from "./runtime";

export type ContextTarget = Pick<ChatRequest, "connection" | "connectionId" | "runtime" | "runtimeModelId">;
export const contextModelKey = (body: ContextTarget) =>
  JSON.stringify([body.connectionId, endpoint(body.connection), body.runtime, body.runtimeModelId]);

let ratios: Map<string, number> | undefined;
const generations = new Map<string, symbol>();
const file = () => process.env.ENDURANCE_STATE_DIR && join(process.env.ENDURANCE_STATE_DIR, "token-estimates.json");

function measurements() {
  if (ratios) return ratios;
  ratios = new Map();
  const where = file();
  if (where) {
    try {
      for (const [key, value] of Object.entries(JSON.parse(readFileSync(where, "utf8")))) {
        if (typeof value === "number" && Number.isFinite(value)) ratios.set(key, value);
      }
    } catch {
      // A missing or unreadable profile starts without measurements.
    }
  }
  return ratios;
}

function save() {
  const where = file();
  if (!where) return;
  writeFileSync(where + ".tmp", JSON.stringify(Object.fromEntries(measurements())));
  renameSync(where + ".tmp", where);
}

export const learnedRatio = (key: string) => measurements().get(key);
export function measurementGeneration(key: string) {
  const generation = generations.get(key) ?? Symbol();
  generations.set(key, generation);
  return generation;
}

export function rememberRatio(key: string, ratio: number) {
  measurements().set(key, ratio);
  try {
    save();
  } catch {
    // Automatic calibration can continue in memory if the profile is unavailable.
  }
}

export function resetRatio(key: string) {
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
  ratios = undefined;
  generations.clear();
}

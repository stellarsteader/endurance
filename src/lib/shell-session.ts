import { MAX_WRITE } from "./terminal-api";
import type { ShellOutput } from "./types";

export type ShellStatus = "running" | "exited" | "stopped" | "closed";

export interface ShellView extends ShellOutput {
  id?: string;
  callId: string;
  status: ShellStatus;
  owner?: string;
}

export interface ShellRecord extends ShellView { id: string }

export interface ShellState {
  next: number;
  records: ShellRecord[];
}

export type ShellOperation =
  | { op: "allocate"; record: Omit<ShellRecord, "id"> }
  | { op: "finish"; record: ShellRecord };

export interface ShellJournal {
  change(chatId: string, operation: ShellOperation): Promise<ShellRecord | undefined>;
  publish(chatId: string, record: ShellView): void;
}

export const emptyShellState = (): ShellState => ({ next: 1, records: [] });
export const validShellId = (value: unknown): value is string => typeof value === "string" && /^s[1-9][0-9]*$/.test(value);

export const validShellControl = (value: unknown): value is string => validShellId(value) ||
  (typeof value === "string" && /^run_shell-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value));

export function changeShellState(state: ShellState, operation: ShellOperation) {
  if (operation.op === "allocate") {
    const record = { ...operation.record, id: `s${state.next++}` };
    state.records.push(record);
    return record;
  }
  const at = state.records.findIndex(({ id, callId, status }) =>
    id === operation.record.id && callId === operation.record.callId && status === "running");
  if (at < 0) return;
  state.records[at] = operation.record;
  return operation.record;
}

export function closeShellState(state: ShellState) {
  const closed: ShellRecord[] = [];
  state.records = state.records.map((record) => {
    if (record.status !== "running") return record;
    const ended: ShellRecord = { ...record, status: "closed", running: false, exitCode: null };
    closed.push(ended);
    return ended;
  });
  return closed;
}

export function shellStatus(record: ShellRecord) {
  if (record.status === "closed") return "ended when the app closed";
  if (record.status === "stopped") return "stopped";
  return record.status === "running" ? "still running" : `exited with code ${record.exitCode}`;
}

export function mergeShellRecords<T extends ShellView>(...lists: T[][]) {
  const records = new Map<string, T>();
  for (const list of lists) for (const record of list) {
    const existing = records.get(record.callId);
    if (existing && existing.status !== "running" && record.status === "running") continue;
    records.set(record.callId, record);
  }
  return [...records.values()];
}

export function shellArgs(input: unknown): { id: string; input?: string; stop?: boolean } | undefined {
  let value = input;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const args = value as Record<string, unknown>;
  if (!validShellId(args.id) || Object.keys(args).some((key) => !["id", "input", "stop"].includes(key)) ||
      ("input" in args && (typeof args.input !== "string" || args.input.length > MAX_WRITE)) ||
      ("stop" in args && typeof args.stop !== "boolean") || (args.stop === true && "input" in args)) return;
  return { id: args.id, input: typeof args.input === "string" && args.input.length ? args.input : undefined, stop: args.stop === true };
}

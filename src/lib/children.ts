import type { ChatRequest } from "../harness/chat";
import type { Message } from "../harness/vendor/llm/schema";
import type { EditFileOutput, SubagentData } from "./types";

export type ChildKind = "explore" | "work";
export type ChildRoute = Pick<ChatRequest, "model" | "runtime" | "runtimeModelId" | "modelName" | "connectionId" |
  "location" | "host" | "thinking" | "thinkingSwitch" | "sampling" | "effort" | "reasoningSupported" |
  "visionSupported" | "contextWindow" | "contextLimit" | "replyReserve" | "compactionStart" | "compaction">;
export type ChildTarget = ChildRoute & Pick<ChatRequest, "connection">;

export interface Child extends SubagentData {
  role: ChildKind;
  paths?: string[];
  route: ChildRoute;
  attempt: string;
  transcript: Message[];
  written: string[];
  edits?: EditFileOutput[];
  stoppedOn?: string;
  partial?: boolean;
}

export interface ChildReport {
  attempt: string;
  id: string;
  name: string;
  status: SubagentData["status"];
  result?: string;
  failure?: string;
  written: string[];
  edits?: EditFileOutput[];
  byUser?: boolean;
  partial?: boolean;
}

interface Delivery extends ChildReport {
  reply?: string;
}

export interface ChildState {
  next: number;
  parentStoppedOn?: string;
  children: Child[];
  inbox: Delivery[];
}

export type ChildDraft = { id: string; task: string } | { name: string; kind: ChildKind; task: string; paths?: string[]; route: ChildRoute };
export type ChildOperation =
  | { op: "start"; drafts: ChildDraft[]; request: string; planning?: boolean }
  | { op: "progress"; child: Child }
  | { op: "stop"; id?: string; byUser: boolean; request: string }
  | { op: "interrupt" }
  | { op: "ack"; receipts: { reply: string; attempt: string }[] }
  | { op: "deliver"; reply: string; seen: string[]; issued: string[] };
export type ChildResult =
  | { children: Child[]; error?: undefined }
  | { error: string; children?: undefined }
  | { reports: ChildReport[]; live: Pick<SubagentData, "id" | "name">[] }
  | { child?: Child };
export type ChildStore = (chatId: string, operation: ChildOperation) => Promise<ChildResult>;

export const emptyChildren = (): ChildState => ({ next: 1, children: [], inbox: [] });
export const childActive = ({ status }: Pick<SubagentData, "status">) => status === "queued" || status === "running";

export function publicChild({ id, name, role, task, model, status, progress, currentStep, logs, tokens, toolCalls, startedAt, finishedAt, result, written, edits, failure, past, attempt }: Child): SubagentData {
  return { id, name, role, task, model, status, progress, currentStep, logs, tokens, toolCalls, startedAt, finishedAt, result, written, edits, failure, past, attempt };
}

export const childView = (state: ChildState) => ({
  children: state.children.map(publicChild),
  ready: state.inbox.some((report) => report.status !== "interrupted" && !report.reply),
  active: state.children.some(childActive),
  unread: state.inbox.length > 0,
});
export type ChildView = ReturnType<typeof childView>;

export function childReport(child: Child, byUser?: boolean): ChildReport {
  const { id, name, attempt, status, result, failure, written, edits, partial } = child;
  return { id, name, attempt, status, result, failure, written, edits, partial, byUser };
}

export function reportText({ id, name, status, result, failure, written, byUser, partial }: ChildReport) {
  const state = byUser ? "stopped by the user" : status === "done" ? "completed" : status === "error" ? "failed" : status;
  const summary = [failure, result].filter(Boolean).join("\n");
  return `${id} ${name} (${state}): ${summary || "No report."}${partial ? " The report may be incomplete." : ""}${written.length ? `\nFiles written: ${written.join(", ")}` : ""}`;
}

export const childNote = (reports: ChildReport[]) => `Subagent results:\n${reports.map(reportText).join("\n\n")}`;

function start(state: ChildState, operation: Extract<ChildOperation, { op: "start" }>, attempt: () => string): ChildResult {
  const { drafts, request, planning } = operation;
  if (state.parentStoppedOn === request) return { error: "The user stopped this request. New assignments can start after the user’s next message." };
  for (const draft of drafts) {
    const previous = "id" in draft ? state.children.find(({ id }) => id === draft.id) : undefined;
    if ("id" in draft && !previous) return { error: `Unknown subagent ${draft.id}.` };
    if (previous && childActive(previous)) return { error: `${previous.id} is still ${previous.status}.` };
    // Claude Code refuses model-driven continuation after a user stop.
    if (previous?.stoppedOn === request) return { error: `The user stopped ${previous.id}. It can continue after the user's next message.` };
    if (planning && (previous?.role ?? ("kind" in draft ? draft.kind : undefined)) !== "explore")
      return { error: "Plan first allows only explore assignments. Put changes in the plan." };
  }
  const children = drafts.map((draft): Child => {
    const queued = { attempt: attempt(), task: draft.task, status: "queued" as const, progress: 0, tokens: 0, toolCalls: 0,
      logs: [], written: [], edits: [], startedAt: undefined, finishedAt: undefined, currentStep: undefined,
      result: undefined, failure: undefined, partial: undefined, stoppedOn: undefined };
    if (!("id" in draft)) return {
      ...queued, id: `c${state.next++}`, name: draft.name, role: draft.kind, model: draft.route.model,
      paths: draft.paths, route: draft.route, transcript: [],
    };
    const previous = state.children.find(({ id }) => id === draft.id)!;
    const past = [...(previous.past ?? []), { attempt: previous.attempt, task: previous.task, logs: previous.logs,
      result: previous.result, failure: previous.failure, written: previous.written, edits: previous.edits, status: previous.status, startedAt: previous.startedAt, finishedAt: previous.finishedAt }];
    return { ...previous, ...queued, past };
  });
  for (const child of children) replace(state, child);
  return { children };
}

function replace(state: ChildState, child: Child) {
  const at = state.children.findIndex(({ id }) => id === child.id);
  if (at < 0) state.children.push(child);
  else state.children[at] = child;
}

// OpenCode V2 (MIT) sends background results through the parent inbox and suppresses a model-cancelled attempt.
export function changeChildren(state: ChildState, operation: ChildOperation, now = Date.now, attempt = () => crypto.randomUUID()): ChildResult {
  if (operation.op === "start") return start(state, operation, attempt);
  if (operation.op === "ack") {
    state.inbox = state.inbox.filter((report) => !operation.receipts.some(
      ({ reply, attempt }) => report.reply === reply && report.attempt === attempt));
    return { children: [] };
  }
  if (operation.op === "interrupt") for (const report of state.inbox) report.reply = undefined;
  if (operation.op === "deliver") {
    const seen = new Set([...operation.seen, ...operation.issued]);
    const reports = state.inbox.filter((report) => !seen.has(report.attempt));
    for (const report of reports) report.reply = operation.reply;
    return { reports, live: state.children.filter(childActive).map(({ id, name }) => ({ id, name })) };
  }
  if (operation.op === "progress") {
    const current = state.children.find(({ id }) => id === operation.child.id);
    if (!current || current.attempt !== operation.child.attempt || !childActive(current)) return { child: current };
    replace(state, operation.child);
    if (!childActive(operation.child)) state.inbox.push(childReport(operation.child));
    return { child: operation.child };
  }
  if (operation.op === "stop" && operation.byUser && !operation.id) state.parentStoppedOn = operation.request;
  const selected = state.children.filter((child) => operation.op === "interrupt" || !operation.id || child.id === operation.id);
  for (const child of selected.filter(childActive)) {
    const interrupts = operation.op === "interrupt";
    const stopped: Child = {
      ...child, status: interrupts ? "interrupted" : "stopped", finishedAt: now(), currentStep: undefined,
      stoppedOn: !interrupts && operation.byUser ? operation.request : undefined,
    };
    replace(state, stopped);
    // Hermes Agent (MIT) keeps the child's last output and transcript when an attempt is interrupted.
    if (interrupts || operation.byUser) state.inbox.push(childReport(stopped, !interrupts));
  }
  return { children: selected.map(({ id }) => state.children.find((child) => child.id === id)!) };
}

export const inMemoryChildren = new Map<string, ChildState>();
export const volatileChildren: ChildStore = async (id, operation) => {
  const state = inMemoryChildren.get(id) ?? emptyChildren();
  const result = changeChildren(state, operation);
  inMemoryChildren.set(id, state);
  return structuredClone(result);
};

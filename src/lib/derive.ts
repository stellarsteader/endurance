import type { ShellView, ShellStatus } from "./shell-session";
import type {
  AppUIMessage,
  CommitData,
  EditFileOutput,
  PlanData,
  ShellOutput,
  SubagentData,
  TestRunOutput,
  Usage,
} from "./types";
import { combineChanges, type FileChanges } from "./combined-diff";
import { todoState, type TodoList } from "./todos";
import { approvedPlan } from "./plans";

/**
 * A subagent as its reply leaves it: one still saved as running or queued in a reply that is no longer live stopped
 * with that reply (the app closed, the worker restarted, or the reply was stopped), so it no longer reads as at work.
 */
export const settleSubagent = (agent: SubagentData, live: boolean): SubagentData =>
  live || (agent.status !== "running" && agent.status !== "queued") ? agent : { ...agent, status: "stopped" };

export const legacySubagent = (agent: SubagentData, replyId: string, live: boolean): SubagentData =>
  settleSubagent({ ...agent, id: `${replyId}:${agent.id}` }, live);

type Part = AppUIMessage["parts"][number];

export type ToolPartLike = Extract<Part, { toolCallId: string }>;

export const isToolPart = (part: Part): part is ToolPartLike =>
  part.type.startsWith("tool-") || part.type === "dynamic-tool";

export const toolNameOf = (part: ToolPartLike) =>
  part.type === "dynamic-tool" ? (part as { toolName: string }).toolName : part.type.slice(5);

export interface WorkspaceData {
  subagents: SubagentData[];
  todos?: TodoList;
  plan?: PlanData;
  commit?: CommitData;
  /** Each file the agent changed, all its changes in this chat as one diff. */
  edits: FileChanges[];
  shell: { id?: string; callId?: string; status?: ShellStatus | "unknown"; command: string; stdout?: string; exitCode?: number | null; running: boolean; denied?: boolean }[];
  tests?: TestRunOutput;
  usage?: Usage;
  model?: string;
}

export function deriveWorkspace(messages: AppUIMessage[], live = false, todos = todoState(messages), children?: SubagentData[], sessions: ShellView[] = []): WorkspaceData {
  const subagents = new Map<string, SubagentData>();
  const edits = new Map<string, EditFileOutput[]>();
  const shell: WorkspaceData["shell"] = [];
  const shellCalls = new Map(sessions.map((session) => [session.callId, session]));
  const rememberEdit = (edit: EditFileOutput) => edits.set(edit.path, [...(edits.get(edit.path) ?? []), edit]);
  const data: WorkspaceData = { subagents: [], edits: [], shell, todos: todos.active };

  messages.forEach((message, index) => {
    const current = live && index === messages.length - 1;
    if (message.role === "assistant" && message.metadata?.usage) {
      data.usage = message.metadata.usage;
      data.model = message.metadata.model;
    }
    for (const part of message.parts) {
      switch (part.type) {
        case "data-subagent":
          if (!part.data.attempt) {
            const archived = legacySubagent(part.data, message.id, current);
            subagents.set(archived.id, archived);
          } else if (!children) subagents.set(part.data.id, part.data);
          break;
        case "data-child-results":
          if (!children) for (const report of part.data) for (const edit of report.edits ?? []) rememberEdit(edit);
          break;
        case "data-commit":
          data.commit = part.data;
          break;
        default:
          if (!isToolPart(part)) break;
          {
            const name = toolNameOf(part);
            const plan = approvedPlan(part);
            if (plan) data.plan = { title: plan.title, description: plan.summary, steps: plan.steps, streaming: false };
            if (name === "edit_file" && part.state === "output-available") {
              rememberEdit(part.output as EditFileOutput);
            }
            if (name === "run_shell") {
              const input = part.input as { command?: string } | undefined;
              const out = part.state === "output-available" ? (part.output as ShellOutput) : undefined;
              const recorded = shellCalls.get(part.toolCallId);
              if (recorded) {
                shellCalls.delete(part.toolCallId);
                shell.push({ ...recorded, running: recorded.status === "running" });
                break;
              }
              shell.push({
                callId: part.toolCallId,
                command: input?.command ?? "",
                stdout: out?.history?.stdout ?? out?.stdout,
                exitCode: out?.history?.exitCode ?? out?.exitCode,
                status: out?.history?.status,
                // A command of a reply that is no longer live is not running, whatever its last saved output says.
                running: current && (part.state === "input-available" || part.state === "approval-responded" || Boolean(out?.running)),
                denied: part.state === "output-denied",
              });
            }
            if (name === "run_tests") {
              if (part.state === "output-available") data.tests = part.output as TestRunOutput;
              shell.push({
                command: "pnpm vitest run",
                stdout:
                  part.state === "output-available"
                    ? formatTests(part.output as TestRunOutput)
                    : undefined,
                exitCode: part.state === "output-available" ? 0 : undefined,
                running: current && part.state === "input-available",
              });
            }
          }
      }
    }
  });

  for (const record of shellCalls.values()) shell.push({ ...record, running: record.status === "running" });
  for (const child of children ?? []) {
    subagents.set(child.id, child);
    for (const attempt of [...(child.past ?? []), child]) for (const edit of attempt.edits ?? []) rememberEdit(edit);
  }
  data.subagents = [...subagents.values()];
  data.edits = [...edits.values()].map((changes) => combineChanges(changes.sort(editOrder)));
  return data;
}

function formatTests(out: TestRunOutput) {
  const lines: string[] = [];
  for (const suite of out.suites) {
    lines.push(`\n ${suite.name}`);
    for (const t of suite.tests) {
      const mark = t.status === "passed" ? "\x1b[32m✓\x1b[0m" : t.status === "failed" ? "\x1b[31m✗\x1b[0m" : "\x1b[33m↓\x1b[0m";
      lines.push(`   ${mark} ${t.name} \x1b[2m${t.durationMs}ms\x1b[0m`);
    }
  }
  lines.push(
    `\n Tests  \x1b[32m${out.passed} passed\x1b[0m | \x1b[33m${out.skipped} skipped\x1b[0m (${out.passed + out.failed + out.skipped})`
  );
  lines.push(` Duration  ${(out.durationMs / 1000).toFixed(2)}s`);
  return lines.join("\n");
}

/** The agent's changes to files in these messages, oldest first. */
const editOrder = (a: EditFileOutput, b: EditFileOutput) => (a.time ?? 0) - (b.time ?? 0);

export const agentEdits = (messages: AppUIMessage[]) =>
  messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      part.type === "data-child-results" ? part.data.flatMap(({ edits }) => edits ?? []) :
      isToolPart(part) && toolNameOf(part) === "edit_file" && part.state === "output-available" ? [part.output as EditFileOutput] : []
    )
  ).sort(editOrder);

export const hasPendingApproval = (messages: AppUIMessage[]) => {
  const last = messages.at(-1);
  if (!last || last.role !== "assistant") return false;
  return last.parts.some(
    (p) => isToolPart(p) && (p.state === "approval-requested" || p.state === "approval-responded")
  );
};

export const messageText = (message: AppUIMessage) =>
  message.parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");

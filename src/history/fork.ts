import { randomUUID } from "node:crypto";
import { childActive } from "../lib/children";
import type { ShellRecord } from "../lib/shell-session";
import type { AppUIMessage, EditFileOutput, ShellOutput, SubagentData } from "../lib/types";

function archivedEdit(edit: EditFileOutput) {
  const { before, beforeHash, after, ...diff } = edit;
  void before;
  void beforeHash;
  void after;
  return { ...diff, historyOnly: true };
}

function archivedChild(data: SubagentData): SubagentData {
  const { attempt, past, ...display } = data;
  void attempt;
  void past;
  return { ...display, status: childActive(display) ? "interrupted" : display.status, edits: display.edits?.map(archivedEdit) };
}

function archivedShell(output: ShellOutput, record?: ShellRecord): ShellOutput {
  const { sessionId, running, grantFolder, grantProjectId, ...saved } = output;
  void grantFolder;
  void grantProjectId;
  if (!sessionId && !record && !running) return saved;
  return {
    ...saved,
    history: record
      ? { status: record.status === "running" ? "unknown" : record.status, exitCode: record.exitCode, stdout: record.stdout }
      : { status: running ? "unknown" : saved.exitCode === null ? "stopped" : "exited", stdout: saved.stdout, exitCode: saved.exitCode },
  };
}

export function copyForkMessages(messages: AppUIMessage[], shells: ShellRecord[]): AppUIMessage[] {
  const ids = new Map(messages.map(({ id }) => [id, randomUUID()]));
  const shellByCall = new Map(shells.map((shell) => [shell.callId, shell]));
  const listId = (id: string) => {
    const mapped = id.startsWith("legacy:") ? ids.get(id.slice("legacy:".length)) : undefined;
    return mapped ? `legacy:${mapped}` : id;
  };
  return messages.map((message) => {
    const parts = message.parts.flatMap((part): AppUIMessage["parts"] => {
      if (part.type === "data-shell-noticed" || part.type === "data-approval-pending") return [];
      if (part.type === "data-compaction") {
        const upTo = ids.get(part.data.upTo);
        return upTo ? [{ ...part, data: { ...part.data, upTo } }] : [part];
      }
      if (part.type === "data-todos-closed" || part.type === "data-todos-activity")
        return [{ ...part, data: { ...part.data, listId: listId(part.data.listId) } } as typeof part];
      if (part.type === "data-todos-noticed")
        return [{ ...part, data: { listIds: part.data.listIds.map(listId) } }];
      if (part.type === "data-subagent")
        return [{ ...part, data: archivedChild(part.data) }];
      if (part.type === "data-child-results")
        return [{ ...part, data: part.data.map((report) => ({ ...report, edits: report.edits?.map(archivedEdit) })) }];
      if (part.type === "dynamic-tool" && part.state === "output-available" && part.output && typeof part.output === "object") {
        if (part.toolName === "edit_file") return [{ ...part, output: archivedEdit(part.output as EditFileOutput) }];
        if (part.toolName === "run_shell") return [{ ...part, output: archivedShell(part.output as ShellOutput, message.metadata?.copied ? undefined : shellByCall.get(part.toolCallId)) }];
      }
      return [part];
    });
    return { ...message, id: ids.get(message.id)!, parts, metadata: {
      ...message.metadata, copied: true, contextCount: undefined, breakdown: undefined,
    } };
  });
}

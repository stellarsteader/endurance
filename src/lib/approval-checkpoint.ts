import type { AppUIMessage, ShellOutput } from "./types";
import { isQuestionPart, QUESTION_ANSWER_LENGTH, questionInTrace } from "./questions";
import { isPlanCard, planOfCard, type PlanProposal } from "./plans";

export const APPROVAL_KINDS = ["web_access", "fetch_access", "browser_access", "browser_sensitive", "plan_approval", "run_shell", "shell_input", "user_question"] as const;
export type ApprovalKind = typeof APPROVAL_KINDS[number];
type Part = AppUIMessage["parts"][number];
export type ApprovalPart = Extract<Part, { type: "dynamic-tool" }> & { toolName: ApprovalKind };
export const isApprovalPart = (part: Part): part is ApprovalPart => part.type === "dynamic-tool" && APPROVAL_KINDS.includes(part.toolName as ApprovalKind);

/** The first pause fixes the group's position. Later tool parts still stream under their own IDs. */
export function decisionTimeline(parts: Part[]) {
  const grouped = new Set(parts.flatMap((part) => part.type === "data-decision-group" ? part.data.toolCallIds : []));
  const inline = new Set(grouped);
  const tools = new Map<string, ApprovalPart>();
  for (const part of parts) {
    if (isApprovalPart(part) && grouped.has(part.toolCallId)) tools.set(part.toolCallId, part);
    if (isQuestionPart(part) && !questionInTrace(parts, part.toolCallId)) inline.add(part.toolCallId);
  }
  const ordered = grouped.size ? parts.flatMap((part): Part[] => {
    if (part.type === "data-decision-group") {
      return [part, ...part.data.toolCallIds.flatMap((id) => tools.get(id) ?? [])];
    }
    return isApprovalPart(part) && grouped.has(part.toolCallId) ? [] : [part];
  }) : parts;
  return { parts: ordered, inline };
}

export function approvalLabel(part: ApprovalPart) {
  const input = part.input as { command?: string; purpose?: string; host?: string; action?: string } | undefined;
  switch (part.toolName) {
    case "run_shell": return input?.command || "Run shell command";
    case "shell_input": return part.state === "output-available" ? "Sent input"
      : part.state === "output-denied" || part.state === "output-error" || part.approval?.approved === false ? "Input" : "Send input";
    case "web_access": return input?.purpose ?? "Web access";
    case "fetch_access":
    case "browser_access": return `Open pages on ${input?.host ?? "a site"}`;
    case "browser_sensitive": return `${input?.action ?? "Control the page"} on ${input?.host ?? "the page"}`;
    case "plan_approval": return planOfCard(part).title;
    case "user_question": return undefined;
  }
}

export function approvalOutcome(part: ApprovalPart) {
  const approval = part.approval;
  if (approval?.reason === "Stopped") return "Stopped";
  if (part.errorText === APPROVAL_EXPIRED) return "Expired";
  if (part.errorText === CANNOT_RESUME) return "Cannot continue";
  if (part.state === "output-error") return "Could not run";
  if (part.state === "output-denied" || approval?.approved === false) {
    if (part.toolName === "plan_approval") return approval?.reason && approval.reason !== "cancel" ? "Changes requested" : "Cancelled";
    const note = denialNote(approval?.reason);
    return note ? `Denied: ${note}` : "Denied";
  }
  if (part.state === "output-available") {
    if (part.toolName === "run_shell") {
      const result = part.output as ShellOutput | undefined;
      if (result?.history?.status === "unknown") return "Outcome unknown";
      if (result?.running) return "Still running";
      if (result?.timedOut) return "Timed out";
      const exitCode = result?.history?.exitCode ?? result?.exitCode;
      if (typeof exitCode === "number") return `Exit ${exitCode}`;
    }
    return "Approved";
  }
  return part.state === "approval-requested" || part.state === "input-available" ? "Needs approval" : undefined;
}

const DENIED = "User denied";
const DENIAL_NOTE_PREFIX = `${DENIED}: `;

export function denialReason(note?: string) {
  const text = note?.trim().slice(0, QUESTION_ANSWER_LENGTH);
  return text ? `${DENIAL_NOTE_PREFIX}${text}` : DENIED;
}

export function denialNote(reason?: string) {
  if (!reason?.startsWith(DENIAL_NOTE_PREFIX)) return;
  return reason.slice(DENIAL_NOTE_PREFIX.length).trim().slice(0, QUESTION_ANSWER_LENGTH) || undefined;
}

export function approvalResponse(messages: readonly AppUIMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return;
  const part = last.parts.find((item) => isApprovalPart(item) && item.state === "approval-responded");
  if (part?.type !== "dynamic-tool" || part.state !== "approval-responded") return;
  const reason = part.approval.reason;
  return { messageId: last.id, toolCallId: part.toolCallId, kind: part.toolName as ApprovalKind, approvalId: part.approval.id,
    approved: part.approval.approved, always: reason === "always", reason, plan: isPlanCard(part) ? planOfCard(part) : undefined };
}

export interface ApprovalIdentity {
  chatId: string;
  messageId: string;
  toolCallId: string;
  approvalId: string;
}

export interface ApprovedShellTarget {
  command: string;
  cwd: string;
  label: string;
  folder: string;
  folderName: string;
  access: "read" | "write";
  network: boolean;
}

export interface ApprovalCheckpoint extends ApprovalIdentity {
  version: 1;
  kind: ApprovalKind;
  projectId?: string;
  folderName?: string;
  model: string;
  runtime: string;
  runtimeModelId: string;
  connectionId?: string;
  input: unknown;
  calls: { id: string; name: string; input: unknown }[];
  shell?: ApprovedShellTarget;
  planning?: boolean;
  plan?: PlanProposal;
  state: unknown;
}

export function sameApproval(a: ApprovalIdentity | undefined, b: ApprovalIdentity) {
  return a?.chatId === b.chatId && a.messageId === b.messageId && a.toolCallId === b.toolCallId && a.approvalId === b.approvalId;
}

export interface ApprovalStore {
  read(chatId: string): Promise<ApprovalCheckpoint | undefined>;
  save(checkpoint: ApprovalCheckpoint): Promise<void>;
  replace(expected: ApprovalIdentity, checkpoint: ApprovalCheckpoint): Promise<boolean>;
  consume(expected: ApprovalIdentity): Promise<boolean>;
  discard(chatId: string): Promise<void>;
}

export function pendingApprovalOf(messages: readonly AppUIMessage[]) {
  const message = messages.at(-1);
  if (message?.role !== "assistant") return;
  const part = message.parts.findLast((item) => isApprovalPart(item) && item.state === "approval-requested");
  if (part?.type === "dynamic-tool" && part.state === "approval-requested") return { message, part };
}

export const CANNOT_RESUME = "This reply cannot continue because its model or server is unavailable. Send a new message to continue.";
export const APPROVAL_EXPIRED = "This approval can no longer be resumed. Send a new message to continue.";

export type ApprovalRequest =
  | { kind: "read" | "discard" }
  | { kind: "save"; checkpoint: ApprovalCheckpoint }
  | { kind: "consume" | "replace"; expected: ApprovalIdentity; checkpoint?: ApprovalCheckpoint };

export function reconcileApproval(messages: AppUIMessage[], checkpoint?: ApprovalCheckpoint) {
  const message = messages.at(-1);
  if (message?.role !== "assistant") return messages;
  const part = message.parts.findLast((item) => isApprovalPart(item) &&
    (item.state === "approval-requested" || item.state === "approval-responded"));
  if (!part || !isApprovalPart(part) || (part.state !== "approval-requested" && part.state !== "approval-responded")) return messages;
  const marker = message.parts.find((item) => item.type === "data-approval-pending" && item.data.toolCallId === part.toolCallId);
  if (!marker) return messages;
  const found = checkpoint?.messageId === message.id && checkpoint.toolCallId === part.toolCallId;
  if (found && part.state === "approval-requested" && checkpoint.approvalId === part.approval.id) return messages;
  const parts: Part[] = message.parts.map((item) => {
    if (item === part) {
      if (found) return { ...part, state: "approval-requested", input: checkpoint.input, approval: { id: checkpoint.approvalId } };
      const base = { type: "dynamic-tool" as const, toolName: part.toolName, input: part.input, toolCallId: part.toolCallId };
      return part.state === "approval-responded" && part.approval.approved
        ? { ...base, state: "input-available" }
        : { ...base, state: "output-error", errorText: APPROVAL_EXPIRED };
    }
    if (found && item === marker && item.type === "data-approval-pending")
      return { ...item, data: { ...item.data, approvalId: checkpoint.approvalId } };
    return item;
  });
  const metadata = !found && part.state === "approval-responded" ? { ...message.metadata, durationMs: undefined } : message.metadata;
  return [...messages.slice(0, -1), { ...message, metadata, parts }];
}

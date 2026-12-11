import type { AppUIMessage } from "./types";
import { QUESTION_ANSWER_LENGTH } from "./questions";
import { isPlanCard, planOfCard, type PlanProposal } from "./plans";

export const APPROVAL_KINDS = ["web_access", "fetch_access", "browser_access", "browser_sensitive", "plan_approval", "run_shell", "shell_input", "user_question"] as const;
export type ApprovalKind = typeof APPROVAL_KINDS[number];
type Part = AppUIMessage["parts"][number];
type ApprovalPart = Extract<Part, { type: "dynamic-tool" }> & { toolName: ApprovalKind };
export const isApprovalPart = (part: Part): part is ApprovalPart => part.type === "dynamic-tool" && APPROVAL_KINDS.includes(part.toolName as ApprovalKind);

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

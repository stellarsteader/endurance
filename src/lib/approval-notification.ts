import type { ApprovalCheckpoint } from "./approval-checkpoint";

// Electron 44's macOS notification tutorial documents a 256-byte limit.
const MAC_NOTICE_BYTES = 256;
const TITLE = "Action required";
const size = (value: string) => new TextEncoder().encode(value).length;

function preview(text: string, limit: number) {
  if (size(text) <= limit) return text;
  const chars = Array.from(text);
  const middle = "…";
  const half = Math.floor((limit - size(middle)) / 2);
  let head = "";
  let tail = "";
  for (const char of chars) {
    if (size(head + char) > half) break;
    head += char;
  }
  for (const char of chars.reverse()) {
    if (size(char + tail) > half) break;
    tail = char + tail;
  }
  return head + middle + tail;
}

export interface ApprovalNotificationAnswer {
  approvalId: string;
  approved: boolean;
}

export function approvalNotification(checkpoint: ApprovalCheckpoint | undefined, fallback: string, actionable: boolean) {
  if (!checkpoint || checkpoint.kind === "plan_approval" || checkpoint.kind === "user_question" || checkpoint.kind === "shell_input")
    return { title: TITLE, body: fallback, actions: [] };
  const input = (checkpoint.input ?? {}) as { query?: string; purpose?: string; url?: string; host?: string; action?: string; untrusted?: string[] };
  const command = checkpoint.kind === "run_shell";
  const detail = command ? checkpoint.shell?.command : input.action && input.host ? `${input.action} on ${input.host}`
    : input.url ?? input.host ?? input.query ?? input.purpose;
  if (!detail) return { title: TITLE, body: fallback, actions: [] };
  const folder = checkpoint.shell?.folderName ?? checkpoint.folderName;
  const context = folder ? `In ${folder}.` : "No project folder.";
  const extra = checkpoint.shell?.network ? "\nInternet access requested." : "";
  const safeText = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const body = `${safeText(detail)}\n${safeText(context)}${extra}`;
  const limit = MAC_NOTICE_BYTES - size(TITLE);
  const full = size(body) <= limit && detail === safeText(detail) && context === safeText(context);
  const actions = actionable && full && !input.untrusted?.length ? [command ? "Run once" : "Allow once", "Deny"] : [];
  return { title: TITLE, body: preview(body, limit), actions };
}

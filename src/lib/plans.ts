import type { AppUIMessage } from "./types";

// The existing proposal bounds apply to step titles and details in the editor too.
export const MAX_PLAN_STEPS = 12;
export const PLAN_TITLE_LENGTH = 160;
export const PLAN_DETAIL_LENGTH = 600;

export interface PlanContent {
  title: string;
  summary: string;
  steps: { title: string; detail: string }[];
}

export interface PlanReference {
  planId: string;
  revision: number;
}

export interface PlanRevision extends PlanContent, PlanReference {
  author: "agent" | "user";
}

export interface PlanProposal extends PlanRevision {
  previous?: PlanRevision[];
}

export interface PlanEdit extends PlanReference {
  chatId: string;
  toolCallId: string;
  draft: PlanContent;
}

type Part = AppUIMessage["parts"][number];
export const isPlanCard = (part: Part): part is Extract<Part, { type: "dynamic-tool" }> =>
  part.type === "dynamic-tool" && part.toolName === "plan_approval";

const object = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
export const planKey = ({ planId, revision }: PlanReference) => `${planId}:${revision}`;
export const planApprovalId = (plan: PlanReference) => `approval-${planKey(plan)}`;
export const todosMatchPlan = (plan: PlanReference, todos?: { planId?: string; planRevision?: number }) =>
  todos?.planId === plan.planId && (todos.planRevision ?? 1) === plan.revision;
export const planContent = ({ title, summary, steps }: PlanContent): PlanContent => ({ title, summary, steps });

export function planOfCard(part: Extract<Part, { type: "dynamic-tool" }>): PlanProposal {
  const input = object(part.input);
  return {
    planId: typeof input.planId === "string" ? input.planId : part.toolCallId,
    revision: typeof input.revision === "number" ? input.revision : 1,
    author: input.author === "user" ? "user" : "agent",
    title: typeof input.title === "string" ? input.title : "Plan",
    summary: typeof input.summary === "string" ? input.summary : "",
    steps: Array.isArray(input.steps) ? input.steps.flatMap((item) => {
      const step = object(item);
      return typeof step.title === "string" ? [{ title: step.title, detail: typeof step.detail === "string" ? step.detail : "" }] : [];
    }) : [],
    previous: Array.isArray(input.previous) ? input.previous as PlanRevision[] : undefined,
  };
}

export function approvedPlan(part: Part) {
  if (!isPlanCard(part) || !("approval" in part) || !part.approval?.approved) return;
  const plan = planOfCard(part);
  const legacy = typeof object(part.input).planId !== "string";
  if (legacy ? part.state === "output-available" || part.state === "approval-responded"
    : part.state === "output-available" && part.approval.id === planApprovalId(plan)) return plan;
}

export function proposeRevision(content: PlanContent, previous?: PlanProposal): PlanProposal {
  return { ...content, planId: previous?.planId ?? crypto.randomUUID(), revision: (previous?.revision ?? 0) + 1, author: "agent" };
}

export const validPlanTitle = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim()) && value.length <= PLAN_TITLE_LENGTH;
export const validPlanDetail = (value: unknown): value is string => typeof value === "string" && value.length <= PLAN_DETAIL_LENGTH;

export function validPlanDraft(value: unknown): value is PlanContent {
  const { title, summary, steps } = object(value);
  return validPlanTitle(title) && validPlanDetail(summary) && Array.isArray(steps) && steps.length > 0 && steps.length <= MAX_PLAN_STEPS &&
    steps.every((step) => validPlanTitle(object(step).title) && validPlanDetail(object(step).detail));
}

export function editPlanRevision(current: PlanProposal, draft: unknown): PlanProposal | undefined {
  if (!validPlanDraft(draft)) return;
  const { previous, ...revision } = current;
  return {
    planId: current.planId, revision: current.revision + 1, author: "user",
    title: draft.title.trim(), summary: draft.summary.trim(),
    steps: draft.steps.map(({ title, detail }) => ({ title: title.trim(), detail: detail.trim() })),
    previous: [...(previous ?? []), revision],
  };
}

export function replacePlanCard(messages: AppUIMessage[], edit: PlanEdit, proposal: PlanProposal) {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return messages;
  const target = last.parts.find((part) => isPlanCard(part) && part.toolCallId === edit.toolCallId &&
    part.state === "approval-requested" && planKey(planOfCard(part)) === planKey(edit));
  if (!target) return messages;
  const approvalId = planApprovalId(proposal);
  const parts = last.parts.map((part) => {
    if (part === target && isPlanCard(part) && part.state === "approval-requested")
      return { ...part, input: proposal, approval: { id: approvalId } };
    if (part.type === "data-approval-pending" && part.data.toolCallId === edit.toolCallId)
      return { ...part, data: { ...part.data, approvalId } };
    return part;
  });
  return [...messages.slice(0, -1), { ...last, parts }];
}

export function supersededPlanCards(parts: readonly Part[]) {
  const latest = new Map<string, { toolCallId: string; revision: number }>();
  const hidden = new Set<string>();
  for (const part of parts) {
    if (!isPlanCard(part)) continue;
    const { planId, revision } = planOfCard(part);
    const previous = latest.get(planId);
    if (previous && previous.revision > revision) {
      hidden.add(part.toolCallId);
    } else {
      if (previous) hidden.add(previous.toolCallId);
      latest.set(planId, { toolCallId: part.toolCallId, revision });
    }
  }
  return hidden;
}

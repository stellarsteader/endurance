"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CANNOT_RESUME } from "@/lib/approval-checkpoint";
import { moveId } from "@/lib/ordering";
import {
  MAX_PLAN_STEPS, PLAN_DETAIL_LENGTH, PLAN_TITLE_LENGTH, isPlanCard, planContent, planOfCard, replacePlanCard,
  validPlanDetail, validPlanDraft, validPlanTitle, type PlanContent, type PlanEdit,
} from "@/lib/plans";
import type { AppUIMessage } from "@/lib/types";
import { HammerIcon } from "lucide-react";
import { useState } from "react";
import { useSession } from "./session-context";

type PlanPart = Extract<AppUIMessage["parts"][number], { type: "dynamic-tool" }>;

const ACTION = "h-7 rounded-[6px] text-[12px]";

export function PlanCard({ part, expired, searchable }: { part: PlanPart; expired: boolean; searchable: boolean }) {
  const { chat, thread, busy } = useSession();
  const plan = planOfCard(part);
  const approval = "approval" in part ? part.approval : undefined;
  const asking = part.state === "approval-requested" && !expired && Boolean(chat.messages.at(-1)?.parts.some((item) =>
    isPlanCard(item) && item.toolCallId === part.toolCallId && item.state === "approval-requested" && item.approval.id === approval?.id));
  const [mode, setMode] = useState<"view" | "edit" | "revise">("view");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const answer = (approved: boolean, reason?: string) => {
    if (asking && !busy && !saving && approval) void chat.addToolApprovalResponse({ id: approval.id, approved, reason });
  };
  const save = async (draft: PlanContent) => {
    if (!asking || busy || saving || !validPlanDraft(draft)) return;
    const { planId, revision } = plan;
    const edit: PlanEdit = { chatId: thread.id, toolCallId: part.toolCallId, planId, revision, draft };
    setSaving(true);
    setError("");
    try {
      const proposal = await window.endurance?.editPlan(edit);
      if (!proposal) {
        setError("This plan revision is no longer available. Review the latest plan.");
        return;
      }
      chat.setMessages((messages) => replacePlanCard(messages, edit, proposal));
      setMode("view");
    } catch {
      setError("The plan could not be saved. Try again.");
    } finally {
      setSaving(false);
    }
  };
  const outcome = approval?.reason === "Stopped" ? "Stopped" : part.errorText === CANNOT_RESUME ? "Cannot continue" : part.state === "output-available" ? "Approved"
    : part.state === "output-denied" || approval?.approved === false ? approval?.reason && approval.reason !== "cancel" ? "Changes requested" : "Cancelled"
    : part.state === "output-error" || (expired && part.state === "approval-requested") ? "Expired"
    : undefined;

  return (
    <div className="rounded-[12px] border bg-card p-4 [overflow-wrap:anywhere]">
      <div className="mb-1 flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 font-medium text-amber-600 text-xs dark:text-amber-300">
          <HammerIcon className="size-3.5" /> Plan
        </div>
        {outcome && <span className="text-[12px] text-muted-foreground">{outcome}</span>}
      </div>
      {part.errorText && <p className="mb-2 text-[12px] text-destructive">{part.errorText}</p>}
      {plan.author === "user" && <p className="mb-2 text-[12px] text-muted-foreground">You edited this plan.</p>}
      {asking && mode === "edit" ? (
        <PlanEditor
          disabled={busy || saving}
          error={error}
          initial={planContent(plan)}
          onCancel={() => { setMode("view"); setError(""); }}
          onSave={save}
        />
      ) : (
        <>
          <div className="font-medium text-[15px] leading-[1.4]" data-find-text={searchable ? "" : undefined}>{plan.title}</div>
          {plan.summary && <p className="mt-1 text-[13px] leading-[1.5] text-muted-foreground">{plan.summary}</p>}
          <ol className="mt-3 list-decimal space-y-2.5 pl-5 marker:text-muted-foreground">
            {plan.steps.map((step, index) => (
              <li key={index}>
                <div className="font-medium text-[13px] leading-[1.4]">{step.title}</div>
                {step.detail && <div className="whitespace-pre-wrap text-[13px] leading-[1.45] text-muted-foreground">{step.detail}</div>}
              </li>
            ))}
          </ol>
          {asking && (
            <div className="mt-4 border-t pt-3">
              {mode === "revise" ? (
                <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (note.trim()) answer(false, note.trim()); }}>
                  <Textarea aria-label="What to change in the plan" autoFocus className="min-h-16 text-[13px]" onChange={(event) => setNote(event.target.value)} placeholder="What should change?" value={note} />
                  <div className="flex justify-end gap-2">
                    <Button className={ACTION} onClick={() => setMode("view")} type="button" variant="ghost">Back</Button>
                    <Button className={ACTION} disabled={busy || !note.trim()} type="submit">Send changes</Button>
                  </div>
                </form>
              ) : (
                <div className="flex flex-wrap justify-end gap-2">
                  <Button className={ACTION} disabled={busy} onClick={() => answer(false, "cancel")} type="button" variant="ghost">Cancel</Button>
                  <Button className={ACTION} disabled={busy} onClick={() => setMode("revise")} type="button" variant="outline">Revise</Button>
                  <Button className={ACTION} disabled={busy} onClick={() => setMode("edit")} type="button" variant="outline">Edit</Button>
                  <Button className={ACTION} disabled={busy} onClick={() => answer(true)} type="button">Approve</Button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function PlanEditor({ initial, disabled, error, onCancel, onSave }: {
  initial: PlanContent;
  disabled: boolean;
  error: string;
  onCancel: () => void;
  onSave: (value: PlanContent) => void;
}) {
  const [title, setTitle] = useState(initial.title);
  const [summary, setSummary] = useState(initial.summary);
  const [steps, setSteps] = useState<(PlanContent["steps"][number] & { id: string })[]>(() => initial.steps.map((step) => ({ ...step, id: crypto.randomUUID() })));
  const draft = { title, summary, steps };
  const valid = validPlanDraft(draft);
  const editStep = (id: string, field: "title" | "detail", text: string) => setSteps((current) =>
    current.map((step) => step.id === id ? { ...step, [field]: text } : step));
  const move = (id: string, anchor: string, dir: "before" | "after") => setSteps((current) => {
    const byId = new Map(current.map((step) => [step.id, step]));
    return moveId([...byId.keys()], id, anchor, dir).map((key) => byId.get(key)!);
  });
  return (
    <form className="mt-2" onSubmit={(event) => { event.preventDefault(); if (valid && !disabled) onSave(draft); }}>
      <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
        <label className="flex flex-col gap-1 text-sm">Title
          <Input aria-invalid={!validPlanTitle(title)} autoFocus onChange={(event) => setTitle(event.target.value)} value={title} />
        </label>
        <label className="flex flex-col gap-1 text-sm">Summary
          <Textarea aria-invalid={!validPlanDetail(summary)} onChange={(event) => setSummary(event.target.value)} value={summary} />
        </label>
        <ol className="space-y-3">
          {steps.map((step, index) => (
            <li aria-label={`Step ${index + 1}`} className="space-y-2 border-t pt-3" key={step.id}>
              <label className="flex flex-col gap-1 text-sm">{`Step ${index + 1} title`}
                <Input aria-invalid={!validPlanTitle(step.title)} onChange={(event) => editStep(step.id, "title", event.target.value)} value={step.title} />
              </label>
              <label className="flex flex-col gap-1 text-sm">Detail
                <Textarea aria-invalid={!validPlanDetail(step.detail)} onChange={(event) => editStep(step.id, "detail", event.target.value)} value={step.detail} />
              </label>
              <div className="flex flex-wrap gap-1">
                <Button aria-label={`Move step ${index + 1} up`} className={ACTION} disabled={index === 0} onClick={() => move(step.id, steps[index - 1].id, "before")} type="button" variant="ghost">Move up</Button>
                <Button aria-label={`Move step ${index + 1} down`} className={ACTION} disabled={index === steps.length - 1} onClick={() => move(step.id, steps[index + 1].id, "after")} type="button" variant="ghost">Move down</Button>
                <Button aria-label={`Remove step ${index + 1}`} className={ACTION} disabled={steps.length === 1} onClick={() => setSteps((current) => current.filter(({ id }) => id !== step.id))} type="button" variant="ghost">Remove</Button>
              </div>
            </li>
          ))}
        </ol>
        <Button className={`${ACTION} self-start`} disabled={steps.length >= MAX_PLAN_STEPS} onClick={() => setSteps((current) => [...current, { title: "", detail: "", id: crypto.randomUUID() }])} type="button" variant="outline">Add step</Button>
        {!valid && <p className="text-[12px] text-destructive" role="status">Titles are required and can have up to {PLAN_TITLE_LENGTH} characters. The summary and details can have up to {PLAN_DETAIL_LENGTH}.</p>}
        {error && <p className="text-[12px] text-destructive" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button className={ACTION} onClick={onCancel} type="button" variant="ghost">Cancel</Button>
          <Button className={ACTION} disabled={!valid || disabled} type="submit">Save</Button>
        </div>
      </fieldset>
    </form>
  );
}

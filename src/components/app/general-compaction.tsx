"use client";

import { Textarea } from "@/components/ui/textarea";
import { runtimeContext } from "@/features/model-settings/preferences";
import { chatModelId } from "@/lib/chat-choice";
import { compactionStartDraft, contextPercent, contextTokens, parseCompactionStartDraft } from "@/lib/compaction-display";
import { COMPACTION_INSTRUCTION_LIMIT, compactionInstructionPreview } from "@/lib/compaction-instructions";
import { convertCompactionStart, isPositiveTokenCount } from "@/lib/compaction-settings";
import { CONTEXT_PRESETS } from "@/lib/context-window";
import { getModel } from "@/lib/models";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { useId, useState } from "react";
import { CompactionStartInput } from "./compaction-start-input";
import { SettingsCard, SettingsCollapse, SettingsRow, SettingsSection, SettingsSwitch } from "./settings-layout";

export function GeneralCompaction() {
  const { activeId, threads, settings, general: { compaction }, setGeneral } = useStore();
  const [reference, setReference] = useState(() => {
    const thread = threads.find((item) => item.id === activeId);
    const model = getModel(thread ? chatModelId(thread, settings.model) : undefined);
    const latest = thread?.messages.findLast((message) => message.role === "assistant" && message.metadata?.model === model.id)?.metadata;
    const window = runtimeContext(model, latest?.compaction?.window ?? latest?.usage?.window).tokens;
    return window ?? (isPositiveTokenCount(compaction.referenceWindow) ? compaction.referenceWindow : CONTEXT_PRESETS[0]);
  });
  const [draft, setDraft] = useState(() => compactionStartDraft(compaction.start));
  const [instructions, setInstructions] = useState(() => (compaction.instructions ?? "").slice(0, COMPACTION_INSTRUCTION_LIMIT));
  const [showBuiltIn, setShowBuiltIn] = useState(false);
  const instructionsId = useId();
  const builtInId = `${instructionsId}-built-in`;
  const parsed = parseCompactionStartDraft(draft);
  const start = !compaction.auto || "error" in parsed ? compaction.start : parsed.start;
  const converted = start && convertCompactionStart(start, start.unit === "percent" ? "tokens" : "percent", reference);
  const hint = !start
    ? "Automatic leaves room for the response."
    : converted && (start.unit === "percent"
      ? `${contextPercent(start.value)}% of a ${contextTokens(reference)}-token context is ${contextTokens(converted.value)} tokens.`
      : `${contextTokens(start.value)} tokens is ${contextPercent(converted.value)}% of a ${contextTokens(reference)}-token context.`);
  // A server can report a non-preset window. Keep its exact value until the slider is moved.
  const stop = CONTEXT_PRESETS.reduce((nearest, preset, index) =>
    Math.abs(preset - reference) < Math.abs(CONTEXT_PRESETS[nearest] - reference) ? index : nearest, 0);
  const referenceText = `${contextTokens(reference)} tokens`;

  return (
    <SettingsSection label="Compaction">
      <SettingsCard>
        <SettingsRow hint="Summarizes older messages when a chat nears the model's context limit." label="Compact automatically">
          <SettingsSwitch checked={compaction.auto} label="Compact automatically" onChange={(auto) => {
            if (!auto) setDraft(compactionStartDraft(compaction.start));
            setGeneral({ compaction: { ...compaction, auto } });
          }} />
        </SettingsRow>
        <SettingsRow hint={hint} label="Start compacting at">
          <CompactionStartInput
            disabled={!compaction.auto}
            draft={compaction.auto ? draft : compactionStartDraft(compaction.start)}
            onChange={setDraft}
            onCommit={(start) => setGeneral({ compaction: { ...compaction, start } })}
            window={reference}
          />
        </SettingsRow>
        <SettingsRow hint="Sets the context length used for the conversion above." label="Preview context length">
          <div className="flex items-center gap-2">
            <input
              aria-label="Preview context length"
              aria-valuetext={referenceText}
              className="h-1 w-32 cursor-pointer appearance-none rounded-full bg-foreground/15 accent-foreground"
              max={CONTEXT_PRESETS.length - 1}
              min={0}
              onChange={(event) => {
                const referenceWindow = CONTEXT_PRESETS[Number(event.target.value)];
                setReference(referenceWindow);
                setGeneral({ compaction: { ...compaction, referenceWindow } });
              }}
              type="range"
              value={stop}
            />
            <span className="text-sm tabular-nums">{referenceText}</span>
          </div>
        </SettingsRow>
        <div className="settings-row">
          <div className="mb-1.5 flex items-baseline justify-between gap-3">
            <label className="min-w-0 text-(length:--settings-text-row) leading-[1.4]" htmlFor={instructionsId}>Additional compaction instructions</label>
            <div className="ml-auto flex max-w-1/2 shrink-0 flex-row-reverse flex-wrap items-baseline gap-x-3 gap-y-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
              <button
                aria-controls={builtInId}
                aria-expanded={showBuiltIn}
                className="inline-grid text-right hover:text-foreground focus-visible:text-foreground"
                onClick={() => setShowBuiltIn((open) => !open)}
                type="button"
              >
                <span className={cn("col-start-1 row-start-1", showBuiltIn && "invisible")}>Show built-in instructions</span>
                <span className={cn("col-start-1 row-start-1", !showBuiltIn && "invisible")}>Hide built-in instructions</span>
              </button>
              {instructions && <span className={cn(
                "tabular-nums",
                instructions.length > COMPACTION_INSTRUCTION_LIMIT * 0.9 && "text-amber-600 dark:text-amber-400"
              )}>{contextTokens(instructions.length)} / {contextTokens(COMPACTION_INSTRUCTION_LIMIT)} characters</span>}
            </div>
          </div>
          <SettingsCollapse id={builtInId} open={showBuiltIn}>
            <div className="mb-1.5 space-y-1 rounded-[6px] bg-muted/40 p-3 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground select-text">
              <p>{compactionInstructionPreview.prompt}</p>
              <p>{compactionInstructionPreview.additional}</p>
            </div>
          </SettingsCollapse>
          <Textarea
            className="max-h-56 min-h-20 rounded-[6px] text-sm"
            id={instructionsId}
            maxLength={COMPACTION_INSTRUCTION_LIMIT}
            onBlur={() => setGeneral({ compaction: { ...compaction, instructions: instructions || undefined } })}
            onChange={(event) => setInstructions(event.target.value)}
            placeholder="Added to Endurance's built-in instructions each time a chat is compacted."
            value={instructions}
          />
        </div>
      </SettingsCard>
    </SettingsSection>
  );
}

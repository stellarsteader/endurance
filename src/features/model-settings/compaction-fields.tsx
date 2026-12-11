import { CompactionStartInput } from "@/components/app/compaction-start-input";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { compactionDescription, compactionStartDraft, contextPercent, contextTokens, initialReplyReserve, parseCompactionStartDraft, type CompactionStartDraft } from "@/lib/compaction-display";
import { isPositiveTokenCount, parseCompactionStart, resolveCompactionStart, type CompactionSettings, type ModelCompactionPreferences } from "@/lib/compaction-settings";
import { isContextLimit } from "@/lib/context-window";
import { useEffect, useState, type ReactNode } from "react";

export function ModelEditorField({ label, hint, wide, children }: { label: string; hint?: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className="flex items-center gap-6">
      <div className={wide ? "shrink-0" : "min-w-0 flex-1"}>
        <div className="text-sm leading-[1.4]">{label}</div>
        {hint && <div className="mt-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">{hint}</div>}
      </div>
      <div className={wide ? "flex min-w-0 flex-1 justify-end" : "flex shrink-0 justify-end"}>{children}</div>
    </div>
  );
}

export function TokenEstimateField({ connectionId, modelId }: { connectionId: string; modelId: string }) {
  const [ratio, setRatio] = useState<number>();
  const [error, setError] = useState(false);
  const [resetting, setResetting] = useState(false);
  useEffect(() => {
    let current = true;
    void window.enduranceModels?.tokenEstimate(connectionId, modelId).then(
      (result) => { if (current) setRatio(result.ratio); },
      () => { if (current) setError(true); },
    );
    return () => { current = false; };
  }, [connectionId, modelId]);
  const change = ratio === undefined ? undefined : Math.round((ratio - 1) * 100);
  const hint = error ? "The token estimate is unavailable." : change === undefined ? "No measurements yet."
    : change > 0 ? `Measured requests are ${change}% larger than estimated.`
    : change < 0 ? `Measured requests are ${-change}% smaller than estimated.`
    : "Measured requests match the estimate.";
  async function reset() {
    setResetting(true);
    try {
      await window.enduranceModels?.tokenEstimate(connectionId, modelId, true);
      setRatio(undefined);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setResetting(false);
    }
  }
  return (
    <ModelEditorField hint={hint} label="Token estimate">
      <button className="rounded-sm text-(length:--settings-text-small) text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50" disabled={resetting} onClick={() => void reset()} type="button">Reset</button>
    </ModelEditorField>
  );
}

export type CompactionDraft = { reserve: string; start?: CompactionStartDraft };

export function modelCompactionDraft(preference: ModelCompactionPreferences): CompactionDraft {
  return {
    reserve: preference.replyReserve?.toString() ?? "",
    start: preference.compactionStart && compactionStartDraft(preference.compactionStart),
  };
}

export function parseWholeTokens(text: string) {
  const parsed = parseCompactionStart(text);
  return "start" in parsed && parsed.start?.unit === "tokens" ? parsed.start.value : undefined;
}

export function ContextLengthInput({ text, disabled, onChange }: { text: string; disabled: boolean; onChange: (value: string) => void }) {
  return (
    <Input
      aria-invalid={Boolean(text.trim()) && !isContextLimit(parseWholeTokens(text))}
      aria-label="Context length"
      className="h-7 w-32 rounded-[6px] text-right text-sm tabular-nums"
      disabled={disabled}
      inputMode="numeric"
      onChange={(event) => onChange(event.target.value)}
      placeholder="Automatic"
      value={text}
    />
  );
}

export function parseModelCompaction(draft: CompactionDraft, window?: number) {
  const replyReserve = parseWholeTokens(draft.reserve);
  const reserveInvalid = Boolean(draft.reserve.trim()) && (!isPositiveTokenCount(replyReserve) || (window !== undefined && replyReserve >= window));
  const parsed = draft.start && parseCompactionStartDraft(draft.start);
  const compactionStart = parsed && "start" in parsed ? parsed.start : undefined;
  return { preference: { replyReserve, compactionStart }, reserveInvalid, invalid: reserveInvalid || (draft.start !== undefined && !compactionStart) };
}

const MODES = { general: "Use general setting", custom: "Custom" };

export function ModelCompactionFields({ draft, general, window, thinking, disabled, onChange }: {
  draft: CompactionDraft;
  general: CompactionSettings;
  window?: number;
  thinking: boolean;
  disabled: boolean;
  onChange: (value: CompactionDraft) => void;
}) {
  const { preference, reserveInvalid } = parseModelCompaction(draft, window);
  const resolved = resolveCompactionStart({ general: general.start, model: preference, window, reserve: initialReplyReserve(window, thinking), auto: general.auto });
  const inherited = general.start && (general.start.unit === "percent" ? `${contextPercent(general.start.value)}%` : `${contextTokens(general.start.value)} tokens`);
  const custom = draft.start !== undefined;
  return (
    <>
      <ModelEditorField hint="Context kept free for the model's response." label="Reserved tokens for response">
        <Input
          aria-invalid={reserveInvalid}
          aria-label="Reserved tokens for response"
          className="h-7 w-32 rounded-[6px] text-right text-sm tabular-nums"
          disabled={disabled}
          inputMode="numeric"
          onChange={(event) => onChange({ ...draft, reserve: event.target.value })}
          placeholder="Automatic"
          value={draft.reserve}
        />
      </ModelEditorField>
      <ModelEditorField hint={custom ? undefined : inherited ?? "Automatic"} label="Start compacting at">
        <Select
          disabled={disabled}
          items={MODES}
          onValueChange={(value) => {
            if (value === "general" || value === "custom") {
              onChange({ ...draft, start: value === "custom" ? compactionStartDraft(general.start) : undefined });
            }
          }}
          value={custom ? "custom" : "general"}
        >
          <SelectTrigger aria-label="Compaction start setting" size="sm"><SelectValue /></SelectTrigger>
          <SelectContent align="end" className="w-max min-w-(--anchor-width)">
            <SelectItem value="general">Use general setting</SelectItem>
            <SelectItem value="custom">Custom</SelectItem>
          </SelectContent>
        </Select>
      </ModelEditorField>
      {draft.start !== undefined && <div className="flex justify-end">
        <CompactionStartInput disabled={disabled} draft={draft.start} onChange={(start) => onChange({ ...draft, start })} required window={window} />
      </div>}
      <p className="text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">{compactionDescription(resolved, general.auto)}</p>
    </>
  );
}

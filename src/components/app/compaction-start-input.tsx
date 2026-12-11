"use client";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { compactionStartDraft, parseCompactionStartDraft, type CompactionStartDraft } from "@/lib/compaction-display";
import { convertCompactionStart, type CompactionStart } from "@/lib/compaction-settings";
import { useState } from "react";

const UNITS = { percent: "Percent", tokens: "Tokens" };

export function CompactionStartInput({ draft, window, disabled, required, onCommit, onChange }: {
  draft: CompactionStartDraft;
  window?: number;
  disabled?: boolean;
  required?: boolean;
  onCommit?: (start?: CompactionStart) => void;
  onChange: (draft: CompactionStartDraft) => void;
}) {
  const [focused, setFocused] = useState(false);
  const parsed = parseCompactionStartDraft(draft);
  const invalid = "error" in parsed;
  const start = invalid ? undefined : parsed.start;
  return (
    <div className="flex items-center gap-2">
      <Input
        aria-invalid={invalid || (required && !start)}
        aria-label="Start compacting at"
        className="h-7 w-32 rounded-[6px] text-right text-sm tabular-nums"
        disabled={disabled}
        onBlur={() => {
          setFocused(false);
          if (!disabled && !invalid) onCommit?.(start);
        }}
        onChange={(event) => {
          const text = event.target.value;
          const trimmed = text.trimEnd();
          onChange(trimmed.endsWith("%") ? { unit: "percent", text: trimmed.slice(0, -1) } : { ...draft, text });
        }}
        onFocus={() => setFocused(true)}
        placeholder="Automatic"
        value={!focused && start?.unit === "tokens" ? start.value.toLocaleString("en-US") : draft.text}
      />
      <Select
        disabled={disabled || invalid}
        items={UNITS}
        onValueChange={(value) => {
          if (invalid || (value !== "percent" && value !== "tokens") || value === draft.unit) return;
          const converted = start && window !== undefined ? convertCompactionStart(start, value, window) : undefined;
          const next = converted ? compactionStartDraft(converted) : { ...draft, unit: value };
          const nextParsed = parseCompactionStartDraft(next);
          onChange(next);
          if (!("error" in nextParsed)) onCommit?.(nextParsed.start);
        }}
        value={draft.unit}
      >
        <SelectTrigger aria-label="Compaction start unit" size="sm"><SelectValue /></SelectTrigger>
        <SelectContent align="end" className="w-max min-w-(--anchor-width)">
          <SelectItem value="percent">Percent</SelectItem>
          <SelectItem value="tokens">Tokens</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

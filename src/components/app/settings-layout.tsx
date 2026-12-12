"use client";

import { cn } from "@/lib/utils";
import type { ReactNode } from "react";
import { PageScroll } from "./page-scroll";

export function SettingsPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <PageScroll>
      <div className="mx-auto w-full max-w-[680px]">
        <h1 className="mb-6 text-(length:--settings-text-title) leading-[1.6] font-medium">{title}</h1>
        <div className="flex flex-col gap-9">{children}</div>
      </div>
    </PageScroll>
  );
}

export function SettingsSection({
  label,
  action,
  notice,
  children,
  "aria-label": accessibleLabel,
}: {
  label?: string;
  action?: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
  "aria-label"?: string;
}) {
  return (
    <section aria-label={accessibleLabel ?? label}>
      {(label || action || notice) && (
        <div className="mb-4 px-2 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
          <div className="flex items-center justify-between gap-2">
            {label && <h2 className="min-w-0 truncate">{label}</h2>}
            {action && <div className="ml-auto">{action}</div>}
          </div>
          {notice && <div className="mt-2">{notice}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function SettingsCard({ children, dividers = true, className }: { children: ReactNode; dividers?: boolean; className?: string }) {
  return (
    <div className={cn("overflow-hidden rounded-[12px] border bg-card", dividers && "settings-card-dividers", className)}>
      {children}
    </div>
  );
}

export function SettingsCollapse({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
      )}
      id={id}
    >
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {children}
      </div>
    </div>
  );
}

export function SettingsRow({
  label,
  hint,
  children,
  controlClassName,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  controlClassName?: string;
}) {
  return (
    <div className={cn("settings-row flex flex-wrap items-center gap-x-6 gap-y-2", hint && "settings-row-with-description")}>
      <div className="min-w-0 flex-[1_1_13rem] space-y-1 [overflow-wrap:anywhere]">
        <div className="text-(length:--settings-text-row) leading-[1.4]">{label}</div>
        {hint && <div className="text-(length:--settings-text-row) leading-[1.35] text-muted-foreground">{hint}</div>}
      </div>
      {children && <div className={cn("ml-auto flex max-w-full flex-col items-end gap-1", controlClassName)}>{children}</div>}
    </div>
  );
}

export function SettingsSwitch({ checked, disabled, onChange, label }: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={cn(
        "relative inline-flex h-5 w-8 shrink-0 items-center rounded-full p-0.5 disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-foreground/80" : "bg-foreground/15"
      )}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      role="switch"
      type="button"
    >
      <span className={cn("size-4 rounded-full bg-white shadow-sm", checked && "translate-x-3")} />
    </button>
  );
}

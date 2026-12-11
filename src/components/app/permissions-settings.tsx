"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useStore } from "@/lib/store";
import type { Approval } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ChevronDownIcon } from "lucide-react";
import { APPROVALS } from "./composer";
import { SettingsCard, SettingsPage, SettingsRow } from "./settings-layout";

/** Settings → Permissions: the approval mode a new chat starts in. Each chat keeps its own from its first message. */
export function PermissionsSettings() {
  const { settings, setSettings } = useStore();
  const current = APPROVALS.find((item) => item.id === settings.defaultApproval) ?? APPROVALS[0];

  return (
    <SettingsPage title="Permissions">
      <SettingsCard>
        <SettingsRow
          hint="A new chat starts in this mode. Change it for one chat from the message box; that chat keeps its mode."
          label="Default for new chats"
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  className={cn(
                    "flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-sm outline-none hover:bg-muted/50 data-popup-open:bg-muted",
                    current.danger && "text-orange-500 dark:text-orange-400"
                  )}
                  type="button"
                />
              }
            >
              <current.icon className="size-3.5" />
              {current.label}
              <ChevronDownIcon className="size-3.5 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[22rem] p-1" sideOffset={6}>
              <DropdownMenuRadioGroup onValueChange={(value) => setSettings({ defaultApproval: value as Approval })} value={current.id}>
                {APPROVALS.map((item) => (
                  <DropdownMenuRadioItem
                    className="items-center gap-2 rounded-md py-1 px-2 text-sm font-normal leading-none"
                    key={item.id}
                    value={item.id}
                  >
                    <item.icon className={cn("size-4", item.danger ? "text-orange-500!" : "text-muted-foreground!")} />
                    <span className="flex min-w-0 flex-col">
                      <span className={cn("leading-4", item.danger ? "text-orange-500! dark:text-orange-400!" : "text-foreground!")}>{item.label}</span>
                      <span className={cn("text-(length:--settings-text-small) leading-4", item.danger ? "text-orange-500/80!" : "text-muted-foreground!")}>{item.hint}</span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
      </SettingsCard>
    </SettingsPage>
  );
}

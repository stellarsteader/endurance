"use client";

import { Button } from "@/components/ui/button";
import { usePanels } from "./panel-layout";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useStore, type Thread } from "@/lib/store";
import { cn } from "@/lib/utils";
import { GhostIcon, PanelLeftIcon, PanelRightIcon, SquarePenIcon } from "lucide-react";
import type { ReactNode } from "react";

export function TitleBarButton({
  label,
  shortcut,
  onClick,
  pressed,
  children,
}: {
  label: string;
  shortcut?: string;
  onClick: () => void;
  /** A toggle that is on shows the full fill, as open and selected controls do (DESIGN.md: States). */
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label}
            aria-pressed={pressed}
            className={cn("size-7 text-muted-foreground [&_svg]:size-[15px]", pressed && "bg-muted text-foreground hover:bg-muted")}
            onClick={onClick}
            size="icon-sm"
            variant="ghost"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut && <Kbd className="ml-1">{shortcut}</Kbd>}
      </TooltipContent>
    </Tooltip>
  );
}

export const TRAFFIC_LIGHTS_WIDTH = 52;

export function WindowControls() {
  const { changePanel } = usePanels();
  const { newThread, settingsSection } = useStore();
  return (
    <>
      {window.endurance?.platform === "darwin" ? <div aria-hidden className="mr-3 h-3 shrink-0" style={{ width: TRAFFIC_LIGHTS_WIDTH }} /> : <div className="mr-3 flex items-center gap-2">
        <span className="size-3 rounded-full bg-[#ff5f57]" />
        <span className="size-3 rounded-full bg-[#febc2e]" />
        <span className="size-3 rounded-full bg-[#28c840]" />
      </div>}
      <TitleBarButton label="Toggle sidebar" onClick={() => changePanel("sidebar")} shortcut="⌘B">
        <PanelLeftIcon />
      </TitleBarButton>
      {/* Settings replace the chat list; the Library page keeps it, so New chat stays. */}
      {settingsSection === null && (
        <TitleBarButton label="New chat" onClick={() => newThread()} shortcut="⌘⇧O">
          <SquarePenIcon />
        </TitleBarButton>
      )}
    </>
  );
}

export function WorkspaceToggle() {
  const { changePanel, workspaceDocked, drawer } = usePanels();
  return (
    <TitleBarButton label="Toggle workspace" onClick={() => changePanel("workspace")} pressed={workspaceDocked || drawer === "workspace"} shortcut="⌘J">
      <PanelRightIcon />
    </TitleBarButton>
  );
}

export function ChatTitleBar({
  thread,
  showWindowControls,
  end,
}: {
  thread: Thread;
  showWindowControls: boolean;
  end?: ReactNode;
}) {
  const { statuses } = useStore();
  const activeStatus = statuses[thread.id];

  return (
    <header className="desktop-drag flex h-10 shrink-0 select-none items-center gap-0.5 px-3">
      {showWindowControls && <WindowControls />}
      <div className={cn("flex min-w-0 flex-1 items-center gap-2", showWindowControls ? "ml-3" : "ml-1")}>
        {thread.temporary && <GhostIcon className="size-3.5 shrink-0 text-muted-foreground" />}
        <span className="truncate font-medium text-[13px]">{thread.title}</span>
        {activeStatus === "streaming" && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-sky-500" />}
      </div>
      {end}
    </header>
  );
}

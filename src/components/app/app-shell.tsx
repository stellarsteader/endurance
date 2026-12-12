"use client";

import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { CHAT_MIN_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_HANDLE_WIDTH } from "@/lib/panel-layout";
import { PanelDrawer, PanelLayoutContext, usePanels, useShellPanels } from "./panel-layout";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { StoreProvider, useStore } from "@/lib/store";
import { useCallback, useEffect, useState } from "react";
import { AppearanceSettings } from "./appearance-settings";
import { ConnectionsSettings } from "./connections-settings";
import { ModelsSettings } from "@/features/model-settings/models-settings";
import { ModelSettingsSync } from "@/features/model-settings/use-chat-models";
import { DownloadsSync } from "@/features/model-settings/downloads";
import { ChatSession, closeActiveChatView } from "./chat-session";
import { LibraryPage } from "./library";
import { HistorySettings, RecoveryNudge } from "./history-settings";
import { StorageSettings } from "./storage-settings";
import { VoiceSettings } from "./voice-settings";
import { GeneralSettings } from "./general-settings";
import { PermissionsSettings } from "./permissions-settings";
import { VaultGate } from "./vault-gate";
import { CommandPalette } from "./command-palette";
import { openFindInChat } from "./find-bar";
import { NewProjectHost, ProjectSettingsHost, Sidebar } from "./sidebar";
import { WindowControls } from "./title-bar";

function SidebarTopBar() {
  return (
    <header className="desktop-drag flex h-10 shrink-0 select-none items-center gap-0.5 px-3">
      <WindowControls />
    </header>
  );
}

function SettingsTitleBar({ withWindowControls }: { withWindowControls: boolean }) {
  return (
    <header className="desktop-drag flex h-10 shrink-0 select-none items-center gap-0.5 px-3">
      {withWindowControls && <WindowControls />}
    </header>
  );
}

function Shortcuts() {
  const { changePanel } = usePanels();
  const { setPaletteOpen, setModelPickerOpen, newThread, paletteOpen, settingsSection, librarySection } = useStore();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setPaletteOpen(!paletteOpen);
      } else if (key === "b") {
        e.preventDefault();
        changePanel("sidebar");
      } else if (key === "j" && settingsSection === null && librarySection === null) {
        e.preventDefault();
        changePanel("workspace");
      } else if (key === "/") {
        e.preventDefault();
        setModelPickerOpen(true);
      } else if (key === "o" && e.shiftKey) {
        e.preventDefault();
        newThread();
      } else if (key === "f" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        openFindInChat();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changePanel, setPaletteOpen, setModelPickerOpen, newThread, paletteOpen, settingsSection, librarySection]);

  useEffect(() => {
    const desktop = window.endurance;
    if (!desktop || desktop.platform === "darwin") return;
    let focused: boolean | undefined;
    const observer = new MutationObserver(() => update(document.activeElement));
    const update = (target: EventTarget | null) => {
      const next = target instanceof HTMLElement && Boolean(target.closest(".xterm")) && target.checkVisibility();
      if (next === focused) return;
      focused = next;
      desktop.setTerminalFocused(focused);
      // A focused terminal can be removed without firing focusout.
      if (focused) observer.observe(document.body, { childList: true, subtree: true });
      else observer.disconnect();
    };
    const focusIn = (event: FocusEvent) => update(event.target);
    const focusOut = (event: FocusEvent) => update(event.relatedTarget);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("focusout", focusOut);
    update(document.activeElement);
    return () => {
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("focusout", focusOut);
      observer.disconnect();
      if (focused) desktop.setTerminalFocused(false);
    };
  }, []);

  return null;
}

function dismissOverlay() {
  const popups = document.querySelectorAll<HTMLElement>(
    "[data-open]:is([role=dialog], [role=alertdialog], [role=menu], [data-slot=select-content])"
  );
  const popup = [...popups].findLast((item) => item.checkVisibility({ visibilityProperty: true }) && !item.closest("[inert]"));
  if (!popup) return false;
  // Use the popup's Escape handler without sending Escape to the composer.
  popup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  return true;
}

function useCloseActive() {
  const { paletteOpen, setPaletteOpen, settingsSection, setSettingsSection, librarySection, setLibrarySection } = useStore();
  const closeActive = useCallback(() => {
    if (dismissOverlay()) return;
    if (paletteOpen) {
      setPaletteOpen(false);
      return;
    }
    const findButtons = [...document.querySelectorAll<HTMLButtonElement>("[role=search] button:is([aria-label=Close], [aria-label='Close find'])")]
      .filter((button) => button.checkVisibility() && !button.closest("[inert]"));
    const findClose = findButtons.find((button) => button.closest("[role=search]")?.contains(document.activeElement)) ?? findButtons.at(-1);
    if (findClose) {
      findClose.click();
      return;
    }
    if (settingsSection !== null) setSettingsSection(null);
    else if (librarySection !== null) setLibrarySection(null);
    else closeActiveChatView();
  }, [librarySection, paletteOpen, setLibrarySection, setPaletteOpen, setSettingsSection, settingsSection]);
  useEffect(() => window.endurance?.onCloseActive(closeActive), [closeActive]);
  return closeActive;
}

/** A clicked notification opens the chat it was about (Settings → General). */
function NotificationOpener() {
  const { threads, selectThread, setSettingsSection, setLibrarySection } = useStore();
  const [target, setTarget] = useState<string>();
  useEffect(() => {
    const desktop = window.endurance;
    void desktop?.notificationChat().then((id) => { if (id) setTarget(id); }).catch(() => {});
    return desktop?.onOpenChat(setTarget);
  }, []);
  useEffect(() => {
    if (!target || !threads.some((thread) => thread.id === target)) return;
    setSettingsSection(null);
    setLibrarySection(null);
    selectThread(target);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTarget(undefined);
  }, [target, threads, selectThread, setSettingsSection, setLibrarySection]);
  return null;
}

const MAX_MOUNTED = 6;

/** Stays mounted while Settings or the Library is open: an unmounted chat stops its reply. Hidden then, no chat is active. */
function Sessions({ shown }: { shown: boolean }) {
  const { threads, activeId, loadThread, statuses } = useStore();
  const [childChats, setChildChats] = useState<string[]>([]);
  useEffect(() => {
    const desktop = window.endurance;
    if (!desktop) return;
    let disposed = false;
    const updated = new Set<string>();
    const remove = desktop.onChildChanged(({ chatId, view }) => {
      updated.add(chatId);
      setChildChats((ids) => view.ready || view.active ? ids.includes(chatId) ? ids : [...ids, chatId] : ids.includes(chatId) ? ids.filter((id) => id !== chatId) : ids);
    });
    void desktop.readyChildChats().then((ids) => {
      if (!disposed) setChildChats((current) => [...new Set([...current, ...ids.filter((id) => !updated.has(id))])]);
    }).catch(() => {});
    return () => { disposed = true; remove(); };
  }, []);
  useEffect(() => {
    for (const chatId of childChats) if (threads.some((thread) => thread.id === chatId && thread.loaded === false)) loadThread(chatId);
  }, [childChats, loadThread, threads]);
  const [mounted, setMounted] = useState<string[]>([activeId]);
  if (!mounted.includes(activeId)) {
    setMounted([activeId, ...mounted].slice(0, MAX_MOUNTED));
  }

  return (
    <>
      {[...new Set([...mounted, ...childChats, ...Object.keys(statuses).filter((id) => statuses[id] === "streaming")])].map((id) => {
        const thread = threads.find((t) => t.id === id);
        // A saved chat shows once its messages are read (lib/store), so the conversation starts with all of them.
        if (!thread || thread.loaded === false) return null;
        return <ChatSession active={shown && id === activeId} key={id} thread={thread} />;
      })}
    </>
  );
}

function Layout() {
  const { settingsSection, librarySection } = useStore();
  const [width, setWidth] = useState(() => document.documentElement.clientWidth);
  const observeShell = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const panels = useShellPanels(width);
  const sidebar = (
    <div className="flex h-full flex-col">
      <SidebarTopBar />
      <div className="min-h-0 flex-1"><Sidebar /></div>
    </div>
  );
  const closeActive = useCloseActive();
  const page = settingsSection ?? librarySection;
  return (
    <PanelLayoutContext.Provider value={panels}>
      <div ref={observeShell} className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        <ResizablePanelGroup className="min-h-0 flex-1" orientation="horizontal"
          onLayoutChanged={(layout, meta) => {
            if (meta.isUserInteraction && layout.sidebar !== undefined) {
              panels.setSidebarWidth(Math.round(layout.sidebar / 100 * (width - SIDEBAR_HANDLE_WIDTH)));
            }
          }}>
          {panels.sidebarDocked && (
            <>
              <ResizablePanel
                defaultSize={panels.sidebarWidth}
                groupResizeBehavior="preserve-pixel-size"
                id="sidebar"
                maxSize={420}
                minSize={SIDEBAR_MIN_WIDTH}
              >
                {sidebar}
              </ResizablePanel>
              <ResizableHandle style={{ width: SIDEBAR_HANDLE_WIDTH }} />
            </>
          )}
          <ResizablePanel id="main" minSize={CHAT_MIN_WIDTH}>
            <div className="flex h-full min-w-0 flex-col">
              {page !== null && <SettingsTitleBar withWindowControls={!panels.sidebarDocked} />}
              <main className="min-h-0 flex-1 bg-background">
                <Sessions shown={page === null} />
                {librarySection !== null ? (
                  <LibraryPage />
                ) : settingsSection === null ? null : settingsSection === "appearance" ? (
                  <AppearanceSettings />
                ) : settingsSection === "connections" ? (
                  <ConnectionsSettings />
                ) : settingsSection === "models" ? (
                  <ModelsSettings />
                ) : settingsSection === "history" ? (
                  <HistorySettings />
                ) : settingsSection === "storage" ? (
                  <StorageSettings />
                ) : settingsSection === "voice" ? (
                  <VoiceSettings />
                ) : settingsSection === "permissions" ? (
                  <PermissionsSettings />
                ) : (
                  <GeneralSettings />
                )}
              </main>
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
        <PanelDrawer side="sidebar" width={panels.sidebarWidth}>{sidebar}</PanelDrawer>
        <CommandPalette onCloseActive={closeActive} />
        <ProjectSettingsHost />
        <NewProjectHost />
        <Shortcuts />
        <NotificationOpener />
      </div>
    </PanelLayoutContext.Provider>
  );
}

export function AppShell() {
  return (
    <TooltipProvider delay={300}>
      <VaultGate>
        <StoreProvider>
          <ModelSettingsSync />
          <DownloadsSync />
          <Layout />
          <RecoveryNudge />
          <Toaster position="bottom-right" />
        </StoreProvider>
      </VaultGate>
    </TooltipProvider>
  );
}

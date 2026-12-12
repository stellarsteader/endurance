import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { panelLayout, SIDEBAR_DEFAULT_WIDTH } from "@/lib/panel-layout";
import { useStore } from "@/lib/store";

type Panel = "sidebar" | "workspace";

export function useShellPanels(width: number) {
  const { activeId, settingsSection, librarySection, sidebarOpen, workspaceOpen, setSidebarOpen, setWorkspaceOpen } = useStore();
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const expanded = !!expandedChats[activeId];
  const setExpanded = useCallback((value: boolean) => setExpandedChats(chats => ({ ...chats, [activeId]: value })), [activeId]);
  // T3 Code's apps/web/src/components/ui/sidebar.tsx keeps sheet state separate from the requested desktop state.
  const [drawer, setDrawer] = useState<Panel | null>(null);
  const [temporaryDock, setTemporaryDock] = useState({ sidebar: false, workspace: false });
  const sidebarRequested = sidebarOpen || temporaryDock.sidebar;
  const layout = panelLayout(width, sidebarWidth, sidebarRequested, workspaceOpen || temporaryDock.workspace, expanded);
  const { sidebarFits, workspaceFits } = layout;
  const drawerFits = drawer === "sidebar" ? sidebarFits : workspaceFits;
  if (drawer && drawerFits) {
    setTemporaryDock(docks => ({ ...docks, [drawer]: true }));
    setDrawer(null);
  } else if ((temporaryDock.sidebar && !sidebarFits) || (temporaryDock.workspace && !workspaceFits)) {
    setTemporaryDock({ sidebar: temporaryDock.sidebar && sidebarFits, workspace: temporaryDock.workspace && workspaceFits });
  }

  const navigation = activeId + "/" + (settingsSection ?? librarySection ?? "");
  const [previousNavigation, setPreviousNavigation] = useState(navigation);
  if (previousNavigation !== navigation) {
    setPreviousNavigation(navigation);
    setDrawer(null);
  }
  const changePanel = useCallback((panel: Panel, open?: boolean) => {
    const fits = panel === "sidebar" ? sidebarFits : workspaceFits;
    if (!fits) {
      setDrawer(current => (open ?? current !== panel) ? panel : null);
      return;
    }
    setDrawer(null);
    const docked = panel === "sidebar" ? layout.sidebarDocked : layout.workspaceDocked;
    setTemporaryDock(docks => ({ ...docks, [panel]: false }));
    (panel === "sidebar" ? setSidebarOpen : setWorkspaceOpen)(open ?? !docked);
  }, [sidebarFits, workspaceFits, layout.sidebarDocked, layout.workspaceDocked, setSidebarOpen, setWorkspaceOpen]);
  return { ...layout, sidebarWidth, setSidebarWidth, drawer, setDrawer, changePanel, expanded, setExpanded };
}

export const PanelLayoutContext = createContext<ReturnType<typeof useShellPanels> | null>(null);
export function usePanels() {
  const value = useContext(PanelLayoutContext);
  if (!value) throw new Error("Missing panel layout");
  return value;
}

export function PanelDrawer({ side, width, children }: { side: Panel; width: number; children: ReactNode }) {
  const { drawer, setDrawer } = usePanels();
  return (
    <Dialog open={drawer === side} onOpenChange={open => { if (!open) setDrawer(null); }}>
      <DialogPortal>
        {/* The scrim fades as long as the drawer slides. A shorter fade ends early and shows the scrim again until both unmount. */}
        <DialogOverlay className="bg-black/10 transition-opacity duration-200 ease-out data-closed:animate-none data-ending-style:opacity-0 data-open:animate-none data-starting-style:opacity-0 motion-reduce:transition-none" />
        <BaseDialog.Popup data-panel-drawer={side} className={`fixed inset-y-0 z-50 max-w-[calc(100%-2rem)] overflow-hidden bg-background shadow-lg outline-none transition-transform duration-200 ease-out motion-reduce:transition-none ${side === "sidebar" ? "left-0 border-r data-ending-style:-translate-x-full data-starting-style:-translate-x-full" : "right-0 border-l data-ending-style:translate-x-full data-starting-style:translate-x-full"}`} style={{ width }}>
          <DialogTitle className="sr-only">{side === "sidebar" ? "Sidebar" : "Workspace"}</DialogTitle>
          {drawer === side && children}
        </BaseDialog.Popup>
      </DialogPortal>
    </Dialog>
  );
}

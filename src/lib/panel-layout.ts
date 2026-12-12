export const CHAT_MIN_WIDTH = 420;
export const WORKSPACE_MIN_WIDTH = 340;
export const SIDEBAR_DEFAULT_WIDTH = 248;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_HANDLE_WIDTH = 1;
export const WORKSPACE_HANDLE_WIDTH = 4;

export function panelLayout(width: number, sidebarWidth: number, sidebarRequested: boolean, workspaceRequested: boolean, expanded = false) {
  const sidebarSpace = sidebarWidth + SIDEBAR_HANDLE_WIDTH;
  const sidebarFits = width >= sidebarSpace + CHAT_MIN_WIDTH;
  const workspaceFits = width >= (expanded ? WORKSPACE_MIN_WIDTH : CHAT_MIN_WIDTH + WORKSPACE_HANDLE_WIDTH + WORKSPACE_MIN_WIDTH)
    + (sidebarRequested && (!expanded || sidebarFits) ? sidebarSpace : 0);
  return {
    sidebarFits,
    workspaceFits,
    sidebarDocked: sidebarRequested && sidebarFits,
    workspaceDocked: workspaceRequested && workspaceFits,
  };
}

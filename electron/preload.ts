import type { ShellView } from "../src/lib/shell-session";
import type { ChildView } from "../src/lib/children";
import { installBrowserBridge } from "./browser-preload";
import { contextBridge, ipcRenderer } from "electron";
import { installModelSettingsBridge } from "./model-settings-preload";
import { installWorkspaceBridge } from "./workspace-preload";
import { installHistoryBridge } from "./history-preload";
import { installVoiceBridge } from "./voice-preload";
import { installTerminalBridge } from "./terminal-preload";
import { installUpdatesBridge } from "./updates-preload";
import { installStorageBridge } from "./storage-preload";
import type { AgentBrowserNavigation, CatalogResult, ChatEvent, DesktopAPI } from "../src/lib/desktop";
import type { ConnectionView } from "../src/lib/connections";

function subscribe<T>(channel: string, listener: (value: T) => void) {
  const receive = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, receive);
  return () => {
    ipcRenderer.removeListener(channel, receive);
  };
}

const api: DesktopAPI = {
  platform: process.platform,
  connections: (legacy) => ipcRenderer.invoke("connections:list", legacy),
  onConnections: (listener) => subscribe<ConnectionView[]>("connections:changed", listener),
  catalog: (connectionId) => ipcRenderer.invoke("connections:catalog", connectionId),
  onCatalog: (listener) => subscribe<CatalogResult[]>("catalog:changed", listener),
  detect: () => ipcRenderer.invoke("connections:detect"),
  addRuntime: (id) => ipcRenderer.invoke("connections:add-runtime", id),
  addFound: (baseUrl) => ipcRenderer.invoke("connections:add-found", baseUrl),
  ignoreFound: (baseUrl) => ipcRenderer.invoke("connections:ignore-found", baseUrl),
  switchToIdentified: (id) => ipcRenderer.invoke("connections:switch-identified", id),
  keepRuntime: (id) => ipcRenderer.invoke("connections:keep-runtime", id),
  checkServer: (draft) => ipcRenderer.invoke("connections:check-server", draft),
  addServer: (draft) => ipcRenderer.invoke("connections:add-server", draft),
  updateConnection: (id, edit) => ipcRenderer.invoke("connections:update", id, edit),
  reorderConnections: (ids) => ipcRenderer.invoke("connections:reorder", ids),
  serverInfo: (id) => ipcRenderer.invoke("connections:server-info", id),
  ollamaMeasured: (id) => ipcRenderer.invoke("connections:ollama-measured", id),
  removeConnection: (id) => ipcRenderer.invoke("connections:remove", id),
  testConnection: (id, test) => ipcRenderer.invoke("connections:test", id, test),
  shellView: (chatId, ephemeral) => ipcRenderer.invoke("shell:view", chatId, ephemeral),
  onShellUpdate: (listener) => subscribe<{ chatId: string; record: ShellView }>("shell:update", listener),
  stopShell: (chatId, id) => ipcRenderer.invoke("shell:stop", chatId, id),
  childView: (chatId, ephemeral) => ipcRenderer.invoke("child:view", chatId, ephemeral),
  readyChildChats: () => ipcRenderer.invoke("child:ready"),
  onChildChanged: (listener) => subscribe<{ chatId: string; view: ChildView }>("child:changed", listener),
  stopChildren: (chatId, request, id) => ipcRenderer.invoke("child:stop", chatId, request, id),
  startChat: (id, body) => ipcRenderer.invoke("chat:start", id, body),
  cancelChat: (id) => ipcRenderer.send("chat:cancel", id),
  stopApproval: (id, ephemeral) => ipcRenderer.invoke("chat:stop-approval", id, ephemeral),
  dismissTodos: (chatId, listId) => ipcRenderer.send("chat:dismiss-todos", chatId, listId),
  editPlan: (edit) => ipcRenderer.invoke("chat:edit-plan", edit),
  showChats: (ids) => ipcRenderer.send("chat:visible", ids),
  compactChat: (body) => ipcRenderer.invoke("chat:compact", body),
  undoEdits: (chatId, projectId, files) => ipcRenderer.invoke("chat:undo-edits", chatId, projectId, files),
  saveAttachment: (name, mediaType, data) => ipcRenderer.invoke("attachments:save", name, mediaType, data),
  convertImage: (data) => ipcRenderer.invoke("attachments:convert-image", data),
  readAttachment: (id) => ipcRenderer.invoke("attachments:read", id),
  readAttachmentText: (id) => ipcRenderer.invoke("attachments:read-text", id),
  saveAttachmentCopy: (id, filename) => ipcRenderer.invoke("attachments:save-copy", id, filename),
  exportChat: (filename, format, text) => ipcRenderer.invoke("chat:export", filename, format, text),
  onChatEvent: (listener) => subscribe<ChatEvent>("chat:event", listener),
  titleChat: (body) => ipcRenderer.invoke("chat:title", body),
  notify: (notice) => ipcRenderer.send("chat:notify", notice),
  notificationChat: () => ipcRenderer.invoke("chat:notification-chat"),
  takeApprovalAction: (id) => ipcRenderer.invoke("chat:notification-answer", id),
  onOpenChat: (listener) => subscribe<string>("chat:open", listener),
  onCloseActive: (listener) => subscribe<void>("window:close-active", listener),
  setTerminalFocused: (focused) => ipcRenderer.send("window:terminal-focus", focused),
  onAgentBrowserNavigation: (listener) => subscribe<AgentBrowserNavigation>("browser:agent-navigation", listener),
};
contextBridge.exposeInMainWorld("endurance", api);
installModelSettingsBridge();
installWorkspaceBridge();
installHistoryBridge();
installVoiceBridge();
installTerminalBridge();
installBrowserBridge();
installUpdatesBridge();
installStorageBridge();

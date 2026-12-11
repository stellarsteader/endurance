import { contextBridge, ipcRenderer } from "electron";
import type { HistoryAPI, VaultProgress } from "../src/lib/history-api";

export function installHistoryBridge() {
  const api: HistoryAPI = {
    sessions: () => ipcRenderer.invoke("history:sessions"),
    messages: (id) => ipcRenderer.invoke("history:messages", id),
    forkSession: (id, replyId) => ipcRenderer.invoke("history:fork-session", id, replyId),
    saveSession: (session) => ipcRenderer.invoke("history:save-session", session),
    deleteSession: (id, browserIds) => ipcRenderer.invoke("history:delete-session", id, browserIds),
    prepareChatExport: () => ipcRenderer.invoke("history:prepare-export"),
    exportAllChats: (ticket) => ipcRenderer.invoke("history:export-all", ticket),
    deleteAllChats: (browserIds) => ipcRenderer.invoke("history:delete-all", browserIds),
    requests: () => ipcRenderer.invoke("history:requests"),
    deleteRequest: (id) => ipcRenderer.invoke("history:delete-request", id),
    clearRequests: () => ipcRenderer.invoke("history:clear-requests"),
    settings: () => ipcRenderer.invoke("history:settings"),
    setSettings: (value) => ipcRenderer.invoke("history:set-settings", value),
    vault: () => ipcRenderer.invoke("vault:status"),
    retryVault: () => ipcRenderer.invoke("vault:retry"),
    recoverVault: (recoveryKey) => ipcRenderer.invoke("vault:recover", recoveryKey),
    newRecoveryKey: () => ipcRenderer.invoke("vault:recovery-key"),
    saveRecoveryKey: (recoveryKey) => ipcRenderer.invoke("vault:save-recovery-key", recoveryKey),
    rotateKey: () => ipcRenderer.invoke("vault:rotate"),
    startOver: () => ipcRenderer.invoke("vault:start-over"),
    onVaultProgress: (listener) => {
      const forward = (_event: Electron.IpcRendererEvent, progress: VaultProgress) => listener({ stage: progress.stage, done: progress.done, total: progress.total });
      ipcRenderer.on("vault:progress", forward);
      return () => ipcRenderer.removeListener("vault:progress", forward);
    },
  };
  contextBridge.exposeInMainWorld("enduranceHistory", api);
}

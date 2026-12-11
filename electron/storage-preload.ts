import { contextBridge, ipcRenderer } from "electron";
import type { StorageAPI } from "../src/lib/storage-api";

export function installStorageBridge() {
  const api: StorageAPI = {
    locations: () => ipcRenderer.invoke("storage:locations"),
    reveal: (id) => ipcRenderer.invoke("storage:reveal", id),
  };
  contextBridge.exposeInMainWorld("enduranceStorage", api);
}

import { contextBridge, ipcRenderer } from "electron";
import type { BrowserAPI, BrowserState } from "../src/lib/browser-api";

export function installBrowserBridge() {
  const api: BrowserAPI = {
    state: (id) => ipcRenderer.invoke("browser:state", id),
    place: (id, bounds) => ipcRenderer.send("browser:place", id, bounds),
    control: (id, action, value) => ipcRenderer.invoke("browser:control", id, action, value),
    closeChat: (id) => ipcRenderer.send("browser:close-chat", id),
    onState: (listener) => {
      const receive = (_event: unknown, state: BrowserState) => listener(state);
      ipcRenderer.on("browser:state", receive);
      return () => { ipcRenderer.removeListener("browser:state", receive); };
    },
  };
  contextBridge.exposeInMainWorld("enduranceBrowser", api);
}

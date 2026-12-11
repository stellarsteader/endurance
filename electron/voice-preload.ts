import { contextBridge, ipcRenderer } from "electron";
import type { VoiceAPI } from "../src/lib/voice-api";

export function installVoiceBridge() {
  const api: VoiceAPI = {
    microphoneStatus: () => ipcRenderer.invoke("voice:microphone-status"),
    openSystemSettings: (pane) => ipcRenderer.invoke("voice:open-settings", pane),
    transcribe: (id, choice, audio) => ipcRenderer.invoke("voice:transcribe", id, choice, audio),
    cancelTranscription: (id) => ipcRenderer.send("voice:cancel", id),
  };
  contextBridge.exposeInMainWorld("enduranceVoice", api);
}

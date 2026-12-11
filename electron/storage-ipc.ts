import { app, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { ElectronAppAdapter } from "electron-updater/out/ElectronAppAdapter.js";
import { parseUpdateInfo } from "electron-updater/out/providers/Provider.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hostOf, isLoopbackHost } from "../src/lib/connections";
import type { StorageLocation } from "../src/lib/storage-api";
import { resolveConnection } from "./connections-ipc";
import { book } from "./connection-store";
import { historyFile } from "./vault-key";

const updaterApp = new ElectronAppAdapter(app);

function updatesFolder() {
  const configPath = updaterApp.appUpdateConfigPath;
  if (!updaterApp.isPackaged || !existsSync(configPath)) return undefined;
  try {
    const config = parseUpdateInfo(readFileSync(configPath, "utf8"), "app-update.yml", pathToFileURL(configPath)) as { updaterCacheDirName?: string } | null;
    return path.join(updaterApp.baseCachePath, config?.updaterCacheDirName || updaterApp.name);
  } catch {
    return undefined;
  }
}

function directoryExists(folder: string) {
  try {
    return statSync(folder, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function ollamaFolder() {
  const saved = book.get("ollama");
  if (!saved || !isLoopbackHost(hostOf(saved.baseUrl))) return undefined;
  // Management metadata is present only for a connected server at its saved address.
  if (!resolveConnection(saved.id)?.management) return undefined;

  const home = process.platform === "win32" ? process.env.USERPROFILE || homedir() : homedir();
  const defaultFolder = process.platform === "linux" ? "/usr/share/ollama/.ollama/models" : path.join(home, ".ollama", "models");
  const folder = process.env.OLLAMA_MODELS || defaultFolder;
  return path.isAbsolute(folder) && directoryExists(folder) ? folder : undefined;
}

function locations(): StorageLocation[] {
  const userData = app.getPath("userData");
  const userDataExists = directoryExists(userData);
  const chats = historyFile();
  const partitions = path.join(app.getPath("sessionData"), "Partitions");
  const updates = updatesFolder();
  const ollama = ollamaFolder();
  const results: StorageLocation[] = [
    { id: "app-data", path: userData, exists: userDataExists, revealable: true },
    { id: "chats", path: chats, exists: existsSync(chats), revealable: true },
    { id: "keys", path: userData, exists: userDataExists, revealable: false },
    { id: "browser-data", path: partitions, exists: directoryExists(partitions), revealable: true },
  ];
  if (updates) results.push({ id: "updates", path: updates, exists: directoryExists(updates), revealable: true });
  if (ollama) results.push({ id: "ollama", path: ollama, exists: true, revealable: true });
  return results;
}

export function registerStorageIPC(trusted: (event: IpcMainInvokeEvent) => void) {
  ipcMain.handle("storage:locations", (event) => {
    trusted(event);
    return locations();
  });
  ipcMain.handle("storage:reveal", (event, id: unknown) => {
    trusted(event);
    const location = locations().find((item) => item.id === id);
    if (!location?.revealable || !location.exists) throw new Error("This storage location is unavailable.");
    shell.showItemInFolder(location.path);
  });
}

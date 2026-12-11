/**
 * Chat exports share the same save dialog. A single chat comes from the window, while the history worker
 * writes a full archive. The window never learns or names a path.
 */
import { app, BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import type { WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXPORT_EXTENSION, EXPORT_FORMATS, MAX_EXPORT, exportFilename, type ChatExportFormat } from "../src/lib/chat-export";
import { history } from "./history-ipc";

const FILTERS: Record<ChatExportFormat, Electron.FileFilter> = {
  markdown: { name: "Markdown", extensions: ["md"] },
  json: { name: "JSON", extensions: ["json"] },
};

async function chooseExportFile(event: IpcMainInvokeEvent, name: string, filter: Electron.FileFilter) {
  const window = BrowserWindow.fromWebContents(event.sender);
  const options = { defaultPath: join(app.getPath("downloads"), name), filters: [filter] };
  const chosen = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
  return chosen.canceled ? undefined : chosen.filePath;
}

export function registerExportIPC(trusted: (event: IpcMainInvokeEvent | IpcMainEvent) => void) {
  const destinations = new WeakMap<WebContents, { ticket: string; file: string }>();
  ipcMain.handle("chat:export", async (event, filename: unknown, format: unknown, text: unknown) => {
    trusted(event);
    if (typeof format !== "string" || !EXPORT_FORMATS.includes(format as ChatExportFormat)) throw new Error("Invalid export");
    if (typeof filename !== "string" || filename.length > 255 || typeof text !== "string") throw new Error("Invalid export");
    if (Buffer.byteLength(text, "utf8") > MAX_EXPORT) throw new Error(`This chat is larger than ${MAX_EXPORT / 1024 / 1024} MB as a file.`);
    const kind = format as ChatExportFormat;
    // The name is cleaned again here, without its extension, and given the one its format takes.
    const name = exportFilename(filename.replace(new RegExp(`\\.${EXPORT_EXTENSION[kind]}$`, "i"), ""), kind);
    const file = await chooseExportFile(event, name, FILTERS[kind]);
    if (!file) return "canceled";
    await writeFile(file, text, "utf8");
    return "saved";
  });
  ipcMain.handle("history:prepare-export", async (event) => {
    trusted(event);
    destinations.delete(event.sender);
    await history("settings");
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
    const file = await chooseExportFile(event, `Endurance chats ${date}.zip`, { name: "ZIP archive", extensions: ["zip"] });
    if (!file) return;
    const ticket = randomUUID();
    destinations.set(event.sender, { ticket, file });
    return ticket;
  });
  ipcMain.handle("history:export-all", async (event, ticket: unknown) => {
    trusted(event);
    const destination = destinations.get(event.sender);
    if (!destination || destination.ticket !== ticket) return "canceled";
    destinations.delete(event.sender);
    const { file } = destination;
    const temporary = join(dirname(file), `.endurance-chats-${randomUUID()}.tmp`);
    try {
      await history("writeChatsZip", temporary);
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return "saved";
  });
}

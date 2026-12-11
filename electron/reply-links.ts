import { BrowserWindow, clipboard, ipcMain, Menu, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { Workspace } from "../src/harness/workspace-tools";
import { attachmentMediaType, chatAttachmentLimit } from "../src/lib/attachments";
import type { ReplyChat } from "../src/lib/workspace-api";
import type { WorkspacePolicy } from "../src/lib/workspace-policy";

function choose<T extends string>(window: BrowserWindow, items: { id: T; label: string; enabled?: boolean }[]) {
  return new Promise<T | undefined>((resolve) => {
    const menu = Menu.buildFromTemplate(items.map(({ id, label, enabled }) => ({ label, enabled, click: () => resolve(id) })));
    menu.popup({ window, callback: () => resolve(undefined) });
  });
}

export function registerReplyLinks(trusted: (event: IpcMainInvokeEvent) => void, chatPolicy: (chat: ReplyChat, event: IpcMainInvokeEvent) => Promise<WorkspacePolicy | undefined>) {
  const workspace = async (chat: ReplyChat, event: IpcMainInvokeEvent) => {
    const access = await chatPolicy(chat, event);
    return access?.folders.length ? Workspace.forReplyLinks(access) : undefined;
  };
  const checked = async (event: IpcMainInvokeEvent, chat: ReplyChat, input: string) => {
    const ws = await workspace(chat, event);
    const file = (await ws?.replyPaths([input]))?.get(input);
    if (!ws || !file) throw new Error("This file is unavailable.");
    return { ws, file };
  };
  ipcMain.handle("workspace:reply-files", async (event, chat: ReplyChat, paths: string[]) => {
    trusted(event);
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("Invalid paths.");
    const ws = await workspace(chat, event);
    return ws ? [...await ws.replyPaths([...new Set(paths)])] : [];
  });
  ipcMain.handle("workspace:reveal", async (event, chat: ReplyChat, input: string) => {
    trusted(event);
    shell.showItemInFolder((await checked(event, chat, input)).file.path);
  });
  ipcMain.handle("workspace:file-link-menu", async (event, chat: ReplyChat, input: string) => {
    trusted(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return;
    const initial = await checked(event, chat, input);
    const action = await choose(window, [
      { id: "show", label: process.platform === "darwin" ? "Show in Finder" : "Show in folder" },
      { id: "path", label: "Copy path" },
      { id: "relative", label: "Copy relative path" },
      { id: "attach", label: "Attach to message", enabled: !initial.file.directory },
    ]);
    if (!action) return;
    const { ws, file } = await checked(event, chat, input);
    if (file.path !== initial.file.path) throw new Error("The file has changed.");
    if (action === "show") shell.showItemInFolder(file.path);
    if (action === "path") clipboard.writeText(file.path);
    if (action === "relative") clipboard.writeText(file.relative);
    if (action === "attach") {
      const name = path.basename(file.path);
      const type = attachmentMediaType(name);
      const limit = type && chatAttachmentLimit(type, name, process.platform);
      if (file.directory || !type || !limit) throw new Error("This file type cannot be attached.");
      const { bytes } = await ws.readBytes(file.path, limit);
      return { name, type, bytes };
    }
  });
  ipcMain.handle("workspace:web-link-menu", async (event, input: string) => {
    trusted(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    const url = URL.parse(input);
    if (!window || !url || !["http:", "https:"].includes(url.protocol)) return;
    const action = await choose(window, [
      { id: "external", label: "Open in default browser" },
      { id: "browser", label: "Open in built-in browser" },
      { id: "copy", label: "Copy link" },
    ]);
    if (action === "external") await shell.openExternal(url.href);
    if (action === "copy") clipboard.writeText(url.href);
    if (action === "browser") return action;
  });
}

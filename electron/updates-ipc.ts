import { app, BrowserWindow, ipcMain, shell } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import electronUpdater, { type AppUpdater } from "electron-updater";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { version as builtVersion } from "../package.json";
import type { UpdateMode, UpdateState } from "../src/lib/updates-api";
import { REPOSITORY, SIGNED } from "./build-info";

type Trusted = (event: IpcMainInvokeEvent | IpcMainEvent) => void;

const RELEASES = `https://github.com/${REPOSITORY}/releases`;
/**
 * How often an open app asks again. A guess: Electron's own update-electron-app asks every 10 minutes, and
 * Endurance releases far less often than that, so once an hour.
 */
const CHECK_EVERY_MS = 60 * 60 * 1000;

// Only a build made for release has an update feed: a development build or a local `--dir` build has none.
const active = app.isPackaged && existsSync(path.join(process.resourcesPath, "app-update.yml"));
// macOS installs over a signed copy only. deb and rpm are updated by the package manager.
const mode: UpdateMode =
  process.platform === "darwin" ? (SIGNED ? "install" : "notice") : process.platform === "linux" ? (process.env.APPIMAGE ? "install" : "notice") : "install";

const settingsFile = () => path.join(app.getPath("userData"), "updates.json");
function autoDownload() {
  try {
    return existsSync(settingsFile()) && (JSON.parse(readFileSync(settingsFile(), "utf8")) as { autoDownload?: boolean }).autoDownload === true;
  } catch {
    return false;
  }
}

let state: UpdateState = active ? { status: "idle" } : { status: "off" };
let manual = false;

function publish(next: UpdateState) {
  state = next;
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send("updates:state", state);
}

/**
 * electron-updater's instance, made on first use. An AppImage gets the AppImage updater by name: electron-builder
 * builds it from the same folder as the deb and rpm, so it can carry their package-type file and pick their updater.
 */
let instance: AppUpdater | undefined;
const updater = () => (instance ??= process.platform === "linux" && process.env.APPIMAGE ? new electronUpdater.AppImageUpdater() : electronUpdater.autoUpdater);

async function download() {
  const version = state.status === "available" || state.status === "error" ? state.version : undefined;
  if (!active || mode !== "install" || !version) return;
  publish({ status: "downloading", version, percent: 0 });
  try {
    await updater().downloadUpdate();
  } catch {
    // The error event has already set the state.
  }
}

async function check(byPerson: boolean) {
  if (!active || ["checking", "downloading", "ready"].includes(state.status)) return;
  // A found update stays on screen between background checks; asking again by hand refreshes it.
  if (state.status === "available" && !byPerson) return;
  manual = byPerson;
  publish({ status: "checking" });
  try {
    await updater().checkForUpdates();
  } catch {
    // The error event has already set the state.
  }
}

function listen() {
  const u = updater();
  // The person chooses when to download, and an update downloaded but not restarted into installs at quit.
  u.autoDownload = false;
  u.autoInstallOnAppQuit = true;
  u.on("update-available", (info) => {
    publish({ status: "available", version: info.version, mode });
    if (mode === "install" && autoDownload()) void download();
  });
  u.on("update-not-available", () => publish({ status: "current", checkedAt: Date.now() }));
  let shown = -1;
  u.on("download-progress", (progress) => {
    if (state.status !== "downloading") return;
    const percent = Math.floor(progress.percent);
    if (percent === shown) return;
    shown = percent;
    publish({ ...state, percent });
  });
  u.on("update-downloaded", (info) => publish({ status: "ready", version: info.version }));
  u.on("error", (error) => {
    console.error("Update failed:", error);
    // The repository has no release yet, so there is nothing newer than this copy.
    if (state.status === "checking" && /No published versions/.test(error.message)) publish({ status: "current", checkedAt: Date.now() });
    else if (state.status === "downloading") publish({ status: "error", message: "The update did not download. Try again.", version: state.version });
    else if (state.status === "checking") {
      // A background check that fails (offline, GitHub down) says nothing. One the person asked for says why.
      if (manual) publish({ status: "error", message: "Could not reach GitHub to check for updates. Try again later." });
      else publish({ status: "idle" });
    }
  });
}

export function registerUpdatesIPC(trusted: Trusted) {
  ipcMain.handle("updates:version", (event) => {
    trusted(event);
    // `npm run dev` starts Electron from out-dev/main, which has no package.json, so app.getVersion() there is
    // Electron's own version. The version built in from package.json is the app's.
    return app.isPackaged ? app.getVersion() : builtVersion;
  });
  ipcMain.handle("updates:state", (event) => {
    trusted(event);
    return state;
  });
  ipcMain.handle("updates:check", async (event) => {
    trusted(event);
    await check(true);
  });
  ipcMain.handle("updates:download", async (event) => {
    trusted(event);
    await download();
  });
  ipcMain.handle("updates:auto-download", (event) => {
    trusted(event);
    return { available: active && mode === "install", on: autoDownload() };
  });
  ipcMain.handle("updates:set-auto-download", (event, on: unknown) => {
    trusted(event);
    if (typeof on !== "boolean") throw new Error("Expected on or off.");
    writeFileSync(settingsFile(), JSON.stringify({ autoDownload: on }));
    if (on && state.status === "available") void download();
    return { available: active && mode === "install", on };
  });
  ipcMain.on("updates:install", (event) => {
    trusted(event);
    // Silent so the Windows installer shows no wizard, and the new version opens when it is done.
    if (state.status === "ready") updater().quitAndInstall(true, true);
  });
  ipcMain.on("updates:open-release", (event) => {
    trusted(event);
    const version = "version" in state ? state.version : undefined;
    void shell.openExternal(version ? `${RELEASES}/tag/v${version}` : `${RELEASES}/latest`);
  });
  if (!active) return;
  listen();
  void check(false);
  setInterval(() => void check(false), CHECK_EVERY_MS).unref();
}

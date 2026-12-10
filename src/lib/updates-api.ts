/**
 * App updates from GitHub Releases. Where the app can replace itself it downloads and offers a restart. Elsewhere it
 * links to the release page. Shared by the renderer and the main process.
 */

/** "install": the app downloads the update and restarts into it. "notice": the person downloads it from the release page. */
export type UpdateMode = "install" | "notice";

export type UpdateState =
  /** A build with no update feed: development builds and `--dir` builds. */
  | { status: "off" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current"; checkedAt: number }
  | { status: "available"; version: string; mode: UpdateMode }
  | { status: "downloading"; version: string; percent: number }
  /** Downloaded. It installs on the next restart or quit. */
  | { status: "ready"; version: string }
  | { status: "error"; message: string; version?: string };

export interface UpdatesAPI {
  /** The running app's version. */
  version(): Promise<string>;
  state(): Promise<UpdateState>;
  onState(listener: (state: UpdateState) => void): () => void;
  /** Asks GitHub now. Resolves once the answer is in the state. */
  check(): Promise<void>;
  /** Starts the download ("install" mode only). Progress arrives through onState. */
  download(): Promise<void>;
  /** Quits and installs the downloaded update, then opens the new version. */
  install(): void;
  /** Opens the newest release's page in the browser. */
  openRelease(): void;
  /** Whether a found update downloads without asking. Not available where the app cannot replace itself. */
  autoDownload(): Promise<AutoDownload>;
  setAutoDownload(on: boolean): Promise<AutoDownload>;
}

export interface AutoDownload {
  available: boolean;
  on: boolean;
}
declare global {
  interface Window {
    enduranceUpdates?: UpdatesAPI;
  }
}

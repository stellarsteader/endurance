import { app, ipcMain } from "electron";
import { totalmem } from "node:os";
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import type { ManagedProbe } from "../src/model-server/types";
import { modelServer } from "../src/model-server";
import { searchHuggingFace } from "../src/features/model-settings/huggingface";
import { lookupOllama } from "../src/features/model-settings/ollama-library";
import {
  DownloadRegistry,
  validDisplay,
} from "../src/features/model-settings/download-registry";
import { hostingOf, validConnectionId, type Connection } from "../src/lib/connections";
import { hfToken } from "./hf-token";
import type { RuntimeId, ServerLocation } from "../src/lib/models";
import type {
  ConnectionTarget,
  HFDownloadRequest,
  HFProgress,
  OllamaHost,
  OllamaPullRequest,
  RuntimeTarget,
} from "../src/features/model-settings/types";

/** Hardware facts describe Ollama only when it runs on localhost. */
function ollamaHost(location: ServerLocation): OllamaHost {
  return {
    local: location === "loopback",
    platform: process.platform,
    // An x64 build under Rosetta still runs on Apple silicon.
    appleSilicon:
      process.platform === "darwin" &&
      (process.arch === "arm64" || app.runningUnderARM64Translation),
    memory: totalmem(),
  };
}

interface Resolved extends RuntimeTarget {
  label: string;
  location: ServerLocation;
  management?: ManagedProbe;
}

export function registerModelSettingsIPC(
  trusted: (event: IpcMainInvokeEvent | IpcMainEvent) => void,
  beforeMutation: () => void,
  resolve: (connectionId: string) => { runtime: RuntimeId; value: RuntimeTarget["connection"]; label: string; location: ServerLocation; connection: Connection; management?: ManagedProbe } | undefined,
) {
  function boundTarget(target: ConnectionTarget, mutable = false): Resolved {
    const found = target && validConnectionId(target.connectionId) ? resolve(target.connectionId) : undefined;
    if (!found) throw new Error("This server is no longer listed. Refresh and retry.");
    if (mutable && hostingOf(found.connection) === "third-party")
      throw new Error("Endurance doesn't change models on a third-party provider. Set its Hosting to Self-hosted in Settings → Connections to manage them.");
    return { runtime: found.runtime, connection: found.value, label: found.label, location: found.location, management: found.management };
  }
  const changeable = (target: ConnectionTarget) => boundTarget(target, true);
  const active = new Map<
    string,
    { controller: AbortController; owner: WebContents }
  >();
  function begin(id: string, owner: WebContents) {
    if (
      typeof id !== "string" ||
      !/^[a-z0-9-]{1,80}$/i.test(id) ||
      active.has(id)
    )
      throw new Error("Invalid request ID");
    const controller = new AbortController();
    active.set(id, { controller, owner });
    const cancel = () => controller.abort();
    owner.once("destroyed", cancel);
    return {
      signal: controller.signal,
      finish: () => {
        active.delete(id);
        if (!owner.isDestroyed()) owner.removeListener("destroyed", cancel);
      },
    };
  }
  ipcMain.handle(
    "models:details",
    (event, target: ConnectionTarget, modelId: string) => {
      trusted(event);
      const bound = boundTarget(target);
      return modelServer(bound).details(modelId).then((details) => (bound.location === "loopback" ? { ...details, hostMemory: totalmem() } : details));
    },
  );
  ipcMain.handle(
    "models:mutate",
    (
      event,
      target: ConnectionTarget,
      modelId: string,
      action: "context" | "delete",
      context?: number,
    ) => {
      trusted(event);
      // The renderer only changes a model's context or deletes it; the runtime loads models as requests need them.
      if (action !== "context" && action !== "delete") throw new Error("Invalid model operation");
      beforeMutation();
      const server = modelServer(changeable(target));
      if (action === "delete") {
        if (!server.remove) throw new Error("This runtime does not expose model deletion through the connected API.");
        return server.remove(modelId);
      }
      if (typeof context !== "number") throw new Error("Choose a context window");
      if (!server.setContext) throw new Error("This runtime does not expose this model setting through the connected API.");
      return server.setContext(modelId, context);
    },
  );
  ipcMain.handle(
    "models:hf-search",
    async (event, id: string, query: string) => {
      trusted(event);
      const task = begin(id, event.sender);
      try {
        return await searchHuggingFace(query, task.signal);
      } finally {
        task.finish();
      }
    },
  );
  const downloads = new DownloadRegistry<WebContents>((owner, list) => {
    if (!owner.isDestroyed()) owner.send("models:downloads", list);
  });
  const watched = new WeakSet<WebContents>();
  // The download runs on after the handler returns; its state reaches the window as snapshots.
  function startDownload(
    event: IpcMainInvokeEvent,
    id: string,
    target: Resolved & { connectionId: string },
    display: unknown,
    run: (
      progress: (value: HFProgress) => void,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {
    const details = validDisplay(display);
    const owner = event.sender;
    const task = begin(id, owner);
    if (!watched.has(owner)) {
      watched.add(owner);
      owner.once("destroyed", () => downloads.forget(owner));
    }
    try {
      void downloads
        .start(owner, id, { runtime: target.runtime, connectionId: target.connectionId, connectionLabel: target.label }, details, (progress) => run(progress, task.signal), task.signal)
        .finally(task.finish);
    } catch (error) {
      task.finish();
      throw error;
    }
  }
  ipcMain.handle(
    "models:hf-download",
    (event, id: string, input: HFDownloadRequest, display: unknown) => {
      trusted(event);
      const target = { ...changeable(input), connectionId: input.connectionId };
      beforeMutation();
      const server = modelServer(target);
      const download = server.download;
      if (!server.can.ggufSelector || !download) throw new Error("This server does not support this model download.");
      startDownload(event, id, target, display, (progress, signal) =>
        download({ repository: input.repository, filename: input.filename }, progress, signal),
      );
    },
  );
  ipcMain.handle(
    "models:ollama-lookup",
    async (event, id: string, query: string, target?: ConnectionTarget) => {
      trusted(event);
      const found = target ? boundTarget(target) : undefined;
      const version = found && modelServer(found).version;
      const task = begin(id, event.sender);
      try {
        return await lookupOllama(
          query,
          task.signal,
          found && version ? { serverVersion: version, host: ollamaHost(found.location) } : {},
        );
      } finally {
        task.finish();
      }
    },
  );
  ipcMain.handle(
    "models:ollama-pull",
    (event, id: string, input: OllamaPullRequest, display: unknown) => {
      trusted(event);
      const target = { ...changeable(input), connectionId: input.connectionId };
      beforeMutation();
      const server = modelServer(target);
      const download = server.download;
      if (server.can.download !== "ollama-tag" || !download) throw new Error("Ollama library models install only in Ollama.");
      startDownload(event, id, target, display, (progress, signal) => download({ model: input.model }, progress, signal));
    },
  );
  ipcMain.handle("models:downloads", (event) => {
    trusted(event);
    return downloads.list(event.sender);
  });
  ipcMain.on("models:download-dismiss", (event, id: string) => {
    trusted(event);
    if (typeof id === "string") downloads.dismiss(event.sender, id);
  });
  ipcMain.on("models:cancel", (event, id: string) => {
    trusted(event);
    const task = active.get(id);
    if (task?.owner === event.sender) task.controller.abort();
  });
  function managed(target: ConnectionTarget) {
    const bound = changeable(target);
    const found = bound.management;
    const management = modelServer(bound).management;
    if (!management || found?.status !== "managed") throw new Error("This server's management API is unavailable.");
    return { management, info: found.info };
  }
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  ipcMain.handle("server:info", (event, target: ConnectionTarget) => {
    trusted(event);
    return managed(target).info;
  });
  ipcMain.handle("server:models", (event, target: ConnectionTarget) => {
    trusted(event);
    return managed(target).management.models();
  });
  ipcMain.handle("server:plan", (event, target: ConnectionTarget, model: unknown, window: unknown) => {
    trusted(event);
    return managed(target).management.plan(text(model), typeof window === "number" ? window : undefined);
  });
  ipcMain.handle("server:start", (event, target: ConnectionTarget, model: unknown, settings: { window?: unknown; image?: unknown }) => {
    trusted(event);
    beforeMutation();
    const window = settings?.window;
    if (window !== "largest" && (typeof window !== "number" || !Number.isSafeInteger(window))) throw new Error("Choose a context window.");
    const image = settings?.image;
    if (image !== undefined && image !== null && (typeof image !== "string" || !image.trim())) throw new Error("Choose an image or use the default.");
    return managed(target).management.start(text(model), { window, image: typeof image === "string" ? image.trim() : image });
  });
  ipcMain.handle("server:stop", (event, target: ConnectionTarget, model: unknown) => {
    trusted(event);
    beforeMutation();
    return managed(target).management.stop(text(model));
  });
  ipcMain.handle("server:delete", (event, target: ConnectionTarget, model: unknown) => {
    trusted(event);
    beforeMutation();
    return managed(target).management.remove(text(model));
  });
  ipcMain.handle("server:logs", (event, target: ConnectionTarget, model: unknown) => {
    trusted(event);
    return managed(target).management.logs(text(model));
  });
  ipcMain.handle("server:download", (event, target: ConnectionTarget, model: unknown) => {
    trusted(event);
    beforeMutation();
    return managed(target).management.download(text(model), { hfToken: hfToken() });
  });
  ipcMain.handle("server:downloads", (event, target: ConnectionTarget) => {
    trusted(event);
    return managed(target).management.downloads();
  });
}

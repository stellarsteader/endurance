"use client";

import { Button } from "@/components/ui/button";
import { ipcMessage } from "@/lib/desktop";
import type { StorageLocation } from "@/lib/storage-api";
import { useStore } from "@/lib/store";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from "./settings-layout";

const STORAGE_ROWS = {
  "app-data": { label: "App data", hint: "Stores settings, connections, and window state." },
  chats: { label: "Chats and attachments", hint: "The chat database and attachments folder are encrypted on this device." },
  "browser-data": { label: "Browser data", hint: "The built-in browser keeps cookies and site data per chat." },
  updates: { label: "Downloaded updates", hint: "Holds installers for app updates." },
  ollama: { label: "Ollama", hint: "Model files belong to Ollama." },
};

const KEYS_HINT = {
  darwin: "API keys, tokens, and the chat encryption key are protected by macOS Keychain.",
  win32: "API keys, tokens, and the chat encryption key are protected by Windows DPAPI.",
  linux: "API keys, tokens, and the chat encryption key use system encryption such as the Linux Secret Service.",
};

const noticeClass = "px-2 text-(length:--settings-text-row) leading-[1.35] text-muted-foreground";

function StoragePath({ path }: { path: string }) {
  const characters = Array.from(path);
  const midpoint = Math.ceil(characters.length / 2);
  // Clip both halves visually while keeping the full path selectable.
  return (
    <code className="mt-1 flex font-mono text-(length:--settings-text-small) select-all" dir="ltr" title={path}>
      <span className="min-w-0 truncate">{characters.slice(0, midpoint).join("")}</span>
      <span className="flex min-w-0 justify-end overflow-hidden whitespace-nowrap">
        <span className="shrink-0">{characters.slice(midpoint).join("")}</span>
      </span>
    </code>
  );
}

function StorageRow({ location }: { location: StorageLocation }) {
  const platform = window.endurance?.platform;
  const { label, hint } = location.id === "keys"
    ? { label: "Keys", hint: platform === "darwin" || platform === "win32" ? KEYS_HINT[platform] : KEYS_HINT.linux }
    : STORAGE_ROWS[location.id];
  const revealLabel = platform === "darwin" ? "Show in Finder" : "Show in folder";

  return (
    <SettingsRow
      hint={
        <>
          {hint}
          <StoragePath path={location.path} />
        </>
      }
      label={label}
    >
      {location.revealable && (
        <Button
          aria-label={`${revealLabel} (${label})`}
          disabled={!location.exists}
          onClick={() => void window.enduranceStorage?.reveal(location.id).catch((error: Error) => toast.error(ipcMessage(error)))}
          size="sm"
          variant="outline"
        >
          {revealLabel}
        </Button>
      )}
    </SettingsRow>
  );
}

export function StorageSettings() {
  const api = typeof window === "undefined" ? undefined : window.enduranceStorage;
  const { connections, runtimeCatalog } = useStore();
  const ollamaAddress = connections.find((connection) => connection.id === "ollama")?.baseUrl;
  const ollamaConnected = runtimeCatalog.some((result) => result.connectionId === "ollama" && result.state === "connected");
  const [locations, setLocations] = useState<StorageLocation[]>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!api) return;
    let request = 0;
    const load = () => {
      const current = ++request;
      void api.locations().then((next) => {
        if (current !== request) return;
        setLocations(next);
        setFailed(false);
      }, () => {
        if (current === request) setFailed(true);
      });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      request++;
      window.removeEventListener("focus", load);
    };
  }, [api, ollamaAddress, ollamaConnected]);

  const ollama = locations?.find((location) => location.id === "ollama");
  return (
    <SettingsPage title="Storage">
      {!api ? (
        <p className={noticeClass}>Storage locations are available in the desktop app.</p>
      ) : locations ? (
        <>
          <SettingsSection aria-label="App storage">
            <SettingsCard>
              {locations.filter((location) => location.id !== "ollama").map((location) => (
                <StorageRow key={location.id} location={location} />
              ))}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection label="Models">
            {ollama && (
              <SettingsCard>
                <StorageRow location={ollama} />
              </SettingsCard>
            )}
            {(!ollama || connections.some((connection) => connection.id !== "ollama")) && (
              <p className={`${noticeClass} ${ollama ? "mt-4" : ""}`}>Models on other servers are stored by those servers.</p>
            )}
          </SettingsSection>
        </>
      ) : failed && <p className={noticeClass}>Could not load storage locations.</p>}
    </SettingsPage>
  );
}

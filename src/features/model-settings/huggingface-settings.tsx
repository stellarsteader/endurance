import { useEffect, useRef, useState } from "react";
import { ArrowDownToLineIcon, CheckIcon, LoaderCircleIcon, SearchIcon } from "lucide-react";
import { SettingsCard, SettingsSection } from "@/components/app/settings-layout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { abilitiesOf } from "../../model-server/abilities";
import type { ServerAbilities } from "../../model-server/types";
import { useStore } from "../../lib/store";
import { downloadable, fileLabel, installable, modalities, projectorBytes } from "./huggingface";
import {
  ggufAlternative,
  ollamaDisplayName,
  ollamaPage,
  ollamaPreflight,
  parseOllamaReference,
  relatedBuilds,
  sameOllamaModel,
} from "./ollama-library";
import { ActiveDownloads, DownloadProgress, startDownload, useDownloads } from "./downloads";
import type { DownloadEntry } from "./download-progress";
import type { HFFile, HFModel, OllamaLibraryModel } from "./types";
import { ipcMessage } from "../../lib/desktop";

const gigabytes = (bytes?: number) => (bytes === undefined ? "Size unknown" : `${(bytes / 1024 ** 3).toFixed(1)} GB`);
const count = (value?: number) =>
  value === undefined ? undefined : value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${Math.round(value / 1e3)}K` : String(value);

/** "unsloth/Qwen3-VL-4B-Instruct-GGUF" → "Qwen3 VL 4B Instruct" */
export const suggestedName = (repository: string) =>
  (repository.split("/").at(-1) ?? repository)
    .replace(/[-_.]?gguf$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();

function compatibility(model: HFModel, selector: ServerAbilities["ggufSelector"], choices: HFFile[]) {
  if (model.gated) return "Requires access approval";
  if (!choices.length) return "No single-file GGUF";
  if (selector === "root-file" && !choices.some((file) => !file.name.includes("/"))) return "Files are in subfolders";
  if (selector === "quantization" && !choices.some((file) => file.quantization && choices.filter((other) => other.quantization === file.quantization).length === 1))
    return "No unique quantization";
  return null;
}

function Installed() {
  return (
    <span className="flex h-7 shrink-0 items-center gap-1 px-2 text-(length:--settings-text-small) text-muted-foreground">
      <CheckIcon className="size-3.5 text-emerald-500" />
      Installed
    </span>
  );
}

// The last search survives leaving the page, so coming back shows what was there.
let lastSearch: { query: string; results: HFModel[]; library: OllamaLibraryModel | null; files: Record<string, string> } = {
  query: "",
  results: [],
  library: null,
  files: {},
};

/** One Ollama library tag, with the checks that apply before its download. */
function LibraryResult({
  model,
  connected,
  installedModels,
  downloading,
  busy,
  onCheck,
  onDownload,
}: {
  model: OllamaLibraryModel;
  connected: boolean;
  installedModels: string[];
  downloading?: DownloadEntry;
  busy: boolean;
  onCheck: (tag: string) => void;
  onDownload: (model: OllamaLibraryModel) => void;
}) {
  const check = ollamaPreflight(model);
  const blocked = model.missing ? null : !connected ? "Connect Ollama to install" : check.blocked;
  const detail = blocked ?? (!model.missing && model.capabilities.includes("vision") ? "Accepts images" : undefined);
  const secondary = detail ? `Ollama library · ${detail}` : "Ollama library";
  const installed = installedModels.some((id) => sameOllamaModel(id, model.id));
  const related = installed ? [] : relatedBuilds(model, installedModels);
  const alternative = check.alternative ?? (model.missing ? ggufAlternative(model) : undefined);
  const page = ollamaPage(model);
  return (
    <div className="space-y-2.5 p-3">
      <div className="space-y-1">
        <a className="block truncate text-(length:--settings-text-row) leading-[1.4] outline-none hover:underline focus-visible:underline" href={page} rel="noreferrer" target="_blank">
          {model.id}
        </a>
        <p className="truncate text-(length:--settings-text-small) leading-[1.35] text-muted-foreground" title={secondary}>{secondary}</p>
      </div>
      {model.missing ? (
        <p className="text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
          The Ollama library has no {model.id}.{" "}
          <a className="text-foreground/85 underline-offset-2 hover:underline" href={`${page}/tags`} rel="noreferrer" target="_blank">
            See {model.name} tags
          </a>
        </p>
      ) : (
        <>
          {check.notes.map((note) => (
            <p className="text-(length:--settings-text-small) leading-[1.35] text-muted-foreground" key={note}>
              {note}
            </p>
          ))}
          {related.length > 0 && <p className="truncate text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">Also installed: {related.join(", ")}</p>}
        </>
      )}
      {alternative && (
        <Button
          className="h-7 rounded-[6px] px-2.5 text-(length:--settings-text-small)"
          disabled={busy}
          onClick={() => onCheck(alternative)}
          type="button"
          variant="secondary"
        >
          Check {alternative}
        </Button>
      )}
      {downloading && <DownloadProgress entry={downloading} />}
      {!downloading && !model.missing && !blocked && (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground tabular-nums">{gigabytes(model.bytes)}</span>
          {installed ? (
            <Installed />
          ) : (
            <Button
              aria-label={`Download ${model.id}`}
              className="h-7 shrink-0 rounded-[6px] px-2.5 text-(length:--settings-text-small)"
              onClick={() => onDownload(model)}
              type="button"
              variant="secondary"
            >
              Download
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** Adds models from Hugging Face (GGUF search) or the Ollama library (by tag) to a connected runtime. */
export function HuggingFaceSettings() {
  const { runtimeCatalog, connections } = useStore();
  const [query, setQuery] = useState(lastSearch.query);
  const [results, setResults] = useState<HFModel[]>(lastSearch.results);
  const [library, setLibrary] = useState<OllamaLibraryModel | null>(lastSearch.library);
  const [files, setFiles] = useState<Record<string, string>>(lastSearch.files);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(Boolean(lastSearch.library || lastSearch.results.length));
  const [error, setError] = useState("");
  const [targetId, setTargetId] = useState("ollama");
  const activeSearch = useRef<string | null>(null);
  const downloads = useDownloads();
  const downloading = (key: string) => downloads.find((entry) => entry.key === key);
  const shown = library ? [library.id] : results.map((model) => model.id);
  // Any connected self-hosted server whose own API installs models, wherever it runs.
  const targets = connections.filter((item) => {
    const entry = runtimeCatalog.find((value) => value.connectionId === item.id);
    return item.selfHosted && entry && !entry.error && abilitiesOf(item.kind, entry.management?.status === "managed").ggufSelector;
  });
  const destination = targets.find((item) => item.id === targetId) ?? targets[0];
  // Ollama tags go to the chosen server when it is Ollama, else to the first Ollama listed.
  const ollama = destination && abilitiesOf(destination.kind).download === "ollama-tag" ? destination : targets.find((item) => abilitiesOf(item.kind).download === "ollama-tag");
  const modelsOf = (id?: string) => runtimeCatalog.find((entry) => entry.connectionId === id)?.models.map((item) => item.runtimeModelId ?? item.name) ?? [];
  const ollamaModels = modelsOf(ollama?.id);
  // Decided as the person types, so the note below says where the query goes before it is sent.
  const tagQuery = Boolean(parseOllamaReference(query));
  // Installed means the runtime lists it now, so a deleted model can be downloaded again.
  const installedIn = (repository: string) =>
    destination && abilitiesOf(destination.kind).download === "ollama-tag" && modelsOf(destination.id).some((id) => id.toLowerCase().startsWith(`hf.co/${repository.toLowerCase()}:`));

  useEffect(() => {
    lastSearch = { query, results, library, files };
  }, [query, results, library, files]);

  // Leaving the page stops only a search in flight; downloads belong to the main process.
  useEffect(
    () => () => {
      if (activeSearch.current) window.enduranceModels?.cancel(activeSearch.current);
      activeSearch.current = null;
    },
    []
  );

  const search = async (value = query) => {
    const text = value.trim();
    const api = window.enduranceModels;
    if (!api || text.length < 2) return;
    if (activeSearch.current) api.cancel(activeSearch.current);
    const id = crypto.randomUUID();
    activeSearch.current = id;
    setSearching(true);
    setError("");
    setSearched(false);
    try {
      // An Ollama tag is looked up on the Ollama registry only; it is never sent to Hugging Face.
      if (parseOllamaReference(text)) {
        const found = await api.lookupOllama(id, text, ollama ? { connectionId: ollama.id } : undefined);
        if (activeSearch.current !== id) return;
        setLibrary(found);
        setResults([]);
      } else {
        const found = await api.searchHuggingFace(id, text);
        if (activeSearch.current !== id) return;
        setResults(found);
        setLibrary(null);
      }
      setFiles({});
      setSearched(true);
    } catch (cause) {
      if (activeSearch.current === id) setError(cause instanceof Error ? ipcMessage(cause) : "Search failed");
    } finally {
      if (activeSearch.current === id) {
        activeSearch.current = null;
        setSearching(false);
      }
    }
  };

  const download = (model: HFModel, file: HFFile) => {
    if (!destination) return;
    void startDownload({
      kind: "huggingface",
      input: { connectionId: destination.id, repository: model.id, filename: file.name },
      display: {
        key: model.id,
        label: `${model.id.split("/").at(-1) ?? model.id} · ${fileLabel(model, file)}`,
        name: suggestedName(model.id),
        // Ollama pulls the projector with the weights.
        expected: (file.bytes ?? 0) + (abilitiesOf(destination.kind).download === "ollama-tag" ? projectorBytes(model, file) : 0),
      },
    });
  };

  const pull = (model: OllamaLibraryModel) => {
    if (!ollama) return;
    void startDownload({
      kind: "ollama",
      input: { connectionId: ollama.id, model: model.id },
      display: { key: model.id, label: model.id, name: ollamaDisplayName(model), expected: model.bytes ?? 0 },
    });
  };

  return (
    <SettingsSection label="Add model">
      <SettingsCard>
        <form
          className="space-y-3 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search models"
                className="h-7 rounded-[6px] pl-7 text-sm"
                maxLength={120}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={ollama ? "Search Hugging Face or enter an Ollama tag" : destination ? `Search models for ${destination.label}` : "Search models"}
                value={query}
              />
            </div>
            {/* Ollama tags install only into Ollama, so a tag offers only Ollama servers. */}
            {(tagQuery ? targets.filter((item) => abilitiesOf(item.kind).download === "ollama-tag") : targets).length > 1 && (
              <Select onValueChange={(value) => value && setTargetId(value)} value={tagQuery ? ollama?.id : destination?.id}>
                <SelectTrigger aria-label="Download runtime" className="max-w-52 shrink-0" size="sm">
                  <SelectValue>{(tagQuery ? ollama : destination)?.label}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end" className="w-max max-w-(--available-width)">
                  {(tagQuery ? targets.filter((item) => abilitiesOf(item.kind).download === "ollama-tag") : targets).map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {searching ? (
              <Button
                className="h-7 rounded-[6px] text-(length:--settings-text-small)"
                onClick={() => {
                  if (activeSearch.current) window.enduranceModels?.cancel(activeSearch.current);
                  activeSearch.current = null;
                  setSearching(false);
                }}
                type="button"
                variant="ghost"
              >
                Cancel
              </Button>
            ) : (
              <Button className="h-7 rounded-[6px] text-(length:--settings-text-small)" disabled={!window.enduranceModels || query.trim().length < 2} type="submit" variant="secondary">
                {tagQuery ? "Check" : "Search"}
              </Button>
            )}
          </div>
          <p className="text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
            {tagQuery ? "Looked up on the Ollama registry. Ollama downloads it; nothing is sent to Hugging Face." : "Search terms are sent to Hugging Face."}
          </p>
          {error && (
            <p className="text-(length:--settings-text-small) leading-[1.4] text-destructive" role="alert">
              {error}
            </p>
          )}
        </form>
        <ActiveDownloads shown={searching ? [] : shown} />
        {searching && (
          <p className="flex items-center gap-2 p-3 text-(length:--settings-text-small) text-muted-foreground" role="status">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            {tagQuery ? "Checking…" : "Searching…"}
          </p>
        )}
        {!searching && library && (
          <LibraryResult
            busy={searching}
            connected={Boolean(ollama)}
            downloading={downloading(library.id)}
            installedModels={ollamaModels}
            model={library}
            onCheck={(tag) => {
              setQuery(tag);
              void search(tag);
            }}
            onDownload={pull}
          />
        )}
        {searched && !library && results.length === 0 && (
          <p className="p-3 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
            No matching GGUF models.
            {ollama && " MLX and other Ollama library builds aren't listed here. Enter the Ollama tag instead, such as name:tag."}
          </p>
        )}
        {!searching &&
          destination &&
          results.map((model) => {
            const blocked = compatibility(model, abilitiesOf(destination.kind).ggufSelector, installable(model));
            // Only what this runtime can download is offered, so a choice never fails on its file layout.
            const choices = downloadable(model, abilitiesOf(destination.kind).ggufSelector);
            // The file the Hub itself serves for hf.co/<repository> without a tag: Q4_K_M, else the first one.
            const choice =
              choices.find((file) => file.name === files[model.id]) ?? choices.find((file) => file.quantization === "Q4_K_M") ?? choices[0];
            const kinds = modalities(model);
            const input = kinds.includes("image") ? " · Accepts images" : kinds.includes("audio") ? " · Accepts audio" : "";
            const secondary = blocked ?? `Downloads to ${destination.label}${input}`;
            const shown = (file: HFFile) =>
              file.bytes === undefined ? undefined : file.bytes + (abilitiesOf(destination.kind).download === "ollama-tag" ? projectorBytes(model, file) : 0);
            const active = downloading(model.id);
            return (
              <div className="space-y-2.5 p-3" key={model.id}>
                <div className="space-y-1">
                  <div className="flex items-center gap-3">
                    <a
                      className="min-w-0 flex-1 truncate text-(length:--settings-text-row) leading-[1.4] outline-none hover:underline focus-visible:underline"
                      href={`https://huggingface.co/${model.id}`}
                      rel="noreferrer"
                      target="_blank"
                    >
                      {model.id}
                    </a>
                    {model.downloads !== undefined && (
                      <span className="flex shrink-0 items-center gap-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground tabular-nums">
                        <ArrowDownToLineIcon className="size-3" />
                        {count(model.downloads)}
                      </span>
                    )}
                  </div>
                  <p className="truncate text-(length:--settings-text-small) leading-[1.35] text-muted-foreground" title={secondary}>{secondary}</p>
                </div>
                {blocked && model.requested && results.length > 1 && (
                  <p className="text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">Install a GGUF conversion listed below.</p>
                )}
                {active && <DownloadProgress entry={active} />}
                {!blocked && choice && !active && (
                  <div className="flex items-center justify-end gap-2">
                    <Select
                      onValueChange={(value) => value && setFiles((previous) => ({ ...previous, [model.id]: value }))}
                      value={choice.name}
                    >
                      <SelectTrigger aria-label={`File for ${model.id}`} className="w-52 shrink-0 text-(length:--settings-text-small)" size="sm">
                        <SelectValue>
                          {fileLabel(model, choice)} · {gigabytes(shown(choice))}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent fit="content">
                        {choices.map((file) => (
                          <SelectItem detail={`· ${gigabytes(shown(file))}`} key={file.name} value={file.name}>
                            {fileLabel(model, file)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {installedIn(model.id) ? (
                      <Installed />
                    ) : (
                      <Button
                        aria-label={`Download ${model.id}`}
                        className="h-7 shrink-0 rounded-[6px] px-2.5 text-(length:--settings-text-small)"
                        onClick={() => download(model, choice)}
                        type="button"
                        variant="secondary"
                      >
                        Download
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
      </SettingsCard>
    </SettingsSection>
  );
}

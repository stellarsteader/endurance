import { useCallback, useEffect, useState } from "react";
import { SettingsIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import type { ConnectionView } from "../../lib/connections";
import { formatContext, modelIdFor, MODELS, MODEL_KINDS, type ModelKind } from "../../lib/models";
import { CONTEXT_PRESETS, isContextLimit, resolveWindow } from "../../lib/context-window";
import type { SamplingField } from "../../lib/sampling";
import { ipcMessage } from "../../lib/desktop";
import { useStore } from "../../lib/store";
import { cn } from "../../lib/utils";
import { formatBytes } from "./download-progress";
import { defaultEffort, effectiveCapabilities, preferencesFor, savePreferences } from "./preferences";
import { resolveEffort, thinkingControl } from "../../lib/thinking-switch";
import { ContextLengthInput, ModelCompactionFields, TokenEstimateField, modelCompactionDraft, parseModelCompaction, parseWholeTokens } from "./compaction-fields";
import { draftOf, invalidFields, SamplingFields, setsOf } from "./sampling-fields";
import { SettingsCard, SettingsSection } from "@/components/app/settings-layout";
import { abilitiesOf } from "../../model-server/abilities";
import type { ManagedModel, ManagedDownload, ManagedServerInfo, StartPlan } from "../../model-server/types";

const WINDOWS = CONTEXT_PRESETS.slice(1);
const STATUS = { ready: "Ready", starting: "Starting…", stopped: "Stopped" } as const;
const server = () => window.enduranceModels!.server;

/** The editor for one model on a managed server: its window and image apply by restarting it there. */
function ManagedEditor({ connection, model, info, onDone }: { connection: ConnectionView; model: ManagedModel; info: ManagedServerInfo; onDone: () => void }) {
  const { statuses, general } = useStore();
  const target = { connectionId: connection.id };
  const preference = preferencesFor(connection, model.id);
  const { customImage } = abilitiesOf(connection.kind, true);
  const running = model.state !== "stopped";
  const current = model.state === "stopped" ? (model.saved.window ?? undefined) : model.window;
  const [displayName, setDisplayName] = useState(preference.displayName ?? model.id);
  // Unset is the most the model takes that fits beside the running models.
  const [selection, setWindow] = useState<number | undefined>(model.saved.window ?? undefined);
  const [contextText, setContextText] = useState(() => model.saved.window?.toString() ?? "");
  const [compactionDraft, setCompactionDraft] = useState(() => modelCompactionDraft(preference));
  const [image, setImage] = useState(model.saved.image ?? "");
  const [kind, setKind] = useState<ModelKind | "auto">(preference.kind ?? "auto");
  const [sampling, setSampling] = useState(() => draftOf(preference.sampling));
  const [planned, setPlan] = useState<{ window: number | undefined; plan: StartPlan }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const typedWindow = resolveWindow(connection.kind, { loaded: current, max: model.maxWindow }, { managed: true }).tokens === undefined;
  const typedContext = parseWholeTokens(contextText);
  const contextInvalid = typedWindow && Boolean(contextText.trim()) && !isContextLimit(typedContext);
  const window = typedWindow ? (contextInvalid ? undefined : typedContext) : selection;
  const plan = planned && planned.window === window ? planned.plan : undefined;
  const generating = Object.values(statuses).some((status) => status === "streaming");
  const restart = window !== (model.saved.window ?? undefined) || (customImage && image.trim() !== (model.saved.image ?? ""));
  const effectiveWindow = resolveWindow(connection.kind, {
    loaded: restart || !running ? plan?.window ?? window ?? current : current,
    max: model.maxWindow,
  }, { managed: true }).tokens;
  const modelCompaction = parseModelCompaction(compactionDraft, effectiveWindow);
  const catalogModel = MODELS.find((item) => item.id === modelIdFor(connection.id, model.id));
  const thinking = Boolean(catalogModel && effectiveCapabilities(catalogModel, preference).includes("reasoning") &&
    resolveEffort(thinkingControl(catalogModel), defaultEffort(catalogModel)) !== "none");
  // What the chosen window would take beside the running models, asked before anything restarts.
  useEffect(() => {
    let cancelled = false;
    server()
      .plan(target, model.id, window)
      .then((value) => !cancelled && setPlan({ window, plan: value }))
      .catch(() => !cancelled && setPlan(undefined));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id, model.id, window]);
  const longest = model.maxWindow ?? 131072;
  // The longest window is a choice of its own, even when it falls between presets (128,000).
  const presets = [...new Set([...WINDOWS.filter((value) => value <= longest), longest, ...(window ? [window] : [])])].sort((a, b) => a - b);
  const autoLabel = plan && window === undefined ? `Most that fits · ${formatContext(plan.window)}` : "Most that fits";
  const save = async () => {
    if (invalidFields(sampling).length || contextInvalid || modelCompaction.invalid) return;
    setBusy(true);
    setError("");
    try {
      if (restart || !running) await server().start(target, model.id, { window: window ?? "largest", ...(customImage ? { image: image.trim() || null } : {}) });
      savePreferences(connection, model.id, {
        ...preferencesFor(connection, model.id),
        displayName: displayName.trim() && displayName.trim() !== model.id ? displayName : undefined,
        kind: kind === "auto" ? undefined : kind,
        sampling: setsOf(sampling, true),
        ...modelCompaction.preference,
      });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? ipcMessage(cause) : "Could not apply the settings.");
    } finally {
      setBusy(false);
    }
  };
  const field = "flex items-center gap-6";
  return (
    <div className="space-y-4 px-3 pt-1 pb-3">
      <div className={field}>
        <div className="shrink-0 text-sm">Display name</div>
        <Input aria-label={`Display name for ${model.id}`} className="h-7 flex-1 rounded-[6px] text-sm" disabled={busy} onChange={(event) => setDisplayName(event.target.value)} value={displayName} />
      </div>
      <div className={field}>
        <div className="min-w-0 flex-1">
          <div className="text-sm leading-[1.4]">Context length</div>
          <div className="mt-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">
            {plan ? (plan.fits ? `About ${formatBytes(plan.needBytes)} of the GPU (${Math.round(plan.memoryShare * 100)}%)` : plan.message) : "Checking the server…"}
          </div>
        </div>
        {typedWindow ? (
          <ContextLengthInput disabled={busy} onChange={setContextText} text={contextText} />
        ) : (
          <Select disabled={busy} onValueChange={(value) => value !== null && setWindow(value === "auto" ? undefined : Number(value))} value={window === undefined ? "auto" : String(window)}>
            <SelectTrigger aria-label={`Context length for ${model.id}`} className="shrink-0" size="sm">
              <SelectValue>{window === undefined ? autoLabel : formatContext(window)}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end" className="w-max max-w-(--available-width)">
              <SelectItem value="auto">{autoLabel}</SelectItem>
              {presets.map((value) => (
                <SelectItem key={value} value={String(value)}>
                  {formatContext(value)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      {plan && !plan.fits && plan.largestWindow && (
        <p className="-mt-2 flex items-center justify-between gap-3 text-(length:--settings-text-small) text-muted-foreground">
          <span>Fits now: up to {formatContext(plan.largestWindow)}</span>
          <button className="text-foreground/85 outline-none hover:text-foreground focus-visible:underline" onClick={() => {
            if (typedWindow) setContextText(String(plan.largestWindow));
            else setWindow(plan.largestWindow);
          }} type="button">
            Use {formatContext(plan.largestWindow)}
          </button>
        </p>
      )}
      <ModelCompactionFields disabled={busy} draft={compactionDraft} general={general.compaction} onChange={setCompactionDraft} thinking={thinking} window={effectiveWindow} />
      <TokenEstimateField connectionId={connection.id} modelId={model.id} />
      {customImage && (
        <div className={field}>
          <div className="min-w-0 flex-1">
            <div className="text-sm leading-[1.4]">vLLM image</div>
            <div className="mt-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">Empty uses the server’s</div>
          </div>
          <Input aria-label={`vLLM image for ${model.id}`} className="h-7 w-52 rounded-[6px] font-mono text-(length:--settings-text-small)" disabled={busy} onChange={(event) => setImage(event.target.value)} placeholder={info.defaultImage} value={image} />
        </div>
      )}
      <div className={field}>
        <div className="min-w-0 flex-1">
          <div className="text-sm leading-[1.4]">Model type</div>
          <div className="mt-1 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">Only chat models appear in the model picker</div>
        </div>
        <Select disabled={busy} onValueChange={(value) => value !== null && setKind(value as ModelKind | "auto")} value={kind}>
          <SelectTrigger aria-label={`Model type of ${model.id}`} className="shrink-0" size="sm">
            <SelectValue>{kind === "auto" ? `Automatic · ${MODEL_KINDS.find((item) => item.value === model.kind)?.label}` : MODEL_KINDS.find((item) => item.value === kind)?.label}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" className="w-max max-w-(--available-width)">
            <SelectItem value="auto">Automatic · {MODEL_KINDS.find((item) => item.value === model.kind)?.label}</SelectItem>
            {MODEL_KINDS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {(kind === "auto" ? model.kind : kind) === "chat" && (
        <SamplingFields
          details={{ modelId: model.id, capabilities: [], canSetContext: false, sampling: { values: model.sampling, own: Object.keys(model.sampling) as SamplingField[] } }}
          disabled={busy}
          draft={sampling}
          onChange={setSampling}
          thinks
        />
      )}
      {error && (
        <p className="text-(length:--settings-text-small) leading-[1.4] text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <button
          className="mr-auto text-(length:--settings-text-small) text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground"
          disabled={busy}
          onClick={() => {
            savePreferences(connection, model.id, { ...preference, replyReserve: undefined, compactionStart: undefined });
            setCompactionDraft(modelCompactionDraft({}));
            if (typedWindow) setContextText("");
          }}
          type="button"
        >
          Reset
        </button>
        <Button className="h-7 rounded-[6px] text-(length:--settings-text-small)" disabled={busy} onClick={onDone} type="button" variant="ghost">
          Cancel
        </Button>
        <Button className="h-7 rounded-[6px] text-(length:--settings-text-small)" disabled={busy || invalidFields(sampling).length > 0 || contextInvalid || modelCompaction.invalid || (restart && running && generating) || (plan !== undefined && !plan.fits && (restart || !running))} onClick={() => void save()} type="button">
          {busy ? "Applying…" : restart && running ? "Save and restart" : running ? "Save" : "Save and start"}
        </Button>
      </div>
      {restart && running && <p className="text-right text-(length:--settings-text-small) text-muted-foreground">{current ? `It runs at ${formatContext(current)} now. ` : ""}Restarting takes a few minutes; chats on it wait.</p>}
    </div>
  );
}

/** A vLLM connection that is the Endurance manager (server/): its models, started and stopped from here. */
export function ManagedServer({ connection, info }: { connection: ConnectionView; info: ManagedServerInfo }) {
  const { refreshModels } = useStore();
  const target = { connectionId: connection.id };
  const [models, setModels] = useState<ManagedModel[]>([]);
  const [downloads, setDownloads] = useState<ManagedDownload[]>([]);
  const [editing, setEditing] = useState<string>();
  const [logs, setLogs] = useState<{ id: string; text: string }>();
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [repo, setRepo] = useState("");
  const [token, setToken] = useState<{ set: boolean; editing: boolean; value: string }>({ set: false, editing: false, value: "" });
  const load = useCallback(async () => {
    try {
      const [listed, active] = await Promise.all([server().models(target), server().downloads(target)]);
      setModels(listed);
      setDownloads(active);
    } catch (cause) {
      setError(cause instanceof Error ? ipcMessage(cause) : "The manager did not answer.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id]);
  useEffect(() => {
    // load() sets state only after the manager answers.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    void window.enduranceModels?.hfToken.status().then((value) => setToken((current) => ({ ...current, set: value.set })));
  }, [load]);
  // While a model starts or a download runs, the list follows it.
  const moving = models.some((model) => model.state === "starting") || downloads.some((item) => item.state === "downloading");
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => {
      void load();
      refreshModels();
    }, 3000);
    return () => clearInterval(timer);
  }, [moving, load, refreshModels]);
  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    setError("");
    try {
      await work();
      await load();
      refreshModels();
    } catch (cause) {
      setError(cause instanceof Error ? ipcMessage(cause) : "The manager refused.");
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <SettingsSection aria-label={`${connection.label} models`} label={connection.label}>
      <SettingsCard>
        {models.map((model) => {
          const name = preferencesFor(connection, model.id).displayName ?? model.id;
          return (
            <div key={model.id}>
              <div className="settings-row settings-row-with-description flex items-center gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate text-(length:--settings-text-row) leading-[1.4]">{name}</div>
                  <div className="flex text-(length:--settings-text-row) leading-[1.35] text-muted-foreground">
                    <span className="truncate">{model.id}</span>
                    <span className="shrink-0 whitespace-pre"> · {STATUS[model.state]}</span>
                  </div>
                </div>
                <Button className="h-7 rounded-[6px] px-2.5 text-(length:--settings-text-small)" disabled={busy === model.id} onClick={() => void act(model.id, () => (model.state === "stopped" ? server().start(target, model.id, { window: model.saved.window ?? "largest" }) : server().stop(target, model.id)))} type="button" variant="secondary">
                  {model.state === "stopped" ? "Start" : "Stop"}
                </Button>
                <button aria-expanded={editing === model.id} aria-label={`${name} settings`} className={cn("-m-1 shrink-0 p-1 outline-none hover:text-foreground focus-visible:text-foreground", editing === model.id ? "text-foreground" : "text-muted-foreground")} onClick={() => setEditing(editing === model.id ? undefined : model.id)} type="button">
                  <SettingsIcon className="size-[15px]" />
                </button>
              </div>
              {editing === model.id && (
                <>
                  <ManagedEditor
                    connection={connection}
                    info={info}
                    model={model}
                    onDone={() => {
                      setEditing(undefined);
                      void load();
                      refreshModels();
                    }}
                  />
                  <div className="flex items-center justify-between gap-2 px-3 pb-3 text-(length:--settings-text-small)">
                    <button className="text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground" onClick={() => void server().logs(target, model.id).then((text) => setLogs({ id: model.id, text: text || "No output yet." }))} type="button">
                      Show logs
                    </button>
                    {confirm === model.id ? (
                      <span className="flex items-center gap-2">
                        <span className="text-muted-foreground">Delete its files from the server?</span>
                        <Button className="h-7 rounded-[6px] text-(length:--settings-text-small)" onClick={() => setConfirm(undefined)} type="button" variant="ghost">
                          Cancel
                        </Button>
                        <Button className="h-7 rounded-[6px] bg-destructive/15 text-(length:--settings-text-small) text-destructive hover:bg-destructive/25" onClick={() => void act(model.id, () => server().remove(target, model.id)).then(() => savePreferences(connection, model.id, {}))} type="button" variant="ghost">
                          Delete
                        </Button>
                      </span>
                    ) : (
                      <button className="text-muted-foreground outline-none hover:text-destructive focus-visible:text-destructive" onClick={() => setConfirm(model.id)} type="button">
                        Delete
                      </button>
                    )}
                  </div>
                  {logs?.id === model.id && <pre className="mx-3 mb-3 max-h-64 overflow-auto rounded-[8px] bg-muted p-2 font-mono text-(length:--settings-text-meta) leading-[1.45] whitespace-pre-wrap">{logs.text}</pre>}
                </>
              )}
            </div>
          );
        })}
        {models.length === 0 && <p className="p-3 text-(length:--settings-text-small) leading-[1.35] text-muted-foreground">No models on this server yet. Download one below.</p>}
        {downloads.filter((item) => item.state !== "done").map((item) => (
          <div className="space-y-1 p-3 text-(length:--settings-text-small)" key={item.id}>
            <div className="flex justify-between gap-3">
              <span className="truncate">{item.id}</span>
              <span className="shrink-0 text-muted-foreground">{item.state === "failed" ? "Failed" : item.totalBytes ? `${formatBytes(item.doneBytes)} of ${formatBytes(item.totalBytes)}` : "Starting…"}</span>
            </div>
            {item.state === "failed" ? <p className="text-destructive">{item.error}</p> : <div className="h-1 overflow-hidden rounded-full bg-muted"><div className="h-full bg-foreground/60" style={{ width: `${item.totalBytes ? Math.round((item.doneBytes / item.totalBytes) * 100) : 0}%` }} /></div>}
          </div>
        ))}
        <form
          className="flex items-center gap-2 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            const id = repo.trim();
            if (id) void act(`download:${id}`, () => server().download(target, id)).then(() => setRepo(""));
          }}
        >
          <Input aria-label="Model to download to this server" className="h-7 flex-1 rounded-[6px] font-mono text-(length:--settings-text-small)" onChange={(event) => setRepo(event.target.value)} placeholder="owner/name, as on Hugging Face" value={repo} />
          <Button className="h-7 rounded-[6px] px-2.5 text-(length:--settings-text-small)" disabled={!repo.trim() || busy?.startsWith("download:")} type="submit" variant="secondary">
            Download
          </Button>
        </form>
        <div className="flex items-center justify-between gap-3 p-3 text-(length:--settings-text-small) text-muted-foreground">
          {token.editing ? (
            <form
              className="flex flex-1 items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void window.enduranceModels?.hfToken
                  .save(token.value || null)
                  .then((value) => setToken({ set: value.set, editing: false, value: "" }))
                  .catch((cause: unknown) => setError(cause instanceof Error ? ipcMessage(cause) : "Could not save the token."));
              }}
            >
              <Input aria-label="Hugging Face token" autoFocus className="h-7 flex-1 rounded-[6px] font-mono text-(length:--settings-text-small)" onChange={(event) => setToken({ ...token, value: event.target.value })} placeholder="hf_…" type="password" value={token.value} />
              <Button className="h-7 rounded-[6px] text-(length:--settings-text-small)" type="submit" variant="secondary">
                {token.value ? "Save" : "Remove"}
              </Button>
            </form>
          ) : (
            <>
              <span>{token.set ? "A Hugging Face token is saved; it goes with downloads and is not kept on the server." : "Gated models need a Hugging Face token."}</span>
              <button className="shrink-0 text-foreground/85 outline-none hover:text-foreground focus-visible:underline" onClick={() => setToken({ ...token, editing: true })} type="button">
                {token.set ? "Change" : "Add token"}
              </button>
            </>
          )}
        </div>
        {error && (
          <p className="p-3 text-(length:--settings-text-small) leading-[1.4] text-destructive" role="alert">
            {error}
          </p>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

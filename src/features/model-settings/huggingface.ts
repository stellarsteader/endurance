/**
 * Portions derived from opencode (MIT, Copyright (c) 2025 opencode; notice: ../../harness/vendor/LICENSE).
 * Explicit public Hub search only. Published file sizes are not runtime-fit estimates.
 */
import type { ServerAbilities } from "../../model-server/types";
import type { HFFile, HFModel, Modality } from "./types";

const REPOSITORY =
  /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 20_000;
export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const bytes = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
export function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}
const validRepository = (value: string) =>
  REPOSITORY.test(value) &&
  !value.split("/").some((part) => part.includes(".."));
const validFilename = (value: string) =>
  value.length <= 512 &&
  !hasControl(value) &&
  !/[\\?#:%]/.test(value) &&
  value
    .split("/")
    .every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== "..");

export function fail(message: string): never {
  throw new Error(message);
}
export function cancelled(signal: AbortSignal) {
  if (signal.aborted)
    throw new DOMException("Model operation cancelled", "AbortError");
}

export async function read(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
) {
  try {
    return await reader.read();
  } catch {
    cancelled(signal);
    return fail("Model service response stream was interrupted.");
  }
}

export async function request(
  url: string | URL,
  init: RequestInit,
  transport: typeof fetch,
): Promise<Response> {
  const signal = init.signal as AbortSignal;
  cancelled(signal);
  let response: Response;
  try {
    response = await transport(url, {
      ...init,
      redirect: "error",
      credentials: "omit",
    });
  } catch {
    cancelled(signal);
    return fail("Could not reach the model service.");
  }
  cancelled(signal);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      fail("Model service requires access approval or authentication.");
    if ([404, 405, 501].includes(response.status))
      fail(
        "Model service endpoint or repository is unavailable or unsupported.",
      );
    fail(`Model service request failed (HTTP ${response.status}).`);
  }
  return response;
}

// Read with a byte limit rather than trusting Content-Length or allocating response.json() without bounds.
export async function body(
  response: Response,
  signal: AbortSignal,
  limit = MAX_JSON_BYTES,
): Promise<Uint8Array> {
  if (!response.body) fail("Model service returned an empty response.");
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      cancelled(signal);
      const chunk = await read(reader, signal);
      cancelled(signal);
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) fail("Model service response is too large.");
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

export function parseJSON(data: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return fail("Model service returned invalid JSON.");
  }
}

export async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  return parseJSON(await body(response, signal));
}

const QUANTIZATION = /(?:^|[._/-])((?:IQ|Q|TQ)\d[\w]*|BF16|F16|F32)(?=[._/-]|$)/i;
/**
 * Files that ship beside the weights and do not run on their own: multi-token-prediction draft heads
 * (mtp-gemma-4-12B-it-Q4_0.gguf, or a MTP/ folder), LoRA adapters, vocab-only files (ggml-vocab-llama.gguf), and
 * the tokenizer, vocoder and decoder of a speech model (vocoder-LFM2.5-Audio-1.5B-Q8_0.gguf). The kind leads the
 * file or folder name; inside a name it describes the weights instead (…-NEO-MAX-MTP-Q6_K.gguf is a whole model
 * with its own MTP layers). The Hub does not resolve a quantization tag to these files either. Projectors
 * (mmproj) stay: downloads pair them with the weights.
 */
const COMPANION =
  /(?:^|\/)(?:ggml-)?(?:mtp|lora|adapter|vocab|tokenizer|detokenizer|vocoder|codec|audiodecoder|decoder)(?:[-_./]|$)/i;

function parseModel(value: unknown): HFModel | undefined {
  const model = record(value);
  if (
    typeof model.id !== "string" ||
    !validRepository(model.id) ||
    model.private === true
  )
    return;
  const siblings = Array.isArray(model.siblings) ? model.siblings : [];
  if (siblings.length > MAX_FILES)
    fail("Repository has too many files to inspect safely.");
  const files: HFFile[] = [];
  const seen = new Set<string>();
  for (const value of siblings) {
    const file = record(value);
    if (
      typeof file.rfilename !== "string" ||
      !validFilename(file.rfilename) ||
      !/\.gguf$/i.test(file.rfilename) ||
      // Importance-matrix data used for quantizing, not a model.
      /imatrix/i.test(file.rfilename) ||
      COMPANION.test(file.rfilename)
    )
      continue;
    const name = file.rfilename;
    if (seen.has(name)) continue;
    seen.add(name);
    // Retain the real filename: collapsed shard names are not selectable Ollama downloads.
    const quantization = name.match(QUANTIZATION)?.[1]?.toUpperCase();
    const size = bytes(file.size) ?? bytes(record(file.lfs).size);
    files.push({
      name,
      ...(size !== undefined ? { bytes: size } : {}),
      ...(quantization ? { quantization } : {}),
      ...(/-\d{5}-of-\d{5}\.gguf$/i.test(name) ? { shard: true } : {}),
      ...(/mmproj|projector/i.test(name) ? { projector: true } : {}),
    });
  }
  return {
    id: model.id,
    files,
    ...(typeof model.pipeline_tag === "string" && /^[a-z0-9-]{1,64}$/.test(model.pipeline_tag)
      ? { pipeline: model.pipeline_tag }
      : {}),
    ...(bytes(model.downloads) !== undefined
      ? { downloads: bytes(model.downloads) }
      : {}),
    ...(model.gated !== undefined ? { gated: model.gated !== false } : {}),
  };
}

function searchTerm(query: string): { term: string; repository?: string } {
  let repository: string | undefined;
  if (/^(?:https?:\/\/|(?:www\.)?(?:huggingface\.co|hf\.co)\/)/i.test(query)) {
    let url: URL;
    try {
      url = new URL(query.includes("://") ? query : `https://${query}`);
    } catch {
      return fail("Enter a public Hugging Face repository or search term.");
    }
    if (
      !["https:", "http:"].includes(url.protocol) ||
      !["huggingface.co", "hf.co", "www.huggingface.co"].includes(
        url.hostname,
      ) ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      fail(
        "Enter a public Hugging Face repository URL without credentials or query parameters.",
      );
    repository = url.pathname.split("/").slice(1, 3).join("/");
    if (!validRepository(repository)) fail("Invalid Hugging Face repository.");
    query = repository;
  }
  // Conversions often have different owners: keep the original name-based search behavior.
  const name = query.includes("/")
    ? query.slice(query.lastIndexOf("/") + 1)
    : query;
  const term = name.replace(/[-_. ]?gguf$/i, "");
  return { term: term.length >= 2 ? term : query, repository };
}

/**
 * Image or audio input needs a projector next to the weights. The projector decides it: GGUF conversions often
 * inherit a text-generation pipeline tag from the base repository even when they ship one, and any-to-any is
 * given to audio-only models too. An audio encoder is named for it (mmproj-audioencoder-…, mmproj-LFM3-Audio-…).
 */
export function modalities(model: HFModel): Modality[] {
  const projectors = model.files.filter((file) => file.projector);
  if (!projectors.length) return ["text"];
  return projectors.every((file) => /audio/i.test(file.name)) ? ["text", "audio"] : ["text", "image"];
}

/** Files a runtime can install on their own. Shards and projectors are excluded. */
export function installable(model: HFModel) {
  return model.files.filter((file) => /\.gguf$/i.test(file.name) && !file.projector && !file.shard);
}

/** Whether no other weights file shares this one's quantization, so a quantization tag selects exactly it. */
export const uniqueQuantization = (model: HFModel, file: HFFile) =>
  Boolean(file.quantization) &&
  model.files.filter((candidate) => !candidate.projector && candidate.quantization === file.quantization).length === 1;

/** How a file reads in a list: its quantization, or its filename when several files share that quantization. */
export const fileLabel = (model: HFModel, file: HFFile) =>
  file.quantization && uniqueQuantization(model, file) ? file.quantization : file.name;

/** The installable files this runtime can download, by the same rules the adapters enforce. */
export function downloadable(model: HFModel, policy: ServerAbilities["ggufSelector"]) {
  if (!policy) return [];
  return installable(model).filter((file) =>
    policy === "root-file" ? /^[\w.-]+\.gguf$/i.test(file.name) : uniqueQuantization(model, file),
  );
}

/**
 * The projector Ollama adds to a download, so the shown size matches the transfer. The Hub pairs the weights'
 * own quantization, else Q8_0, else F16 (LFM3-VL Q6_K gets the Q8_0 projector; Gemma 4 Q4_K_XL the F16 one).
 */
export function projectorBytes(model: HFModel, file?: HFFile) {
  const projectors = model.files.filter((candidate) => candidate.projector && candidate.bytes !== undefined);
  const preferred =
    projectors.find((candidate) => file?.quantization && candidate.quantization === file.quantization) ??
    projectors.find((candidate) => candidate.quantization === "Q8_0") ??
    projectors.find((candidate) => candidate.quantization === "F16") ??
    projectors[0];
  return preferred?.bytes ?? 0;
}

/** No request happens until this explicit search is called. No runtime credentials are sent to the Hub. */
export async function searchHuggingFace(
  query: string,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<HFModel[]> {
  query = query.trim();
  if (query.length < 2 || query.length > 120 || hasControl(query))
    fail("Search terms must contain 2–120 printable characters.");
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const { term, repository } = searchTerm(query);
  const url = new URL("https://huggingface.co/api/models");
  url.search = new URLSearchParams({
    search: term,
    limit: "12",
    // Every supported download target installs GGUF files.
    filter: "gguf",
    sort: "downloads",
    direction: "-1",
    full: "true",
    config: "true",
  }).toString();
  const listed = await json(
    await request(url, { signal: bounded }, transport),
    bounded,
  );
  if (!Array.isArray(listed)) fail("Model search returned an invalid listing.");
  const candidates = listed
    .slice(0, 12)
    .map(record)
    .filter(
      (item) =>
        typeof item.id === "string" &&
        validRepository(item.id) &&
        item.private !== true,
    );
  // A pasted repository is shown first even when it has no GGUF, so it can say why it cannot be installed.
  if (repository && candidates.length >= 12 && !candidates.some((item) => item.id === repository))
    candidates.pop();
  if (repository && !candidates.some((item) => item.id === repository))
    candidates.unshift({ id: repository });
  const results: HFModel[] = [];
  // Bounded, sequential detail lookups avoid an unbounded fan-out on a large or untrusted listing.
  for (const item of candidates) {
    cancelled(bounded);
    let merged = item;
    try {
      const detail = record(
        await json(
          await request(
            `https://huggingface.co/api/models/${item.id}?blobs=true`,
            { signal: bounded },
            transport,
          ),
          bounded,
        ),
      );
      if (detail.id !== undefined && detail.id !== item.id)
        fail("Repository detail does not match the search result.");
      merged = { ...item, ...detail };
    } catch {
      cancelled(bounded);
      // Listing metadata remains useful for a gated repository; never imply detail files were inspected.
      merged = { ...item, siblings: [] };
    }
    const model = parseModel(merged);
    if (model) results.push(repository === model.id ? { ...model, requested: true } : model);
  }
  cancelled(bounded);
  return results;
}

export async function selectedFile(repository: string, filename: string, signal: AbortSignal, transport: typeof fetch) {
  if (typeof repository !== "string" || typeof filename !== "string" || !validRepository(repository) || !validFilename(filename))
    fail("Invalid Hugging Face repository or filename.");
  const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const metadata = await json(
    await request(
      `https://huggingface.co/api/models/${repository}?blobs=true`,
      { signal: metadataSignal },
      transport,
    ),
    metadataSignal,
  );
  const model = parseModel(metadata);
  if (!model || model.id !== repository)
    fail("Repository detail does not match the selected repository.");
  if (model.gated !== false)
    fail(
      "Only explicitly public, ungated repositories can be downloaded here.",
    );
  const file = model.files.find(
    (candidate) => candidate.name === filename,
  );
  if (!file)
    fail("The selected GGUF file is no longer listed by the repository.");
  if (file.shard || file.projector)
    fail(
      "Split GGUF shards and projector files cannot be downloaded as standalone models.",
    );
  return { model, file };
}

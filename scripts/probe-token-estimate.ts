import { parseArgs } from "node:util";
import jpeg from "jpeg-js";
import { IMAGE_SIDE } from "../src/lib/attachments";
import { isRuntimeId, RUNTIMES } from "../src/lib/models";
import { modelFor, type ChatRequest } from "../src/harness/chat";
import { estimatePrompt, lowerPrompt } from "../src/harness/context-projection";
import { endpoint, headers, runtimeUrl, serverRoot } from "../src/harness/runtime";
import { definitions, TOOL_NAMES } from "../src/harness/tools";
import { request as makeRequest } from "../src/harness/vendor/llm/llm";
import { Message } from "../src/harness/vendor/llm/schema";
import { CORPUS, PROBE_IMAGE_TEXT, PROBE_SYSTEM, PROBE_TOOLS_TEXT } from "./fixtures/token-estimate";

const usage = "Usage: npm run probe:tokens -- --model <runtime model id> [--runtime ollama] [--base <API URL>] [--api-key <key>] [--images]";
// Existing probe:tools generation deadline.
const TIMEOUT = 120_000;
// Sample the app's maximum image side and its two half-size levels.
const IMAGE_SIZES = [IMAGE_SIDE / 4, IMAGE_SIDE / 2, IMAGE_SIDE];

function image(side: number) {
  // A grayscale ramp in jpeg-js's four-channel, 8-bit RGBA format. Its default JPEG quality is 50.
  const pixels = Buffer.alloc(side * side * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const shade = Math.floor((offset / pixels.length) * 255);
    pixels.fill(shade, offset, offset + 3);
    pixels[offset + 3] = 255;
  }
  return `data:image/jpeg;base64,${jpeg.encode({ data: pixels, width: side, height: side }, 50).data.toString("base64")}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      runtime: { type: "string", default: "ollama" },
      base: { type: "string" },
      model: { type: "string" },
      "api-key": { type: "string", default: "" },
      images: { type: "boolean", default: false },
    },
  });
  const selected = values.runtime;
  const runtimeModelId = values.model;
  if (!runtimeModelId || !isRuntimeId(selected)) throw new Error(usage);
  const runtime = selected;
  const address = values.base ?? RUNTIMES.find((item) => item.id === runtime)?.baseUrl;
  if (!address) throw new Error(`--base is required for ${runtime}.`);
  const url = new URL(address);
  if (url.username || url.password) throw new Error("Use --api-key for credentials.");
  const query = url.search;
  url.search = "";
  const connection = { baseUrl: url.toString(), apiKey: values["api-key"] ?? "", query: query || undefined };
  const base = endpoint(connection);
  const native = runtime === "ollama";
  const target = native ? `${serverRoot(base)}/api/chat` : `${base}/chat/completions`;
  const model = modelFor({ runtime, runtimeModelId, connection } as ChatRequest);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const tools = definitions(TOOL_NAMES);
  const rows: Record<string, string | number>[] = [];
  console.log(`Model ${runtimeModelId} on ${runtime} at ${base}`);

  async function sample(category: string, text: string, options: { withTools?: boolean; side?: number; baseline?: { estimate: number; measured?: number }; hidden?: boolean } = {}) {
    controller.signal.throwIfAborted();
    const messages = [options.side ? Message.user([
      { type: "text", text },
      { type: "media", mediaType: "image/jpeg", data: image(options.side) },
    ]) : Message.user(text)];
    // The owner's measurement budget is one generated token so the result primarily reflects prompt counting.
    const request = makeRequest({ model, system: PROBE_SYSTEM, messages, tools: options.withTools ? tools : undefined, generation: { maxTokens: 1 } });
    const prompt = await lowerPrompt(runtime, request);
    const estimate = estimatePrompt(prompt);
    let measured: number | undefined;
    let reason: string | undefined;
    try {
      // Nonstreaming usage avoids relying on a server's optional include_usage support.
      const payload = { ...prompt, stream: false, stream_options: undefined };
      const response = await fetch(runtimeUrl(connection, target), {
        method: "POST", headers: { ...headers(connection), "Content-Type": "application/json" }, body: JSON.stringify(payload),
        redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const reply = await response.json();
      const count = native ? reply.prompt_eval_count : reply.usage?.prompt_tokens;
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) measured = count;
      if (measured === undefined) reason = "No prompt usage reported";
    } catch (error) {
      reason = error instanceof Error && /^HTTP \d+$/.test(error.message) ? error.message : "Request failed";
    }
    const delta = measured !== undefined && options.baseline?.measured !== undefined ? measured - options.baseline.measured : undefined;
    const tokenBase = options.baseline ? estimate - options.baseline.estimate : estimate;
    const actual = options.baseline ? delta : measured;
    const signedError = actual !== undefined && actual !== 0 ? (tokenBase - actual) * 100 / actual : undefined;
    if (!options.hidden) rows.push({
      category,
      characters: options.withTools ? text.length + JSON.stringify(prompt.tools).length : text.length,
      "estimated tokens": estimate,
      "measured tokens": measured ?? "—",
      "signed error %": signedError === undefined ? "—" : `${signedError > 0 ? "+" : ""}${new Intl.NumberFormat().format(signedError)}`,
      "measured / estimate": actual === undefined || !tokenBase ? "—" : new Intl.NumberFormat().format(actual / tokenBase),
      "tokens for image": delta ?? "—",
      result: reason ?? "",
    });
    return { estimate, measured };
  }

  for (const item of CORPUS) await sample(item.category, item.text);
  await sample("Tool definitions", PROBE_TOOLS_TEXT, { withTools: true });
  if (values.images) {
    const baseline = await sample("Image baseline", PROBE_IMAGE_TEXT, { hidden: true });
    for (const side of IMAGE_SIZES) await sample(`Image ${side} × ${side}`, PROBE_IMAGE_TEXT, { side, baseline });
    console.log("Image ratios and errors use marginal tokens relative to the same text-only request.");
  } else {
    console.log("Pass --images to measure a model that accepts images.");
  }
  console.table(rows);
}

main().catch((error: unknown) => {
  console.log(error instanceof Error ? error.message : usage);
  process.exitCode = 1;
});

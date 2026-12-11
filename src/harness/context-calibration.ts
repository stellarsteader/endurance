import { imageSize } from "image-size";
import { IMAGE_SIDE } from "../lib/attachments";
import { estimateTextParts, IMAGE_TOKENS, type TokenCalibration } from "../lib/token-estimate";
import { LEAST_WHOLE, MAX_TOKEN_RATIO, MESSAGE_OVERHEAD, MIN_TOKEN_RATIO, MIN_TOKEN_SAMPLE } from "./budget";
import type { WirePrompt } from "./context-projection";

// A megapixel is one million pixels.
const MEGAPIXEL = 1_000_000;
// The probe measures half the app's maximum image side as its middle size.
const REFERENCE_PIXELS = (IMAGE_SIDE / 2) ** 2;
const MAX_IMAGE_PIXELS = IMAGE_SIDE ** 2;

interface Dimensions {
  width: number;
  height: number;
}

export interface PromptEstimate {
  ascii: number;
  nonAscii: number;
  text: number;
  overhead: number;
  images: (Dimensions | undefined)[];
}

function dimensions(encoded: string | undefined) {
  if (!encoded) return undefined;
  try {
    const { width, height } = imageSize(Buffer.from(encoded, "base64"));
    if (Number.isSafeInteger(width * height) && width > 0 && height > 0) return { width, height };
  } catch {
    // A missing header leaves that image at the flat estimate.
  }
}

export function estimateRequest(messages: WirePrompt["messages"], tools?: unknown, readDimensions = true): PromptEstimate {
  const estimate: PromptEstimate = { ascii: 0, nonAscii: 0, text: 0, overhead: 0, images: [] };
  const addText = (text: string) => {
    const part = estimateTextParts(text);
    estimate.ascii += part.ascii;
    estimate.nonAscii += part.nonAscii;
    estimate.text += part.total;
  };
  for (const message of messages) {
    if (typeof message.content === "string") addText(message.content);
    else for (const part of message.content ?? []) {
      if (part.type === "image_url") {
        const embedded = readDimensions ? /^data:image\/[^;,]+;base64,(.*)$/s.exec(part.image_url?.url ?? "")?.[1] : undefined;
        estimate.images.push(dimensions(embedded));
      } else addText(part.text ?? "");
    }
    for (const image of message.images ?? []) estimate.images.push(readDimensions ? dimensions(image) : undefined);
    addText(message.thinking ?? message.reasoning ?? message.reasoning_content ?? "");
    if (message.tool_calls) addText(JSON.stringify(message.tool_calls));
    if (message.role !== "system") estimate.overhead += MESSAGE_OVERHEAD;
  }
  if (tools) addText(JSON.stringify(tools));
  return estimate;
}

export function textTokens(estimate: Pick<PromptEstimate, "ascii" | "nonAscii" | "text">, calibration: TokenCalibration) {
  // The survey found that one script's correction cannot stand in for the other.
  return estimate.text + estimate.ascii * ((calibration.ascii ?? 1) - 1) + estimate.nonAscii * ((calibration.nonAscii ?? 1) - 1);
}

export function imageTokens(estimate: PromptEstimate, calibration: TokenCalibration) {
  const rate = calibration.image;
  return estimate.images.reduce((sum, size) => sum + (size && rate
    ? Math.min(size.width * size.height * rate.tokensPerMegapixel / MEGAPIXEL, rate.maxTokens ?? Infinity)
    : IMAGE_TOKENS), 0);
}

export function tokensOfEstimate(estimate: PromptEstimate, calibration: TokenCalibration = {}) {
  return textTokens(estimate, calibration) + estimate.overhead + imageTokens(estimate, calibration);
}

export function validationEstimate(estimate: PromptEstimate) {
  // A real count for a small image can be far below the flat cold-start estimate.
  return estimate.text + estimate.overhead + estimate.images.reduce((sum, image) => sum + (image
    ? Math.min(IMAGE_TOKENS, IMAGE_TOKENS * image.width * image.height / REFERENCE_PIXELS)
    : IMAGE_TOKENS), 0);
}

function average(previous: number | undefined, found: number) {
  // The existing learner weights the previous value and a new sample equally.
  return previous === undefined ? found : (previous + found) / 2;
}

export function learnCalibration(previous: TokenCalibration, estimate: PromptEstimate, measured: number, delta: boolean): TokenCalibration {
  if (!Number.isSafeInteger(measured) || measured <= 0) return previous;
  if (estimate.images.length) {
    const [size] = estimate.images;
    if (!delta || !size || estimate.images.some((image) => image?.width !== size.width || image.height !== size.height)) return previous;
    const pixels = size.width * size.height;
    const perImage = (measured - textTokens(estimate, previous) - estimate.overhead) / estimate.images.length;
    const linear = IMAGE_TOKENS * pixels / REFERENCE_PIXELS;
    // Use the usage validator's lower factor and the old correction's upper factor around the area-scaled baseline.
    if (perImage <= 0 || perImage < Math.min(linear, IMAGE_TOKENS) * LEAST_WHOLE || perImage > linear * MAX_TOKEN_RATIO) return previous;
    const known = previous.image;
    const rate = perImage * MEGAPIXEL / pixels;
    // The smallest measurement is least likely to hit the encoder cap. Learn the ceiling at the app's largest area.
    const image = !known || pixels < known.ratePixels ? { ...known, tokensPerMegapixel: rate, ratePixels: pixels }
      : pixels === known.ratePixels ? { ...known, tokensPerMegapixel: average(known.tokensPerMegapixel, rate) } : { ...known };
    if (pixels >= MAX_IMAGE_PIXELS || known?.maxTokens !== undefined) image.maxTokens = Math.max(known?.maxTokens ?? 0, perImage);
    return { ...previous, image };
  }

  if (estimate.ascii === estimate.nonAscii) return previous;
  const dominant = estimate.ascii > estimate.nonAscii ? "ascii" : "nonAscii";
  const other = dominant === "ascii" ? "nonAscii" : "ascii";
  if (estimate[dominant] < MIN_TOKEN_SAMPLE) return previous;
  // One total cannot identify two ratios, so hold the smaller contribution fixed and fit the dominant one.
  const sample = (measured - estimate.overhead - estimate[other] * (previous[other] ?? 1)) / estimate[dominant];
  if (sample <= 0) return previous;
  const bounded = Math.min(MAX_TOKEN_RATIO, Math.max(MIN_TOKEN_RATIO, sample));
  return { ...previous, [dominant]: average(previous[dominant], bounded) };
}

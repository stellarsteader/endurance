import type { UIMessageStreamWriter } from "ai";
import type { AppUIMessage } from "../lib/types";
import { finishProjection } from "./context-projection";
import { guardedStream, type GuardedOptions, type GuardedResult } from "./guarded";
import { learnRatio, type measure } from "./profile/models";
import { wholePrompt } from "./budget";
import { Message, type Usage } from "./vendor/llm/schema";

type Plan = Awaited<ReturnType<typeof measure>>;

export function publishContext(writer: UIMessageStreamWriter<AppUIMessage> | undefined, plan: Plan) {
  writer?.write({ type: "message-metadata", messageMetadata: { contextCount: plan.projection.context, compaction: plan.compaction } });
}

export async function streamMeasured(
  plan: Plan, options: GuardedOptions,
  view?: {
    writer?: UIMessageStreamWriter<AppUIMessage>;
    replay?: (result: GuardedResult) => Message | undefined;
    continued?: () => string;
  },
) {
  // The fit projects prompt fields first. The send then adds sampling and output limits.
  publishContext(view?.writer, plan);
  let reported: Usage | undefined;
  let measuredInput: number | undefined;
  let result: GuardedResult | undefined;
  let text = "";
  let thought = false;
  try {
    result = await guardedStream({
      ...options,
      onPart: (part, delta) => {
        if (part === "reasoning") thought = true;
        else text += delta;
        options.onPart?.(part, delta);
      },
      onUsage: (usage, info) => {
        reported = usage;
        const normalized = wholePrompt(usage, plan.estimated);
        if (normalized.trusted) measuredInput = usage?.inputTokens;
        options.onUsage?.(normalized.usage, info);
      },
    });
    return result;
  } finally {
    const kept = view?.continued?.();
    const replay = view?.replay && result ? view.replay(result) : (kept ?? text) ? Message.assistant(kept ?? text) : undefined;
    if (result || text || thought) {
      learnRatio(plan.projection.body, plan.estimated, measuredInput ?? plan.projection.counterTokens, plan.projection.generation);
      const contextCount = await finishProjection(plan.projection, reported, replay, thought, kept === undefined ? undefined : { trimmed: kept !== text });
      view?.writer?.write({ type: "message-metadata", messageMetadata: { contextCount } });
    }
  }
}

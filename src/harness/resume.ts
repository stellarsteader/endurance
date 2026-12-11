/**
 * Continuing an interrupted reply in the same reply. The reply was only text, so the answer so far
 * goes back as the last assistant message and the runtime goes on writing it (./continuation), as when an answer
 * fills the window. What comes back is added to the same message on screen. A reply that used tools or the agent is
 * not continued here: its run state is gone, so it goes on in a new turn instead (lib/interrupted).
 */
import { createUIMessageStream, createUIMessageStreamResponse, type FinishReason } from "ai";
import type { LLMEvent } from "./vendor/llm/schema";
import { addSideUsage, identity, imageNote, plainChatNote, plainConversation, thinkingOff, todayNote, toMessages, turnUsage, validate, withSide, type ChatRequest } from "./chat";
import { APP_NOTE_GUIDE } from "./app-note";
import { applyStored, compactHistory } from "./compaction";
import { continueAnswer } from "./continuation";
import type { CallInfo } from "./guarded";
import { describeFailure } from "./failure";
import { fitInstructions } from "./instructions";
import { chatWaits, runAs } from "./limit";
import { nextCompactionPlan, withLiveWindow } from "./profile/models";
import type { AppUIMessage, Usage } from "../lib/types";
import { estimateText } from "../lib/token-estimate";
import { todoState } from "../lib/todos";
import { recordTodoActivity } from "./todo-activity";

export async function resumeResponse(request: Request) {
  const raw = (await request.json()) as ChatRequest;
  validate(raw);
  const last = raw.messages.at(-1);
  if (last?.role !== "assistant") throw new Error("There is no reply to continue.");
  const answer = last.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  const before = raw.messages.slice(0, -1);
  // Unsupported history is reported before streaming, as for any request.
  toMessages(before, { vision: raw.visionSupported });
  const started = Date.now();
  let usage: Extract<LLMEvent, { type: "finish" }>["usage"];
  let call: CallInfo | undefined;
  const stream = createUIMessageStream<AppUIMessage>({
    originalMessages: raw.messages,
    onError: (error) => describeFailure(error, raw.compaction?.auto),
    execute: ({ writer }) =>
      runAs({ chat: raw.id, kind: "chat", ...chatWaits((part) => writer.write(part)) }, async () => {
        writer.write({ type: "start", messageId: last.id, messageMetadata: { model: raw.model, createdAt: last.metadata?.createdAt ?? started } });
        const body = await withLiveWindow(
          raw,
          () => writer.write({ type: "data-status", data: { state: "loading" }, transient: true }),
          (window) => writer.write({ type: "data-window", data: { window }, transient: true }),
        );
        // The plain chat's own prompt, less the skills list: the answer goes on as it was being written.
        const system = [identity(body), fitInstructions(body.projectInstructions, body.contextWindow).text, plainChatNote(body), APP_NOTE_GUIDE, imageNote(body), todayNote()].filter(Boolean).join("\n\n");
        const prior = applyStored(body.messages);
        const stored = { ...prior, rest: prior.rest.slice(0, -1) };
        const side: Usage = { input: 0, output: 0, reasoning: 0, cached: 0 };
        let compacted = false;
        let window = body.contextWindow;
        const id = `text-${crypto.randomUUID()}`;
        let open = false;
        const { active: todos, dismissals } = todoState(body.messages);
        const end = await continueAnswer({
          body,
          system,
          messages: plainConversation(body, stored),
          answer,
          signal: request.signal,
          writer,
          onText: (delta) => {
            if (!open) writer.write({ type: "text-start", id });
            open = true;
            writer.write({ type: "text-delta", id, delta });
          },
          onAssistantOutput: () => recordTodoActivity(writer, todos, "output"),
          onUsage: (reported, info) => {
            usage = reported;
            call = info;
          },
          makeRoom: async (added, fit) => {
            writer.write({ type: "message-metadata", messageMetadata: { compaction: fit.compaction } });
            if (compacted) return undefined;
            const active = { ...body, contextWindow: fit.compaction.window };
            const more = await compactHistory({
              body: active, messages: body.messages, stored, system: estimateText(system) + added / fit.ratio,
              start: fit.compaction, input: fit.input, budget: fit.budget, ratio: fit.ratio, signal: request.signal, writer,
              thinks: Boolean(active.reasoningSupported) && !thinkingOff(active),
              onUsage: (reported, info) => addSideUsage(side, reported, info),
            });
            compacted = Boolean(more.data) || more.skipped === "failed";
            return more.data ? plainConversation(active, more) : undefined;
          },
          onRefit: (fit) => {
            window = fit.window;
            writer.write({ type: "data-fit", data: fit });
          },
        }).finally(() => {
          if (open) writer.write({ type: "text-end", id });
        });
        // Out of room: the reply ends here, with the note that offers a new turn.
        if (end.full) writer.write({ type: "data-loop", data: { part: "text", reason: "limit" } });
        const finishReason: FinishReason = end.finishReason;
        // The count covers only the part written now, not the whole reply in the window, so it is not the reply's own.
        const compaction = await nextCompactionPlan({ ...body, contextWindow: window }, Boolean(body.reasoningSupported) && !thinkingOff(body));
        const counted = usage ? { ...turnUsage(usage, window, call), reply: undefined, reserve: compaction.reserve } : undefined;
        const total = counted && side.calls ? withSide(counted, side) : counted;
        if (dismissals.length && !request.signal.aborted) writer.write({ type: "data-todos-noticed", data: { listIds: dismissals } });
        writer.write({ type: "finish", finishReason, messageMetadata: { model: raw.model, durationMs: Date.now() - started, usage: total, compaction } });
      }),
  });
  return createUIMessageStreamResponse({ stream });
}

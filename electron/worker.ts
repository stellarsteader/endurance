import { shellSessions } from "../src/harness/shell-sessions";
import type { ShellJournal, ShellOperation, ShellRecord, ShellView } from "../src/lib/shell-session";
import { abortChildAttempt, abortChildren } from "../src/harness/child-jobs";
import type { ChildOperation, ChildResult, ChildStore } from "../src/lib/children";
import type { ApprovalCheckpoint, ApprovalRequest, ApprovalStore } from "../src/lib/approval-checkpoint";
import { contextModelKey, learnedCalibration, resetCalibration, type ContextTarget } from "../src/harness/context-memory";
import { clearContextAnchors, invalidateContext } from "../src/harness/context-projection";
import { browserWorker } from "../src/harness/browser";
import type { BrowserAnswer } from "../src/browser/bridge";
import { chatResponse, compactChat } from "../src/harness/chat";
import { titleChat } from "../src/harness/title";
import { agentResponse, discardVolatileApproval, dismissLiveTodos, editPendingPlan, usesAgent } from "../src/harness/agent";
import { resumeResponse } from "../src/harness/resume";
import { setVisibleChats } from "../src/harness/limit";
import { stopAllShells, waitForShellCleanup } from "../src/harness/shell";
import { setAttachmentFiles, type AttachmentAnswer, type AttachmentAsk } from "../src/harness/attachments";
import type { ChatEvent, CompactEvent, TitleEvent } from "../src/lib/desktop";
import { transcribeJob } from "../src/harness/transcribe";
import type { TranscribeEvent } from "../src/lib/voice-api";
import { fileUndoWorker } from "../src/harness/restore";

const browser = browserWorker((message) => process.parentPort.postMessage(message));
const active = new Map<string, AbortController>();
const send = (event: ChatEvent | CompactEvent | TitleEvent | AttachmentAsk | TranscribeEvent) => process.parentPort.postMessage(event);

// Attached documents are encrypted and only the main process holds the key, so this process asks it for them.
const asked = new Map<number, (answer: AttachmentAnswer) => void>();
let questions = 0;
async function ask(question: Omit<AttachmentAsk, "type" | "request">) {
  const request = ++questions;
  const answer = await new Promise<AttachmentAnswer>((resolve) => {
    asked.set(request, resolve);
    send({ ...question, type: "attachment", request } as AttachmentAsk);
  });
  if (!answer.ok) throw new Error(answer.error);
  return answer;
}
setAttachmentFiles({
  read: async (id) => (await ask({ op: "read", id })).bytes,
  readText: async (id, version) => (await ask({ op: "read-text", id, version })).text,
  writeText: async (id, version, text) => void (await ask({ op: "write-text", id, version, text })),
});
// Copies of files from before the agent's edits are kept the same way, and undoing those edits runs here.
const fileUndo = fileUndoWorker((message) => process.parentPort.postMessage(message));

function approvalStore(port: Electron.MessagePortMain): ApprovalStore {
  const request = <T,>(value: ApprovalRequest) => new Promise<T>((resolve, reject) => {
    const closed = () => reject(new Error("The approval store closed."));
    port.once("close", closed);
    port.once("message", ({ data }) => {
      port.off("close", closed);
      if (data.ok) resolve(data.value);
      else reject(new Error(data.error));
    });
    port.postMessage(value);
  });
  port.start();
  return {
    read: () => request<ApprovalCheckpoint | undefined>({ kind: "read" }),
    save: (checkpoint) => request<void>({ kind: "save", checkpoint }),
    consume: (expected) => request<boolean>({ kind: "consume", expected }),
    replace: (expected, checkpoint) => request<boolean>({ kind: "replace", expected, checkpoint }),
    discard: () => request<void>({ kind: "discard" }),
  };
}

const childRequests = new Map<number, (answer: { result?: ChildResult; error?: string }) => void>();
let childSequence = 0;
const childStore: ChildStore = (chatId, operation) => new Promise((resolve, reject) => {
  const request = ++childSequence;
  childRequests.set(request, (answer) => {
    if (answer.result) resolve(answer.result);
    else reject(new Error(answer.error ?? "The subagent state could not be saved."));
  });
  process.parentPort.postMessage({ type: "child:request", chatId, request, operation });
});
export interface ChildWorkerRequest {
  type: "child:request";
  chatId: string;
  request: number;
  operation: ChildOperation;
}

export type ShellWorkerEvent =
  | { type: "shell:change"; chatId: string; request: number; operation: ShellOperation }
  | { type: "shell:update"; chatId: string; record: ShellView };
type ShellAnswer = { type: "shell:answer"; request: number; record?: ShellRecord; error?: string };

const shellRequests = new Map<number, (answer: ShellAnswer) => void>();
let shellSequence = 0;
let shuttingDown = false;
const shellJournal: ShellJournal = {
  change: (chatId, operation) => shuttingDown ? Promise.resolve(undefined) : new Promise((resolve, reject) => {
    const request = ++shellSequence;
    shellRequests.set(request, (answer) => {
      if (answer.error) reject(new Error(answer.error));
      else resolve(answer.record);
    });
    process.parentPort.postMessage({ type: "shell:change", chatId, request, operation } satisfies ShellWorkerEvent);
  }),
  publish: (chatId, record) => { if (!shuttingDown) process.parentPort.postMessage({ type: "shell:update", chatId, record } satisfies ShellWorkerEvent); },
};

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const controller of active.values()) controller.abort();
  stopAllShells();
  await waitForShellCleanup();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());

process.parentPort.on("message", async ({ data, ports }: { ports: Electron.MessagePortMain[]; data: { id: string; type: string; body?: string; ids?: string[]; dismissedTodos?: string[] } | AttachmentAnswer | BrowserAnswer | { type: "child:answer"; request: number; result?: ChildResult; error?: string } | ShellAnswer }) => {
  if (data.type === "shell:answer" && "request" in data) {
    const answer = data as ShellAnswer;
    shellRequests.get(answer.request)?.(answer);
    shellRequests.delete(answer.request);
    return;
  }
  if (data.type === "child:answer" && "request" in data) {
    const answer = data as { request: number; result?: ChildResult; error?: string };
    childRequests.get(answer.request)?.(answer);
    childRequests.delete(answer.request);
    return;
  }
  if (data.type === "browser:answer") { browser.answer(data as BrowserAnswer); return; }
  if (data.type === "attachment") { const answer = data as AttachmentAnswer; asked.get(answer.request)?.(answer); asked.delete(answer.request); return; }
  if (fileUndo.handle(data)) return;
  if (data.type === "edit-plan" && "body" in data) {
    ports[0]?.postMessage(await editPendingPlan(JSON.parse(data.body ?? "{}")));
    return;
  }
  if (data.type === "token-estimate" && "body" in data) {
    const { target, reset } = JSON.parse(data.body ?? "{}") as { target: ContextTarget; reset: boolean };
    const key = contextModelKey(target);
    try {
      if (reset) {
        resetCalibration(key);
        clearContextAnchors(key);
      }
      const { ascii, nonAscii } = learnedCalibration(key) ?? {};
      ports[0]?.postMessage({ ascii, nonAscii });
    } catch {
      ports[0]?.postMessage({ error: "The token estimate could not be saved." });
    }
    return;
  }
  // These two carry no chat ID.
  if (data.type === "visible") { setVisibleChats((data as { ids?: string[] }).ids ?? []); return; }
  // The app is quitting: running commands are detached, so they are ended here before this process goes.
  if (data.type === "shutdown") return shutdown();
  if (shuttingDown) return;
  if (!("id" in data)) return;
  if (data.type === "dismiss-todos") { if (data.body) dismissLiveTodos(data.id, data.body); return; }
  if (data.type === "stop-approval") { await discardVolatileApproval(data.id); return; }
  if (data.type === "shell:stop" || data.type === "shell:delete") {
    if (data.type === "shell:delete") await shellSessions.delete(data.id);
    else await shellSessions.stop({ chatId: data.id }, data.body);
    ports[0]?.postMessage(true);
    return;
  }
  if (data.type === "child:abort") {
    if (data.body) abortChildAttempt(data.id, data.body);
    else abortChildren(data.id);
    return;
  }
  if (data.type === "cancel") { active.get(data.id)?.abort(); return; }
  // Voice input: the recording goes to the chosen speech-to-text model (src/harness/transcribe).
  if (data.type === "transcribe" && !active.has(data.id)) {
    const controller = new AbortController();
    active.set(data.id, controller);
    try {
      send({ id: data.id, type: "transcribed", text: await transcribeJob(data.body ?? "{}", (data as { audio?: unknown }).audio, controller.signal) });
    } catch (error) {
      send({ id: data.id, type: "error", message: controller.signal.aborted ? "Cancelled" : error instanceof Error ? error.message : "Speech to text failed" });
    } finally { active.delete(data.id); }
    return;
  }
  // A chat's name from its own model (src/harness/title); a failure is no name, and the chat keeps its first-message title.
  if (data.type === "title" && !active.has(data.id)) {
    const controller = new AbortController();
    active.set(data.id, controller);
    try {
      send({ id: data.id, type: "titled", title: await titleChat(JSON.parse(data.body ?? "{}"), controller.signal) });
    } catch {
      send({ id: data.id, type: "titled" });
    } finally { active.delete(data.id); }
    return;
  }
  if (data.type === "compact" && !active.has(data.id)) {
    const controller = new AbortController();
    active.set(data.id, controller);
    try {
      send({ id: data.id, type: "compacted", result: await compactChat(JSON.parse(data.body ?? "{}"), controller.signal) });
    } catch (error) {
      send({ id: data.id, type: "error", message: controller.signal.aborted ? "Cancelled" : error instanceof Error ? error.message : "Compaction failed" });
    } finally { active.delete(data.id); }
    return;
  }
  if (data.type !== "chat" || active.has(data.id)) return;
  const controller = new AbortController();
  active.set(data.id, controller);
  return browser.run(data.id, async () => {
    try {
      const body = JSON.parse(data.body ?? "{}");
      if (body.resetContextAnchor === true) invalidateContext(body.id);
      const request = new Request("http://localhost/api/chat", { method: "POST", body: JSON.stringify(body), signal: controller.signal });
      // A chat with no model from a connected runtime is refused by validate(), with what to do.
      // An interrupted text reply goes on in place (src/harness/resume); everything else answers anew.
      const approvals = ports[0] ? approvalStore(ports[0]) : undefined;
      const children = typeof body.id === "string" ? childStore : undefined;
      const respond = usesAgent(body) ? agentResponse : chatResponse;
      const response = body.resume ? await resumeResponse(request) : await respond(request, data.dismissedTodos, approvals, children, shellJournal);
      send({ id: data.id, type: "headers", status: response.status, headers: Object.fromEntries(response.headers) });
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      if (reader) while (true) {
        const part = await reader.read();
        if (part.done) break;
        send({ id: data.id, type: "chunk", chunk: decoder.decode(part.value, { stream: true }) });
      }
      const last = decoder.decode();
      if (last) send({ id: data.id, type: "chunk", chunk: last });
      send({ id: data.id, type: "done" });
    } catch (error) {
      send({ id: data.id, type: "error", message: controller.signal.aborted ? "Cancelled" : error instanceof Error ? error.message : "Chat failed" });
    } finally { ports[0]?.close(); active.delete(data.id); }
  });
});

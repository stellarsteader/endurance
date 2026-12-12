"use client";

import { motion, useReducedMotion } from "motion/react";
import { mergeShellRecords, type ShellView } from "@/lib/shell-session";
import type { ChildView } from "@/lib/children";

import { abilitiesOf } from "@/model-server/abilities";
import { PromptInputProvider } from "@/components/ai-elements/prompt-input";
import { Button } from "@/components/ui/button";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Tabs } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { hasPendingApproval, messageText } from "@/lib/derive";
import { pendingApprovalOf } from "@/lib/approval-checkpoint";
import { approvalExpired, declineApprovals, settleResumed, skippedNote, unansweredApprovals } from "@/lib/interrupted";
import { resolveEffort, thinkingControl } from "@/lib/thinking-switch";
import { currentGeneral, currentSettings, currentWorkspace, hasMessages, useStore, type Project, type Thread, type WorkspaceTab } from "@/lib/store";
import { showChat } from "@/lib/visible-chats";
import type { AppUIMessage, Approval, ChatChoice, Effort } from "@/lib/types";
import { todoState } from "@/lib/todos";
import { chatModelId, nextChoice } from "@/lib/chat-choice";
import { allowedBy, answeredNow, chatRules, grantedCommands, withRules } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { chatFetch, ipcMessage } from "@/lib/desktop";
import { readFailure } from "@/lib/failure";
import { getModel, MODELS, type ModelInfo } from "@/lib/models";
import { defaultEffort, effectiveCapabilities, modelPreferences, runtimeContext } from "@/features/model-settings/preferences";
import { childModel, readingModelFor, summaryModel, titleModel } from "@/features/model-settings/feature-models";
import { useChat } from "@ai-sdk/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses, type ChatTransport } from "ai";
import {
  Maximize2Icon,
  MessageCirclePlusIcon,
  Minimize2Icon,
  PanelRightIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { ReplyLinkScope } from "./reply-links";
import { Composer } from "./composer";
import { SessionContext, type QueuedMessage, type SessionValue } from "./session-context";
import { ChatTitleBar, TRAFFIC_LIGHTS_WIDTH, WindowControls, WorkspaceToggle } from "./title-bar";
import { ThreadView } from "./thread";
import { CHAT_MIN_WIDTH, WORKSPACE_MIN_WIDTH, WORKSPACE_HANDLE_WIDTH } from "@/lib/panel-layout";
import { PanelDrawer, usePanels } from "./panel-layout";
import { WorkspacePanel, WorkspaceTabList } from "./workspace-panel";

const CLOSE_CHAT_VIEW = "endurance:close-active-chat-view";

export function closeActiveChatView() {
  window.dispatchEvent(new Event(CLOSE_CHAT_VIEW));
}

/** The project a chat belongs to now, from the store as of the last render. */
function projectOf(threadId: string) {
  const projectId = currentWorkspace.threads.find((item) => item.id === threadId)?.projectId;
  return projectId ? currentWorkspace.projects.find((item) => item.id === projectId) : undefined;
}

/** The chat's model and the effort it runs with, as sent on each request. */
interface ChatRun {
  model: string;
  effort: Effort;
  approval: Approval;
  planFirst: boolean;
}
/** Each open chat's run as of its last render, read by its transport at send time. */
const chatRuns = new Map<string, ChatRun>();

/** The model that reads scanned pages for this chat, by name; the main process adds its connection. */
function readerFor(model: ModelInfo) {
  const reader = readingModelFor(model);
  if (!reader?.runtime || !reader.runtimeModelId) return undefined;
  return {
    connectionId: reader.connectionId ?? reader.runtime,
    runtimeModelId: reader.runtimeModelId,
    model: reader.id,
    modelName: reader.name,
    reasoningSupported: effectiveCapabilities(reader).includes("reasoning"),
    sampling: modelPreferences(reader).sampling,
    contextWindow: runtimeContext(reader).tokens,
  };
}

function modelRuntime(model: ModelInfo) {
  if (!model.runtime) return {};
  // The decorated model hides reasoning when thinking is off; the runtime still needs to be told.
  const raw = MODELS.find((item) => item.id === model.id) ?? model;
  const preferences = modelPreferences(raw);
  const capabilities = effectiveCapabilities(raw, preferences);
  return {
    // The main process looks up the connection's address, secrets and location from this ID.
    connectionId: raw.connectionId ?? model.runtime,
    runtime: model.runtime,
    runtimeModelId: model.runtimeModelId,
    reasoningSupported: capabilities.includes("reasoning"),
    visionSupported: capabilities.includes("vision"),
    modelName: model.name,
    thinkingSwitch: preferences.thinkingSwitch,
    sampling: preferences.sampling,
    replyReserve: preferences.replyReserve,
    compactionStart: preferences.compactionStart,
    contextWindow: runtimeContext(raw).tokens,
    // Ollama stores its window with the model; other runtimes take the person's window from here.
    contextLimit: raw.runtime && abilitiesOf(raw.runtime).contextStore === "runtime" ? undefined : preferences.contextLimit,
  };
}

function currentRuntime(run: ChatRun, project?: { id: string; name: string }) {
  const model = getModel(run.model);
  if (!model.runtime) return {};
  const chosen = summaryModel();
  const { auto, start, instructions } = currentGeneral.value.compaction;
  const childRuntime = (kind: "explore" | "work") => {
    const chosen = childModel(kind);
    if (!chosen) return;
    return {
      ...modelRuntime(chosen), model: chosen.id,
      thinking: modelPreferences(chosen).thinking !== false,
      effort: resolveEffort(thinkingControl(chosen), defaultEffort(chosen)),
      compaction: { auto, start, instructions },
    };
  };
  return {
    ...modelRuntime(model),
    compaction: { auto, start, instructions },
    childModels: { explore: childRuntime("explore"), work: childRuntime("work") },
    summaryModel: chosen && {
      ...modelRuntime(chosen),
      model: chosen.id,
      thinking: modelPreferences(chosen).thinking !== false,
      effort: resolveEffort(thinkingControl(chosen), defaultEffort(chosen)),
    },
    reader: readerFor(model),
    // The main process replaces this ID with the folder access it saved for the project.
    ...(project ? { projectId: project.id, projectName: project.name } : {}),
  };
}

/**
 * What a request says runs without asking (lib/permissions). In a project, the project's rules: Always allow answered
 * on the cards this request carries joins them, and is saved for the project's other chats too. A chat in no project
 * keeps to its own Always allow answers.
 */
function allowedFor(messages: AppUIMessage[], id: string, project: Project | undefined, save: (id: string, patch: (project: Project) => Partial<Project>) => Promise<void>) {
  if (!project) return allowedBy(chatRules(messages, id));
  const rules = project.alwaysAllowed ?? [];
  const added = answeredNow(messages, id, Date.now(), true).filter((rule) => rule.kind === "web");
  const next = withRules(rules, added);
  if (next.some((rule) => !rules.includes(rule)))
    save(project.id, (current) => ({ alwaysAllowed: withRules(current.alwaysAllowed ?? [], added) })).catch((error: unknown) =>
      toast.error("Couldn't save the Always allow rule", { description: `It holds for this reply only. ${error instanceof Error ? ipcMessage(error) : ""}`.trim() })
    );
  return allowedBy(next);
}

/** A chat's name from its first message, until the person or the model names it. */
function firstMessageTitle(messages: AppUIMessage[]) {
  const firstUser = messages.find((m) => m.role === "user");
  if (!firstUser) return undefined;
  const title = messageText(firstUser).replace(/\s+/g, " ").trim();
  return title.length > 42 ? `${title.slice(0, 42)}…` : title || "Untitled";
}

/** A generated name only replaces the automatic name from the first message. */
async function nameWithModel(threadId: string, messages: AppUIMessage[], update: (id: string, patch: Partial<Thread>) => void) {
  const run = chatRuns.get(threadId);
  const desktop = window.endurance;
  if (!desktop || !run) return;
  const chosen = titleModel();
  const model = getModel(chosen?.id ?? run.model);
  if (!model.runtime || !model.runtimeModelId) return;
  const effort = chosen ? resolveEffort(thinkingControl(model), defaultEffort(model)) : run.effort;
  const thinking = chosen ? modelPreferences(model).thinking !== false : false;
  const exchange = [messages.find((m) => m.role === "user"), messages.find((m) => m.role === "assistant")].filter((m): m is AppUIMessage => Boolean(m));
  const title = await desktop.titleChat(JSON.stringify({ ...run, ...modelRuntime(model), id: threadId, messages: exchange, model: model.id, effort, thinking })).catch(() => undefined);
  const now = currentWorkspace.threads.find((item) => item.id === threadId)?.title;
  if (title && (now === firstMessageTitle(messages) || now === "New chat")) update(threadId, { title });
}

interface CoreOptions {
  thread: Thread;
  active: boolean;
  ephemeral?: boolean;
  parentId?: string;
  extraBody?: Record<string, unknown>;
  workspaceTab: WorkspaceTab;
  openWorkspace: SessionValue["openWorkspace"];
  focus: string | undefined;
  agentId: string | undefined;
  openAgent: (id: string | null) => void;
  openSideChat: () => void;
}

function useSessionCore({
  thread,
  active,
  ephemeral = false,
  parentId,
  extraBody,
  workspaceTab,
  openWorkspace,
  focus,
  agentId,
  openAgent,
  openSideChat,
}: CoreOptions) {
  const { updateThread, registerChatSession, setStatus, projects, settings, setSettings, chooseForChat, refreshModels, general, updateProject } = useStore();
  // Read when a reply ends; the chat's callbacks are made once, so they look here for the current values.
  const latestRef = useRef({ title: thread.title, temporary: thread.temporary, active, general, updateThread });
  useEffect(() => {
    latestRef.current = { title: thread.title, temporary: thread.temporary, active, general, updateThread };
  });
  const project = ephemeral ? undefined : projects.find((item) => item.id === thread.projectId);
  // A side chat is not in the store, so it keeps its choice here; it starts from its parent's.
  const [sideChoice, setSideChoice] = useState<ChatChoice | undefined>(thread.choice);
  const choice = ephemeral ? sideChoice : thread.choice;
  const [transport] = useState<ChatTransport<AppUIMessage>>(() => {
    const http = new DefaultChatTransport<AppUIMessage>({
      api: "/api/chat",
      fetch: chatFetch,
      // Read at send time: the chat may have been moved into or out of a project since this was created.
      prepareSendMessagesRequest: ({ messages, id, body, trigger, messageId }) => {
        const run = chatRuns.get(id) ?? { model: currentSettings.value?.model ?? "", effort: "high", approval: currentSettings.value?.defaultApproval ?? "ask", planFirst: false };
        const project = ephemeral ? undefined : projectOf(id);
        const allowed = allowedFor(messages, id, project, updateProject);
        return { body: { ...currentSettings.value, ...extraBody, ...body, id, messages, approvalEphemeral: ephemeral || thread.temporary, resetContextAnchor: trigger === "regenerate-message" || Boolean(messageId && messages.at(-1)?.role === "user"), allowed, ...run, ...currentRuntime(run, project) } };
      },
    });
    if (ephemeral) return http;
    return {
      resumeStreamIsReplay: http.resumeStreamIsReplay,
      reconnectToStream: (request) => http.reconnectToStream(request),
      sendMessages: (request) => {
        const { chatId, messages } = request;
        // Publish the first send before the composer clears its draft and navigation can prune the chat.
        if (messages.length) updateThread(chatId, (thread) => hasMessages(thread) ? undefined : { messages });
        return http.sendMessages(request);
      },
    };
  });

  const chat = useChat<AppUIMessage>({
    id: thread.id,
    messages: thread.messages,
    transport,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onData: (part) => {
      if (part.type === "data-status")
        setWaitStatus(
          part.data.state === "loading"
            ? "Loading the model"
            : part.data.state === "waiting"
              ? `Waiting for ${part.data.model} to finish`
              : `Reading ${part.data.file}${part.data.total > 1 ? ` · ${Math.min(part.data.done + 1, part.data.total)} of ${part.data.total}` : ""}`
        );
      // Told once per pair while the app runs, so it shows for a chat in the background too.
      if (part.type === "data-swap")
        toast(`${part.data.models[0]} and ${part.data.models[1]} don't fit in memory together.`, {
          description: "Ollama unloads one to run the other, so each switch loads a model again.",
        });
      // A refused request taught a window: the runtime was asked again, so the model list reads it again too.
      if (part.type === "data-fit") refreshModels();
      // The runtime loaded the model at a window the list did not have: that connection is read again.
      if (part.type === "data-window") {
        const run = chatRuns.get(thread.id);
        refreshModels(run ? getModel(run.model).connectionId : undefined);
      }
      if (part.type === "data-toast" && active) {
        if (part.data.tone === "success") toast.success(part.data.message);
        else toast(part.data.message);
      }
    },
    onError: (error) => {
      const now = latestRef.current;
      if (!now.active && !ephemeral) toast.error(`“${now.title}” failed`, { description: error.message });
    },
    onFinish: ({ message, messages, isAbort, isDisconnect, isError }) => {
      const now = latestRef.current;
      const failed = isDisconnect || isError;
      // A reply that did not finish says how it ended, so it can be continued honestly (lib/interrupted).
      if (message.role === "assistant" && (isAbort || failed)) {
        const interrupted = isAbort ? "stopped" : "error";
        chat.setMessages((current) =>
          current.map((item) => (item.id === message.id ? { ...item, metadata: { ...item.metadata, interrupted } } : item))
        );
      }
      // A reply continued in place finished: it reads as one whole reply again (lib/interrupted).
      if (message.role === "assistant" && !isAbort && !failed && message.metadata?.interrupted)
        chat.setMessages((current) => current.map((item) => (item.id === message.id ? settleResumed(item) : item)));
      if (ephemeral || isAbort) return;
      if (hasPendingApproval(messages)) now.updateThread(thread.id, { messages });
      const reviewProject = projectOf(thread.id);
      const grants = reviewProject && grantedCommands(messages, thread.id, reviewProject.id);
      if (reviewProject && grants?.length)
        void updateProject(reviewProject.id, (current) => ({ alwaysAllowed: withRules(current.alwaysAllowed ?? [], grants) })).catch(() => toast.error("Could not save the Always allow rule."));
      // A reply that paused on a plan, a command or a question waits for the person rather than finishing.
      const waiting = !failed && hasPendingApproval(messages);
      if (!now.active && !failed && !waiting) toast.success(`“${now.title}” finished`);
      const kind = failed ? "notifyFailed" : waiting ? "notifyWaiting" : "notifyFinished";
      if (now.general[kind])
        window.endurance?.notify({
          chatId: thread.id,
          title: failed ? "Response failed" : waiting ? "Action required" : "Response complete",
          body: now.title,
          sound: now.general.notifySound,
          approvalId: waiting ? pendingApprovalOf(messages)?.part.approval.id : undefined,
        });
      // The first finished reply can give the chat its name.
      if (!failed && !waiting && now.general.chatTitles === "model" && !now.temporary && messages.filter((m) => m.role === "assistant").length === 1)
        void nameWithModel(thread.id, messages, now.updateThread);
    },
  });

  useEffect(() => (active ? showChat(thread.id) : undefined), [active, thread.id]);

  const runtime = useAISDKRuntime(chat, { joinStrategy: "none" });

  const busy = chat.status === "submitted" || chat.status === "streaming";
  // An approval the worker no longer holds (the app restarted, or it waited too long) can't be answered: the chat isn't waiting.
  const lastMessage = chat.messages.at(-1);
  const pendingApproval = hasPendingApproval(chat.messages) && !(lastMessage && approvalExpired(lastMessage));
  useEffect(() => {
    const desktop = window.endurance;
    if (!desktop || busy || !pendingApproval) return;
    let checking = false;
    const answer = async () => {
      if (checking) return;
      checking = true;
      try {
        const action = await desktop.takeApprovalAction(thread.id);
        const current = pendingApprovalOf(chat.messages);
        if (action && current?.part.approval.id === action.approvalId)
          await chat.addToolApprovalResponse({ id: action.approvalId, approved: action.approved, reason: action.approved ? "once" : "User denied" });
      } finally {
        checking = false;
      }
    };
    void answer().catch(() => {});
    return desktop.onOpenChat((id) => { if (id === thread.id) void answer().catch(() => {}); });
  }, [busy, chat, pendingApproval, thread.id]);
  // Shown while the reply waits on the model loading or a document being read; it ends with the reply.
  const [waitStatus, setWaitStatus] = useState<string>();
  if (waitStatus && !busy) setWaitStatus(undefined);

  const model = getModel(chatModelId({ choice, messages: chat.messages }, settings.model));
  // The effort chosen in this chat, else the model's default, fitted to what the model can take.
  const effort = resolveEffort(thinkingControl(model), choice?.effort ?? defaultEffort(model));
  // The chat's own approval mode; until its first message goes out, the default for new chats.
  const approval = choice?.approval ?? settings.defaultApproval;
  const planFirst = choice?.planFirst === true;
  useEffect(() => {
    chatRuns.set(thread.id, { model: model.id, effort, approval, planFirst });
  }, [thread.id, model.id, effort, approval, planFirst]);
  useEffect(() => () => void chatRuns.delete(thread.id), [thread.id]);
  const choose = useCallback(
    (patch: ChatChoice) => {
      if (!ephemeral) return chooseForChat(thread.id, patch);
      setSideChoice((current) => nextChoice(current ?? { model: model.id }, patch));
      if (patch.model) setSettings({ model: patch.model });
    },
    [ephemeral, chooseForChat, thread.id, model.id, setSettings]
  );

  /**
   * /compact. A runtime model summarizes everything before the latest turn in the chat worker; the summary is
   * stored on the conversation like an automatic one, so later requests send it instead of those messages.
   * `keep` is what the person wrote after /compact for the summary to keep, sent to the harness as `focus`.
   */
  const compacting = useRef(false);
  const waitForSendAfterCompaction = useRef(false);
  const compact = useCallback(async (keep?: string) => {
    if (!model.runtime) return void toast("Choose a model first.");
    const desktop = window.endurance;
    if (!desktop) return void toast.error("Compaction needs the desktop app.");
    if (busy || pendingApproval) return void toast("Compact after the current reply finishes.");
    if (compacting.current) return;
    compacting.current = true;
    const messages = chat.messages;
    const id = toast.loading("Compacting conversation…");
    try {
      const result = await desktop.compactChat(
        JSON.stringify({ model: model.id, id: thread.id, messages, effort, ...currentRuntime({ model: model.id, effort, approval, planFirst }, project), ...(keep?.trim() ? { focus: keep.trim() } : {}) })
      );
      if ("skipped" in result) {
        toast(result.skipped === "short" ? "Nothing to compact yet" : "Couldn't compact", {
          id,
          description:
            result.skipped === "short"
              ? "There are fewer than three messages since the last summary, or only the latest turn."
              : "The model's summary was unusable, so the conversation was left as it was.",
        });
        return;
      }
      const { data } = result;
      let stored = false;
      chat.setMessages((current) => {
        // The conversation changed meanwhile (cleared or edited): the summary no longer matches it.
        if (!current.some((message) => message.id === data.upTo)) return current;
        const at = current.findLastIndex((message) => message.role === "assistant");
        if (at < 0) return current;
        stored = true;
        return current.map((message, index) =>
          index === at ? { ...message, metadata: { ...message.metadata, contextCount: undefined }, parts: [...message.parts, { type: "data-compaction", id: `compaction-${data.upTo}`, data }] } : message
        );
      });
      if (!stored) return void toast("Conversation changed while compacting", { id, description: "Nothing was stored. Try /compact again." });
      if (chat.error && readFailure(chat.error.message).kind === "compactRequired") {
        waitForSendAfterCompaction.current = true;
        chat.clearError();
      }
      const tokens = (n: number) => `~${n.toLocaleString()}`;
      toast.success("Conversation compacted", {
        id,
        description: `Summarized ${data.compacted} earlier ${data.compacted === 1 ? "message" : "messages"} · estimated ${tokens(data.before)} → ${tokens(data.after)} tokens`,
      });
    } catch (error) {
      toast.error("Couldn't compact", { id, description: error instanceof Error ? ipcMessage(error) : String(error) });
    } finally {
      compacting.current = false;
    }
  }, [busy, pendingApproval, chat, thread.id, project, model.runtime, model.id, effort, approval, planFirst]);
  const [childState, setChildState] = useState<ChildView>();
  const sendingUser = useRef(false);
  useEffect(() => {
    const desktop = window.endurance;
    if (!desktop) return;
    let received = false;
    const remove = desktop.onChildChanged(({ chatId, view }) => {
      if (chatId !== thread.id) return;
      received = true;
      setChildState(view);
    });
    void desktop.childView(thread.id, ephemeral || thread.temporary).then((view) => {
      if (!received) setChildState(view);
    }).catch(() => {});
    return () => { received = true; remove(); };
  }, [ephemeral, thread.id, thread.temporary]);

  const [shells, setShells] = useState<ShellView[]>([]);
  useEffect(() => {
    const desktop = window.endurance;
    if (!desktop) return;
    let disposed = false;
    const remove = desktop.onShellUpdate(({ chatId, record }) => {
      if (chatId === thread.id) setShells((current) => mergeShellRecords(current, [record]));
    });
    void desktop.shellView(thread.id, ephemeral || thread.temporary).then((records) => {
      if (!disposed) setShells((current) => mergeShellRecords(records, current));
    }).catch(() => {});
    return () => { disposed = true; remove(); };
  }, [ephemeral, thread.id, thread.temporary]);
  const stopShell = useCallback(async (id: string) => {
    try { await window.endurance?.stopShell(thread.id, id); }
    catch { toast.error("Could not stop the command."); }
  }, [thread.id]);

  const stopChildren = useCallback(async (id?: string) => {
    const request = chat.messages.findLast((message) => message.role === "user")?.id ?? "";
    try {
      await window.endurance?.stopChildren(thread.id, request, id);
    } catch {
      toast.error("Could not stop the subagent.");
    }
  }, [chat.messages, thread.id]);

  const [queue, setQueue] = useState<QueuedMessage[]>([]);

  const send = useCallback<SessionValue["send"]>(
    (message, overrides) => {
      waitForSendAfterCompaction.current = false;
      // A chat keeps the mode it sends in: a later change of the default reaches only new chats.
      if (!choice?.approval) choose({ approval });
      sendingUser.current = true;
      void chat.sendMessage(
        { text: message.text, files: message.files },
        overrides ? { body: overrides } : undefined
      ).finally(() => { sendingUser.current = false; });
    },
    [chat, choice?.approval, approval, choose]
  );

  const enqueue = useCallback<SessionValue["enqueue"]>((message, front) => {
    // A message sent now goes before queued messages.
    const item = { ...message, id: nanoid(8), ...(front ? { steer: true } : {}) };
    setQueue((q) => (front ? [item, ...q] : [...q, item]));
    if (!front) toast("Message queued", { description: "It will send when the current run finishes." });
  }, []);

  const removeQueued = useCallback((id: string) => setQueue((q) => q.filter((m) => m.id !== id)), []);

  const moveQueued = useCallback((id: string, dir: -1 | 1) => {
    setQueue((q) => {
      const i = q.findIndex((m) => m.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= q.length) return q;
      const next = [...q];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }, []);

  const sendNow = useCallback(
    (id: string) => {
      waitForSendAfterCompaction.current = false;
      setQueue((q) => {
        const item = q.find((m) => m.id === id);
        return item ? [{ ...item, steer: true }, ...q.filter((m) => m.id !== id)] : q;
      });
      if (busy) chat.stop();
    },
    [busy, chat]
  );

  useEffect(() => {
    if (busy || queue.length === 0 || waitForSendAfterCompaction.current) return;
    const [next, ...rest] = queue;
    // A queued message waits for an approval to be answered and does not go out after a failure; one sent now does.
    if ((pendingApproval || chat.status === "error") && !next.steer) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setQueue(rest);
    sendingUser.current = true;
    if (!pendingApproval) {
      void chat.sendMessage({ text: next.text, files: next.files }).finally(() => { sendingUser.current = false; });
      return;
    }
    // Sent past an approval: the card is closed as not run, and the model is told what was left unanswered.
    const skipped = unansweredApprovals(chat.messages);
    chat.setMessages((current) => current.map((message, index) => (index === current.length - 1 ? declineApprovals(message) : message)));
    void chat.sendMessage({ text: next.text, files: next.files, metadata: { note: skippedNote(skipped) } }).finally(() => { sendingUser.current = false; });
  }, [busy, pendingApproval, chat, queue]);

  useEffect(() => {
    if (!childState?.ready || busy || pendingApproval || queue.length || sendingUser.current || chat.status === "error" ||
        compacting.current || waitForSendAfterCompaction.current || !model.runtime) return;
    const id = crypto.randomUUID();
    void chat.sendMessage({ id, role: "assistant", parts: [] }, { body: { childContinuation: id } });
  }, [busy, chat, childState?.ready, model.runtime, pendingApproval, queue.length]);

  // A chat is as recent as its last model request. Opening it, or saving what it already holds, leaves its place.
  useEffect(() => {
    if (ephemeral || !busy) return;
    updateThread(thread.id, { updatedAt: Date.now() });
  }, [ephemeral, busy, thread.id, updateThread]);

  const latestSave = useRef<(() => void) | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    latestSave.current?.();
  }, []);
  useLayoutEffect(() => registerChatSession(thread.id, { flush: flushSave, parentId }), [thread.id, flushSave, parentId, registerChatSession]);
  const messages = chat.messages;
  useLayoutEffect(() => {
    if (ephemeral) return;
    latestSave.current = () => updateThread(thread.id, (current) => {
      const title = !current.temporary && (current.title === "New chat" || current.title === "Temporary chat") ? firstMessageTitle(messages) : undefined;
      if (messages === current.messages && !title) return;
      return { messages, ...(title ? { title } : {}) };
    });
    saveTimer.current ??= setTimeout(flushSave, busy ? 900 : 50);
  }, [ephemeral, messages, busy, thread.id, updateThread, flushSave]);

  useLayoutEffect(() => {
    setStatus(
      thread.id,
      busy ? "streaming" : pendingApproval ? "awaiting" : chat.status === "error" ? "error" : "idle"
    );
  }, [busy, pendingApproval, chat.status, thread.id, setStatus]);

  const value = useMemo<SessionValue>(
    () => ({
      thread,
      chat,
      busy,
      pendingApproval,
      children: childState?.children,
      shells,
      stopShell,
      stopChildren,
      childrenActive: childState?.active ?? false,
      todos: todoState(chat.messages),
      queue,
      enqueue,
      removeQueued,
      sendNow,
      moveQueued,
      send,
      compact,
      workspaceTab,
      openWorkspace,
      focus,
      agentId,
      openAgent,
      openSideChat,
      isSide: ephemeral,
      active,
      waitStatus,
      model,
      effort,
      approval,
      planFirst,
      choose,
    }),
    [thread, chat, busy, pendingApproval, childState, stopChildren, shells, stopShell, queue, enqueue, removeQueued, sendNow, moveQueued, send, compact, workspaceTab, openWorkspace, focus, agentId, openAgent, openSideChat, ephemeral, active, waitStatus, model, effort, approval, planFirst, choose]
  );

  return { value, runtime };
}

function SessionProviders({ value, runtime, children }: ReturnType<typeof useSessionCore> & { children: ReactNode }) {
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <SessionContext.Provider value={value}>
        {/* A side chat is temporary, so only a chat in the list keeps a draft. */}
        <PromptInputProvider draftKey={value.isSide ? undefined : value.thread.id}><ReplyLinkScope>{children}</ReplyLinkScope></PromptInputProvider>
      </SessionContext.Provider>
    </AssistantRuntimeProvider>
  );
}

function SideChatEmpty() {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-2 text-center">
      <MessageCirclePlusIcon className="size-7 text-muted-foreground" />
      <div className="font-medium text-sm">Side chat</div>
      <p className="max-w-64 text-muted-foreground text-xs">
        Ask a quick question without derailing the main conversation. Side chats are temporary and disappear when you
        close the app.
      </p>
    </div>
  );
}

interface SideChatInfo {
  id: string;
  title: string;
}

function SideChat({
  info,
  parent,
  active,
  host,
  ...shared
}: {
  info: SideChatInfo;
  parent: Thread;
  active: boolean;
  host: HTMLDivElement | null;
} & Pick<CoreOptions, "workspaceTab" | "openWorkspace" | "focus" | "agentId" | "openAgent" | "openSideChat">) {
  const { settings } = useStore();
  const [thread] = useState<Thread>(() => ({
    id: info.id,
    title: info.title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    temporary: true,
    messages: [],
    // Starts on the parent chat's model, effort and approval mode.
    choice: {
      model: chatModelId(parent, settings.model),
      ...(parent.choice?.effort ? { effort: parent.choice.effort } : {}),
      approval: parent.choice?.approval ?? settings.defaultApproval,
      ...(parent.choice?.planFirst ? { planFirst: true } : {}),
    },
  }));
  const core = useSessionCore({
    ...shared,
    thread,
    active,
    ephemeral: true,
    parentId: parent.id,
    extraBody: { side: true, parentTitle: parent.title },
  });

  return (
    <SessionProviders {...core}>
      {active && host && createPortal(
        <div className="flex h-full min-h-0 flex-col" data-drop-zone="side">
          <ThreadView compact empty={<SideChatEmpty />} />
          <Composer />
        </div>,
        host
      )}
    </SessionProviders>
  );
}

function FadingTabRow({ children }: { children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const update = () => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((current) => (current.left === left && current.right === right ? current : { left, right }));
  };

  useEffect(() => {
    update();
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="relative min-w-0 flex-1">
      <div
        className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onScroll={update}
        ref={scroller}
      >
        {children}
      </div>
      <div
        className={cn(
          "pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-background to-transparent transition-opacity",
          edges.left ? "opacity-100" : "opacity-0"
        )}
      />
      <div
        className={cn(
          "pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-background to-transparent transition-opacity",
          edges.right ? "opacity-100" : "opacity-0"
        )}
      />
    </div>
  );
}

function PanelTab({
  active,
  icon,
  label,
  onSelect,
  onClose,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onSelect: () => void;
  onClose?: () => void;
}) {
  const tab = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) tab.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [active]);
  return (
    <div
      className={cn(
        "group/tab flex h-7 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2 text-[13px] leading-[1.4] whitespace-nowrap transition-colors",
        active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      )}
      data-active-tab={active}
      ref={tab}
      title={label}
    >
      <button className="flex items-center gap-1.5" onClick={onSelect} type="button">
        <span className="shrink-0">{icon}</span>
        <span>{label}</span>
      </button>
      {onClose ? (
        <button
          aria-label={`Close ${label}`}
          className={cn(
            "flex size-5 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-foreground/10 hover:text-foreground",
            !active && "pointer-events-none opacity-0 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100"
          )}
          onClick={onClose}
          type="button"
        >
          <XIcon className="size-3.5" />
        </button>
      ) : (
        <span className="w-1" />
      )}
    </div>
  );
}

function HeaderButton({
  label,
  onClick,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label}
            aria-pressed={pressed}
            className={cn(
              "size-7 text-muted-foreground [&_svg]:size-[15px]",
              pressed && "bg-muted text-foreground hover:bg-muted"
            )}
            onClick={onClick}
            size="icon-sm"
            variant="ghost"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function ChatSession({ thread, active }: { thread: Thread; active: boolean }) {
  const { workspaceDocked, sidebarDocked, drawer, changePanel, expanded, setExpanded } = usePanels();
  const workspaceOpen = workspaceDocked || (active && drawer === "workspace");
  const [workspaceWidth, setWorkspaceWidth] = useState(WORKSPACE_MIN_WIDTH);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("agents");
  const [focus, setFocus] = useState<string | undefined>();
  const [agentId, setAgentId] = useState<string | undefined>();
  const [sideChats, setSideChats] = useState<SideChatInfo[]>([]);
  const [rightView, setRightView] = useState<string>("workspace");
  const [browserChatId, setBrowserChatId] = useState(thread.id);
  const [sideChatHost, setSideChatHost] = useState<HTMLDivElement | null>(null);
  const sideBrowserIds = useRef(new Set<string>());

  useEffect(() => {
    const ids = sideBrowserIds.current;
    return () => { for (const id of ids) window.enduranceBrowser?.closeChat(id); };
  }, []);

  const openWorkspace = useCallback(
    (tab: WorkspaceTab, target?: string) => {
      setWorkspaceTab(tab);
      setFocus(target);
      setRightView("workspace");
      changePanel("workspace", true);
      if (tab === "browser" && target) setBrowserChatId(target);
      else if (target) {
        setTimeout(() => document.getElementById(`agent-${target}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
      }
    },
    [changePanel]
  );

  useEffect(() => {
    if (!active) return;
    return window.endurance?.onAgentBrowserNavigation(({ id, kind }) => {
      if (kind !== "new" && kind !== "navigate") return;
      if (id !== thread.id && !sideBrowserIds.current.has(id)) return;
      setBrowserChatId(id);
      openWorkspace("browser");
    });
  }, [active, openWorkspace, thread.id]);

  const openAgent = useCallback((id: string | null) => {
    setAgentId(id ?? undefined);
    if (!id) return;
    setWorkspaceTab("agents");
    setRightView("workspace");
    changePanel("workspace", true);
    setExpanded(false);
  }, [changePanel, setExpanded]);

  const openSideChat = useCallback(() => {
    const id = `side-${nanoid(8)}`;
    sideBrowserIds.current.add(id);
    setSideChats((list) => [...list, { id, title: list.length ? `Side chat ${list.length + 1}` : "Side chat" }]);
    setRightView(id);
    changePanel("workspace", true);
  }, [changePanel]);

  const closeSideChat = useCallback((id: string) => {
    window.enduranceBrowser?.closeChat(id);
    sideBrowserIds.current.delete(id);
    if (browserChatId === id) setBrowserChatId(thread.id);
    const remaining = sideChats.filter((c) => c.id !== id);
    setSideChats(remaining);
    if (rightView === id) setRightView(remaining.at(-1)?.id ?? "workspace");
    if (remaining.length === 0) setExpanded(false);
  }, [browserChatId, rightView, sideChats, thread.id, setExpanded]);

  useEffect(() => {
    if (!active || !workspaceOpen) return;
    const close = () => {
      if (rightView === "workspace") changePanel("workspace", false);
      else closeSideChat(rightView);
    };
    window.addEventListener(CLOSE_CHAT_VIEW, close);
    return () => window.removeEventListener(CLOSE_CHAT_VIEW, close);
  }, [active, closeSideChat, rightView, changePanel, workspaceOpen]);

  const core = useSessionCore({ thread, active, workspaceTab, openWorkspace, focus, agentId, openAgent, openSideChat });
  const shared = { workspaceTab, openWorkspace, focus, agentId, openAgent, openSideChat };
  const reducedMotion = useReducedMotion();
  const blank = core.value.chat.messages.length === 0 && !core.value.chat.error;
  const showChat = !(workspaceDocked && expanded && active);

  const workspace = (
    <Tabs
      className="@container/ws flex h-full min-h-0 flex-col gap-0"
      onValueChange={(value) => {
        if (value === "off") return;
        openWorkspace(value as WorkspaceTab);
      }}
      value={rightView === "workspace" ? workspaceTab : "off"}
    >
      {/* The right inset matches the chat title bar's, so the workspace toggle stays put as the panel opens and closes. */}
      <header
        style={drawer === "workspace" && window.endurance?.platform === "darwin" ? {
          paddingLeft: `max(0.375rem, calc(100% - 100vw + ${TRAFFIC_LIGHTS_WIDTH}px + 1.5rem))`,
        } : undefined}
        className={cn(
          "flex h-10 shrink-0 items-center gap-1",
          !showChat && !sidebarDocked ? "px-3" : "pr-3 pl-1.5"
        )}
      >
        {!showChat && !sidebarDocked && <WindowControls />}
        <FadingTabRow>
          <div className="flex w-max items-center gap-1">
            <PanelTab
              active={rightView === "workspace"}
              icon={<PanelRightIcon className="size-3.5" />}
              label="Workspace"
              onSelect={() => setRightView("workspace")}
            />
            {sideChats.map((c) => (
              <PanelTab
                active={rightView === c.id}
                icon={<MessageCirclePlusIcon className="size-3.5" />}
                key={c.id}
                label={c.title}
                onClose={() => closeSideChat(c.id)}
                onSelect={() => setRightView(c.id)}
              />
            ))}
          </div>
        </FadingTabRow>
        <HeaderButton label="New side chat" onClick={openSideChat}>
          <PlusIcon />
        </HeaderButton>
        <div className="mx-0.5 h-4 w-px bg-border" />
        <HeaderButton label={expanded ? "Restore" : "Expand"} onClick={() => setExpanded(!expanded)} pressed={expanded}>
          {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
        </HeaderButton>
        <WorkspaceToggle />
      </header>
      <div className={cn("min-h-0 flex-1 pr-2 pb-2", !showChat && "pl-2")}>
        <div className="flex h-full flex-col overflow-hidden rounded-xl border bg-card">
          {rightView === "workspace" && (
            <div className="flex h-8 shrink-0 items-center border-b px-2">
              <WorkspaceTabList />
            </div>
          )}
          <div className={cn("min-h-0 flex-1", rightView !== "workspace" && "hidden")}>
            <WorkspacePanel browserChatId={browserChatId} />
          </div>
          <div className={cn("min-h-0 flex-1", rightView === "workspace" && "hidden")} ref={setSideChatHost} />
        </div>
      </div>
    </Tabs>
  );

  return (
    <SessionProviders {...core}>
      <div className={cn("h-full min-h-0 w-full", !active && "hidden")}>
        <ResizablePanelGroup className="h-full gap-0" orientation="horizontal">
          {showChat && (
            <ResizablePanel defaultSize="60%" id="chat" minSize={CHAT_MIN_WIDTH}>
              <div className="flex h-full flex-col overflow-hidden" data-drop-zone="main">
                <ChatTitleBar end={workspaceDocked ? undefined : <WorkspaceToggle />} showWindowControls={!sidebarDocked} thread={thread} />
                {blank ? (
                  <div className="flex min-h-0 flex-1 items-end justify-center px-6 pb-6">
                    <h1 className="text-center font-medium text-[24px] leading-[1.3]">What are we working on?</h1>
                  </div>
                ) : <ThreadView />}
                {/* Measured only when the chat stops being empty, so typing and resizing never animate. */}
                <motion.div layout="position" layoutDependency={blank} transition={{ duration: reducedMotion ? 0 : 0.2, ease: "easeOut" }}>
                  <Composer />
                </motion.div>
                {blank && <div className="flex-1" />}
              </div>
            </ResizablePanel>
          )}
          {workspaceDocked && (
            <>
              {showChat && <ResizableHandle style={{ width: WORKSPACE_HANDLE_WIDTH }} className="bg-transparent transition-colors hover:bg-border" />}
              <ResizablePanel defaultSize="40%" id="workspace" minSize={WORKSPACE_MIN_WIDTH} onResize={({ inPixels }) => { if (active && showChat && inPixels >= WORKSPACE_MIN_WIDTH) setWorkspaceWidth(inPixels); }}>
                {workspace}
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      </div>
      {active && <PanelDrawer side="workspace" width={workspaceWidth}>{workspace}</PanelDrawer>}
      {/* Keep the conversation and its draft mounted when the workspace is hidden. */}
      {sideChats.map((c) => (
        <SideChat active={active && workspaceOpen && rightView === c.id} host={sideChatHost} info={c} key={c.id} parent={thread} {...shared} />
      ))}
    </SessionProviders>
  );
}

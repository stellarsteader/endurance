import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { FolderIcon } from "lucide-react";
import { toast } from "sonner";
import { parseMarkdownIntoBlocks } from "streamdown";
import { markdownComponents } from "@/components/ai-elements/markdown-blocks";
import { mediaCategoryIcons } from "@/components/ai-elements/attachments";
import { usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { attachmentMediaType, chatAttachmentLimit } from "@/lib/attachments";
import { agentEdits } from "@/lib/derive";
import { ipcMessage } from "@/lib/desktop";
import { replyPathMentions, ReplyFileCache, type LinkedMention } from "@/lib/reply-paths";
import { useStore } from "@/lib/store";
import type { AppUIMessage } from "@/lib/types";
import type { ReplyFile } from "@/lib/workspace-api";
import { formatBytes } from "@/features/model-settings/download-progress";
import { useSession } from "./session-context";

type FileMap = Map<string, ReplyFile | undefined>;
const Scope = createContext<((paths: string[]) => Promise<FileMap>) | undefined>(undefined);

export function ReplyLinkScope({ children }: { children: ReactNode }) {
  const { thread, chat, children: agents } = useSession();
  const { projects, threads, flushHistory } = useStore();
  const project = projects.find((p) => p.id === thread.projectId);
  useLayoutEffect(() => {
    if (thread.temporary) window.enduranceWorkspace?.moveTemporaryChat(thread.id, thread.projectId);
  }, [thread.temporary, thread.id, thread.projectId]);
  const otherEdits = useMemo(() => threads.filter((other) => other.id !== thread.id && other.projectId === project?.id)
    .flatMap((other) => agentEdits(other.messages)), [threads, thread.id, project?.id]);
  const edits = [...otherEdits, ...agentEdits(chat.messages), ...(agents ?? []).flatMap((agent) =>
    [...(agent.past ?? []), agent].flatMap((run) => run.edits ?? []))];
  const revision = JSON.stringify([thread.id, project?.id, project?.access, edits.map((edit) => [edit.path, edit.time, edit.after])]);
  const [cache] = useState(() => new ReplyFileCache());
  const projectId = project?.id;
  const lookup = useMemo(() => {
    const api = window.enduranceWorkspace;
    if (!api || !projectId) return;
    let saved: Promise<void> | undefined;
    return async (paths: string[]) => {
      // Session assignments are normally saved after a debounce. Flush once per assignment before its first lookup.
      if (!thread.temporary) {
        saved ??= Promise.resolve().then(flushHistory).catch((error) => { saved = undefined; throw error; });
        await saved;
      }
      return api.resolveReplyFiles({ id: thread.id, projectId }, paths);
    };
  }, [projectId, thread.id, thread.temporary, flushHistory]);
  const resolve = useMemo(() => lookup && ((paths: string[]) => cache.resolve(revision, paths, lookup)), [cache, revision, lookup]);
  return <Scope.Provider value={resolve}>{children}</Scope.Provider>;
}

const PartLinks = createContext<{ mentions: LinkedMention[]; prefix: string } | null>(null);

export function useReplyMentions(message: AppUIMessage, streaming: boolean) {
  const resolve = useContext(Scope);
  const blocks = JSON.stringify(message.parts.map((part, index) => {
    if (part.type !== "text") return "";
    const live = streaming && (part.state === "streaming" || (part.state === undefined && index === message.parts.length - 1));
    return live ? parseMarkdownIntoBlocks(part.text).slice(0, -1).join("") : part.text;
  }));
  const mentions = useMemo(() => (JSON.parse(blocks) as string[]).map((text) =>
    replyPathMentions(text).map((mention) => ({ ...mention, original: text.slice(mention.start, mention.end) }))), [blocks]);
  const paths = JSON.stringify([...new Set(mentions.flat().map((mention) => mention.path))]);
  const [result, setResult] = useState<{ resolve: typeof resolve; files: FileMap }>();
  useEffect(() => {
    let active = true;
    if (resolve && paths !== "[]") void resolve(JSON.parse(paths)).then((files) => {
      if (active) setResult({ resolve, files });
    }).catch(() => {});
    return () => { active = false; };
  }, [paths, resolve]);
  return mentions.map((part) => part.map((mention) => ({ ...mention, file: resolve && result?.resolve === resolve ? result.files.get(mention.path) : undefined })));
}

export const ReplyPathProvider = PartLinks.Provider;
const report = (error: Error) => toast.error(ipcMessage(error));
function keyboardMenu(event: KeyboardEvent, show: () => void) {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  event.preventDefault();
  show();
}

function FileLink({ mention }: { mention: LinkedMention }) {
  const { thread } = useSession();
  const attachments = usePromptInputAttachments();
  const api = window.enduranceWorkspace;
  const [hover, setHover] = useState<{ initial: ReplyFile; current: ReplyFile }>();
  const hoverRequest = useRef(0);
  const [unavailable, setUnavailable] = useState<ReplyFile>();
  const initial = mention.file;
  if (!initial || unavailable === initial || !api || !thread.projectId) return <>{mention.original}</>;
  const chat = { id: thread.id, projectId: thread.projectId };
  async function refresh(request: number, previous: ReplyFile) {
    try {
      const entries = await api!.resolveReplyFiles(chat, [mention.path]);
      const current = entries[0]?.[1];
      if (hoverRequest.current !== request) return;
      if (current) setHover({ initial: previous, current });
      else setUnavailable(previous);
    } catch { if (hoverRequest.current === request) setHover(undefined); }
  }
  const menu = () => void api.fileLinkMenu(chat, mention.path).then((file) => {
    if (!file) return;
    const limit = chatAttachmentLimit(file.type, file.name, window.endurance?.platform);
    if (!limit || file.bytes.byteLength > limit) throw new Error("This file cannot be attached.");
    attachments.add([new File([file.bytes], file.name, { type: file.type })]);
  }).catch(report);
  const name = initial.path.split(/[\\/]/).pop() || initial.path;
  const written = mention.label?.replace(/(?::\d+(?::\d+)?|#L\d+)$/, "");
  const label = written && (written === mention.path || written === name || mention.path.endsWith("/" + written)) ? name : mention.label || name;
  const type = attachmentMediaType(name);
  const Icon = initial.directory ? FolderIcon : type?.startsWith("image/") ? mediaCategoryIcons.image : type ? mediaCategoryIcons.document : mediaCategoryIcons.unknown;
  const tip = hover?.initial === initial ? hover.current : undefined;
  return <Tooltip onOpenChange={(open) => {
    const request = ++hoverRequest.current;
    setHover(undefined);
    if (open) void refresh(request, initial);
  }}>
    <TooltipTrigger render={<button type="button" />} className="inline cursor-pointer text-left font-medium underline decoration-muted-foreground/50 underline-offset-2"
      onClick={() => void api.revealReplyFile(chat, mention.path).catch(report)}
      onContextMenu={(event) => { event.preventDefault(); menu(); }} onKeyDown={(event) => keyboardMenu(event, menu)}>
      <Icon aria-hidden className="mr-0.5 inline size-[1em] align-[calc((1cap-1em)/2)]" />{label}{mention.line && ` · L${mention.line}`}
    </TooltipTrigger>
    {tip && <TooltipContent className="break-all">{tip.path}{!tip.directory && ` · ${tip.size < 1024 ? `${tip.size} B` : formatBytes(tip.size)}`}</TooltipContent>}
  </Tooltip>;
}

export function ReplyWebLink({ href, children, ...props }: ComponentProps<"a">) {
  const { thread, openWorkspace } = useSession();
  const destination = href && URL.parse(href);
  if (!destination || !["http:", "https:"].includes(destination.protocol)) {
    // Only http(s) opens from a reply, so other destinations read as inline code instead of a dead link.
    return <code className={inlineCode} data-streamdown="inline-code">{children}</code>;
  }
  const url = destination.href;
  const inBrowser = () => {
    openWorkspace("browser", thread.id);
    void window.enduranceBrowser?.control(thread.id, "navigate", url).catch(report);
  };
  const menu = () => void window.enduranceWorkspace?.webLinkMenu(url).then((action) => { if (action === "browser") inBrowser(); }).catch(report);
  const middle = Math.ceil(url.length / 2);
  return <Tooltip>
    <TooltipTrigger render={<a {...props} href={url} rel="noopener noreferrer" target="_blank" />}
      onClick={(event) => {
        if (window.endurance?.platform === "darwin" ? event.metaKey : event.ctrlKey) { event.preventDefault(); inBrowser(); }
      }} onContextMenu={(event) => { event.preventDefault(); menu(); }} onKeyDown={(event) => keyboardMenu(event, menu)}>
      {children}
    </TooltipTrigger>
    <TooltipContent aria-label={url}><span className="flex min-w-0" dir="ltr"><span className="min-w-0 truncate">{url.slice(0, middle)}</span><span className="min-w-0 truncate text-left" dir="rtl"><bdi dir="ltr">{url.slice(middle)}</bdi></span></span></TooltipContent>
  </Tooltip>;
}

function ReplyAnchor({ href, children }: ComponentProps<"a">) {
  const part = useContext(PartLinks);
  if (part && href?.startsWith(part.prefix)) {
    const index = href.slice(part.prefix.length);
    const mention = /^\d+$/.test(index) && part.mentions[Number(index)];
    if (mention) return <FileLink mention={mention} />;
  }
  if (!href || !/^[a-z][\w+.-]*:/i.test(href)) return <>{children}</>;
  return <ReplyWebLink className="wrap-anywhere font-medium text-primary underline" href={href}>{children}</ReplyWebLink>;
}

const inlineCode = "rounded bg-muted px-1.5 py-0.5 font-mono text-sm";

/** A model often writes an address in backticks; an inline code that is only an http(s) address still opens. */
function ReplyInlineCode({ children }: ComponentProps<"code">) {
  const code = <code className={inlineCode} data-streamdown="inline-code">{children}</code>;
  const url = typeof children === "string" && !/\s/.test(children) ? URL.parse(children) : null;
  return url && ["http:", "https:"].includes(url.protocol) ? <ReplyWebLink href={url.href}>{code}</ReplyWebLink> : code;
}
export const replyMarkdownComponents = { ...markdownComponents, a: ReplyAnchor, inlineCode: ReplyInlineCode };

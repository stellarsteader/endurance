"use client";

import {
  Attachment,
  AttachmentInfo,
  AttachmentPreview,
  AttachmentRemove,
  Attachments,
} from "@/components/ai-elements/attachments";
import {
  PromptInput,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputScope,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
  usePromptInputController,
  usePromptInputDraft,
  type PromptInputMessage,
  type PromptInputProps,
} from "@/components/ai-elements/prompt-input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { FileUIPart } from "ai";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { draftFor, dropDraft } from "@/lib/drafts";
import { encodeQuestionAnswers, hasQuestionAnswer, QUESTION_ANSWER_LENGTH, questionPanelId, questionSet, questionShortcutIndex, type Question, type QuestionAnswer } from "@/lib/questions";
import { pendingApprovalOf } from "@/lib/approval-checkpoint";
import { ipcMessage } from "@/lib/desktop";
import { chatAttachmentLimit, MAX_DOCUMENT, attachmentUrl, claimedImageFormat, documentFormat, MAC_IMAGE_FORMATS } from "@/lib/attachments";
import { ImageError, prepareImage } from "@/lib/prepare-image";
import { declineApprovals, waitingQuestion } from "@/lib/interrupted";
import { NOT_BROWSING, recall, sentPrompts, type Recall } from "@/lib/prompt-recall";
import { useStore } from "@/lib/store";
import type { Approval } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  ArrowUpIcon,
  AtSignIcon,
  FileCodeIcon,
  GlobeIcon,
  ListChecksIcon,
  ImageIcon,
  ListOrderedIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderPlusIcon,
  FolderXIcon,
  XIcon,
  HandIcon,
  ListPlusIcon,
  MessageCirclePlusIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  MicIcon,
  MonitorIcon,
  PaperclipIcon,
  PlusIcon,
  SlashIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { ContextMeter } from "./context-meter";
import { SafeImage, useImageViewer } from "./image-viewer";
import { ModelPicker } from "./model-picker";
import { ComposerQueue } from "./composer-queue";
import { ServerNotice } from "./server-notice";
import { useSession } from "./session-context";
import { ModelEffortMenu, POPUP_GAP } from "./model-menu";
import { openMicrophoneSettings, RecordingBar, useVoiceRecording } from "./voice-recorder";

interface MenuItem {
  id: string;
  label: string;
  hint: string;
  icon: typeof SlashIcon;
  /** A command's optional argument, as the menu shows it after the name. */
  argument?: string;
}

/** The slash commands. /compact needs a model from a connected runtime. */
function slashCommands(runtime: boolean): MenuItem[] {
  return [
    { id: "side", label: "side", hint: "Start a side chat for this conversation", icon: MessageCirclePlusIcon },
    { id: "model", label: "model", hint: "Choose a different model", icon: SparklesIcon },
    { id: "internet", label: "internet", hint: "Toggle internet access", icon: GlobeIcon },
    ...(runtime ? [{ id: "compact", label: "compact", argument: "[what to keep]", hint: "Summarize turns before the latest one to free context", icon: ListOrderedIcon }] : []),
    { id: "clear", label: "clear", hint: "Clear this conversation", icon: Trash2Icon },
  ];
}

/** Windows runs commands without a sandbox, so every command asks outside Full access (needsApproval in src/harness/shell.ts). */
const unsandboxed = typeof window !== "undefined" && window.endurance?.platform === "win32";

/** What the agent asks first in each mode: going online (src/harness/agent.ts) and shell commands (needsApproval in src/harness/shell.ts). */
export const APPROVALS: { id: Approval; label: string; hint: string; icon: typeof HandIcon; danger?: boolean }[] = [
  { id: "ask", label: "Ask for approval", hint: "Asks before running a command or going online", icon: HandIcon },
  {
    id: "auto",
    label: "Approve for me",
    hint: unsandboxed ? "Goes online without asking. Asks before every command." : "Goes online and runs reads, tests and builds without asking. Asks before other commands.",
    icon: ShieldCheckIcon,
  },
  { id: "full", label: "Full access", hint: "Runs any command and goes online without asking", icon: ShieldAlertIcon, danger: true },
];

/** This chat's approval mode, kept with the chat; Internet Access stays app-wide. */
function PermissionsMenu() {
  const { settings, setSettings, threads, activeId, projects, openProjectSettings } = useStore();
  const { approval, planFirst, choose } = useSession();
  const current = APPROVALS.find((a) => a.id === approval) ?? APPROVALS[0];
  const project = projects.find((p) => p.id === threads.find((t) => t.id === activeId)?.projectId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <PromptInputButton
            aria-label={`Permissions: ${current.label}`}
            className={cn(
              "relative size-7 rounded-[8px] text-muted-foreground",
              current.danger && "text-orange-500 hover:text-orange-500 dark:text-orange-400"
            )}
            size="icon-sm"
            tooltip={`Permissions · ${current.label}${planFirst ? " · Plan first" : ""}`}
          >
            <current.icon className="size-4" />
            {settings.webSearch && (
              <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-sky-500 ring-2 ring-background" />
            )}
          </PromptInputButton>
        }
      />
      <DropdownMenuContent align="start" className="w-[min(27rem,var(--available-width))] p-1" side="top" sideOffset={POPUP_GAP}>
        <DropdownMenuRadioGroup
          onValueChange={(v) => choose({ approval: v as Approval })}
          value={approval}
        >
          {APPROVALS.map((a) => (
            <DropdownMenuRadioItem
              className="items-center gap-2 rounded-md py-1 px-2 text-[13px] font-normal leading-none"
              key={a.id}
              value={a.id}
            >
              <a.icon className={cn("size-4", a.danger ? "text-orange-500!" : "text-muted-foreground!")} />
              <span className="flex min-w-0 flex-col">
                <span className={cn("leading-4", a.danger ? "text-orange-500! dark:text-orange-400!" : "text-foreground!")}>
                  {a.label}
                </span>
                <span className={cn("text-[12px] leading-4", a.danger ? "text-orange-500/80!" : "text-muted-foreground!")}>
                  {a.hint}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {unsandboxed ? (
          <p className="px-2 pt-1 pb-1.5 text-[12px] leading-4 text-muted-foreground">
            Commands run without a sandbox on Windows and can change any file you can. Each one is asked about outside
            Full access. Edits change files only in Read &amp; write folders and aren&apos;t asked about. Web search needs
            Internet Access. Plans and questions always wait for you.
          </p>
        ) : (
          <p className="px-2 pt-1 pb-1.5 text-[12px] leading-4 text-muted-foreground">
            In every mode, files change only in Read &amp; write folders, and edits aren&apos;t asked about. Web search
            needs Internet Access, and a command that goes online is asked about each time outside Full access. Plans and
            questions always wait for you.
          </p>
        )}
        <DropdownMenuSeparator className="my-1" />
        {/* For this chat: the agent proposes a plan and waits for it to be approved before it changes anything. */}
        <DropdownMenuItem
          className="gap-2 rounded-md py-1 pr-2 pl-2 text-[13px] font-normal leading-none"
          closeOnClick={false}
          onClick={() => choose({ planFirst: !planFirst })}
        >
          <ListChecksIcon className="size-4 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="leading-4">Plan first</span>
            <span className="text-[12px] leading-4 text-muted-foreground">Proposes a plan and waits for you before changing anything</span>
          </span>
          <Toggle checked={planFirst} />
        </DropdownMenuItem>
        <DropdownMenuItem
          className="h-[26px] gap-2 rounded-md py-0 pr-2 pl-2 text-[13px] font-normal leading-none"
          closeOnClick={false}
          onClick={() => setSettings({ webSearch: !settings.webSearch })}
        >
          <GlobeIcon className="size-4 text-muted-foreground" />
          <span className="flex-1">Internet Access</span>
          <Toggle checked={settings.webSearch} />
        </DropdownMenuItem>
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem
          className="h-[26px] gap-2 rounded-md py-0 pr-2 pl-2 text-[13px] font-normal leading-none"
          disabled={!project}
          onClick={() => project && openProjectSettings(project.id)}
        >
          <Settings2Icon className="size-4 text-muted-foreground" />
          <span className="flex-1">Go to project settings</span>
          <span className="text-muted-foreground text-xs">{project ? project.name : "No project"}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Toggle({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors duration-200",
        checked ? "bg-sky-500" : "bg-foreground/15"
      )}
    >
      <span
        className={cn(
          "size-3 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.28)] transition-transform duration-200 ease-[cubic-bezier(.3,1.4,.6,1)]",
          checked ? "translate-x-3" : "translate-x-0"
        )}
      />
    </span>
  );
}

const MAX_MENTIONS = 30;

/**
 * Files from the thread's project folders for an @ mention, searched by the main process, which applies folder
 * access, ignored folders, .gitignore and secrets files. `notice` explains an empty list.
 */
function useMentionFiles(query: string | null, isSide: boolean, projectId?: string): { items: MenuItem[]; notice?: string; more?: boolean } {
  const { projects } = useStore();
  const project = isSide ? undefined : projects.find((p) => p.id === projectId);
  const folders = project?.access?.folders.length ?? 0;
  const api = typeof window === "undefined" ? undefined : window.enduranceWorkspace;
  const [found, setFound] = useState<{ key: string; files: string[]; more: boolean; error?: string } | null>(null);
  const id = project?.id;
  const key = id && query !== null ? `${id}\n${query}` : null;
  useEffect(() => {
    if (!key || !id || !api || !folders || query === null) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.mentionFiles(id, query).then(
        (result) => !cancelled && setFound({ key, files: result.files.slice(0, MAX_MENTIONS), more: result.more }),
        (error: Error) => !cancelled && setFound({ key, files: [], more: false, error: ipcMessage(error) })
      );
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, id, api, folders, query]);

  if (query === null) return { items: [] };
  const notice = (text: string) => ({ items: [], notice: text });
  if (isSide) return notice("Side chats have no project folders to mention.");
  if (!project) return notice("Add a project folder to mention files.");
  if (!api) return notice("File mentions need the desktop app.");
  if (!folders) return notice("Add a folder to this project to mention its files.");
  // Results for an earlier query stay up until the new ones arrive, so the list doesn't flicker.
  if (!found || !found.key.startsWith(`${id}\n`)) return notice("Searching project files…");
  if (found.error) return notice(found.error);
  const items = found.files.map((path) => ({ id: path, label: path, hint: "File", icon: FileCodeIcon }));
  if (!items.length) return notice(found.key === key && query ? `No project files match “${query}”.` : found.key === key ? "No files in this project's folders." : "Searching project files…");
  return { items, more: found.more };
}

const isImage = (file: { mediaType?: string }) => Boolean(file.mediaType?.startsWith("image/"));
/** HEIC and TIFF are converted when sent, but the window cannot draw them, so until then they show as files. */
const previewable = (file: { mediaType?: string; filename?: string }) => {
  const format = claimedImageFormat(file.mediaType ?? "", file.filename);
  return isImage(file) && !(format && MAC_IMAGE_FORMATS.has(format));
};

function AttachmentChips({ imageWarning = false }: { imageWarning?: boolean }) {
  const attachments = usePromptInputAttachments();
  const images = attachments.files.filter(previewable).map((file) => ({ id: file.id, url: file.url, name: file.filename }));
  const { open, viewer } = useImageViewer(images);
  if (attachments.files.length === 0) return null;
  return (
    <PromptInputHeader className="px-3 pt-3">
      <Attachments className="items-end" variant="inline">
        {attachments.files.map((file) =>
          previewable(file) ? (
            <div className="flex flex-wrap items-center gap-2" key={file.id}><div className="group relative size-14 shrink-0">
              <button
                aria-label={`Preview ${file.filename ?? "image"}`}
                className="size-full cursor-zoom-in overflow-hidden rounded-[10px] bg-muted outline-none ring-1 ring-foreground/10 transition hover:ring-foreground/25 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => open(images.findIndex((image) => image.id === file.id))}
                type="button"
              >
                <SafeImage alt={file.filename ?? "Image"} className="size-full object-cover" src={file.url} />
              </button>
              <button
                aria-label={`Remove ${file.filename ?? "image"}`}
                className="-top-1.5 -right-1.5 absolute flex size-5 items-center justify-center rounded-full bg-foreground text-background opacity-0 shadow-sm outline-none ring-2 ring-background transition-opacity hover:bg-foreground/85 focus-visible:opacity-100 group-hover:opacity-100"
                onClick={() => attachments.remove(file.id)}
                type="button"
              >
                <XIcon className="size-3" strokeWidth={2.5} />
              </button>
            </div>{imageWarning && <span className="text-xs text-muted-foreground">This model can't see images. Add a description.</span>}</div>
          ) : (
            <div className="flex flex-wrap items-center gap-2" key={file.id}>
            <Attachment className="h-14 rounded-[10px] px-2.5" data={file} key={file.id} onRemove={() => attachments.remove(file.id)}>
              {isImage(file) ? (
                <div className="flex size-8 shrink-0 items-center justify-center rounded-[6px] bg-muted">
                  <ImageIcon className="size-4 text-muted-foreground" />
                </div>
              ) : (
                <AttachmentPreview className="size-8 rounded-[6px] bg-muted" />
              )}
              <AttachmentInfo className="max-w-40 text-[13px]" showMediaType />
              <AttachmentRemove />
            </Attachment>
            {imageWarning && (isImage(file) || claimedImageFormat(file.mediaType, file.filename)) && <span className="text-xs text-muted-foreground">This model can't see images. Add a description.</span>}
            </div>
          )
        )}
      </Attachments>
      {viewer}
    </PromptInputHeader>
  );
}

function AddMenu({ answering }: { answering: boolean }) {
  const attachments = usePromptInputAttachments();
  const { setInput, value } = usePromptInputController().textInput;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <PromptInputButton aria-label="Add" className="size-7 rounded-[8px]" tooltip={answering ? "Add files or screenshots" : "Add files, screenshots, context"}>
            <PlusIcon className="size-4" />
          </PromptInputButton>
        }
      />
      <DropdownMenuContent align="start" className="w-60 p-1" side="top" sideOffset={POPUP_GAP}>
        <DropdownMenuItem onClick={() => attachments.openFileDialog()}>
          <PaperclipIcon /> Upload files
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => attachments.openFileDialog()}>
          <ImageIcon /> Add images
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={async () => {
            try {
              const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
              const track = stream.getVideoTracks()[0];
              const video = document.createElement("video");
              video.srcObject = stream;
              await video.play();
              const canvas = document.createElement("canvas");
              canvas.width = video.videoWidth;
              canvas.height = video.videoHeight;
              canvas.getContext("2d")?.drawImage(video, 0, 0);
              track.stop();
              canvas.toBlob((blob) => {
                if (blob) attachments.add([new File([blob], "screenshot.png", { type: "image/png" })]);
              });
            } catch {
              toast("Screenshot cancelled");
            }
          }}
        >
          <MonitorIcon /> Take screenshot
        </DropdownMenuItem>
        {!answering && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setInput(`${value}${value && !value.endsWith(" ") ? " " : ""}@`)}>
            <AtSignIcon /> Mention a file
            <DropdownMenuShortcut>@</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setInput("/")}>
            <SlashIcon /> Run a command
            <DropdownMenuShortcut>/</DropdownMenuShortcut>
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Icons and labels line up with the trigger's: card inset (4) + row inset (8) = trigger inset (8) − alignOffset (−4).
 * The footer's 5px inset puts the card's 1px ring on the composer's left border.
 */
const projectRow =
  "h-[26px] gap-1.5 rounded-[8px] py-0 pl-2 text-[13px] font-normal leading-none [&>svg]:size-[15px]! [&>svg]:text-muted-foreground";

function ProjectSelector() {
  const { threads, activeId, projects, updateThread, openProjectSettings, openNewProject } = useStore();
  const thread = threads.find((t) => t.id === activeId);
  const project = projects.find((p) => p.id === thread?.projectId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            className="flex h-6 min-w-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] text-muted-foreground outline-none transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-popup-open:bg-muted/70 data-popup-open:text-foreground"
            type="button"
          />
        }
      >
        <FolderIcon className="size-[15px] shrink-0" />
        <span className="truncate">{project?.name ?? "No project"}</span>
        <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" alignOffset={-4} className="w-[13.75rem] p-1" side="top" sideOffset={POPUP_GAP}>
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2 pt-1.5 pb-0.5 text-[11px] font-normal">Project</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            onValueChange={(v) => thread && updateThread(thread.id, { projectId: v === "none" ? undefined : (v as string) })}
            value={project?.id ?? "none"}
          >
            {projects.map((p) => (
              <DropdownMenuRadioItem className={projectRow} key={p.id} value={p.id}>
                <FolderIcon />
                <span className="truncate">{p.name}</span>
              </DropdownMenuRadioItem>
            ))}
            <DropdownMenuRadioItem className={projectRow} value="none">
              <FolderXIcon />
              No project
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem className={projectRow} onClick={() => openNewProject(thread?.id ?? null)}>
          <FolderPlusIcon />
          New project…
        </DropdownMenuItem>
        {project && (
          <DropdownMenuItem className={projectRow} onClick={() => openProjectSettings(project.id)}>
            <Settings2Icon />
            Project settings…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The @ query being typed at the end of the input. Paths may hold any character but spaces and @. */
const MENTION = /(?:^|\s)@([^\s@]*)$/;

function useTriggerMenu(value: string, runtime: boolean, isSide: boolean, projectId?: string) {
  const mention = MENTION.exec(value)?.[1] ?? null;
  const files = useMentionFiles(mention, isSide, projectId);
  return useMemo(() => {
    // A command name being typed, or a command that takes an argument followed by it (/compact the API design).
    const slash = /^\/(\w*)(?:\s+([\s\S]*))?$/.exec(value);
    if (slash) {
      const q = slash[1].toLowerCase();
      const argument = slash[2];
      const items = slashCommands(runtime).filter((c) => (argument === undefined ? c.id.startsWith(q) : c.id === q && c.argument));
      if (argument === undefined || items.length > 0) return { kind: "slash" as const, query: q, argument: argument?.trim(), items };
    }
    if (mention !== null) return { kind: "mention" as const, query: mention, ...files };
    return null;
  }, [value, runtime, mention, files]);
}

async function prepareComposerFiles(files: FileUIPart[]) {
  // Images are made ready for the model first, and the chat keeps what was sent (src/lib/prepare-image).
  const desktop = window.endurance;
  const convert = desktop?.platform === "darwin" ? (bytes: Uint8Array) => desktop.convertImage(bytes) : undefined;
  const prepared = await Promise.all(
    files.map(async (file) => {
      if (!claimedImageFormat(file.mediaType, file.filename) && !file.mediaType.startsWith("image/")) return file;
      try {
        return await prepareImage(file, convert);
      } catch (error) {
        toast.error(error instanceof ImageError ? error.message : `Could not attach ${file.filename ?? "the image"}.`);
        throw error;
      }
    })
  );
  // Documents are kept once in the app's data folder; the message names them, so history stays small.
  return await Promise.all(
    prepared.map(async (file) => {
      if (!documentFormat(file.mediaType, file.filename) || !file.url.startsWith("blob:") || !window.endurance) return file;
      try {
        const data = await (await fetch(file.url)).arrayBuffer();
        const saved = await window.endurance.saveAttachment(file.filename ?? "Document", file.mediaType, data);
        return { ...file, url: attachmentUrl(saved.id) };
      } catch (error) {
        toast.error(error instanceof Error ? ipcMessage(error) : `Could not attach ${file.filename ?? "the document"}.`);
        throw error;
      }
    })
  );
}

function ComposerInput(props: PromptInputProps) {
  return (
    <PromptInput
        className="relative z-10 rounded-[16px] bg-background shadow-sm [&_[data-slot=input-group]]:rounded-[16px] [&_[data-slot=input-group]]:bg-background"
        globalDrop
        // Only images that can be made ready (HEIC and TIFF on macOS only) and the documents the chat worker reads can be
        // sent; anything else is refused here, by name.
        acceptFile={(file) => Boolean(chatAttachmentLimit(file.type, file.name, window.endurance?.platform))}
        keepBlob={(file) => Boolean(documentFormat(file.mediaType, file.filename))}
        maxFileSize={MAX_DOCUMENT}
        multiple
        onError={(err) => toast.error(err.message, err.code === "accept" ? { description: "Attach images, or PDF, Word, Excel, CSV or text files." } : undefined)}
        {...props}
    />
  );
}

const questionDraftKey = (id: string, index: number) => `${id}:question:${index}`;
const QUESTION_ICON = "size-7 rounded-[8px] text-muted-foreground";
const DISMISS_QUESTION = "Dismiss question without answering";
const SINGLE_CHOICE_ADVANCE_MS = 200;

// Panel and single-choice timing follow T3 Code's ComposerPendingUserInputPanel (MIT).
function QuestionArea({ question, panelId, index, count, selected, select, open, toggle, dismiss, submitting, mac }: {
  question: Question; panelId: string; index: number; count: number;
  selected: string[]; select: (label: string, advance?: boolean) => void;
  open: boolean; toggle: () => void; dismiss: () => void; submitting: boolean; mac: boolean;
}) {
  const promptId = `${panelId}-prompt`;
  const bodyId = `${panelId}-body`;
  return (
    <section aria-labelledby={promptId} className="mx-2 -mb-4 min-w-0 rounded-[16px] border bg-muted/40 pb-4">
      <div className="flex items-center justify-end gap-1 px-2 pt-1 pb-1">
        {count > 1 && <span aria-live="polite" className="sr-only">{index + 1} of {count}</span>}
        <Tooltip>
          <TooltipTrigger render={<Button aria-label={DISMISS_QUESTION} className={QUESTION_ICON} disabled={submitting} onClick={dismiss} size="icon-sm" type="button" variant="ghost" />}>
            <XIcon className="size-[15px]" />
          </TooltipTrigger>
          <TooltipContent>{DISMISS_QUESTION}</TooltipContent>
        </Tooltip>
        <Button aria-controls={bodyId} aria-expanded={open}
          aria-label={`${open ? "Collapse question" : "Expand question"}${count > 1 ? `, ${index + 1} of ${count}` : ""}`}
          className="h-7 gap-1 rounded-[8px] px-1 font-normal text-[12px] leading-[1.35] text-muted-foreground tabular-nums"
          onClick={toggle} type="button" variant="ghost">
          {count > 1 && <span aria-hidden>{index + 1}/{count}</span>}
          <ChevronRightIcon className={cn("size-[15px]", open && "rotate-90")} />
        </Button>
      </div>
      <fieldset className="min-w-0" disabled={submitting} hidden={!open} id={bodyId}>
        <legend className="sr-only">{question.question}</legend>
        <div className="max-h-48 space-y-1 overflow-y-auto px-2 pb-2">
          <p className="px-2 pb-1 whitespace-pre-wrap text-(length:--chat-font-size) leading-[1.6] font-medium break-words" id={promptId}>{question.question}</p>
          {question.options.map(({ label, description }, i) => (
            <label className={cn("flex cursor-pointer items-start gap-2 rounded-[8px] px-2 py-1 text-[13px] leading-[1.4] has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring",
              selected.includes(label) ? "bg-accent" : "hover:bg-muted")}
              key={label}>
              <input aria-keyshortcuts={`${i + 1} Alt+${i + 1}${mac ? ` Control+${i + 1}` : ""}`}
                checked={selected.includes(label)} className="mt-0.5" name={panelId}
                onChange={() => select(label)} onClick={!question.multiple && selected.includes(label) ? () => select(label) : undefined}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.click();
                    return;
                  }
                  if (question.multiple || !event.key.startsWith("Arrow")) return;
                  event.preventDefault();
                  const offset = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
                  const next = (i + offset + question.options.length) % question.options.length;
                  event.currentTarget.closest("fieldset")?.querySelectorAll<HTMLInputElement>("input")[next]?.focus();
                  select(question.options[next].label, false);
                }}
                type={question.multiple ? "checkbox" : "radio"} />
              <span className="min-w-0 flex-1 break-words">{label}{description && <span className="block text-[12px] leading-[1.35] text-muted-foreground">{description}</span>}</span>
              <span aria-hidden className="shrink-0 text-[12px] leading-[1.35] text-muted-foreground tabular-nums">{i + 1}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </section>
  );
}

function useQuestionComposer(approvalId: string | undefined) {
  const { chat, enqueue } = useSession();
  const set = approvalId ? questionSet(pendingApprovalOf(chat.messages)?.part.input) : undefined;
  const count = set?.questions.length ?? 0;
  const empty = { approvalId, index: 0, picks: {} as Record<number, string[]>, submitting: false };
  const [progress, setProgress] = useState(empty);
  if (progress.approvalId !== approvalId) setProgress(empty);
  const { index, picks, submitting } = progress.approvalId === approvalId ? progress : empty;
  const question = set?.questions[index];
  const selected = picks[index] ?? [];
  const draftKey = approvalId ? questionDraftKey(approvalId, index) : undefined;
  const controller = usePromptInputDraft(draftKey);
  const active = useRef<string | undefined>(undefined);
  const locked = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    active.current = approvalId;
    return () => {
      active.current = undefined;
      if (approvalId) for (let i = 0; i < count; i++) dropDraft(questionDraftKey(approvalId, i));
    };
  }, [approvalId, count]);

  const autoAdvance = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelAutoAdvance = useCallback(() => clearTimeout(autoAdvance.current), []);
  useLayoutEffect(() => cancelAutoAdvance, [approvalId, index, cancelAutoAdvance]);

  const draft = (id: string, at: number): QuestionAnswer => {
    const saved = draftFor(questionDraftKey(id, at));
    return { labels: picks[at] ?? [], text: saved?.text.trim() ?? "", files: saved?.files.map(({ type, url, mediaType, filename }) => ({ type, url, mediaType, filename })) ?? [] };
  };
  const ready = hasQuestionAnswer({ labels: selected, text: controller.textInput.value, files: controller.attachments.files });
  const submit = async (action: "answer" | "dismiss" | "steer", chosen?: string) => {
    if (!approvalId || !set || active.current !== approvalId || locked.current === approvalId) return;
    cancelAutoAdvance();
    const current = draft(approvalId, index);
    if (chosen !== undefined) current.labels = [chosen];
    if (action === "answer" && !hasQuestionAnswer(current)) return;
    if (action === "steer" && !current.text && current.files.length === 0) return;
    if (action === "answer" && index + 1 < count) {
      setProgress((previous) => ({ ...previous, index: index + 1 }));
      return;
    }
    locked.current = approvalId;
    setProgress((previous) => ({ ...previous, submitting: true }));
    try {
      if (action === "steer") {
        const files = await prepareComposerFiles(current.files);
        if (active.current === approvalId) enqueue({ text: current.text, files }, true);
      } else {
        const answers = await Promise.all(set.questions.map(async (_, at) => {
          if (action === "dismiss") return null;
          const answer = at === index ? current : draft(approvalId, at);
          return hasQuestionAnswer(answer) ? { ...answer, files: await prepareComposerFiles(answer.files) } : null;
        }));
        if (active.current === approvalId) await chat.addToolApprovalResponse({ id: approvalId, approved: true, reason: encodeQuestionAnswers(answers) });
      }
    } catch {
      if (active.current === approvalId) toast.error("Could not send your answer. Try again.");
    } finally {
      if (locked.current === approvalId) locked.current = undefined;
      if (active.current === approvalId) setProgress((previous) => ({ ...previous, submitting: false }));
    }
  };

  const select = (label: string, advance = true) => {
    if (!question || locked.current === approvalId) return;
    cancelAutoAdvance();
    setProgress((current) => {
      const previous = current.picks[index] ?? [];
      const labels = question.multiple ? previous.includes(label) ? previous.filter((item) => item !== label) : [...previous, label] : [label];
      return { ...current, picks: { ...current.picks, [index]: labels } };
    });
    if (!question.multiple && advance) autoAdvance.current = setTimeout(() => void submit("answer", label), SINGLE_CHOICE_ADVANCE_MS);
  };
  const back = () => {
    cancelAutoAdvance();
    setProgress((previous) => ({ ...previous, index: Math.max(0, index - 1) }));
  };
  return { question, controller, draftKey, index, count, selected, select, submitting, ready, submit, back };
}

export function Composer() {
  const { general, settings, setSettings, setModelPickerOpen, newThread, setSettingsSection } = useStore();
  const { chat, busy, pendingApproval, enqueue, send, compact, thread, openSideChat, isSide, active, model, childrenActive, stopChildren } = useSession();
  const ordinary = usePromptInputController();
  const asked = !busy ? waitingQuestion(chat.messages) : undefined;
  const question = useQuestionComposer(asked);
  const panelId = asked && question.question ? questionPanelId(asked) : undefined;
  const [collapsedFor, setCollapsedFor] = useState<string>();
  const expanded = Boolean(panelId && collapsedFor !== panelId);
  const mac = window.endurance?.platform === "darwin";
  const controller = panelId ? question.controller : ordinary;
  const { textInput: { value, setInput }, attachments } = controller;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const alternateSubmitRef = useRef<HTMLButtonElement>(null);
  const recalled = useRef<Recall>(NOT_BROWSING);
  const runtime = Boolean(model.runtime);
  const menu = useTriggerMenu(panelId ? "" : value, runtime, isSide, thread.projectId);
  const [menuIndex, setMenuIndex] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const notice = menu?.kind === "mention" ? menu.notice : undefined;
  const more = menu?.kind === "mention" && menu.more;
  // A mention with nothing to pick still opens, to say why; the keys only act on a list with items.
  const menuOpen = Boolean(menu && (menu.items.length > 0 || notice) && dismissedFor !== value);
  const menuActive = menuOpen && Boolean(menu?.items.length);
  const hasMessage = value.trim().length > 0 || attachments.files.length > 0;
  const stop = async () => {
    if (busy) chat.stop();
    await stopChildren();
    if (!pendingApproval || busy) return;
    try {
      await window.endurance?.stopApproval(thread.id, isSide || thread.temporary);
      chat.setMessages((messages) => messages.map((message, index) => index === messages.length - 1 ? declineApprovals(message, "Stopped") : message));
    } catch {
      toast.error("Could not stop the approval.");
    }
  };
  const waiting = busy || pendingApproval;
  const sendsNow = busy && general.enterWhileBusy === "send";
  const modifiedEnter = window.endurance && window.endurance.platform !== "darwin" ? "Ctrl+Enter" : "⌘↵";
  const submitLabel = sendsNow ? "Send now" : "Queue message";
  const getText = useCallback(() => value, [value]);
  const onVoiceError = useCallback((message: string, settings?: boolean) => toast.error(message, settings ? {
    action: { label: "Open System Settings", onClick: () => void openMicrophoneSettings() },
  } : undefined), []);
  const voice = useVoiceRecording({ getText, setText: setInput, onError: onVoiceError });

  // Stopping transcribes, then sends when asked to; a cancelled or failed transcription leaves the text as it was.
  const finishVoice = async (submit: boolean, alternate = false) => {
    const result = await voice.stop();
    if (!result) return;
    if (!submit || !result.spoken) {
      textareaRef.current?.focus();
      return;
    }
    setTimeout(() => {
      const input = textareaRef.current;
      if (input && input.dataset.questionDraft === question.draftKey) input.form?.requestSubmit(alternate ? alternateSubmitRef.current ?? undefined : undefined);
    }, 60);
  };

  useLayoutEffect(() => voice.cancel, [voice.cancel, question.draftKey]);

  useEffect(() => {
    if (active) textareaRef.current?.focus();
  }, [thread.id, active, question.draftKey]);

  const runCommand = useCallback(
    (id: string, argument?: string) => {
      // Refused while a reply runs, so what was typed after /compact stays in the box.
      if (id === "compact" && waiting) return void toast("Compact after the current reply finishes.");
      setInput("");
      switch (id) {
        case "model":
          setModelPickerOpen(true);
          break;
        case "internet":
          setSettings({ webSearch: !settings.webSearch });
          toast(settings.webSearch ? "Internet access off" : "Internet access on");
          break;
        case "side":
          openSideChat();
          break;
        case "clear":
          chat.setMessages([]);
          toast("Conversation cleared");
          break;
        case "compact":
          void compact(argument || undefined);
          break;
        case "new":
          newThread();
          break;
      }
    },
    [chat, setInput, setSettings, setModelPickerOpen, settings.webSearch, newThread, openSideChat, compact, waiting]
  );

  const pickMenuItem = useCallback(
    (item: MenuItem) => {
      if (!menu) return;
      if (menu.kind === "slash") {
        runCommand(item.id, menu.argument);
      } else {
        setInput(value.replace(/@([^\s@]*)$/, `@${item.id} `));
      }
      setMenuIndex(0);
      textareaRef.current?.focus();
    },
    [menu, runCommand, setInput, value]
  );

  const handleSubmit = useCallback(
    async (message: PromptInputMessage, event: FormEvent<HTMLFormElement>) => {
      const text = message.text.trim();
      if (!text && message.files.length === 0) return;
      const alternate = Boolean(alternateSubmitRef.current) && (event.nativeEvent as SubmitEvent).submitter === alternateSubmitRef.current;
      const steer = waiting && sendsNow !== alternate;
      const files = await prepareComposerFiles(message.files);
      // Once a message goes, the box lets go of the keyboard; typing again starts with a click.
      const release = () => textareaRef.current?.blur();
      if (waiting) {
        enqueue({ text, files }, steer);
        if (steer) {
          if (busy) chat.stop();
          toast("Sending now");
        }
        return release();
      }
      send({ text, files });
      release();
    },
    [waiting, busy, sendsNow, chat, enqueue, send]
  );

  const selectQuestionOption = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const input = textareaRef.current;
    const target = event.target;
    const pane = input?.closest("[data-drop-zone]");
    if (!pane || event.defaultPrevented || !(target instanceof HTMLElement) || target.closest("[data-drop-zone]") !== pane) return;
    const inAnswer = target === input;
    if (!inAnswer && (target.isContentEditable || target.closest('textarea, input:not([type="checkbox"], [type="radio"]), [role="dialog"], [role="menu"], [role="combobox"], [data-slot$="popup"]'))) return;
    const index = questionShortcutIndex(event, inAnswer, mac);
    const option = index === undefined ? undefined : question.question?.options[index];
    if (!option) return;
    event.preventDefault();
    if (!event.repeat) question.select(option.label);
  });
  const shortcutsOn = active && expanded && !question.submitting && !voice.active && Boolean(question.question?.options.length);
  useEffect(() => {
    if (!shortcutsOn) return;
    const onDigit = (event: globalThis.KeyboardEvent) => selectQuestionOption(event);
    document.addEventListener("keydown", onDigit);
    return () => document.removeEventListener("keydown", onDigit);
  }, [shortcutsOn]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const submit = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
    const alternate = e.metaKey || e.ctrlKey;
    if (voice.active) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        voice.cancel();
      } else if (submit) {
        e.preventDefault();
        finishVoice(true, waiting && alternate);
      }
      return;
    }
    if (menuOpen && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDismissedFor(value);
      return;
    }
    if (panelId) {
      if (e.key === "Escape" && !value && !e.nativeEvent.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        void question.submit("dismiss");
      } else if (submit) {
        e.preventDefault();
        void question.submit(alternate ? "steer" : "answer");
      }
      return;
    }
    if (menuActive && menu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIndex((i) => (i + 1) % menu.items.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIndex((i) => (i - 1 + menu.items.length) % menu.items.length);
        return;
      }
      // Not while an IME is composing: Enter then ends the composition, as in what is typed after /compact.
      if (submit || e.key === "Tab") {
        e.preventDefault();
        const item = menu.items[Math.min(menuIndex, menu.items.length - 1)];
        // Tab on a command that takes an argument writes the command, so the argument can follow.
        if (e.key === "Tab" && menu.kind === "slash" && item.argument && menu.argument === undefined) setInput(`/${item.id} `);
        else pickMenuItem(item);
        return;
      }
    }
    // ↑/↓ bring back what was sent earlier in this chat; never while a Korean or other IME is composing.
    const arrow = e.key === "ArrowUp" ? "up" : e.key === "ArrowDown" ? "down" : undefined;
    if (arrow && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      const box = e.currentTarget;
      const next = recall(sentPrompts(chat.messages), recalled.current, arrow, value, { start: box.selectionStart, end: box.selectionEnd });
      if (next) {
        e.preventDefault();
        recalled.current = next.state;
        setInput(next.text);
        // The caret goes where the next press continues: the start going back, the end coming forward.
        requestAnimationFrame(() => {
          const at = arrow === "up" ? 0 : next.text.length;
          textareaRef.current?.setSelectionRange(at, at);
        });
        return;
      }
    }
    if (submit && alternate && waiting && hasMessage) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit(alternateSubmitRef.current ?? undefined);
      return;
    }
    if (e.key === "Escape" && (busy || childrenActive)) {
      e.preventDefault();
      void stop();
    }
  };

  const submitStatus = !hasMessage ? busy ? chat.status : pendingApproval || childrenActive ? "submitted" : undefined : undefined;

  return (
    <div className="@container/composer relative mx-auto w-full max-w-(--chat-width) px-3 pb-1.5">
      {!asked && menuOpen && menu && (
        <div className="absolute right-3 bottom-full left-3 z-30 mb-2 overflow-hidden rounded-2xl border bg-popover p-1.5 shadow-lg">
          {menu.items.map((item, i) => (
            <button
              className={cn(
                "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm",
                i === Math.min(menuIndex, menu.items.length - 1) ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
              )}
              key={item.id}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMenuItem(item);
              }}
              onMouseEnter={() => setMenuIndex(i)}
              type="button"
            >
              <item.icon className="size-4 shrink-0 text-muted-foreground" />
              {menu.kind === "slash" ? (
                <>
                  <span className="shrink-0 font-medium text-sky-600 dark:text-sky-400">
                    {item.label}
                    {item.argument && <span className="ml-1.5 font-normal text-muted-foreground">{item.argument}</span>}
                  </span>
                  <span className="truncate text-muted-foreground">{item.hint}</span>
                </>
              ) : (
                <span className="truncate font-mono text-[13px]">{item.label}</span>
              )}
            </button>
          ))}
          {notice && <div className="px-3 py-2 text-muted-foreground text-sm">{notice}</div>}
          {more && <div className="px-3 pt-1 pb-1.5 text-muted-foreground text-xs">Type more of the path to narrow the list.</div>}
        </div>
      )}

      <ServerNotice />
      <ComposerQueue questionOpen={Boolean(panelId)} />

      {panelId && question.question && <QuestionArea question={question.question} panelId={panelId} index={question.index} count={question.count}
        selected={question.selected} select={question.select} open={expanded} toggle={() => setCollapsedFor(expanded ? undefined : panelId)}
        dismiss={() => void question.submit("dismiss")} submitting={question.submitting} mac={mac} />}

      <PromptInputScope controller={controller}>
        <ComposerInput onSubmit={handleSubmit} onSubmitCapture={panelId ? (event) => {
          event.preventDefault();
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          void question.submit(submitter === alternateSubmitRef.current ? "steer" : "answer");
        } : undefined}>
          <AttachmentChips imageWarning={Boolean(panelId) && !model.capabilities.includes("vision")} />
          <PromptInputTextarea
            className="min-h-12 px-3.5 pt-3 text-(length:--chat-font-size) leading-[1.6] md:text-(length:--chat-font-size)"
            aria-label={panelId ? "Your answer" : undefined}
            aria-describedby={panelId ? `${panelId}-prompt` : undefined}
            data-question-draft={question.draftKey}
            id={panelId}
            maxLength={panelId ? QUESTION_ANSWER_LENGTH : undefined}
            readOnly={Boolean(panelId && question.submitting)}
            onKeyDown={handleKeyDown}
            placeholder={
              voice.active
                ? voice.transcribing ? "Transcribing…" : "Listening…"
                : panelId ? question.question?.options.length ? "Type your own answer, or leave this blank to use the selected option" : "Your answer…" : waiting
                  ? sendsNow
                    ? `Send a follow-up now…  (${modifiedEnter} to queue)`
                    : `Queue a follow-up…  (${modifiedEnter} to steer now)`
                  : "Ask anything…  (/ for commands, @ for files)"
            }
            ref={textareaRef}
          />
          <PromptInputFooter className="px-2 pb-2 pt-0.5">
            {voice.active ? (
              <RecordingBar
                levels={voice.levels}
                onCancel={voice.cancel}
                onSend={() => finishVoice(true)}
                onStop={() => finishVoice(false)}
                transcribing={voice.transcribing}
              />
            ) : (
              <>
                <PromptInputTools className="shrink-0">
                  <AddMenu answering={Boolean(panelId)} />
                  <PermissionsMenu />
                </PromptInputTools>
                <div className="flex min-w-0 items-center gap-1">
                  <ModelEffortMenu />
                  {/* ⌘/ opens one picker, for the main chat on screen; side chats pick from their model menu. */}
                  {active && !isSide && <ModelPicker />}
                  {/* Without a speech-to-text model nothing records; the button opens Settings → Voice to choose one. */}
                  {panelId && question.index > 0 && <PromptInputButton aria-label="Previous question" className={QUESTION_ICON}
                    disabled={question.submitting} focusableWhenDisabled onClick={question.back} size="icon-sm" tooltip="Previous question">
                    <ChevronLeftIcon className="size-[15px]" />
                  </PromptInputButton>}
                  <PromptInputButton
                    aria-label={voice.available ? "Voice input" : "Voice input: choose a speech-to-text model in Settings"}
                    className={cn("size-7 rounded-[8px] text-muted-foreground", !voice.available && "opacity-50")}
                    disabled={Boolean(panelId && question.submitting)}
                    focusableWhenDisabled
                    onClick={voice.available ? voice.start : () => setSettingsSection("voice")}
                    size="icon-sm"
                    tooltip={voice.available ? "Voice input" : "Voice input · Choose a speech-to-text model in Settings → Voice"}
                  >
                    <MicIcon className="size-4" />
                  </PromptInputButton>
                  {!panelId && pendingApproval && !busy && hasMessage && <PromptInputSubmit className="size-7 rounded-full" onStop={stop} size="icon-sm" status="submitted" />}
                  {panelId ? (
                    <PromptInputButton className="h-7 min-w-14 rounded-full px-2 text-[12px] leading-[1.35] aria-disabled:opacity-50" disabled={!question.ready || question.submitting}
                      focusableWhenDisabled size="sm" type="submit" variant="default">
                      {question.index + 1 < question.count ? "Next" : "Submit"}
                    </PromptInputButton>
                  ) : waiting && hasMessage ? (
                    <PromptInputButton
                      aria-label={submitLabel}
                      className="size-7 rounded-full"
                      size="icon-sm"
                      tooltip={{ content: submitLabel, shortcut: "Enter" }}
                      type="submit"
                      variant="default"
                    >
                      {sendsNow ? <ArrowUpIcon className="size-4" /> : <ListPlusIcon className="size-4" />}
                    </PromptInputButton>
                  ) : (
                    <PromptInputSubmit className="size-7 rounded-full" onStop={stop} size="icon-sm" status={submitStatus}>
                      {submitStatus ? undefined : <ArrowUpIcon className="size-4" />}
                    </PromptInputSubmit>
                  )}
                </div>
              </>
            )}
          </PromptInputFooter>
          {/* The submitter keeps the shortcut's action attached to the form event while files are prepared. */}
          <button hidden ref={alternateSubmitRef} type="submit" />
        </ComposerInput>
      </PromptInputScope>
      <div className="mt-1 flex h-7 items-center justify-between px-[5px]">
        {isSide ? (
          <span className="px-2 text-muted-foreground text-xs">Side chat · not saved</span>
        ) : (
          <ProjectSelector />
        )}
        <ContextMeter />
      </div>
    </div>
  );
}

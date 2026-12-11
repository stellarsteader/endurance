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
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
  usePromptInputController,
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
import { draftFor, dropDraft } from "@/lib/drafts";
import { encodeQuestionAnswers, hasQuestionAnswer, QUESTION_ANSWER_LENGTH, questionPanelId, questionSet, type Question, type QuestionAnswer } from "@/lib/questions";
import { pendingApprovalOf } from "@/lib/approval-checkpoint";
import { ipcMessage } from "@/lib/desktop";
import { attachableImage, attachmentUrl, claimedImageFormat, documentFormat, MAC_IMAGE_FORMATS } from "@/lib/attachments";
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
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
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
      <DropdownMenuContent align="start" className="w-[27rem] p-1" side="top" sideOffset={POPUP_GAP}>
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

function AddMenu() {
  const attachments = usePromptInputAttachments();
  const { setInput, value } = usePromptInputController().textInput;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <PromptInputButton aria-label="Add" className="size-7 rounded-[8px]" tooltip="Add files, screenshots, context">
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
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => setInput(`${value}${value && !value.endsWith(" ") ? " " : ""}@`)}>
          <AtSignIcon /> Mention a file
          <DropdownMenuShortcut>@</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setInput("/")}>
          <SlashIcon /> Run a command
          <DropdownMenuShortcut>/</DropdownMenuShortcut>
        </DropdownMenuItem>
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
        acceptFile={(file) => attachableImage(file.type, file.name, window.endurance?.platform) || Boolean(documentFormat(file.type, file.name))}
        keepBlob={(file) => Boolean(documentFormat(file.mediaType, file.filename))}
        maxFileSize={200 * 1024 * 1024}
        multiple
        onError={(err) => toast.error(err.message, err.code === "accept" ? { description: "Attach images, or PDF, Word, Excel, CSV or text files." } : undefined)}
        {...props}
    />
  );
}

const questionDraftKey = (id: string, index: number) => `${id}:question:${index}`;
const QUESTION_BUTTON = "h-7 rounded-[6px] text-[12px]";

function QuestionStep({ question, panelId, index, count, selected, select, back, advance, steer, submitting, vision, shortcut }: {
  question: Question; panelId: string; index: number; count: number;
  selected: string[]; select: (label: string) => void; back: () => void;
  advance: (skip?: boolean) => void; steer: () => void; submitting: boolean; vision: boolean; shortcut: string;
}) {
  const { textInput, attachments } = usePromptInputController();
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { box.current?.focus(); }, [index]);
  const ready = hasQuestionAnswer({ labels: selected, text: textInput.value, files: attachments.files });
  const next = index + 1 < count;
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (submitting) return;
    if (event.metaKey || event.ctrlKey) {
      if (textInput.value.trim() || attachments.files.length) steer();
    } else if (ready) advance();
  };
  return (
    <div className="space-y-2 rounded-[16px] border bg-card p-3">
      <fieldset disabled={submitting}>
        <legend className="text-[15px] font-medium">{question.question}</legend>
        {count > 1 && <p className="mb-1 text-xs text-muted-foreground" aria-live="polite">{index + 1} of {count}</p>}
        {question.options.map(({ label, description }) => (
          <label className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted/50" key={label}>
            <input checked={selected.includes(label)} className="mt-0.5" name={panelId} onChange={() => select(label)} type={question.multiple ? "checkbox" : "radio"} />
            <span>{label}{description && <span className="block text-xs text-muted-foreground">{description}</span>}</span>
          </label>
        ))}
        <ComposerInput onSubmit={() => { if (ready && !submitting) advance(); else throw new Error("No answer"); }}>
          <AttachmentChips imageWarning={!vision} />
          <PromptInputTextarea aria-label="Your answer" className="min-h-12 px-3.5 pt-3 text-(length:--chat-font-size) leading-[1.6] md:text-(length:--chat-font-size)"
            id={panelId} maxLength={QUESTION_ANSWER_LENGTH} onKeyDown={onKeyDown} placeholder="Your answer…" ref={box} />
        </ComposerInput>
      </fieldset>
      {textInput.value.length >= QUESTION_ANSWER_LENGTH && <p className="text-xs text-muted-foreground">Answer limit reached.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button className={QUESTION_BUTTON} disabled={submitting} onClick={() => attachments.openFileDialog()} type="button" variant="ghost"><PaperclipIcon /> Attach files</Button>
        <div className="ml-auto flex gap-2">
          {index > 0 && <Button className={QUESTION_BUTTON} disabled={submitting} onClick={back} type="button" variant="ghost">Back</Button>}
          <Button className={QUESTION_BUTTON} disabled={submitting} onClick={() => advance(true)} type="button" variant="ghost">Skip</Button>
          <Button className={QUESTION_BUTTON} disabled={submitting || !ready} onClick={() => advance()} type="button">{next ? "Next" : "Answer"}</Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Enter to {next ? "go to the next question" : "answer"}. {shortcut} sends a new message and closes the questions.</p>
    </div>
  );
}

// T3 Code keeps composer attachment drafts per pending request and question.
function QuestionPanel({ approvalId }: { approvalId: string }) {
  const { chat, enqueue, model } = useSession();
  const set = questionSet(pendingApprovalOf(chat.messages)?.part.input);
  const count = set.questions.length;
  const [index, setIndex] = useState(0);
  const [picks, setPicks] = useState<Record<number, string[]>>({});
  const [skips, setSkips] = useState<Record<number, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const locked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (let i = 0; i < count; i++) dropDraft(questionDraftKey(approvalId, i));
    };
  }, [approvalId, count]);
  const question = set.questions[index];
  if (!question) return null;
  const selected = picks[index] ?? [];
  const select = (label: string) => setPicks((current) => ({
    ...current, [index]: question.multiple ? selected.includes(label) ? selected.filter((item) => item !== label) : [...selected, label] : [label],
  }));
  const draft = (at: number) => {
    const saved = draftFor(questionDraftKey(approvalId, at));
    return { labels: picks[at] ?? [], text: saved?.text.trim() ?? "", files: saved?.files.map(({ type, url, mediaType, filename }) => ({ type, url, mediaType, filename })) ?? [] };
  };
  const submit = async (skip: boolean, steer: boolean) => {
    if (locked.current) return;
    if (!steer && index + 1 < count) {
      setSkips((current) => ({ ...current, [index]: skip }));
      setIndex(index + 1);
      return;
    }
    locked.current = true;
    setSubmitting(true);
    try {
      if (steer) {
        const { text, files } = draft(index);
        const prepared = await prepareComposerFiles(files);
        if (mounted.current) enqueue({ text, files: prepared }, true);
      } else {
        const answers = await Promise.all(set.questions.map(async (_, at): Promise<QuestionAnswer | null> => {
          if (at === index ? skip : skips[at]) return null;
          const answer = draft(at);
          return hasQuestionAnswer(answer) ? { ...answer, files: await prepareComposerFiles(answer.files) } : null;
        }));
        if (mounted.current) await chat.addToolApprovalResponse({ id: approvalId, approved: true, reason: encodeQuestionAnswers(answers) });
      }
    } catch {
      if (mounted.current) toast.error("Could not send your answer. Try again.");
    } finally {
      locked.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };
  const key = questionDraftKey(approvalId, index);
  return (
    <PromptInputProvider draftKey={key} key={key}>
      <QuestionStep question={question} panelId={questionPanelId(approvalId)} index={index} count={count}
        selected={selected} select={select} back={() => setIndex(index - 1)} advance={(skip = false) => void submit(skip, false)}
        steer={() => void submit(false, true)} submitting={submitting}
        vision={model.capabilities.includes("vision")} shortcut={window.endurance?.platform === "darwin" ? "Cmd+Enter" : "Ctrl+Enter"} />
    </PromptInputProvider>
  );
}

export function Composer() {
  const { general, settings, setSettings, setModelPickerOpen, newThread, setSettingsSection } = useStore();
  const { chat, busy, pendingApproval, enqueue, send, compact, thread, openSideChat, isSide, active, model, childrenActive, stopChildren } = useSession();
  const { textInput: { value, setInput }, attachments } = usePromptInputController();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const alternateSubmitRef = useRef<HTMLButtonElement>(null);
  const recalled = useRef<Recall>(NOT_BROWSING);
  const runtime = Boolean(model.runtime);
  const menu = useTriggerMenu(value, runtime, isSide, thread.projectId);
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
  const asked = !busy ? waitingQuestion(chat.messages) : undefined;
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
    setTimeout(() => textareaRef.current?.form?.requestSubmit(alternate ? alternateSubmitRef.current ?? undefined : undefined), 60);
  };

  useEffect(() => {
    textareaRef.current?.focus();
  }, [thread.id, asked]);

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

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const submit = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
    const alternate = e.metaKey || e.ctrlKey;
    if (voice.active) {
      if (e.key === "Escape") {
        e.preventDefault();
        voice.cancel();
      } else if (submit) {
        e.preventDefault();
        finishVoice(true, waiting && alternate);
      }
      return;
    }
    if (menuOpen && e.key === "Escape") {
      e.preventDefault();
      setDismissedFor(value);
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
      <ComposerQueue />

      {asked ? <QuestionPanel key={asked} approvalId={asked} /> : <ComposerInput onSubmit={handleSubmit}>
        <AttachmentChips />
        <PromptInputTextarea
          className="min-h-12 px-3.5 pt-3 text-(length:--chat-font-size) leading-[1.6] md:text-(length:--chat-font-size)"
          onKeyDown={handleKeyDown}
          placeholder={
            voice.active
              ? voice.transcribing ? "Transcribing…" : "Listening…"
              : waiting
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
                <AddMenu />
                <PermissionsMenu />
              </PromptInputTools>
              <div className="flex min-w-0 items-center gap-1">
                <ModelEffortMenu />
                {/* ⌘/ opens one picker, for the main chat on screen; side chats pick from their model menu. */}
                {active && !isSide && <ModelPicker />}
                {/* Without a speech-to-text model nothing records; the button opens Settings → Voice to choose one. */}
                <PromptInputButton
                  aria-label={voice.available ? "Voice input" : "Voice input: choose a speech-to-text model in Settings"}
                  className={cn("size-7 rounded-[8px] text-muted-foreground", !voice.available && "opacity-50")}
                  onClick={voice.available ? voice.start : () => setSettingsSection("voice")}
                  size="icon-sm"
                  tooltip={voice.available ? "Voice input" : "Voice input · Choose a speech-to-text model in Settings → Voice"}
                >
                  <MicIcon className="size-4" />
                </PromptInputButton>
                {pendingApproval && !busy && hasMessage && <PromptInputSubmit className="size-7 rounded-full" onStop={stop} size="icon-sm" status="submitted" />}
                {waiting && hasMessage ? (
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
      </ComposerInput>}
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

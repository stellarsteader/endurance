import type { FileUIPart } from "ai";
import type { AppUIMessage } from "./types";

export const QUESTIONS_PER_CALL = 4;
export const QUESTION_OPTIONS = 4;
export const QUESTION_ANSWER_LENGTH = 2000;

export interface Question {
  question: string;
  options: { label: string; description?: string }[];
  multiple?: true;
}

export interface QuestionSet {
  questions: Question[];
  extra?: true;
}

export interface QuestionAnswer {
  labels: string[];
  text: string;
  files: FileUIPart[];
}

const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
const NOTE = "question-answers:";

function question(value: unknown): Question | undefined {
  const raw = object(value);
  const prompt = text(raw ? raw.question : value).slice(0, 600);
  if (!prompt) return;
  const options = new Map<string, Question["options"][number]>();
  const source = Array.isArray(raw?.options) ? raw.options : typeof raw?.options === "string" ? raw.options.split(/\n|;/) : [];
  for (const item of source) {
    const entry = object(item);
    const label = text(entry ? entry.label : item).slice(0, 160);
    if (!label || options.has(label)) continue;
    const description = text(entry?.description).slice(0, 160);
    options.set(label, description ? { label, description } : { label });
    if (options.size === QUESTION_OPTIONS) break;
  }
  const offered = options.size >= 2 ? [...options.values()] : [];
  return { question: prompt, options: offered, ...(offered.length && (raw?.multiple === true || raw?.multiple === "true") ? { multiple: true } : {}) };
}

// Gemini CLI's ask_user keeps the questions ordered through confirmation and its result.
export function questionSet(input: unknown, fromHistory = false): QuestionSet {
  const raw = object(input);
  const items = Array.isArray(raw?.questions) ? raw.questions : raw?.questions != null ? [raw.questions] : [input];
  return {
    questions: items.slice(0, QUESTIONS_PER_CALL).flatMap((item) => question(item) ?? []),
    ...(items.length > QUESTIONS_PER_CALL || (fromHistory && raw?.extra === true) ? { extra: true } : {}),
  };
}

export const questionPanelId = (approvalId: string) => `question-panel-${approvalId}`;
export const encodeQuestionAnswers = (answers: (QuestionAnswer | null)[]) => NOTE + JSON.stringify(answers);

export function hasQuestionAnswer(answer: QuestionAnswer) {
  return Boolean(answer.labels.length || answer.text.trim() || answer.files.length);
}

export function questionAnswers(set: QuestionSet, approved: boolean, reason?: string, stored?: unknown): (QuestionAnswer | null)[] {
  let answers: unknown[] = [];
  if (approved && Array.isArray(stored)) {
    answers = stored;
  } else if (approved && reason?.startsWith(NOTE)) {
    try {
      const value: unknown = JSON.parse(reason.slice(NOTE.length));
      if (Array.isArray(value)) answers = value;
    } catch { /* A malformed answer has no usable entries. */ }
  } else if (approved && reason?.trim()) {
    answers = [{ text: reason }];
  }
  return set.questions.map((question, index) => {
    const answer = object(answers[index]);
    if (!answer) return null;
    const choices = Array.isArray(answer.labels) ? answer.labels : [];
    const labels = question.options.map(({ label }) => label).filter((label) => choices.includes(label));
    const files = Array.isArray(answer.files) ? answer.files.flatMap((item): FileUIPart[] => {
      const file = object(item);
      if (file?.type !== "file" || typeof file.mediaType !== "string" || typeof file.url !== "string" ||
        !/^(attachment:[a-f0-9]{64}$|data:[^,]+;base64,)/i.test(file.url)) return [];
      return [{ type: "file", mediaType: file.mediaType, url: file.url, filename: typeof file.filename === "string" ? file.filename : undefined }];
    }) : [];
    const result = { labels: question.multiple ? labels : labels.slice(0, 1), text: text(answer.text).slice(0, QUESTION_ANSWER_LENGTH), files };
    return hasQuestionAnswer(result) ? result : null;
  });
}

type Part = AppUIMessage["parts"][number];
export type QuestionPart = Extract<Part, { type: "dynamic-tool" }> & { toolName: "user_question" };

export const isQuestionPart = (part: Part): part is QuestionPart =>
  part.type === "dynamic-tool" && part.toolName === "user_question";

export const questionInTrace = (parts: readonly Part[], toolCallId: string) =>
  parts.some((part) => part.type === "data-cot" && part.data.agent && part.data.steps.some((step) => step.card === toolCallId));

export function questionRecord(part: QuestionPart) {
  const set = questionSet(part.input);
  const output = part.state === "output-available" ? part.output as { answer?: string; answers?: unknown; skipped?: boolean } | undefined : undefined;
  const approval = part.approval;
  const legacyAnswer = typeof output?.answer === "string" ? output.answer : undefined;
  const approved = !output?.skipped && (legacyAnswer !== undefined || Array.isArray(output?.answers) || approval?.approved === true);
  const answers = questionAnswers(set, approved, legacyAnswer ?? approval?.reason, output?.answers);
  const stopped = approval?.approved === false && approval.reason === "Stopped";
  const resolved = !stopped && (part.state === "output-available" || part.state === "output-denied" || part.state === "approval-responded");
  return set.questions.map(({ question }, index) => ({ question, answer: answers[index] ?? (resolved ? null : undefined) }));
}

export function questionAnswerText(answer: QuestionAnswer | null | undefined) {
  if (answer == null) return answer === null ? "Skipped" : "";
  return [answer.labels.join(", "), answer.text, ...answer.files.map((file) => file.filename ?? "Attachment")].filter(Boolean).join(", ");
}

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing" | "keyCode">;

export function questionShortcutIndex(event: ShortcutEvent, inAnswer: boolean, mac: boolean) {
  if (event.isComposing || event.keyCode === 229 || event.metaKey || event.shiftKey) return;
  if (!inAnswer) return !event.altKey && !event.ctrlKey && /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : undefined;
  const option = event.altKey && !event.ctrlKey;
  const control = mac && event.ctrlKey && !event.altKey;
  if (!option && !control) return;
  if (option && mac && /^[!-/:-~]$/.test(event.key)) return;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  return digit ? Number(digit) - 1 : undefined;
}

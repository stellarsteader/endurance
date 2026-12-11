import type { FileUIPart } from "ai";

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

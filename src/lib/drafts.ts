/**
 * What was typed or attached in a chat's composer and not sent yet. Kept in memory only, never on
 * disk: a draft survives switching chats, however many, but not quitting the app. Attachments stay `blob:` URLs,
 * which last as long as the window, so the draft holds them until it is sent, cleared or its chat is deleted.
 */
import type { FileUIPart } from "ai";

export type DraftFile = FileUIPart & { id: string };
export interface Draft {
  text: string;
  files: DraftFile[];
}

const drafts = new Map<string, { draft: Draft; preview: string }>();
const listeners = new Map<string, Set<() => void>>();

export const draftFor = (chatId: string): Draft | undefined => drafts.get(chatId)?.draft;
export const hasDraft = (chatId: string): boolean => drafts.has(chatId);
export const draftPreview = (chatId: string): string | undefined => drafts.get(chatId)?.preview;

export function subscribeToDraft(chatId: string, listener: () => void) {
  const subscribers = listeners.get(chatId) ?? new Set<() => void>();
  listeners.set(chatId, subscribers);
  subscribers.add(listener);
  return () => {
    if (subscribers.delete(listener) && subscribers.size === 0) listeners.delete(chatId);
  };
}

export function keepDraft(chatId: string, draft: Draft) {
  const previous = draftPreview(chatId);
  const firstLine = draft.text.trimStart().split(/[\r\n\u2028\u2029]/, 1)[0]?.trimEnd();
  const filename = draft.files[0]?.filename?.replace(/[\r\n\u2028\u2029]+/g, " ");
  const preview = firstLine || (draft.files.length ? filename ?? "" : undefined);
  if (preview === undefined) drafts.delete(chatId);
  else drafts.set(chatId, { draft, preview });
  if (previous !== preview) listeners.get(chatId)?.forEach((listener) => listener());
}

/** Discards a chat's draft and frees its attachments. */
export function dropDraft(chatId: string) {
  for (const file of draftFor(chatId)?.files ?? []) if (file.url.startsWith("blob:")) URL.revokeObjectURL(file.url);
  if (drafts.delete(chatId)) listeners.get(chatId)?.forEach((listener) => listener());
}

/**
 * Find in the open chat (⌘F): searches message text, inline approval headings, and question records.
 */
import { approvalLabel, decisionTimeline, isApprovalPart } from "./approval-checkpoint";
import { isQuestionPart, questionAnswerText, questionRecord } from "./questions";
import { approvalExpired } from "./interrupted";
import { supersededPlanCards } from "./plans";
import type { AppUIMessage } from "./types";

export interface FindMatch {
  messageId: string;
  /** Which occurrence in that message, from 0. */
  occurrence: number;
  /** Where it is in the message's text. */
  start: number;
  end: number;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for the phrase, case ignored; undefined for one with nothing to find. */
export function findPattern(query: string) {
  return query.trim() ? new RegExp(escape(query), "giu") : undefined;
}

/** Every occurrence of the phrase in the chat's messages, in reading order. Occurrences do not overlap. */
export function findInConversation(messages: AppUIMessage[], query: string): FindMatch[] {
  const pattern = findPattern(query);
  if (!pattern) return [];
  const matches: FindMatch[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    let occurrence = 0;
    const { parts, inline } = decisionTimeline(message.parts);
    const superseded = supersededPlanCards(parts);
    const text = parts.flatMap((part) => {
      if (part.type === "text") return [part.text];
      if (isApprovalPart(part) && inline.has(part.toolCallId) && !superseded.has(part.toolCallId)) {
        if (!isQuestionPart(part)) return approvalLabel(part) ?? [];
        if (part.state === "input-available" || (part.state === "approval-requested" && !approvalExpired(message))) return [];
        return questionRecord(part).flatMap(({ question, answer }) => [question, questionAnswerText(answer)].filter(Boolean));
      }
      return [];
    }).join("\n");
    for (const found of text.matchAll(pattern)) {
      matches.push({ messageId: message.id, occurrence: occurrence++, start: found.index, end: found.index + found[0].length });
    }
  }
  return matches;
}

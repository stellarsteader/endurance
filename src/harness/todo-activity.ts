import type { UIMessageStreamWriter } from "ai";
import type { TodoList } from "../lib/todos";
import type { AppUIMessage } from "../lib/types";
import { appNote, quoteTags } from "./app-note";

const MESSAGES_SINCE_UPDATE = 10; // Claude Code 2.x todo reminder threshold after a write.
const MESSAGES_SINCE_RELEVANCE = 10; // Claude Code 2.x todo reminder threshold after a reminder.

export function recordTodoActivity(writer: UIMessageStreamWriter<AppUIMessage>, list: TodoList | undefined, event: "output" | "relevance") {
  if (!list) return;
  if (event === "output") {
    list.messagesSinceChange++;
    list.messagesSinceRelevance++;
  } else {
    list.messagesSinceRelevance = 0;
  }
  const { listId, revision, messagesSinceChange, messagesSinceRelevance } = list;
  writer.write({ type: "data-todos-activity", id: `${listId}:${revision}`, data: { listId, revision, messagesSinceChange, messagesSinceRelevance } });
}

export function todoRelevanceNote(list: TodoList) {
  if (list.messagesSinceChange < MESSAGES_SINCE_UPDATE || list.messagesSinceRelevance < MESSAGES_SINCE_RELEVANCE) return;
  const open = list.items.filter((item) => item.status !== "completed").map((item) => `${item.id}. ${quoteTags(item.title)}`);
  return appNote([
    "The to-do list has not changed for a while.",
    "Open items:",
    ...open,
    "Use update_todos with merge: true to update the items you are working on by ID, or with items: [] to clear the list if it no longer matches the work.",
  ].join("\n"));
}

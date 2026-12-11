import { approvedPlan, planKey, type PlanReference } from "./plans";
import type { AppUIMessage, TodoActivity, TodoClosure, TodoCloseReason, TodoItem, TodosData } from "./types";

// Endurance's existing list bounds and title cap.
export const LEAST_TODOS = 3;
export const MOST_TODOS = 20;
const TITLE_LIMIT = 120;
export const TODO_STATES = ["pending", "in_progress", "completed"] as const;

export type TodoList = TodosData & TodoActivity & { nextId: number };

type TodoSnapshot = Extract<AppUIMessage["parts"][number], { type: "data-todos" }>;

export function todoListId(part: TodoSnapshot, messageId: string) {
  return part.data.listId ?? `legacy:${messageId}`;
}

export const closeTodos = (list: TodoList | undefined, reason: TodoCloseReason): TodoClosure | undefined =>
  list && { listId: list.listId, reason };

export function todoState(messages: readonly AppUIMessage[]) {
  const closed = new Map<string, TodoCloseReason>();
  const lastUpdate = new Map<string, string>();
  const planLists = new Set<string>();
  const noticed = new Set<string>();
  let latest: TodoList | undefined;

  for (const message of messages) {
    const plan = message.parts.map(approvedPlan).findLast(Boolean);
    for (const part of message.parts) {
      if (part.type === "data-todos-closed" && closed.get(part.data.listId) !== "dismissed")
        closed.set(part.data.listId, part.data.reason);
      if (part.type === "data-todos-noticed") for (const id of part.data.listIds) noticed.add(id);
      if (part.type !== "data-todos" || message.role !== "assistant") continue;
      const { items, nextId, planId, planRevision, revision = 0, messagesSinceRelevance = 0 } = part.data;
      const listId = todoListId(part, message.id);
      if (latest && latest.listId !== listId && !closed.has(latest.listId)) closed.set(latest.listId, "abandoned");
      latest = {
        listId,
        items: nextId === undefined ? items.map((item, index) => ({ ...item, id: String(index + 1) })) : items,
        nextId: nextId ?? items.length + 1,
        planId: planId ?? (part.data.listId === undefined ? plan?.planId : undefined),
        planRevision: planRevision ?? (part.data.listId === undefined ? plan?.revision : undefined),
        revision,
        messagesSinceChange: 0,
        messagesSinceRelevance,
      };
      if (latest.planId) planLists.add(planKey({ planId: latest.planId, revision: latest.planRevision ?? 1 }));
      lastUpdate.set(listId, message.id);
      if (items.every((item) => item.status === "completed") && !closed.has(listId)) closed.set(listId, "finished");
    }
    if (latest && message.role === "assistant") {
      // Stream updates replace parts in place. Match the list revision instead of relying on part order.
      const activity = message.parts.findLast((part) => part.type === "data-todos-activity" &&
        part.data.listId === latest?.listId && part.data.revision === latest.revision);
      if (activity?.type === "data-todos-activity") latest = { ...latest, ...activity.data };
    }
  }

  const active = latest && !closed.has(latest.listId) ? latest : undefined;
  const dismissals = [...closed].flatMap(([id, reason]) => reason === "dismissed" && !noticed.has(id) ? [id] : []);
  return { active, closed, lastUpdate, dismissals, planLists };
}

export function dismissTodos(messages: AppUIMessage[], listId: string): AppUIMessage[] {
  const active = todoState(messages).active;
  if (active?.listId !== listId) return messages;
  // User messages survive a streaming replacement of the assistant reply.
  const at = messages.findLastIndex((message) => message.role === "user");
  if (at < 0) return messages;
  return messages.map((message, index) => index === at ? {
    ...message,
    parts: [...message.parts, { type: "data-todos-closed", data: closeTodos(active, "dismissed")! }],
  } : message);
}

export const formatTodos = (list?: Pick<TodoList, "items">) => list
  ? `To-do list (${list.items.filter((item) => item.status === "completed").length} of ${list.items.length} done):\n${list.items.map((item) => {
      const mark = { pending: "[ ]", in_progress: "[~]", completed: "[x]" }[item.status];
      return `${item.id}. ${mark} ${item.title}`;
    }).join("\n")}`
  : "No active to-do list.";

type TodoUpdate = { list?: TodoList; closes: TodoClosure[]; text: string; failed?: true };

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

// ID merge and default replacement follow Hermes Agent (MIT), https://github.com/NousResearch/hermes-agent/blob/main/tools/todo_tool.py
export function updateTodos(current: TodoList | undefined, input: unknown, newId: () => string, plan?: PlanReference): TodoUpdate {
  const fail = (reason: string): TodoUpdate => ({ closes: [], failed: true, text: `Not updated: ${reason}\n${formatTodos(current)}` });
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { return fail("Send an object with items and optional merge."); }
  }
  if (!record(input) || Object.keys(input).some((key) => key !== "items" && key !== "merge") ||
      (input.merge !== undefined && typeof input.merge !== "boolean"))
    return fail("Send an object with items and optional merge.");
  if (input.items === undefined) return { closes: [], text: formatTodos(current) };
  if (!Array.isArray(input.items)) return fail("Items must be an array.");
  if (input.items.length === 0) {
    if (input.merge) return { closes: [], text: formatTodos(current) };
    const closure = closeTodos(current, "cleared");
    return { closes: closure ? [closure] : [], text: "To-do list cleared." };
  }

  const before = new Map(current?.items.map((item) => [item.id, item]));
  const ids = new Set<string>();
  const items: TodoItem[] = input.merge ? [...before.values()] : [];
  const added: TodoItem[] = [];
  let nextId = current?.nextId ?? 1;
  for (const entry of input.items) {
    if (!record(entry) || Object.keys(entry).some((key) => !["id", "title", "status", "remove"].includes(key)) ||
        (entry.remove !== undefined && typeof entry.remove !== "boolean"))
      return fail("Use id, title, status, or remove for each item.");
    const id = typeof entry.id === "number" && Number.isSafeInteger(entry.id) ? String(entry.id) : entry.id;
    if (id !== undefined && (typeof id !== "string" || !before.has(id))) return fail("Use an ID from the current list.");
    if (typeof id === "string" && ids.has(id)) return fail("Use each ID once.");
    const existing = typeof id === "string" ? before.get(id) : undefined;
    if (existing) ids.add(existing.id);
    const index = existing && input.merge ? items.findIndex((item) => item.id === existing.id) : -1;
    if (entry.remove) {
      if (!existing || entry.title !== undefined || entry.status !== undefined) return fail("Remove an item with its ID and remove: true.");
      if (index >= 0) items.splice(index, 1);
      continue;
    }
    const title = typeof entry.title === "string" ? entry.title.trim().slice(0, TITLE_LIMIT) : undefined;
    const status = TODO_STATES.find((state) => state === entry.status);
    if (!status || (entry.title !== undefined && !title) || (!title && !(input.merge && existing)))
      return fail("New or replacement items need a title and status. Updates need a status.");
    const item = { id: existing?.id ?? String(nextId++), title: title ?? existing!.title, status };
    if (!existing) added.push(item);
    else if (index < 0) items.push(item);
    else items[index] = item;
  }

  if (!input.merge && ids.size && ids.size !== before.size)
    return fail("For a partial update, set merge: true. To replace, include or remove every existing ID.");
  items.push(...added);
  if (items.length < LEAST_TODOS || items.length > MOST_TODOS)
    return fail(`Keep ${LEAST_TODOS} to ${MOST_TODOS} items, or clear with items: [].`);
  const continuing = current && (input.merge || ids.size > 0);
  if (continuing && items.length === current.items.length && items.every((item, index) => {
    const before = current.items[index];
    return item.id === before.id && item.title === before.title && item.status === before.status;
  })) return { closes: [], text: formatTodos(current) };

  const list = {
    listId: continuing ? current.listId : newId(),
    items: continuing ? items : items.map((item, index) => ({ ...item, id: String(index + 1) })),
    nextId: continuing ? nextId : items.length + 1,
    planId: continuing ? current.planId : plan?.planId,
    planRevision: continuing ? current.planRevision : plan?.revision,
    revision: continuing ? current.revision + 1 : 0,
    messagesSinceChange: 0,
    messagesSinceRelevance: continuing ? current.messagesSinceRelevance : 0,
  };
  const closes = [
    continuing ? undefined : closeTodos(current, "abandoned"),
    list.items.every((item) => item.status === "completed") ? closeTodos(list, "finished") : undefined,
  ].filter((closure): closure is TodoClosure => closure !== undefined);
  const text = closes.some((closure) => closure.reason === "finished") ? `To-do list finished.\n${formatTodos(list)}` : formatTodos(list);
  return { list, closes, text };
}

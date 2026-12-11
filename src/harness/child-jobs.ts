import { childActive, type Child, type ChildOperation, type ChildStore } from "../lib/children";
import { isAbsolute, relative, sep } from "node:path";

export function withinPath(root: string, target: string) {
  const from = relative(root, target);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

export const overlaps = (one: string[], other: string[]) =>
  !one.length || !other.length || one.some((a) => other.some((b) => withinPath(a, b) || withinPath(b, a)));

interface Job {
  child: Child;
  controller: AbortController;
  settled: Promise<void>;
}

const jobs = new Map<string, Map<string, Job>>();

export function launchChild(chatId: string, child: Child, store: ChildStore, afterParent: Promise<void>, work: (signal: AbortSignal) => Promise<void>) {
  const children = jobs.get(chatId) ?? new Map<string, Job>();
  jobs.set(chatId, children);
  const controller = new AbortController();
  const signal = controller.signal;
  const conflicts = [...children.values()].filter((other) => child.id === other.child.id ||
    (child.role === "work" && other.child.role === "work" && overlaps(child.paths ?? [], other.child.paths ?? [])));
  const settled = Promise.all([afterParent, ...conflicts.map((other) => other.settled)]).then(async () => {
    if (!signal.aborted) await work(signal);
  }).catch(async (error: unknown) => {
    if (!signal.aborted) await store(chatId, { op: "progress", child: {
      ...child, status: "error", finishedAt: Date.now(), failure: error instanceof Error ? error.message : "The subagent failed.",
    } });
  }).finally(() => {
    children.delete(child.attempt);
    if (!children.size) jobs.delete(chatId);
  });
  children.set(child.attempt, { child, controller, settled });
  void settled.catch(() => {});
}

export async function stopChildren(store: ChildStore, chatId: string, operation: Extract<ChildOperation, { op: "stop" }>) {
  const result = await store(chatId, operation);
  if ("children" in result) for (const child of result.children ?? []) {
    if (!childActive(child)) jobs.get(chatId)?.get(child.attempt)?.controller.abort();
  }
  return result;
}

export function abortChildren(chatId: string) {
  for (const job of jobs.get(chatId)?.values() ?? []) job.controller.abort();
}

export async function childJobsSettled(chatId: string) {
  await Promise.allSettled([...(jobs.get(chatId)?.values() ?? [])].map(({ settled }) => settled));
}

export function abortChildAttempt(chatId: string, attempt: string) {
  jobs.get(chatId)?.get(attempt)?.controller.abort();
}

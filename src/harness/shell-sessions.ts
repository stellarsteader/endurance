import { changeShellState, emptyShellState, type ShellJournal, type ShellRecord, type ShellState } from "../lib/shell-session";
import { launchShell, type RunOptions, type ShellProcess, type ShellResult, type SandboxPaths } from "./shell";

// Codex unified exec (Apache-2.0) uses a 10s launch yield, a 5s empty-read floor, and 250ms after input.
export const SHELL_YIELDS = { start: 10_000, read: 5_000, input: 250 };
export const SHELL_UPDATE_MS = 200;
export const SHOWN_OUTPUT = 100_000;

const memory = new Map<string, ShellState>();
export const memoryShellJournal: ShellJournal = {
  async change(chatId, operation) {
    const state = memory.get(chatId) ?? emptyShellState();
    memory.set(chatId, state);
    return changeShellState(state, operation);
  },
  publish() {},
};

type Launch = typeof launchShell;
interface Scope {
  chatId: string;
  owner?: string;
}
interface Target extends Scope {
  callId: string;
  policyKey: string;
  cwd: string;
}
interface Active extends Target {
  record?: ShellRecord;
  sandbox: Pick<RunOptions, "network" | "planning" | "writeScope">;
  launchAbort: AbortController;
  process?: ShellProcess;
  result?: ShellResult;
  settled: Promise<ShellResult>;
  cursor: number;
  update?: ReturnType<typeof setTimeout>;
  ready?: () => void;
}
export interface ShellRead {
  permissions?: SandboxPaths;
  output: string;
  full: string;
  dropped: boolean;
  result?: ShellResult;
  record?: ShellRecord;
}

async function wait<T>(done: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  signal.throwIfAborted();
  const cancel = Promise.withResolvers<never>();
  const abort = () => cancel.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([done, cancel.promise, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    })]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export class ShellSessions {
  private active = new Set<Active>();
  private retained = new Map<string, Map<string, Active>>();

  constructor(private readonly launch: Launch = launchShell, private readonly yields = SHELL_YIELDS) {}

  find(chatId: string, id: string, owner?: string) {
    const found = this.retained.get(chatId)?.get(id);
    return found?.owner === owner ? found : undefined;
  }

  records(chatId: string, owner?: string) {
    return [...(this.retained.get(chatId)?.values() ?? [])].filter((entry) => entry.owner === owner).flatMap(({ record }) => record ?? []);
  }

  async start(target: Target, options: RunOptions, journal: ShellJournal, onExit?: (result: ShellResult) => Promise<void>): Promise<ShellRead> {
    const { chatId, owner, callId } = target;
    const task: Active = { ...target, sandbox: options, launchAbort: new AbortController(), cursor: 0, settled: Promise.resolve({ output: "", exitCode: null, timedOut: false }) };
    const abort = () => {
      if (task.record) return;
      task.launchAbort.abort();
      task.process?.stop();
    };
    options.signal.throwIfAborted();
    this.active.add(task);
    options.signal.addEventListener("abort", abort, { once: true });
    const preview = { callId, owner, command: options.command };
    const emit = () => {
      task.update = undefined;
      if (task.result) return;
      const stdout = task.process?.snapshot().output.slice(-SHOWN_OUTPUT) ?? "";
      if (task.record) task.record = { ...task.record, stdout };
      journal.publish(chatId, task.record ?? { ...preview, status: "running", running: true, stdout });
    };
    emit();
    let opening: Promise<ShellRecord | undefined> | undefined;
    task.settled = (async () => {
      task.process = await this.launch({ ...options, signal: task.launchAbort.signal, onOutput: (output) => {
        task.update ??= setTimeout(emit, SHELL_UPDATE_MS);
        if (!task.record) options.onOutput?.(output);
      } }, true);
      task.ready?.();
      if (options.signal.aborted || !this.active.has(task)) task.process.stop();
      const result = await task.process.done.catch(async (error: unknown) => {
        await opening;
        if (!task.record) throw error;
        const failure = error instanceof Error ? error.message : "The command stopped.";
        return { output: `${task.process!.snapshot().output}\n${failure}`, exitCode: null, timedOut: false };
      });
      task.result = result;
      clearTimeout(task.update);
      await opening;
      if (task.record) {
        task.record = { ...task.record, stdout: result.output.slice(-SHOWN_OUTPUT), running: false,
          status: result.exitCode === null ? "stopped" : "exited", exitCode: result.exitCode };
        await journal.change(chatId, { op: "finish", record: task.record });
        journal.publish(chatId, task.record);
      } else {
        journal.publish(chatId, { ...preview, stdout: result.output.slice(-SHOWN_OUTPUT), running: false,
          status: result.exitCode === null ? "stopped" : "exited", exitCode: result.exitCode });
      }
      await onExit?.(result);
      return result;
    })().catch((error: unknown) => {
      clearTimeout(task.update);
      if (!task.record && !task.result) {
        const stdout = task.process?.snapshot().output.slice(-SHOWN_OUTPUT) ??
          (task.launchAbort.signal.aborted ? "" : error instanceof Error ? error.message : "The command could not start.");
        journal.publish(chatId, { ...preview, stdout, running: false, status: "stopped", exitCode: null });
      }
      if (task.launchAbort.signal.aborted && !options.signal.aborted) return { output: "", exitCode: null, timedOut: false };
      throw error;
    }).finally(() => {
      this.active.delete(task);
      options.signal.removeEventListener("abort", abort);
    });
    void task.settled.catch(() => {});
    try {
      // Spawn and sandbox preparation have their own errors. Only execution consumes the yield interval.
      if (!task.process) {
        const ready = Promise.withResolvers<void>();
        task.ready = ready.resolve;
        await Promise.race([ready.promise, task.settled]);
      }
      const result = await wait(task.settled, this.yields.start, options.signal);
      if (result || task.result) {
        const done = result ?? await task.settled;
        return { permissions: task.process?.permissions, output: done.output, full: done.output, dropped: false, result: done };
      }
      opening = journal.change(chatId, { op: "allocate", record: {
        callId, owner, command: options.command, stdout: task.process!.snapshot().output.slice(-SHOWN_OUTPUT), status: "running", running: true,
      } }).then((record) => {
        if (record) {
          task.record = record;
          const entries = this.retained.get(chatId) ?? new Map<string, Active>();
          this.retained.set(chatId, entries);
          entries.set(record.id, task);
        }
        return record;
      });
      const record = await opening;
      if (!record) throw new Error("The shell session could not be saved.");
      if (!task.result) emit();
      else await task.settled;
      return this.readOutput(task);
    } catch (error) {
      if (!task.record) task.process?.stop();
      throw error;
    }
  }

  private readOutput(task: Active): ShellRead {
    const { output: full, characters } = task.process!.snapshot();
    const availableFrom = characters - full.length;
    const dropped = task.cursor < availableFrom;
    const output = full.slice(Math.max(0, task.cursor - availableFrom));
    task.cursor = characters;
    return { permissions: task.process?.permissions, output, full, dropped, record: task.record, result: task.result };
  }

  async manage(task: Active, signal: AbortSignal, input?: string, stop?: boolean) {
    signal.throwIfAborted();
    if (stop) task.process?.stop();
    else if (input !== undefined) {
      if (task.result) throw new Error("The command is no longer running.");
      await task.process!.write(input);
    }
    if (stop) await task.settled;
    else if (!task.result) await wait(task.settled, input === undefined ? this.yields.read : this.yields.input, signal);
    else await task.settled;
    return this.readOutput(task);
  }

  async stop(scope: Scope, id?: string) {
    const tasks = [...this.active].filter((task) => task.chatId === scope.chatId &&
      (!scope.owner || task.owner === scope.owner) && (!id || task.record?.id === id || task.callId === id));
    for (const task of tasks) {
      if (task.process) task.process.stop();
      else task.launchAbort.abort();
    }
    await Promise.allSettled(tasks.map(({ settled }) => settled));
  }

  async delete(chatId: string) {
    await this.stop({ chatId });
    this.retained.delete(chatId);
    memory.delete(chatId);
  }
}

export const shellSessions = new ShellSessions();

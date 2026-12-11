/**
 * Shell commands for the agent, sandboxed from the project's folder access (sandbox-exec on macOS, ./bwrap on Linux):
 * - files are written only inside Read & write folders and a temporary folder of the command's own;
 * - nothing is read or written in No access folders, in secrets files (the patterns the file tools refuse) or in the
 *   person's credentials and app data (~/.ssh, ~/.aws, ~/.gnupg, keychains, browser and Endurance profiles);
 * - the agent's commands read nothing else in the home folder either, apart from the project, the shell's startup
 *   files, git's settings and toolchains (closeHome); the person's own terminal keeps the home folder open;
 * - there is no network, name lookups included, unless the command asked for it and the person allowed it (needsApproval), whatever Internet
 *   Access says: web search being on must not let every command send what it read anywhere;
 * - a command keeps its sandbox and scratch directory until the process exits.
 * Windows has no sandbox, so every command asks first outside Full access (needsApproval).
 * Which commands ask first follows the chat's approval mode (needsApproval). Commands run in a login shell, so the
 * person's PATH (Homebrew, toolchains) applies as in their terminal.
 */
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { protectedPaths, protectedRealpath, protectedRoots } from "./protected-paths";
export { protectedRoots as privateFolders } from "./protected-paths";
import { bwrapArgs, findCovers, linuxSandbox, makePlaceholders, releasePlaceholders } from "./bwrap";
import { secretFiles } from "./secret-files";
import { SECRET_PATTERNS } from "./workspace-tools";
import { coveredBy } from "../lib/command-key";
import type { Approval } from "../lib/types";
import { within, type WorkspacePolicy } from "../lib/workspace-policy";

export const TIMEOUT_MS = 120_000;
const KILL_AFTER_MS = 2_000;
/** Output kept for the chat; the model gets as much of its end as its room allows. */
const KEEP = 1_000_000;

/** On Linux a missing bubblewrap shows up when a command runs, with how to fix it (bwrap linuxSandbox). */
export const shellAvailable = () => process.platform === "darwin" || process.platform === "linux" || process.platform === "win32";

export const sandboxed = (platform: NodeJS.Platform = process.platform) => platform !== "win32";

/** sh where there is no /bin/bash (NixOS). */
const linuxShell = () => (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");

export const shellName = () => (process.platform === "win32" ? "PowerShell" : process.platform === "linux" ? path.basename(linuxShell()) : "zsh");

let powershellPath: string | undefined;
export function powershell() {
  if (powershellPath) return powershellPath;
  const onPath = (process.env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder)).map((folder) => path.join(folder, "pwsh.exe"));
  const installed = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  const windows = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  powershellPath = [...onPath, installed].find((file) => existsSync(file)) ?? windows;
  return powershellPath;
}

// ---------------------------------------------------------------------------- approval

/** Commands that only read or check, which Approve for me runs without asking. Anything that chains, redirects or substitutes asks. */
const CHECKS: RegExp[] = [
  /^(ls|pwd|cat|head|tail|wc|grep|rg|file|stat|du|tree|which|echo|date|whoami|uname)(\s|$)/,
  /^find(?!.*\s-(exec|execdir|delete|ok|okdir|fprint|fls|fprintf)\b)(\s|$)/,
  /^git\s+(status|diff|log|show|rev-parse|ls-files|blame|describe)(\s|$)/,
  /^git\s+branch(?!.*\s-[dDmMcC]\b)(\s|$)/,
  /^(npm|pnpm|yarn|bun)\s+(test|run\s+(test|lint|typecheck|check|build))(\s|$)/,
  /^npx\s+tsc\s+--noEmit(\s|$)/,
  /^node\s+--test(\s|$)/,
  /^(python3?\s+-m\s+)?pytest(\s|$)/,
  /^go\s+(test|build|vet)(\s|$)/,
  /^cargo\s+(test|build|check|clippy)(\s|$)/,
  /^make\s+(test|check)(\s|$)/,
  /^swift\s+(test|build)(\s|$)/,
];

export function checkOnly(command: string) {
  const text = command.trim();
  if (!text || /[;&|<>`\n]|\$\(/.test(text)) return false;
  return CHECKS.some((pattern) => pattern.test(text));
}

/**
 * Ask asks for every command, Approve for me for all but checks, Full access never. `allowed` holds the command keys
 * the person chose Always allow for in this chat (lib/command-key); a command whose every part has one of them runs.
 * Without a sandbox (Windows) every command asks outside Full access, Always allow included.
 */
export function needsApproval(mode: Approval | undefined, command: string, allowed: ReadonlySet<string>, network = false, platform: NodeJS.Platform = process.platform) {
  if (mode === "full") return false;
  if (!sandboxed(platform)) return true;
  // Going online is asked about each time: an Always allow rule names a command, not where it may send data.
  if (network) return true;
  if (coveredBy(command, allowed)) return false;
  if (mode === "auto") return !checkOnly(command);
  return true;
}

// ---------------------------------------------------------------------------- sandbox

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const escapeRegex = (value: string) => value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/**
 * A gitignore-style secrets pattern as a path regex: a name, or a folder, anywhere inside a project folder. Only there:
 * the system's own certificates (/etc/ssl/cert.pem) must stay readable for HTTPS to work.
 */
function patternRegex(root: string, pattern: string) {
  const folder = pattern.endsWith("/");
  const body = escapeRegex(folder ? pattern.slice(0, -1) : pattern).replace(/\*/g, "[^/]*");
  return `^${escapeRegex(root)}/(.*/)?${body}${folder ? "/" : "$"}`;
}

export interface SandboxPaths {
  /** The project's folders, whatever their access (real paths); secrets files inside them are not read. */
  projects: string[];
  /** Folders a command may write in. */
  writable: string[];
  /** Folders inside writable ones that are only read. */
  readOnly: string[];
  /** Folders nothing may read or write. */
  blocked: string[];
  /** Secrets-pattern files verified to hold only public certificates (secret-files): readable, never writable. */
  certificates?: string[];
  tmp: string;
  home: string;
  network: boolean;
  planning?: boolean;
  writeScope?: string[];
  /**
   * Close the home folder to reads apart from the project and HOME_READABLE: for the agent's commands, which a misled
   * model may run. The person's terminal leaves it open, since they chose to run what they type.
   */
  closeHome?: boolean;
  agentTty?: boolean;
}

/**
 * What an agent's command may still read in a closed home folder: the login shell's startup files (commands run in
 * one), git's settings, and the toolchains builds use. Grows as projects need more; a refused read names its path
 * (filesystemRefusals).
 */
const HOME_READABLE = {
  files: [".zshrc", ".zprofile", ".zshenv", ".zlogin", ".profile", ".bashrc", ".bash_profile", ".bash_login", ".gitconfig"],
  folders: [".oh-my-zsh", ".config/git", ".nvm", ".cargo", ".rustup", ".pyenv", ".rbenv", ".local/bin", ".bun", ".deno", ".volta", ".asdf"],
};
const homeReadable = (home: string) => [...HOME_READABLE.files, ...HOME_READABLE.folders].map((item) => path.join(home, item));

/** The sandbox profile. Later rules win, so each narrower rule comes after the wider one it limits. */
export function sandboxProfile(paths: SandboxPaths) {
  const subpaths = (list: string[]) => list.map((item) => `(subpath ${quote(item)})`).join(" ");
  const regexes = (patterns: string[]) => paths.projects.flatMap((root) => patterns.map((item) => `(regex ${quote(patternRegex(root, item))})`)).join(" ");
  const secrets = regexes(SECRET_PATTERNS.filter((item) => !item.startsWith("!")));
  const exceptions = regexes(SECRET_PATTERNS.filter((item) => item.startsWith("!")).map((item) => item.slice(1)));
  const protection = protectedPaths(paths.projects.filter((project) => !paths.blocked.some((root) => within(root, project))), paths.home, "darwin");
  // Codex Seatbelt uses a negated subpath filter to keep exceptions local to the restricted root.
  const protectedFilters = protection.roots.map((root) => {
    const exceptions = protection.exceptionsFor(root);
    return exceptions.length ? `(require-all (subpath ${quote(root)}) (require-not (require-any ${subpaths(exceptions)})))` : `(subpath ${quote(root)})`;
  }).join(" ");
  // Codex read-only Seatbelt policy (Apache-2.0): grant writes only to explicit exceptions.
  const writes = paths.planning || paths.writeScope !== undefined
    ? `(allow file-write* ${subpaths([...(paths.planning ? [] : paths.writeScope ?? []), paths.tmp])})\n(allow file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))`
    : `(allow file-write* ${subpaths([...paths.writable, paths.tmp])} (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/(tty|ttys[0-9]+|fd/|ptmx|dtracehelper)"))`;
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    writes,
    paths.agentTty ? '(allow file-write-data (require-all (literal "/dev/tty") (vnode-type CHARACTER-DEVICE)))' : "",
    !paths.planning && paths.readOnly.length ? `(deny file-write* ${subpaths(paths.readOnly)})` : "",
    // Contents only: names and sizes stay visible, since tools walk parent folders (git finding its repository).
    paths.closeHome ? `(deny file-read-data ${subpaths([paths.home])})` : "",
    paths.closeHome
      ? `(allow file-read-data ${subpaths([...paths.projects, ...HOME_READABLE.folders.map((item) => path.join(paths.home, item))])} ${HOME_READABLE.files.map((item) => `(literal ${quote(path.join(paths.home, item))})`).join(" ")})`
      : "",
    // file-read-data is named as well as file-read*: an allow for that one operation (above) outranks a later rule
    // for file-read* (checked with sandbox-exec on macOS 26), and No access folders inside the project must stay shut.
    `(deny file-read* file-read-data file-write* ${secrets} ${subpaths(paths.blocked)})`,
    exceptions ? `(allow file-read* file-read-data ${exceptions})` : "",
    // Only reads come back: the secrets rule above still refuses writes, so the bundle stays what was checked.
    paths.certificates?.length ? `(allow file-read* file-read-data ${paths.certificates.map((file) => `(literal ${quote(file)})`).join(" ")})` : "",
    `(deny file-read* file-read-data file-write* ${protectedFilters} ${subpaths(paths.blocked)})`,
    // Codex Seatbelt prevents renames that would move protected contents outside their matched paths.
    `(deny file-write-unlink ${[...protection.parents].map((item) => `(literal ${quote(item)})`).join(" ")})`,
    paths.network ? "" : '(deny network-outbound (remote ip "*:*"))',
    // Name lookups go through the system's DNS service, which the rule above leaves open and a name can carry data.
    paths.network ? "" : '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
  ]
    .filter(Boolean)
    .join("\n");
}

/** The sandbox's folders from the project's access: Read & write folders, read-only rules inside them, No access ones. */
export function pathsOf(policy: WorkspacePolicy) {
  const writable = policy.folders.filter((folder) => folder.access === "write").map((folder) => folder.path);
  const readOnly = policy.rules.filter((rule) => rule.access === "read").map((rule) => rule.path);
  const blocked = [...policy.folders.filter((folder) => folder.access === "none").map((folder) => folder.path), ...policy.rules.filter((rule) => rule.access === "none").map((rule) => rule.path)];
  const projects = policy.folders.map((folder) => folder.path);
  return { projects, writable, readOnly, blocked };
}

// ---------------------------------------------------------------------------- running

export interface ShellResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface RunOptions {
  command: string;
  cwd: string;
  policy: WorkspacePolicy;
  network: boolean;
  planning?: boolean;
  writeScope?: string[];
  signal: AbortSignal;
  /** The output so far, as it arrives. */
  onOutput?: (output: string) => void;
  timeoutMs?: number;
}

/** The project's folder access as real paths, which is what the sandbox matches. Also used by the person's terminal. */
export async function realAccess(policy: WorkspacePolicy) {
  const access = pathsOf(policy);
  const protection = protectedPaths(policy.folders.filter(({ access }) => access !== "none").map(({ path }) => path));
  const real = (item: string) => (protection.roots.length ? protectedRealpath(item, protection) : realpath(item)).catch(() => item);
  return {
    projects: await Promise.all(access.projects.map(real)),
    writable: await Promise.all(access.writable.map(real)),
    readOnly: await Promise.all(access.readOnly.map(real)),
    blocked: await Promise.all(access.blocked.map(real)),
  };
}

/** Apps started from the Dock get a minimal PATH; the login shell adds the person's, and Homebrew is added here. */
export function loginPath(platform: NodeJS.Platform = process.platform) {
  if (platform === "darwin") return ["/opt/homebrew/bin", "/usr/local/bin", process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"].join(":");
  if (platform === "win32") return process.env.PATH ?? "";
  return process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
}

/** Variables of the app itself (Electron, Vite, Node), which a shell of the person's should not inherit. */
// Windows names variables without regard to case; macOS and Linux keep a lowercase `node_env` the person set.
const APP_VARIABLE = process.platform === "win32" ? /^(ELECTRON_|ENDURANCE_|VITE_|NODE_OPTIONS$|NODE_ENV$|NO_COLOR$)/i : /^(ELECTRON_|ENDURANCE_|VITE_|NODE_OPTIONS$|NODE_ENV$|NO_COLOR$)/;
export const personEnv = (inherited: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(inherited).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !APP_VARIABLE.test(entry[0])));

/**
 * Encoded, since PowerShell drops quotes from plain arguments. Bypass lets npm.ps1-style shims run under Restricted,
 * and the last line passes on a program's exit code, which PowerShell would turn into 0 or 1.
 */
export function powershellArgs(command: string) {
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ProgressPreference = 'SilentlyContinue'",
    command,
    "$enduranceOk = $?",
    "if (-not $enduranceOk) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }",
  ].join("\n");
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/** Windows has no process groups to signal; taskkill /T ends the whole tree. */
const taskkill = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");

/** Each running command's process group. Commands are detached, so without this they would outlive the chat process. */
const groups = new Set<number>();
let shuttingDown = false;
const closing = new Set<Promise<ShellResult>>();
export const waitForShellCleanup = () => Promise.allSettled(closing);
/** Ends every running command at once, for when the chat process is about to end (an app quit). */
export function stopAllShells() {
  shuttingDown = true;
  for (const group of groups) {
    try {
      if (process.platform === "win32") spawnSync(taskkill(), ["/pid", String(group), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else process.kill(-group, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  groups.clear();
}

interface CommandLaunch {
  permissions?: SandboxPaths;
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

async function commandLaunch(options: RunOptions, tmp: string, terminal: boolean): Promise<CommandLaunch> {
  if (process.platform === "win32") {
    const env: NodeJS.ProcessEnv = personEnv(process.env);
    // Variable names are case-insensitive on Windows, so another spelling would be passed on too.
    for (const key of Object.keys(env)) if (/^(TEMP|TMP|TERM)$/i.test(key)) delete env[key];
    return { file: powershell(), args: powershellArgs(options.command), env: { ...env, TEMP: tmp, TMP: tmp, TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" } };
  }
  const home = os.homedir();
  const access = await realAccess(options.policy);
  const writeScope = options.writeScope?.filter((item) => access.writable.some((folder) => within(folder, item)) &&
    ![...access.readOnly, ...access.blocked].some((folder) => within(folder, item)));
  const paths: SandboxPaths = { ...access, tmp, home, network: options.network, closeHome: true, planning: options.planning, writeScope };
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: os.userInfo().username,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    TERM: "dumb",
    PATH: loginPath(),
    TMPDIR: tmp,
    // Caches go to the command's own temporary folder, the only place outside the project it may write.
    XDG_CACHE_HOME: path.join(tmp, "cache"),
    npm_config_cache: path.join(tmp, "npm"),
    PIP_CACHE_DIR: path.join(tmp, "pip"),
    NO_COLOR: "1",
    PAGER: "cat",
    GIT_PAGER: "cat",
    // Offline, package managers fail at once instead of retrying until the time limit (npm waited out two minutes).
    ...(options.network ? {} : { npm_config_fetch_retries: "0", PIP_RETRIES: "0" }),
  };
  if (process.platform === "linux") {
    const bwrap = await linuxSandbox();
    const readable = homeReadable(home);
    const { covers, certificates } = await findCovers(paths, protectedRoots(home), readable);
    const args = bwrapArgs({ ...paths, homeReadable: readable, covers, certificates, placeholders: await makePlaceholders(tmp), cwd: options.cwd });
    return { file: bwrap, args: [...args, "--", linuxShell(), "-lc", options.command], env, permissions: { ...paths, certificates } };
  }
  const { certificates } = await secretFiles(paths.projects, paths.blocked, protectedPaths(paths.projects.filter((root) => !paths.blocked.some((blocked) => within(blocked, root))), home));
  return { file: "/usr/bin/sandbox-exec", args: ["-p", sandboxProfile({ ...paths, certificates, agentTty: terminal }), "/bin/zsh", "-lc", options.command], env, permissions: { ...paths, certificates } };
}

export interface ShellProcess {
  permissions?: SandboxPaths;
  snapshot(): { output: string; characters: number };
  done: Promise<ShellResult>;
  write(input: string): Promise<void>;
  stop(): void;
}

export async function launchShell(options: RunOptions, interactive = false): Promise<ShellProcess> {
  options.signal.throwIfAborted();
  if (shuttingDown) throw new Error("The app is closing.");
  if (options.planning && !sandboxed()) throw new Error(PLANNING_SHELL_UNAVAILABLE);
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "endurance-shell-")));
  const cleanup = async () => {
    releasePlaceholders(tmp);
    await rm(tmp, { recursive: true, force: true });
  };
  try {
    const windows = process.platform === "win32";
    const terminal = interactive && !windows;
    const launch = await commandLaunch(options, tmp, terminal);
    const pty = terminal ? await import("@lydell/node-pty") : undefined;
    options.signal.throwIfAborted();
    if (shuttingDown) throw new Error("The app is closing.");
    let output = "";
    let characters = 0;
    let ended = false;
    let stopping = false;
    let procId: number | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let escalation: PromiseWithResolvers<void> | undefined;
    const result = Promise.withResolvers<ShellResult>();
    const done = result.promise.finally(cleanup);
    const take = (data: string) => {
      if (!data) return;
      characters += data.length;
      output = (output + data).slice(-KEEP);
      options.onOutput?.(output);
    };
    const close = (exitCode: number | null, error?: Error) => {
      if (ended) return;
      ended = true;
      const finish = () => {
        clearTimeout(killTimer);
        if (procId !== undefined) groups.delete(procId);
        if (error) result.reject(error);
        else result.resolve({ output, exitCode: stopping ? null : exitCode, timedOut: false });
      };
      if (!windows && escalation && procId !== undefined) {
        try {
          process.kill(-procId, 0);
          void escalation.promise.then(finish);
          return;
        } catch {
          // The group exited without needing SIGKILL.
        }
      }
      finish();
    };
    let write: ShellProcess["write"];
    let killWindows: (() => void) | undefined;
    if (pty) {
      // The same fallback size as the user's terminal. TERM remains dumb for command output.
      const process = pty.spawn(launch.file, launch.args, { cwd: options.cwd, env: launch.env, name: "dumb", cols: 80, rows: 24 });
      procId = process.pid;
      process.onData((data) => take(data.replace(/\r\n/g, "\n")));
      process.onExit(({ exitCode, signal }) => close(signal ? null : exitCode));
      write = async (input) => { process.write(input); };
    } else {
      const child = spawn(launch.file, launch.args, { cwd: options.cwd, env: launch.env, detached: !windows, windowsHide: true,
        stdio: [interactive ? "pipe" : "ignore", "pipe", "pipe"] });
      procId = child.pid;
      const stdout = new StringDecoder();
      const stderr = new StringDecoder();
      child.stdout?.on("data", (data) => take(stdout.write(data)));
      child.stderr?.on("data", (data) => take(stderr.write(data)));
      child.stdin?.on("error", () => {});
      child.on("error", (error) => close(null, error));
      child.on("close", (code) => {
        take(stdout.end());
        take(stderr.end());
        close(code);
      });
      write = async (input) => {
        if (!child.stdin?.writable) throw new Error("Standard input is closed.");
        if (child.stdin.writableNeedDrain) throw new Error("Standard input is busy. Read output before trying again.");
        child.stdin.write(input);
      };
      killWindows = () => { child.kill(); };
    }
    if (procId !== undefined) groups.add(procId);
    closing.add(done);
    void done.then(() => closing.delete(done), () => closing.delete(done));
    const stop = () => {
      if (ended || stopping || procId === undefined) return;
      stopping = true;
      const pid = procId;
      if (windows) {
        const kill = spawn(taskkill(), ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        kill.on("error", () => killWindows?.());
        kill.on("exit", (code) => { if (code !== 0) killWindows?.(); });
        return;
      }
      const signal = (name: NodeJS.Signals) => {
        try { process.kill(-pid, name); } catch { /* Already gone. */ }
      };
      signal("SIGTERM");
      escalation = Promise.withResolvers<void>();
      killTimer = setTimeout(() => { signal("SIGKILL"); escalation?.resolve(); }, KILL_AFTER_MS);
      killTimer.unref();
    };
    return {
      permissions: launch.permissions,
      snapshot: () => ({ output, characters }),
      done,
      write: async (input) => {
        if (ended || stopping) throw new Error("The command is no longer running.");
        await write(input);
      },
      stop,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function runShell(options: RunOptions): Promise<ShellResult> {
  const process = await launchShell(options);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.stop(); }, options.timeoutMs ?? TIMEOUT_MS);
  options.signal.addEventListener("abort", process.stop, { once: true });
  if (options.signal.aborted) process.stop();
  try {
    return { ...await process.done, timedOut };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", process.stop);
  }
}

export const PLANNING_SHELL_UNAVAILABLE = "Not run: Windows has no read-only shell sandbox. Put commands that need to run in the plan.";
export const PLANNING_SHELL_READ_ONLY = "The planning sandbox is read-only outside its temporary directory. Put steps that write files in the plan.";

const PERMISSION = /operation not permitted|permission denied|access denied|read-only file system|\bEPERM\b|\bEACCES\b/i;
export const permissionErrorLine = (output: string) => PERMISSION.test(output);
const WRITE_OPERATIONS = new Set(["touch", "mkdir", "rmdir", "rm", "mv", "chmod", "chown", "unlink", "rename", "truncate", "write", "tee"]);
const READ_OPERATIONS = new Set(["cat", "ls", "stat", "find", "read", "readdir", "scandir"]);
const UNLINK_OPERATIONS = new Set(["rmdir", "rm", "mv", "unlink", "rename"]);

type PermissionScope = Pick<SandboxPaths, "home" | "projects" | "blocked" | "writable" | "readOnly" | "planning" | "writeScope" | "closeHome" | "certificates"> & { tmp?: string };
export interface FilesystemRefusal { path: string; kind: "path" | "os"; operation?: "read" | "write" }

function permissionPaths(output: string) {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = PERMISSION.exec(line);
    if (!match) return [];
    const quoted = [...line.matchAll(/['"]((?:\/|~\/)[^'"]+)['"]/g)];
    if (quoted.length > 1) return [];
    const suffix = line.slice(match.index + match[0].length);
    const named = quoted[0]?.[1] ??
      line.slice(0, match.index).match(/((?:\/|~\/)[^:\r\n]+):\s*$/)?.[1] ??
      suffix.match(/(?:^|[: ,])((?:\/|~\/)[^:\r\n]+)$/)?.[1];
    if (!named || /\s(?:to|->)\s(?:\/|~\/)/.test(named)) return [];
    const command = line.match(/^(?:[^:\s]*\/)?([\w.-]+):/)?.[1];
    const syscall = suffix.match(/, ([a-z]+)\b/i)?.[1];
    const verb = syscall ?? command ?? "";
    const readOnly = /read-only file system/i.test(match[0]);
    const operation = readOnly || WRITE_OPERATIONS.has(verb) ? "write" as const
      : READ_OPERATIONS.has(verb) ? "read" as const : undefined;
    return [{ path: named.trim(), operation, readOnly, unlink: UNLINK_OPERATIONS.has(verb) }];
  });
}

export function filesystemRefusals(output: string, scope: PermissionScope, platform = process.platform): FilesystemRefusal[] {
  if (platform !== "darwin" && platform !== "linux") return [];
  const paths = permissionPaths(output);
  if (!paths.length) return [];
  const protection = protectedPaths(scope.projects.filter((project) => !scope.blocked.some((root) => within(root, project))), scope.home, platform);
  const inside = (roots: string[], item: string) => roots.some((root) => within(root, item));
  const results = new Map<string, FilesystemRefusal>();
  const compile = (exceptions: boolean) => scope.projects.flatMap((root) => SECRET_PATTERNS
    .filter((pattern) => pattern.startsWith("!") === exceptions)
    .map((pattern) => new RegExp(patternRegex(root, exceptions ? pattern.slice(1) : pattern))));
  const secrets = compile(false);
  const exceptions = compile(true);
  for (const refusal of paths) {
    const item = path.normalize(refusal.path.startsWith("~/") ? path.join(scope.home, refusal.path.slice(2)) : refusal.path);
    const readDenied = protection.denies(item) || inside(scope.blocked, item) ||
      Boolean(scope.closeHome && within(scope.home, item) && !inside(scope.projects, item) && !inside(homeReadable(scope.home), item));
    const writeDenied = !(scope.tmp && within(scope.tmp, item)) && Boolean(scope.planning || !inside(scope.writeScope ?? scope.writable, item) || inside(scope.readOnly, item));
    const secret = secrets.some((pattern) => pattern.test(item));
    const readableException = scope.certificates?.includes(item) || exceptions.some((pattern) => pattern.test(item));
    const deniedRead = readDenied || (secret && !readableException);
    const deniedWrite = readDenied || secret || writeDenied;
    const anchor = platform === "darwin" && refusal.unlink && protection.parents.has(item);
    const provenSandbox = deniedRead || anchor || (refusal.operation === "write" && (secret || Boolean(scope.tmp && writeDenied)));
    if (provenSandbox) results.set(item, { kind: "path", path: item, operation: refusal.operation });
    else if (platform === "darwin" && !refusal.readOnly && (refusal.operation === "read" || !deniedWrite))
      results.set(item, { kind: "os", path: item, operation: refusal.operation });
  }
  return [...results.values()];
}

/** Error lines of a command that tried to go online without the network. */
const OFFLINE =
  /couldn't connect to server|failed to connect to|could not resolve host|getaddrinfo|ENOTFOUND|EAI_AGAIN|connect EPERM|network is unreachable|temporary failure in name resolution|nodename nor servname|urlopen error \[Errno 1\]|FetchError: request to/i;
export const triedNetwork = (output: string) => OFFLINE.test(output);

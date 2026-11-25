/**
 * What "Always allow" remembers for a shell command: its key. A later command whose keys are all allowed runs without
 * asking.
 * - A program with a known subcommand keys on both (`npm test`, `git status`). Any other command is its own key.
 * - A key never covers code handed to a program. An interpreter keys on the script or module it runs, and inline code
 *   makes the whole command the key. Programs that run other commands or open other apps (`env`, `sudo`, `open`) and
 *   shell reserved words have no key.
 * - Leading environment assignments stay in the key. Programs that only make names or read and print are their own key.
 * - A chain has a key per part. Substitution, redirection to a file and subshells have no key and always ask.
 * Shared by the renderer (the approval card names the key) and the harness (shell needsApproval).
 */

/** Redirections that write nothing: one stream into another, or into /dev/null. */
const HARMLESS_REDIRECT = /\s*(?:\d*|&)>>?\s*(?:&\d+|\/dev\/null)(?=\s|$|[;&|])/g;
/** What makes a command's effect depend on more than its words. */
const OPAQUE = /`|\$\(|[<>()]/;
/** What separates a chain's parts; captured, since the part after a `|` reads the part before it. */
const CHAIN = /(\|\||&&|[;|&\n])/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WORD = /^[A-Za-z0-9][\w:@+-]*$/;
/**
 * Programs whose next word is a subcommand, and subcommands that take one more. The key stops after the last of them.
 * The entries are from opencode's table of the same (ARITY in packages/core/src/shell/parse.ts), keeping the tools a
 * project uses without the network; a program not here is remembered one whole command at a time.
 */
const SUBCOMMANDS = new Set([
  "bazel",
  "cargo",
  "cmake",
  "composer",
  "git",
  "git config",
  "git remote",
  "git stash",
  "go",
  "gradle",
  "make",
  "mvn",
  "ng",
  "npm",
  "nx",
  "pip",
  "pipenv",
  "pnpm",
  "poetry",
  "rake",
  "rustup",
  "swift",
  "turbo",
  "yarn",
]);
/** Programs whose arguments are names to make: allowing `mkdir build` allows making folders. */
const NAMES_FOLLOW = new Set(["mkdir", "touch"]);
/**
 * Programs that only read and print, with no option that runs or writes anything: their name is the key, so allowing
 * `tail -20` allows `tail -5`. Among the checks Approve for me runs (shell.ts CHECKS), `rg` (--pre runs a program),
 * `tree` (-o writes a file), `find` (-exec, -delete) and `date` (sets the clock) are left out.
 */
const READS = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "grep", "file", "stat", "du", "which", "echo", "whoami", "uname"]);
/** Interpreters: their first argument is the code they run (or, for bun and deno, a subcommand). */
const INTERPRETER = /^(python[\d.]*|node|bun|deno|ruby|perl|php|lua|sh|bash|zsh|dash|ksh|fish|tsx|ts-node)$/;
/** A script an interpreter runs: a file path, or a plain word. */
const SCRIPT = /^[\w@+:.\/][\w@+:.\/-]*$/;
const MODULE = /^[A-Za-z_][\w.]*$/;
/** Programs that run the command after them, and subcommands that do. */
const RUNS_NEXT = new Set(["npx", "bunx", "pnpx", "uvx"]);
const RUN = new Set(["run", "exec", "dlx", "x"]);
/** Programs that run a command given in their arguments, as root or not, or open files in other apps: they never have a key. */
const NEVER = new Set(["env", "exec", "eval", "source", ".", "command", "builtin", "xargs", "nohup", "timeout", "nice", "caffeinate", "sudo", "open", "osascript", "doas", "pkexec", "setsid", "systemd-run", "xdg-open", "gio"]);
/** zsh's reserved words (zshmisc, RESERVED WORDS), which cover bash's. None is a command that stands alone. */
const RESERVED = new Set(
  "do done esac then elif else fi for case if while function repeat time until select coproc nocorrect foreach end ! [[ { } declare export float integer local readonly typeset".split(" ")
);
/** The longest key a request carries (harness/agent allowedOf) and a project keeps (lib/permissions cleanRules). */
export const MAX_KEY = 300;

/**
 * The key of a command that starts with its program, or undefined when it has none. `piped` says the command reads
 * another's output.
 */
function programKey(words: string[], piped: boolean): string | undefined {
  const [program, sub, ...rest] = words;
  if (!program || program.startsWith("-") || /["'$*?=]/.test(program)) return undefined;
  // What must not be remembered goes by the file's name, wherever it is. What may be remembered broadly (READS,
  // SUBCOMMANDS) goes by the bare name only: a path can lead to any file.
  const name = program.slice(program.lastIndexOf("/") + 1);
  if (NEVER.has(name) || RESERVED.has(name)) return undefined;
  const whole = words.join(" ");
  if (NAMES_FOLLOW.has(program) || READS.has(program)) return program;
  if (RUNS_NEXT.has(name)) return then(program, words.slice(1), whole, piped);
  if (sub && RUN.has(sub)) return rest.length ? then(`${program} ${sub}`, rest, whole, piped) : `${program} ${sub}`;
  if (INTERPRETER.test(name)) {
    if (sub === "-m" && rest[0] && MODULE.test(rest[0])) return `${program} -m ${rest[0]}`;
    // `deno eval` takes its code inline.
    if (sub && SCRIPT.test(sub) && sub !== "eval") return `${program} ${sub}`;
    // No script named. The code is inline, which is that command only, or it is read from standard input, which is
    // empty for a command alone and whatever a pipe sends otherwise.
    return sub && !piped ? whole : undefined;
  }
  let head = program;
  let at = 1;
  while (SUBCOMMANDS.has(head)) {
    if (at >= words.length) return head;
    // An option or a path where the subcommand goes.
    if (!WORD.test(words[at])) return whole;
    head += ` ${words[at++]}`;
  }
  return at > 1 ? head : whole;
}

/** `head` followed by the key of the command in `words`; the whole command when that is an option or the folder itself (`go run .`). */
function then(head: string, words: string[], whole: string, piped: boolean): string | undefined {
  if (words[0]?.startsWith("-") || words[0] === ".") return whole;
  const key = programKey(words, piped);
  return key && `${head} ${key}`;
}

/** The key of one simple command, or undefined when it has none. */
function keyOf(part: string, piped: boolean): string | undefined {
  const words = part.trim().split(/\s+/).filter(Boolean);
  let at = 0;
  for (; at < words.length && ASSIGNMENT.test(words[at]); at++);
  const key = programKey(words.slice(at), piped);
  const full = key && [...words.slice(0, at), key].join(" ");
  return full && full.length <= MAX_KEY ? full : undefined;
}

/** The distinct keys of every part of the command, in order; empty when the command cannot be remembered. */
export function commandKeys(command: string): string[] {
  const text = command.replace(HARMLESS_REDIRECT, "");
  if (!text.trim() || OPAQUE.test(text)) return [];
  const keys: string[] = [];
  // Parts at even places, the separator after each at the odd one. `|&` splits into `|`, an empty part and `&`.
  const pieces = text.split(CHAIN);
  let piped = false;
  for (let at = 0; at < pieces.length; at += 2) {
    if (pieces[at].trim()) {
      const key = keyOf(pieces[at], piped);
      if (!key) return [];
      if (!keys.includes(key)) keys.push(key);
      piped = false;
    }
    if (pieces[at + 1] === "|") piped = true;
  }
  return keys;
}

/** The key of the command's first part, which the approval card names; "" when it cannot be remembered. */
export const commandKey = (command: string): string => commandKeys(command)[0] ?? "";

/** Off on Windows: keys are read as POSIX shell, and a PowerShell command could do more than its key says. */
export const commandKeysApply = (platform: string | undefined) => platform !== "win32";

/** Whether the command runs without asking: every part's key is allowed. */
export function coveredBy(command: string, allowed: ReadonlySet<string>): boolean {
  const keys = commandKeys(command);
  return keys.length > 0 && keys.every((key) => allowed.has(key));
}

/**
 * File tools for project folders. Every call resolves the real path first, so a symbolic link cannot
 * reach outside a project folder, then checks the effective folder access before touching the file.
 * Denials explain the permission instead of claiming the target is missing (Endurance spec: project-controls.md).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import {
  accessFor,
  displayPath,
  folderLabels,
  inheritedFrom,
  rootOf,
  within,
  ACCESS_LABEL,
  MAX_WORKSPACE_PATH,
  type Access,
  type WorkspacePolicy,
} from "../lib/workspace-policy";
import { agentWrite, contentHash, keepCopy, MAX_COPY, nextSequence } from "./file-copies";
import { MAC_FOLDER_DENIED, isPermissionError } from "../lib/os-permissions";
import { PROTECTED_FOLDER, protectedPaths, protectedRealpath } from "./protected-paths";
import { ABSENT } from "../lib/file-undo";

export const IGNORED = new Set([".git", "node_modules", ".DS_Store", ".next", "dist", "out", "out-dev", "build", "coverage", ".venv", "__pycache__", ".cache"]);
/** Generated files whose matches are noise in a search. They can still be listed and read. */
const UNSEARCHED = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "Cargo.lock", "poetry.lock", "uv.lock", "Gemfile.lock", "composer.lock", "go.sum"]);

/**
 * Files that usually hold credentials, in .gitignore syntax. The agent sees that they exist but cannot read,
 * search or change them, whatever the folder's access; examples and templates stay readable.
 */
export const SECRET_PATTERNS = [
  ".env",
  ".env.*",
  "*.env",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.dist",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "!*.pub",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  "credentials.json",
  "service-account*.json",
  "secrets.json",
  "secrets.yml",
  "secrets.yaml",
  ".secrets",
  "*.tfvars",
  "terraform.tfstate*",
  ".aws/",
  ".ssh/",
  ".gnupg/",
  ".docker/config.json",
  ".kube/config",
];
const secretRules = ignore().add(SECRET_PATTERNS);
/** Characters one read returns when the caller gives no size; the agent sizes reads to the room it has. */
const DEFAULT_READ = 16_000;
const MAX_SEARCH_BYTES = 1_000_000;
const MAX_SEARCH_FILES = 2_000;
/** Files looked at for @ mentions, which read names only. */
const MAX_MENTION_FILES = 10_000;
const MAX_SEARCH_TERMS = 6;
const LINES_PER_FILE = 3;
const MAX_WRITE = 512_000;
/** The most one delete may keep as copies for undoing, as much as one attached document; past it nothing is deleted. */
export const MAX_DELETE = 200 * 1024 * 1024;

export interface SearchFile {
  path: string;
  /** How many of the query's words the file contains, in its path or its lines. */
  terms: number;
  /** Matching lines in the whole file; `lines` keeps the best few. */
  count: number;
  lines: { line: number; text: string }[];
}

/**
 * Where a word may start in a line: each name's start and its camelCase, digit and snake_case parts, in lower
 * case. "ArrowDownIcon" gives "arrowdownicon", "downicon" and "icon", so "down" matches it and "dropdown" does not.
 */
export function wordStarts(text: string) {
  const starts: string[] = [];
  for (const [name] of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (let index = 0; index < name.length; index++) {
      const [before, here, after] = [name[index - 1], name[index], name[index + 1]];
      const upper = (char?: string) => Boolean(char && /\p{Lu}/u.test(char));
      const lower = (char?: string) => Boolean(char && /\p{Ll}/u.test(char));
      const digit = (char?: string) => Boolean(char && /\p{N}/u.test(char));
      if (index === 0 || (upper(here) && (lower(before) || digit(before) || (upper(before) && lower(after)))) || (digit(here) && !digit(before)))
        starts.push(name.slice(index).toLowerCase());
    }
  }
  return starts;
}

/** Plain ASCII words match where a word starts; anything else, such as "bottom-4" or Korean, matches anywhere. */
function matching(terms: string[], text: string) {
  const lower = text.toLowerCase();
  let starts: string[] | undefined;
  return terms.filter((term) => {
    if (!/^[a-z0-9]+$/.test(term)) return lower.includes(term);
    if (!lower.includes(term)) return false;
    starts ??= wordStarts(text);
    return starts.some((start) => start.startsWith(term));
  });
}

/** Query words, so "scroll down arrow" finds code that never has that exact phrase. */
export const searchTerms = (query: string) =>
  [
    ...new Set(
      String(query ?? "")
        .toLowerCase()
        .split(/\s+/)
        .map((word) => word.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, ""))
        .filter((word) => word.length >= 2)
    ),
  ].slice(0, MAX_SEARCH_TERMS);

/** Where an edit goes: the characters `start` to `end` of the file give way to `insert`. */
interface Span {
  start: number;
  end: number;
  insert: string;
}

const toLF = (text: string) => text.replace(/\r\n/g, "\n");
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];

/** The file's own line ending, so a replacement typed with "\n" does not mix endings into a CRLF file. */
function lineEnding(text: string) {
  const crlf = text.split("\r\n").length - 1;
  return crlf > 0 && crlf * 2 >= text.split("\n").length - 1 ? "\r\n" : "\n";
}

/**
 * The replacement moved to the file's indentation when the model's first line differs from it by a prefix, as when
 * it dropped or added a level. Only lines that start with the model's indentation move; blank lines stay blank.
 */
function reindent(lines: string[], from: string, to: string) {
  if (from === to || !(to.startsWith(from) || from.startsWith(to))) return lines;
  return lines.map((line) => (line.trim() && line.startsWith(from) ? to + line.slice(from.length) : line));
}

/**
 * Every place `find` matches in `text`, trying looser comparisons only when stricter ones find nothing, as Codex's
 * apply_patch seeks lines: small models drop trailing spaces, shift indentation, and never see the "\r" of a CRLF
 * file. The first stage that finds anything decides, so text that is ambiguous there is refused rather than
 * matched more loosely. The loose stages match whole lines only, never part of one.
 */
function locate(text: string, find: string, replace: string): Span[] {
  const eol = lineEnding(text);
  const withEnding = (value: string) => toLF(value).replace(/\n/g, eol);

  // a. Exact.
  const exact: Span[] = [];
  for (let at = text.indexOf(find); at >= 0 && exact.length < 2; at = text.indexOf(find, at + 1))
    exact.push({ start: at, end: at + find.length, insert: eol === "\n" ? replace : withEnding(replace) });
  if (exact.length) return exact;

  // b. Line endings ignored. Offsets map back to the file by counting the "\r"s dropped before them.
  const flat = toLF(text);
  const needle = toLF(find);
  if (flat !== text || needle !== find) {
    const dropped: number[] = [];
    for (let at = text.indexOf("\r\n"); at >= 0; at = text.indexOf("\r\n", at + 2)) dropped.push(at - dropped.length);
    const original = (at: number) => at + dropped.filter((index) => index < at).length;
    const spans: Span[] = [];
    for (let at = flat.indexOf(needle); at >= 0 && spans.length < 2; at = flat.indexOf(needle, at + 1))
      spans.push({ start: original(at), end: original(at + needle.length), insert: withEnding(replace) });
    if (spans.length) return spans;
  }

  // c, d. Line by line, a run of whole file lines. A trailing newline in `find` ends the run at a line end.
  const lines = text.split("\n");
  const wanted = needle.split("\n");
  let body = toLF(replace);
  if (wanted.length > 1 && wanted.at(-1) === "") {
    wanted.pop();
    if (body.endsWith("\n")) body = body.slice(0, -1);
  }
  // Blank lines alone would match any blank lines.
  const anchor = wanted.findIndex((line) => line.trim());
  if (anchor < 0) return [];
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  const span = (at: number, insert: string[]): Span => {
    const last = lines[at + wanted.length - 1];
    // The matched lines' own ending, "\r" included, stays in place.
    const end = starts[at + wanted.length - 1] + last.length - (last.endsWith("\r") ? 1 : 0);
    return { start: starts[at], end, insert: insert.join(eol) };
  };
  const stages = [
    { same: (a: string, b: string) => a.trimEnd() === b.trimEnd(), indent: false },
    { same: (a: string, b: string) => a.trim() === b.trim(), indent: true },
  ];
  for (const { same, indent } of stages) {
    const found: number[] = [];
    for (let at = 0; at + wanted.length <= lines.length && found.length < 2; at++)
      if (wanted.every((line, index) => same(lines[at + index], line))) found.push(at);
    if (!found.length) continue;
    return found.map((at) =>
      span(at, indent ? reindent(body.split("\n"), indentOf(wanted[anchor]), indentOf(lines[at + anchor])) : body.split("\n"))
    );
  }
  return [];
}

/** Most characters of file lines a failed edit shows back, and of any one of them. */
const MAX_HINT = 1_500;
const MAX_HINT_LINE = 200;

/**
 * The file lines most like `find`, for an edit that matched nothing, so the model can copy the real text instead of
 * guessing again. Compares as locate's loosest stage does, lines equal after trim: the window of find's length that
 * holds the most of find's lines, ties to the first. Lines without a letter or digit, such as "}" or blank ones, are
 * not counted, as they match almost anywhere. Nothing when no line is shared.
 */
const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/**
 * With no line of find in the file as written, the line sharing most of its words, with the lines around it: a long
 * paragraph copied with one character changed (an arrow, a dash) matched no line whole and got no hint at all.
 */
function closestByWords(lines: string[], find: string): { line: number; text: string } | undefined {
  const wanted = wordsOf(find);
  if (wanted.size < 3) return undefined;
  let best = 0;
  let at = -1;
  lines.forEach((line, index) => {
    const words = wordsOf(line);
    let shared = 0;
    for (const word of words) if (wanted.has(word)) shared++;
    const score = shared / Math.max(1, Math.min(wanted.size, words.size));
    if (shared >= 3 && score > best) [best, at] = [score, index];
  });
  if (at < 0 || best < 0.5) return undefined;
  const from = Math.max(0, at - 1);
  const shown = lines.slice(from, at + 2).map((line) => (line.length > MAX_HINT_LINE ? `${line.slice(0, MAX_HINT_LINE)}…` : line));
  return { line: from + 1, text: shown.join("\n").slice(0, MAX_HINT) };
}

function closest(text: string, find: string): { line: number; text: string } | undefined {
  const lines = toLF(text).split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const wanted = toLF(find).split("\n");
  if (wanted.length > 1 && wanted.at(-1) === "") wanted.pop();
  const need = new Map<string, number>();
  for (const line of wanted) if (/[\p{L}\p{N}]/u.test(line)) need.set(line.trim(), (need.get(line.trim()) ?? 0) + 1);
  if (!need.size) return undefined;
  // A sliding window: each of find's lines counts once, so a line repeated in the file does not count twice.
  const size = Math.min(wanted.length, lines.length);
  const have = new Map<string, number>();
  let score = 0;
  const count = (line: string, by: 1 | -1) => {
    const key = line.trim();
    const limit = need.get(key);
    if (!limit) return;
    const now = have.get(key) ?? 0;
    if (by === 1 ? now < limit : now <= limit) score += by;
    have.set(key, now + by);
  };
  let best = 0;
  let at = 0;
  for (let index = 0; index < lines.length; index++) {
    count(lines[index], 1);
    if (index >= size) count(lines[index - size], -1);
    if (index + 1 >= size && score > best) [best, at] = [score, index + 1 - size];
  }
  if (!best) return closestByWords(lines, find);
  // Start at the window's first shared line, with one line before it, so the match is not shown at the bottom.
  while (!need.has(lines[at].trim())) at++;
  const from = Math.max(0, at - 1);
  const shown: string[] = [];
  let used = 0;
  for (const line of lines.slice(from, from + wanted.length + 2)) {
    const cut = line.length > MAX_HINT_LINE ? `${line.slice(0, MAX_HINT_LINE)}…` : line;
    if (shown.length && used + cut.length + 1 > MAX_HINT) break;
    shown.push(cut);
    used += cut.length + 1;
  }
  return { line: from + 1, text: shown.join("\n") };
}

/** A piece of a file as `read` returns it. */
export interface FileRead {
  path: string;
  content: string;
  binary: boolean;
  truncated: boolean;
  /** The first and last line it holds, and how many the file has. */
  start: number;
  end: number;
  lines: number;
  /** The line to continue from. */
  next?: number;
  /** Where in the first line it begins, and where the same line goes on, when a line is longer than the room. */
  column?: number;
  nextColumn?: number;
}

export class AccessDenied extends Error {
  constructor(message: string, readonly target: string, readonly level?: "none" | "read" | "secret") {
    super(message);
  }
}

export interface Entry {
  name: string;
  path: string;
  directory: boolean;
  symlink: boolean;
  /** A credentials file such as .env: listed, but never read, searched or written. */
  secret?: boolean;
  /** Read only where the folder listed is Read & write: it can be read but not changed. */
  readOnly?: boolean;
}

export interface WriteResult {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
  created: boolean;
  /**
   * What undoing needs (./file-copies): the file before the change, kept as `attachment:<id>`, or null when the
   * change created it. Left out when no copy could be kept.
   */
  before?: string | null;
  /** SHA-256 of the file before the change; left out when it did not exist. */
  beforeHash?: string;
  /** SHA-256 of what was written, or ABSENT when the change deleted the file. */
  after: string;
  /** The change deleted the file. */
  deleted?: boolean;
}

async function real(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(target);
    if (parent === target) throw error;
    return path.join(await real(parent), path.basename(target));
  }
}

export class Workspace {
  private readonly labels: Map<string, string>;
  private readonly gitignores = new Map<string, Promise<Ignore | undefined>>();
  /** When this was made: a chat rewound since refuses this run's writes (./file-copies). */
  private readonly started = nextSequence();
  /**
   * What the model has seen of each file: real path to the SHA-256 of its bytes when last read or written. Owned by
   * the caller, since it outlives this per-request Workspace across a paused and resumed run. Unset, writes are not checked.
   */
  private reads?: Map<string, string>;
  /** Edits whose text was not found, per real path, so a model stuck on one file is told another way. */
  private readonly misses = new Map<string, number>();
  constructor(readonly policy: WorkspacePolicy, readonly protection = protectedPaths(policy.folders.filter(({ access }) => access !== "none").map(({ path }) => path))) {
    this.labels = folderLabels(policy);
  }

  private protect(absolute: string) {
    if (this.protection.denies(absolute)) throw new AccessDenied(PROTECTED_FOLDER, this.label(absolute), "none");
  }

  private readFailure(error: unknown, shown: string): never {
    if (this.protection.platform === "darwin" && isPermissionError(error)) throw new Error(MAC_FOLDER_DENIED, { cause: error });
    if ((error as NodeJS.ErrnoException)?.code === "ENDURANCE_PROTECTED") throw new AccessDenied(PROTECTED_FOLDER, shown, "none");
    throw error;
  }

  private realPath(absolute: string) {
    return this.protection.roots.length ? protectedRealpath(absolute, this.protection) : real(absolute);
  }

  /** The folder's own .gitignore. Nested .gitignore files are not read. */
  private gitignore(root: string) {
    let rules = this.gitignores.get(root);
    if (!rules) {
      rules = this.realPath(path.join(root, ".gitignore")).then((file) => {
        this.protect(file);
        return accessFor(this.policy, file) === "none" ? "" : fs.readFile(file, "utf8");
      }).then(
        (text) => ignore().add(text),
        () => undefined
      );
      this.gitignores.set(root, rules);
    }
    return rules;
  }

  /**
   * Whether outlines and searches leave a path out: dependencies, build output and what the folder's
   * .gitignore excludes. Listing and reading such a path by name still works.
   */
  private async hidden(absolute: string, directory: boolean) {
    if (IGNORED.has(path.basename(absolute))) return true;
    const root = rootOf(this.policy, absolute);
    if (!root || root.path === absolute) return false;
    const relative = path.relative(root.path, absolute);
    return Boolean((await this.gitignore(root.path))?.ignores(directory ? `${relative}/` : relative));
  }

  /**
   * Whether a path matches SECRET_PATTERNS. Measured from above the folder, so a project folder such as .ssh
   * counts too. Tried as a folder as well, since a path checked before it is opened may be either.
   */
  secret(absolute: string) {
    const root = rootOf(this.policy, absolute);
    if (!root) return false;
    const relative = path.relative(this.protection.selected(root.path) ? root.path : path.dirname(root.path), absolute).split(path.sep).join("/");
    if (!relative) return false;
    return secretRules.ignores(relative) || secretRules.ignores(`${relative}/`);
  }

  get empty() {
    return this.policy.folders.length === 0;
  }

  /**
   * Accepts "folder/relative/path" as shown to the model, or an absolute path inside a folder. Spaces around it are
   * dropped unless `exact`, since a model's path may carry stray whitespace.
   */
  resolve(input: string, exact = false): string {
    const raw = String(input ?? "");
    const value = (exact ? raw : raw.trim()).replace(/^\.\/+/, "");
    if (!value || value.includes("\0")) throw new AccessDenied("Choose a file or folder inside this project.", value);
    if (path.isAbsolute(value)) {
      const absolute = path.resolve(value);
      if (!rootOf(this.policy, absolute)) throw new AccessDenied(`${value} is outside this project's folders.`, value);
      return absolute;
    }
    const [head, ...rest] = value.split("/");
    const folder =
      this.policy.folders.find((item) => this.labels.get(item.path) === head) ??
      (this.policy.folders.length === 1 ? this.policy.folders[0] : undefined);
    if (!folder) throw new AccessDenied(`${head} is not one of this project's folders.`, value);
    const relative = this.labels.get(folder.path) === head ? rest.join("/") : value;
    const absolute = path.resolve(folder.path, relative);
    if (!within(folder.path, absolute)) throw new AccessDenied(`${value} is outside this project's folders.`, value);
    return absolute;
  }

  /** Tracks reads in `reads`, so write refuses to replace a file the model has not seen as it now is. */
  useReads(reads: Map<string, string>) {
    this.reads = reads;
    return this;
  }

  label(absolute: string) {
    return displayPath(this.policy, absolute);
  }

  /** A name may begin or end with a space, as a folder named "notes " does: the path as given wins when it exists. */
  private async locate(input: string) {
    const raw = String(input ?? "");
    if (raw.trim() !== raw)
      try {
        const exact = this.resolve(raw, true);
        this.protect(exact);
        await this.realPath(exact);
        await fs.lstat(exact);
        return exact;
      } catch {
        // Not there as given: stray whitespace, dropped below.
      }
    return this.resolve(raw);
  }

  async childPath(input: string, access: "read" | "write") {
    return (await this.check(input, access)).resolved;
  }

  static forReplyLinks(policy: WorkspacePolicy) {
    return new Workspace(policy, protectedPaths([]));
  }

  async replyPaths(inputs: string[]) {
    const results = new Map<string, { path: string; relative: string; directory: boolean; size: number }>();
    inputs = inputs.filter((value) => typeof value === "string" && value.length > 0 && value.length <= MAX_WORKSPACE_PATH);
    const names = new Set(inputs.filter((input) => !input.includes("/") && !input.includes(path.sep)));
    const candidates = new Map<string, Set<string>>();
    const add = (input: string, file: string) => {
      if (!candidates.has(input)) candidates.set(input, new Set());
      candidates.get(input)!.add(file);
    };
    for (const input of inputs) {
      if (path.sep === "/" && /^(?:[a-z]:[\\/]|\\\\)/i.test(input)) { names.delete(input); continue; }
      if (!input || input.includes("\0") || input.split(/[\\/]/).includes("..")) continue;
      if (path.isAbsolute(input)) add(input, input);
      else {
        const [head] = input.split("/");
        const named = [...this.labels].find(([, label]) => label === head);
        if (named) add(input, this.resolve(input));
        if (!named || !input.includes("/")) {
          for (const folder of this.policy.folders) add(input, path.resolve(folder.path, input));
        }
      }
    }
    // Bare names need a complete search to prove uniqueness. Share one bounded walk across the batch.
    let visited = 0;
    const walk = async (directory: string, ancestors: Set<string>): Promise<void> => {
      if (visited >= MAX_MENTION_FILES) return;
      const real = await this.childPath(directory, "read").catch(() => undefined);
      if (!real || ancestors.has(real)) return;
      const next = new Set(ancestors).add(real);
      const entries = await fs.readdir(real, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (++visited >= MAX_MENTION_FILES) return;
        const file = path.join(directory, entry.name);
        if (names.has(entry.name)) add(entry.name, file);
        if (entry.isDirectory() || entry.isSymbolicLink()) await walk(file, next);
      }
    };
    if (names.size) for (const folder of this.policy.folders) await walk(folder.path, new Set());
    for (const [input, paths] of candidates) {
      if (names.has(input) && visited >= MAX_MENTION_FILES) continue;
      for (const file of paths) {
        try {
          const { resolved } = await this.check(file, "read");
          const stat = await fs.stat(resolved);
          if (!stat.isFile() && !stat.isDirectory()) continue;
          await fs.access(resolved, fs.constants.R_OK | (stat.isDirectory() ? fs.constants.X_OK : 0));
          if (results.has(input)) { results.delete(input); break; }
          const root = rootOf(this.policy, file)!;
          results.set(input, { path: file, relative: path.relative(root.path, file) || ".", directory: stat.isDirectory(), size: stat.size });
        } catch { /* A mention cannot disclose a missing or inaccessible path. */ }
      }
    }
    return results;
  }

  async shellFileStamps(roots: string[], signal?: AbortSignal) {
    const stamps = new Map<string, string>();
    const walk = async (file: string): Promise<void> => {
      signal?.throwIfAborted();
      if (this.protection.denies(file) || accessFor(this.policy, file) !== "write" || this.secret(file)) return;
      const stat = await fs.lstat(file, { bigint: true }).catch(() => undefined);
      if (!stat) return;
      if (stat.isDirectory()) {
        const names = await fs.readdir(file).catch(() => []);
        for (const name of names) if (!IGNORED.has(name)) await walk(path.join(file, name));
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        stamps.set(file, `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
      }
    };
    for (const root of roots) {
      const checked = await this.check(root, "write").catch(() => undefined);
      if (checked) await walk(checked.resolved);
    }
    return stamps;
  }

  async shellDirectory(input: string) {
    const { absolute, resolved, shown } = await this.check(input, "read");
    if (!(await fs.stat(resolved).catch((error: unknown) => this.missing(error, absolute, shown)))?.isDirectory())
      throw new AccessDenied(`${shown} is no longer an accessible folder.`, shown);
    const root = rootOf(this.policy, resolved)!;
    const access: "read" | "write" = accessFor(this.policy, absolute) === "write" && accessFor(this.policy, resolved) === "write" ? "write" : "read";
    return { cwd: resolved, label: shown, folder: await this.realPath(root.path).catch((error: unknown) => this.readFailure(error, shown)), folderName: this.label(root.path), access };
  }

  async uploadPath(input: string) {
    const { resolved, shown } = await this.check(input, "read");
    if (!(await fs.stat(resolved).catch((error: unknown) => this.readFailure(error, shown))).isFile()) throw new AccessDenied("Choose a project file to upload.", shown);
    return resolved;
  }

  /** `contents` is false only for listing, which shows names inside a secrets folder but nothing in them. */
  private async check(input: string, need: "read" | "write", contents = true) {
    const absolute = await this.locate(input);
    this.protect(absolute);
    const shown = this.label(absolute);
    const insensitive = this.protection.platform === "darwin" || this.protection.platform === "win32";
    const lexical = accessFor(this.policy, absolute, insensitive);
    if (lexical === "none" || (need === "write" && lexical === "read")) throw new AccessDenied(this.refusal(absolute, shown, lexical), shown, lexical);
    const resolved = await this.realPath(absolute).catch((error: unknown) => this.readFailure(error, shown));
    this.protect(resolved);
    // A link may point elsewhere: both the lexical and the real location must be allowed.
    const levels = [lexical, accessFor(this.policy, resolved, insensitive)];
    const level = levels.includes("none") ? "none" : levels.includes("read") ? "read" : "write";
    if (level === "none") throw new AccessDenied(this.refusal(absolute, shown, "none"), shown, "none");
    if (contents && (this.secret(absolute) || this.secret(resolved)))
      throw new AccessDenied(`${shown} looks like a secrets file, such as .env or a private key. You cannot open or change it; ask the user for the value you need.`, shown, "secret");
    if (need === "write" && level !== "write")
      throw new AccessDenied(this.refusal(absolute, shown, "read"), shown, "read");
    return { absolute, resolved, shown };
  }

  /**
   * Why a path was refused, written for a small model: where the setting is (the path itself or a
   * folder above it), that it is the person's setting rather than an error, that No access paths are hidden from
   * listings, and what to do instead. "Its folder is set to No access" alone was read as "the file does not exist".
   * It says the setting holds for now and the user can change it, never "do not try again": the person may change
   * the access between messages, and the folder list of the next request shows it.
   */
  private refusal(absolute: string, shown: string, level: "none" | "read") {
    const parent = inheritedFrom(this.policy, absolute);
    const where = parent && parent.access === level ? `the folder ${this.label(parent.path)}, which contains ${shown},` : shown;
    if (level === "none")
      return `Not allowed: the user set ${where} to ${ACCESS_LABEL.none}. While it is set so, you cannot open, read or list it, and No access files and folders are hidden from folder listings, so it does not appear there. This is the user's setting, not an error, and they can change it. Tell the user it is set to ${ACCESS_LABEL.none} and go on with what you can read.`;
    return `Not allowed: the user set ${where} to ${ACCESS_LABEL.read}. While it is set so, you can read it but not change, create or delete files there. Tell the user; they can change the folder's access.`;
  }

  /**
   * Files elsewhere in the project with the name of a path that does not exist, for a model that guessed a folder or
   * left out an extension. A No access file or folder with that name is named in `blocked` only when it is in the
   * folder the path names, so the model can tell the user it is set so instead of saying it does not exist. Looking
   * for it across the project would tell any name's location, which No access hides.
   */
  private async alike(absolute: string, limit = 5) {
    const name = path.basename(absolute).toLowerCase();
    const stem = name.replace(/\.[^.]+$/, "");
    const same: string[] = [];
    const close: string[] = [];
    const matches = (item: string) => item === name || (stem.length >= 3 && item.startsWith(`${stem}.`));
    let visited = 0;
    const walk = async (directory: string): Promise<void> => {
      if (this.protection.denies(directory)) return;
      let items;
      try {
        items = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (visited++ >= MAX_SEARCH_FILES || same.length >= limit) return;
        if (item.isSymbolicLink()) continue;
        const child = path.join(directory, item.name);
        if (this.protection.denies(child) || accessFor(this.policy, child) === "none" || (await this.hidden(child, item.isDirectory())) || this.secret(child)) continue;
        if (item.isDirectory()) await walk(child);
        else if (item.name.toLowerCase() === name) same.push(this.label(child));
        else if (matches(item.name.toLowerCase())) close.push(this.label(child));
      }
    };
    for (const folder of this.policy.folders) {
      if (folder.access === "none") continue;
      const checked = await this.check(folder.path, "read", false).catch(() => undefined);
      if (checked) await walk(checked.resolved);
    }
    const blocked: string[] = [];
    const parent = path.dirname(absolute);
    // A path outside every folder is No access too, so the folder must be the project's and open to read.
    if (!this.protection.denies(parent) && accessFor(this.policy, parent) !== "none")
      try {
        const dir = await this.check(parent, "read", false);
        for (const item of await fs.readdir(dir.resolved, { withFileTypes: true })) {
          if (blocked.length >= limit || item.isSymbolicLink() || !matches(item.name.toLowerCase())) continue;
          const child = path.join(parent, item.name);
          if (!this.protection.denies(child) && accessFor(this.policy, child) === "none") blocked.push(`${this.label(child)}${item.isDirectory() ? "/" : ""}`);
        }
      } catch {
        // The folder does not exist either: nothing in it to name.
      }
    return { found: [...same, ...close].slice(0, limit), blocked };
  }

  /** A missing path explains itself and names similar files, instead of a bare ENOENT. */
  private async missing(error: unknown, absolute: string, shown: string): Promise<never> {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.readFailure(error, shown);
    const { found, blocked } = await this.alike(absolute);
    const closed = blocked.map((item) => ` ${item} has that name, but the user set it to ${ACCESS_LABEL.none}, so you cannot open it.`).join("");
    throw new Error(
      `${shown} does not exist.${found.length ? ` Files with that name: ${found.join(", ")}.` : ""}${closed}${found.length || blocked.length ? "" : " List its parent folder or search for the name to find the right path."}`
    );
  }

  /** A folder's entries, folders first, with No access ones left out. `access` is the folder's own. */
  async list(input: string, limit = 200): Promise<{ entries: Entry[]; more: boolean; access: Access }> {
    const { absolute, resolved, shown } = await this.check(input, "read", false);
    const items = await fs.readdir(resolved, { withFileTypes: true }).catch((error: unknown) => this.missing(error, absolute, shown));
    const access = accessFor(this.policy, absolute);
    const entries: Entry[] = [];
    for (const item of items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))) {
      if (IGNORED.has(item.name)) continue;
      const child = path.join(resolved, item.name);
      const level = accessFor(this.policy, child);
      if (this.protection.denies(child) || level === "none") continue;
      entries.push({
        name: item.name,
        path: this.label(child),
        directory: item.isDirectory(),
        symlink: item.isSymbolicLink(),
        ...(this.secret(child) ? { secret: true } : {}),
        ...(level === "read" && access === "write" ? { readOnly: true } : {}),
      });
      if (entries.length > limit) break;
    }
    return { entries: entries.slice(0, limit), more: entries.length > limit, access };
  }

  /**
   * Reads a text file from `from` (a 1-based line, default 1) for up to `max` characters, ending on a whole
   * line. `next` is the line to continue from when more is left.
   */
  /**
   * Files whose shown path contains `query`, for @ mentions in the composer. Only names are read. Leaves out
   * what searches leave out: no-access folders, ignored and .gitignore'd paths, secrets files and links.
   */
  async files(query: string, limit = 30) {
    const needle = String(query ?? "").trim().toLowerCase().slice(0, 200);
    const found: { path: string; rank: number; depth: number }[] = [];
    let visited = 0;
    const walk = async (directory: string): Promise<void> => {
      if (this.protection.denies(directory)) return;
      let items;
      try {
        items = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
        if (visited >= MAX_MENTION_FILES) return;
        if (item.isSymbolicLink()) continue;
        const child = path.join(directory, item.name);
        if (this.protection.denies(child) || accessFor(this.policy, child) === "none" || (await this.hidden(child, item.isDirectory())) || this.secret(child)) continue;
        if (item.isDirectory()) {
          await walk(child);
          continue;
        }
        if (!item.isFile()) continue;
        visited++;
        const shown = this.label(child);
        const name = item.name.toLowerCase();
        // Names that start with the query first, then names that hold it, then folders on the way that do.
        const rank = !needle ? 0 : name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : shown.toLowerCase().includes(needle) ? 2 : -1;
        if (rank >= 0) found.push({ path: shown, rank, depth: shown.split("/").length });
      }
    };
    for (const folder of this.policy.folders) {
      if (folder.access === "none") continue;
      const checked = await this.check(folder.path, "read", false).catch(() => undefined);
      if (checked) await walk(checked.resolved);
    }
    found.sort((a, b) => a.rank - b.rank || a.depth - b.depth || a.path.localeCompare(b.path));
    return { files: found.slice(0, limit).map((file) => file.path), more: found.length > limit || visited >= MAX_MENTION_FILES };
  }

  /**
   * A document's bytes (a PDF, Word or Excel file), checked as read checks a file, for its text to be taken out
   * (tools read). At most `most` bytes, the size an attachment may have.
   */
  async readBytes(input: string, most: number): Promise<{ path: string; resolved: string; bytes: Buffer }> {
    const { absolute, resolved, shown } = await this.check(input, "read");
    const handle = await fs.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
      .catch((error: unknown) => this.missing(error, absolute, shown));
    try {
      const stat = await handle.stat();
      if (stat.isDirectory()) throw new AccessDenied(`${shown} is a folder. List it instead.`, shown);
      if (!stat.isFile()) throw new AccessDenied(`${shown} is not a regular file.`, shown);
      if (stat.size > most) throw new Error(`${shown} is larger than ${Math.round(most / 1024 / 1024)} MB, too large to read.`);
      // A folder or symlink might have been replaced between the policy check and open.
      const current = await this.check(input, "read");
      const now = await fs.stat(current.resolved);
      if (current.resolved !== resolved || now.dev !== stat.dev || now.ino !== stat.ino) throw new Error(`${shown} changed while opening.`);
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size || (await handle.stat()).size !== stat.size) throw new Error(`${shown} changed while reading.`);
      this.reads?.set(resolved, contentHash(bytes));
      return { path: shown, resolved, bytes };
    } finally {
      await handle.close();
    }
  }

  /**
   * The file from line `from`, as much as fits in `max` characters. A line longer than that (minified code, a JSON
   * file on one line) is read in pieces: `column` is where in the starting line to begin, and `nextColumn` where the
   * next piece of the same line starts, so a long line is never left half read with nowhere to go on.
   */
  async read(input: string, from = 1, max = DEFAULT_READ, column = 0): Promise<FileRead> {
    const { absolute, resolved, shown } = await this.check(input, "read");
    const stat = await fs.stat(resolved).catch((error: unknown) => this.missing(error, absolute, shown));
    if (stat.isDirectory()) throw new AccessDenied(`${shown} is a folder. List it instead.`, shown);
    const handle = await fs.open(resolved, "r").catch((error: unknown) => this.readFailure(error, shown));
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, MAX_SEARCH_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (buffer.subarray(0, 8000).includes(0)) return { path: shown, content: "", binary: true, truncated: false, start: 1, end: 0, lines: 0 };
      // A CRLF file reads like any other: models do not copy a shown "\r" back, and edit forgives its absence.
      const all = buffer.toString("utf8").split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
      // A file larger than the buffer may end mid-line; its last line is not counted as whole.
      if (stat.size > buffer.length) all.pop();
      const start = Math.min(Math.max(1, Math.floor(from) || 1), Math.max(1, all.length));
      const limit = Math.max(200, max);
      const first = all[start - 1] ?? "";
      const col = Math.min(Math.max(0, Math.floor(column) || 0), first.length);
      // Any part counts as read: the hash is of the whole file, so a later write knows whether it changed since.
      if (this.reads)
        this.reads.set(resolved, contentHash(stat.size > buffer.length ? await fs.readFile(resolved) : buffer.subarray(0, bytesRead)));
      if (first.length - col > limit) {
        const nextColumn = col + limit;
        return { path: shown, content: first.slice(col, nextColumn), binary: false, truncated: true, start, end: start, lines: all.length, column: col, nextColumn };
      }
      let end = start;
      let size = first.length - col + 1;
      while (end < all.length && size + all[end].length + 1 <= limit) size += all[end++].length + 1;
      const content = [first.slice(col), ...all.slice(start, end)].join("\n");
      const truncated = end < all.length || stat.size > buffer.length || col > 0;
      return { path: shown, content, binary: false, truncated, start, end, lines: all.length, ...(col ? { column: col } : {}), ...(end < all.length ? { next: end + 1 } : {}) };
    } catch (error) {
      this.readFailure(error, shown);
    } finally {
      await handle.close();
    }
  }

  /**
   * Case-insensitive search for the query's words in file paths and lines, grouped by file. Files holding
   * more of the words rank first, so a phrase still finds code that uses only some of them.
   * Restricted folders are skipped before they are traversed; ignored ones too, unless searched by name.
   */
  async search(query: string, input?: string, limit = 10) {
    const terms = searchTerms(query);
    if (!terms.length) throw new AccessDenied("Search for at least two characters.", "");
    const starts = input ? [input] : this.policy.folders.filter((folder) => folder.access !== "none").map((folder) => folder.path);
    const files: SearchFile[] = [];
    const skipped: string[] = [];
    /** The most words any one line of a file holds, the second ranking key. */
    const best = new Map<SearchFile, number>();
    let visited = 0;
    const walk = async (directory: string, filtered: boolean, root = false): Promise<void> => {
      if (this.protection.denies(directory)) return;
      let items;
      try {
        items = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (root && isPermissionError(error)) skipped.push(this.label(directory));
        return;
      }
      for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
        if (visited >= MAX_SEARCH_FILES) return;
        if (item.isSymbolicLink()) continue;
        const child = path.join(directory, item.name);
        if (this.protection.denies(child) || accessFor(this.policy, child) === "none") continue;
        if (filtered ? await this.hidden(child, item.isDirectory()) : IGNORED.has(item.name)) continue;
        if (this.secret(child)) continue;
        if (item.isDirectory()) {
          await walk(child, filtered);
          continue;
        }
        if (!item.isFile() || UNSEARCHED.has(item.name)) continue;
        visited++;
        const shown = this.label(child);
        const found = new Set(matching(terms, shown));
        const lines: { line: number; text: string; hits: number }[] = [];
        try {
          const stat = await fs.stat(child);
          if (stat.size <= MAX_SEARCH_BYTES) {
            const buffer = await fs.readFile(child);
            if (!buffer.subarray(0, 8000).includes(0))
              buffer
                .toString("utf8")
                .split("\n")
                .forEach((text, index) => {
                  const hit = matching(terms, text);
                  if (!hit.length) return;
                  hit.forEach((term) => found.add(term));
                  lines.push({ line: index + 1, text: text.trim().slice(0, 160), hits: hit.length });
                });
          }
        } catch {
          /* Unreadable files are skipped, as a search does not promise every file. */
        }
        if (!found.size) continue;
        const top = lines.toSorted((a, b) => b.hits - a.hits || a.line - b.line).slice(0, LINES_PER_FILE);
        const file = { path: shown, terms: found.size, count: lines.length, lines: top.toSorted((a, b) => a.line - b.line).map(({ line, text }) => ({ line, text })) };
        files.push(file);
        best.set(file, top[0]?.hits ?? 0);
      }
    };
    for (const start of starts) {
      try {
        const checked = await this.check(start, "read");
        await walk(checked.resolved, !(input && (await this.hidden(checked.absolute, true))), true);
      } catch (error) {
        if (isPermissionError(error) || isPermissionError((error as Error).cause)) skipped.push(this.label(start));
        else if (input) throw error;
      }
    }
    files.sort((a, b) => b.terms - a.terms || best.get(b)! - best.get(a)! || b.count - a.count || a.path.localeCompare(b.path));
    return {
      query: terms.join(" "),
      skipped,
      unreadable: this.protection.platform === "darwin" ? MAC_FOLDER_DENIED : "Access was denied.",
      terms,
      files: files.slice(0, limit),
      total: files.length,
      /** No file holds every word: the results are the closest ones. */
      partial: files.length > 0 && files[0].terms < terms.length,
      truncated: files.length > limit || visited >= MAX_SEARCH_FILES,
    };
  }

  /**
   * Replaces one piece of a file. The text must appear exactly once, so a small model cannot change the wrong
   * place or rewrite a whole file to change a line. Whitespace and line-ending drift is forgiven (see locate).
   */
  edit(input: string, find: string, replace: string): Promise<WriteResult> {
    return agentWrite(this.started, () => this.replaceText(input, find, replace));
  }

  private async replaceText(input: string, find: string, replace: string): Promise<WriteResult> {
    const { absolute, resolved, shown } = await this.check(input, "write");
    const bytes = await fs.readFile(resolved).catch((error: unknown) => this.missing(error, absolute, shown));
    const before = bytes.toString("utf8");
    if (!find) throw new Error("Edit needs the exact text to replace.");
    const found = locate(before, find, replace);
    if (!found.length) {
      const misses = (this.misses.get(resolved) ?? 0) + 1;
      this.misses.set(resolved, misses);
      // Earlier tool results are not resent, so the model may have no copy of the file: show it the nearest lines.
      const near = closest(before, find);
      throw new Error(
        `The text to replace is not in ${shown}. Read the file and copy the lines exactly, including spaces.` +
          (misses > 1 ? ` Edits to ${shown} have not matched ${misses} times; read it again and copy the lines exactly, or read it and replace it with write.` : "") +
          (near ? `\n\nClosest lines in ${shown} (from line ${near.line}):\n${near.text}` : "")
      );
    }
    if (found.length > 1) throw new Error(`The text to replace appears more than once in ${shown}. Include more of the surrounding lines.`);
    const [{ start, end, insert }] = found;
    const after = before.slice(0, start) + insert + before.slice(end);
    const written = Buffer.from(after, "utf8");
    if (written.byteLength > MAX_WRITE) throw new AccessDenied("That file is too large to write here.", shown);
    // The exact bytes, kept before the write, so the change can be undone.
    const copy = await keepCopy(bytes);
    await fs.writeFile(resolved, written).catch((error: unknown) => this.readFailure(error, shown));
    // The model knows what it wrote, so a write after its own edit is allowed.
    this.reads?.set(resolved, contentHash(written));
    // One hunk around the lines the replaced span touched, with up to two lines of context on each side.
    const old = before.split("\n");
    const next = after.split("\n");
    let first = before.slice(0, start).split("\n").length - 1;
    let removed = before.slice(start, end).split("\n").length;
    let added = insert.split("\n").length;
    // Lines that came out the same, such as context the model repeated or the line after a trailing newline, are not changes.
    while (removed && added && old[first + removed - 1] === next[first + added - 1]) [removed, added] = [removed - 1, added - 1];
    while (removed && added && old[first] === next[first]) [first, removed, added] = [first + 1, removed - 1, added - 1];
    const top = Math.max(0, first - 2);
    const tail = Math.min(2, old.length - first - removed);
    const row = (mark: string) => (line: string) => mark + line.replace(/\r$/, "");
    const patch = [
      `--- a/${shown}`,
      `+++ b/${shown}`,
      `@@ -${top + 1},${first - top + removed + tail} +${top + 1},${first - top + added + tail} @@`,
      ...old.slice(top, first).map(row(" ")),
      ...old.slice(first, first + removed).map(row("-")),
      ...next.slice(first, first + added).map(row("+")),
      ...old.slice(first + removed, first + removed + tail).map(row(" ")),
    ].join("\n");
    return {
      path: shown,
      additions: added,
      deletions: removed,
      patch,
      created: false,
      ...(copy ? { before: copy } : {}),
      beforeHash: contentHash(bytes),
      after: contentHash(written),
    };
  }

  write(input: string, content: string): Promise<WriteResult> {
    return agentWrite(this.started, () => this.writeText(input, content));
  }

  private async writeText(input: string, content: string): Promise<WriteResult> {
    const text = String(content ?? "");
    const written = Buffer.from(text, "utf8");
    if (written.byteLength > MAX_WRITE) throw new AccessDenied("That file is too large to write here.", input);
    const { resolved, shown } = await this.check(input, "write");
    let bytes: Buffer | undefined;
    try {
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) throw new AccessDenied(`${shown} is a folder.`, shown);
      bytes = await fs.readFile(resolved);
    } catch (error) {
      if (error instanceof AccessDenied) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.readFailure(error, shown);
    }
    // Replacing a file the model has not seen as it now is would drop what it does not know is there; a new file is fine.
    if (bytes !== undefined && this.reads) {
      const seen = this.reads.get(resolved);
      if (seen === undefined) throw new Error(`${shown} already exists and was not read in this request. Read it first, or change part of it with edit.`);
      if (seen !== contentHash(bytes)) throw new Error(`${shown} has changed since it was read. Read it again first.`);
    }
    const previous = bytes?.toString("utf8");
    // The exact bytes, kept before the write, so the change can be undone; a new file is undone by deleting it.
    const copy = bytes === undefined ? null : await keepCopy(bytes);
    // Missing parents are created only after the write check on the final path.
    await fs.mkdir(path.dirname(resolved), { recursive: true }).catch((error: unknown) => this.readFailure(error, shown));
    await fs.writeFile(resolved, written).catch((error: unknown) => this.readFailure(error, shown));
    this.reads?.set(resolved, contentHash(written));
    const before = previous === undefined ? [] : previous.split("\n");
    const after = text.split("\n");
    const patch = [
      `--- ${previous === undefined ? "/dev/null" : `a/${shown}`}`,
      `+++ b/${shown}`,
      `@@ -${before.length ? 1 : 0},${before.length} +1,${after.length} @@`,
      ...before.map((line) => `-${line}`),
      ...after.map((line) => `+${line}`),
    ].join("\n");
    return {
      path: shown,
      additions: after.length,
      deletions: before.length,
      patch,
      created: previous === undefined,
      ...(copy !== undefined ? { before: copy } : {}),
      ...(bytes ? { beforeHash: contentHash(bytes) } : {}),
      after: contentHash(written),
    };
  }

  /**
   * Deletes one file, through the same checks as a write. A copy is kept first so it can be undone like an edit; a
   * file too large to keep a copy of is not deleted. Folders and links are not deleted here.
   */
  delete(input: string): Promise<WriteResult> {
    return agentWrite(this.started, () => this.deleteFile(input));
  }

  /** What deleting a file would keep as its copy, checked as the delete checks it, without deleting anything. */
  async deletable(input: string) {
    const { absolute, resolved, shown } = await this.check(input, "write");
    const stat = await fs.lstat(absolute).catch((error: unknown) => this.missing(error, absolute, shown));
    if (stat.isDirectory()) throw new Error(`${shown} is a folder; delete removes files, not folders.`);
    if (stat.isSymbolicLink()) throw new Error(`${shown} is a link; delete removes files, not links.`);
    if (stat.size > MAX_COPY)
      throw new Error(`${shown} is larger than ${MAX_COPY / 1024 / 1024} MB, too large to keep a copy for undoing. Tell the user; they can delete it themselves.`);
    return { resolved, shown, size: stat.size };
  }

  private async deleteFile(input: string): Promise<WriteResult> {
    const { resolved, shown } = await this.deletable(input);
    const bytes = await fs.readFile(resolved).catch((error: unknown) => this.readFailure(error, shown));
    const copy = await keepCopy(bytes);
    await fs.unlink(resolved).catch((error: unknown) => this.readFailure(error, shown));
    // The removed lines, as a diff shows a deleted file; a binary or very large file is named without its lines.
    const text = bytes.byteLength <= MAX_WRITE && !bytes.subarray(0, 8000).includes(0) ? bytes.toString("utf8") : undefined;
    // A final newline ends the last line rather than starting another.
    const lines = text === undefined || text === "" ? [] : text.replace(/\n$/, "").split("\n");
    const patch = [`--- a/${shown}`, "+++ /dev/null", ...(lines.length ? [`@@ -1,${lines.length} +0,0 @@`, ...lines.map((line) => `-${line}`)] : [])].join("\n");
    return {
      path: shown,
      additions: 0,
      deletions: lines.length,
      patch,
      created: false,
      deleted: true,
      ...(copy ? { before: copy } : {}),
      beforeHash: contentHash(bytes),
      after: ABSENT,
    };
  }

  /**
   * Puts back a file the agent changed, through the same checks as a write: a folder now Read only or No access,
   * or a secrets file, is refused. Only while the file still holds exactly what the agent last wrote (`expected`,
   * its SHA-256, or ABSENT for a file the agent deleted, which must still be gone): anything else is "changed" and
   * left alone. `original` gives the bytes to put back, null to delete a file the agent created, or nothing when the
   * copy is no longer kept ("missing").
   */
  async putBack(input: string, expected: string, original: () => Promise<Uint8Array | null | undefined>): Promise<"restored" | "deleted" | "changed" | "missing"> {
    const { resolved, shown } = await this.check(input, "write");
    let current: Buffer | undefined;
    try {
      current = await fs.readFile(resolved);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EISDIR" || (code === "ENOENT" && expected !== ABSENT)) return "changed";
      if (code !== "ENOENT") this.readFailure(error, shown);
    }
    if (current ? contentHash(current) !== expected : expected !== ABSENT) return "changed";
    if (!current) {
      const bytes = await original();
      if (bytes === undefined) return "missing";
      // Created and then deleted by the agent: gone, as it was before.
      if (bytes === null) return "deleted";
      await fs.mkdir(path.dirname(resolved), { recursive: true }).catch((error: unknown) => this.readFailure(error, shown));
      await fs.writeFile(resolved, bytes).catch((error: unknown) => this.readFailure(error, shown));
      return "restored";
    }
    const bytes = await original();
    if (bytes === undefined) return "missing";
    if (bytes === null) {
      await fs.unlink(resolved).catch((error: unknown) => this.readFailure(error, shown));
      return "deleted";
    }
    await fs.writeFile(resolved, bytes).catch((error: unknown) => this.readFailure(error, shown));
    return "restored";
  }

  /**
   * What an outline shows in one folder, by name: its files, and its subfolders with a trailing "/". Links, No access,
   * ignored and secrets entries are left out. Undefined when the folder cannot be read.
   */
  private async shown(directory: string) {
    let items;
    try {
      const checked = await this.check(directory, "read", false);
      items = await fs.readdir(checked.resolved, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const names: string[] = [];
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.isSymbolicLink()) continue;
      const child = path.join(directory, item.name);
      if (this.protection.denies(child) || accessFor(this.policy, child) === "none" || (await this.hidden(child, item.isDirectory())) || this.secret(child)) continue;
      names.push(item.isDirectory() ? `${item.name}/` : item.name);
    }
    return names;
  }

  /**
   * What was added to and removed from the folders an outline opened, since `seen` (folder to the names shown in it)
   * was taken, with the folders as they are now. A new subfolder is named, not opened, as the outline leaves it.
   */
  async changes(seen: Map<string, string[]>) {
    const added: string[] = [];
    const removed: string[] = [];
    const now = new Map<string, string[]>();
    for (const [directory, before] of seen) {
      const names = await this.shown(directory);
      // A folder gone is told as removed in its parent's list.
      if (!names) continue;
      now.set(directory, names);
      const was = new Set(before);
      const is = new Set(names);
      const shown = (name: string) => `${this.label(path.join(directory, name.replace(/\/$/, "")))}${name.endsWith("/") ? "/" : ""}`;
      for (const name of names) if (!was.has(name)) added.push(shown(name));
      for (const name of before) if (!is.has(name)) removed.push(shown(name));
    }
    return { added, removed, seen: now };
  }

  /**
   * A short outline for the model, in tree order: each folder's full path as the tools take it, with its access when
   * it differs from its parent's, then its files indented under it, then its subfolders. Folders are opened shallow
   * first, so when the room runs out the deepest are left out; a folder not opened is named under its parent with a
   * trailing "…". Ignored folders and folders with nothing to show are left out. `seen` holds the names in each folder
   * it opened, for `changes`.
   */
  async outline(maxChars = 6000, maxDepth = 6, filesPerFolder = 30) {
    interface Folder {
      directory: string;
      depth: number;
      opened: boolean;
      files: string[];
      folders: Folder[];
    }
    const folder = (directory: string, depth: number): Folder => ({ directory, depth, opened: false, files: [], folders: [] });
    const roots = this.policy.folders.filter((root) => root.access !== "none").map((root) => folder(root.path, 0));
    const MORE = "… marks folders and files not shown here. List a folder to see all of it.";
    // Room is counted as the lines are planned, a little over what they take, so the outline never runs past maxChars.
    const entry = (name: string) => name.length + 5;
    let size = MORE.length + 1;
    const queue = [...roots];
    const seen = new Map<string, string[]>();
    for (let next = queue.shift(); next; next = queue.shift()) {
      const names = await this.shown(next.directory);
      if (!names) continue;
      const files: string[] = [];
      const folders: Folder[] = [];
      const own = accessFor(this.policy, next.directory);
      for (const name of names) {
        if (name.endsWith("/")) {
          folders.push(folder(path.join(next.directory, name.slice(0, -1)), next.depth + 1));
          continue;
        }
        const level = accessFor(this.policy, path.join(next.directory, name));
        // A file set apart from its folder can only be stricter, so the one label it can need is read only.
        files.push(level === own ? name : `${name} (${ACCESS_LABEL[level].toLowerCase()})`);
      }
      const shown = files.slice(0, filesPerFolder);
      // Its own line with an access note, its files and a "more files" line, and a line for each subfolder until it is
      // opened. Opening it frees the line its parent held for it.
      const cost =
        this.label(next.directory).length + 18 + shown.reduce((sum, name) => sum + name.length + 3, 0) + (files.length > shown.length ? 20 : 0) +
        folders.reduce((sum, child) => sum + entry(path.basename(child.directory)), 0) - (next.depth ? entry(path.basename(next.directory)) : 0);
      if (size + cost > maxChars) break;
      size += cost;
      Object.assign(next, { opened: true, files, folders });
      seen.set(next.directory, names);
      queue.push(...folders.filter((child) => child.depth <= maxDepth));
    }
    const lines: string[] = [];
    let cut = false;
    // A folder's access is shown when it differs from its parent's, so a folder with no label has its parent's.
    const noteFor = (directory: string, root = false) => {
      const level = accessFor(this.policy, directory);
      return root || level !== accessFor(this.policy, path.dirname(directory)) ? ` (${ACCESS_LABEL[level].toLowerCase()})` : "";
    };
    const write = (current: Folder, root: boolean) => {
      const note = noteFor(current.directory, root);
      if (!current.opened) {
        lines.push(`${this.label(current.directory)}/…${note}`);
        cut = true;
        return;
      }
      const closed = current.folders.filter((child) => !child.opened);
      const left = current.files.length - filesPerFolder;
      const body = [
        ...current.files.slice(0, filesPerFolder),
        ...(left > 0 ? [`… ${left} more files`] : []),
        ...closed.map((child) => `${path.basename(child.directory)}/…${noteFor(child.directory)}`),
      ];
      if (closed.length || left > 0) cut = true;
      if (root || note || body.length) lines.push(`${this.label(current.directory)}/${note}`, ...body.map((line) => `  ${line}`));
      for (const child of current.folders) if (child.opened) write(child, false);
    };
    for (const root of roots) write(root, true);
    if (cut) lines.push(MORE);
    // What it opened, by folder, so later changes there can be told (./changes).
    return { text: lines.join("\n"), seen };
  }
}

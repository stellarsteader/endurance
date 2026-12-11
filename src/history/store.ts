import { questionAnswers, questionSet } from "../lib/questions";
import { changeShellState, closeShellState, emptyShellState, type ShellOperation, type ShellState } from "../lib/shell-session";
import { changeChildren, childView, emptyChildren, type ChildOperation, type ChildState } from "../lib/children";
/**
 * Chat and request history: sessions, messages and token totals (deleting a session deletes its records), and
 * request records (model, provider, origin, outcome, optional contents, at most 100 kept for 30 days). Portions
 * derived from opencode (MIT; notice: ../harness/vendor/LICENSE). Uses Node's built-in SQLite so no native module is shipped.
 *
 * What a person wrote is stored encrypted (./vault): chat titles, messages, project names, instructions,
 * folders and Always allow rules, and kept request contents. IDs, times, token counts and request outcomes stay readable for ordering.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
// @ts-expect-error zip-stream does not ship TypeScript declarations.
import ZipStream from "zip-stream";
import { sameApproval, type ApprovalCheckpoint, type ApprovalIdentity } from "../lib/approval-checkpoint";
import { attachmentId } from "../lib/attachments";
import { chatJSON } from "../lib/chat-export";
import type { DeleteChatsResult, HistoryRequest, HistorySession, HistorySettings, RequestStatus, SessionInput } from "../lib/history-api";
import { MAX_INSTRUCTIONS, type StoredProject } from "../lib/workspace-api";
import { isApproval, isEffort, type AppUIMessage, type ChatChoice } from "../lib/types";
import { bindLegacyRules, cleanRules } from "../lib/permissions";
import { firstAccessibleRoot, sanitizePolicy } from "../lib/workspace-policy";
import { copyForkMessages } from "./fork";
import { canForkReply } from "../lib/interrupted";
import { hasPendingApproval } from "../lib/derive";
import type { AttachmentFolder } from "./attachment-folder";
import type { Vault } from "./vault";

export const MAX_REQUESTS = 100;
export const REQUEST_DAYS = 30;
const MAX_CONTENT = 2_000_000;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
/** From this version on, what a person wrote is encrypted. */
const ENCRYPTED = 4;
/** Projects keep their Always allow rules (lib/permissions). */
const PROJECT_RULES = 5;
const DURABLE_APPROVALS = 6;
const DURABLE_CHILDREN = 7;
const DURABLE_SHELLS = 8;

/** Where each encrypted value is stored; a value only opens in the place it was sealed for. */
export const at = {
  title: (session: string) => `session.title/${session}`,
  message: (session: string, id: string) => `message.data/${session}/${id}`,
  name: (project: string) => `project.name/${project}`,
  instructions: (project: string) => `project.instructions/${project}`,
  access: (project: string) => `project.access/${project}`,
  rules: (project: string) => `project.rules/${project}`,
  shells: (session: string) => `shells.data/${session}`,
  children: (session: string) => `children.data/${session}`,
  approval: (session: string) => `approval.data/${session}`,
  content: (request: string) => `request.content/${request}`,
};

/** The history was encrypted with another data key than the one given. */
export class HistoryKeyMismatch extends Error {
  constructor() {
    super("This history was saved with a different key.");
  }
}

interface Usage {
  input?: number;
  output?: number;
  reasoning?: number;
  cached?: number;
}
interface StoredMessage {
  id: string;
  role: string;
  metadata?: { usage?: Usage; createdAt?: number };
  [key: string]: unknown;
}

const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
const validId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

/** A chat's own model, effort and approval mode as stored: only well-formed fields, or nothing. */
function cleanChoice(value: unknown): ChatChoice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { model, effort, approval, planFirst } = value as Record<string, unknown>;
  const choice: ChatChoice = {
    ...(typeof model === "string" && model && model.length <= 600 ? { model } : {}),
    ...(isEffort(effort) ? { effort } : {}),
    ...(isApproval(approval) ? { approval } : {}),
    ...(planFirst === true ? { planFirst } : {}),
  };
  return Object.keys(choice).length ? choice : undefined;
}
function withChoice(text: unknown): { choice?: ChatChoice } {
  try {
    const choice = typeof text === "string" ? cleanChoice(JSON.parse(text)) : undefined;
    return choice ? { choice } : {};
  } catch {
    return {};
  }
}

function cleanProject(input: StoredProject, previousRoot?: string): StoredProject {
  if (!input || !validId(input.id)) throw new Error("Invalid project ID");
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 200) : "";
  if (!name) throw new Error("Name the project.");
  const access = input.access ? sanitizePolicy(input.access) : undefined;
  const rules = cleanRules(input.alwaysAllowed);
  const alwaysAllowed = rules && bindLegacyRules(rules, previousRoot ?? firstAccessibleRoot(access)?.path);
  return {
    id: input.id,
    name,
    createdAt: number(input.createdAt) || Date.now(),
    pinned: input.pinned === true,
    collapsed: input.collapsed === true,
    instructions: typeof input.instructions === "string" && input.instructions ? input.instructions.slice(0, MAX_INSTRUCTIONS) : undefined,
    access: access?.folders.length ? access : undefined,
    alwaysAllowed,
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("base64");
const ATTACHMENT = /attachment:([a-f0-9]{64})/g;
const CLEANUP_PENDING = "chatAttachmentCleanupPending";
const BROWSER_CLEANUP = "browserCleanup/";
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\s*\.|$)/i;
const INLINE_ATTACHMENT = /^data:[^,]*;base64,/i;

function capName(name: string, maxBytes: number) {
  let bytes = 0;
  let short = "";
  for (const character of name) {
    bytes += Buffer.byteLength(character.normalize("NFD"));
    if (bytes > maxBytes) break;
    short += character;
  }
  return short.replace(/[.\s]+$/u, "");
}

const nameKey = (name: string) => name.toLowerCase().normalize("NFD");

function archiveName(raw: string, fallback: string, names: Set<string>, maxBytes: number, keepExtension = false) {
  const clean = raw.toWellFormed().normalize("NFC").replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").replace(/^[.\s]+|[.\s]+$/gu, "") || fallback;
  const safe = RESERVED_NAME.test(clean) ? `_${clean}` : clean;
  const ending = keepExtension ? /\.[^.\s]{1,12}$/u.exec(safe)?.[0] ?? "" : "";
  const extension = Buffer.byteLength(ending.normalize("NFD")) <= 32 ? ending : "";
  const stem = extension ? safe.slice(0, -extension.length) : safe;
  let index = 1;
  for (;;) {
    const suffix = index === 1 ? "" : ` (${index})`;
    const limit = maxBytes - Buffer.byteLength(suffix + extension.normalize("NFD"));
    const candidate = `${capName(stem, limit)}${suffix}${extension}`;
    const name = RESERVED_NAME.test(candidate) ? `_${capName(stem, limit - 1)}${suffix}${extension}` : candidate;
    const key = nameKey(name);
    if (!names.has(key)) {
      names.add(key);
      return name;
    }
    index++;
  }
}

type ZipArchive = Transform & {
  entry(content: string | Buffer, options: { name: string; mode: number }, callback: (error: Error | null) => void): void;
  finish(): void;
};
/** A message's attachment names replaced by their new names (after the attachments were encrypted again). */
const renameAttachments = (text: string, renamed?: Map<string, string>) =>
  renamed?.size ? text.replace(ATTACHMENT, (match, id: string) => (renamed.has(id) ? `attachment:${renamed.get(id)}` : match)) : text;

export interface HistoryKey {
  /** Names the data key; recorded in the database so a history is never written with another key. */
  id: string;
  /** Attachment names to rewrite in messages while a plaintext history is encrypted (old name → new name). */
  renamed?: Map<string, string>;
  /** Rows encrypted so far, while a plaintext history is encrypted. */
  onProgress?: Progress;
}
export type Progress = (done: number, total: number) => void;

export class HistoryStore {
  private db: DatabaseSync;
  /** Each stored message's hash and position, so a save writes only the messages that changed. */
  private written = new Map<string, Map<string, { hash: string; position: number }>>();
  /** Attachment names changed by the last key rotation; a save from before it still names the old ones. */
  private renamed?: Map<string, string>;

  static pendingBrowserCleanup(file: string) {
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setting'").get()) return [];
      return (db.prepare("SELECT substr(key, ?) AS id FROM setting WHERE key GLOB ?")
        .all(BROWSER_CLEANUP.length + 1, `${BROWSER_CLEANUP}*`) as { id: string }[]).map(({ id }) => id).filter(validId);
    } finally {
      db.close();
    }
  }

  /** Whether the file holds an encrypted history (so a missing key means it cannot be read, not a first run). */
  static isEncrypted(file: string) {
    if (!existsSync(file)) return false;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= ENCRYPTED;
    } finally {
      db.close();
    }
  }

  /** The id of the key the history is encrypted with, if it is. */
  static keyId(file: string) {
    if (!existsSync(file)) return undefined;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare("SELECT value FROM setting WHERE key = 'vault'").get() as { value: string } | undefined)?.value;
    } catch {
      return undefined;
    } finally {
      db.close();
    }
  }

  constructor(
    file: string,
    private vault: Vault,
    key: HistoryKey
  ) {
    this.db = new DatabaseSync(file);
    // Deleted and replaced values are overwritten in the file, not left in free pages.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
    try {
      this.migrate(key);
      const saved = this.db.prepare("SELECT value FROM setting WHERE key = 'vault'").get() as { value: string } | undefined;
      if (saved?.value !== key.id) throw new HistoryKeyMismatch();
    } catch (error) {
      this.db.close();
      throw error;
    }
    // A reply still running when the app last closed did not finish.
    this.db
      .prepare("UPDATE request SET status = 'cancelled', reason = 'The app closed before the reply finished.' WHERE status = 'running'")
      .run();
  }

  private seal(text: string, context: string) {
    return this.vault.seal(text, context);
  }

  private open(value: unknown, context: string) {
    if (!(value instanceof Uint8Array)) throw new Error("A stored value is not encrypted.");
    return this.vault.open(value, context);
  }

  private migrate(key: HistoryKey) {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          title TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          tokens_input INTEGER NOT NULL DEFAULT 0,
          tokens_output INTEGER NOT NULL DEFAULT 0,
          tokens_reasoning INTEGER NOT NULL DEFAULT 0,
          tokens_cache_read INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS session_updated_idx ON session (time_updated);
        CREATE TABLE IF NOT EXISTS message (
          id TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          role TEXT NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY (session_id, id)
        );
        CREATE INDEX IF NOT EXISTS message_session_position_idx ON message (session_id, position);
        CREATE TABLE IF NOT EXISTS request (
          id TEXT PRIMARY KEY,
          time INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          runtime TEXT NOT NULL,
          model TEXT NOT NULL,
          origin TEXT NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          duration_ms INTEGER,
          tokens_input INTEGER NOT NULL DEFAULT 0,
          tokens_output INTEGER NOT NULL DEFAULT 0,
          tokens_reasoning INTEGER NOT NULL DEFAULT 0,
          content TEXT
        );
        CREATE INDEX IF NOT EXISTS request_time_idx ON request (time);
        CREATE INDEX IF NOT EXISTS request_session_idx ON request (session_id);
        CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = 1;
      `);
    }
    if (version < 2) {
      // Projects moved here from renderer localStorage and workspace.json, so one write is the whole save.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS project (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          collapsed INTEGER NOT NULL DEFAULT 0,
          instructions TEXT,
          access TEXT
        );
        PRAGMA user_version = 2;
      `);
    }
    if (version < 3) {
      // Each chat remembers its own model and effort. A file whose version was set back may have the column.
      const columns = this.db.prepare("PRAGMA table_info(session)").all() as { name: string }[];
      if (!columns.some((column) => column.name === "choice")) this.db.exec("ALTER TABLE session ADD COLUMN choice TEXT;");
      this.db.exec("PRAGMA user_version = 3;");
    }
    if (version < PROJECT_RULES) {
      // Before encrypting an older history, which rewrites every project's values, this column among them.
      const columns = this.db.prepare("PRAGMA table_info(project)").all() as { name: string }[];
      if (!columns.some((column) => column.name === "rules")) this.db.exec("ALTER TABLE project ADD COLUMN rules TEXT;");
    }
    if (version < DURABLE_APPROVALS) {
      this.db.exec("CREATE TABLE IF NOT EXISTS approval (session_id TEXT PRIMARY KEY, data BLOB NOT NULL);");
    }
    if (version < DURABLE_CHILDREN) this.db.exec("CREATE TABLE IF NOT EXISTS children (session_id TEXT PRIMARY KEY, data BLOB NOT NULL);");
    if (version < DURABLE_SHELLS) this.db.exec("CREATE TABLE IF NOT EXISTS shell_session (session_id TEXT PRIMARY KEY, data BLOB NOT NULL);");
    if (version < ENCRYPTED) {
      this.transaction(() => this.encryptAll(key));
      // The plaintext is gone from the tables; rebuild the file so none is left in free pages or the log.
      this.db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
    }
    if (version < DURABLE_SHELLS) this.db.exec(`PRAGMA user_version = ${DURABLE_SHELLS};`);
  }

  /** Encrypts what an older version stored as text, in one transaction. Values already encrypted are left as they are. */
  private encryptAll(key: HistoryKey) {
    this.rewriteAll((value) => (typeof value === "string" ? value : undefined), this.vault, key.renamed, key.onProgress);
    this.db.prepare("INSERT INTO setting (key, value) VALUES ('vault', ?) ON CONFLICT (key) DO NOTHING").run(key.id);
    this.db.exec(`PRAGMA user_version = ${ENCRYPTED};`);
  }

  /**
   * Seals every stored value again with `to`: each value `read` gives text for, the others are left as they are.
   * Attachment names in messages become their new names.
   */
  private rewriteAll(read: (value: unknown, context: string) => string | undefined, to: Vault, renamed?: Map<string, string>, onProgress?: Progress) {
    const count = (table: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const total = ["session", "message", "project", "request", "approval"].reduce((sum, table) => sum + count(table), 0);
    let done = 0;
    const write = (value: unknown, context: string, change = (text: string) => text) => {
      const text = value === null ? undefined : read(value, context);
      return text === undefined ? (value as Uint8Array | null) : to.seal(change(text), context);
    };
    const run = (select: string, update: string, values: (row: Record<string, string>) => (Uint8Array | string | null)[]) => {
      const statement = this.db.prepare(update);
      // Read whole before writing: a row rewritten while a cursor is still on its table could be read twice.
      for (const row of this.db.prepare(select).all() as Record<string, string>[]) {
        statement.run(...values(row));
        if (++done % 200 === 0) onProgress?.(done, total);
      }
    };
    run("SELECT id, title FROM session", "UPDATE session SET title = ? WHERE id = ?", (row) => [write(row.title, at.title(row.id)), row.id]);
    run("SELECT session_id, id, data FROM message", "UPDATE message SET data = ? WHERE session_id = ? AND id = ?", (row) => [
      write(row.data, at.message(row.session_id, row.id), (text) => renameAttachments(text, renamed)),
      row.session_id,
      row.id,
    ]);
    run("SELECT id, name, instructions, access, rules FROM project", "UPDATE project SET name = ?, instructions = ?, access = ?, rules = ? WHERE id = ?", (row) => [
      write(row.name, at.name(row.id)),
      write(row.instructions, at.instructions(row.id)),
      write(row.access, at.access(row.id)),
      write(row.rules, at.rules(row.id)),
      row.id,
    ]);
    run("SELECT session_id, data FROM approval", "UPDATE approval SET data = ? WHERE session_id = ?", (row) => [
      write(row.data, at.approval(row.session_id), (text) => renameAttachments(text, renamed)), row.session_id,
    ]);
    run("SELECT session_id, data FROM shell_session", "UPDATE shell_session SET data = ? WHERE session_id = ?", (row) => [
      write(row.data, at.shells(row.session_id)), row.session_id,
    ]);
    run("SELECT session_id, data FROM children", "UPDATE children SET data = ? WHERE session_id = ?", (row) => [
      write(row.data, at.children(row.session_id), (text) => renameAttachments(text, renamed)), row.session_id,
    ]);
    run("SELECT id, content FROM request", "UPDATE request SET content = ? WHERE id = ?", (row) => [write(row.content, at.content(row.id)), row.id]);
  }

  /**
   * Encrypts the whole history again with a new key, in one transaction: if the app stops part way, the history
   * is still whole under the old key. Afterwards nothing in the file opens with the old key.
   */
  rotate(next: Vault, id: string, renamed: Map<string, string>, onProgress?: Progress) {
    this.transaction(() => {
      this.rewriteAll((value, context) => this.open(value, context), next, renamed, onProgress);
      this.db.prepare("UPDATE setting SET value = ? WHERE key = 'vault'").run(id);
    });
    this.vault = next;
    this.renamed = renamed;
    this.written.clear();
    try {
      this.db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* The rotation is done; old values in free pages are overwritten as the file is reused (secure_delete). */
    }
  }

  /** The attachment names the stored messages refer to. */
  attachmentIds() {
    const ids = new Set<string>();
    for (const row of this.db.prepare("SELECT session_id, id, data FROM message").all() as { session_id: string; id: string; data: unknown }[])
      for (const match of this.open(row.data, at.message(row.session_id, row.id)).matchAll(ATTACHMENT)) ids.add(match[1]);
    for (const row of this.db.prepare("SELECT session_id, data FROM children").all() as { session_id: string; data: unknown }[])
      for (const match of this.open(row.data, at.children(row.session_id)).matchAll(ATTACHMENT)) ids.add(match[1]);
    return ids;
  }

  close() {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * The chats without their messages, which are read when a chat is opened (messages): a long history would
   * otherwise be decrypted whole at every start. Each says how many messages it has and the model that replied last.
   */
  listSessions(): HistorySession[] {
    const sessions = this.db.prepare("SELECT * FROM session ORDER BY time_updated DESC").all() as Record<string, unknown>[];
    const counts = new Map(
      (this.db.prepare("SELECT session_id, COUNT(*) AS n FROM message GROUP BY session_id").all() as { session_id: string; n: number }[]).map((row) => [row.session_id, row.n])
    );
    const lastReply = this.db.prepare("SELECT id, data FROM message WHERE session_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1");
    return sessions.map((row) => {
      const id = String(row.id);
      const reply = lastReply.get(id) as { id: string; data: unknown } | undefined;
      const model = reply ? (JSON.parse(this.open(reply.data, at.message(id, reply.id))) as StoredMessage & { metadata?: { model?: unknown } }).metadata?.model : undefined;
      return { ...this.sessionOf(row), messageCount: counts.get(id) ?? 0, ...(typeof model === "string" ? { replyModel: model } : {}) };
    });
  }

  session(id: string) {
    if (!validId(id)) return;
    const row = this.db.prepare("SELECT * FROM session WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row && this.sessionOf(row);
  }

  /** One chat's messages, in order. */
  messages(session: string): AppUIMessage[] {
    if (!validId(session)) throw new Error("Invalid chat ID");
    const written = new Map<string, { hash: string; position: number }>();
    const messages = this.readMessages(session, written);
    this.written.set(session, written);
    return messages;
  }

  private readMessages(session: string, written?: Map<string, { hash: string; position: number }>) {
    const rows = this.db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY position").all(session) as { id: string; data: unknown }[];
    return rows.map((item, position) => {
      const json = this.open(item.data, at.message(session, item.id));
      written?.set(item.id, { hash: digest(json), position });
      return JSON.parse(json) as AppUIMessage;
    });
  }

  private sessionOf(row: Record<string, unknown>): HistorySession {
    return {
      ...withChoice(row.choice),
      id: String(row.id),
      title: this.open(row.title, at.title(String(row.id))),
      projectId: row.project_id ? String(row.project_id) : undefined,
      pinned: Boolean(row.pinned),
      createdAt: Number(row.time_created),
      updatedAt: Number(row.time_updated),
      tokens: {
        input: Number(row.tokens_input),
        output: Number(row.tokens_output),
        reasoning: Number(row.tokens_reasoning),
        cached: Number(row.tokens_cache_read),
      },
    };
  }

  /**
   * Replaces a session's messages with the given list; token totals follow the stored replies. Only messages that
   * changed are written again. Without messages (a chat whose messages were never read), only the chat itself is saved.
   */
  saveSession(input: SessionInput) {
    if (!validId(input.id)) throw new Error("Invalid chat ID");
    const messages = input.messages;
    if (messages === undefined) return this.saveChat(input);
    if (!Array.isArray(messages)) throw new Error("Invalid messages");
    const written = this.transaction(() => this.writeSession(input, messages));
    this.written.set(input.id, written);
  }

  // OpenCode Session.fork (MIT) snapshots a new session at a validated message boundary.
  forkSession(sourceId: string, replyId: string) {
    if (!validId(sourceId) || !validId(replyId)) throw new Error("Invalid chat or reply ID.");
    const { session, written } = this.transaction(() => {
      const source = this.session(sourceId);
      if (!source) throw new Error("This chat is no longer saved.");
      const messages = this.readMessages(sourceId);
      const boundary = messages.findIndex((message) => message.id === replyId);
      if (this.pendingApproval(sourceId) || hasPendingApproval(messages))
        throw new Error("Wait for this chat to finish before forking.");
      if (boundary < 0 || !canForkReply(messages[boundary])) throw new Error("Choose a completed reply.");
      const copied = copyForkMessages(messages.slice(0, boundary + 1), this.shellRecords(sourceId));
      const model = source.choice?.model ?? messages.findLast((message) => message.role === "assistant" && message.metadata?.model)?.metadata?.model;
      const now = Date.now();
      const input: SessionInput = { id: randomUUID(), title: source.title, projectId: source.projectId, pinned: false,
        createdAt: now, updatedAt: now, choice: { ...source.choice, ...(model ? { model } : {}) } };
      const written = this.writeSession(input, copied);
      return { session: { ...this.session(input.id)!, messageCount: copied.length }, written };
    });
    this.written.set(session.id, written);
    return session;
  }

  private writeSession(input: SessionInput, originalMessages: AppUIMessage[]) {
    const messages = (originalMessages as unknown as StoredMessage[]).filter((message) => validId(message?.id) && typeof message.role === "string");
    const choice = cleanChoice(input.choice);
    const totals = { input: 0, output: 0, reasoning: 0, cached: 0 };
    for (const message of messages) {
      const usage = message.role === "assistant" ? message.metadata?.usage : undefined;
      totals.input += number(usage?.input);
      totals.output += number(usage?.output);
      totals.reasoning += number(usage?.reasoning);
      totals.cached += number(usage?.cached);
    }
    const known = this.written.get(input.id);
    const written = new Map<string, { hash: string; position: number }>();
    this.db
      .prepare(
        `INSERT INTO session (id, project_id, title, pinned, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, choice)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, title = excluded.title, pinned = excluded.pinned,
           time_updated = excluded.time_updated, tokens_input = excluded.tokens_input, tokens_output = excluded.tokens_output,
           tokens_reasoning = excluded.tokens_reasoning, tokens_cache_read = excluded.tokens_cache_read, choice = excluded.choice`
      )
      .run(
        input.id,
        typeof input.projectId === "string" ? input.projectId.slice(0, 100) : null,
        this.seal(String(input.title ?? "Untitled").slice(0, 500), at.title(input.id)),
        input.pinned ? 1 : 0,
        number(input.createdAt) || Date.now(),
        number(input.updatedAt) || Date.now(),
        totals.input,
        totals.output,
        totals.reasoning,
        totals.cached,
        choice ? JSON.stringify(choice) : null
      );
    const upsert = this.db.prepare(
      `INSERT INTO message (id, session_id, position, role, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session_id, id) DO UPDATE SET position = excluded.position, role = excluded.role, data = excluded.data`
    );
    const move = this.db.prepare("UPDATE message SET position = ? WHERE session_id = ? AND id = ?");
    messages.forEach((message, position) => {
      const json = renameAttachments(JSON.stringify(message), this.renamed);
      const hash = digest(json);
      const before = known?.get(message.id);
      if (before?.hash !== hash) upsert.run(message.id, input.id, position, message.role, this.seal(json, at.message(input.id, message.id)));
      else if (before.position !== position) move.run(position, input.id, message.id);
      written.set(message.id, { hash, position });
    });
    const receipts = originalMessages.flatMap((message) => (message.parts ?? []).flatMap((part) =>
      part.type === "data-child-results" ? part.data.map(({ attempt }) => ({ reply: message.id, attempt })) : []));
    if (receipts.length) {
      const children = this.childState(input.id);
      changeChildren(children, { op: "ack", receipts });
      if (children.children.length) this.saveChildren(input.id, children);
    }
    const existing = this.db.prepare("SELECT id FROM message WHERE session_id = ?").all(input.id) as { id: string }[];
    const remove = this.db.prepare("DELETE FROM message WHERE session_id = ? AND id = ?");
    for (const row of existing) if (!written.has(row.id)) remove.run(input.id, row.id);
    return written;
  }

  /** A chat's title, project, pin and model, leaving its messages and token totals as they are. */
  private saveChat(input: SessionInput) {
    const choice = cleanChoice(input.choice);
    this.db
      .prepare("UPDATE session SET project_id = ?, title = ?, pinned = ?, time_updated = ?, choice = ? WHERE id = ?")
      .run(
        typeof input.projectId === "string" ? input.projectId.slice(0, 100) : null,
        this.seal(String(input.title ?? "Untitled").slice(0, 500), at.title(input.id)),
        input.pinned ? 1 : 0,
        number(input.updatedAt) || Date.now(),
        choice ? JSON.stringify(choice) : null,
        input.id
      );
  }

  pendingApproval(chatId: string): ApprovalCheckpoint | undefined {
    if (!validId(chatId)) return;
    const row = this.db.prepare("SELECT data FROM approval WHERE session_id = ?").get(chatId) as { data: unknown } | undefined;
    return row ? JSON.parse(this.open(row.data, at.approval(chatId))) as ApprovalCheckpoint : undefined;
  }

  saveApproval(checkpoint: ApprovalCheckpoint) {
    if (!validId(checkpoint.chatId)) throw new Error("Invalid chat ID");
    this.db.prepare("INSERT INTO approval (session_id, data) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data = excluded.data")
      .run(checkpoint.chatId, this.seal(JSON.stringify(checkpoint), at.approval(checkpoint.chatId)));
  }

  replaceApproval(expected: ApprovalIdentity, checkpoint?: ApprovalCheckpoint) {
    return this.transaction(() => {
      if (!sameApproval(this.pendingApproval(expected.chatId), expected)) return false;
      if (checkpoint) this.saveApproval(checkpoint);
      else this.discardApproval(expected.chatId);
      return true;
    });
  }

  discardApproval(chatId: string) {
    if (validId(chatId)) this.db.prepare("DELETE FROM approval WHERE session_id = ?").run(chatId);
  }

  private shellState(chatId: string): ShellState {
    if (!validId(chatId)) throw new Error("Invalid chat ID");
    const row = this.db.prepare("SELECT data FROM shell_session WHERE session_id = ?").get(chatId) as { data: unknown } | undefined;
    return row ? JSON.parse(this.open(row.data, at.shells(chatId))) as ShellState : emptyShellState();
  }

  shellRecords(chatId: string) {
    return this.shellState(chatId).records;
  }

  private saveShells(chatId: string, state: ShellState) {
    this.db.prepare("INSERT INTO shell_session (session_id, data) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data = excluded.data")
      .run(chatId, this.seal(JSON.stringify(state), at.shells(chatId)));
  }

  changeShells(chatId: string, operation: ShellOperation) {
    return this.transaction(() => {
      const state = this.shellState(chatId);
      const record = changeShellState(state, operation);
      if (record) this.saveShells(chatId, state);
      return record;
    });
  }

  closeShells() {
    return this.transaction(() => {
      const changed = [];
      const rows = this.db.prepare("SELECT session_id FROM shell_session").all() as { session_id: string }[];
      for (const { session_id } of rows) {
        const state = this.shellState(session_id);
        const records = closeShellState(state);
        if (!records.length) continue;
        this.saveShells(session_id, state);
        changed.push({ chatId: session_id, records });
      }
      return changed;
    });
  }

  private childState(chatId: string): ChildState {
    if (!validId(chatId)) throw new Error("Invalid chat ID");
    const row = this.db.prepare("SELECT data FROM children WHERE session_id = ?").get(chatId) as { data: unknown } | undefined;
    return row ? JSON.parse(this.open(row.data, at.children(chatId))) as ChildState : emptyChildren();
  }

  childView(chatId: string) {
    return childView(this.childState(chatId));
  }

  childRoutes(chatId: string) {
    return Object.fromEntries(this.childState(chatId).children.map(({ id, route }) => [id, route]));
  }

  readyChildren() {
    const rows = this.db.prepare("SELECT session_id FROM children").all() as { session_id: string }[];
    return rows.filter(({ session_id }) => this.childView(session_id).ready).map(({ session_id }) => session_id);
  }

  changeChildren(chatId: string, operation: ChildOperation) {
    return this.transaction(() => {
      const state = this.childState(chatId);
      const result = changeChildren(state, operation);
      if ((state.children.length || state.parentStoppedOn) && (operation.op !== "deliver" || ("reports" in result && result.reports.length)))
        this.saveChildren(chatId, state);
      return { result, view: childView(state) };
    });
  }

  private saveChildren(chatId: string, state: ChildState) {
    this.db.prepare("INSERT INTO children (session_id, data) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data = excluded.data")
      .run(chatId, this.seal(JSON.stringify(state), at.children(chatId)));
  }

  interruptChildren() {
    const rows = this.db.prepare("SELECT session_id FROM children").all() as { session_id: string }[];
    return rows.filter(({ session_id }) => { const state = this.childView(session_id); return state.active || state.unread; }).map(({ session_id }) =>
      ({ chatId: session_id, ...this.changeChildren(session_id, { op: "interrupt" }) }));
  }

  /** Deleting a chat also deletes its request records, as in the original project lifecycle. */
  deleteSession(id: string, browserIds: string[] = []) {
    if (!validId(id)) throw new Error("Invalid chat ID");
    this.transaction(() => {
      this.db.prepare("DELETE FROM session WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM request WHERE session_id = ?").run(id);
      this.discardApproval(id);
      this.db.prepare("DELETE FROM children WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM shell_session WHERE session_id = ?").run(id);
      this.markBrowserCleanup(browserIds);
    });
    this.written.delete(id);
  }

  deleteAllChats(folder: Pick<AttachmentFolder, "removeUnreferenced">, browserIds: string[] = []): DeleteChatsResult & { browserIds: string[] } {
    let deleted: string[] = [];
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM approval LIMIT 1").get()) throw new Error("Stop chats waiting for approval first.");
      const childChats = this.db.prepare("SELECT session_id FROM children").all() as { session_id: string }[];
      if (childChats.some(({ session_id }) => childView(this.childState(session_id)).active)) throw new Error("Stop running subagents first.");
      const shellChats = this.db.prepare("SELECT session_id FROM shell_session").all() as { session_id: string }[];
      if (shellChats.some(({ session_id }) => this.shellRecords(session_id).some(({ status }) => status === "running")))
        throw new Error("Stop running commands first.");
      const stored = this.db.prepare("SELECT id FROM session UNION SELECT session_id AS id FROM request UNION SELECT session_id AS id FROM children UNION SELECT session_id AS id FROM shell_session").all() as { id: string }[];
      deleted = [...new Set([...stored.map(({ id }) => id).filter(validId), ...browserIds])];
      this.markBrowserCleanup(deleted);
      this.db.exec("DELETE FROM session; DELETE FROM request; DELETE FROM children; DELETE FROM shell_session;");
      this.db.prepare("INSERT OR IGNORE INTO setting (key, value) VALUES (?, 'true')").run(CLEANUP_PENDING);
    });
    this.written.clear();
    return { ...this.finishChatDeletion(folder), browserIds: deleted };
  }

  queueBrowserCleanup(ids: string[]) {
    this.transaction(() => this.markBrowserCleanup(ids));
  }

  private markBrowserCleanup(ids: string[]) {
    const mark = this.db.prepare("INSERT OR IGNORE INTO setting (key, value) VALUES (?, 'true')");
    for (const id of ids) {
      if (!validId(id)) throw new Error("Invalid browser chat.");
      mark.run(BROWSER_CLEANUP + id);
    }
  }

  completeBrowserCleanup(ids: string[]) {
    this.transaction(() => {
      const remove = this.db.prepare("DELETE FROM setting WHERE key = ?");
      for (const id of ids) remove.run(BROWSER_CLEANUP + id);
    });
  }

  finishChatDeletion(folder: Pick<AttachmentFolder, "removeUnreferenced">): DeleteChatsResult {
    if (!this.db.prepare("SELECT 1 FROM setting WHERE key = ?").get(CLEANUP_PENDING)) return {};
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      folder.removeUnreferenced(this.attachmentIds());
      this.db.prepare("DELETE FROM setting WHERE key = ?").run(CLEANUP_PENDING);
      return {};
    } catch (error) {
      return { cleanupError: error instanceof Error ? error.message : String(error) };
    }
  }

  async writeChatsZip(file: string, folder: Pick<AttachmentFolder, "read">) {
    const archive: ZipArchive = new ZipStream();
    const writing = pipeline(archive, createWriteStream(file, { flags: "wx", mode: 0o600 }));
    const add = (name: string, content: string | Buffer) => new Promise<void>((resolve, reject) => {
      const closed = () => reject(archive.errored ?? new Error("The archive could not be written."));
      if (archive.destroyed) return closed();
      archive.once("close", closed);
      archive.entry(content, { name, mode: 0o600 }, (error) => {
        archive.off("close", closed);
        if (error) reject(error);
        else resolve();
      });
    });
    try {
      await Promise.all([writing, this.writeChatEntries(folder, add).then(() => archive.finish())]);
    } catch (error) {
      archive.destroy();
      await writing.catch(() => {});
      throw error;
    }
  }

  private async writeChatEntries(folder: Pick<AttachmentFolder, "read">, add: (name: string, content: string | Buffer) => Promise<void>) {
    const projectNames = new Set([nameKey("No project")]);
    const projectPaths = new Map<string, string>();
    const projects = this.db.prepare("SELECT id, name, instructions FROM project ORDER BY time_created, id").all() as { id: string; name: unknown; instructions: unknown }[];
    await add("projects.json", JSON.stringify(projects.map((row) => {
      const name = this.open(row.name, at.name(row.id));
      projectPaths.set(row.id, archiveName(name, "Project", projectNames, 72));
      return { name, instructions: row.instructions ? this.open(row.instructions, at.instructions(row.id)) : "" };
    }), null, 2) + "\n");

    const chatIds = new Set<string>();
    const exportedAt = new Date();
    const chats = this.db.prepare("SELECT id, title, project_id FROM session ORDER BY id").all() as { id: string; title: unknown; project_id: string | null }[];
    for (const chat of chats) {
      const title = this.open(chat.title, at.title(chat.id));
      const project = projectPaths.get(chat.project_id ?? "") ?? "No project";
      const short = archiveName(chat.id.slice(0, 8), "chat", chatIds, 24);
      const titlePath = archiveName(title, "Chat", new Set(), 88);
      const messages = this.readMessages(chat.id);
      await add(`chats/${project}/${titlePath} ${short}.json`, chatJSON(title, messages, exportedAt));

      const names = new Set<string>();
      const seen = new Map<string, Set<string>>();
      const files = messages.flatMap((message) => message.parts.flatMap((part) => {
        if (part.type === "file") return [part];
        if (part.type !== "dynamic-tool" || part.toolName !== "user_question" || part.state !== "output-available") return [];
        const output = part.output as { answers?: unknown } | undefined;
        return questionAnswers(questionSet(part.input), part.approval?.approved === true, part.approval?.reason, output?.answers)
          .flatMap((answer) => answer?.files ?? []);
      }));
      for (const part of files) {
        const id = attachmentId(part.url);
        const prefix = INLINE_ATTACHMENT.exec(part.url)?.[0];
        if (!id && !prefix) continue;
        const original = part.filename || part.mediaType || "File";
        const urls = seen.get(original) ?? new Set<string>();
        if (urls.has(part.url)) continue;
        urls.add(part.url);
        seen.set(original, urls);
        const name = archiveName(original, "File", names, 120, true);
        const bytes = id ? folder.read(id) : Buffer.from(part.url.slice(prefix!.length), "base64");
        if (!bytes) throw new Error(`Could not find the attachment ${name} in ${titlePath}.`);
        await add(`attachments/${short}/${name}`, bytes);
      }
    }
  }

  /** True once projects were imported or saved here; from then on the renderer's copy is never imported. */
  projectsImported() {
    return Boolean(this.db.prepare("SELECT 1 FROM setting WHERE key = 'projectsImported'").get());
  }

  listProjects(): StoredProject[] {
    return (this.db.prepare("SELECT * FROM project ORDER BY time_created, id").all() as Record<string, unknown>[]).map((row) => {
      const id = String(row.id);
      const access = row.access ? sanitizePolicy(JSON.parse(this.open(row.access, at.access(id)))) : undefined;
      return {
        id,
        name: this.open(row.name, at.name(id)),
        createdAt: Number(row.time_created),
        updatedAt: Number(row.time_updated),
        ...(row.pinned ? { pinned: true } : {}),
        ...(row.collapsed ? { collapsed: true } : {}),
        ...(row.instructions ? { instructions: this.open(row.instructions, at.instructions(id)) } : {}),
        ...(access ? { access } : {}),
        ...(row.rules ? { alwaysAllowed: bindLegacyRules(cleanRules(JSON.parse(this.open(row.rules, at.rules(id)))) ?? [], firstAccessibleRoot(access)?.path) } : {}),
      };
    });
  }

  project(id: string) {
    return validId(id) ? this.listProjects().find((item) => item.id === id) : undefined;
  }

  saveProject(input: StoredProject): StoredProject {
    const project = cleanProject(input, firstAccessibleRoot(this.project(input?.id)?.access)?.path);
    this.transaction(() => {
      this.upsertProject(project);
      this.markProjectsImported();
    });
    return this.project(project.id)!;
  }

  /** Imports projects once. Existing rows win, so a repeated import never overwrites a newer save. */
  importProjects(input: StoredProject[]) {
    if (this.projectsImported()) return this.listProjects();
    const projects = (Array.isArray(input) ? input : []).flatMap((item) => {
      try {
        return [cleanProject(item)];
      } catch {
        return [];
      }
    });
    this.transaction(() => {
      const exists = this.db.prepare("SELECT 1 FROM project WHERE id = ?");
      for (const project of projects) if (!exists.get(project.id)) this.upsertProject(project);
      this.markProjectsImported();
    });
    return this.listProjects();
  }

  /** Chats in a removed project stay, without a project. */
  deleteProject(id: string) {
    if (!validId(id)) throw new Error("Invalid project ID");
    this.transaction(() => {
      this.db.prepare("DELETE FROM project WHERE id = ?").run(id);
      this.db.prepare("UPDATE session SET project_id = NULL WHERE project_id = ?").run(id);
      this.markProjectsImported();
    });
  }

  private upsertProject(project: StoredProject) {
    this.db
      .prepare(
        `INSERT INTO project (id, name, time_created, time_updated, pinned, collapsed, instructions, access, rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, time_updated = excluded.time_updated, pinned = excluded.pinned,
           collapsed = excluded.collapsed, instructions = excluded.instructions, access = excluded.access, rules = excluded.rules`
      )
      .run(
        project.id,
        this.seal(project.name, at.name(project.id)),
        project.createdAt,
        Date.now(),
        project.pinned ? 1 : 0,
        project.collapsed ? 1 : 0,
        project.instructions ? this.seal(project.instructions, at.instructions(project.id)) : null,
        project.access ? this.seal(JSON.stringify(project.access), at.access(project.id)) : null,
        // A rule's program can be a path, so the rules are sealed like the folders.
        project.alwaysAllowed ? this.seal(JSON.stringify(project.alwaysAllowed), at.rules(project.id)) : null
      );
  }

  private markProjectsImported() {
    this.db.prepare("INSERT INTO setting (key, value) VALUES ('projectsImported', 'true') ON CONFLICT (key) DO NOTHING").run();
  }

  settings(): HistorySettings {
    const row = this.db.prepare("SELECT value FROM setting WHERE key = 'retainRequests'").get() as { value: string } | undefined;
    return { retainRequests: row?.value === "true" };
  }

  setSettings(value: Partial<HistorySettings>) {
    if (typeof value.retainRequests === "boolean")
      this.db
        .prepare("INSERT INTO setting (key, value) VALUES ('retainRequests', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(String(value.retainRequests));
    return this.settings();
  }

  startRequest(input: { id: string; sessionId: string; runtime: string; model: string; origin: string; content?: unknown; time?: number }) {
    if (!validId(input.id)) throw new Error("Invalid request ID");
    const content = this.settings().retainRequests && input.content !== undefined ? JSON.stringify(input.content) : undefined;
    this.db
      .prepare(
        `INSERT INTO request (id, time, session_id, runtime, model, origin, status, content) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`
      )
      .run(
        input.id,
        input.time ?? Date.now(),
        String(input.sessionId).slice(0, 100),
        String(input.runtime).slice(0, 40),
        String(input.model).slice(0, 300),
        String(input.origin).slice(0, 300),
        content && content.length <= MAX_CONTENT ? this.seal(content, at.content(input.id)) : null
      );
    this.prune();
  }

  finishRequest(id: string, outcome: { status: Exclude<RequestStatus, "running">; reason?: string; usage?: Usage; durationMs?: number }) {
    this.db
      .prepare(
        `UPDATE request SET status = ?, reason = ?, duration_ms = ?, tokens_input = ?, tokens_output = ?, tokens_reasoning = ? WHERE id = ?`
      )
      .run(
        outcome.status,
        outcome.reason ? outcome.reason.slice(0, 500) : null,
        outcome.durationMs === undefined ? null : number(outcome.durationMs),
        number(outcome.usage?.input),
        number(outcome.usage?.output),
        number(outcome.usage?.reasoning),
        id
      );
  }

  /** Records past the count or age limit are removed whenever records are written or read. */
  prune(now = Date.now()) {
    this.db.prepare("DELETE FROM request WHERE time < ?").run(now - REQUEST_DAYS * 86_400_000);
    this.db
      .prepare("DELETE FROM request WHERE id NOT IN (SELECT id FROM request ORDER BY time DESC LIMIT ?)")
      .run(MAX_REQUESTS);
  }

  listRequests(): HistoryRequest[] {
    this.prune();
    const titles = this.db.prepare("SELECT title FROM session WHERE id = ?");
    const titleOf = (session: string) => {
      const row = titles.get(session) as { title?: unknown } | undefined;
      return row ? this.open(row.title, at.title(session)) : undefined;
    };
    return (this.db.prepare("SELECT * FROM request ORDER BY time DESC").all() as Record<string, unknown>[]).map((row) => ({
      id: String(row.id),
      time: Number(row.time),
      sessionId: String(row.session_id),
      sessionTitle: titleOf(String(row.session_id)),
      runtime: String(row.runtime),
      model: String(row.model),
      origin: String(row.origin),
      status: String(row.status) as RequestStatus,
      reason: row.reason ? String(row.reason) : undefined,
      durationMs: row.duration_ms === null ? undefined : Number(row.duration_ms),
      tokens: { input: Number(row.tokens_input), output: Number(row.tokens_output), reasoning: Number(row.tokens_reasoning) },
      content: row.content ? this.open(row.content, at.content(String(row.id))) : undefined,
    }));
  }

  deleteRequest(id: string) {
    if (!validId(id)) throw new Error("Invalid request ID");
    this.db.prepare("DELETE FROM request WHERE id = ?").run(id);
  }

  clearRequests() {
    this.db.exec("DELETE FROM request");
  }
}

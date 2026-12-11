/**
 * Why a reply failed, carried from the chat worker to the chat as a tag in front of the message, so the chat
 * can say what happened and offer the action that fixes it. Pure, shared by both sides.
 */
import { HTTPS_REQUIRED } from "./connections";

export type FailureKind =
  /** The server did not answer: not running, wrong address, or the network. */
  | "unreachable"
  /** The runtime does not have the model, or the server now serves another name. */
  | "missing"
  /** The model could not be loaded in the memory available. */
  | "memory"
  /** The request did not fit the model's context window. */
  | "overflow"
  /** Automatic compaction is disabled; offer manual compaction. */
  | "compactRequired"
  /** The runtime cannot take this model's tool calls. */
  | "tools"
  /** The model stopped sending output, or never started. */
  | "silent"
  /** The server is busy or rate-limiting. */
  | "busy"
  /** The server refused the key or headers. */
  | "auth"
  /** The model does not answer chat requests: an embedding or speech model. */
  | "notChat"
  /** The server's address is plain http:// to another computer, so nothing was sent. */
  | "insecure"
  | "other";

const KINDS: readonly FailureKind[] = ["unreachable", "missing", "memory", "overflow", "compactRequired", "tools", "silent", "busy", "auth", "notChat", "insecure", "other"];

export type ChatFailure =
  | { kind: "compactRequired"; message: string; action: "compact" }
  | { kind: Exclude<FailureKind, "compactRequired">; message: string };

export const tagFailure = (kind: FailureKind, message: string) => `[[${kind}]] ${message}`;

/**
 * The kind and the readable message of a failure as the chat received it. Untagged text is "other", except
 * the HTTPS refusal, which the main process gives before a request reaches the chat worker.
 */
export function readFailure(text: string): ChatFailure {
  const match = /^\[\[(\w+)\]\] ([\s\S]*)$/.exec(text);
  if (match) {
    const kind = match[1] as FailureKind;
    if (kind === "compactRequired") return { kind, message: match[2], action: "compact" };
    if (KINDS.includes(kind)) return { kind, message: match[2] };
  }
  return { kind: text === HTTPS_REQUIRED ? "insecure" : "other", message: text };
}

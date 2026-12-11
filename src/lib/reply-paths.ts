import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { ReplyFile } from "./workspace-api";
import type { RootContent, PhrasingContent } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

export interface PathMention {
  start: number;
  end: number;
  path: string;
  line?: string;
  label?: string;
  kind: "link" | "code" | "text";
}

function pathTarget(value: string, kind: PathMention["kind"]) {
  let input = value;
  if (kind === "link") {
    if (/^file:\/\//i.test(input)) {
      const url = URL.parse(input);
      if (!url || url.search || (url.hostname && url.hostname !== "localhost")) return;
      input = url.pathname.replace(/^\/(?=[a-z]:\/)/i, "") + url.hash;
    }
    try { input = decodeURIComponent(input); } catch { return; }
  }
  if (/^(?:mailto|tel|https?|irc|ircs|xmpp|streamdown|data|javascript|file):/i.test(input)) return;
  if ((!/^[a-z]:[\\/]/i.test(input) && /^[a-z][\w+.-]*:(?!\d+(?::\d+)?$)/i.test(input)) || input.startsWith("//")) return;
  // T3 Code (MIT), apps/web/src/markdown-links.ts: separate the file position before resolving against the workspace.
  const position = /(?::([1-9]\d*)(?::[1-9]\d*)?|#L([1-9]\d*))$/i.exec(input);
  const path = position ? input.slice(0, position.index) : input;
  if (!path || /[\p{Cc}<>|*?"#]/u.test(path) || /^(?:v?\d+(?:\.\d+)*(?:[-+][\w.-]+)?|\.+)$/i.test(path)) return;
  if (!/[\\/]/.test(path) && (kind === "text" || !/^[\p{L}\p{M}\p{N}_.@+ -]+$/u.test(path))) return;
  if (!/[\p{L}\p{N}]/u.test(path) || path.split(/[\\/]/).includes("..")) return;
  return { path, line: position?.[1] ?? position?.[2] };
}

const labelText = (nodes: PhrasingContent[]): string => nodes.map((node) => "value" in node ? node.value : "children" in node ? labelText(node.children) : "").join("");

export function replyPathMentions(source: string): PathMention[] {
  const root = parser.parse(source);
  const definitions = new Map(root.children.flatMap((node) => node.type === "definition" ? [[node.identifier, node.url] as const] : []));
  const found: PathMention[] = [];
  const add = (value: string, start: number, end: number, kind: PathMention["kind"], label?: string) => {
    const target = pathTarget(value, kind);
    if (target) found.push({ ...target, start, end, kind, label });
  };
  const visit = (node: RootContent) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "link") {
      add(node.url, start, end, "link", labelText(node.children));
    } else if (node.type === "linkReference") {
      const url = definitions.get(node.identifier);
      if (url) add(url, start, end, "link", labelText(node.children));
    } else if (node.type === "inlineCode") {
      add(node.value, start, end, "code");
    } else if (node.type === "text") {
      // Match the source rather than decoded text so escapes and character references keep their offsets.
      const token = /(?<![^\s("'“‘[])((?:[a-z]:[\\/])?[\p{L}\p{M}\p{N}_.@+\\/-]+(?::\d+(?::\d+)?|#L\d+)?)(?=$|[\s,;.!?)"'”’\]])/giu;
      for (const match of source.slice(start, end).matchAll(token)) {
        const value = match[1].replace(/\.+$/, "");
        const previous = source[start + match.index - 1];
        if (previous && !/[\s("'“‘[*_~]/u.test(previous)) continue;
        if (/^(?:[\w-]+\.)+[a-z]{2,}\//i.test(value)) continue;
        add(value, start + match.index, start + match.index + value.length, "text");
      }
    } else if ("children" in node) {
      node.children.forEach(visit);
    }
  };
  root.children.forEach(visit);
  return found;
}


export interface LinkedMention extends PathMention {
  original: string;
  file?: ReplyFile;
}

export function markReplyPaths(text: string, mentions: LinkedMention[], prefix: string) {
  let at = 0;
  let output = "";
  for (const [index, mention] of mentions.entries()) {
    if (mention.end > text.length) break;
    if (!mention.file && mention.kind !== "link") continue;
    if (text.slice(mention.start, mention.end) !== mention.original) continue;
    output += text.slice(at, mention.start) + `[file](${prefix}${index})`;
    at = mention.end;
  }
  return output + text.slice(at);
}

export class ReplyFileCache {
  private revision?: string;
  private paths = new Map<string, Promise<ReplyFile | undefined>>();

  async resolve(revision: string, paths: string[], lookup: (paths: string[]) => Promise<[string, ReplyFile][]>) {
    if (this.revision !== revision) {
      this.revision = revision;
      this.paths = new Map();
    }
    const entries = this.paths;
    const missing = [...new Set(paths)].filter((path) => !entries.has(path));
    if (missing.length) {
      const batch = lookup(missing).then((files) => new Map(files));
      for (const path of missing) entries.set(path, batch.then((files) => files.get(path)));
    }
    try {
      return new Map(await Promise.all(paths.map(async (path) => [path, await entries.get(path)] as const)));
    } catch (error) {
      for (const path of missing) entries.delete(path);
      throw error;
    }
  }
}

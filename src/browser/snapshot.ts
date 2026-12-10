import type { Redactor } from "./redact";
import type { BrowserText } from "./types";

export interface AxNode {
  nodeId: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  role?: { value: string };
  name?: { value: string };
  value?: { value: unknown };
  properties?: { name: string; value: { value: unknown } }[];
  childIds?: string[];
}

export interface SnapshotDom {
  backend: number;
  name: string;
  attrs: Record<string, string>;
  value?: string;
  visible: boolean;
  laidOut: boolean;
  action: boolean;
}

export interface BrowserRef {
  frame: string;
  session?: string;
  backend: number;
}

export class Refs {
  private next = 0;
  private byNode = new Map<string, string>();
  private byRef = new Map<string, BrowserRef>();

  constructor(private allocate: () => string = () => `e${++this.next}`) {}

  reset() {
    this.byNode.clear();
    this.byRef.clear();
  }

  drop(frame: string) {
    for (const [key, id] of this.byNode) {
      if (this.byRef.get(id)?.frame !== frame) continue;
      this.byNode.delete(key);
      this.byRef.delete(id);
    }
  }

  key(ref: BrowserRef) {
    const key = JSON.stringify([ref.frame, ref.session, ref.backend]);
    const existing = this.byNode.get(key);
    if (existing) return existing;
    const id = this.allocate();
    this.byNode.set(key, id);
    this.byRef.set(id, ref);
    return id;
  }

  get(ref: string | undefined) {
    return ref ? this.byRef.get(ref) : undefined;
  }
}

const controls = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "menuitem", "tab", "slider", "spinbutton", "treeitem"]);
const states = new Set(["checked", "disabled", "expanded", "focused", "invalid", "level", "multiselectable", "pressed", "readonly", "required", "selected"]);
const line = (text: unknown, redact: Redactor) => redact.text(String(text ?? "")).replace(/\s+/g, " ").trim();

export function sensitiveField(attrs: Record<string, string>) {
  return attrs.type?.toLowerCase() === "password" || (attrs.autocomplete ?? "").toLowerCase().split(/\s+/).some((value) =>
    value === "current-password" || value === "new-password" || value === "one-time-code" || value.startsWith("cc-"));
}

export function serializeFrame(nodes: AxNode[], dom: SnapshotDom[], refs: Refs, frame: string, session: string | undefined, full: boolean, redact: Redactor) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const byBackend = new Map(dom.map((node) => [node.backend, node]));
  const children = new Set(nodes.flatMap((node) => node.childIds ?? []));
  const visited = new Set<string>();
  const actionable = new Set<number>();
  const result: string[] = [];
  const shownText = new Set<string>();
  const draw = (node: AxNode, depth: number, parentName: string) => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    const element = node.backendDOMNodeId === undefined ? undefined : byBackend.get(node.backendDOMNodeId);
    const role = node.role?.value ?? "generic";
    const name = line(node.name?.value, redact);
    const action = controls.has(role) || element?.action;
    const value = element && sensitiveField(element.attrs)
      ? (element.value || node.value?.value ? "filled" : "empty")
      : line(element?.value ?? node.value?.value, redact);
    const state = (node.properties ?? []).flatMap(({ name, value }) =>
      states.has(name) && value.value !== false && value.value !== undefined ? [`[${name}${value.value === true ? "" : `=${line(value.value, redact)}`}]`] : []);
    const visible = element ? (full ? element.laidOut : element.visible) : true;
    const duplicate = (role === "StaticText" || role === "InlineTextBox") && (name === parentName || shownText.has(name));
    const keep = !node.ignored && !duplicate && visible && (name || action || value || role === "heading" || /^(main|navigation|banner|form|region|dialog|complementary)$/.test(role));
    if (keep) {
      const ref = action && node.backendDOMNodeId !== undefined
        ? `[ref=${refs.key({ frame, session, backend: node.backendDOMNodeId })}]`
        : "";
      if (ref && node.backendDOMNodeId !== undefined) actionable.add(node.backendDOMNodeId);
      if (role === "StaticText" || role === "InlineTextBox") shownText.add(name);
      result.push(`${"  ".repeat(depth)}- ${[role, name && JSON.stringify(name), ref, value && `[value=${JSON.stringify(value)}]`, ...state].filter(Boolean).join(" ")}`);
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) draw(child, depth + (keep ? 1 : 0), name || parentName);
    }
  };
  nodes.filter((node) => !children.has(node.nodeId)).forEach((node) => draw(node, 0, ""));
  for (const node of dom) {
    if (!node.action || actionable.has(node.backend) || !(full ? node.laidOut : node.visible)) continue;
    const name = line(node.attrs["aria-label"] ?? node.attrs.title ?? node.attrs.placeholder ?? node.name, redact);
    result.push(`- ${node.attrs.role || node.name.toLowerCase()} ${JSON.stringify(name)} [ref=${refs.key({ frame, session, backend: node.backend })}]`);
  }
  return result;
}

export function fitLines(lines: string[], size: number, cue: string) {
  if (lines.reduce((total, line) => total + line.length + 1, 0) <= size) return lines.join("\n");
  const kept: string[] = [];
  let remaining = size - cue.length - 1;
  for (const line of lines) {
    if (line.length + 1 > remaining) break;
    kept.push(line);
    remaining -= line.length + 1;
  }
  return [...kept, cue].join("\n");
}

export function fitBrowserText(result: BrowserText, size: number, cue = "More lines remain. Narrow the request."): BrowserText {
  const { text, observation = "" } = result;
  if (text.length > size) return { text: fitLines(text.split("\n"), size, cue) };
  const room = size - text.length - (text ? 1 : 0);
  if (observation.length <= room || !observation) return result;
  if (room < cue.length) return { text: fitLines([...text.split("\n").filter(Boolean), cue], size, cue) };
  const fitted = fitLines(observation.split("\n"), Math.max(0, room), cue);
  return { text: [text, cue].filter(Boolean).join("\n"), observation: fitted.slice(0, -cue.length).trimEnd() };
}

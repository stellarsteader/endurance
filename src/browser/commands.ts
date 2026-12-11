import { BROWSER_KEYS, PAGE_TIMEOUT } from "./page";
import type { BrowserInput, BrowserTool } from "./types";

const text = (description: string) => ({ type: "string", description });
const bool = { type: "boolean" };
const choices = (values: readonly string[]) => ({ type: "string", enum: values });
const list = (items: object) => ({ type: "array", items });
const number = { type: "number", minimum: 0 };
const ref = text("Reference from the latest snapshot, such as e12.");

const spec = (effect: "read" | "act", description: string, properties: Record<string, object> = {}, required: string[] = []) =>
  ({ effect, description, parameters: { type: "object", properties, required } });

export const BROWSER_SPECS = {
  browser_navigate: spec("read", "Open an HTTP or HTTPS page. Use new_tab to open another tab. Private applies only to a new tab. Returns a fresh snapshot.",
    { url: text("Full address."), new_tab: bool, private: bool }, ["url"]),
  browser_snapshot: spec("read", "Read headings, controls, text and element references in the viewport. Set full to include the rest of the page.", { full: bool }),
  browser_click: spec("act", "Click an element from the snapshot. Returns the outcome and a fresh snapshot.", { ref, double: bool }, ["ref"]),
  browser_type: spec("act", "Replace the text in a field. Set submit to press Enter after typing.", { ref, text: text("Text to enter."), submit: bool }, ["ref", "text"]),
  browser_press_key: spec("act", "Press a key in the active tab. Returns a fresh snapshot.", { key: choices(BROWSER_KEYS) }, ["key"]),
  browser_select_option: spec("act", "Choose values in a native select element. Use the option values.", { ref, values: list({ type: "string" }) }, ["ref", "values"]),
  browser_hover: spec("act", "Move the pointer over an element. Returns a fresh snapshot.", { ref }, ["ref"]),
  browser_scroll: spec("act", "Scroll the page or scroll at an element. Without an amount, scroll one viewport.", { ref, direction: choices(["up", "down", "left", "right"]), amount: number }, ["direction"]),
  browser_wait_for: spec("read", "Wait for text to appear or disappear, or wait for a number of seconds.", { text: text("Text to wait for."), text_gone: text("Text to wait to disappear."), seconds: { ...number, maximum: PAGE_TIMEOUT / 1000 } }),
  browser_tabs: { ...spec("act", "List tab IDs, select a tab or close a tab. Give a tab ID to select or close it.", { action: choices(["list", "select", "close"]), tab: text("Tab ID, such as t2.") }, ["action"]), readAction: "list" },
  browser_handle_dialog: spec("act", "Accept or dismiss the pending page dialog. Supply text for a prompt.", { accept: bool, text: text("Text for the prompt.") }, ["accept"]),
  browser_page_source: spec("read", "Read live HTML. Give an element reference to read only that element.", { ref }),
  browser_console_messages: spec("read", "Read recent console messages in the active tab. Filter by level or text.", { level: text("Console level, such as error or warning."), contains: text("Text to match.") }),
  browser_network_requests: spec("read", "List recent requests and their IDs. Give an ID to read headers and available text bodies.", { id: text("Request ID, such as r12."), contains: text("Text to match."), method: text("HTTP method."), status: { type: "integer" } }),
  browser_file_upload: spec("act", "Choose readable project files for a file input. The user approves the upload.", { ref, paths: list(text("Project file path as listed.")) }, ["ref", "paths"]),
  browser_take_screenshot: spec("read", "See the active tab as an image. Set full to capture the whole page.", { full: bool }),
} satisfies Record<BrowserTool, ReturnType<typeof spec> & { readAction?: string }>;

export function browserEffect(name: BrowserTool, input?: unknown) {
  const spec = BROWSER_SPECS[name];
  if ("readAction" in spec) {
    try {
      if (browserInput(name, input).action === spec.readAction) return "read";
    } catch {
      return "act";
    }
  }
  return spec.effect;
}

export const INSPECT_TOOLS: readonly BrowserTool[] = ["browser_page_source", "browser_console_messages", "browser_network_requests"];

export const BROWSER_WORDING: Record<BrowserTool, [string, string, string]> = {
  browser_navigate: ["Opening a page", "Opened a page", "open the page"],
  browser_snapshot: ["Reading the page", "Read the page", "read the page"],
  browser_click: ["Clicking an element", "Clicked an element", "click the element"],
  browser_type: ["Entering text", "Entered text", "enter text"],
  browser_press_key: ["Pressing a key", "Pressed a key", "press the key"],
  browser_select_option: ["Choosing options", "Chose options", "choose options"],
  browser_hover: ["Moving the pointer", "Moved the pointer", "move the pointer"],
  browser_scroll: ["Scrolling the page", "Scrolled the page", "scroll the page"],
  browser_wait_for: ["Waiting on the page", "Waited on the page", "finish waiting"],
  browser_tabs: ["Working with tabs", "Worked with tabs", "complete the tab action"],
  browser_handle_dialog: ["Answering a dialog", "Answered a dialog", "answer the dialog"],
  browser_page_source: ["Reading page source", "Read page source", "read page source"],
  browser_console_messages: ["Reading console messages", "Read console messages", "read console messages"],
  browser_network_requests: ["Reading network requests", "Read network requests", "read network requests"],
  browser_file_upload: ["Choosing files", "Chose files", "choose files"],
  browser_take_screenshot: ["Taking a screenshot", "Took a screenshot", "take a screenshot"],
};

export function browserInput(name: BrowserTool, input: unknown): BrowserInput {
  if (typeof input === "string") input = JSON.parse(input);
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const schema = BROWSER_SPECS[name].parameters;
  const result: Record<string, unknown> = {};
  for (const [key, type] of Object.entries(schema.properties)) {
    const value = raw[key];
    const property = type as { type: string; enum?: readonly string[]; minimum?: number; maximum?: number };
    if (value === undefined && !schema.required.includes(key)) continue;
    const matches = property.type === "array" ? Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")
      : property.type === "integer" ? Number.isInteger(value)
      : typeof value === property.type;
    if (!matches || (property.enum && !property.enum.includes(value as string)) ||
      (typeof value === "number" && (!Number.isFinite(value) || value < (property.minimum ?? -Infinity) || value > (property.maximum ?? Infinity))))
      throw new Error(`${name} needs a valid ${key}.`);
    result[key] = value;
  }
  if (name === "browser_tabs" && result.action !== "list" && !result.tab) throw new Error("Give the ID of the tab to select or close.");
  if (name === "browser_wait_for" && result.text === undefined && result.text_gone === undefined && result.seconds === undefined)
    throw new Error("Give text, text_gone or seconds to wait for.");
  return result as BrowserInput;
}

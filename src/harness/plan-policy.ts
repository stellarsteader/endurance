import { shellArgs } from "../lib/shell-session";
import { browserEffect } from "../browser/commands";
import { isBrowserTool, type BrowserTool } from "../browser/types";
import { PLANNING_SHELL_UNAVAILABLE, sandboxed } from "./shell";
import { assignmentInput, type ToolName } from "./tools";

type Effect = "read" | "act" | "chat" | "shell" | "delegate";

// Gemini CLI's plan.toml (Apache-2.0) defaults to denying tools during planning unless explicitly allowed.
const effects: Record<Exclude<ToolName, BrowserTool>, Effect> = {
  list_files: "read", search_files: "read", read_files: "read",
  web_search: "read", web_fetch: "read", read_document: "read", search_document: "read", use_skill: "read",
  edit: "act", write: "act", delete: "act",
  update_todos: "chat", propose_plan: "chat", ask_user: "chat", stop_child: "chat",
  run_shell: "shell", shell_session: "read", delegate_task: "delegate",
};

export function toolEffect(name: string, input?: unknown): Effect {
  if (isBrowserTool(name)) return browserEffect(name, input);
  if (name === "shell_session") {
    const args = shellArgs(input);
    return args?.stop ? "chat" : args?.input ? "act" : "read";
  }
  return Object.hasOwn(effects, name) ? effects[name as keyof typeof effects] : "act";
}

export function planningRefusal(planning: boolean | undefined, name: string, input: unknown, platform?: NodeJS.Platform) {
  if (!planning) return;
  const effect = toolEffect(name, input);
  if (effect === "act") return "Not run: Plan first is on for this chat. Propose a plan with propose_plan and wait for approval before making changes.";
  if (effect === "shell" && !sandboxed(platform)) return PLANNING_SHELL_UNAVAILABLE;
  if (effect === "delegate") {
    const parsed = assignmentInput(input);
    if ("assignments" in parsed && parsed.assignments.some((assignment) => "kind" in assignment && assignment.kind !== "explore"))
      return "Not run: Plan first allows only explore assignments. Put changes in the plan.";
  }
}

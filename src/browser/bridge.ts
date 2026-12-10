import type { BrowserCheck, BrowserInput, BrowserResult, BrowserTool } from "./types";
import type { BrowserGrants } from "./policy";

export type BrowserOperation =
  | { kind: "check"; tool: BrowserTool; input: BrowserInput }
  | { kind: "run"; tool: BrowserTool; input: BrowserInput; stamp: string; size: number; grants: BrowserGrants };

export type BrowserAsk = { type: "browser:ask"; run: string; request: number; operation: BrowserOperation };
export type BrowserCancel = { type: "browser:cancel"; run: string; request: number };
export type BrowserAnswer = { type: "browser:answer"; request: number; reply: BrowserCheck | BrowserResult };

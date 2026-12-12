import type { BrowserTabInfo } from "../browser/types";

export type BrowserBounds = { x: number; y: number; width: number; height: number; inDrawer?: boolean };
export type BrowserControl = "new" | "private" | "select" | "close" | "navigate" | "back" | "forward" | "reload" | "stop" | "accept" | "dismiss";
export interface BrowserState {
  id: string;
  tabs: BrowserTabInfo[];
  active?: string;
  used?: boolean;
}

export interface BrowserAPI {
  state(id: string): Promise<BrowserState>;
  place(id: string, bounds?: BrowserBounds): void;
  control(id: string, action: BrowserControl, value?: string): Promise<void>;
  closeChat(id: string): void;
  onState(listener: (state: BrowserState) => void): () => void;
}

declare global {
  interface Window { enduranceBrowser?: BrowserAPI }
}

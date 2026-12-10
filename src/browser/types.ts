export interface CdpSession {
  send<T = unknown>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  on(event: string, listener: (params: Record<string, any>, sessionId?: string) => void): () => void;
  detach(): void;
}

export interface BrowserBackend<Context, Tab> {
  createContext(chat: string, privateMode: boolean, localAllowed: () => ReadonlySet<string>): Promise<Context>;
  closeContext(context: Context): Promise<void>;
  createTab(context: Context): Promise<{ tab: Tab; session: CdpSession }>;
  closeTab(tab: Tab): void;
}

export const BROWSER_TOOLS = [
  "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_press_key",
  "browser_select_option", "browser_hover", "browser_scroll", "browser_wait_for", "browser_tabs",
  "browser_handle_dialog", "browser_page_source", "browser_console_messages", "browser_network_requests",
  "browser_file_upload", "browser_take_screenshot",
] as const;
export type BrowserTool = typeof BROWSER_TOOLS[number];
export const isBrowserTool = (value: unknown): value is BrowserTool => BROWSER_TOOLS.includes(value as BrowserTool);

export interface BrowserInput {
  url?: string;
  new_tab?: boolean;
  private?: boolean;
  full?: boolean;
  ref?: string;
  double?: boolean;
  text?: string;
  submit?: boolean;
  key?: string;
  values?: string[];
  direction?: string;
  amount?: number;
  text_gone?: string;
  seconds?: number;
  action?: string;
  tab?: string;
  accept?: boolean;
  level?: string;
  contains?: string;
  method?: string;
  status?: number;
  id?: string;
  paths?: string[];
}

export interface BrowserImage {
  mediaType: "image/jpeg" | "image/png";
  data: string;
}

export interface BrowserText {
  text: string;
  observation?: string;
}

export interface BrowserResult extends BrowserText {
  host?: string;
  openedUrl?: string;
  tabUrl?: string | null;
  incomplete?: boolean;
  image?: BrowserImage;
  failed?: boolean;
  needsSnapshot?: boolean;
  changed?: boolean;
}

export interface BrowserCheck {
  stamp: string;
  tabUrl?: string | null;
  host?: string;
  url?: string;
  local?: boolean;
  sensitive?: string;
  error?: string;
}

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
  private: boolean;
  loading: boolean;
  back: boolean;
  forward: boolean;
  dialog?: string;
  dialogType?: string;
}

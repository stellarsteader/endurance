"use client";

import { ArrowLeftIcon, ArrowRightIcon, GlobeIcon, PlusIcon, RotateCwIcon, ShieldIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { BrowserBounds, BrowserControl, BrowserState } from "@/lib/browser-api";
import { cn } from "@/lib/utils";
import { useSession } from "./session-context";

const overlays = [
  "dialog[open]", ":popover-open", "[aria-modal=true]", "[role=dialog]", "[role=alertdialog]",
  "[role=menu]", "[role=listbox]", "[role=tooltip]", "[data-slot$='-overlay']",
  "[data-slot='hover-card-content']", "[data-base-ui-portal]", "[data-radix-popper-content-wrapper]", "[data-sonner-toaster]",
].join(",");

function visibleBounds(surface: HTMLElement): BrowserBounds | undefined {
  if (!surface.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
  const rect = surface.getBoundingClientRect();
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const right = Math.min(innerWidth, Math.floor(rect.right));
  const bottom = Math.min(innerHeight, Math.floor(rect.bottom));
  if (right <= x || bottom <= y) return;
  const drawer = surface.closest("[data-panel-drawer]");
  const backdrop = drawer?.parentElement?.querySelector("[data-slot=dialog-overlay]");
  for (const overlay of document.querySelectorAll<HTMLElement>(overlays)) {
    if (overlay === backdrop || overlay.contains(surface) || surface.contains(overlay)) continue;
    if (!overlay.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = overlay.getBoundingClientRect();
    if (box.width > 0 && box.height > 0 && box.left < right && box.right > x && box.top < bottom && box.bottom > y) return;
  }
  for (const left of [x, right - 1, (x + right) / 2]) {
    for (const top of [y, bottom - 1, (y + bottom) / 2]) {
      // A corner clipped by the panel's rounding hits an ancestor. Only another element there covers the view.
      if (!document.elementFromPoint(left, top)?.contains(surface)) return;
    }
  }
  return { x, y, width: right - x, height: bottom - y, inDrawer: Boolean(drawer) };
}

function BrowserButton({ label, children, onClick, disabled }: {
  label: string; children: ReactNode; onClick: () => void; disabled?: boolean;
}) {
  return (
    <Button aria-label={label} title={label} className="rounded-md" disabled={disabled} onClick={onClick} size="icon-xs" type="button" variant="ghost">
      {children}
    </Button>
  );
}

export function BrowserPanel({ id }: { id: string }) {
  const { active } = useSession();
  const api = typeof window === "undefined" ? undefined : window.enduranceBrowser;
  const surface = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<BrowserState>({ id, tabs: [] });
  const [problem, setProblem] = useState("");
  const [address, setAddress] = useState("");
  const [prompt, setPrompt] = useState("");
  const tab = state.tabs.find((item) => item.id === state.active);

  useEffect(() => {
    if (!api || !active) return;
    let current = true;
    const off = api.onState((state) => { if (state.id === id) setState(state); });
    void api.state(id).then((state) => { if (current) setState(state); }, () => {
      if (current) setProblem("The browser is unavailable.");
    });
    return () => { current = false; off(); };
  }, [api, active, id]);

  const [previousTab, setPreviousTab] = useState(tab);
  if (previousTab !== tab) {
    setPreviousTab(tab);
    if (previousTab?.id !== tab?.id || previousTab?.url !== tab?.url) setAddress(tab?.url === "about:blank" ? "" : tab?.url ?? "");
    if (previousTab?.id !== tab?.id || previousTab?.dialog !== tab?.dialog) setPrompt("");
  }

  const showSurface = Boolean(tab) && tab?.dialog === undefined;
  useLayoutEffect(() => {
    if (!api || !active || !showSurface) return;
    let frame = 0;
    let previous: string | undefined;
    // The native view sits above renderer overlays, including during resize and popup transitions.
    const update = () => {
      const bounds = surface.current && !document.hidden ? visibleBounds(surface.current) : undefined;
      const key = bounds && `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${bounds.inDrawer},${devicePixelRatio}`;
      if (previous !== key) { previous = key; api.place(id, bounds); }
      frame = requestAnimationFrame(update);
    };
    const visibility = () => {
      if (document.hidden) { previous = undefined; api.place(id); }
    };
    document.addEventListener("visibilitychange", visibility);
    frame = requestAnimationFrame(update);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      cancelAnimationFrame(frame);
      api.place(id);
    };
  }, [api, active, id, showSurface]);

  function control(action: BrowserControl, value?: string) {
    setProblem("");
    void api?.control(id, action, value).catch((error: Error) => {
      setProblem(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ""));
    });
  }

  if (!api) return <p className="p-3 text-[13px] text-muted-foreground">The browser is unavailable.</p>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2">
        <div aria-label="Open tabs" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {state.tabs.map((item) => (
            <div key={item.id} className={cn("flex min-w-0 shrink-0 items-center rounded-md", item.id === state.active && "bg-muted")}>
              <Button aria-label={item.private ? `Private tab: ${item.title || "New tab"}` : undefined} aria-pressed={item.id === state.active} className="max-w-36 rounded-md" onClick={() => control("select", item.id)} size="xs" variant="ghost">
                {item.private && <ShieldIcon />}
                <span className="truncate">{item.title || "New tab"}</span>
              </Button>
              <BrowserButton label="Close tab" onClick={() => control("close", item.id)}><XIcon /></BrowserButton>
            </div>
          ))}
        </div>
        <BrowserButton label="New tab" onClick={() => control("new")}><PlusIcon /></BrowserButton>
        <BrowserButton label="New private tab" onClick={() => control("private")}><ShieldIcon /></BrowserButton>
      </div>
      <form className="flex h-9 shrink-0 items-center gap-1 border-b px-2" onSubmit={(event) => {
        event.preventDefault();
        const value = address.trim();
        if (value && value !== tab?.url) control("navigate", /^[a-z][a-z\d+.-]*:\/\//i.test(value) || /^about:/i.test(value) ? value : `https://${value}`);
      }}>
        <BrowserButton label="Back" disabled={!tab?.back} onClick={() => control("back")}><ArrowLeftIcon /></BrowserButton>
        <BrowserButton label="Forward" disabled={!tab?.forward} onClick={() => control("forward")}><ArrowRightIcon /></BrowserButton>
        <BrowserButton label={tab?.loading ? "Stop" : "Reload"} disabled={!tab} onClick={() => control(tab?.loading ? "stop" : "reload")}>
          {tab?.loading ? <SquareIcon /> : <RotateCwIcon />}
        </BrowserButton>
        <input aria-label="Page address" autoComplete="off" spellCheck={false} type="text" className="h-6 min-w-0 flex-1 rounded-md border bg-background px-1.5 text-[12px] leading-[1.35] outline-none focus-visible:border-ring" value={address} onChange={(event) => setAddress(event.target.value)} placeholder="Enter a page address" />
      </form>
      {problem && <p role="alert" className="shrink-0 px-3 py-1 text-[13px] text-destructive">{problem}</p>}
      {tab?.dialog !== undefined ? (
        <form
          aria-label="Browser dialog"
          className="flex flex-col gap-2 p-3 text-[13px] leading-[1.4]"
          data-open=""
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            control("dismiss");
          }}
          onSubmit={(event) => { event.preventDefault(); control("accept", prompt); }}
          role="dialog"
        >
          <p>{tab.dialog || "The page is asking for confirmation."}</p>
          {tab.dialogType === "prompt" && <input aria-label="Dialog response" className="h-7 rounded-md border bg-background px-1.5" onChange={(event) => setPrompt(event.target.value)} value={prompt} />}
          <div className="flex gap-2">
            <Button className="rounded-md" onClick={() => control("dismiss")} size="sm" type="button" variant="outline">Cancel</Button>
            <Button className="rounded-md" size="sm" type="submit">OK</Button>
          </div>
        </form>
      ) : tab ? <div aria-label="Live browser" className="min-h-0 flex-1" ref={surface} /> : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-3 text-center text-[13px] text-muted-foreground">
          <GlobeIcon className="size-4" />
          <p>Enter an address to open a page.</p>
        </div>
      )}
    </div>
  );
}

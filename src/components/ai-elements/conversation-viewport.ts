import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { followWriting, turnSpace } from "@/lib/turn-layout";

interface Turn {
  turn?: string;
  live: boolean;
  suspended: boolean;
}

function readingAnchors(scroll: HTMLElement, body: HTMLElement) {
  const view = scroll.getBoundingClientRect();
  const x = view.left + view.width / 2;
  const at = (y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>("p, li, pre, table, button, [data-message-id]");
  const answer = body.lastElementChild?.querySelector<HTMLElement>(".find-message-text");
  return [...new Set([at(view.top + 1), at(view.top + view.height / 2), answer])]
    .filter((el): el is HTMLElement => !!el && body.contains(el))
    .map(el => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > view.top && rect.top < view.bottom)
    .map(({ el, rect }) => ({ el, y: rect.top - view.top }));
}

export function useTurnViewport({ turn, live, suspended }: Turn) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const current = useRef<Turn>({ turn, live, suspended });
  const update = useRef<(jumpToEnd?: boolean) => void>(undefined);
  const follow = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  const stopScroll = useCallback(() => { follow.current = false; setAtEnd(false); }, []);
  const scrollToBottom = useCallback(() => {
    follow.current = true;
    setAtEnd(true);
    update.current?.(true);
  }, []);
  useLayoutEffect(() => {
    current.current = { turn, live, suspended };
    update.current?.();
  }, [turn, live, suspended]);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const body = bodyRef.current;
    const spacer = spacerRef.current;
    if (!scroll || !content || !body || !spacer) return;
    let previous: Turn | undefined;
    let stored = true;
    let lastHeight = 0;
    let anchored = false;
    let peak = 0;
    let alignOnMount = true;
    let lastTop = scroll.scrollTop;
    let lastEnd = 0;
    let lastWidth = 0;
    let writing: Element | null = null;
    let writingHeight = 0;
    let anchors: ReturnType<typeof readingAnchors> = [];
    let user: HTMLElement | null = null;
    const fit = (jumpToEnd = false) => {
      if (!scroll.clientHeight) return;
      const state = current.current;
      const newTurn = state.live && (!previous?.live || previous.turn !== state.turn);
      if (!previous || previous.turn !== state.turn || !user?.isConnected) {
        user = state.turn ? body.querySelector<HTMLElement>(`.is-user[data-message-id="${CSS.escape(state.turn)}"]`) : null;
        anchored = state.live;
        alignOnMount = true;
        stored = !state.live;
      }
      if (newTurn) {
        stored = false;
        anchored = true;
        follow.current = true;
      }
      if (state.suspended) anchored = false;
      const insets = getComputedStyle(content);
      const used = user ? body.getBoundingClientRect().bottom - user.getBoundingClientRect().top : 0;
      if (!state.live || newTurn || state.suspended || lastWidth !== body.clientWidth) peak = 0;
      if (state.live && !state.suspended) peak = Math.max(peak, used);
      const room = anchored && user ? turnSpace(scroll.clientHeight, parseFloat(insets.paddingTop) + parseFloat(insets.paddingBottom), used, peak) : 0;
      const height = `${room}px`;
      if (spacer.style.height !== height) spacer.style.height = height;
      const end = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const active = user?.closest("[data-user-message]")?.nextElementSibling?.querySelectorAll("[data-writing]");
      const block = active?.[active.length - 1] ?? null;
      const blockHeight = block?.getBoundingClientRect().height ?? 0;
      let target = lastTop;
      const resizedAtEnd = previous && lastHeight !== scroll.clientHeight && Math.ceil(lastTop) >= lastEnd;
      if (jumpToEnd || (alignOnMount && user) || newTurn || !previous || (follow.current && (stored || resizedAtEnd || (state.suspended && !previous.suspended)))) {
        target = end;
        alignOnMount = !user;
      } else if (anchored && state.live && room > 0 && follow.current && peak === used) {
        target = end;
      } else {
        // Preserve a surviving reading anchor across layout changes, as in T3 Code's MessagesTimeline.tsx (174a0188d7).
        const anchor = anchors.find(({ el }) => el.isConnected && el.getClientRects().length);
        if (anchor) target = scroll.scrollTop + anchor.el.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.y;
        if (follow.current && state.live && !state.suspended) {
          const growth = block ? blockHeight - (writing === block ? writingHeight : 0) : 0;
          target = followWriting(target, lastEnd, end, growth);
        }
      }
      if (scroll.scrollTop !== target) scroll.scrollTop = target;
      lastTop = scroll.scrollTop;
      lastEnd = end;
      lastWidth = body.clientWidth;
      lastHeight = scroll.clientHeight;
      writing = block;
      writingHeight = blockHeight;
      previous = state;
      anchors = readingAnchors(scroll, body);
      setAtEnd(follow.current && Math.ceil(lastTop) >= end);
    };
    const onScroll = () => {
      if (!scroll.clientHeight || scroll.scrollTop === lastTop) return;
      follow.current = Math.ceil(scroll.scrollTop) >= scroll.scrollHeight - scroll.clientHeight;
      lastTop = scroll.scrollTop;
      anchors = readingAnchors(scroll, body);
      setAtEnd(follow.current);
    };
    const onDisclosure = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[aria-expanded]")) {
        peak = 0;
        anchors = [];
      }
    };
    const wheel = (event: WheelEvent) => { if (event.deltaY < 0) stopScroll(); };
    const observer = new ResizeObserver(() => fit());
    observer.observe(scroll);
    observer.observe(body);
    // The runtime can mount the new message after its chat status has already changed.
    const messages = new MutationObserver(() => fit());
    messages.observe(body, { childList: true });
    body.addEventListener("click", onDisclosure, true);
    scroll.addEventListener("scroll", onScroll);
    scroll.addEventListener("wheel", wheel, { passive: true });
    update.current = fit;
    fit();
    return () => {
      observer.disconnect();
      messages.disconnect();
      update.current = undefined;
      body.removeEventListener("click", onDisclosure, true);
      scroll.removeEventListener("scroll", onScroll);
      scroll.removeEventListener("wheel", wheel);
    };
  }, [stopScroll]);
  return useMemo(() => ({ scrollRef, contentRef, bodyRef, spacerRef, stopScroll, scrollToBottom, isAtBottom: atEnd }),
    [stopScroll, scrollToBottom, atEnd]);
}

export const ViewportContext = createContext<ReturnType<typeof useTurnViewport> | null>(null);

export function useConversationViewport() {
  const value = useContext(ViewportContext);
  if (!value) throw new Error("Conversation viewport is missing");
  return value;
}

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { atScrollEnd, followAfterScroll, startsTurnAnchor, turnSpace, viewportTarget, type ViewportTurn } from "@/lib/turn-layout";

function readingAnchors(scroll: HTMLElement, body: HTMLElement) {
  const view = scroll.getBoundingClientRect();
  const x = view.left + view.width / 2;
  const at = (y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>("p, li, pre, table, button, [data-message-id]");
  const points = [view.top + 1, view.top + view.height / 2];
  const textAnchors = points.flatMap(y => {
    const caret = document.caretPositionFromPoint(x, y);
    if (!caret || !(caret.offsetNode instanceof Text) || !body.contains(caret.offsetNode) || !caret.offsetNode.length) return [];
    const range = new Range();
    const offset = Math.min(caret.offset, caret.offsetNode.length - 1);
    range.setStart(caret.offsetNode, offset);
    range.setEnd(caret.offsetNode, offset + 1);
    const rect = range.getBoundingClientRect();
    return rect.top <= y && rect.bottom >= y ? [{ el: caret.offsetNode, position: range, y: rect.top - view.top }] : [];
  });
  const answer = body.lastElementChild?.querySelector<HTMLElement>(".find-message-text");
  const elements = [...new Set([...points.map(at), answer])]
    .filter((el): el is HTMLElement => !!el && body.contains(el))
    .map(el => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > view.top && rect.top < view.bottom)
    .map(({ el, rect }) => ({ el, position: el, y: rect.top - view.top }));
  return [...textAnchors, ...elements];
}

export function useTurnViewport({ turn, live, suspended }: ViewportTurn) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const current = useRef<ViewportTurn>({ turn, live, suspended });
  const update = useRef<() => void>(undefined);
  const follow = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  const stopScroll = useCallback(() => { follow.current = false; }, []);
  const scrollToBottom = useCallback(() => {
    follow.current = true;
    update.current?.();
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
    let previous: ViewportTurn | undefined;
    let anchored = false;
    let peak = 0;
    let lastTop = scroll.scrollTop;
    let lastWidth = 0;
    let anchors: ReturnType<typeof readingAnchors> = [];
    let user: HTMLElement | null = null;
    let wasAtEnd = true;
    const syncEnd = (end: number) => {
      const atEnd = atScrollEnd(scroll.scrollTop, end);
      follow.current = followAfterScroll(follow.current, atEnd && !wasAtEnd ? "end" : "layout");
      wasAtEnd = atEnd;
      setAtEnd(atEnd);
    };
    const fit = () => {
      if (!scroll.clientHeight) return;
      const state = current.current;
      const newTurn = startsTurnAnchor(previous, state);
      if (!previous || previous.turn !== state.turn || !user?.isConnected) {
        user = state.turn ? body.querySelector<HTMLElement>(`.is-user[data-message-id="${CSS.escape(state.turn)}"]`) : null;
      }
      if (newTurn) {
        anchored = true;
        if (previous?.turn !== state.turn) follow.current = true;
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
      // Detached readers keep a surviving anchor, as in T3 Code's MessagesTimeline.tsx (174a0188d7).
      const anchor = !follow.current && anchors.find(({ el, position }) => el.isConnected && position.getClientRects().length);
      const readingTop = anchor ? scroll.scrollTop + anchor.position.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.y : scroll.scrollTop;
      const target = viewportTarget(follow.current, end, readingTop);
      if (scroll.scrollTop !== target) scroll.scrollTop = target;
      lastTop = scroll.scrollTop;
      lastWidth = body.clientWidth;
      previous = state;
      anchors = follow.current ? [] : readingAnchors(scroll, body);
      syncEnd(end);
    };
    let scrollbar = false;
    const detach = () => {
      follow.current = followAfterScroll(follow.current, "up");
      anchors = readingAnchors(scroll, body);
    };
    const onScroll = () => {
      if (!scroll.clientHeight) return;
      if (body.clientWidth !== lastWidth) { fit(); return; }
      const top = scroll.scrollTop;
      const end = scroll.scrollHeight - scroll.clientHeight;
      if (scrollbar && top < Math.min(lastTop, end) && !atScrollEnd(top, end)) detach();
      lastTop = top;
      syncEnd(end);
      if (follow.current && !atScrollEnd(top, end)) fit();
      else if (!follow.current) anchors = readingAnchors(scroll, body);
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.deltaY >= 0 || scroll.scrollTop <= 0) return;
      for (let node = event.target instanceof Element ? event.target : null; node && node !== scroll; node = node.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollTop > 0) return;
      }
      detach();
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) {
        if (scroll.scrollTop > 0) detach();
      }
    };
    const pointer = (event: PointerEvent) => {
      const left = scroll.getBoundingClientRect().left + scroll.clientLeft;
      scrollbar = event.target === scroll && (event.clientX < left || event.clientX >= left + scroll.clientWidth);
    };
    const release = () => { scrollbar = false; };
    const onDisclosure = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[aria-expanded]")) {
        peak = 0;
        anchors = [];
      }
    };

    const observer = new ResizeObserver(() => fit());
    observer.observe(scroll);
    observer.observe(body);
    // The runtime can mount the new message after its chat status has already changed.
    const messages = new MutationObserver(() => fit());
    messages.observe(body, { childList: true });
    body.addEventListener("click", onDisclosure, true);
    scroll.addEventListener("scroll", onScroll);
    scroll.addEventListener("scrollend", onScroll);
    scroll.addEventListener("keydown", key);
    scroll.addEventListener("pointerdown", pointer);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    scroll.addEventListener("wheel", wheel, { passive: true });
    update.current = fit;
    fit();
    return () => {
      observer.disconnect();
      messages.disconnect();
      update.current = undefined;
      body.removeEventListener("click", onDisclosure, true);
      scroll.removeEventListener("scroll", onScroll);
      scroll.removeEventListener("scrollend", onScroll);
      scroll.removeEventListener("keydown", key);
      scroll.removeEventListener("pointerdown", pointer);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      scroll.removeEventListener("wheel", wheel);
    };
  }, []);
  return useMemo(() => ({ scrollRef, contentRef, bodyRef, spacerRef, stopScroll, scrollToBottom, isAtBottom: atEnd }),
    [stopScroll, scrollToBottom, atEnd]);
}

export const ViewportContext = createContext<ReturnType<typeof useTurnViewport> | null>(null);

export function useConversationViewport() {
  const value = useContext(ViewportContext);
  if (!value) throw new Error("Conversation viewport is missing");
  return value;
}

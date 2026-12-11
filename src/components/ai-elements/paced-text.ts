"use client";

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

// Keep the previous pacer's live lag, finish window and markdown paint interval.
const LIVE_MS = 300;
const FINISH_MS = 150;
const PAINT_MS = 32;
// The previous arrival-rate estimate gives each new sample 20% weight and floors it at one 60 Hz frame (~16 ms).
const SAMPLE_WEIGHT = 0.2;
const MIN_SAMPLE_MS = 16;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const motionQuery = typeof window === "undefined" ? undefined : window.matchMedia?.("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => motionQuery?.matches ?? false;

function subscribeToMotionPreference(notify: () => void) {
  motionQuery?.addEventListener("change", notify);
  return () => motionQuery?.removeEventListener("change", notify);
}

interface Pace {
  source: string;
  ends: number[];
  released: number;
  painted: number;
  paintedAt: number;
  arrivedAt: number | undefined;
  tickedAt: number;
  deadline: number | undefined;
  rate: number;
  credit: number;
  live: boolean;
}

interface PaceOptions {
  immediate: boolean;
  initiallyCaughtUp?: boolean;
}

export function usePacedText(text: string, live: boolean, { immediate, initiallyCaughtUp }: PaceOptions) {
  const reducedMotion = useSyncExternalStore(subscribeToMotionPreference, prefersReducedMotion, () => false);
  const bypass = immediate || reducedMotion;
  const [shown, setShown] = useState<string | null>(() => live && !bypass && !initiallyCaughtUp ? "" : null);
  const baseline = useRef(shown ?? text);
  const pace = useRef<Pace | null>(null);

  useLayoutEffect(() => {
    const showAll = (source: string) => {
      baseline.current = source;
      pace.current = null;
      setShown(null);
    };
    if (bypass || (!live && !pace.current)) {
      showAll(text);
      return;
    }

    const now = performance.now();
    if (!pace.current) {
      const ends = Array.from(graphemes.segment(baseline.current), ({ index, segment }) => index + segment.length);
      pace.current = {
        source: baseline.current,
        ends,
        released: ends.length,
        painted: baseline.current.length,
        paintedAt: -Infinity,
        arrivedAt: undefined,
        tickedAt: now,
        deadline: undefined,
        rate: 0,
        credit: 0,
        live,
      };
      setShown(baseline.current);
    }
    const state = pace.current;
    const finishing = state.live && !live;
    state.live = live;

    // A transport chunk can end halfway through a surrogate pair.
    const source = live ? text.replace(/[\uD800-\uDBFF]$/, "") : text;
    if (source !== state.source) {
      const { ends } = state;
      const previousCount = ends.length;
      const append = source.startsWith(state.source);
      const trim = state.source.startsWith(source);
      const sharedLength = append || trim ? Math.min(source.length, state.source.length) : 0;
      // A new suffix can extend the last received grapheme (combining marks, ZWJ, regional indicators).
      while (ends.length && ends[ends.length - 1] >= sharedLength) ends.pop();
      const start = ends.at(-1) ?? 0;
      for (const { index, segment } of graphemes.segment(source.slice(start))) {
        ends.push(start + index + segment.length);
      }
      const added = ends.length - previousCount;
      if (append && added > 0) {
        if (state.arrivedAt !== undefined) {
          const sample = added / Math.max(MIN_SAMPLE_MS, now - state.arrivedAt);
          state.rate = state.rate ? state.rate * (1 - SAMPLE_WEIGHT) + sample * SAMPLE_WEIGHT : sample;
        }
        state.arrivedAt = now;
      }
      state.source = source;
      state.released = append || trim ? Math.min(state.released, ends.length) : ends.length;
      if ((!append && !trim) || state.painted > source.length) {
        state.painted = source.length;
        state.paintedAt = now;
        setShown(source);
      }
    }

    const hasBacklog = () => state.painted !== source.length || state.released < state.ends.length;
    if (!hasBacklog()) {
      state.deadline = undefined;
      if (!live) showAll(source);
      return;
    }

    if (state.deadline === undefined) {
      state.deadline = now + (live ? LIVE_MS : FINISH_MS);
      state.tickedAt = now;
      // Every burst can start with one grapheme available for the next paint.
      state.credit = 1;
    } else if (finishing) {
      state.deadline = Math.min(state.deadline, now + FINISH_MS);
    }
    const deadline = state.deadline;
    let frame: number;
    const tick = (time: number) => {
      const backlog = state.ends.length - state.released;
      const due = time >= deadline;
      if (due) {
        state.released = state.ends.length;
      } else if (backlog > 0 && time > state.tickedAt) {
        const speed = Math.max(live ? state.rate : 0, backlog / (deadline - state.tickedAt));
        state.credit = Math.min(backlog, state.credit + speed * (time - state.tickedAt));
        const count = Math.floor(state.credit);
        state.released += count;
        state.credit -= count;
      }
      state.tickedAt = time;

      const end = state.ends[state.released - 1] ?? 0;
      if (end !== state.painted && (due || time - state.paintedAt >= PAINT_MS || (!live && end === source.length))) {
        state.painted = end;
        state.paintedAt = time;
        setShown(source.slice(0, end));
      }
      if (hasBacklog()) {
        frame = requestAnimationFrame(tick);
      } else {
        state.deadline = undefined;
        if (!live) showAll(source);
      }
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [bypass, live, text]);

  const visible = bypass ? text : shown ?? text;
  const isAnimating = live || visible !== text;
  return { shown: visible, isAnimating, fade: !bypass && isAnimating };
}

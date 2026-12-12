/** The last sent message can sit at the top until the turn fills the viewport. */
export function turnSpace(viewport: number, insets: number, used: number, peak: number) {
  return Math.max(0, viewport - insets - used, peak - used);
}

export interface ViewportTurn {
  turn?: string;
  live: boolean;
  suspended: false | "decision" | "interrupted";
}

export function startsTurnAnchor(previous: ViewportTurn | undefined, state: ViewportTurn) {
  return state.live && (previous?.turn !== state.turn || (!previous?.live && previous?.suspended !== "decision"));
}

/** scrollHeight and clientHeight round to CSS pixels; scrollTop can be fractional. */
export function atScrollEnd(top: number, end: number) {
  return end - top <= 1;
}

export function followAfterScroll(following: boolean, event: "up" | "end" | "layout") {
  return event === "layout" ? following : event === "end";
}

export function viewportTarget(following: boolean, end: number, readingTop: number) {
  return following ? end : Math.min(end, Math.max(0, readingTop));
}

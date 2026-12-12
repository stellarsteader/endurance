/** The last sent message can sit at the top until the turn fills the viewport. */
export function turnSpace(viewport: number, insets: number, used: number, peak: number) {
  return Math.max(0, viewport - insets - used, peak - used);
}

/** Newly inserted cards can extend the scroll range without pulling the reader to them. */
export function followWriting(top: number, previousEnd: number, end: number, writingGrowth: number) {
  // scrollHeight is integral while line boxes retain fractional CSS pixels.
  return Math.min(end, top + Math.max(0, Math.min(end - previousEnd, Math.ceil(writingGrowth))));
}

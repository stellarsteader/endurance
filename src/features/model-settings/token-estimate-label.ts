import type { TextCalibration } from "../../lib/token-estimate";

const percentChange = (ratio: number) => Math.round((ratio - 1) * 100);

function difference(change: number, direction = 0) {
  if (!change && !direction) return undefined;
  const adjective = (change || direction) > 0 ? "larger" : "smaller";
  return change ? `${Math.abs(change)}% ${adjective}` : `slightly ${adjective}`;
}

function comparison(change: number) {
  const size = difference(change);
  return size ? `are ${size} than estimated` : "match the estimate";
}

export function tokenEstimateLabel({ ascii, nonAscii }: TextCalibration) {
  if (ascii === undefined) {
    return nonAscii === undefined ? "No measurements yet." : `Measured requests ${comparison(percentChange(nonAscii))} for other scripts.`;
  }
  const english = percentChange(ascii);
  if (nonAscii === undefined) return `Measured requests ${comparison(english)}.`;
  const other = percentChange(nonAscii);
  const englishDirection = Math.sign(ascii - 1);
  const otherDirection = Math.sign(nonAscii - 1);
  if (english === other && englishDirection === otherDirection) return `Measured requests ${comparison(english)}.`;
  const englishSize = difference(english, englishDirection);
  const otherSize = difference(other, otherDirection);
  if (englishSize && otherSize) {
    return `Measured requests are ${englishSize} than estimated for English and code, and ${otherSize} for other scripts.`;
  }
  return `Measured requests ${comparison(english)} for English and code and ${comparison(other)} for other scripts.`;
}

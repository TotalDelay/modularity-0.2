/// <reference lib="dom" />
// One piece of context as the screen shows it: a thin header naming where it comes from (screen
// furniture, visibly not part of the text) above the exact text, unchanged. A cache pin on it is drawn by the
// caller as a pin mark after it (pin-marks.ts), where the pin sits.
import { el } from "../lib/dom.ts";
import type { PieceReport } from "../../core/assembly/types.ts";
import { count, pieceSourceText } from "./logic.ts";

export function pieceElement(sourceLabel: string, piece: PieceReport, text: string): HTMLElement {
  const head = el("div", { class: "cx-piece-head", "aria-label": "Where this piece comes from (not part of the text)" },
    el("span", { class: "cx-piece-source" }, pieceSourceText(sourceLabel, piece.path, piece.lines)),
    el("span", { class: "cx-piece-size" }, `${count(piece.characters, "char")} · ${count(piece.estimatedTokens, "token")} est.`));
  const body = el("pre", { class: "cx-piece-text", "data-index": piece.index });
  body.textContent = text;
  return el("div", { class: "cx-piece", "data-index": piece.index }, head, body);
}

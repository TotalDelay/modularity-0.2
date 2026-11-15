/// <reference lib="dom" />
// Opened from a wire's label, in place on the canvas: exactly the text that wire delivers,
// read-only, nothing added (each piece under its thin source header), its problems in the report's
// own words, and the button that removes the wire.
import { el, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import type { ViewContext } from "./context.ts";
import { deliveryText, sizeText, wireSize } from "./logic.ts";
import { pieceElement } from "./pieces.ts";
import { wireReportOf } from "./wire-report.ts";
import { notSentWords, pinMarkHead } from "./pin-logic.ts";
import { sentPinMark } from "./pin-marks.ts";

export type WireText = { wireId: string; element: HTMLElement; update(at: { x: number; y: number } | null): void; close(): void };

export function openWireText(ctx: ViewContext, wireId: string, onClose: () => void): WireText {
  const title = el("span", { class: "cx-wt-title" });
  const size = el("span", { class: "cx-wt-size" });
  const remove = el("button", { class: "ui-btn danger", type: "button", "data-test": "remove-wire" }, "Remove wire");
  const close = el("button", { class: "ui-btn", type: "button", "data-test": "close-wire-text" }, "Close");
  const error = el("div", { class: "ui-error", role: "alert", hidden: true });
  const problems = el("div", { class: "cx-wt-problems" });
  const pieces = el("div", { class: "cx-wt-pieces" });
  const element = el("div", { class: "cx-wire-text", "data-wire": wireId, "data-test": "wire-text" },
    el("div", { class: "cx-wt-head" }, el("div", { class: "cx-wt-words" }, title, size), el("div", { class: "cx-wt-acts" }, remove, close)),
    error, problems, el("div", { class: "cx-wt-scroll" }, pieces));
  let signature = "";

  const finish = () => { element.remove(); onClose(); };
  close.addEventListener("click", finish);
  remove.addEventListener("click", async () => {
    remove.disabled = true;
    try {
      await api("DELETE", `/environments/${ctx.environmentId()}/wires/${wireId}`);
      if (ctx.disposed()) return;
      finish();
      ctx.reload();
    } catch (failure) {
      if (ctx.disposed()) return;
      remove.disabled = false;
      error.textContent = messageOf(failure);
      error.hidden = false;
    }
  });

  function update(at: { x: number; y: number } | null): void {
    const data = ctx.data();
    const wire = data.wires.find((item) => item.id === wireId);
    if (!wire || !at) { finish(); return; }
    element.style.left = `${Math.max(0, at.x - 40)}px`;
    element.style.top = `${at.y + 26}px`;
    setText(title, `Wire ${wire.position + 1} into ${ctx.labelOf(wire.to)}: ${deliveryText(wire.delivers, ctx.fileCountOf(wire.from))}`);
    const found = wireReportOf(data, wire);
    const next = JSON.stringify([found?.report, found?.report.pieces.map((piece) => found.assembly.pieces[piece.index]?.text),
      found?.assembly.report.pins.list.find((item) => item.wireId === wireId)?.coversTokens, found?.assembly.report.pins.takesPins]);
    if (next === signature) return;
    signature = next;
    if (!found) {
      setText(size, "");
      problems.replaceChildren(el("div", { class: "cx-wt-problem" }, "What this wire delivers is not known yet."));
      pieces.replaceChildren();
      return;
    }
    const total = wireSize(found.report);
    setText(size, sizeText(total.characters, total.estimatedTokens));
    problems.replaceChildren(...found.report.problems.map((problem) => el("div", { class: "cx-wt-problem" }, problem.message)));
    const label = found.report.source.found ? found.report.source.label : found.report.source.id;
    // A pin on this wire sits after its last piece: its mark there (its warmth is on the label above).
    const pin = found.assembly.report.pins.list.find((item) => item.kind === "wire" && item.wireId === wireId) ?? null;
    pieces.replaceChildren(...found.report.pieces.flatMap((piece) => [
      pieceElement(label, piece, found.assembly.pieces[piece.index]?.text ?? ""),
      ...(pin && pin.afterPiece === piece.index
        ? [sentPinMark(pinMarkHead(pin), pin.sent ? undefined : notSentWords(found.assembly.report.pins))] : []),
    ]));
    if (found.report.pieces.length === 0) pieces.append(el("div", { class: "cx-group-empty" }, "This wire sends nothing."));
  }

  return { wireId, element, update, close: finish };
}

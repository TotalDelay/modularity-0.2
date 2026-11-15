/// <reference lib="dom" />
// "What was sent" for one call, opened in place under the answer: everything the model received, in
// order. First what the sign-in route itself put before the pieces (when the call record says so),
// then every piece under its thin source header (the look of "What it gets" in the Context logic view), a pin
// mark after each piece the call sent with a cache pin, the tool definitions, which messages of this chat went
// with it (and the conversation pin on the last of them, when one was sent), and the call's usage numbers.
import { el } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { pieceElement } from "../context-view/pieces.ts";
import type { PieceReport } from "../../core/assembly/types.ts";
import type { CallView, RoutePiece } from "../../core/session/types.ts";
import { num, outcomeText } from "./logic.ts";
import { sentPinMark } from "../context-view/pin-marks.ts";
import { pinTime } from "../context-view/pin-logic.ts";

/** Call files written before route pieces (or pins) were kept have none: then nothing extra is shown. */
type LoadedCall = Omit<CallView, "routePieces" | "pins"> & { routePieces?: RoutePiece[]; pins?: CallView["pins"] };

const chars = (text: string) => [...text].length;

function plainReport(index: number, text: string): PieceReport {
  const characters = chars(text);
  return { index, path: "", lines: null, characters, estimatedTokens: Math.ceil(characters / 4), cachePin: null };
}

/** partsNow(i): how many parts message i has now (queued words can join the last message after a call). */
export function renderCall(call: LoadedCall, partsNow: (index: number) => number | undefined): HTMLElement {
  const root = el("div", { class: "ch-sent-inner" });
  const ended = outcomeText(call.outcome);
  root.append(el("div", { class: "ch-sent-facts" },
    `Call ${call.number} · ${call.provider} · ${call.model} · effort ${call.effort || "(none)"}${ended ? ` · ${ended}` : ""}`));

  const pieces = el("div", { class: "ch-sent-pieces", "data-test": "sent-pieces" });
  const route = Array.isArray(call.routePieces) ? call.routePieces : [];
  route.forEach((piece, n) => {
    const element = pieceElement(`Added by the sign-in route · ${piece.source.label}`, plainReport(n, piece.text), piece.text);
    element.classList.add("ch-route-piece");
    element.dataset.route = "true";
    pieces.append(element);
  });
  const reports = new Map<number, PieceReport>();
  for (const wire of call.assembly.wires) for (const piece of wire.pieces) reports.set(piece.index, piece);
  let tokensSoFar = 0;
  call.pieceTexts.forEach((text, index) => {
    const source = call.pieces[index]?.source.label ?? "unknown source";
    const report = reports.get(index) ?? plainReport(index, text);
    const element = pieceElement(source, report, text);
    element.dataset.piece = String(index);
    pieces.append(element);
    tokensSoFar += report.estimatedTokens;
    // The pin as this call sent it, on this piece.
    const pin = call.pieces[index]?.cachePin;
    if (pin) pieces.append(sentPinMark(`Cache pin ${pinTime(pin)} sent here · caches everything above · about ${num(tokensSoFar)} token${tokensSoFar === 1 ? "" : "s"}`));
  });
  if (route.length === 0 && call.pieceTexts.length === 0) {
    pieces.append(el("div", { class: "ch-faint" }, "No context pieces: nothing was wired into the agent for this call."));
  }
  root.append(el("div", { class: "ch-sent-head" }, el("span", { class: "lbl" }, "Context, in order"),
    el("span", { class: "ch-sent-note" }, "The headers are not part of the text.")), pieces);

  const tools = el("div", { class: "ch-sent-tools" });
  if (call.tools.length === 0) tools.append(el("div", { class: "ch-faint" }, "No tool definitions were sent."));
  for (const tool of call.tools) {
    tools.append(el("details", { class: "ch-tool" }, el("summary", {}, el("span", { class: "ch-tool-name" }, tool.name), el("span", { class: "ch-tool-id" }, tool.description)),
      el("pre", { class: "ch-tool-text" }, JSON.stringify(tool.inputSchema, null, 2))));
  }
  root.append(el("div", { class: "ch-sent-head" }, el("span", { class: "lbl" }, "Tools")), tools);

  const { count, lastParts } = call.messages;
  const now = partsNow(count - 1);
  const cut = now !== undefined && lastParts < now
    ? ` (the last of them only with its first ${num(lastParts)} part${lastParts === 1 ? "" : "s"}: what is below that came later)` : "";
  const conversation = count === 0 ? "No messages." : count === 1
    ? `Message 1 of this chat, exactly as shown above${cut}.`
    : `Messages 1 to ${num(count)} of this chat, exactly as shown above${cut}.`;
  const conversationPin = (call.pins ?? []).find((pin) => pin.kind === "conversation");
  root.append(el("div", { class: "ch-sent-head" }, el("span", { class: "lbl" }, "Conversation")),
    el("div", { class: "ch-sent-line", "data-test": "sent-messages" }, conversation));
  if (conversationPin && count > 0) {
    root.append(sentPinMark(`Conversation pin ${pinTime(conversationPin.pin)} sent on the last message (message ${num(count)}) · caches everything above plus the conversation`));
  }

  const usage = call.usage;
  const cells: [string, string][] = usage
    ? [["Input", num(usage.input)], ["Cache read", num(usage.cacheRead)], ["Cache write", num(usage.cacheWrite)], ["Output", num(usage.output)]]
    : [];
  root.append(el("div", { class: "ch-sent-head" }, el("span", { class: "lbl" }, "Usage"),
    el("span", { class: "ch-sent-note" }, `As ${call.provider} reported it, in tokens.`)),
  usage
    ? el("div", { class: "ch-usage", "data-test": "sent-usage" }, ...cells.map(([name, value]) => el("div", { class: "ch-usage-cell" }, el("span", { class: "lbl" }, name), el("b", {}, value))))
    : el("div", { class: "ch-faint", "data-test": "sent-usage" }, "No usage was reported for this call."));
  return root;
}

export type WhatWasSent = { element: HTMLElement; toggle(): boolean; dispose(): void };

/** The panel for call `number`; read when opened (again on each opening, so it is never stale). */
export function createWhatWasSent(sessionId: string, number: number, changed: () => void, partsNow: (index: number) => number | undefined): WhatWasSent {
  const element = el("div", { class: "ch-sent", "data-test": "sent-panel", "data-call": number, hidden: true });
  let disposed = false;
  let reading = 0;
  async function load(): Promise<void> {
    const mine = ++reading;
    element.replaceChildren(el("div", { class: "ch-faint" }, "Reading the call…"));
    try {
      const { call } = await api<{ call: LoadedCall }>("GET", `/sessions/${sessionId}/calls/${number}`);
      if (disposed || mine !== reading) return;
      element.replaceChildren(renderCall(call, partsNow));
    } catch (error) {
      if (disposed || mine !== reading) return;
      element.replaceChildren(el("div", { class: "ui-error" }, `This call could not be read: ${messageOf(error)}`));
    }
    changed();
  }
  return {
    element,
    toggle() {
      element.hidden = !element.hidden;
      if (!element.hidden) void load();
      changed();
      return !element.hidden;
    },
    dispose() { disposed = true; },
  };
}

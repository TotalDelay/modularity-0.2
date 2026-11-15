/// <reference lib="dom" />
// Pin marks as the page draws them: between pieces where a pin sits (What it gets, a wire's exact text,
// the Chat view's What was sent), saying its time, what it covers and, per model, how warm it is with a
// live countdown. A mark of a pin the provider does not take is greyed and says "not sent". The words
// come from pin-logic.ts; this file only draws them. Style classes start with "pm-" (shared by views).
import { el, setClass, setText } from "../lib/dom.ts";
import { modelList, providerList } from "../lib/provider-lists.ts";
import type { PinProblem, PinReport, PinsReport } from "../../core/assembly/types.ts";
import { NOT_USED_YET, PIN_MARK, notSentWords, pinMarkHead, warmthLines } from "./pin-logic.ts";

/** A model's label as the provider lists know it (only lists already read for a provider that is ready), else its id. */
export function modelLabelOf(provider: string, model: string): string {
  const providers = providerList();
  if (providers.state !== "ready") return model;
  if (providers.value.find((item) => item.id === provider)?.state !== "ready") return model;
  const models = modelList(provider);
  return models.state === "ready" ? models.value.models.find((item) => item.id === model)?.label ?? model : model;
}

export type PinMark = { element: HTMLElement; refresh(now: number): void };

/** The problems of one pin under its mark: blocking ones in red, others quiet. */
export function pinProblemElements(problems: Pick<PinProblem, "message" | "blocksCall">[]): HTMLElement[] {
  return problems.map((problem) => el("div", { class: `pm-problem${problem.blocksCall ? " pm-blocking" : ""}`, "data-test": "pin-problem" }, problem.message));
}

/** The mark of one pin of an agent's report, with its warmth per model. */
export function pinMarkElement(pin: PinReport, pins: PinsReport, problems: PinProblem[]): PinMark {
  const lines = el("div", { class: "pm-lines", "data-test": "pin-warmth" });
  const element = el("div", {
    class: `pm-mark${pin.sent ? "" : " pm-unsent"}`, "data-test": "pin-mark", "data-pin-kind": pin.kind, ...(pin.wireId ? { "data-wire": pin.wireId } : {}),
    role: "note", "aria-label": "A cache pin (not part of the text)",
  },
  el("div", { class: "pm-head" }, el("span", { class: "pm-sign", "aria-hidden": "true" }, PIN_MARK), el("span", { class: "pm-words" }, pinMarkHead(pin))),
  lines, ...pinProblemElements(problems));
  const rows: HTMLElement[] = [];

  function refresh(now: number): void {
    const words = !pin.sent
      ? [{ text: notSentWords(pins), warm: false }]
      : pin.warmth.length === 0 ? [{ text: NOT_USED_YET, warm: false }] : warmthLines(pin, modelLabelOf, now);
    while (rows.length < words.length) {
      const row = el("div", { class: "pm-line" });
      rows.push(row);
      lines.append(row);
    }
    while (rows.length > words.length) rows.pop()!.remove();
    words.forEach((line, index) => {
      setText(rows[index]!, line.text);
      setClass(rows[index]!, "pm-warm", line.warm);
    });
  }
  refresh(Date.now());
  return { element, refresh };
}

/** A plain mark for what a call sent (no warmth: that belongs to the agent's view). */
export function sentPinMark(words: string, note?: string): HTMLElement {
  return el("div", { class: "pm-mark", "data-test": "sent-pin" },
    el("div", { class: "pm-head" }, el("span", { class: "pm-sign", "aria-hidden": "true" }, PIN_MARK), el("span", { class: "pm-words" }, words)),
    note ? el("div", { class: "pm-lines" }, el("div", { class: "pm-line" }, note)) : null);
}

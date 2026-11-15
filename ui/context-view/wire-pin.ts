/// <reference lib="dom" />
// The pin part of a wire's label: a small button that sets the wire's cache pin (none / 5 m / 1 h, in the
// box menu), the pin mark with its time, how warm it is now ("warm 54m" for the newest warm model, "cold"
// with the reason on hover and in the menu, "not sent" when the provider takes no pins), and the wire's pin
// problems: blocking ones in red, others quiet. A pick is saved at once and shown while it is saved.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { boxMenu } from "../lib/box-menu.ts";
import type { CachePin } from "../../providers/types.ts";
import type { Wire } from "../../core/storage/types.ts";
import type { PinsReport } from "../../core/assembly/types.ts";
import type { ViewContext } from "./context.ts";
import { isError } from "./data.ts";
import { PIN_MARK, labelPin, pinTime, wirePinProblems } from "./pin-logic.ts";
import { modelLabelOf, pinProblemElements } from "./pin-marks.ts";

export type WirePin = {
  element: HTMLElement;
  /** Draws the wire's pin as last read. Returns true when a pin problem blocks the agent's calls. */
  update(wire: Wire): boolean;
  tick(now: number): void;
};

export function createWirePin(ctx: ViewContext, wireId: string): WirePin {
  const mark = el("span", { class: "cx-wl-pin-mark" });
  const button = el("button", { class: "cx-wl-pin", type: "button", "data-test": "wire-pin", "aria-haspopup": "menu", title: "Set this wire's cache pin" },
    mark, el("span", { class: "cx-wl-pin-arrow", "aria-hidden": "true" }, "▾"));
  const warmth = el("span", { class: "cx-wl-warm", "data-test": "wire-warmth" });
  const problems = el("div", { class: "cx-wl-pin-problems" });
  const element = el("div", { class: "cx-wl-pin-part" }, el("div", { class: "cx-wl-pin-row" }, button, warmth), problems);
  let wire: Wire | null = null;
  let pending: CachePin | null | undefined;
  let failure = "";
  let problemSignature = "";

  const pinsOf = (): PinsReport | null => {
    const assembly = wire ? ctx.data().assemblies.get(wire.to) : undefined;
    return assembly && !isError(assembly) ? assembly.report.pins : null;
  };

  function current(): CachePin | null {
    return pending !== undefined ? pending : wire?.pin ?? null;
  }

  function tick(now: number): void {
    const shown = labelPin(pending !== undefined ? null : pinsOf(), wireId, current(), modelLabelOf, now);
    setText(mark, shown.pin ? shown.mark : "pin");
    setClass(button, "cx-wl-pin-none", !shown.pin);
    setClass(button, "cx-wl-pin-saving", pending !== undefined);
    setText(warmth, pending !== undefined ? "saving" : shown.warmth);
    warmth.title = shown.reason;
    setClass(warmth, "cx-wl-warm-on", shown.warm);
  }

  function update(next: Wire): boolean {
    wire = next;
    const pins = pinsOf();
    const found = wirePinProblems(pins, wireId);
    const words = [...found.map((problem) => ({ message: problem.message, blocksCall: problem.blocksCall })),
      ...(failure ? [{ message: failure, blocksCall: true }] : [])];
    const signature = JSON.stringify(words);
    if (signature !== problemSignature) {
      problemSignature = signature;
      problems.replaceChildren(...pinProblemElements(words));
    }
    tick(Date.now());
    return words.some((problem) => problem.blocksCall);
  }

  async function save(pin: CachePin | null): Promise<void> {
    pending = pin;
    failure = "";
    if (wire) update(wire);
    try {
      await api("PUT", `/environments/${ctx.environmentId()}/wires/${wireId}/pin`, { pin });
      if (ctx.disposed()) return;
      if (wire) {
        const { pin: _old, ...rest } = wire;
        wire = pin ? { ...rest, pin } : rest;
      }
    } catch (error) {
      if (ctx.disposed()) return;
      failure = `The pin was not set: ${messageOf(error)}`;
    }
    pending = undefined;
    if (wire) update(wire);
    ctx.boxesMoved();
    ctx.reload();
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const now = current();
    const shown = labelPin(pinsOf(), wireId, now, modelLabelOf, Date.now());
    // The chosen one carries how warm it is (the reason a "cold" has), the others what they do.
    const hint = (pin: CachePin | null, plain: string) => (pin === now && shown.state ? shown.state : plain);
    boxMenu(button, [
      { label: "No pin", hint: hint(null, "nothing cached here"), on: now === null, pick: () => { if (now !== null) void save(null); } },
      ...(["5m", "1h"] as const).map((pin) => ({
        label: `${PIN_MARK} ${pinTime(pin)}`, hint: hint(pin, pin === "5m" ? "keeps it 5 minutes" : "keeps it an hour"), on: now === pin,
        pick: () => { if (now !== pin) void save(pin); },
      })),
    ]);
  });

  return { element, update, tick };
}

/// <reference lib="dom" />
// The wires on the canvas: a line from the source to the agent with a small label on it saying what
// it delivers and its size (or its problem, in the error colour), and its cache pin (wire-pin.ts). Wire ends are spread along the
// edges; into an agent they follow the wires' order, so the canvas shows the order too. Lines and
// labels are kept per wire and only changed when they differ (CARRY-OVER U4).
import { el, setClass, setText, svg } from "../lib/dom.ts";
import type { Wire } from "../../core/storage/types.ts";
import type { ViewContext } from "./context.ts";
import { rectInWorld } from "./context.ts";
import type { ModuleBox } from "./module-box.ts";
import { labelPlaces, spreadAlong, wireCurve } from "./logic.ts";
import { wireLabel } from "./wire-report.ts";
import { createWirePin } from "./wire-pin.ts";
import type { WirePin } from "./wire-pin.ts";

const LABEL_GAP = 4;

export type WireLayer = {
  lines: SVGSVGElement;
  labels: HTMLElement;
  draw(): void;
  /** The middle of a wire's label in canvas coordinates. */
  labelPlace(wireId: string): { x: number; y: number } | null;
};

type Edge = { left: number; top: number; right: number; bottom: number };

export function createWireLayer(ctx: ViewContext, boxes: Map<string, ModuleBox>): WireLayer {
  const lines = svg("svg", { class: "cx-wires" });
  const labels = el("div", { class: "cx-labels" });
  const drawn = new Map<string, {
    path: SVGPathElement; label: HTMLElement; what: HTMLElement; detail: HTMLElement; pin: WirePin;
    /** The middle of the wire, and where its label's middle ended up. */
    middle: { x: number; y: number }; place: { x: number; y: number };
  }>();

  function edgeOf(box: ModuleBox): Edge {
    const e = box.element;
    return { left: e.offsetLeft, top: e.offsetTop, right: e.offsetLeft + e.offsetWidth, bottom: e.offsetTop + e.offsetHeight };
  }

  function make(wire: Wire) {
    const path = svg("path", { class: "cx-wire", "data-wire": wire.id });
    const what = el("span", { class: "cx-wl-what" });
    const detail = el("span", { class: "cx-wl-detail" });
    const open = el("button", { class: "cx-wl-open", type: "button", "data-test": "wire-open", title: "Show exactly what this wire delivers" }, what, detail);
    const pin = createWirePin(ctx, wire.id);
    const label = el("div", { class: "cx-wire-label", "data-wire": wire.id }, open, pin.element);
    open.addEventListener("click", () => ctx.openWireText(wire.id));
    // Hovering a label lights up its line, so a label that slid aside is still clearly its wire's.
    label.addEventListener("pointerenter", () => path.classList.add("cx-lit"));
    label.addEventListener("pointerleave", () => path.classList.remove("cx-lit"));
    lines.append(path);
    labels.append(label);
    const entry = { path, label, what, detail, pin, middle: { x: 0, y: 0 }, place: { x: 0, y: 0 } };
    drawn.set(wire.id, entry);
    return entry;
  }

  function draw(): void {
    const data = ctx.data();
    // Order of the ends: into a target by position; out of a source by where its targets sit.
    const into = new Map<string, Wire[]>();
    const outOf = new Map<string, Wire[]>();
    for (const wire of data.wires) {
      (into.get(wire.to) ?? into.set(wire.to, []).get(wire.to)!).push(wire);
      (outOf.get(wire.from) ?? outOf.set(wire.from, []).get(wire.from)!).push(wire);
    }
    for (const list of into.values()) list.sort((a, b) => a.position - b.position);
    const topOf = (id: string) => (boxes.get(id)?.element.offsetTop ?? 0);
    for (const list of outOf.values()) list.sort((a, b) => topOf(a.to) - topOf(b.to) || a.position - b.position);

    const seen = new Set<string>();
    for (const wire of data.wires) {
      const target = boxes.get(wire.to);
      if (!target) continue;
      seen.add(wire.id);
      const entry = drawn.get(wire.id) ?? make(wire);

      const t = edgeOf(target);
      const inArea = target.body.inArea?.();
      // Into an agent, the ends sit beside its head and fields, also while "What it gets" is open below them.
      const inHeight = inArea ? inArea.offsetTop + inArea.offsetHeight : t.bottom - t.top;
      const incoming = into.get(wire.to)!;
      const ty = spreadAlong(incoming.indexOf(wire), incoming.length, t.top, inHeight);
      const tx = t.left;

      let sx: number;
      let sy: number;
      const source = boxes.get(wire.from);
      if (source) {
        const s = edgeOf(source);
        const anchor = source.body.anchorFor?.(wire.delivers);
        sx = s.right;
        if (anchor) {
          const row = rectInWorld(ctx.world, anchor);
          sy = row.top + row.height / 2;
        } else {
          const outgoing = outOf.get(wire.from)!;
          sy = spreadAlong(outgoing.indexOf(wire), outgoing.length, s.top, s.bottom - s.top);
        }
      } else {
        sx = Math.max(0, tx - 220);
        sy = ty;
      }
      const curve = wireCurve(sx, sy, tx, ty);
      if (entry.path.getAttribute("d") !== curve.d) entry.path.setAttribute("d", curve.d);
      entry.middle = curve.middle;

      const words = wireLabel(data, wire, ctx.fileCountOf);
      setText(entry.what, words.what);
      setText(entry.detail, words.detail);
      // A pin problem that refuses the agent's calls makes the wire red too.
      const bad = entry.pin.update(wire) || words.bad;
      setClass(entry.label, "cx-bad", bad);
      setClass(entry.label, "cx-pinned", wire.pin !== undefined);
      entry.path.classList.toggle("cx-bad", bad);
    }
    for (const [id, entry] of drawn) {
      if (!seen.has(id)) { entry.path.remove(); entry.label.remove(); drawn.delete(id); }
    }
    placeLabels();
  }

  /** Each label sits on its wire's middle; one that would cover another slides down below it. */
  function placeLabels(): void {
    const entries = [...drawn.values()].map((entry) => ({ entry, width: entry.label.offsetWidth, height: entry.label.offsetHeight }))
      .sort((a, b) => a.entry.middle.y - b.entry.middle.y || a.entry.middle.x - b.entry.middle.x);
    const placed = labelPlaces(entries.map(({ entry, width, height }) => ({ x: entry.middle.x, y: entry.middle.y, width, height })), LABEL_GAP);
    entries.forEach(({ entry }, index) => {
      const place = placed[index]!;
      entry.place = place;
      const left = `${place.x}px`;
      const top = `${place.y}px`;
      if (entry.label.style.left !== left) entry.label.style.left = left;
      if (entry.label.style.top !== top) entry.label.style.top = top;
    });
  }

  // The countdowns on the labels follow the view's clock.
  ctx.onTick((now) => { for (const entry of drawn.values()) entry.pin.tick(now); });

  return {
    lines, labels, draw,
    labelPlace: (wireId) => drawn.get(wireId)?.place ?? null,
  };
}

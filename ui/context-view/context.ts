/// <reference lib="dom" />
// What the view's parts (module boxes, editors, wires) get from the view: the data as last read,
// the canvas, and the few actions that belong to the whole view.
import type { Delivery } from "../../core/storage/types.ts";
import type { Point, ViewData } from "./data.ts";

/** Where a new wire starts: one source module and exactly what it would deliver. */
export type WireSource = { moduleId: string; delivers: Delivery };

export type ViewContext = {
  environmentId(): string;
  /** The data as last read (never null once boxes exist). */
  data(): ViewData;
  /** True once the view is gone: late async work must not draw (CARRY-OVER U14). */
  disposed(): boolean;
  /** The canvas element; module boxes and wires are placed in its coordinates. */
  world: HTMLElement;
  /** Reads everything again (coalesced: only the newest reading is drawn). */
  reload(): void;
  /** A module's place while it is dragged (held locally) and when it is dropped (stored). */
  holdPlace(moduleId: string, point: Point): void;
  storePlace(moduleId: string, point: Point): void;
  /** Boxes changed size or place: redraw the wires and fit the canvas. */
  boxesMoved(): void;
  /** Starts dragging a new wire from a pointer press. */
  startWire(event: PointerEvent, source: WireSource): void;
  /** Opens, in place, the exact text a wire delivers. */
  openWireText(wireId: string): void;
  /** Opens the place where providers are set up (the bar line's Providers). */
  openProviders(): void;
  /** Hears the view's one clock (every second, for the pins' countdowns); returns a function that stops hearing it. */
  onTick(listener: (now: number) => void): () => void;
  labelOf(moduleId: string): string;
  fileCountOf(moduleId: string): number | null;
};

/** A point of the page (clientX/Y) in canvas coordinates. */
export function toWorld(world: HTMLElement, clientX: number, clientY: number): Point {
  const box = world.getBoundingClientRect();
  return { x: clientX - box.left, y: clientY - box.top };
}

/** An element's rectangle in canvas coordinates. */
export function rectInWorld(world: HTMLElement, element: Element): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const origin = world.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return {
    left: box.left - origin.left, top: box.top - origin.top, right: box.right - origin.left, bottom: box.bottom - origin.top,
    width: box.width, height: box.height,
  };
}

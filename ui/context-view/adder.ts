/// <reference lib="dom" />
// The small "+" on the canvas. Clicking an empty spot of the canvas moves it there; clicking it
// offers Agent or Context, and the new module is made on that spot with its label open for typing.
// (The store's drawer with presets comes later.)
import { el } from "../lib/dom.ts";
import { boxMenu } from "../lib/box-menu.ts";
import type { Point } from "./data.ts";

export type Adder = { element: HTMLElement; error: HTMLElement; moveTo(point: Point): void; spot(): Point; showError(message: string): void };

export function createAdder(make: (kind: "agent" | "context", at: Point) => void): Adder {
  let at: Point = { x: 32, y: 32 };
  const button = el("button", { class: "cx-add", type: "button", title: "Add a module here", "data-test": "add-module" }, "+");
  const error = el("div", { class: "ui-error cx-add-error", role: "alert", hidden: true });
  const element = el("div", { class: "cx-adder" }, button, error);
  button.addEventListener("click", () => {
    error.hidden = true;
    boxMenu(button, [
      { label: "Agent", hint: "model and effort", pick: () => make("agent", at) },
      { label: "Context", hint: "files", pick: () => make("context", at) },
    ]);
  });
  const moveTo = (point: Point) => {
    at = point;
    element.style.left = `${point.x}px`;
    element.style.top = `${point.y}px`;
  };
  moveTo(at);
  return {
    element, error, moveTo, spot: () => at,
    showError(message) { error.textContent = message; error.hidden = false; },
  };
}

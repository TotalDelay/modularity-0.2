/// <reference lib="dom" />
// One module on the canvas: the box frame both kinds share. Its head carries the kind, the label
// (double-click to rename in place), the kind's own buttons and the small menu (rename, delete).
// Dragging the head moves the box; the place is stored when it is dropped. Errors from the app show
// in the box itself, in the app's own words. The body (files of a context module, settings of an
// agent) is made by the kind's own file.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { boxMenu } from "../lib/box-menu.ts";
import type { Delivery } from "../../core/storage/types.ts";
import type { ViewContext } from "./context.ts";
import { toWorld } from "./context.ts";
import type { Point, ViewModule } from "./data.ts";
import { deleteModuleText, snapPoint, wireLine } from "./logic.ts";

/** What a kind puts inside the box. */
export type BoxBody = {
  element: HTMLElement;
  /** Buttons for the head, beside the menu. */
  headButtons: HTMLElement[];
  update(module: ViewModule): void;
  /** Names of files with unsaved changes. */
  unsaved(): string[];
  /** Asks about unsaved changes; false means the user wants to keep editing. */
  confirmLeave(): Promise<boolean>;
  dispose(): void;
  /** The element an outgoing wire with this delivery starts from, when one shows it (a file row). */
  anchorFor?(delivers: Delivery): Element | null;
  /** The part of the box where wires come in (an agent's head and fields). */
  inArea?(): HTMLElement;
  /** A file of this module changed or went (live event). */
  fileChanged?(path: string, deleted: boolean): void;
  /** Read the open files again (after the connection came back). */
  refreshOpen?(): void;
};

export type ModuleBox = {
  id: string;
  element: HTMLElement;
  body: BoxBody;
  update(module: ViewModule): void;
  place(point: Point): void;
  showError(message: string): void;
  startRename(): void;
  dispose(): void;
};

const SNAP = 16;
const DRAG_THRESHOLD = 3;

export function createModuleBox(ctx: ViewContext, module: ViewModule, makeBody: (box: { showError(message: string): void }) => BoxBody): ModuleBox {
  let current = module;
  const kind = el("span", { class: "cx-kind" }, module.kind === "agent" ? "Agent" : "Context");
  const title = el("span", { class: "cx-title", title: "Double-click to rename" });
  const titleInput = el("input", { class: "cx-title-input", type: "text", maxlength: 200, hidden: true, "data-test": "rename" });
  const menuButton = el("button", { class: "cx-hbtn cx-menu", type: "button", title: "Module menu", "data-test": "module-menu" }, "⋯");
  const errorText = el("span", { class: "cx-error-text" });
  const errorLine = el("div", { class: "cx-error", role: "alert", hidden: true }, errorText,
    el("button", { class: "cx-error-close", type: "button", title: "Dismiss" }, "×"));
  const confirmSlot = el("div", { class: "cx-confirm-slot" });

  const showError = (message: string) => {
    errorText.textContent = message;
    errorLine.hidden = false;
    ctx.boxesMoved();
  };
  const body = makeBody({ showError });
  const actions = el("span", { class: "cx-hacts" }, ...body.headButtons, menuButton);
  const head = el("div", { class: "cx-head" }, el("div", { class: "cx-head-top" }, kind, actions), el("div", { class: "cx-head-title" }, title, titleInput));
  const element = el("div", { class: `cx-box cx-${module.kind}`, "data-module": module.id, "data-kind": module.kind },
    head, confirmSlot, errorLine, body.element);

  errorLine.querySelector("button")!.addEventListener("click", () => { errorLine.hidden = true; ctx.boxesMoved(); });

  // ---- moving the box by its head ----
  // Listening on the window (not capturing the pointer), so a plain click or double-click still
  // reaches the title, and a release anywhere ends the drag.
  head.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target as Element).closest("button, input")) return;
    const start = toWorld(ctx.world, event.clientX, event.clientY);
    const origin = { x: element.offsetLeft, y: element.offsetTop };
    let moving = false;
    const pointFor = (pointer: PointerEvent) => {
      const at = toWorld(ctx.world, pointer.clientX, pointer.clientY);
      return { x: Math.max(0, origin.x + at.x - start.x), y: Math.max(0, origin.y + at.y - start.y) };
    };
    const move = (next: PointerEvent) => {
      const point = pointFor(next);
      if (!moving && Math.hypot(point.x - origin.x, point.y - origin.y) < DRAG_THRESHOLD) return;
      if (!moving) { moving = true; element.classList.add("cx-moving"); }
      next.preventDefault();
      ctx.holdPlace(current.id, point);
      place(point);
      ctx.boxesMoved();
    };
    const end = (last: PointerEvent) => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      if (!moving) return;
      element.classList.remove("cx-moving");
      const point = snapPoint(pointFor(last), SNAP);
      place(point);
      ctx.boxesMoved();
      ctx.storePlace(current.id, point);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
  });

  // ---- renaming in place ----
  title.addEventListener("dblclick", () => startRename());
  function startRename(): void {
    titleInput.value = current.label;
    title.hidden = true;
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  }
  function stopRename(): void {
    titleInput.hidden = true;
    title.hidden = false;
  }
  let renaming = false;
  async function commitRename(): Promise<void> {
    if (renaming || titleInput.hidden) return;
    const label = titleInput.value;
    if (label.trim() === current.label) { stopRename(); return; }
    renaming = true;
    try {
      await api("PUT", `/modules/${current.id}/label`, { label });
      if (ctx.disposed()) return;
      setText(title, label.trim());
      stopRename();
      errorLine.hidden = true;
      ctx.reload();
    } catch (error) {
      if (ctx.disposed()) return;
      showError(messageOf(error));
      titleInput.focus();
    } finally {
      renaming = false;
    }
  }
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void commitRename(); }
    if (event.key === "Escape") { event.preventDefault(); stopRename(); errorLine.hidden = true; }
  });
  titleInput.addEventListener("blur", () => { void commitRename(); });

  // ---- the module's own small menu ----
  menuButton.addEventListener("click", () => {
    boxMenu(menuButton, [
      { label: "Rename", pick: startRename },
      { label: "Delete", pick: askDelete },
    ]);
  });

  function askDelete(): void {
    const data = ctx.data();
    const wires = data.wires.filter((wire) => wire.from === current.id || wire.to === current.id)
      .sort((a, b) => a.to.localeCompare(b.to) || a.position - b.position);
    const lines = wires.map((wire) => wireLine(wire, ctx.labelOf, ctx.fileCountOf, current.id));
    let text = deleteModuleText(current.label, lines);
    const unsaved = body.unsaved();
    if (unsaved.length > 0) text += ` Unsaved changes in ${unsaved.join(", ")} are lost.`;
    const yes = el("button", { class: "ui-btn danger", type: "button", "data-test": "confirm-delete" }, "Delete");
    const no = el("button", { class: "ui-btn", type: "button" }, "Keep");
    const confirm = el("div", { class: "cx-confirm", role: "alertdialog" }, el("p", {}, text), el("div", { class: "cx-confirm-acts" }, yes, no));
    confirmSlot.replaceChildren(confirm);
    ctx.boxesMoved();
    no.addEventListener("click", () => { confirmSlot.replaceChildren(); ctx.boxesMoved(); });
    yes.addEventListener("click", async () => {
      yes.disabled = true;
      try {
        await api("DELETE", `/modules/${current.id}`);
        if (ctx.disposed()) return;
        confirmSlot.replaceChildren();
        ctx.reload();
      } catch (error) {
        if (ctx.disposed()) return;
        yes.disabled = false;
        showError(messageOf(error));
      }
    });
    yes.focus();
  }

  function place(point: Point): void {
    const left = `${point.x}px`;
    const top = `${point.y}px`;
    if (element.style.left !== left) element.style.left = left;
    if (element.style.top !== top) element.style.top = top;
  }

  function update(next: ViewModule): void {
    current = next;
    setText(title, next.label);
    setClass(element, "cx-bad", next.error !== null);
    if (next.error) showError(`This module could not be read: ${next.error}`);
    body.update(next);
  }

  update(module);
  return {
    id: module.id, element, body, update, place, showError, startRename,
    dispose: () => body.dispose(),
  };
}

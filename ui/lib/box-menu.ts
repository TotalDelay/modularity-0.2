/// <reference lib="dom" />
// The app's one kind of dropdown (design rules, "Dropdown menus"): every option is its own box in
// the style of the bar buttons, each only as wide as its own text, stacked into a ragged column,
// attached under the button that opened it. Each row's hover area reaches right to the widest box
// below it. Closes on a click outside, on Esc, and when its button is clicked again.
// Side lists (options with ›) are not needed yet and not built.
import { el } from "./dom.ts";

export type MenuItem = {
  label: string;
  /** Short grey fact after the label (a count, a state). */
  hint?: string;
  /** The hint is a code (an id): shown exactly as written, in the mono type. */
  code?: boolean;
  /** The chosen option, shown in the accent colour. */
  on?: boolean;
  pick(): void;
};

type OpenMenu = { anchor: HTMLElement; close(): void };
let open: OpenMenu | null = null;

/** Opens the menu under `anchor`; a second call with the same anchor closes it instead. */
export function boxMenu(anchor: HTMLElement, items: MenuItem[]): void {
  const was = open;
  if (was) {
    was.close();
    if (was.anchor === anchor) return;
  }
  const column = el("div", { class: "bm-col", role: "menu" });
  const root = el("div", { class: "boxmenu" }, column);
  for (const item of items) {
    const box = el("span", { class: `bm-box${item.on ? " on" : ""}` }, el("span", { class: "bm-t" }, item.label),
      item.hint !== undefined ? el("em", item.code ? { class: "bm-code" } : {}, item.hint) : null);
    const row = el("div", { class: "bm-row", role: "menuitem", "data-label": item.label }, box);
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      close();
      item.pick();
    });
    column.append(row);
  }
  document.body.append(root);
  const place = anchor.getBoundingClientRect();
  column.style.left = `${place.left}px`;
  column.style.top = `${place.bottom - 1}px`;
  // Keep it inside the window.
  const over = column.getBoundingClientRect().right - innerWidth + 4;
  if (over > 0) column.style.left = `${Math.max(0, place.left - over)}px`;
  // Each row reaches as far right as the widest box from it downwards.
  const rows = [...column.children] as HTMLElement[];
  let reach = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const box = rows[i]!.firstElementChild as HTMLElement;
    reach = Math.max(reach, box.offsetWidth);
    rows[i]!.style.width = `${reach}px`;
  }
  anchor.classList.add("on");

  const outside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (!root.contains(target) && !anchor.contains(target)) close();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); }
  };
  function close(): void {
    root.remove();
    anchor.classList.remove("on");
    removeEventListener("pointerdown", outside, true);
    removeEventListener("keydown", key, true);
    if (open?.anchor === anchor) open = null;
  }
  addEventListener("pointerdown", outside, true);
  addEventListener("keydown", key, true);
  open = { anchor, close };
}

/** Closes whatever menu is open (say, when the view under it goes away). */
export function closeBoxMenu(): void {
  open?.close();
}

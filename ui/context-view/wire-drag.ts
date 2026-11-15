/// <reference lib="dom" />
// Dragging a new wire: a line follows the pointer from where the press began; agents light up
// under it; letting go over an agent adds the wire (last in its order). Esc or letting go elsewhere
// cancels. Plain pointer events (CARRY-OVER U17), so the test browser can drive it.
import { svg } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import type { ViewContext, WireSource } from "./context.ts";
import { toWorld } from "./context.ts";
import { wireCurve } from "./logic.ts";

export function dragNewWire(ctx: ViewContext, event: PointerEvent, source: WireSource, showError: (moduleId: string, message: string) => void): void {
  const start = toWorld(ctx.world, event.clientX, event.clientY);
  const line = svg("path", { class: "cx-wire cx-wire-new" });
  const layer = svg("svg", { class: "cx-wires cx-wires-new" });
  layer.style.width = `${ctx.world.offsetWidth}px`;
  layer.style.height = `${ctx.world.offsetHeight}px`;
  layer.append(line);
  ctx.world.append(layer);
  ctx.world.classList.add("cx-wiring");
  let target: HTMLElement | null = null;

  const agentAt = (x: number, y: number): HTMLElement | null => {
    const hit = document.elementFromPoint(x, y)?.closest(".cx-box.cx-agent") as HTMLElement | null;
    return hit && hit.dataset.module !== source.moduleId ? hit : null;
  };
  const move = (next: PointerEvent) => {
    const at = toWorld(ctx.world, next.clientX, next.clientY);
    line.setAttribute("d", wireCurve(start.x, start.y, at.x, at.y).d);
    const over = agentAt(next.clientX, next.clientY);
    if (over !== target) {
      target?.classList.remove("cx-drop");
      over?.classList.add("cx-drop");
      target = over;
    }
  };
  const finish = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", cancel);
    removeEventListener("keydown", key, true);
    target?.classList.remove("cx-drop");
    layer.remove();
    ctx.world.classList.remove("cx-wiring");
  };
  const up = async (last: PointerEvent) => {
    const over = agentAt(last.clientX, last.clientY);
    finish();
    if (!over) return;
    const to = over.dataset.module!;
    try {
      await api("POST", `/environments/${ctx.environmentId()}/wires`, { from: source.moduleId, to, delivers: source.delivers });
      if (!ctx.disposed()) ctx.reload();
    } catch (error) {
      if (!ctx.disposed()) showError(to, messageOf(error));
    }
  };
  const cancel = () => finish();
  const key = (keyEvent: KeyboardEvent) => { if (keyEvent.key === "Escape") { keyEvent.preventDefault(); finish(); } };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", cancel);
  addEventListener("keydown", key, true);
  move(event);
}

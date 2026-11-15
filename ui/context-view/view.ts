/// <reference lib="dom" />
// The Context logic view of one environment, static state: its modules as boxes on the grid, the
// wires between them, every wire's exact delivery and every agent's complete context.
// - Everything is read in one go (data.ts) after each change, live event or reconnection; only the
//   newest reading is drawn, and events during a reading start one more (CARRY-OVER U5).
// - Drawing changes only what differs: boxes, file rows, wires and labels are kept per id, so
//   nothing is rebuilt under the user's pointer (U4). A box being dragged keeps the place the
//   pointer gives it until its new place is stored.
// - After dispose nothing draws any more (U14). Style classes start with "cx-" (U15).
import { el } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { onLiveEvent } from "../live.ts";
import type { Environment } from "../environment-picker/types.ts";
import { isError, loadViewData } from "./data.ts";
import type { Point, ViewData, ViewModule } from "./data.ts";
import type { ViewContext } from "./context.ts";
import { createModuleBox } from "./module-box.ts";
import type { ModuleBox } from "./module-box.ts";
import { createContextBody } from "./context-body.ts";
import { createAgentBody } from "./agent-body.ts";
import { createWireLayer } from "./wires.ts";
import { openWireText } from "./wire-text.ts";
import type { WireText } from "./wire-text.ts";
import { dragNewWire } from "./wire-drag.ts";
import { createAdder } from "./adder.ts";
import { snapPoint } from "./logic.ts";

export type ContextView = {
  environmentId: string;
  setEnvironment(environment: Environment): void;
  /** Asks about unsaved changes in open editors; false means the user wants to stay. */
  confirmLeave(): Promise<boolean>;
  hasUnsaved(): boolean;
  dispose(): void;
};

const ROOM = 480; // empty canvas kept beyond the furthest box, so there is space to move into
const LOAD_DELAY_MS = 30;
const TICK_MS = 1000;

/** focusModule: a module to point out once it is drawn (brought into view and marked for a moment);
 *  openProviders: opens the providers' set-up (an agent on a provider that is off links there). */
export function mountContextView(main: HTMLElement, environment: Environment, options: { focusModule?: string; openProviders?: () => void } = {}): ContextView {
  const environmentId = environment.id;
  let focusPending = options.focusModule ?? null;
  let disposed = false;
  let data: ViewData = { environment, modules: [], wires: [], positions: {}, files: new Map(), assemblies: new Map(), routes: new Map() };

  const world = el("div", { class: "cx-world", "data-test": "canvas" });
  const boxLayer = el("div", { class: "cx-boxes" });
  const hint = el("div", { class: "cx-hint", hidden: true },
    el("div", { class: "lbl" }, "Empty environment"),
    el("p", {}, "Click + to add an agent or a context module. Click anywhere on the grid first to put the + there."));
  const status = el("div", { class: "cx-status", role: "alert", hidden: true });

  const boxes = new Map<string, ModuleBox>();
  /** Places held on the page: while dragging, and until a reading after storing them has come back. */
  const held = new Map<string, Point>();
  const releaseAfter = new Map<string, number>();
  let renameNext: string | null = null;
  let wireText: WireText | null = null;

  // The view's one clock: runs while something counts down, stops with the view (CARRY-OVER U14).
  const tickers = new Set<(now: number) => void>();
  let clock: ReturnType<typeof setInterval> | undefined;
  function onTick(listener: (now: number) => void): () => void {
    tickers.add(listener);
    if (!clock && !disposed) {
      clock = setInterval(() => {
        const now = Date.now();
        for (const tick of [...tickers]) tick(now);
      }, TICK_MS);
    }
    return () => {
      tickers.delete(listener);
      if (tickers.size === 0) { clearInterval(clock); clock = undefined; }
    };
  }

  const ctx: ViewContext = {
    environmentId: () => environmentId,
    data: () => data,
    disposed: () => disposed,
    world,
    reload,
    holdPlace: (id, point) => { held.set(id, point); releaseAfter.delete(id); },
    storePlace,
    boxesMoved,
    startWire: (event, source) => dragNewWire(ctx, event, source, (id, message) => boxes.get(id)?.showError(message)),
    openWireText: showWireText,
    openProviders: () => options.openProviders?.(),
    onTick,
    labelOf: (id) => data.modules.find((module) => module.id === id)?.label ?? "a missing module",
    fileCountOf: (id) => {
      const files = data.files.get(id);
      return files && !isError(files) ? files.length : null;
    },
  };

  const wires = createWireLayer(ctx, boxes);
  const adder = createAdder(makeModule);
  world.append(wires.lines, wires.labels, boxLayer, adder.element, hint);
  main.replaceChildren(world, status);

  // A click on an empty spot of the grid moves the + there (and closes an open wire text).
  world.addEventListener("click", (event) => {
    if (event.target !== world) return;
    const at = snapPoint({ x: event.offsetX - 12, y: event.offsetY - 12 }, 16);
    adder.moveTo(at);
    wireText?.close();
  });

  const resized = new ResizeObserver(() => boxesMoved());

  // ---- reading (newest wins) ----
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading = false;
  let again = false;
  let loadsStarted = 0;
  function reload(): void {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void run(); }, LOAD_DELAY_MS);
  }
  async function run(): Promise<void> {
    if (disposed) return;
    if (loading) { again = true; return; }
    loading = true;
    const mine = ++loadsStarted;
    try {
      const next = await loadViewData(environmentId);
      if (disposed) return;
      data = next;
      for (const [id, after] of releaseAfter) {
        if (mine >= after) { held.delete(id); releaseAfter.delete(id); }
      }
      status.hidden = true;
      render();
    } catch (error) {
      if (disposed) return;
      status.textContent = `This environment could not be read: ${messageOf(error)}`;
      status.hidden = false;
    } finally {
      loading = false;
      if (again && !disposed) { again = false; void run(); }
    }
  }

  // ---- drawing (only what changed) ----
  function makeBox(module: ViewModule): ModuleBox {
    const box = createModuleBox(ctx, module, (frame) => module.kind === "agent"
      ? createAgentBody(ctx, module.id, frame)
      : createContextBody(ctx, module.id, frame));
    boxes.set(module.id, box);
    boxLayer.append(box.element);
    resized.observe(box.element);
    return box;
  }

  function render(): void {
    const seen = new Set<string>();
    for (const module of data.modules) {
      seen.add(module.id);
      let box = boxes.get(module.id);
      if (box && box.element.dataset.kind !== module.kind) { dropBox(box); box = undefined; }
      if (box) box.update(module);
      else box = makeBox(module);
      box.place(held.get(module.id) ?? data.positions[module.id] ?? { x: 64, y: 64 });
      if (renameNext === module.id) {
        renameNext = null;
        box.startRename();
        // The + moves below the new module, so the next one does not land on top of it.
        const element = box.element;
        adder.moveTo(snapPoint({ x: element.offsetLeft, y: element.offsetTop + element.offsetHeight + 32 }, 16));
      }
    }
    for (const box of [...boxes.values()]) {
      if (!seen.has(box.id)) dropBox(box);
    }
    hint.hidden = data.modules.length > 0;
    boxesMoved();
    if (focusPending) pointOut(focusPending);
  }

  function pointOut(id: string): void {
    focusPending = null;
    const box = boxes.get(id);
    if (!box) return;
    box.element.classList.add("cx-pointed");
    requestAnimationFrame(() => { if (!disposed) box.element.scrollIntoView({ block: "center", inline: "center" }); });
    setTimeout(() => box.element.classList.remove("cx-pointed"), 2400);
  }

  function dropBox(box: ModuleBox): void {
    resized.unobserve(box.element);
    box.dispose();
    box.element.remove();
    boxes.delete(box.id);
    held.delete(box.id);
    releaseAfter.delete(box.id);
  }

  let frame = 0;
  function boxesMoved(): void {
    if (disposed || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (disposed) return;
      fitWorld();
      wires.draw();
      if (wireText) wireText.update(wires.labelPlace(wireText.wireId));
    });
  }

  function fitWorld(): void {
    let right = 0;
    let bottom = 0;
    for (const box of boxes.values()) {
      right = Math.max(right, box.element.offsetLeft + box.element.offsetWidth);
      bottom = Math.max(bottom, box.element.offsetTop + box.element.offsetHeight);
    }
    if (wireText) {
      right = Math.max(right, wireText.element.offsetLeft + wireText.element.offsetWidth);
      bottom = Math.max(bottom, wireText.element.offsetTop + wireText.element.offsetHeight);
    }
    const width = Math.max(main.clientWidth, right + ROOM);
    const height = Math.max(main.clientHeight, bottom + ROOM);
    if (world.style.width !== `${width}px`) world.style.width = `${width}px`;
    if (world.style.height !== `${height}px`) world.style.height = `${height}px`;
    wires.lines.setAttribute("width", String(width));
    wires.lines.setAttribute("height", String(height));
  }

  // ---- actions that belong to the whole view ----
  async function storePlace(id: string, point: Point): Promise<void> {
    held.set(id, point);
    try {
      await api("PUT", `/environments/${environmentId}/layout/context`, { positions: { [id]: point } });
      if (disposed) return;
      data.positions[id] = point;
      releaseAfter.set(id, loadsStarted + 1);
      reload();
    } catch (error) {
      if (disposed) return;
      held.delete(id);
      boxes.get(id)?.showError(`Its new place could not be stored: ${messageOf(error)}`);
      render();
    }
  }

  async function makeModule(kind: "agent" | "context", at: Point): Promise<void> {
    const body = kind === "agent"
      ? { kind, label: "Agent", settings: { provider: "", model: "", effort: "" } }
      : { kind, label: "Context" };
    try {
      const { module } = await api<{ module: ViewModule }>("POST", `/environments/${environmentId}/modules`, body);
      if (disposed) return;
      renameNext = module.id;
      hint.hidden = true;
      await storePlace(module.id, at);
    } catch (error) {
      if (!disposed) adder.showError(messageOf(error));
    }
  }

  function showWireText(wireId: string): void {
    const was = wireText;
    was?.close();
    if (was?.wireId === wireId) return;
    const panel = openWireText(ctx, wireId, () => { if (wireText === panel) wireText = null; boxesMoved(); });
    wireText = panel;
    world.append(panel.element);
    panel.update(wires.labelPlace(wireId));
    boxesMoved();
  }

  // ---- live ----
  // warmth.changed: a call changed how warm an agent's pins are; the assembly report says it anew.
  const CHANGES = new Set(["module.changed", "module.files.changed", "wires.changed", "layout.changed", "environment.changed", "warmth.changed"]);
  const stopListening = onLiveEvent((event) => {
    if (disposed) return;
    // A sign-in change can change what the sign-in route puts before an agent's pieces.
    if (event.type === "providers.changed" || event.type === "settings.changed") { reload(); return; }
    if (event.type === "reconnected" || event.type === "data.reindexed") {
      reload();
      for (const box of boxes.values()) box.body.refreshOpen?.();
      return;
    }
    if (event.environment !== environmentId || !CHANGES.has(event.type)) return;
    if (event.type === "module.files.changed" && typeof event.module === "string" && typeof event.path === "string") {
      boxes.get(event.module)?.body.fileChanged?.(event.path, event.deleted === true);
    }
    reload();
  });

  const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && wireText) wireText.close(); };
  addEventListener("keydown", onKey);
  void run();

  return {
    environmentId,
    setEnvironment(next) { data = { ...data, environment: next }; },
    async confirmLeave() {
      for (const box of boxes.values()) {
        if (!(await box.body.confirmLeave())) return false;
      }
      return true;
    },
    hasUnsaved: () => [...boxes.values()].some((box) => box.body.unsaved().length > 0),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearInterval(clock);
      tickers.clear();
      cancelAnimationFrame(frame);
      stopListening();
      removeEventListener("keydown", onKey);
      resized.disconnect();
      for (const box of boxes.values()) box.dispose();
      boxes.clear();
    },
  };
}

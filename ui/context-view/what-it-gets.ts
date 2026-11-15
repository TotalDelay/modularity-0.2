/// <reference lib="dom" />
// "What it gets" on an agent: the complete assembled context, top to bottom, exactly as the model
// receives it. Totals first (what the sign-in route adds on its own line), then every problem, then
// what the sign-in route itself puts before the pieces (Claude's personal route; nothing for others),
// then each wire's pieces in order under a thin source header, a pin mark exactly where each of the user's
// cache pins sits (with its warmth per model, counting down on the view's clock), and the conversation pin last. Dragging a group's head changes the order of the wires; the canvas and the
// numbers follow. Only groups that changed are redrawn, and the group the reader is looking at
// stays where it is on the screen (CARRY-OVER U2, U4).
import { el, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import type { ContextAssembly, PinsReport, WireReport } from "../../core/assembly/types.ts";
import type { ViewContext } from "./context.ts";
import { isError } from "./data.ts";
import { count, deliveryText, dropIndex, moveInOrder, sizeText, wireSize } from "./logic.ts";
import { pieceElement } from "./pieces.ts";
import { routeReports, routeTotals } from "./agent-choices.ts";
import type { RouteAnswer } from "./agent-choices.ts";
import { agentPinProblems, isPinProblemCode, wirePinProblems } from "./pin-logic.ts";
import { pinMarkElement, pinProblemElements } from "./pin-marks.ts";
import type { PinMark } from "./pin-marks.ts";

export type WhatItGets = { element: HTMLElement; update(): void; dispose(): void };

export function createWhatItGets(ctx: ViewContext, agentId: string): WhatItGets {
  const totals = el("div", { class: "cx-gets-totals", "data-test": "gets-totals" });
  const routeTotal = el("div", { class: "cx-gets-totals cx-gets-route-total", "data-test": "gets-route-total", hidden: true });
  const allTotal = el("div", { class: "cx-gets-totals cx-gets-all-total", "data-test": "gets-all-total", hidden: true });
  const routeNote = el("div", { class: "cx-gets-route-note", "data-test": "gets-route-note", hidden: true });
  const route = el("div", { class: "cx-route", "data-test": "gets-route", hidden: true });
  const note = el("div", { class: "cx-gets-note" }, "Below is everything this agent is sent, in order. The headers are not part of the text.");
  const problems = el("ul", { class: "cx-gets-problems-list", hidden: true });
  const message = el("div", { class: "cx-gets-message", hidden: true });
  const groups = el("div", { class: "cx-groups" });
  const conversation = el("div", { class: "cx-gets-conversation", "data-test": "gets-conversation" });
  const dropLine = el("div", { class: "cx-drop-line", hidden: true });
  const scroller = el("div", { class: "cx-gets-scroll" }, problems, route, message, groups, conversation, dropLine);
  const element = el("div", { class: "cx-gets", "data-test": "gets-panel" }, el("div", { class: "cx-gets-top" }, routeTotal, totals, allTotal, routeNote, note), scroller);
  let routeSignature = "";

  /** What the sign-in route puts first: its pieces under the "added by the sign-in route" header, or its words, small. */
  function drawRoute(answer: RouteAnswer | undefined, wireTotals: { pieces: number; characters: number; estimatedTokens: number } | null): void {
    const pieces = answer && !isError(answer) ? answer.pieces : [];
    const reports = routeReports(pieces);
    const lines = wireTotals ? routeTotals(reports, wireTotals) : null;
    setText(routeTotal, lines?.route ?? "");
    routeTotal.hidden = !lines;
    setText(allTotal, lines?.all ?? "");
    allTotal.hidden = !lines;
    setText(routeNote, answer && isError(answer) ? `What the sign-in route adds is not known: ${answer.error}` : "");
    routeNote.hidden = !(answer && isError(answer));
    const signature = JSON.stringify(pieces);
    if (signature === routeSignature) return;
    routeSignature = signature;
    route.replaceChildren(...pieces.map((piece, n) => {
      const element = pieceElement(`Added by the sign-in route · ${piece.source.label}`, reports[n]!, piece.text);
      element.classList.add("cx-route-piece");
      element.dataset.route = "true";
      return element;
    }));
    route.hidden = pieces.length === 0;
  }

  const drawn = new Map<string, { element: HTMLElement; signature: string; marks: PinMark[] }>();
  let conversationMark: { mark: PinMark | null; signature: string } = { mark: null, signature: "" };
  let order: string[] = [];

  function sourceLabel(report: WireReport): string {
    return report.source.found ? report.source.label : `missing module ${report.source.id}`;
  }

  function groupElement(report: WireReport, assembly: ContextAssembly, marks: PinMark[]): HTMLElement {
    const pins = assembly.report.pins;
    const size = wireSize(report);
    const grip = el("span", { class: "cx-grip", title: "Drag to change the order" }, "⠿");
    const head = el("div", { class: "cx-group-head", "data-test": "group-head" }, grip,
      el("span", { class: "cx-group-pos" }, String(report.position + 1)),
      el("span", { class: "cx-group-source" }, sourceLabel(report)),
      el("span", { class: "cx-group-what" }, deliveryText(report.delivers, report.source.found ? ctx.fileCountOf(report.source.id) : null)),
      el("span", { class: "cx-group-size" }, sizeText(size.characters, size.estimatedTokens)));
    const bad = report.problems.some((problem) => !isPinProblemCode(problem.code)) || wirePinProblems(pins, report.wireId).some((problem) => problem.blocksCall);
    const group = el("section", { class: `cx-group${bad ? " cx-group-bad" : ""}`, "data-wire": report.wireId }, head);
    for (const problem of report.problems) {
      if (!isPinProblemCode(problem.code)) group.append(el("div", { class: "cx-group-problem" }, problem.message));
    }
    const pinProblems = wirePinProblems(pins, report.wireId);
    let problemsShown = false;
    for (const piece of report.pieces) {
      group.append(pieceElement(sourceLabel(report), piece, assembly.pieces[piece.index]?.text ?? ""));
      const pin = pins.list.find((item) => item.kind === "wire" && item.afterPiece === piece.index);
      if (pin) {
        const mark = pinMarkElement(pin, pins, pin.wireId === report.wireId ? pinProblems : []);
        marks.push(mark);
        group.append(mark.element);
        problemsShown ||= pin.wireId === report.wireId;
      }
    }
    // A pin with nowhere to sit (the wire sends nothing): its problems still show, in the group.
    if (!problemsShown) group.append(...pinProblemElements(pinProblems));
    if (report.pieces.length === 0 && report.problems.length === 0) group.append(el("div", { class: "cx-group-empty" }, "Sends nothing."));
    head.addEventListener("pointerdown", (event) => startReorder(event, report.wireId, group));
    return group;
  }

  /** Remembers which group is first in view and where, so a redraw above it does not move it. */
  function keep(patch: () => void): void {
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...groups.children].find((child) => child.getBoundingClientRect().bottom > top) as HTMLElement | undefined;
    const before = anchor ? anchor.getBoundingClientRect().top : 0;
    const id = anchor?.dataset.wire;
    patch();
    const after = id ? drawn.get(id)?.element : undefined;
    if (after && after.isConnected) scroller.scrollTop += after.getBoundingClientRect().top - before;
  }

  function update(): void {
    if (element.hidden) return;
    const assembly = ctx.data().assemblies.get(agentId);
    const answer = ctx.data().routes.get(agentId);
    if (!assembly || isError(assembly)) {
      drawRoute(answer, null);
      setText(totals, "");
      message.textContent = assembly ? `Its context could not be assembled: ${assembly.error}` : "";
      message.className = "cx-gets-message cx-gets-error";
      message.hidden = !assembly;
      groups.replaceChildren();
      drawn.clear();
      conversation.replaceChildren();
      conversationMark = { mark: null, signature: "" };
      ctx.boxesMoved();
      return;
    }
    const report = assembly.report;
    const t = report.totals;
    setText(totals, `${count(t.wires, "wire")} · ${count(t.pieces, "piece")} · ${sizeText(t.characters, t.estimatedTokens)}`);
    totals.title = report.tokenEstimate;
    keep(() => drawRoute(answer, t));

    drawProblems(report.problems, report.pins, report.wires);
    message.className = "cx-gets-message";
    message.textContent = "Nothing is wired into this agent, so it gets no context at all. Drag from a context module's right edge, a file or selected lines to this agent.";
    message.hidden = report.wires.length > 0;

    const wires = [...report.wires].sort((a, b) => a.position - b.position);
    keep(() => {
      const seen = new Set<string>();
      wires.forEach((wire, index) => {
        seen.add(wire.wireId);
        const texts = wire.pieces.map((piece) => assembly.pieces[piece.index]?.text ?? "");
        const pins = report.pins;
        const signature = JSON.stringify([wire, texts, wire.source.found ? ctx.fileCountOf(wire.source.id) : null,
          pins.list.filter((pin) => wire.pieces.some((piece) => piece.index === pin.afterPiece)), wirePinProblems(pins, wire.wireId),
          pins.takesPins, pins.provider]);
        let entry = drawn.get(wire.wireId);
        if (!entry || entry.signature !== signature) {
          const marks: PinMark[] = [];
          const fresh = groupElement(wire, assembly, marks);
          if (entry) entry.element.replaceWith(fresh);
          entry = { element: fresh, signature, marks };
          drawn.set(wire.wireId, entry);
        }
        if (groups.children[index] !== entry.element) groups.insertBefore(entry.element, groups.children[index] ?? null);
      });
      for (const [id, entry] of drawn) {
        if (!seen.has(id)) { entry.element.remove(); drawn.delete(id); }
      }
    });
    order = wires.map((wire) => wire.wireId);
    keep(() => drawConversation(report.pins));
    ctx.boxesMoved();
  }

  /** Wire problems in red; the agent's pin problems (and any pin problem that refuses calls) with them, red only when they refuse. */
  function drawProblems(wireProblems: ContextAssembly["report"]["problems"], pins: PinsReport, wires: WireReport[]): void {
    const where = (wireId: string | null) => {
      const position = wires.find((wire) => wire.wireId === wireId)?.position;
      return position === undefined ? "" : `Wire ${position + 1}: `;
    };
    const items = [
      ...wireProblems.filter((problem) => !isPinProblemCode(problem.code)).map((problem) => ({ text: `${where(problem.wireId)}${problem.message}`, red: true })),
      ...pins.problems.filter((problem) => problem.blocksCall).map((problem) => ({ text: `${where(problem.wireId)}${problem.message}`, red: true })),
      ...agentPinProblems(pins).filter((problem) => !problem.blocksCall).map((problem) => ({ text: problem.message, red: false })),
    ];
    problems.replaceChildren(...items.map((item) => el("li", { class: `cx-gets-problem${item.red ? "" : " cx-gets-quiet"}`, "data-test": "gets-problem" }, item.text)));
    problems.hidden = items.length === 0;
    problems.classList.toggle("cx-gets-problems-quiet", items.every((item) => !item.red));
  }

  /** The conversation pin after everything else: it sits on the last message of every call. */
  function drawConversation(pins: PinsReport): void {
    const pin = pins.list.find((item) => item.kind === "conversation") ?? null;
    const signature = JSON.stringify([pin, pins.takesPins, pins.provider, pins.conversationPin]);
    if (signature === conversationMark.signature) return;
    if (!pin) {
      conversationMark = { mark: null, signature };
      conversation.replaceChildren(el("div", { class: "cx-group-empty" }, "Conversation pin off: the conversation is not cached."));
      return;
    }
    const mark = pinMarkElement(pin, pins, []);
    conversationMark = { mark, signature };
    conversation.replaceChildren(el("div", { class: "cx-gets-conversation-note" }, "Then the conversation, its last message carrying:"), mark.element);
  }

  // The countdowns follow the view's one clock, only while this is open.
  const stopTicking = ctx.onTick((now) => {
    if (element.hidden) return;
    for (const entry of drawn.values()) for (const mark of entry.marks) mark.refresh(now);
    conversationMark.mark?.refresh(now);
  });

  // ---- changing the order by dragging a group ----
  function startReorder(event: PointerEvent, wireId: string, group: HTMLElement): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const from = order.indexOf(wireId);
    if (from < 0) return;
    const head = event.currentTarget as HTMLElement;
    head.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    let target = from;
    let moving = false;
    const others = () => [...groups.children].filter((child) => child !== group) as HTMLElement[];
    const move = (next: PointerEvent) => {
      if (!moving && Math.abs(next.clientY - startY) < 4) return;
      moving = true;
      group.classList.add("cx-lifted");
      group.style.transform = `translateY(${next.clientY - startY}px)`;
      const rest = others();
      const index = dropIndex(rest.map((child) => { const r = child.getBoundingClientRect(); return r.top + r.height / 2; }), next.clientY);
      target = index >= from ? index + 1 : index;
      const scrollTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
      const edge = index < rest.length ? rest[index]!.getBoundingClientRect().top : (rest.at(-1)?.getBoundingClientRect().bottom ?? group.getBoundingClientRect().top);
      dropLine.style.top = `${edge - scrollTop - 2}px`;
      dropLine.hidden = false;
    };
    const end = async () => {
      head.removeEventListener("pointermove", move);
      head.removeEventListener("pointerup", end);
      head.removeEventListener("pointercancel", end);
      group.classList.remove("cx-lifted");
      group.style.transform = "";
      dropLine.hidden = true;
      if (!moving) return;
      const next = moveInOrder(order, from, target);
      if (next.join() === order.join()) return;
      try {
        await api("PUT", `/environments/${ctx.environmentId()}/wires-into/${agentId}`, { wires: next });
        if (!ctx.disposed()) ctx.reload();
      } catch (error) {
        if (ctx.disposed()) return;
        message.className = "cx-gets-message cx-gets-error";
        message.textContent = `The order could not be changed: ${messageOf(error)}`;
        message.hidden = false;
      }
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", end);
    head.addEventListener("pointercancel", end);
  }

  return { element, update, dispose: () => { stopTicking(); drawn.clear(); } };
}

/// <reference lib="dom" />
// One open session in the classic chat look: its title (double-click to rename) and the agent it talks
// to above, the messages top to bottom, the answer streaming in, and the typing box at the bottom.
// - Reading (GET /sessions/:id and its calls) is newest-wins; live events that come while a reading is
//   on its way are replayed on top of it, and a failed reading does not hold them back (CARRY-OVER U5).
//   The streaming answer is not part of a reading, so its chunks are applied once, as they come.
// - Blocks are kept by key and redrawn only when their content changed (U4), inside the follower's keep
//   step (U1–U3); "what was sent" panels are kept per call, so they stay open across redraws.
// - After dispose nothing draws (U14).
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { onLiveEvent } from "../live.ts";
import type { LiveEvent } from "../live.ts";
import type { CallRecord, SessionSummary, SessionView } from "../../core/session/types.ts";
import type { ChatBlock, ChatEvent } from "./logic.ts";
import { applyEvent, applyReading, chatBlocks, emptyModel, isBusy, isStreamEvent, outcomeText, shownState, usageText } from "./logic.ts";
import { blockContent } from "./blocks.ts";
import type { BlockContent } from "./blocks.ts";
import { createFollower } from "./follower.ts";
import { createComposer } from "./composer.ts";
import type { Composer, Picture } from "./composer.ts";
import { createWhatWasSent } from "./what-was-sent.ts";
import type { WhatWasSent } from "./what-was-sent.ts";
import { createAgentLine } from "./agent-line.ts";

export type ChatActions = {
  showAgent(moduleId: string): void;
  openProviders(): void;
  /** The session's summary as this chat shows it (with sends on their way counted as working). */
  summaryChanged(summary: SessionSummary, sending: boolean): void;
};

export type Chat = { sessionId: string; element: HTMLElement; flush(): void; dispose(): void };

type Entry = { element: HTMLElement; signature: string; content: BlockContent; footer: HTMLElement | null };
type Footer = { element: HTMLElement; facts: HTMLElement; toggle: HTMLButtonElement; panel: WhatWasSent };

export function openChat(sessionId: string, actions: ChatActions): Chat {
  let disposed = false;
  const model = emptyModel();

  // ---- the frame ----
  const title = el("h1", { class: "ch-title", title: "Double-click to rename", "data-test": "chat-title" });
  const titleInput = el("input", { class: "ui-input ch-title-input", type: "text", maxlength: 200, hidden: true, "data-test": "chat-title-input" });
  const titleError = el("div", { class: "ui-error ch-title-error", role: "alert", hidden: true });
  const state = el("span", { class: "ch-state", "data-test": "chat-state" });
  const agentLine = createAgentLine({ showAgent: actions.showAgent, openProviders: actions.openProviders });
  const head = el("div", { class: "ch-head" },
    el("div", { class: "ch-head-top" }, title, titleInput, state), titleError, agentLine.element);
  const status = el("div", { class: "ui-error ch-status", role: "alert", hidden: true });
  const doc = el("div", { class: "ch-doc", "data-test": "chat-doc" });
  const scroller = el("div", { class: "ch-scroll", tabindex: -1 }, doc);
  const back = el("button", { class: "ch-back", type: "button", hidden: true, "data-test": "back-to-bottom" }, "Back to bottom ↓");
  const scrollBox = el("div", { class: "ch-scrollbox" }, scroller, back);
  const element = el("div", { class: "ch-chat", "data-session": sessionId }, head, status, scrollBox);
  const follower = createFollower(scroller, doc, back);
  let composer: Composer | null = null;

  // ---- renaming in place ----
  title.addEventListener("dblclick", () => {
    titleInput.value = model.session?.title ?? "";
    title.hidden = true;
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  });
  let renaming = false;
  async function finishRename(save: boolean): Promise<void> {
    if (renaming) return;
    const next = titleInput.value.trim();
    if (!save || next === "" || next === model.session?.title) {
      titleInput.hidden = true;
      title.hidden = false;
      titleError.hidden = true;
      return;
    }
    renaming = true;
    try {
      const { session } = await api<{ session: SessionSummary }>("PUT", `/sessions/${sessionId}/title`, { title: next });
      if (disposed) return;
      applyEvent(model, { type: "session.changed", summary: session });
      titleInput.hidden = true;
      title.hidden = false;
      titleError.hidden = true;
      draw();
    } catch (error) {
      if (disposed) return;
      titleError.textContent = `It could not be renamed: ${messageOf(error)}`;
      titleError.hidden = false;
    } finally {
      renaming = false;
    }
  }
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void finishRename(true); }
    if (event.key === "Escape") { event.preventDefault(); void finishRename(false); }
  });
  titleInput.addEventListener("blur", () => void finishRename(true));

  // ---- actions from the blocks and the typing box ----
  async function post(address: string, body?: unknown): Promise<void> {
    try {
      await api("POST", address, body);
    } catch (error) {
      if (!disposed) composer?.showError(messageOf(error));
    }
  }
  const blockActions = {
    sessionId,
    sendNow: () => void post(`/sessions/${sessionId}/send-now`),
    cancelTool: (callId: string) => void post(`/sessions/${sessionId}/tool-calls/${encodeURIComponent(callId)}/cancel`),
    carryOn: () => void post(`/sessions/${sessionId}/carry-on`),
    setCarryOnAtReset: (on: boolean) => void put(`/sessions/${sessionId}/carry-on-at-reset`, { carryOnAtReset: on }),
  };
  async function put(address: string, body: unknown): Promise<void> {
    try {
      await api("PUT", address, body);
    } catch (error) {
      if (!disposed) composer?.showError(messageOf(error));
    }
  }

  async function send(text: string, pictures: Picture[]): Promise<void> {
    model.sending += 1;
    draw();
    try {
      const body: Record<string, unknown> = { text };
      if (pictures.length > 0) body.images = pictures.map((picture) => ({ data: picture.data, mediaType: picture.mediaType }));
      const answer = await api<{ queued: boolean; session: SessionSummary }>("POST", `/sessions/${sessionId}/messages`, body);
      if (disposed) return;
      applyEvent(model, { type: "session.changed", summary: answer.session });
      follower.toBottom();
    } finally {
      model.sending -= 1;
      if (!disposed) draw();
    }
  }

  // ---- drawing ----
  const entries = new Map<string, Entry>();
  const footers = new Map<number, Footer>();

  function footerFor(number: number): Footer {
    let footer = footers.get(number);
    if (footer) return footer;
    const toggle = el("button", { class: "ch-sent-toggle", type: "button", "data-test": "what-was-sent", "data-call": number }, "What was sent");
    const facts = el("span", { class: "ch-call-facts" });
    const panel = createWhatWasSent(sessionId, number, () => follower.keep(() => {}), (index) => model.messages[index]?.content.length);
    const element = el("div", { class: "ch-call" }, el("div", { class: "ch-call-line" }, toggle, facts), panel.element);
    toggle.addEventListener("click", () => setClass(toggle, "on", panel.toggle()));
    footer = { element, facts, toggle, panel };
    footers.set(number, footer);
    return footer;
  }

  function signatureOf(block: ChatBlock): string {
    switch (block.kind) {
      case "message": return JSON.stringify([block.message, block.meta?.from, block.meta?.at]);
      case "call": return JSON.stringify(block.call.outcome);
      case "live": return JSON.stringify([block.live, [...model.tools.values()].filter((tool) => tool.finished === null)]);
      default: return JSON.stringify(block);
    }
  }

  function callNumberOf(block: ChatBlock): number | null {
    if (block.kind === "message") return block.meta?.call ?? null;
    if (block.kind === "call") return block.call.number;
    return null;
  }

  function draw(): void {
    if (disposed || !model.session) return;
    const session = model.session;
    if (title.hidden === false) setText(title, session.title);
    const shown = shownState(model);
    const word = shown === "waiting_reset" ? "Usage limit" : session.waiting ? "Waiting" : shown === "running" ? "Working" : shown === "error" ? "Error" : "Idle";
    setText(state, word);
    state.className = `ch-state ch-state-${session.waiting || shown === "waiting_reset" ? "waiting" : shown}`;
    composer?.setWorking(isBusy(shown));
    agentLine.show(session.agentModuleId);
    actions.summaryChanged(session, model.sending > 0);

    const blocks = chatBlocks(model);
    follower.keep(() => {
      const seen = new Set<string>();
      blocks.forEach((block, index) => {
        seen.add(block.key);
        const signature = signatureOf(block);
        let entry = entries.get(block.key);
        if (!entry || entry.signature !== signature) {
          const content = blockContent(block, blockActions, [...model.tools.values()]);
          const call = callNumberOf(block);
          const footer = call !== null ? footerFor(call).element : null;
          const fresh = el("section", { class: `ch-blk ch-blk-${block.kind}`, "data-key": block.key }, content.gutter,
            el("div", { class: "ch-main" }, content.body, footer));
          if (entry) entry.element.replaceWith(fresh);
          entry = { element: fresh, signature, content, footer };
          entries.set(block.key, entry);
        }
        if (doc.children[index] !== entry.element) doc.insertBefore(entry.element, doc.children[index] ?? null);
        const call = callNumberOf(block);
        if (call !== null) {
          const info = model.calls.get(call);
          const ended = info ? outcomeText(info.outcome) : null;
          setText(footerFor(call).facts, info ? `call ${call} · ${info.model} · ${usageText(info.usage)}${ended && block.kind === "message" ? ` · ${ended}` : ""}` : `call ${call}`);
        }
      });
      for (const [key, entry] of entries) {
        if (!seen.has(key)) { entry.element.remove(); entries.delete(key); }
      }
      if (blocks.length === 0) doc.replaceChildren(el("div", { class: "ch-empty", "data-key": "empty" }, "No messages yet. Write the first one below."));
      else doc.querySelector(":scope > .ch-empty")?.remove();
    });
    tick();
  }

  // Seconds that count (the answer's time, a running tool, the wait before trying again).
  function tick(): void {
    const now = Date.now();
    for (const entry of entries.values()) entry.content.tick?.(now);
  }
  const ticker = setInterval(() => { if (!disposed) tick(); }, 1000);

  // ---- reading, newest wins; events during a reading are replayed on top ----
  let readings = 0;
  let buffered: ChatEvent[] | null = null;
  async function reload(): Promise<void> {
    const mine = ++readings;
    buffered = [];
    try {
      const [view, calls] = await Promise.all([
        api<SessionView>("GET", `/sessions/${sessionId}`),
        api<{ calls: CallRecord[] }>("GET", `/sessions/${sessionId}/calls`),
      ]);
      if (disposed || mine !== readings) return;
      const first = model.session === null;
      applyReading(model, view, calls.calls);
      replay();
      status.hidden = true;
      if (first) startComposer(view.draft);
      draw();
    } catch (error) {
      if (disposed || mine !== readings) return;
      replay();
      status.textContent = `This session could not be read: ${messageOf(error)}`;
      status.hidden = false;
      draw();
    }
  }
  function replay(): void {
    const events = buffered ?? [];
    buffered = null;
    for (const event of events) applyEvent(model, event);
  }

  function startComposer(draft: string): void {
    composer = createComposer(sessionId, draft, {
      send,
      stop: async () => { await api("POST", `/sessions/${sessionId}/stop`); },
      maxHeight: () => element.clientHeight / 2,
      resized: () => follower.keep(() => {}),
    });
    element.append(composer.element);
    composer.focus();
  }

  const stopListening = onLiveEvent((event: LiveEvent) => {
    if (disposed) return;
    if (event.type === "reconnected") { void reload(); return; }
    if (event.session !== sessionId) return;
    if (event.type === "session.draft") { composer?.draftFromApp(String(event.text ?? "")); return; }
    if (buffered && !isStreamEvent(event)) buffered.push(event);
    const result = applyEvent(model, event);
    if (result === "reload") void reload();
    else if (result === "changed" && composer) draw();
  });

  void reload();

  return {
    sessionId,
    element,
    flush: () => composer?.flush(),
    dispose() {
      disposed = true;
      stopListening();
      clearInterval(ticker);
      follower.dispose();
      agentLine.dispose();
      composer?.dispose();
      for (const footer of footers.values()) footer.panel.dispose();
    },
  };
}

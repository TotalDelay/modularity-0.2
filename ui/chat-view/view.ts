/// <reference lib="dom" />
// The Chat view of one environment: its sessions on the left (newest first), the open session's chat
// on the right. "New session" starts one with an agent of the environment (straight away when there is
// only one, else pick it). The open session is remembered per window and environment.
// Follows session.created / session.changed and module changes live; after "reconnected" it reads again.
// After dispose nothing draws (CARRY-OVER U14). Style classes start with "ch-" (U15).
import { el } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { boxMenu } from "../lib/box-menu.ts";
import { onLiveEvent } from "../live.ts";
import type { Environment } from "../environment-picker/types.ts";
import type { ModuleSummary } from "../../core/storage/types.ts";
import type { SessionList as SessionListAnswer, SessionSummary } from "../../core/session/types.ts";
import { createSessionList } from "./session-list.ts";
import { openChat } from "./chat.ts";
import type { Chat } from "./chat.ts";

export type ChatView = {
  environmentId: string;
  setEnvironment(environment: Environment): void;
  confirmLeave(): Promise<boolean>;
  hasUnsaved(): boolean;
  flush(): void;
  dispose(): void;
};

const openKey = (environmentId: string) => `modularity.chat.${environmentId}`;

export function mountChatView(main: HTMLElement, environment: Environment, actions: { showAgent(moduleId: string): void; openProviders(): void }): ChatView {
  const environmentId = environment.id;
  let disposed = false;
  let sessions: SessionSummary[] = [];
  let agents: ModuleSummary[] = [];
  let openId: string | null = sessionStorage.getItem(openKey(environmentId)) ?? localStorage.getItem(openKey(environmentId));
  let chat: Chat | null = null;
  const sending = new Set<string>();

  const newButton = el("button", { class: "ui-btn primary ch-new", type: "button", "data-test": "new-session" }, "New session");
  const sideError = el("div", { class: "ui-error ch-side-error", role: "alert", hidden: true, "data-test": "side-error" });
  const problems = el("div", { class: "ch-side-problems", hidden: true });
  const list = createSessionList((id) => choose(id));
  const side = el("aside", { class: "ch-side" },
    el("div", { class: "ch-side-head" }, el("span", { class: "lbl" }, "Sessions"), newButton), sideError, problems, list.element);
  const slot = el("div", { class: "ch-slot" });
  const element = el("div", { class: "ch-view", "data-test": "chat-view" }, side, slot);
  main.replaceChildren(element);
  main.classList.add("ch-main-plain");

  function showSideError(text: string | null, withLink = false): void {
    sideError.replaceChildren();
    sideError.hidden = text === null;
    if (text === null) return;
    sideError.append(text);
    if (withLink) {
      const link = el("button", { class: "ch-link", type: "button" }, "Open the Context logic view ›");
      link.addEventListener("click", () => actions.showAgent(""));
      sideError.append(" ", link);
    }
  }

  // ---- starting a session ----
  async function start(agent: ModuleSummary): Promise<void> {
    newButton.disabled = true;
    try {
      const { session } = await api<{ session: SessionSummary }>("POST", "/sessions", { environmentId, agentModuleId: agent.id });
      if (disposed) return;
      showSideError(null);
      if (!sessions.some((item) => item.id === session.id)) sessions = [session, ...sessions];
      choose(session.id);
    } catch (error) {
      if (!disposed) showSideError(`A session could not be started: ${messageOf(error)}`);
    } finally {
      newButton.disabled = false;
    }
  }
  newButton.addEventListener("click", () => {
    if (agents.length === 0) { showSideError("This environment has no agent yet. Add one in the Context logic view first.", true); return; }
    if (agents.length === 1) { void start(agents[0]!); return; }
    boxMenu(newButton, agents.map((agent) => ({ label: agent.label, hint: "agent", pick: () => void start(agent) })));
  });

  // ---- the open session ----
  function choose(id: string | null): void {
    if (disposed) return;
    openId = id;
    if (id) {
      sessionStorage.setItem(openKey(environmentId), id);
      localStorage.setItem(openKey(environmentId), id);
    }
    drawList();
    if (chat?.sessionId === id) return;
    chat?.dispose();
    chat = null;
    if (id) {
      chat = openChat(id, {
        showAgent: actions.showAgent,
        openProviders: actions.openProviders,
        summaryChanged: (summary, isSending) => {
          if (isSending) sending.add(summary.id);
          else sending.delete(summary.id);
          upsert(summary);
        },
      });
      slot.replaceChildren(chat.element);
    } else {
      slot.replaceChildren(emptyState());
    }
  }

  function emptyState(): HTMLElement {
    const start = el("button", { class: "ui-btn primary", type: "button", "data-test": "start-first" }, "New session");
    start.addEventListener("click", () => newButton.click());
    const words = agents.length === 0
      ? "This environment has no agent yet. Add an agent in the Context logic view, wire context into it, then come back here."
      : agents.length === 1 ? `Start a session with ${agents[0]!.label}.` : "Start a session with one of the environment's agents.";
    return el("div", { class: "ch-none" }, el("div", { class: "lbl" }, "No session open"), el("p", {}, words), agents.length ? start : null);
  }

  function upsert(summary: SessionSummary): void {
    if (summary.environmentId !== environmentId) return;
    const index = sessions.findIndex((item) => item.id === summary.id);
    if (index >= 0 && sessions[index]!.updatedAt > summary.updatedAt) return;
    sessions = index >= 0 ? sessions.map((item) => (item.id === summary.id ? summary : item)) : [summary, ...sessions];
    drawList();
  }

  function drawList(): void {
    // Newest change first, as the app lists them.
    sessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    list.update(sessions, openId, sending);
  }

  // ---- reading (newest wins) ----
  let readings = 0;
  async function load(): Promise<void> {
    const mine = ++readings;
    try {
      const [listAnswer, details] = await Promise.all([
        api<SessionListAnswer>("GET", `/sessions?environment=${encodeURIComponent(environmentId)}`),
        api<{ modules: ModuleSummary[] }>("GET", `/environments/${environmentId}`),
      ]);
      if (disposed || mine !== readings) return;
      sessions = listAnswer.sessions;
      agents = details.modules.filter((module) => module.kind === "agent");
      problems.replaceChildren(...listAnswer.problems.map((problem) => el("div", { class: "ui-error" }, `${problem.path}: ${problem.message}`)));
      problems.hidden = listAnswer.problems.length === 0;
      if (sideError.textContent?.startsWith("The sessions could not be read")) showSideError(null);
      drawList();
      const want = openId && sessions.some((item) => item.id === openId) ? openId : sessions[0]?.id ?? null;
      if (want !== (chat?.sessionId ?? null) || !chat) choose(want);
    } catch (error) {
      if (disposed || mine !== readings) return;
      showSideError(`The sessions could not be read: ${messageOf(error)}`);
    }
  }

  const stopListening = onLiveEvent((event) => {
    if (disposed) return;
    if (event.type === "reconnected" || event.type === "data.reindexed") { void load(); return; }
    if ((event.type === "session.created" || event.type === "session.changed") && event.summary) {
      upsert(event.summary as SessionSummary);
      return;
    }
    if (event.type === "module.changed" && event.environment === environmentId) void load();
  });

  void load();

  return {
    environmentId,
    setEnvironment() {},
    confirmLeave: async () => true,
    hasUnsaved: () => false,
    flush: () => chat?.flush(),
    dispose() {
      disposed = true;
      stopListening();
      chat?.dispose();
      chat = null;
      main.classList.remove("ch-main-plain");
    },
  };
}

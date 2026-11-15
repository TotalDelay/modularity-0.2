/// <reference lib="dom" />
// The sessions of the environment, newest first: title, state and time, the open one marked. Rows are
// kept per session and only their texts change, so the list never jumps (CARRY-OVER U4, U6).
import { el, setClass, setText } from "../lib/dom.ts";
import type { SessionSummary } from "../../core/session/types.ts";
import { stateWord, timeText } from "./logic.ts";

export type SessionList = {
  element: HTMLElement;
  update(sessions: SessionSummary[], openId: string | null, sending: ReadonlySet<string>): void;
};

type Row = { element: HTMLElement; title: HTMLElement; state: HTMLElement; time: HTMLElement };

export function createSessionList(open: (id: string) => void): SessionList {
  const element = el("ul", { class: "ch-list", "data-test": "session-list" });
  const rows = new Map<string, Row>();

  function rowFor(id: string): Row {
    let row = rows.get(id);
    if (row) return row;
    const title = el("span", { class: "ch-row-title" });
    const state = el("span", { class: "ch-row-state" });
    const time = el("span", { class: "ch-row-time" });
    const item = el("li", { class: "ch-row", "data-session": id, "data-test": "session-row", tabindex: 0 },
      title, el("span", { class: "ch-row-facts" }, state, time));
    item.addEventListener("click", () => open(id));
    item.addEventListener("keydown", (event) => { if (event.key === "Enter") open(id); });
    row = { element: item, title, state, time };
    rows.set(id, row);
    return row;
  }

  return {
    element,
    update(sessions, openId, sending) {
      const now = Date.now();
      const seen = new Set<string>();
      sessions.forEach((session, index) => {
        seen.add(session.id);
        const row = rowFor(session.id);
        setText(row.title, session.title);
        row.element.title = session.title;
        const word = stateWord(session, sending.has(session.id));
        setText(row.state, word.word);
        row.state.className = `ch-row-state ch-rs-${word.kind}`;
        setText(row.time, timeText(session.updatedAt, now));
        setClass(row.element, "on", session.id === openId);
        if (element.children[index] !== row.element) element.insertBefore(row.element, element.children[index] ?? null);
      });
      for (const [id, row] of rows) {
        if (!seen.has(id)) { row.element.remove(); rows.delete(id); }
      }
    },
  };
}

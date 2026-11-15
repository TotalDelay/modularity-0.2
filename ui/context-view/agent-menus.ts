/// <reference lib="dom" />
// The menus of an agent module: provider, model, effort and its conversation pin. Each is a button showing the agent's
// value that opens the app's box menu; under it, small notes in plain words (loading, the server's
// words, "not in the provider's list", an effort the model does not offer). What a menu offers comes
// from the shared provider lists; the rules are in agent-choices.ts (and pin-logic.ts for the conversation pin).
// Picking hands the new value to the agent body, which saves it at once.
import { el, setText } from "../lib/dom.ts";
import { boxMenu } from "../lib/box-menu.ts";
import type { MenuItem } from "../lib/box-menu.ts";
import { modelList, onProviderLists, providerList } from "../lib/provider-lists.ts";
import type { AgentModuleSettings, ConversationPin } from "../../core/storage/types.ts";
import type { PinsReport } from "../../core/assembly/types.ts";
import { effortView, modelView, providerView } from "./agent-choices.ts";
import type { Choice, Note } from "./agent-choices.ts";
import { conversationPinNote, conversationPinView } from "./pin-logic.ts";

type AgentSettings = AgentModuleSettings;
type Key = "provider" | "model" | "effort";

export type AgentMenus = {
  element: HTMLElement;
  /** Shows these values (the stored ones, or one just picked while it is being saved). */
  show(settings: AgentSettings): void;
  dispose(): void;
};

type Row = { button: HTMLButtonElement; text: HTMLElement; notes: HTMLElement; items: Choice[] | null; signature: string };

const LABELS: Record<Key, string> = { provider: "Provider", model: "Model", effort: "Effort" };

export function createAgentMenus(actions: {
  pick(key: Key, value: string): void;
  pickPin(value: ConversationPin): void;
  /** The agent's pins as last assembled (null when not known). */
  pins(): PinsReport | null;
  openProviders(): void;
  changed(): void;
}): AgentMenus {
  let settings: AgentSettings = { provider: "", model: "", effort: "" };
  const rows = new Map<Key, Row>();
  const element = el("div", { class: "cx-fields" });
  for (const key of ["provider", "model", "effort"] as const) {
    const text = el("span", { class: "cx-pick-text" });
    const button = el("button", { class: "cx-pick", type: "button", "data-field": key, "aria-haspopup": "menu" }, text, el("span", { class: "cx-pick-arrow", "aria-hidden": "true" }, "▾"));
    const notes = el("div", { class: "cx-notes", "data-notes": key });
    const row: Row = { button, text, notes, items: null, signature: "" };
    rows.set(key, row);
    element.append(el("span", { class: "lbl cx-field-label" }, LABELS[key]), el("div", { class: "cx-field-cell" }, button, notes));
    button.addEventListener("click", () => open(key));
    // Notes are made again when they change, so their link is heard here, once.
    notes.addEventListener("click", (event) => { if ((event.target as Element).closest(".cx-link")) actions.openProviders(); });
  }

  // The fourth menu: the conversation pin (on the last message of every call).
  const pinText = el("span", { class: "cx-pick-text" });
  const pinButton = el("button", { class: "cx-pick", type: "button", "data-field": "conversation-pin", "aria-haspopup": "menu" }, pinText, el("span", { class: "cx-pick-arrow", "aria-hidden": "true" }, "▾"));
  const pinNotes = el("div", { class: "cx-notes", "data-notes": "conversation-pin" });
  let pinNoteText: string | null = null;
  element.append(el("span", { class: "lbl cx-field-label" }, "Conversation pin"), el("div", { class: "cx-field-cell" }, pinButton, pinNotes));
  pinButton.addEventListener("click", () => {
    const view = conversationPinView(settings.conversationPin);
    boxMenu(pinButton, view.items.map((item) => ({
      label: item.label, hint: item.hint, on: item.on,
      pick: () => { if (view.fromDefault || item.value !== settings.conversationPin) actions.pickPin(item.value); },
    })));
  });
  function drawPin(): void {
    const view = conversationPinView(settings.conversationPin);
    setText(pinText, view.button);
    pinButton.title = `Conversation pin: ${view.button}`;
    const note = conversationPinNote(actions.pins(), settings.conversationPin);
    if (note !== pinNoteText) {
      pinNoteText = note;
      pinNotes.replaceChildren(...(note ? [noteElement({ text: note, kind: "quiet" })] : []));
      actions.changed();
    }
  }

  function open(key: Key): void {
    const row = rows.get(key)!;
    if (key === "model" && settings.provider !== "") {
      // A list that could not be read is asked for again when the menu is opened.
      const reading = modelList(settings.provider, true);
      if (reading.state !== "ready") { draw(); return; }
    }
    if (!row.items) return;
    const items: MenuItem[] = row.items.map((choice) => ({
      label: choice.label, hint: choice.hint, code: choice.code, on: choice.on,
      pick: () => { if (choice.value !== settings[key]) actions.pick(key, choice.value); },
    }));
    if (key === "provider") items.push({ label: "Set up providers", pick: () => actions.openProviders() });
    boxMenu(row.button, items);
  }

  function noteElement(note: Note): HTMLElement {
    return el("div", { class: `cx-note cx-note-${note.kind}` }, note.text);
  }

  function fill(key: Key, button: string, items: Choice[] | null, notes: (HTMLElement | null)[]): void {
    const row = rows.get(key)!;
    // Nothing chosen yet: the button's words ("Choose") are a hint, shown faint.
    row.button.classList.toggle("cx-pick-empty", settings[key] === "");
    row.items = items;
    setText(row.text, button);
    row.button.title = button;
    row.button.classList.toggle("cx-pick-none", items === null);
    const kept = notes.filter((note): note is HTMLElement => note !== null);
    const signature = kept.map((note) => note.outerHTML).join("");
    if (signature !== row.signature) {
      row.signature = signature;
      row.notes.replaceChildren(...kept);
      actions.changed();
    }
  }

  function draw(): void {
    const providers = providerView(settings.provider, providerList());
    const link = providers.offerSetUp ? el("button", { class: "cx-link", type: "button", "data-test": "set-up-providers" }, "Set up providers ›") : null;
    fill("provider", providers.button, providers.items, [providers.note ? noteElement(providers.note) : null, link]);

    const models = modelView(settings, settings.provider === "" ? null : modelList(settings.provider));
    fill("model", models.button, models.items, [
      models.id ? el("div", { class: "cx-note cx-note-code", "data-test": "model-id" }, models.id) : null,
      ...models.notes.map(noteElement),
    ]);

    const efforts = effortView(settings, models.model, models.listed);
    fill("effort", efforts.button, efforts.items, [efforts.note ? noteElement(efforts.note) : null]);
    drawPin();
  }

  const stop = onProviderLists(draw);
  return {
    element,
    show(next) {
      settings = next;
      draw();
    },
    dispose: stop,
  };
}

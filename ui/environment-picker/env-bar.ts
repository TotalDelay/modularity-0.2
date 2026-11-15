/// <reference lib="dom" />
// STAND-IN bar line. Bar lines will be built by the user later (each line marked global,
// environment or this one screen, with buttons from the store). Until then this one line holds only
// what the pages need: which environment is shown, switching to another, making a new one, switching
// between the environment's views (also a stand-in), and on the right the places reached from the bar
// (the provider set-up).
import { el, setClass, setText } from "../lib/dom.ts";
import { boxMenu } from "../lib/box-menu.ts";
import { messageOf } from "../lib/api.ts";
import type { Environment } from "./types.ts";

export type ViewKind = "context" | "chat";
export const VIEW_NAMES: Record<ViewKind, string> = { context: "Context logic view", chat: "Chat view" };

export type EnvBar = {
  element: HTMLElement;
  update(environments: Environment[], currentId: string | null, view: ViewKind): void;
};

export function createEnvBar(actions: {
  switchTo(id: string): void;
  create(name: string): Promise<void>;
  showView(view: ViewKind): void;
  /** Buttons for the right zone (each opens its own place). */
  right: HTMLElement[];
}): EnvBar {
  let environments: Environment[] = [];
  let currentId: string | null = null;

  const name = el("b", { class: "eb-name" });
  const button = el("button", { class: "eb-btn", type: "button", "data-test": "environment-button", title: "Switch environment or make a new one" },
    el("span", { class: "eb-k" }, "Environment"), name, el("span", { class: "eb-chev" }, "▾"));
  // The views of the environment, side by side; the one shown is marked.
  const viewButtons = new Map<ViewKind, HTMLButtonElement>();
  const views = el("div", { class: "eb-views", "data-stand-in": "view switch", title: "Stand-in: switching views will be a button the user places" });
  for (const kind of ["context", "chat"] as ViewKind[]) {
    const view = el("button", { class: "eb-btn eb-view", type: "button", "data-test": `view-${kind}` }, VIEW_NAMES[kind]);
    view.addEventListener("click", () => actions.showView(kind));
    viewButtons.set(kind, view);
    views.append(view);
  }
  const standIn = el("span", { class: "eb-cell eb-stand-in", title: "This bar line is a stand-in until bar lines are built by the user" }, "Stand-in bar");

  const input = el("input", { class: "eb-input", type: "text", placeholder: "Name of the new environment", "data-test": "new-environment-name", maxlength: 200 });
  const error = el("div", { class: "eb-error", role: "alert", hidden: true });
  const creating = el("div", { class: "eb-cell eb-new", hidden: true }, input,
    el("span", { class: "eb-hint" }, "Enter to make it · Esc to cancel"), error);

  const left = el("div", { class: "zone left" }, button, creating, views);
  const right = el("div", { class: "zone right" }, standIn, ...actions.right);
  const element = el("div", { class: "bar-line eb-line", "data-stand-in": "bar line" }, left, el("div", { class: "zone centre" }), right);

  button.addEventListener("click", () => {
    boxMenu(button, [
      ...environments.map((environment) => ({
        label: environment.name, on: environment.id === currentId, pick: () => actions.switchTo(environment.id),
      })),
      { label: "New environment", hint: "+", pick: startCreating },
    ]);
  });

  function startCreating(): void {
    button.hidden = true;
    creating.hidden = false;
    error.hidden = true;
    input.value = "";
    input.focus();
  }
  function stopCreating(): void {
    creating.hidden = true;
    button.hidden = false;
  }
  let busy = false;
  input.addEventListener("keydown", async (event) => {
    if (event.key === "Escape") { event.preventDefault(); stopCreating(); return; }
    if (event.key !== "Enter" || busy) return;
    event.preventDefault();
    busy = true;
    try {
      await actions.create(input.value);
      stopCreating();
    } catch (failure) {
      error.textContent = messageOf(failure);
      error.hidden = false;
    } finally {
      busy = false;
    }
  });
  input.addEventListener("blur", () => { if (input.value.trim() === "" && !busy) stopCreating(); });

  return {
    element,
    update(list, id, view) {
      environments = list;
      currentId = id;
      for (const [kind, viewButton] of viewButtons) setClass(viewButton, "on", kind === view);
      setText(name, list.find((environment) => environment.id === id)?.name ?? "");
    },
  };
}

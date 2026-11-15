/// <reference lib="dom" />
// What the page shows while there is no environment at all: one clear action, making the first one.
import { el } from "../lib/dom.ts";
import { messageOf } from "../lib/api.ts";

export function createEnvEmpty(create: (name: string) => Promise<void>): HTMLElement {
  const input = el("input", { class: "ui-input ee-input", type: "text", placeholder: "Name, e.g. Writing", "data-test": "first-environment-name", maxlength: 200 });
  const button = el("button", { class: "ui-btn primary", type: "submit", "data-test": "create-first-environment" }, "Create environment");
  const error = el("div", { class: "ui-error", role: "alert", hidden: true });
  const form = el("form", { class: "ee-form" }, input, button);
  const box = el("div", { class: "ee-box" },
    el("div", { class: "lbl" }, "No environment yet"),
    el("h1", { class: "ee-title" }, "Make your first environment"),
    el("p", { class: "ee-text" }, "An environment holds your modules: agents, and the context each of them gets. Give it a name; everything else is set up inside it."),
    form, error);

  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      await create(input.value);
    } catch (failure) {
      error.textContent = messageOf(failure);
      error.hidden = false;
      input.focus();
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
  queueMicrotask(() => input.focus());
  return el("div", { class: "ee-wrap" }, box);
}

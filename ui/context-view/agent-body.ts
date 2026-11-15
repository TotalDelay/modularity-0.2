/// <reference lib="dom" />
// The inside of an agent module: provider, model and effort, and nothing else (by design it has no
// prompt field: every word an agent gets comes from a module wired into it). Below them, the size
// of what it gets and the button that opens the complete assembled context in place.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import type { AgentSettings } from "../../core/storage/types.ts";
import type { ViewContext } from "./context.ts";
import type { ViewModule } from "./data.ts";
import { isError } from "./data.ts";
import type { BoxBody } from "./module-box.ts";
import { count } from "./logic.ts";
import { createWhatItGets } from "./what-it-gets.ts";

const FIELDS: { key: keyof AgentSettings; label: string; hint: string }[] = [
  { key: "provider", label: "Provider", hint: "claude or gemini" },
  { key: "model", label: "Model", hint: "the model's id" },
  { key: "effort", label: "Effort", hint: "e.g. low, medium, high" },
];

export function createAgentBody(ctx: ViewContext, moduleId: string, box: { showError(message: string): void }): BoxBody {
  let settings: AgentSettings = { provider: "", model: "", effort: "" };
  const inputs = new Map<keyof AgentSettings, HTMLInputElement>();
  const fieldError = el("div", { class: "cx-field-error", role: "alert", hidden: true });
  const fields = el("div", { class: "cx-fields" });
  for (const field of FIELDS) {
    const input = el("input", { class: "cx-field-input", type: "text", placeholder: field.hint, spellcheck: "false", "data-field": field.key, maxlength: 200 });
    inputs.set(field.key, input);
    fields.append(el("label", { class: "cx-field" }, el("span", { class: "lbl" }, field.label), input));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); input.blur(); }
      if (event.key === "Escape") { event.preventDefault(); input.value = settings[field.key]; input.blur(); }
    });
    input.addEventListener("change", () => { void saveSettings(); });
  }

  let saving = false;
  async function saveSettings(): Promise<void> {
    if (saving) return;
    const next: AgentSettings = {
      provider: inputs.get("provider")!.value.trim(), model: inputs.get("model")!.value.trim(), effort: inputs.get("effort")!.value.trim(),
    };
    if (next.provider === settings.provider && next.model === settings.model && next.effort === settings.effort) return;
    saving = true;
    try {
      await api("PUT", `/modules/${moduleId}/settings`, { settings: next });
      if (ctx.disposed()) return;
      settings = next;
      fieldError.hidden = true;
      ctx.reload();
    } catch (error) {
      if (ctx.disposed()) return;
      fieldError.textContent = messageOf(error);
      fieldError.hidden = false;
      ctx.boxesMoved();
    } finally {
      saving = false;
    }
  }

  const gets = createWhatItGets(ctx, moduleId);
  const toggle = el("button", { class: "ui-btn cx-gets-toggle", type: "button", "data-test": "what-it-gets" }, "What it gets");
  const totals = el("span", { class: "cx-gets-total" });
  const tokens = el("span", { class: "cx-gets-total" });
  const problems = el("span", { class: "cx-gets-problems" });
  const getsLine = el("div", { class: "cx-gets-line" }, toggle, el("span", { class: "cx-gets-facts" }, totals, tokens, problems));
  const inArea = el("div", { class: "cx-in-area" }, fields, fieldError, getsLine);
  const element = el("div", { class: "cx-body" }, inArea, gets.element);
  let open = false;
  toggle.addEventListener("click", () => {
    open = !open;
    gets.element.hidden = !open;
    setClass(toggle, "on", open);
    setClass(element.closest(".cx-box") ?? element, "cx-open", open);
    if (open) gets.update();
    ctx.boxesMoved();
    if (open) requestAnimationFrame(() => (element.closest(".cx-box") ?? element).scrollIntoView({ block: "nearest", inline: "nearest" }));
  });
  gets.element.hidden = true;

  return {
    element,
    headButtons: [],
    update(module: ViewModule) {
      if (module.settings && "provider" in module.settings) settings = module.settings as AgentSettings;
      for (const [key, input] of inputs) {
        // Never overwrite a field the user is typing in.
        if (document.activeElement !== input && input.value !== settings[key]) input.value = settings[key];
      }
      const assembly = ctx.data().assemblies.get(moduleId);
      if (!assembly || isError(assembly)) {
        setText(totals, assembly ? "Its context could not be assembled" : "");
        setText(tokens, "");
        setText(problems, "");
        if (assembly) box.showError(`Its context could not be assembled: ${assembly.error}`);
      } else {
        const t = assembly.report.totals;
        setText(totals, t.pieces === 0 ? "gets nothing yet" : `${count(t.pieces, "piece")} · ${count(t.characters, "char")}`);
        setText(tokens, t.pieces === 0 ? "" : `${count(t.estimatedTokens, "token")} est.`);
        setText(problems, t.problems === 0 ? "" : count(t.problems, "problem"));
      }
      if (open) gets.update();
    },
    unsaved: () => [],
    confirmLeave: async () => true,
    dispose: () => gets.dispose(),
    inArea: () => inArea,
  };
}

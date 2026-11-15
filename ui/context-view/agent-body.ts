/// <reference lib="dom" />
// The inside of an agent module: provider, model and effort, and nothing else (by design it has no
// prompt field: every word an agent gets comes from a module wired into it). The three are menus
// (agent-menus.ts); a pick is saved at once and shown while it is saved. Below them, the size of what
// it gets (with what the sign-in route adds, on its own line) and the button that opens the complete
// assembled context in place.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import type { AgentSettings } from "../../core/storage/types.ts";
import type { ViewContext } from "./context.ts";
import type { ViewModule } from "./data.ts";
import { isError } from "./data.ts";
import type { BoxBody } from "./module-box.ts";
import { count } from "./logic.ts";
import { createWhatItGets } from "./what-it-gets.ts";
import { createAgentMenus } from "./agent-menus.ts";

export function createAgentBody(ctx: ViewContext, moduleId: string, box: { showError(message: string): void }): BoxBody {
  /** The stored values, and the ones being saved (shown meanwhile). */
  let settings: AgentSettings = { provider: "", model: "", effort: "" };
  let pending: AgentSettings | null = null;
  const fieldError = el("div", { class: "cx-field-error", role: "alert", hidden: true });
  const menus = createAgentMenus({
    pick: (key, value) => save({ ...(pending ?? settings), [key]: value }),
    openProviders: () => ctx.openProviders(),
    changed: () => ctx.boxesMoved(),
  });
  const fields = menus.element;

  // Picks are saved one after the other, each with everything picked so far.
  let saving: Promise<void> = Promise.resolve();
  function save(next: AgentSettings): void {
    pending = next;
    menus.show(next);
    saving = saving.then(async () => {
      try {
        await api("PUT", `/modules/${moduleId}/settings`, { settings: next });
        if (ctx.disposed()) return;
        settings = next;
        fieldError.hidden = true;
      } catch (error) {
        if (ctx.disposed()) return;
        fieldError.textContent = `Not saved: ${messageOf(error)}`;
        fieldError.hidden = false;
      }
      if (pending === next) { pending = null; menus.show(settings); }
      ctx.boxesMoved();
      ctx.reload();
    });
  }

  const gets = createWhatItGets(ctx, moduleId);
  const toggle = el("button", { class: "ui-btn cx-gets-toggle", type: "button", "data-test": "what-it-gets" }, "What it gets");
  const totals = el("span", { class: "cx-gets-total" });
  const tokens = el("span", { class: "cx-gets-total" });
  const problems = el("span", { class: "cx-gets-problems" });
  const route = el("span", { class: "cx-gets-total", "data-test": "agent-route-total" });
  const getsLine = el("div", { class: "cx-gets-line" }, toggle, el("span", { class: "cx-gets-facts" }, totals, tokens, route, problems));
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
      // A pick being saved stays shown until its answer is back.
      if (!pending) menus.show(settings);
      const answer = ctx.data().routes.get(moduleId);
      const added = answer && !isError(answer) ? answer.pieces.length : 0;
      setText(route, added === 0 ? "" : `+ ${count(added, "piece")} from the sign-in route`);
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
    dispose: () => { gets.dispose(); menus.dispose(); },
    inArea: () => inArea,
  };
}

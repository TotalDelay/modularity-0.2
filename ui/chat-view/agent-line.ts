/// <reference lib="dom" />
// The line above the chat that says which agent the session talks to: its name, provider, model and
// effort as the agent module holds them (named as the provider lists name them, the ids where a list
// has no label), and whether that provider is ready. Changing them happens in
// the Context logic view for now: the link switches there and points the agent out.
import { el, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { onLiveEvent } from "../live.ts";
import type { AgentSettings, ModuleRecord } from "../../core/storage/types.ts";
import { modelList, onProviderLists, providerList } from "../lib/provider-lists.ts";
import { agentFactsText } from "../context-view/agent-choices.ts";
import type { ProviderStatus } from "../provider-setup/types.ts";

export type AgentLine = { element: HTMLElement; show(moduleId: string): void; dispose(): void };

export function createAgentLine(actions: { showAgent(moduleId: string): void; openProviders(): void }): AgentLine {
  const name = el("b", { class: "ch-agent-name", "data-test": "agent-name" });
  const facts = el("span", { class: "ch-agent-facts", "data-test": "agent-facts" });
  const change = el("button", { class: "ch-link", type: "button", "data-test": "change-agent" }, "Change in Context logic view ›");
  const problem = el("div", { class: "ch-agent-problem", "data-test": "agent-problem" });
  const setUp = el("button", { class: "ch-link", type: "button" }, "Set up providers ›");
  const problemLine = el("div", { class: "ch-agent-problem-line", hidden: true }, problem, setUp);
  const element = el("div", { class: "ch-agent" },
    el("div", { class: "ch-agent-line" }, el("span", { class: "lbl" }, "Agent"), name, facts, change), problemLine);

  let moduleId: string | null = null;
  let provider = "";
  let settings: AgentSettings | null = null;
  function showFacts(): void {
    if (settings) setText(facts, agentFactsText(settings, providerList(), settings.provider ? modelList(settings.provider) : null));
  }
  let disposed = false;
  change.addEventListener("click", () => { if (moduleId) actions.showAgent(moduleId); });
  setUp.addEventListener("click", () => actions.openProviders());

  let reading = 0;
  async function load(): Promise<void> {
    if (!moduleId) return;
    const mine = ++reading;
    try {
      const { module } = await api<{ module: ModuleRecord }>("GET", `/modules/${moduleId}`);
      if (disposed || mine !== reading) return;
      if (module.kind !== "agent") {
        setText(name, module.label);
        setText(facts, "is not an agent module");
        settings = null;
        return;
      }
      settings = module.settings;
      setText(name, module.label);
      showFacts();
      provider = settings.provider;
      await loadProvider(mine);
    } catch (error) {
      if (disposed || mine !== reading) return;
      setText(name, "");
      setText(facts, "");
      settings = null;
      showProblem(`The agent could not be read: ${messageOf(error)}`, false);
    }
  }
  async function loadProvider(mine: number): Promise<void> {
    if (provider === "") { showProblem("The agent has no provider set.", false); return; }
    try {
      const answer = await api<{ provider: ProviderStatus }>("GET", `/providers/${encodeURIComponent(provider)}`);
      if (disposed || mine !== reading) return;
      const status = answer.provider;
      if (status.state === "ready") showProblem(null, false);
      else showProblem(status.state === "off" ? `${status.label} is off: choose how it signs in.` : `${status.label} is not ready: ${status.problem ?? "it cannot be used"}`, true);
    } catch (error) {
      if (disposed || mine !== reading) return;
      showProblem(messageOf(error), true);
    }
  }
  function showProblem(text: string | null, offerSetUp: boolean): void {
    setText(problem, text ?? "");
    problemLine.hidden = text === null;
    setUp.hidden = !offerSetUp;
  }

  const stop = onLiveEvent((event) => {
    if (disposed || !moduleId) return;
    if (event.type === "reconnected" || event.type === "data.reindexed" || (event.type === "module.changed" && event.module === moduleId)) void load();
    if (event.type === "providers.changed" || event.type === "settings.changed") void loadProvider(reading);
  });

  const stopLists = onProviderLists(() => { if (!disposed) showFacts(); });

  return {
    element,
    show(id) {
      if (id === moduleId) return;
      moduleId = id;
      void load();
    },
    dispose() {
      disposed = true;
      stop();
      stopLists();
    },
  };
}

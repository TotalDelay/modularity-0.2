/// <reference lib="dom" />
// The page: the frame (bar lines on top, the main area below), the live connection, which
// environment is shown and which of its views. With no environment the main area shows the empty
// state; otherwise the Context logic view or the Chat view of the current environment. The view is
// remembered per window (and the last one used opens in a new window).
import { startLive, onLiveEvent } from "./live.ts";
import { mountConnectionSign } from "./connection-sign.ts";
import { api, messageOf } from "./lib/api.ts";
import { el } from "./lib/dom.ts";
import { closeBoxMenu } from "./lib/box-menu.ts";
import { createEnvBar } from "./environment-picker/env-bar.ts";
import type { ViewKind } from "./environment-picker/env-bar.ts";
import { createEnvEmpty } from "./environment-picker/env-empty.ts";
import type { Environment } from "./environment-picker/types.ts";
import { mountContextView } from "./context-view/view.ts";
import { mountChatView } from "./chat-view/view.ts";
import { createProviderSetup } from "./provider-setup/panel.ts";

const CURRENT_KEY = "modularity.environment";
const VIEW_KEY = "modularity.view";

/** What main needs from any view of an environment. */
type EnvView = {
  environmentId: string;
  kind: ViewKind;
  setEnvironment(environment: Environment): void;
  /** Asks about unsaved changes; false means the user wants to stay. */
  confirmLeave(): Promise<boolean>;
  hasUnsaved(): boolean;
  /** Saves what can be saved at once (before the page goes away). */
  flush?(): void;
  dispose(): void;
};

function readViewKind(): ViewKind {
  const kept = sessionStorage.getItem(VIEW_KEY) ?? localStorage.getItem(VIEW_KEY);
  return kept === "chat" ? "chat" : "context";
}

function mountFrame(root: HTMLElement): { bars: HTMLElement; main: HTMLElement } {
  const bars = document.createElement("header");
  bars.className = "bars";
  const main = document.createElement("main");
  main.className = "main";
  root.replaceChildren(bars, main);
  return { bars, main };
}

const root = document.getElementById("app");
if (!root) throw new Error("The page has no #app element");
const { bars, main } = mountFrame(root);
mountConnectionSign(document.body);

let environments: Environment[] = [];
let currentId: string | null = null;
let view: EnvView | null = null;
let viewKind: ViewKind = readViewKind();
/** A module the next Context logic view points out (from the Chat view's "change" link). */
let focusNext: string | null = null;
let showing: "nothing" | "empty" | "view" = "nothing";

const providers = createProviderSetup();
const bar = createEnvBar({ switchTo, create: createEnvironment, showView: (kind) => void showView(kind), right: [providers.button] });

async function showView(kind: ViewKind, focusModule?: string): Promise<void> {
  if (kind === viewKind && !focusModule) return;
  if (view && !(await view.confirmLeave())) return;
  viewKind = kind;
  focusNext = focusModule ?? null;
  sessionStorage.setItem(VIEW_KEY, kind);
  localStorage.setItem(VIEW_KEY, kind);
  if (view && view.kind !== kind) closeView();
  draw();
}

async function createEnvironment(name: string): Promise<void> {
  // Unsaved text in the view is never dropped silently; the view asks first.
  if (view && !(await view.confirmLeave())) return;
  const { environment } = await api<{ environment: Environment }>("POST", "/environments", { name });
  if (!environments.some((item) => item.id === environment.id)) environments = [...environments, environment];
  choose(environment.id);
}

async function switchTo(id: string): Promise<void> {
  if (id === currentId) return;
  if (view && !(await view.confirmLeave())) return;
  choose(id);
}

function choose(id: string | null): void {
  currentId = id;
  if (id) localStorage.setItem(CURRENT_KEY, id);
  draw();
}

/** Shows what fits the list and the current id, keeping the view when its environment stays. */
function draw(): void {
  if (environments.length === 0) {
    currentId = null;
    if (showing !== "empty") {
      closeView();
      bars.replaceChildren();
      main.replaceChildren(createEnvEmpty(createEnvironment));
      showing = "empty";
    }
    return;
  }
  if (!currentId || !environments.some((item) => item.id === currentId)) {
    const kept = localStorage.getItem(CURRENT_KEY);
    currentId = environments.some((item) => item.id === kept) ? kept : environments[0]!.id;
  }
  bar.update(environments, currentId, viewKind);
  if (showing !== "view") {
    bars.replaceChildren(bar.element);
    showing = "view";
  }
  const environment = environments.find((item) => item.id === currentId)!;
  if (view?.environmentId !== environment.id || view.kind !== viewKind) {
    closeView();
    view = mountView(environment);
  } else {
    view.setEnvironment(environment);
  }
}

function mountView(environment: Environment): EnvView {
  if (viewKind === "chat") {
    return { kind: "chat", ...mountChatView(main, environment, {
      showAgent: (moduleId) => void showView("context", moduleId),
      openProviders: () => providers.open(),
    }) };
  }
  const focusModule = focusNext;
  focusNext = null;
  return { kind: "context", ...mountContextView(main, environment, { ...(focusModule ? { focusModule } : {}), openProviders: () => providers.open() }) };
}

function closeView(): void {
  closeBoxMenu();
  view?.dispose();
  view = null;
  main.replaceChildren();
}

// Only the newest reading of the list counts; one that comes back late is dropped.
let listRequest = 0;
async function loadEnvironments(): Promise<void> {
  const mine = ++listRequest;
  try {
    const answer = await api<{ environments: Environment[] }>("GET", "/environments");
    if (mine !== listRequest) return;
    environments = answer.environments;
    draw();
  } catch (error) {
    if (mine !== listRequest) return;
    if (showing === "nothing") {
      main.replaceChildren(el("div", { class: "ee-wrap" }, el("div", { class: "ui-error", role: "alert" }, `The list of environments could not be read: ${messageOf(error)}`)));
    } else {
      console.error("the list of environments could not be read", error);
    }
  }
}

onLiveEvent((event) => {
  if (event.type === "environment.changed" || event.type === "data.reindexed" || event.type === "reconnected") void loadEnvironments();
});

// Leaving the page with unsaved text in an editor: the browser asks first.
addEventListener("beforeunload", (event) => {
  view?.flush?.();
  if (view?.hasUnsaved()) event.preventDefault();
});

startLive();
void loadEnvironments();

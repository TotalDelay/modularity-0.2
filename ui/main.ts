/// <reference lib="dom" />
// The page: the frame (bar lines on top, the main area below), the live connection, and which
// environment is shown. With no environment the main area shows the empty state; otherwise the
// Context logic view of the current environment (the only view so far).
import { startLive, onLiveEvent } from "./live.ts";
import { mountConnectionSign } from "./connection-sign.ts";
import { api, messageOf } from "./lib/api.ts";
import { el } from "./lib/dom.ts";
import { closeBoxMenu } from "./lib/box-menu.ts";
import { createEnvBar } from "./environment-picker/env-bar.ts";
import { createEnvEmpty } from "./environment-picker/env-empty.ts";
import type { Environment } from "./environment-picker/types.ts";
import { mountContextView } from "./context-view/view.ts";
import type { ContextView } from "./context-view/view.ts";

const CURRENT_KEY = "modularity.environment";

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
let view: ContextView | null = null;
let showing: "nothing" | "empty" | "view" = "nothing";

const bar = createEnvBar({ switchTo, create: createEnvironment });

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
  bar.update(environments, currentId);
  if (showing !== "view") {
    bars.replaceChildren(bar.element);
    showing = "view";
  }
  const environment = environments.find((item) => item.id === currentId)!;
  if (view?.environmentId !== environment.id) {
    closeView();
    view = mountContextView(main, environment);
  } else {
    view.setEnvironment(environment);
  }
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
  if (view?.hasUnsaved()) event.preventDefault();
});

startLive();
void loadEnvironments();

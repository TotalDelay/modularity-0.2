/// <reference lib="dom" />
// STAND-IN place for setting up the providers, reached from the bar line's "Providers" button. It opens
// in place under the button (no wall over the page) and closes with the button, Esc or its ×.
// Per provider: the sign-in choice (official / personal / off), its state in plain words from
// GET /providers, a write-only API key field (a saved key is never shown, only that one is set), for
// Claude's personal route the path of Claude Code's login file (the usual place is only a
// placeholder), for Gemini's personal route "Sign in with Google". Follows providers.changed.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { onLiveEvent } from "../live.ts";
import type { ProviderStatus } from "./types.ts";

/** Where Claude Code usually keeps its login: shown as a hint only, never filled in by itself. */
const LOGIN_FILE_HINT = "~/.claude/.credentials.json (give the full path)";
const KEY_VARIABLES: Record<string, string> = { claude: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY" };
const CHOICES = [["official", "Official"], ["personal", "Personal"], ["off", "Off"]] as const;

export type ProviderSetup = { button: HTMLElement; open(): void };

type Section = { element: HTMLElement; update(status: ProviderStatus): void; loginResult(event: { ok: boolean; account?: string | null; message?: string }): void };

export function createProviderSetup(): ProviderSetup {
  const hint = el("em", { class: "ps-hint" });
  const button = el("button", { class: "eb-btn ps-button", type: "button", "data-test": "providers-button", title: "Set up the providers (stand-in place)" },
    el("span", {}, "Providers"), hint);
  const close = el("button", { class: "ps-close", type: "button", title: "Close (Esc)", "data-test": "providers-close" }, "×");
  const message = el("div", { class: "ui-error ps-message", role: "alert", hidden: true });
  const list = el("div", { class: "ps-list" });
  const panel = el("div", { class: "ps-panel", "data-test": "providers-panel", "data-stand-in": "provider set-up", hidden: true },
    el("div", { class: "ps-top" }, el("span", { class: "lbl" }, "Providers"),
      el("span", { class: "ps-top-note" }, "Stand-in place: how each provider signs in. Keys are kept in the data folder and never shown again."), close),
    message, list);
  document.body.append(panel);

  const sections = new Map<string, Section>();
  let statuses: ProviderStatus[] = [];

  function setOpen(open: boolean): void {
    panel.hidden = !open;
    setClass(button, "on", open);
    if (open) {
      const place = button.getBoundingClientRect();
      panel.style.top = `${place.bottom - 1}px`;
      panel.style.right = `${Math.max(0, innerWidth - place.right)}px`;
      void load();
    }
  }
  button.addEventListener("click", () => setOpen(panel.hidden === true));
  close.addEventListener("click", () => setOpen(false));
  addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden && !document.querySelector(".boxmenu")) setOpen(false);
  });

  // Only the newest reading is drawn.
  let reading = 0;
  async function load(): Promise<void> {
    const mine = ++reading;
    try {
      const answer = await api<{ providers: ProviderStatus[] }>("GET", "/providers");
      if (mine !== reading) return;
      statuses = answer.providers;
      message.hidden = true;
      draw();
    } catch (error) {
      if (mine !== reading) return;
      message.textContent = `The providers could not be read: ${messageOf(error)}`;
      message.hidden = false;
    }
  }

  function draw(): void {
    const ready = statuses.filter((status) => status.state === "ready" && status.signIn !== "built-in").length;
    setText(hint, ready === 0 ? "none ready" : `${ready} ready`);
    setClass(hint, "ps-none", ready === 0);
    statuses.forEach((status, index) => {
      let section = sections.get(status.id);
      if (!section) {
        section = status.signIn === "built-in" ? builtInSection() : providerSection(status.id, load);
        sections.set(status.id, section);
      }
      section.update(status);
      if (list.children[index] !== section.element) list.insertBefore(section.element, list.children[index] ?? null);
    });
    for (const [id, section] of sections) {
      if (!statuses.some((status) => status.id === id)) { section.element.remove(); sections.delete(id); }
    }
  }

  onLiveEvent((event) => {
    if (event.type === "providers.changed" || event.type === "settings.changed" || event.type === "reconnected") void load();
    if (event.type === "provider.login" && typeof event.provider === "string") {
      sections.get(event.provider)?.loginResult(event as { type: string; ok: boolean; account?: string | null; message?: string });
    }
  });
  void load();
  return { button, open: () => setOpen(true) };
}

function stateLine(status: ProviderStatus): { word: string; kind: string; sentence: string } {
  if (status.state === "ready") return { word: "Ready", kind: "ready", sentence: status.account ? `Signed in as ${status.account}.` : "" };
  if (status.state === "off") return { word: "Off", kind: "off", sentence: "Not used: choose how it signs in." };
  return { word: "Not ready", kind: "problem", sentence: status.problem ?? "It cannot be used." };
}

function builtInSection(): Section {
  const name = el("b", { class: "ps-name" });
  const state = el("span", { class: "ps-state ps-ready" }, "Ready");
  const element = el("section", { class: "ps-provider", "data-provider": "fake" },
    el("div", { class: "ps-head" }, name, state), el("div", { class: "ps-sentence" }, "Built in for tests: scripted answers, no tokens spent."));
  return { element, update: (status) => setText(name, status.label), loginResult: () => {} };
}

function providerSection(id: string, reload: () => Promise<void>): Section {
  const name = el("b", { class: "ps-name" });
  const state = el("span", { class: "ps-state" });
  const sentence = el("div", { class: "ps-sentence", "data-test": "provider-state" });
  const choiceButtons = new Map<string, HTMLButtonElement>();
  const choices = el("div", { class: "ps-choices", role: "radiogroup" });
  for (const [value, label] of CHOICES) {
    const choice = el("button", { class: "ps-choice", type: "button", role: "radio", "data-choice": value }, label);
    choice.addEventListener("click", () => void choose(value));
    choiceButtons.set(value, choice);
    choices.append(choice);
  }
  const choiceError = el("div", { class: "ui-error ps-error", role: "alert", hidden: true });

  // The API key: write only.
  const keyInput = el("input", { class: "ui-input ps-input", type: "password", autocomplete: "off", spellcheck: "false", "data-test": "api-key" });
  const keySave = el("button", { class: "ui-btn", type: "button", "data-test": "api-key-save" }, "Save key");
  const keyNote = el("div", { class: "ps-note", "data-test": "api-key-state" });
  const keyError = el("div", { class: "ui-error ps-error", role: "alert", hidden: true });
  const keyRow = el("div", { class: "ps-part" }, el("div", { class: "lbl" }, "API key"), el("div", { class: "ps-row" }, keyInput, keySave), keyNote, keyError);

  // Claude, personal: Claude Code's login file.
  const fileInput = el("input", { class: "ui-input ps-input ps-mono", type: "text", spellcheck: "false", placeholder: LOGIN_FILE_HINT, "data-test": "login-file" });
  const fileSave = el("button", { class: "ui-btn", type: "button", "data-test": "login-file-save" }, "Save path");
  const fileError = el("div", { class: "ui-error ps-error", role: "alert", hidden: true });
  const fileRow = el("div", { class: "ps-part" }, el("div", { class: "lbl" }, "Claude Code login file"), el("div", { class: "ps-row" }, fileInput, fileSave),
    el("div", { class: "ps-note" }, "The file Claude Code writes when you sign in there. Leave empty for none."), fileError);

  // Gemini, personal: Google's sign-in in a new browser tab.
  const google = el("button", { class: "ui-btn", type: "button", "data-test": "google-sign-in" }, "Sign in with Google");
  const googleCancel = el("button", { class: "ui-btn", type: "button", hidden: true }, "Cancel");
  const googleNote = el("div", { class: "ps-note", "data-test": "google-state" });
  const googleError = el("div", { class: "ui-error ps-error", role: "alert", hidden: true, "data-test": "google-error" });
  const googleRow = el("div", { class: "ps-part" }, el("div", { class: "lbl" }, "Google account"), el("div", { class: "ps-row" }, google, googleCancel), googleNote, googleError);

  const element = el("section", { class: "ps-provider", "data-provider": id },
    el("div", { class: "ps-head" }, name, state), sentence,
    el("div", { class: "ps-part" }, el("div", { class: "lbl" }, "Sign-in"), choices, choiceError),
    keyRow, fileRow, googleRow);

  let current: ProviderStatus | null = null;
  const show = (target: HTMLElement, text: string | null) => { target.textContent = text ?? ""; target.hidden = !text; };

  async function choose(value: string): Promise<void> {
    if (current?.signIn === value) return;
    try {
      await api("PUT", "/settings", { providers: { [id]: { signIn: value } } });
      show(choiceError, null);
      await reload();
    } catch (error) {
      show(choiceError, messageOf(error));
    }
  }

  async function saveKey(): Promise<void> {
    const apiKey = keyInput.value.trim();
    if (apiKey === "") { show(keyError, "Paste the key first."); return; }
    try {
      await api("PUT", `/providers/${id}/api-key`, { apiKey });
      keyInput.value = "";
      show(keyError, null);
      await reload();
    } catch (error) {
      show(keyError, messageOf(error));
    }
  }
  keySave.addEventListener("click", () => void saveKey());
  keyInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); void saveKey(); } });

  async function saveFile(): Promise<void> {
    const loginFile = fileInput.value.trim() === "" ? null : fileInput.value.trim();
    try {
      await api("PUT", "/settings", { providers: { claude: { loginFile } } });
      show(fileError, null);
      fileInput.blur();
      await reload();
    } catch (error) {
      show(fileError, messageOf(error));
    }
  }
  fileSave.addEventListener("click", () => void saveFile());
  fileInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); void saveFile(); } });

  let signingIn = false;
  google.addEventListener("click", async () => {
    // The tab is opened at once (inside the click), so the browser does not block it; it gets its address after.
    const tab = window.open("about:blank", "_blank");
    show(googleError, null);
    try {
      const { url } = await api<{ url: string }>("POST", "/providers/gemini/login");
      if (tab) tab.location.href = url;
      else show(googleError, `The browser did not open a new tab. Open this address yourself: ${url}`);
      signingIn = true;
      setText(googleNote, "Waiting for Google: finish the sign-in in the new tab.");
      googleCancel.hidden = false;
    } catch (error) {
      tab?.close();
      show(googleError, messageOf(error));
    }
  });
  googleCancel.addEventListener("click", async () => {
    try {
      await api("DELETE", "/providers/gemini/login");
    } catch (error) {
      show(googleError, messageOf(error));
    }
  });

  return {
    element,
    update(status) {
      current = status;
      setText(name, status.label);
      const line = stateLine(status);
      setText(state, line.word);
      state.className = `ps-state ps-${line.kind}`;
      setText(sentence, line.sentence);
      sentence.className = `ps-sentence${line.kind === "problem" ? " ps-bad" : ""}`;
      for (const [value, choice] of choiceButtons) {
        setClass(choice, "on", status.signIn === value);
        choice.setAttribute("aria-checked", String(status.signIn === value));
      }
      keyRow.hidden = status.signIn !== "official";
      const key = status.apiKey;
      keyInput.placeholder = key?.set ? "A key is set; paste a new one to replace it" : "Paste the API key";
      setText(keyNote, key?.set
        ? (key.from === "environment" ? `A key is set in the app's environment (${KEY_VARIABLES[id] ?? "variable"}).` : "A key is set (kept in the data folder).")
        : "No key is set yet.");
      fileRow.hidden = !(id === "claude" && status.signIn === "personal");
      if (document.activeElement !== fileInput) fileInput.value = status.loginFile ?? "";
      googleRow.hidden = !(id === "gemini" && status.signIn === "personal");
      if (!signingIn) setText(googleNote, status.account ? `Signed in as ${status.account}.` : "Not signed in.");
    },
    loginResult(event) {
      signingIn = false;
      googleCancel.hidden = true;
      if (event.ok) {
        show(googleError, null);
        setText(googleNote, event.account ? `Signed in as ${event.account}.` : "Signed in.");
      } else {
        setText(googleNote, "Not signed in.");
        show(googleError, event.message ?? "The sign-in did not finish.");
      }
    },
  };
}

/// <reference lib="dom" />
// The typing box at the bottom of the chat (CARRY-OVER U9–U12):
// - it grows with its text, measured on a hidden twin box, up to half the chat's height, and keeps the
//   cursor's line in view;
// - its own undo steps (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y); text put in by code starts a fresh history;
// - the draft goes to the app 300 ms after typing stops and into the window's local storage at once, and a
//   pending save is sent before the page goes away;
// - Enter sends, Shift+Enter and Ctrl+J make a new line (on a phone Enter is a new line); a typed command
//   (/stop) runs here and is never sent;
// - pictures by paste, drop or the Picture button: each puts [image #N] at the cursor; removing one takes
//   its tag out and renumbers the later ones.
import { el, setText } from "../lib/dom.ts";
import { api, messageOf } from "../lib/api.ts";
import { chooseDraft, commandOf, createHistory, imageTag, removeImageTag } from "./logic.ts";
import type { Snapshot } from "./logic.ts";

export type Picture = { data: string; mediaType: string; url: string };

export type Composer = {
  element: HTMLElement;
  setWorking(working: boolean): void;
  /** The app's draft changed (another window typed or sent). */
  draftFromApp(text: string): void;
  focus(): void;
  showError(message: string | null): void;
  flush(): void;
  hasUnsaved(): boolean;
  dispose(): void;
};

export type ComposerActions = {
  send(text: string, pictures: Picture[]): Promise<void>;
  stop(): Promise<void>;
  /** The most the box may grow to, in px (half the chat). */
  maxHeight(): number;
  /** The box changed height. */
  resized(): void;
};

const SAVE_DELAY_MS = 300;
/** The app's draft replaces the text here only when nobody typed here for this long. */
const TYPING_QUIET_MS = 2000;
const COMMANDS = ["stop"];
const keyOf = (sessionId: string) => `modularity.draft.${sessionId}`;

function readKept(sessionId: string): { text: string; saved: boolean } | null {
  const raw = localStorage.getItem(keyOf(sessionId));
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as { text?: unknown; saved?: unknown };
    return typeof value.text === "string" ? { text: value.text, saved: value.saved === true } : null;
  } catch (error) {
    console.warn("a kept draft could not be read; the app's draft is used", error);
    return null;
  }
}

function isPhone(): boolean {
  return matchMedia("(pointer: coarse)").matches && innerWidth < 700;
}

export function createComposer(sessionId: string, appDraft: string, actions: ComposerActions): Composer {
  const input = el("textarea", { class: "ch-input", rows: 1, placeholder: "Message the agent", spellcheck: "true", "data-test": "composer" });
  const twin = el("textarea", { class: "ch-input ch-twin", rows: 1, tabindex: -1, "aria-hidden": "true" });
  const pictureRow = el("div", { class: "ch-attach", hidden: true });
  const fileInput = el("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  const pictureButton = el("button", { class: "ch-cbtn", type: "button", title: "Add a picture (or paste or drop one)" }, "Picture");
  const hint = el("span", { class: "ch-chint" }, "Enter sends · Shift+Enter new line");
  const stopButton = el("button", { class: "ch-cbtn ch-stop", type: "button", hidden: true, "data-test": "stop" }, "Stop");
  const sendButton = el("button", { class: "ch-cbtn ch-send", type: "button", "data-test": "send" }, "Send");
  const error = el("div", { class: "ui-error ch-c-error", role: "alert", hidden: true, "data-test": "composer-error" });
  const box = el("div", { class: "ch-composer", "data-test": "composer-box" }, pictureRow, el("div", { class: "ch-input-wrap" }, input, twin),
    el("div", { class: "ch-cbar" }, pictureButton, hint, el("span", { class: "ch-csp" }), stopButton, sendButton), fileInput);
  const element = el("div", { class: "ch-compose" }, error, box);

  let pictures: Picture[] = [];
  let working = false;
  let busy = false;
  let disposed = false;

  // ---- the text, its history and the draft ----
  const snap = (): Snapshot => ({ text: input.value, start: input.selectionStart, end: input.selectionEnd });
  const history = createHistory({ text: "", start: 0, end: 0 });
  function setTextFromCode(text: string): void {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    history.reset(snap());
    fit();
  }
  function apply(state: Snapshot): void {
    input.value = state.text;
    input.setSelectionRange(state.start, state.end);
    changed();
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSave: string | null = null;
  function keep(text: string, saved: boolean): void {
    if (text === "" && saved) localStorage.removeItem(keyOf(sessionId));
    else localStorage.setItem(keyOf(sessionId), JSON.stringify({ text, saved }));
  }
  function scheduleSave(): void {
    pendingSave = input.value;
    keep(pendingSave, false);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void save(), SAVE_DELAY_MS);
  }
  async function save(): Promise<void> {
    const text = pendingSave;
    if (text === null) return;
    pendingSave = null;
    try {
      await api("PUT", `/sessions/${sessionId}/draft`, { text });
      if (pendingSave === null && input.value === text) keep(text, true);
    } catch (error) {
      if (disposed) return;
      showError(`The draft could not be saved: ${messageOf(error)}`);
    }
  }
  function flush(): void {
    if (pendingSave === null) return;
    clearTimeout(saveTimer);
    const text = pendingSave;
    pendingSave = null;
    // keepalive lets the save finish while the page goes away.
    void fetch(`/sessions/${sessionId}/draft`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), keepalive: true })
      .then((response) => { if (response.ok && input.value === text) keep(text, true); })
      .catch((failure: unknown) => console.error("the draft could not be saved before leaving", failure));
  }

  let lastTyped = 0;
  function changed(): void {
    lastTyped = Date.now();
    fit();
    scheduleSave();
  }
  input.addEventListener("input", (event) => {
    const kind = (event as InputEvent).inputType?.startsWith("insertText") || (event as InputEvent).inputType?.startsWith("delete") ? "type" : "other";
    history.record(snap(), kind, Date.now());
    showError(null);
    changed();
  });
  input.addEventListener("beforeinput", (event) => {
    // The browser's own undo (from its menu) would lose our steps; ours is used instead.
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      const next = event.inputType === "historyUndo" ? history.undo() : history.redo();
      if (next) apply(next);
    }
  });

  // ---- growing with the text (measured on the twin) ----
  function fit(): void {
    const max = Math.max(60, Math.floor(actions.maxHeight()));
    twin.style.width = `${input.clientWidth}px`;
    twin.value = input.value;
    const full = twin.scrollHeight;
    const height = Math.min(full, max);
    const before = input.style.height;
    input.style.height = `${height}px`;
    input.style.overflowY = full > max ? "auto" : "hidden";
    if (full > max) {
      // Bring the cursor's line into view.
      twin.value = input.value.slice(0, input.selectionEnd);
      const caret = twin.scrollHeight;
      const line = parseFloat(getComputedStyle(input).lineHeight) || 22;
      if (caret > input.scrollTop + height) input.scrollTop = caret - height;
      else if (caret - line < input.scrollTop) input.scrollTop = Math.max(0, caret - line);
    }
    if (before !== input.style.height) actions.resized();
  }
  const widthWatch = new ResizeObserver(() => fit());
  widthWatch.observe(box);

  // ---- keys ----
  input.addEventListener("keydown", (event) => {
    const ctrl = event.ctrlKey || event.metaKey;
    if (ctrl && !event.altKey && (event.key === "z" || event.key === "Z")) {
      event.preventDefault();
      const next = event.shiftKey ? history.redo() : history.undo();
      if (next) apply(next);
      return;
    }
    if (ctrl && !event.altKey && (event.key === "y" || event.key === "Y")) {
      event.preventDefault();
      const next = history.redo();
      if (next) apply(next);
      return;
    }
    if (ctrl && (event.key === "j" || event.key === "J")) {
      event.preventDefault();
      insertAtCursor("\n");
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !ctrl && !event.altKey && !event.isComposing && !isPhone()) {
      event.preventDefault();
      void send();
    }
  });

  function insertAtCursor(text: string): void {
    input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
    history.record(snap(), "other", Date.now());
    changed();
  }

  // ---- sending ----
  async function send(): Promise<void> {
    if (busy) return;
    const text = input.value;
    const command = commandOf(text);
    if (command !== null && pictures.length === 0) {
      if (!COMMANDS.includes(command)) {
        showError(`There is no command /${command} here; nothing was sent. Commands: ${COMMANDS.map((name) => `/${name}`).join(", ")}.`);
        return;
      }
      setTextFromCode("");
      scheduleSave();
      if (command === "stop") await stop();
      return;
    }
    if (text.trim() === "" && pictures.length === 0) return;
    busy = true;
    sendButton.disabled = true;
    try {
      await actions.send(text, pictures);
      if (disposed) return;
      clearTimeout(saveTimer);
      pendingSave = null;
      keep("", true);
      for (const picture of pictures) URL.revokeObjectURL(picture.url);
      pictures = [];
      drawPictures();
      // The app keeps typing that came in meanwhile; only the words sent are taken out.
      setTextFromCode(input.value.startsWith(text) ? input.value.slice(text.length) : input.value === text ? "" : input.value);
      showError(null);
    } catch (failure) {
      if (!disposed) showError(messageOf(failure));
    } finally {
      busy = false;
      sendButton.disabled = false;
    }
  }
  sendButton.addEventListener("click", () => { void send(); input.focus(); });

  async function stop(): Promise<void> {
    setText(stopButton, "Stopping…");
    stopButton.disabled = true;
    try {
      await actions.stop();
    } catch (failure) {
      if (!disposed) showError(`It could not be stopped: ${messageOf(failure)}`);
    } finally {
      setText(stopButton, "Stop");
      stopButton.disabled = false;
    }
  }
  stopButton.addEventListener("click", () => void stop());

  // ---- pictures ----
  function drawPictures(): void {
    pictureRow.replaceChildren(...pictures.map((picture, index) => {
      const remove = el("button", { class: "ch-attach-x", type: "button", title: `Remove picture ${index + 1}` }, "×");
      remove.addEventListener("click", () => removePicture(index));
      return el("div", { class: "ch-attach-pic", "data-test": "attached" },
        el("img", { src: picture.url, alt: `picture ${index + 1}` }), el("span", { class: "ch-attach-n" }, `#${index + 1}`), remove);
    }));
    pictureRow.hidden = pictures.length === 0;
    actions.resized();
  }
  function removePicture(index: number): void {
    const [gone] = pictures.splice(index, 1);
    if (gone) URL.revokeObjectURL(gone.url);
    const text = removeImageTag(input.value, index + 1);
    if (text !== input.value) {
      input.value = text;
      history.record(snap(), "other", Date.now());
      changed();
    }
    drawPictures();
  }
  async function addPictures(files: File[]): Promise<void> {
    for (const file of files) {
      if (!file.type.startsWith("image/")) { showError(`"${file.name}" is not a picture; only pictures can be added.`); continue; }
      let dataUrl: string;
      try {
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error ?? new Error("the file could not be read"));
          reader.readAsDataURL(file);
        });
      } catch (failure) {
        showError(`The picture could not be read: ${messageOf(failure)}`);
        continue;
      }
      if (disposed) return;
      const comma = dataUrl.indexOf(",");
      pictures.push({ data: dataUrl.slice(comma + 1), mediaType: file.type, url: URL.createObjectURL(file) });
      const before = input.value.slice(0, input.selectionStart);
      const space = before === "" || /\s$/.test(before) ? "" : " ";
      insertAtCursor(`${space}${imageTag(pictures.length)} `);
    }
    drawPictures();
  }
  input.addEventListener("paste", (event) => {
    const items = [...(event.clipboardData?.items ?? [])];
    const files = items.filter((item) => item.kind === "file" && item.type.startsWith("image/")).map((item) => item.getAsFile()).filter((file): file is File => file !== null);
    if (files.length === 0) return;
    if (!items.some((item) => item.type === "text/plain")) event.preventDefault();
    void addPictures(files);
  });
  box.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); box.classList.add("ch-drop"); }
  });
  box.addEventListener("dragleave", () => box.classList.remove("ch-drop"));
  box.addEventListener("drop", (event) => {
    box.classList.remove("ch-drop");
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    void addPictures(files);
  });
  pictureButton.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    void addPictures([...(fileInput.files ?? [])]);
    fileInput.value = "";
  });

  function showError(message: string | null): void {
    error.textContent = message ?? "";
    error.hidden = message === null;
    actions.resized();
  }

  setTextFromCode(chooseDraft(appDraft, readKept(sessionId)));
  if (input.value !== appDraft) scheduleSave();

  return {
    element,
    setWorking(on) {
      working = on;
      stopButton.hidden = !working;
      setText(sendButton, working ? "Queue" : "Send");
      sendButton.title = working ? "The agent is working: this goes in when its current step ends" : "Send (Enter)";
    },
    draftFromApp(text) {
      // Never over what is being typed here.
      if (text === input.value || pendingSave !== null || busy || Date.now() - lastTyped < TYPING_QUIET_MS) return;
      setTextFromCode(text);
      keep(text, true);
    },
    focus: () => input.focus(),
    showError,
    flush,
    hasUnsaved: () => false,
    dispose() {
      disposed = true;
      flush();
      widthWatch.disconnect();
      for (const picture of pictures) URL.revokeObjectURL(picture.url);
    },
  };
}

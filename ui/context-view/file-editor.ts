/// <reference lib="dom" />
// One open file of a context module: a plain monospace editor with line numbers, saved with Ctrl+S
// or the Save button, deleted with one confirmation. Unsaved changes are never lost silently:
// closing, opening another file or leaving asks first. Selected lines get a small handle that is
// dragged to an agent to deliver exactly those lines (of the saved file, so unsaved text must be
// saved first).
import { el, setClass, setText } from "../lib/dom.ts";
import { api, fileQuery, messageOf } from "../lib/api.ts";
import type { ViewContext } from "./context.ts";
import { deleteFileText, deliveryText, editorLineCount, selectionLines, wireNamesFile } from "./logic.ts";

export type FileEditor = {
  path: string;
  element: HTMLElement;
  dirty(): boolean;
  confirmLeave(): Promise<boolean>;
  /** The file changed or went elsewhere (live event, or the connection came back). */
  changedElsewhere(deleted: boolean): void;
  /** Whether the file is still in the module's list. */
  listed(present: boolean): void;
  dispose(): void;
};

export function createFileEditor(ctx: ViewContext, moduleId: string, path: string, hooks: {
  showError(message: string): void;
  close(): void;
  deleted(): void;
}): FileEditor {
  let saved: string | null = null;
  /** The text of a save on its way: its own live event must not look like a change from elsewhere. */
  let savingText: string | null = null;
  let gone = false;
  let seenListed = false;
  let disposed = false;
  const live = () => !disposed && !ctx.disposed();

  const mark = el("span", { class: "cx-ed-mark", hidden: true }, "Unsaved");
  const save = el("button", { class: "ui-btn", type: "button", "data-test": "save-file", title: "Save (Ctrl+S)" }, "Save");
  const remove = el("button", { class: "ui-btn danger", type: "button", "data-test": "delete-file" }, "Delete");
  const close = el("button", { class: "ui-btn", type: "button", "data-test": "close-file" }, "Close");
  const head = el("div", { class: "cx-ed-head" }, el("span", { class: "cx-ed-path" }, path), mark, el("span", { class: "cx-ed-acts" }, save, remove, close));
  const note = el("div", { class: "cx-ed-note", hidden: true });
  const gutter = el("div", { class: "cx-ed-gutter", "aria-hidden": "true" });
  const area = el("textarea", { class: "cx-ed-text", spellcheck: "false", wrap: "off", "data-test": "file-text", disabled: true });
  const handle = el("div", { class: "cx-ed-handle", hidden: true, "data-test": "lines-handle" });
  const frame = el("div", { class: "cx-ed-frame" }, gutter, area, handle);
  const element = el("div", { class: "cx-editor", "data-path": path }, head, note, frame);
  area.value = "Loading…";

  const isDirty = () => saved !== null && area.value !== saved;

  function showNote(text: string, buttons: HTMLElement[] = []): void {
    note.replaceChildren(el("span", {}, text), ...(buttons.length ? [el("span", { class: "cx-ed-note-acts" }, ...buttons)] : []));
    note.hidden = false;
    ctx.boxesMoved();
  }
  function hideNote(): void {
    if (note.hidden) return;
    note.hidden = true;
    note.replaceChildren();
    ctx.boxesMoved();
  }

  let gutterLines = 0;
  function drawGutter(): void {
    const lines = editorLineCount(area.value);
    if (gutterLines !== lines) {
      gutterLines = lines;
      const numbers: string[] = [];
      for (let i = 1; i <= lines; i++) numbers.push(String(i));
      gutter.textContent = numbers.join("\n");
    }
    gutter.scrollTop = area.scrollTop;
  }
  function changed(): void {
    setClass(mark, "on", isDirty());
    mark.hidden = !isDirty();
    drawGutter();
    drawHandle();
  }

  async function load(): Promise<void> {
    try {
      const { text } = await api<{ text: string }>("GET", `/modules/${moduleId}/file${fileQuery(path)}`);
      if (!live()) return;
      saved = text;
      area.value = text;
      area.disabled = false;
      changed();
      area.focus();
      area.setSelectionRange(0, 0);
    } catch (error) {
      if (!live()) return;
      area.value = "";
      showNote(`This file could not be read: ${messageOf(error)}`);
    }
  }

  async function doSave(): Promise<boolean> {
    if (saved === null) return false;
    const text = area.value;
    save.disabled = true;
    savingText = text;
    try {
      await api("PUT", `/modules/${moduleId}/file${fileQuery(path)}`, { text });
      if (!live()) return true;
      saved = text;
      gone = false;
      hideNote();
      changed();
      ctx.reload();
      return true;
    } catch (error) {
      if (live()) hooks.showError(messageOf(error));
      return false;
    } finally {
      save.disabled = false;
      savingText = null;
    }
  }

  // ---- the line selection and its handle ----
  let lines: { from: number; to: number } | null = null;
  function drawHandle(): void {
    if (saved === null || document.activeElement !== area) {
      if (document.activeElement !== handle) handle.hidden = true;
      return;
    }
    lines = selectionLines(area.value, area.selectionStart, area.selectionEnd);
    if (!lines) { handle.hidden = true; return; }
    const style = getComputedStyle(area);
    const lineHeight = parseFloat(style.lineHeight);
    const top = parseFloat(style.paddingTop) + (lines.from - 1) * lineHeight - area.scrollTop;
    const words = lines.from === lines.to ? `Line ${lines.from}` : `Lines ${lines.from}–${lines.to}`;
    if (isDirty()) {
      setText(handle, `${words} · save first to wire them`);
      handle.classList.add("cx-ed-handle-off");
    } else {
      setText(handle, `${words} ⇢`);
      handle.classList.remove("cx-ed-handle-off");
    }
    handle.title = isDirty() ? "Wires deliver the saved file: save, then drag" : "Drag to an agent to deliver exactly these lines";
    handle.style.top = `${Math.max(0, top)}px`;
    handle.hidden = false;
  }
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !lines || isDirty()) return;
    event.preventDefault();
    ctx.startWire(event, { moduleId, delivers: { kind: "lines", file: path, from: lines.from, to: lines.to } });
  });
  const onSelection = () => { if (document.activeElement === area) drawHandle(); };
  document.addEventListener("selectionchange", onSelection);
  area.addEventListener("blur", () => { setTimeout(() => { if (live() && document.activeElement !== area) handle.hidden = true; }, 150); });

  area.addEventListener("input", changed);
  area.addEventListener("scroll", () => { gutter.scrollTop = area.scrollTop; drawHandle(); });
  area.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void doSave();
    }
  });
  save.addEventListener("click", () => { void doSave(); });
  close.addEventListener("click", async () => { if (await confirmLeave()) hooks.close(); });

  remove.addEventListener("click", () => {
    const named = ctx.data().wires.filter((wire) => wire.from === moduleId && wireNamesFile(wire.delivers, path))
      .map((wire) => `${deliveryText(wire.delivers, null)} → ${ctx.labelOf(wire.to)}`);
    const yes = el("button", { class: "ui-btn danger", type: "button", "data-test": "confirm-delete-file" }, "Delete");
    const no = el("button", { class: "ui-btn", type: "button" }, "Keep");
    showNote(deleteFileText(path, named), [yes, no]);
    no.addEventListener("click", hideNote);
    yes.addEventListener("click", async () => {
      yes.disabled = true;
      try {
        await api("DELETE", `/modules/${moduleId}/file${fileQuery(path)}`);
        if (!live()) return;
        hooks.deleted();
      } catch (error) {
        if (!live()) return;
        yes.disabled = false;
        hooks.showError(messageOf(error));
      }
    });
  });

  // ---- never lose unsaved text silently ----
  let asking: Promise<boolean> | null = null;
  function confirmLeave(): Promise<boolean> {
    if (!isDirty()) return Promise.resolve(true);
    if (asking) return asking;
    asking = new Promise<boolean>((resolve) => {
      const keep = el("button", { class: "ui-btn", type: "button" }, "Keep editing");
      const drop = el("button", { class: "ui-btn danger", type: "button", "data-test": "discard" }, "Discard");
      const store = el("button", { class: "ui-btn primary", type: "button", "data-test": "save-and-go" }, "Save");
      const finish = (answer: boolean) => { asking = null; hideNote(); resolve(answer); };
      showNote(`${path} has unsaved changes.`, [store, drop, keep]);
      element.scrollIntoView({ block: "nearest" });
      store.addEventListener("click", async () => { if (await doSave()) finish(true); });
      drop.addEventListener("click", () => finish(true));
      keep.addEventListener("click", () => { finish(false); area.focus(); });
    });
    return asking;
  }

  async function changedElsewhere(deleted: boolean): Promise<void> {
    if (saved === null) return;
    if (deleted) {
      gone = true;
      showNote("This file was deleted elsewhere. Saving makes it again with the text shown.");
      return;
    }
    let text: string;
    try {
      text = (await api<{ text: string }>("GET", `/modules/${moduleId}/file${fileQuery(path)}`)).text;
    } catch (error) {
      if (live()) showNote(`This file could not be read again: ${messageOf(error)}`);
      return;
    }
    if (!live() || text === saved || text === savingText) return;
    if (!isDirty()) {
      // Nothing of the user's is in the way: show the new text, keeping the place.
      const { selectionStart, selectionEnd, scrollTop } = area;
      saved = text;
      area.value = text;
      area.setSelectionRange(Math.min(selectionStart, text.length), Math.min(selectionEnd, text.length));
      area.scrollTop = scrollTop;
      changed();
      return;
    }
    const take = el("button", { class: "ui-btn", type: "button" }, "Load theirs");
    showNote("This file was changed elsewhere. Saving replaces that change with your text.", [take]);
    take.addEventListener("click", () => {
      saved = text;
      area.value = text;
      hideNote();
      changed();
    });
  }

  void load();
  return {
    path,
    element,
    dirty: isDirty,
    confirmLeave,
    changedElsewhere: (deleted) => { void changedElsewhere(deleted); },
    listed(present) {
      // Only a file seen in the list before can go missing from it (a reading from just before the
      // file was made does not count).
      if (present) seenListed = true;
      else if (seenListed && !gone && saved !== null) void changedElsewhere(true);
    },
    dispose() {
      disposed = true;
      document.removeEventListener("selectionchange", onSelection);
    },
  };
}

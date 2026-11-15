/// <reference lib="dom" />
// The inside of a context module. Closed, it says how many files it holds. Opened (in place: the box
// grows on the canvas), it lists its files, adds one, and opens one in the editor beside the list.
// The box's right edge is where a whole-module wire is dragged from; a file row is dragged to wire
// just that file.
import { el, setClass, setText } from "../lib/dom.ts";
import { api, fileQuery, messageOf } from "../lib/api.ts";
import type { Delivery, ModuleFile } from "../../core/storage/types.ts";
import type { ViewContext } from "./context.ts";
import type { ViewModule } from "./data.ts";
import { isError } from "./data.ts";
import type { BoxBody } from "./module-box.ts";
import { count } from "./logic.ts";
import { createFileEditor } from "./file-editor.ts";
import type { FileEditor } from "./file-editor.ts";

const DRAG_THRESHOLD = 4;

export function createContextBody(ctx: ViewContext, moduleId: string, box: { showError(message: string): void }): BoxBody {
  let isOpen = false;
  let files: ModuleFile[] = [];
  let editor: FileEditor | null = null;

  const toggle = el("button", { class: "cx-hbtn", type: "button", "data-test": "open-module" }, "Open");
  const summary = el("button", { class: "cx-summary", type: "button", title: "Open to see and edit its files" });
  const port = el("div", { class: "cx-port", title: "Drag to an agent to deliver the whole module", "data-test": "module-port" });

  const list = el("ul", { class: "cx-files" });
  const addInput = el("input", { class: "ui-input cx-add-input", type: "text", placeholder: "File name, e.g. notes/plan.md", hidden: true, "data-test": "new-file-name" });
  const addButton = el("button", { class: "cx-add-file", type: "button", "data-test": "add-file" }, "+ File");
  const fileSide = el("div", { class: "cx-file-side" }, el("div", { class: "lbl cx-files-head" }, "Files"), list, addButton, addInput);
  const editorSlot = el("div", { class: "cx-editor-slot" });
  const openPart = el("div", { class: "cx-open-part", hidden: true }, fileSide, editorSlot);
  const element = el("div", { class: "cx-body" }, summary, openPart, port);

  async function setOpen(next: boolean): Promise<void> {
    if (!next && editor && !(await editor.confirmLeave())) return;
    if (!next) closeEditor();
    isOpen = next;
    openPart.hidden = !next;
    summary.hidden = next;
    setText(toggle, next ? "Close" : "Open");
    setClass(element.closest(".cx-box") ?? element, "cx-open", next);
    ctx.boxesMoved();
    if (next) showWhole();
  }
  /** Scrolls the canvas so the grown box is in view. */
  const showWhole = () => requestAnimationFrame(() => (element.closest(".cx-box") ?? element).scrollIntoView({ block: "nearest", inline: "nearest" }));
  toggle.addEventListener("click", () => { void setOpen(!isOpen); });
  summary.addEventListener("click", () => { void setOpen(true); });

  port.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    ctx.startWire(event, { moduleId, delivers: { kind: "whole" } });
  });

  // ---- adding a file ----
  addButton.addEventListener("click", () => {
    addButton.hidden = true;
    addInput.hidden = false;
    addInput.value = "";
    addInput.focus();
    ctx.boxesMoved();
  });
  const stopAdding = () => { addInput.hidden = true; addButton.hidden = false; ctx.boxesMoved(); };
  let adding = false;
  addInput.addEventListener("keydown", async (event) => {
    if (event.key === "Escape") { event.preventDefault(); stopAdding(); return; }
    if (event.key !== "Enter" || adding) return;
    event.preventDefault();
    const path = addInput.value.trim();
    if (path === "") return;
    if (files.some((file) => file.path === path)) {
      box.showError(`There is already a file ${path} in this module.`);
      return;
    }
    adding = true;
    try {
      await api("PUT", `/modules/${moduleId}/file${fileQuery(path)}`, { text: "" });
      if (ctx.disposed()) return;
      files = [...files, { path, size: 0 }].sort((a, b) => a.path.localeCompare(b.path));
      drawRows();
      stopAdding();
      await openFile(path);
      ctx.reload();
    } catch (error) {
      if (!ctx.disposed()) box.showError(messageOf(error));
    } finally {
      adding = false;
    }
  });
  addInput.addEventListener("blur", () => { if (addInput.value.trim() === "" && !adding) stopAdding(); });

  // ---- the file rows (only rows that changed are touched) ----
  const rows = new Map<string, { row: HTMLElement; size: HTMLElement }>();
  function drawRows(): void {
    const seen = new Set<string>();
    files.forEach((file, index) => {
      seen.add(file.path);
      let entry = rows.get(file.path);
      if (!entry) entry = makeRow(file.path);
      setText(entry.size, count(file.size, "byte"));
      setClass(entry.row, "on", editor?.path === file.path);
      if (list.children[index] !== entry.row) list.insertBefore(entry.row, list.children[index] ?? null);
    });
    for (const [path, entry] of rows) {
      if (!seen.has(path)) { entry.row.remove(); rows.delete(path); }
    }
    if (files.length === 0 && !list.querySelector(".cx-files-none")) list.append(el("li", { class: "cx-files-none" }, "No files yet."));
    if (files.length > 0) list.querySelector(".cx-files-none")?.remove();
  }

  function makeRow(path: string): { row: HTMLElement; size: HTMLElement } {
    const size = el("span", { class: "cx-file-size" });
    const row = el("li", { class: "cx-file", "data-path": path, title: "Click to open · drag to an agent to deliver this file" },
      el("span", { class: "cx-file-name" }, path), size, el("span", { class: "cx-file-port" }));
    // A press that moves becomes a wire for this one file; one that does not opens the file.
    row.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const startX = event.clientX;
      const startY = event.clientY;
      const move = (next: PointerEvent) => {
        if (Math.hypot(next.clientX - startX, next.clientY - startY) < DRAG_THRESHOLD) return;
        done();
        ctx.startWire(next, { moduleId, delivers: { kind: "files", files: [path] } });
      };
      const up = () => { done(); void openFile(path); };
      const done = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
      };
      addEventListener("pointermove", move);
      addEventListener("pointerup", up);
    });
    const entry = { row, size };
    rows.set(path, entry);
    return entry;
  }

  // ---- the editor beside the list ----
  async function openFile(path: string): Promise<void> {
    if (editor?.path === path) return;
    if (editor && !(await editor.confirmLeave())) return;
    closeEditor();
    editor = createFileEditor(ctx, moduleId, path, {
      showError: box.showError,
      close: () => { closeEditor(); },
      deleted: () => { closeEditor(); ctx.reload(); },
    });
    editorSlot.replaceChildren(editor.element);
    setClass(element.closest(".cx-box") ?? element, "cx-editing", true);
    drawRows();
    ctx.boxesMoved();
    showWhole();
  }
  function closeEditor(): void {
    editor?.dispose();
    editor = null;
    editorSlot.replaceChildren();
    setClass(element.closest(".cx-box") ?? element, "cx-editing", false);
    drawRows();
    ctx.boxesMoved();
  }

  return {
    element,
    headButtons: [toggle],
    update(module: ViewModule) {
      const listed = ctx.data().files.get(module.id);
      if (isError(listed)) {
        box.showError(`Its files could not be listed: ${listed.error}`);
        setText(summary, "Files could not be listed");
        return;
      }
      files = listed ?? [];
      const total = files.reduce((sum, file) => sum + file.size, 0);
      setText(summary, files.length === 0 ? "No files yet · open to add one" : `${count(files.length, "file")} · ${count(total, "byte")}`);
      drawRows();
      editor?.listed(files.some((file) => file.path === editor?.path));
    },
    unsaved: () => (editor?.dirty() ? [editor.path] : []),
    confirmLeave: async () => (editor ? await editor.confirmLeave() : true),
    dispose: () => editor?.dispose(),
    anchorFor(delivers: Delivery) {
      // A whole-module wire starts where it is dragged from; a file's or lines' wire at its file row while open.
      if (delivers.kind === "whole") return port;
      if (!isOpen) return null;
      const path = delivers.kind === "files" && delivers.files.length === 1 ? delivers.files[0] : delivers.kind === "lines" ? delivers.file : null;
      return path ? rows.get(path)?.row ?? null : null;
    },
    fileChanged(path: string, deleted: boolean) {
      if (editor?.path === path) editor.changedElsewhere(deleted);
    },
    refreshOpen() {
      editor?.changedElsewhere(false);
    },
  };
}

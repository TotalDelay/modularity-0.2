/// <reference lib="dom" />
// The Context logic view's plain rules, kept apart from the drawing so they can be tested in node:
// what a wire's label says, sizes, which lines a selection covers, where wire ends sit, the new order
// after a drag, and what the delete confirmation names.
import type { Delivery, Wire } from "../../core/storage/types.ts";
import type { WireReport } from "../../core/assembly/types.ts";

const numberFormat = new Intl.NumberFormat("en-US");

export function count(n: number, one: string, many = `${one}s`): string {
  return `${numberFormat.format(n)} ${n === 1 ? one : many}`;
}

/** What a wire delivers, in the words of its label: "whole module, 3 files", "rules/basics.md", "plan.md lines 4–9". */
export function deliveryText(delivery: Delivery, fileCount: number | null): string {
  if (delivery.kind === "whole") return fileCount === null ? "whole module" : `whole module, ${count(fileCount, "file")}`;
  if (delivery.kind === "files") return delivery.files.join(", ");
  return delivery.from === delivery.to
    ? `${delivery.file} line ${delivery.from}`
    : `${delivery.file} lines ${delivery.from}–${delivery.to}`;
}

/** A size as the screen shows it: exact characters, estimated tokens marked as such. */
export function sizeText(characters: number, estimatedTokens: number): string {
  return `${count(characters, "char")} · ${count(estimatedTokens, "token")} est.`;
}

/** The size of what one wire delivers, from the assembly report. */
export function wireSize(report: WireReport): { characters: number; estimatedTokens: number } {
  let characters = 0;
  let estimatedTokens = 0;
  for (const piece of report.pieces) {
    characters += piece.characters;
    estimatedTokens += piece.estimatedTokens;
  }
  return { characters, estimatedTokens };
}

/** Where a piece came from, for its thin header: "Notes · plan.md · lines 4–9". */
export function pieceSourceText(moduleLabel: string, path: string, lines: { from: number; to: number } | null): string {
  const range = !lines ? "" : lines.from === lines.to ? `line ${lines.from}` : `lines ${lines.from}–${lines.to}`;
  // A piece that is no file (what a sign-in route adds) has no path.
  return [moduleLabel, path, range].filter((part) => part !== "").join(" · ");
}

/** Where each line starts, counted as the assembly counts lines: "\n" ends a line, "a\n" is one line, "" none. */
export function lineStarts(text: string): number[] {
  if (text === "") return [];
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1 && at + 1 < text.length; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

/** The line (1-based) that holds the character at `offset`. */
function lineAt(starts: number[], offset: number): number {
  let line = 1;
  while (line < starts.length && starts[line]! <= offset) line++;
  return line;
}

/**
 * The lines a text selection covers (1-based, both included), or null when nothing is selected.
 * A selection that ends right at the start of a line (after selecting whole lines) does not take that line.
 */
export function selectionLines(text: string, start: number, end: number): { from: number; to: number } | null {
  if (end < start) [start, end] = [end, start];
  if (start === end) return null;
  const starts = lineStarts(text);
  if (starts.length === 0) return null;
  const from = lineAt(starts, Math.min(start, text.length - 1));
  let last = end - 1;
  if (last < start) last = start;
  const to = lineAt(starts, Math.min(last, text.length - 1));
  return { from, to: Math.max(from, to) };
}

/** Line numbers for the editor's gutter: an editor shows one more (empty) line after a final line ending. */
export function editorLineCount(text: string): number {
  let lines = 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
  return lines;
}

/** Rounds a canvas place to the snap step, never into negative space. */
export function snapPoint(point: { x: number; y: number }, step: number): { x: number; y: number } {
  return { x: Math.max(0, Math.round(point.x / step) * step), y: Math.max(0, Math.round(point.y / step) * step) };
}

/** Where wire end `index` of `total` sits along an edge that starts at `start` and is `length` long. */
export function spreadAlong(index: number, total: number, start: number, length: number): number {
  return start + (length * (index + 1)) / (total + 1);
}

/** A wire's curve from (sx, sy) to (tx, ty) as an SVG path; its label sits at the middle. */
export function wireCurve(sx: number, sy: number, tx: number, ty: number): { d: string; middle: { x: number; y: number } } {
  const bend = Math.max(48, Math.abs(tx - sx) / 2);
  const d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;
  // The curve is symmetric about its middle, so at t = 0.5 it passes the average of its ends.
  return { d, middle: { x: (sx + tx) / 2, y: (sy + ty) / 2 } };
}

/** The ids in their new order after moving the one at `from` to sit before what is now at `to` (to may be the length). */
export function moveInOrder<T>(items: readonly T[], from: number, to: number): T[] {
  const result = [...items];
  const [moved] = result.splice(from, 1);
  if (moved === undefined) return result;
  const at = to > from ? to - 1 : to;
  result.splice(Math.max(0, Math.min(at, result.length)), 0, moved);
  return result;
}

/** Where a dragged group would drop: the number of group middles above the pointer. */
export function dropIndex(middles: readonly number[], y: number): number {
  let index = 0;
  while (index < middles.length && middles[index]! < y) index++;
  return index;
}

/** One line per wire for the delete confirmation: "whole module → Writer". */
export function wireLine(wire: Wire, labelOf: (id: string) => string, fileCount: (id: string) => number | null, ownId: string): string {
  const what = deliveryText(wire.delivers, fileCount(wire.from));
  if (wire.from === ownId) return `${what} → ${labelOf(wire.to)}`;
  return `${labelOf(wire.from)}: ${what} → here`;
}

/** The words of the one confirmation before a module is deleted. */
export function deleteModuleText(label: string, wireLines: readonly string[]): string {
  if (wireLines.length === 0) return `Delete “${label}”? It has no wires.`;
  const which = wireLines.length === 1 ? "Its wire goes with it" : `Its ${wireLines.length} wires go with it`;
  return `Delete “${label}”? ${which}: ${wireLines.join("; ")}.`;
}

/** The words of the confirmation before a file is deleted: which wires lose it. */
export function deleteFileText(path: string, wiresUsingIt: readonly string[]): string {
  if (wiresUsingIt.length === 0) return `Delete ${path}?`;
  const which = wiresUsingIt.length === 1 ? "1 wire delivers it and will show a problem" : `${wiresUsingIt.length} wires deliver it and will show a problem`;
  return `Delete ${path}? ${which}: ${wiresUsingIt.join("; ")}.`;
}

/** True when the wire delivers this file by name (a whole-module wire just loses one of its files). */
export function wireNamesFile(delivery: Delivery, path: string): boolean {
  if (delivery.kind === "files") return delivery.files.includes(path);
  if (delivery.kind === "lines") return delivery.file === path;
  return false;
}

/**
 * Places for wire labels (given as middles with sizes, in order from the top): each keeps its own
 * middle unless it would cover one placed before it; then it slides down just below that one.
 */
export function labelPlaces(labels: readonly { x: number; y: number; width: number; height: number }[], gap: number): { x: number; y: number }[] {
  const placed: { x: number; y: number; width: number; height: number }[] = [];
  for (const label of labels) {
    let y = label.y;
    for (let moved = true, rounds = 0; moved && rounds < labels.length + 1; rounds++) {
      moved = false;
      for (const other of placed) {
        const besides = Math.abs(label.x - other.x) >= (label.width + other.width) / 2 + gap;
        const apart = Math.abs(y - other.y) >= (label.height + other.height) / 2 + gap;
        if (!besides && !apart) {
          y = other.y + (label.height + other.height) / 2 + gap;
          moved = true;
        }
      }
    }
    placed.push({ ...label, y });
  }
  return placed.map(({ x, y }) => ({ x, y }));
}

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deleteFileText, deleteModuleText, labelPlaces, deliveryText, dropIndex, editorLineCount, moveInOrder, pieceSourceText,
  selectionLines, sizeText, snapPoint, spreadAlong, wireCurve, wireLine, wireNamesFile, wireSize,
} from "./logic.ts";
import type { WireReport } from "../../core/assembly/types.ts";
import type { Wire } from "../../core/storage/types.ts";

test("a wire's label says exactly what it delivers", () => {
  assert.equal(deliveryText({ kind: "whole" }, 3), "whole module, 3 files");
  assert.equal(deliveryText({ kind: "whole" }, 1), "whole module, 1 file");
  assert.equal(deliveryText({ kind: "whole" }, null), "whole module");
  assert.equal(deliveryText({ kind: "files", files: ["rules/basics.md"] }, 3), "rules/basics.md");
  assert.equal(deliveryText({ kind: "files", files: ["a.md", "b.md"] }, 3), "a.md, b.md");
  assert.equal(deliveryText({ kind: "lines", file: "plan.md", from: 4, to: 9 }, 3), "plan.md lines 4–9");
  assert.equal(deliveryText({ kind: "lines", file: "plan.md", from: 4, to: 4 }, 3), "plan.md line 4");
});

test("sizes: exact characters, tokens marked as estimated", () => {
  assert.equal(sizeText(1204, 301), "1,204 chars · 301 tokens est.");
  assert.equal(sizeText(1, 1), "1 char · 1 token est.");
  const report = {
    pieces: [
      { index: 0, path: "a", lines: null, characters: 10, estimatedTokens: 3, cachePin: null },
      { index: 1, path: "b", lines: null, characters: 5, estimatedTokens: 2, cachePin: null },
    ],
  } as unknown as WireReport;
  assert.deepEqual(wireSize(report), { characters: 15, estimatedTokens: 5 });
  assert.equal(pieceSourceText("Notes", "plan.md", { from: 4, to: 9 }), "Notes · plan.md · lines 4–9");
  assert.equal(pieceSourceText("Notes", "plan.md", { from: 2, to: 2 }), "Notes · plan.md · line 2");
  assert.equal(pieceSourceText("Notes", "plan.md", null), "Notes · plan.md");
  assert.equal(pieceSourceText("Added by the sign-in route · Route", "", null), "Added by the sign-in route · Route");
});

test("a text selection becomes the lines it covers", () => {
  const text = "one\ntwo\nthree\nfour\n";
  //            0123 4567 890123 45678
  assert.equal(selectionLines(text, 5, 5), null, "a cursor alone selects nothing");
  assert.deepEqual(selectionLines(text, 5, 6), { from: 2, to: 2 }, "inside one line");
  assert.deepEqual(selectionLines(text, 4, 8), { from: 2, to: 2 }, "a whole line, ending at the next line's start");
  assert.deepEqual(selectionLines(text, 4, 14), { from: 2, to: 3 }, "two whole lines");
  assert.deepEqual(selectionLines(text, 2, 10), { from: 1, to: 3 }, "parts of three lines");
  assert.deepEqual(selectionLines(text, 14, 4), { from: 2, to: 3 }, "selected backwards");
  assert.deepEqual(selectionLines(text, 0, text.length), { from: 1, to: 4 }, "everything: four lines, as the assembly counts them");
  assert.deepEqual(selectionLines("a\nb", 2, 3), { from: 2, to: 2 }, "a last line without an ending");
  assert.equal(selectionLines("", 0, 0), null);
  assert.equal(editorLineCount("one\ntwo\n"), 3, "the editor shows the empty line after the last ending");
  assert.equal(editorLineCount(""), 1);
});

test("places on the canvas: snapping, wire ends spread along an edge, the wire's curve", () => {
  assert.deepEqual(snapPoint({ x: 23, y: 9 }, 16), { x: 16, y: 16 });
  assert.deepEqual(snapPoint({ x: -40, y: 7 }, 16), { x: 0, y: 0 });
  assert.equal(spreadAlong(0, 1, 100, 60), 130);
  assert.deepEqual([0, 1, 2].map((i) => spreadAlong(i, 3, 0, 100)), [25, 50, 75]);
  const curve = wireCurve(0, 0, 200, 100);
  assert.equal(curve.d, "M 0 0 C 100 0, 100 100, 200 100");
  assert.deepEqual(curve.middle, { x: 100, y: 50 });
});

test("reordering by dragging a group", () => {
  assert.deepEqual(moveInOrder(["a", "b", "c"], 0, 3), ["b", "c", "a"], "first to the end");
  assert.deepEqual(moveInOrder(["a", "b", "c"], 2, 0), ["c", "a", "b"], "last to the top");
  assert.deepEqual(moveInOrder(["a", "b", "c"], 0, 2), ["b", "a", "c"], "first before the third");
  assert.deepEqual(moveInOrder(["a", "b", "c"], 1, 1), ["a", "b", "c"], "dropped where it was");
  assert.equal(dropIndex([10, 30, 50], 5), 0);
  assert.equal(dropIndex([10, 30, 50], 31), 2);
  assert.equal(dropIndex([10, 30, 50], 99), 3);
});

test("the confirmations name the wires that go or break", () => {
  const wire = (id: string, from: string, to: string, delivers: Wire["delivers"]): Wire => ({ id, from, to, delivers, position: 0 });
  const labels: Record<string, string> = { notes: "Notes", writer: "Writer" };
  const lines = [
    wireLine(wire("w1", "notes", "writer", { kind: "whole" }), (id) => labels[id]!, () => 2, "notes"),
    wireLine(wire("w2", "notes", "writer", { kind: "lines", file: "plan.md", from: 4, to: 9 }), (id) => labels[id]!, () => 2, "notes"),
  ];
  assert.deepEqual(lines, ["whole module, 2 files → Writer", "plan.md lines 4–9 → Writer"]);
  assert.equal(deleteModuleText("Notes", lines), "Delete “Notes”? Its 2 wires go with it: whole module, 2 files → Writer; plan.md lines 4–9 → Writer.");
  assert.equal(deleteModuleText("Notes", []), "Delete “Notes”? It has no wires.");
  assert.equal(wireLine(wire("w3", "notes", "writer", { kind: "whole" }), (id) => labels[id]!, () => 2, "writer"), "Notes: whole module, 2 files → here");
  assert.equal(deleteFileText("plan.md", ["plan.md lines 4–9 → Writer"]), "Delete plan.md? 1 wire delivers it and will show a problem: plan.md lines 4–9 → Writer.");
  assert.equal(deleteFileText("plan.md", []), "Delete plan.md?");
  assert.equal(wireNamesFile({ kind: "files", files: ["plan.md"] }, "plan.md"), true);
  assert.equal(wireNamesFile({ kind: "lines", file: "plan.md", from: 1, to: 2 }, "plan.md"), true);
  assert.equal(wireNamesFile({ kind: "whole" }, "plan.md"), false);
});

test("wire labels never cover each other", () => {
  const box = { width: 100, height: 30 };
  // Two labels on almost the same spot: the second slides below the first.
  assert.deepEqual(labelPlaces([{ x: 0, y: 0, ...box }, { x: 10, y: 5, ...box }], 4), [{ x: 0, y: 0 }, { x: 10, y: 34 }]);
  // Side by side, far enough apart: both stay.
  assert.deepEqual(labelPlaces([{ x: 0, y: 0, ...box }, { x: 200, y: 0, ...box }], 4), [{ x: 0, y: 0 }, { x: 200, y: 0 }]);
  // A third one that would land on the moved second goes below that one too.
  assert.deepEqual(labelPlaces([{ x: 0, y: 0, ...box }, { x: 0, y: 2, ...box }, { x: 0, y: 30, ...box }], 4).map((p) => p.y), [0, 34, 68]);
});

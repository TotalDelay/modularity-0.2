import { test } from "node:test";
import assert from "node:assert/strict";
import { countLines, cutLines } from "./lines.ts";

test("lines are counted by their \\n endings; a last line without one still counts", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\n\n"), 2);
  assert.equal(countLines("\n"), 1);
  assert.equal(countLines("a\r\nb\r\n"), 2);
  assert.equal(countLines("a\rb"), 1);
});

test("a cut keeps every line's own ending, \\r\\n included", () => {
  assert.deepEqual(cutLines("a\nb\nc\n", 2, 3), { text: "b\nc\n", from: 2, to: 3, lineCount: 3 });
  assert.deepEqual(cutLines("a\nb\nc", 3, 3), { text: "c", from: 3, to: 3, lineCount: 3 });
  assert.deepEqual(cutLines("a\r\nb\r\nc\r\n", 1, 2), { text: "a\r\nb\r\n", from: 1, to: 2, lineCount: 3 });
  assert.deepEqual(cutLines("a\n\nc\n", 2, 2), { text: "\n", from: 2, to: 2, lineCount: 3 });
});

test("all lines put together give back the whole text", () => {
  for (const text of ["a\nb\nc\n", "a\nb\nc", "x\r\ny\r\n", "\n\n\n", "one", " \t\n  \n"]) {
    assert.equal(cutLines(text, 1, countLines(text)).text, text);
    let joined = "";
    for (let line = 1; line <= countLines(text); line++) joined += cutLines(text, line, line).text;
    assert.equal(joined, text);
  }
});

test("a range past the end gives the lines that exist, or nothing", () => {
  assert.deepEqual(cutLines("a\nb\n", 2, 9), { text: "b\n", from: 2, to: 2, lineCount: 2 });
  assert.deepEqual(cutLines("a\nb\n", 3, 4), { text: "", from: 3, to: 2, lineCount: 2 });
  assert.deepEqual(cutLines("", 1, 1), { text: "", from: 1, to: 0, lineCount: 0 });
});

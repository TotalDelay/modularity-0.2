import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, parseMarkdown } from "./markdown.ts";

test("blocks: paragraphs, headings, lists, quotes, code, rules", () => {
  const blocks = parseMarkdown("# Title\n\nOne line\nnext line\n\n- a\n- b\n  more of b\n\n3. three\n4. four\n\n> said\n\n```ts\nconst x = 1;\n\nx;\n```\n\n---\nend");
  assert.deepEqual(blocks, [
    { kind: "heading", level: 1, text: "Title" },
    { kind: "paragraph", lines: ["One line", "next line"] },
    { kind: "list", ordered: false, start: 1, items: ["a", "b\nmore of b"] },
    { kind: "list", ordered: true, start: 3, items: ["three", "four"] },
    { kind: "quote", lines: ["said"] },
    { kind: "code", language: "ts", text: "const x = 1;\n\nx;" },
    { kind: "rule" },
    { kind: "paragraph", lines: ["end"] },
  ]);
});

test("a code block still streaming in (no closing fence) shows what came", () => {
  assert.deepEqual(parseMarkdown("```\nhalf"), [{ kind: "code", language: "", text: "half" }]);
});

test("inline: code, bold, italic, links; HTML stays text", () => {
  assert.deepEqual(parseInline("a `b` **c** *d* [e](https://x.org) <b>"), [
    { kind: "text", text: "a " }, { kind: "code", text: "b" }, { kind: "text", text: " " },
    { kind: "bold", children: [{ kind: "text", text: "c" }] }, { kind: "text", text: " " },
    { kind: "italic", children: [{ kind: "text", text: "d" }] }, { kind: "text", text: " " },
    { kind: "link", text: "e", href: "https://x.org" }, { kind: "text", text: " <b>" },
  ]);
  assert.deepEqual(parseInline("2 * 3 * 4"), [{ kind: "text", text: "2 * 3 * 4" }]);
});

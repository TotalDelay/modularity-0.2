/// <reference lib="dom" />
// A small reader for the Markdown agents write: paragraphs, headings, lists, quotes, code blocks, and
// inline code, bold, italic and links. Text always goes in as text, never as HTML. The parsing is plain
// data (tested in node); markdownElement() turns it into elements.
import { el } from "./dom.ts";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "bold"; children: Inline[] }
  | { kind: "italic"; children: Inline[] }
  | { kind: "link"; text: string; href: string };

export type MdBlock =
  | { kind: "paragraph"; lines: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "code"; language: string; text: string }
  | { kind: "rule" };

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

export function parseMarkdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[1]}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence (or the end while it still streams in)
      blocks.push({ kind: "code", language: fence[2] ?? "", text: body.join("\n") });
      continue;
    }
    if (line.trim() === "") { i++; continue; }
    if (RULE.test(line)) { blocks.push({ kind: "rule" }); i++; continue; }
    const heading = HEADING.exec(line);
    if (heading) { blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! }); i++; continue; }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) quoted.push(QUOTE.exec(lines[i++]!)![1]!);
      blocks.push({ kind: "quote", lines: quoted });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = !bullet;
      const pattern = ordered ? NUMBERED : BULLET;
      const items: string[] = [];
      while (i < lines.length) {
        const item = pattern.exec(lines[i]!);
        if (item) { items.push(item[ordered ? 2 : 1]!); i++; continue; }
        // A following indented line belongs to the item before it.
        if (items.length > 0 && /^\s{2,}\S/.test(lines[i]!)) { items[items.length - 1] += `\n${lines[i]!.trim()}`; i++; continue; }
        break;
      }
      blocks.push({ kind: "list", ordered, start: numbered ? Number(numbered[1]) : 1, items });
      continue;
    }
    const paragraph: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== "" && !FENCE.test(lines[i]!) && !HEADING.test(lines[i]!) &&
      !QUOTE.test(lines[i]!) && !BULLET.test(lines[i]!) && !NUMBERED.test(lines[i]!) && !RULE.test(lines[i]!)) {
      paragraph.push(lines[i++]!);
    }
    blocks.push({ kind: "paragraph", lines: paragraph });
  }
  return blocks;
}

const INLINE = /`([^`\n]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest !== "") {
    const found = INLINE.exec(rest);
    if (!found) { out.push({ kind: "text", text: rest }); break; }
    if (found.index > 0) out.push({ kind: "text", text: rest.slice(0, found.index) });
    if (found[1] !== undefined) out.push({ kind: "code", text: found[1] });
    else if (found[2] !== undefined || found[3] !== undefined) out.push({ kind: "bold", children: parseInline(found[2] ?? found[3]!) });
    else if (found[4] !== undefined) out.push({ kind: "italic", children: parseInline(found[4]) });
    else out.push({ kind: "link", text: found[5]!, href: found[6]! });
    rest = rest.slice(found.index + found[0].length);
  }
  return out;
}

function inlineNodes(parts: Inline[]): Node[] {
  return parts.map((part) => {
    switch (part.kind) {
      case "text": return document.createTextNode(part.text);
      case "code": return el("code", {}, part.text);
      case "bold": return el("b", {}, ...inlineNodes(part.children));
      case "italic": return el("i", {}, ...inlineNodes(part.children));
      case "link": return el("a", { href: part.href, target: "_blank", rel: "noopener noreferrer" }, part.text);
    }
  });
}

/** Lines joined with line breaks (agents mean their line ends). */
function linesNodes(lines: string[]): Node[] {
  const nodes: Node[] = [];
  lines.forEach((line, index) => {
    if (index > 0) nodes.push(el("br"));
    nodes.push(...inlineNodes(parseInline(line)));
  });
  return nodes;
}

/** The text as elements, inside one element of the given class. */
export function markdownElement(text: string, className: string): HTMLElement {
  const root = el("div", { class: className });
  for (const block of parseMarkdown(text)) {
    switch (block.kind) {
      case "paragraph": root.append(el("p", {}, ...linesNodes(block.lines))); break;
      case "heading": root.append(el(`h${Math.min(6, block.level + 1)}` as "h2", {}, ...inlineNodes(parseInline(block.text)))); break;
      case "quote": root.append(el("blockquote", {}, ...linesNodes(block.lines))); break;
      case "rule": root.append(el("hr")); break;
      case "code": {
        const pre = el("pre", {}, el("code", {}, block.text));
        root.append(el("div", { class: "md-code" }, block.language ? el("div", { class: "md-lang" }, block.language) : null, pre));
        break;
      }
      case "list": {
        const list = block.ordered ? el("ol", block.start !== 1 ? { start: block.start } : {}) : el("ul");
        for (const item of block.items) list.append(el("li", {}, ...linesNodes(item.split("\n"))));
        root.append(list);
        break;
      }
    }
  }
  return root;
}

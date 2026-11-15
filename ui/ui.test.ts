// Every page file must survive the server's type stripping (no enum, namespace and the like),
// and every file a page file imports must exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypes } from "../server/static.ts";

const UI = path.dirname(fileURLToPath(import.meta.url));

function pageFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    // ui/testing/ holds node scripts that drive a test browser; they are not page code.
    if (entry.isDirectory()) return entry.name === "testing" ? [] : pageFiles(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });
}

test("every page file strips to JavaScript and its imports exist", () => {
  const files = pageFiles(UI);
  assert.ok(files.length > 0);
  for (const file of files) {
    const code = stripTypes(fs.readFileSync(file, "utf8"), path.relative(UI, file));
    for (const [, target] of code.matchAll(/^\s*import\s[^"']*["']([^"']+)["']/gm)) {
      assert.ok(target!.startsWith("./") || target!.startsWith("../"), `${file}: only relative imports in the page (${target})`);
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target!)), `${file} imports ${target}, which does not exist`);
    }
  }
});

test("the page's index names files that exist", () => {
  const html = fs.readFileSync(path.join(UI, "index.html"), "utf8");
  const targets = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(targets.includes("main.ts"));
  for (const target of targets) assert.ok(fs.existsSync(path.join(UI, target)), `index.html names ${target}, which does not exist`);
});

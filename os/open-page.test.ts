// Uses a stand-in xdg-open first in PATH, so no real browser opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openPage } from "./open-page.ts";

function fakeLauncher(script: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-page-"));
  fs.writeFileSync(path.join(dir, "xdg-open"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return dir;
}

test("openPage hands the address to xdg-open", { skip: process.platform !== "linux" }, async () => {
  const dir = fakeLauncher(`echo "$1" > "$(dirname "$0")/opened"`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    await openPage("http://127.0.0.1:4999/");
    assert.equal(fs.readFileSync(path.join(dir, "opened"), "utf8").trim(), "http://127.0.0.1:4999/");
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openPage reports a failing launcher", { skip: process.platform !== "linux" }, async () => {
  const dir = fakeLauncher(`echo "no browser here" >&2; exit 3`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    await assert.rejects(openPage("http://127.0.0.1:4999/"), /exit code 3.*no browser here/);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

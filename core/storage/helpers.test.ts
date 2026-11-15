import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idKindOf, isId, newId } from "./ids.ts";
import { folderNameFrom, uniqueFolderName } from "./folder-names.ts";
import { readFormatFile, writeFileAtomic, writeFormatFile } from "./format-file.ts";
import { checkFilePath } from "./file-paths.ts";
import { readTextFile, writeTextFile, listFiles, deleteFile } from "./module-files.ts";
import { StorageError } from "./errors.ts";

async function tempFolder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-storage-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function code(expected: StorageError["code"]) {
  return (error: unknown) => error instanceof StorageError && error.code === expected;
}

test("ids carry their kind and are random", () => {
  const ids = new Set(Array.from({ length: 1000 }, () => newId("module")));
  assert.equal(ids.size, 1000);
  for (const id of ids) {
    assert.match(id, /^mod_[0-9a-z]{12}$/);
    assert.ok(isId(id, "module"));
    assert.ok(!isId(id, "environment"));
  }
  assert.equal(idKindOf(newId("environment")), "environment");
  assert.equal(idKindOf(newId("wire")), "wire");
  assert.equal(idKindOf("mod_short"), undefined);
});

test("folder names are readable and unique without case", () => {
  assert.equal(folderNameFrom("Rules you always follow", "module"), "rules-you-always-follow");
  assert.equal(folderNameFrom("  Čvorović's notes: đak!  ", "module"), "cvorovic-s-notes-dak");
  assert.equal(folderNameFrom("日本語", "module"), "module");
  assert.equal(folderNameFrom("CON", "module"), "con-module");
  assert.ok(folderNameFrom("x".repeat(300), "module").length <= 60);
  assert.equal(uniqueFolderName("notes", new Set(["notes", "notes-2"])), "notes-3");
  assert.equal(uniqueFolderName("Notes", new Set(["notes"])), "Notes-2");
  assert.equal(uniqueFolderName("notes", new Set()), "notes");
});

test("format files: format first, newer format refused, broken files named", async (t) => {
  const folder = await tempFolder(t);
  const path = join(folder, "thing.json");
  await writeFormatFile(path, 1, { name: "A" });
  assert.equal(await readFile(path, "utf8"), '{\n  "format": 1,\n  "name": "A"\n}\n');
  assert.deepEqual(await readFormatFile(path, "The thing file", 1), { format: 1, name: "A" });

  await writeFile(path, JSON.stringify({ format: 2, name: "A" }));
  await assert.rejects(readFormatFile(path, "The thing file", 1), (error: unknown) =>
    code("too-new")(error) && /format 2/.test((error as Error).message) && /was not read/.test((error as Error).message));

  await writeFile(path, JSON.stringify({ name: "A" }));
  await assert.rejects(readFormatFile(path, "The thing file", 1), code("unreadable"));
  await writeFile(path, "{ not json");
  await assert.rejects(readFormatFile(path, "The thing file", 1), code("unreadable"));
  await assert.rejects(readFormatFile(join(folder, "none.json"), "The thing file", 1), code("not-found"));
});

test("atomic write replaces the file and leaves no temporary file", async (t) => {
  const folder = await tempFolder(t);
  const path = join(folder, "a.txt");
  await writeFileAtomic(path, "one");
  await writeFileAtomic(path, "two");
  assert.equal(await readFile(path, "utf8"), "two");
  assert.deepEqual(await readdir(folder), ["a.txt"]);
  // A write that fails (no such folder) throws and leaves nothing behind.
  await assert.rejects(writeFileAtomic(join(folder, "missing", "b.txt"), "x"));
  assert.deepEqual(await readdir(folder), ["a.txt"]);
});

test("file paths that could escape are refused", () => {
  for (const ok of ["a.md", "notes/b.md", "x y/ž.txt"]) assert.equal(checkFilePath(ok), ok);
  for (const bad of ["", "/etc/passwd", "../x", "a/../../x", "a//b", "./a", "a\\b", "C:x", ".hidden", "a/.git/x", "a\u0000b", 5]) {
    assert.throws(() => checkFilePath(bad), code("invalid"), String(bad));
  }
});

test("module files stay inside their folder, also through links", async (t) => {
  const folder = await tempFolder(t);
  const root = join(folder, "files");
  const outside = join(folder, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "secret");
  await symlink(outside, join(root, "link"));
  await symlink(join(outside, "secret.txt"), join(root, "file-link.txt"));

  await assert.rejects(readTextFile(root, "link/secret.txt"), code("invalid"));
  await assert.rejects(readTextFile(root, "file-link.txt"), code("invalid"));
  await assert.rejects(writeTextFile(root, "link/new.txt", "x"), code("invalid"));
  await assert.rejects(writeTextFile(root, "file-link.txt", "x"), code("invalid"));
  await assert.rejects(deleteFile(root, "link/secret.txt"), code("invalid"));
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "secret");
  assert.deepEqual(await readdir(outside), ["secret.txt"]);

  await writeTextFile(root, "deep/er/a.md", "hello");
  assert.equal(await readTextFile(root, "deep/er/a.md"), "hello");
  assert.deepEqual(await listFiles(root), [{ path: "deep/er/a.md", size: 5 }]);
  await assert.rejects(readTextFile(root, "deep"), code("invalid"));
  await assert.rejects(readTextFile(root, "none.md"), code("not-found"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.ts";
import { StorageError } from "./errors.ts";
import { PLACE, checkPositions, layoutPath, placeModules, readLayout, readStoredPositions, writeLayout } from "./layout.ts";

async function tempFolder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-layout-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function code(expected: StorageError["code"]) {
  return (error: unknown) => error instanceof StorageError && error.code === expected;
}

const A = "mod_aaaaaaaaaaaa";
const B = "mod_bbbbbbbbbbbb";
const C = "mod_cccccccccccc";

test("placeModules: stored places are kept, the others get free places that do not overlap", () => {
  const first = { x: PLACE.left, y: PLACE.top };
  const placed = placeModules({ [A]: first }, [A, B, C]);
  assert.deepEqual(placed[A], first);
  // B cannot take the first slot (A is there), so it gets the second; C the third.
  assert.deepEqual(placed[B], { x: PLACE.left + PLACE.stepX, y: PLACE.top });
  assert.deepEqual(placed[C], { x: PLACE.left + 2 * PLACE.stepX, y: PLACE.top });
  // Ids not asked for are left out.
  assert.deepEqual(Object.keys(placeModules({ [A]: first, [B]: first }, [B])), [B]);
  // A full row wraps to the next.
  const many = Array.from({ length: PLACE.columns + 1 }, (_, i) => `mod_${String(i).padStart(12, "0")}`);
  const grid = placeModules({}, many);
  assert.deepEqual(grid[many[PLACE.columns]!], { x: PLACE.left, y: PLACE.top + PLACE.stepY });
});

test("checkPositions: only module ids with finite numbers in reach; numbers are rounded", () => {
  assert.deepEqual(checkPositions({ [A]: { x: 10.4, y: -3.6 } }, "P"), { [A]: { x: 10, y: -4 } });
  assert.throws(() => checkPositions([], "P"), code("invalid"));
  assert.throws(() => checkPositions({ "env_aaaaaaaaaaaa": { x: 1, y: 1 } }, "P"), code("invalid"));
  assert.throws(() => checkPositions({ [A]: { x: 1 } }, "P"), code("invalid"));
  assert.throws(() => checkPositions({ [A]: { x: 1, y: Infinity } }, "P"), code("invalid"));
  assert.throws(() => checkPositions({ [A]: { x: 1, y: 2, z: 3 } }, "P"), code("invalid"));
  assert.throws(() => checkPositions({ [A]: { x: 1e9, y: 2 } }, "P"), code("invalid"));
});

test("read and write a layout: format number, merge, unknown ids ignored, missing ones placed", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const environment = await store.createEnvironment({ name: "Work" });
  const notes = await store.createModule(environment.id, { kind: "context", label: "Notes" });
  const writer = await store.createModule(environment.id, { kind: "agent", label: "Writer", settings: { provider: "", model: "", effort: "" } });
  const ids = [notes.id, writer.id];

  // No file yet: every module gets a free place, nothing is written.
  const fresh = await readLayout(data, environment, "context", ids);
  assert.deepEqual(Object.keys(fresh).sort(), [...ids].sort());
  await assert.rejects(readFile(layoutPath(data, environment, "context"), "utf8"), /ENOENT/);

  const written = await writeLayout(data, environment, "context", ids, { [notes.id]: { x: 500, y: 600 } });
  assert.deepEqual(written[notes.id], { x: 500, y: 600 });
  assert.ok(written[writer.id], "the module without a stored place still gets one");
  const file = JSON.parse(await readFile(layoutPath(data, environment, "context"), "utf8"));
  assert.deepEqual(file, { format: 1, positions: { [notes.id]: { x: 500, y: 600 } } });

  // A second write keeps the first module's place.
  await writeLayout(data, environment, "context", ids, { [writer.id]: { x: 900, y: 600 } });
  assert.deepEqual(await readStoredPositions(data, environment, "context"), {
    [notes.id]: { x: 500, y: 600 }, [writer.id]: { x: 900, y: 600 },
  });

  // A module not in the environment is refused; one stored but gone is ignored on reading and dropped on writing.
  await assert.rejects(writeLayout(data, environment, "context", ids, { [A]: { x: 1, y: 1 } }), code("not-found"));
  await store.deleteModule(writer.id);
  const afterDelete = await readLayout(data, environment, "context", [notes.id]);
  assert.deepEqual(afterDelete, { [notes.id]: { x: 500, y: 600 } });
  await writeLayout(data, environment, "context", [notes.id], { [notes.id]: { x: 64, y: 64 } });
  assert.deepEqual(await readStoredPositions(data, environment, "context"), { [notes.id]: { x: 64, y: 64 } });
});

test("a layout file of a newer format or a broken shape is refused, not read", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const environment = await store.createEnvironment({ name: "Work" });
  const path = layoutPath(data, environment, "context");
  await writeFile(path, JSON.stringify({ format: 2, positions: {} }));
  await assert.rejects(readLayout(data, environment, "context", []), code("too-new"));
  await writeFile(path, JSON.stringify({ format: 1, positions: { [A]: "here" } }));
  await assert.rejects(readLayout(data, environment, "context", []), code("unreadable"));
});

test("writing into an environment whose folder moved meanwhile says so (not-found)", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const before = await store.createEnvironment({ name: "Work" });
  const notes = await store.createModule(before.id, { kind: "context", label: "Notes" });
  await store.renameEnvironment(before.id, "Other name");
  await assert.rejects(writeLayout(data, before, "context", [notes.id], { [notes.id]: { x: 1, y: 1 } }), code("not-found"));
  const after = await store.loadEnvironment(before.id);
  await writeLayout(data, after, "context", [notes.id], { [notes.id]: { x: 1, y: 1 } });
  assert.deepEqual(await readStoredPositions(data, after, "context"), { [notes.id]: { x: 1, y: 1 } });
});

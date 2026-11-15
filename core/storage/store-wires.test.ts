import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.ts";
import type { Store } from "./store.ts";
import { StorageError } from "./errors.ts";
import { newId } from "./ids.ts";

async function tempFolder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-wires-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function code(expected: StorageError["code"]) {
  return (error: unknown) => error instanceof StorageError && error.code === expected;
}

async function setUp(store: Store) {
  const env = await store.createEnvironment({ name: "Lab" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: { provider: "fake", model: "m", effort: "low" } });
  const rules = await store.createModule(env.id, { kind: "context", label: "Rules" });
  const notes = await store.createModule(env.id, { kind: "context", label: "Notes" });
  await store.writeModuleFile(rules.id, "one.md", "a\nb\nc\n");
  await store.writeModuleFile(rules.id, "two.md", "two");
  return { env, agent, rules, notes };
}

test("wires deliver the whole module, named files or a line range, in order", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const { env, agent, rules, notes } = await setUp(store);

  const whole = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" } });
  const files = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "files", files: ["two.md", "one.md"] } });
  const lines = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "lines", file: "one.md", from: 2, to: 3 }, position: 0 });
  assert.match(whole.id, /^wire_/);
  assert.equal(lines.position, 0);

  const into = await store.listWiresTo(env.id, agent.id);
  assert.deepEqual(into.map((w) => w.id), [lines.id, whole.id, files.id]);
  assert.deepEqual(into.map((w) => w.position), [0, 1, 2]);
  assert.deepEqual(into[2]?.delivers, { kind: "files", files: ["two.md", "one.md"] });
  assert.deepEqual(await store.listWiresTo(env.id, notes.id), []);

  const stored = JSON.parse(await readFile(join(data, "environments", "lab", "wires.json"), "utf8"));
  assert.equal(stored.format, 1);
  assert.deepEqual(stored.wires.find((w: { id: string }) => w.id === lines.id),
    { id: lines.id, from: rules.id, to: agent.id, delivers: { kind: "lines", file: "one.md", from: 2, to: 3 }, position: 0 });

  assert.deepEqual((await store.moveWire(files.id, 0)).map((w) => w.id), [files.id, lines.id, whole.id]);
  assert.deepEqual((await store.reorderWires(env.id, agent.id, [whole.id, files.id, lines.id])).map((w) => w.id), [whole.id, files.id, lines.id]);
  await store.removeWire(files.id);
  const left = await store.listWiresTo(env.id, agent.id);
  assert.deepEqual(left.map((w) => [w.id, w.position]), [[whole.id, 0], [lines.id, 1]]);
  assert.equal((await store.listWires(env.id)).length, 2);
  await assert.rejects(store.removeWire(files.id), code("not-found"));
});

test("wires that are wrong are refused with a reason", async (t) => {
  const store = await openStore(await tempFolder(t));
  const { env, agent, rules } = await setUp(store);
  const add = (delivers: unknown, from = rules.id, to = agent.id, position?: number) =>
    store.addWire(env.id, { from, to, delivers: delivers as never, position });

  await assert.rejects(add({ kind: "whole" }, agent.id, agent.id), code("invalid"));
  await assert.rejects(add({ kind: "files", files: [] }), code("invalid"));
  await assert.rejects(add({ kind: "files", files: ["missing.md"] }), (e: unknown) => code("invalid")(e) && /no file "missing.md"/.test((e as Error).message));
  await assert.rejects(add({ kind: "files", files: ["../module.json"] }), code("invalid"));
  await assert.rejects(add({ kind: "files", files: ["one.md", "one.md"] }), code("invalid"));
  await assert.rejects(add({ kind: "lines", file: "one.md", from: 3, to: 2 }), code("invalid"));
  await assert.rejects(add({ kind: "lines", file: "one.md", from: 0, to: 2 }), code("invalid"));
  await assert.rejects(add({ kind: "whole", note: "be nice" }), code("invalid"));
  await assert.rejects(add({ kind: "summary" }), code("invalid"));
  await assert.rejects(add({ kind: "whole" }, rules.id, newId("module")), code("not-found"));
  await assert.rejects(add({ kind: "whole" }, rules.id, agent.id, 5), code("invalid"));

  await add({ kind: "whole" });
  await assert.rejects(add({ kind: "whole" }), code("conflict"));

  const other = await store.createEnvironment({ name: "Other" });
  const elsewhere = await store.createModule(other.id, { kind: "context", label: "Elsewhere" });
  await assert.rejects(add({ kind: "whole" }, elsewhere.id, agent.id), code("invalid"));
  await assert.rejects(store.reorderWires(env.id, agent.id, []), code("invalid"));
  await assert.rejects(store.moveWire(newId("wire"), 0), code("not-found"));
  assert.equal((await store.listWires(env.id)).length, 1);
});

test("renaming folders, also by hand on disk, never breaks a wire", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const { env, agent, rules } = await setUp(store);
  const wire = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "files", files: ["one.md"] } });

  await store.renameModule(rules.id, "House rules");
  await store.renameEnvironment(env.id, "Laboratory");
  assert.deepEqual((await store.listWiresTo(env.id, agent.id)).map((w) => w.id), [wire.id]);

  // By hand: rename both an environment folder and a module folder while the store is open.
  const environments = join(data, "environments");
  await rename(join(environments, "laboratory"), join(environments, "my-lab"));
  await rename(join(environments, "my-lab", "modules", "house-rules"), join(environments, "my-lab", "modules", "renamed-by-hand"));

  // The open store finds things again without being told.
  const loaded = await store.loadModule(rules.id);
  assert.equal(loaded.folder, "renamed-by-hand");
  assert.equal(loaded.label, "House rules");
  assert.equal(await store.readModuleFile(rules.id, "one.md"), "a\nb\nc\n");
  assert.deepEqual((await store.listWiresTo(env.id, agent.id)).map((w) => w.id), [wire.id]);
  assert.equal((await store.loadEnvironment(env.id)).folder, "my-lab");

  // And an explicit reindex, or a store opened fresh, agrees, with nothing wrong found.
  assert.deepEqual(await store.reindex(), []);
  const fresh = await openStore(data);
  assert.deepEqual(fresh.problems(), []);
  assert.equal((await fresh.loadModule(rules.id)).folder, "renamed-by-hand");
  const [found] = await fresh.listWiresTo(env.id, agent.id);
  assert.deepEqual(found, wire);
  await fresh.moveWire(wire.id, 0);
  await fresh.removeWire(wire.id);
  assert.deepEqual(await fresh.listWires(env.id), []);
});

test("deleting a module or environment removes the wires that touch it", async (t) => {
  const store = await openStore(await tempFolder(t));
  const { env, agent, rules, notes } = await setUp(store);
  const a = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" } });
  const b = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" } });
  await store.addWire(env.id, { from: notes.id, to: rules.id, delivers: { kind: "whole" } });

  await store.deleteModule(rules.id);
  const left = await store.listWires(env.id);
  assert.deepEqual(left.map((w) => [w.id, w.position]), [[b.id, 0]]);
  await assert.rejects(store.removeWire(a.id), code("not-found"));

  await store.deleteEnvironment(env.id);
  await assert.rejects(store.removeWire(b.id), code("not-found"));
  await assert.rejects(store.loadModule(agent.id), code("not-found"));
});

test("the index reports a copied module (same id twice) and wires to missing modules", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const { env, agent, rules } = await setUp(store);
  await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" } });
  const modules = join(data, "environments", "lab", "modules");
  await cp(join(modules, "rules"), join(modules, "rules-copy"), { recursive: true });

  const problems = await store.reindex();
  assert.equal(problems.length, 1);
  assert.match(problems[0]?.message ?? "", /same id/);
  assert.equal((await store.loadModule(rules.id)).folder, "rules");

  await rm(join(modules, "rules-copy"), { recursive: true });
  await rm(join(modules, "agent"), { recursive: true });
  const after = await store.reindex();
  assert.equal(after.length, 1);
  assert.match(after[0]?.message ?? "", new RegExp(`names the module ${agent.id}, which was not found`));
});

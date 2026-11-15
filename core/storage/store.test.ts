import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.ts";
import { StorageError } from "./errors.ts";
import type { AgentSettings } from "./types.ts";

async function tempFolder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-store-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function code(expected: StorageError["code"]) {
  return (error: unknown) => error instanceof StorageError && error.code === expected;
}

const agentSettings: AgentSettings = { provider: "fake", model: "fake-model", effort: "low" };

test("environments: create, list, load, rename, describe, delete", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  assert.deepEqual(await store.listEnvironments(), []);

  const work = await store.createEnvironment({ name: "Work things", description: "Daily work" });
  assert.match(work.id, /^env_/);
  assert.equal(work.folder, "work-things");
  const twin = await store.createEnvironment({ name: "work things" });
  assert.equal(twin.folder, "work-things-2");
  assert.equal(twin.description, "");

  const file = JSON.parse(await readFile(join(data, "environments", "work-things", "environment.json"), "utf8"));
  assert.deepEqual(file, { format: 1, id: work.id, name: "Work things", description: "Daily work" });
  assert.deepEqual(JSON.parse(await readFile(join(data, "environments", "work-things", "wires.json"), "utf8")), { format: 1, wires: [] });
  assert.deepEqual(await readdir(join(data, "environments", "work-things")), ["environment.json", "modules", "wires.json"]);

  assert.deepEqual((await store.listEnvironments()).map((e) => e.id).sort(), [work.id, twin.id].sort());
  assert.deepEqual(await store.loadEnvironment(work.id), work);

  const renamed = await store.renameEnvironment(work.id, "Home");
  assert.equal(renamed.folder, "home");
  assert.equal(renamed.description, "Daily work");
  assert.deepEqual(await readdir(join(data, "environments")), ["home", "work-things-2"]);
  assert.equal((await store.setEnvironmentDescription(work.id, "New text")).description, "New text");

  // A fresh store reads the same from disk.
  const again = await openStore(data);
  assert.deepEqual(await again.loadEnvironment(work.id), { ...renamed, description: "New text" });

  await store.deleteEnvironment(work.id);
  await assert.rejects(store.loadEnvironment(work.id), code("not-found"));
  assert.deepEqual(await readdir(join(data, "environments")), ["work-things-2"]);

  await assert.rejects(store.createEnvironment({ name: "  " }), code("invalid"));
  await assert.rejects(store.createEnvironment({ name: "two\nlines" }), code("invalid"));
  await assert.rejects(store.loadEnvironment("nonsense"), code("invalid"));
});

test("modules: create, load, rename (folder follows, id stays), settings, delete", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const env = await store.createEnvironment({ name: "Lab" });

  const agent = await store.createModule(env.id, { kind: "agent", label: "Coder", settings: agentSettings });
  assert.match(agent.id, /^mod_/);
  assert.deepEqual(agent, { id: agent.id, kind: "agent", label: "Coder", settings: agentSettings, environmentId: env.id, folder: "coder" });
  const rules = await store.createModule(env.id, { kind: "context", label: "Rules you always follow" });
  assert.equal(rules.folder, "rules-you-always-follow");
  const second = await store.createModule(env.id, { kind: "context", label: "Coder" });
  assert.equal(second.folder, "coder-2");

  const folder = join(data, "environments", "lab", "modules", "coder");
  assert.deepEqual(await readdir(folder), ["files", "module.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(folder, "module.json"), "utf8")),
    { format: 1, id: agent.id, kind: "agent", label: "Coder", settings: agentSettings });

  assert.deepEqual((await store.listModules(env.id)).map((m) => m.label), ["Coder", "Coder", "Rules you always follow"]);
  assert.deepEqual(await store.loadModule(rules.id), rules);

  const renamed = await store.renameModule(agent.id, "Planner");
  assert.equal(renamed.id, agent.id);
  assert.equal(renamed.folder, "planner");
  assert.deepEqual((await readdir(join(data, "environments", "lab", "modules"))).sort(), ["coder-2", "planner", "rules-you-always-follow"]);
  assert.equal((await store.loadModule(agent.id)).label, "Planner");

  const changed = await store.setModuleSettings(agent.id, { provider: "fake", model: "other", effort: "high" });
  assert.deepEqual(changed.settings, { provider: "fake", model: "other", effort: "high" });

  await store.deleteModule(second.id);
  await assert.rejects(store.loadModule(second.id), code("not-found"));
  assert.equal((await store.listModules(env.id)).length, 2);
});

test("an agent module holds provider, model and effort only, and no files", async (t) => {
  const store = await openStore(await tempFolder(t));
  const env = await store.createEnvironment({ name: "Lab" });
  const withPrompt = { ...agentSettings, prompt: "You are helpful." } as unknown as AgentSettings;
  await assert.rejects(store.createModule(env.id, { kind: "agent", label: "A", settings: withPrompt }),
    (error: unknown) => code("invalid")(error) && /"prompt" is not allowed/.test((error as Error).message));
  await assert.rejects(store.createModule(env.id, { kind: "agent", label: "A", settings: { provider: "fake" } as AgentSettings }), code("invalid"));
  await assert.rejects(store.createModule(env.id, { kind: "tool", label: "A" } as never), code("invalid"));

  const agent = await store.createModule(env.id, { kind: "agent", label: "A", settings: agentSettings });
  await assert.rejects(store.setModuleSettings(agent.id, withPrompt), code("invalid"));
  await assert.rejects(store.writeModuleFile(agent.id, "prompt.md", "Hidden words"), code("invalid"));
  assert.deepEqual(await store.listModuleFiles(agent.id), []);

  const context = await store.createModule(env.id, { kind: "context", label: "C" });
  await assert.rejects(store.setModuleSettings(context.id, { model: "x" } as never), code("invalid"));
});

test("module files: list, read, write, delete; escaping paths refused", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const env = await store.createEnvironment({ name: "Lab" });
  const notes = await store.createModule(env.id, { kind: "context", label: "Notes" });

  await store.writeModuleFile(notes.id, "a.md", "first\nsecond\n");
  await store.writeModuleFile(notes.id, "sub/b.md", "bee");
  assert.deepEqual(await store.listModuleFiles(notes.id), [{ path: "a.md", size: 13 }, { path: "sub/b.md", size: 3 }]);
  assert.equal(await store.readModuleFile(notes.id, "sub/b.md"), "bee");
  assert.equal(await readFile(join(data, "environments", "lab", "modules", "notes", "files", "a.md"), "utf8"), "first\nsecond\n");
  await store.writeModuleFile(notes.id, "a.md", "replaced");
  assert.equal(await store.readModuleFile(notes.id, "a.md"), "replaced");

  for (const bad of ["../module.json", "../../../environment.json", "/etc/hostname", "sub/../../x"]) {
    await assert.rejects(store.readModuleFile(notes.id, bad), code("invalid"), bad);
    await assert.rejects(store.writeModuleFile(notes.id, bad, "x"), code("invalid"), bad);
  }
  await store.deleteModuleFile(notes.id, "a.md");
  await assert.rejects(store.readModuleFile(notes.id, "a.md"), code("not-found"));
  await assert.rejects(store.deleteModuleFile(notes.id, "a.md"), code("not-found"));
});

test("a module or environment file with a newer format is refused, others still load", async (t) => {
  const data = await tempFolder(t);
  const store = await openStore(data);
  const env = await store.createEnvironment({ name: "Lab" });
  const fine = await store.createModule(env.id, { kind: "context", label: "Fine" });
  const future = await store.createModule(env.id, { kind: "context", label: "Future" });
  const futureFile = join(data, "environments", "lab", "modules", "future", "module.json");
  await writeFile(futureFile, JSON.stringify({ format: 9, id: future.id, kind: "context", label: "Future", settings: {}, extra: 1 }));

  await assert.rejects(store.loadModule(future.id), (error: unknown) => code("too-new")(error) && /format 9/.test((error as Error).message));
  await assert.rejects(store.renameModule(future.id, "Changed"), code("too-new"));
  assert.match(await readFile(futureFile, "utf8"), /"format":9/);

  const reopened = await openStore(data);
  assert.equal((await reopened.loadModule(fine.id)).label, "Fine");
  assert.deepEqual(reopened.problems().map((p) => p.path), [futureFile]);
  assert.match(reopened.problems()[0]?.message ?? "", /newer version/);

  const wiresFile = join(data, "environments", "lab", "wires.json");
  await writeFile(wiresFile, JSON.stringify({ format: 3, wires: [] }));
  await assert.rejects(reopened.listWires(env.id), code("too-new"));
  await assert.rejects(reopened.addWire(env.id, { from: fine.id, to: future.id, delivers: { kind: "whole" } }));
  assert.equal(await readFile(wiresFile, "utf8"), JSON.stringify({ format: 3, wires: [] }));
});

test("changes made at the same moment do not lose each other", async (t) => {
  const store = await openStore(await tempFolder(t));
  const env = await store.createEnvironment({ name: "Lab" });
  const modules = await Promise.all(Array.from({ length: 10 }, (_, i) => store.createModule(env.id, { kind: "context", label: "Same" })));
  assert.equal(new Set(modules.map((m) => m.folder)).size, 10);
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: agentSettings });
  await Promise.all(modules.map((m) => store.addWire(env.id, { from: m.id, to: agent.id, delivers: { kind: "whole" } })));
  const wires = await store.listWiresTo(env.id, agent.id);
  assert.equal(wires.length, 10);
  assert.deepEqual(wires.map((w) => w.position), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

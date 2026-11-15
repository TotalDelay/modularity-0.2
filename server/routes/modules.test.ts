// Module routes and a module's file routes through real HTTP on a temp data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";

const AGENT = { provider: "fake", model: "fake-small", effort: "low" };

async function withEnvironment(t: { after(fn: () => unknown): void }) {
  const app = await startTestApp(t);
  const environment = (await call(app.url, "POST", "/environments", { name: "Work" })).body.environment;
  return { app, environment, envDir: path.join(app.dataDir, "environments", environment.folder) };
}

test("modules: create, load, rename, set settings, delete, each with its event", async (t) => {
  const { app, environment, envDir } = await withEnvironment(t);
  const events = await readEvents(`${app.url}/events?type=module.changed`);
  t.after(() => events.close());

  const created = await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "agent", label: "Writer", settings: AGENT });
  assert.equal(created.status, 201);
  const agent = created.body.module;
  assert.match(agent.id, /^mod_/);
  assert.deepEqual({ ...agent, id: "" }, { id: "", kind: "agent", label: "Writer", settings: AGENT, environmentId: environment.id, folder: "writer" });
  assert.deepEqual(withoutTime(await events.next()), { type: "module.changed", environment: environment.id, module: agent.id });
  const onDisk = JSON.parse(fs.readFileSync(path.join(envDir, "modules", "writer", "module.json"), "utf8"));
  assert.equal(onDisk.format, 1);
  assert.deepEqual(onDisk.settings, AGENT);

  assert.deepEqual(await call(app.url, "GET", `/modules/${agent.id}`), { status: 200, body: { module: agent } });

  const renamed = await call(app.url, "PUT", `/modules/${agent.id}/label`, { label: "Editor" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.module.label, "Editor");
  assert.equal(renamed.body.module.folder, "editor");
  assert.deepEqual(withoutTime(await events.next()), { type: "module.changed", environment: environment.id, module: agent.id });

  const settings = { ...AGENT, effort: "high" };
  const set = await call(app.url, "PUT", `/modules/${agent.id}/settings`, { settings });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.module.settings, settings);
  assert.deepEqual(withoutTime(await events.next()), { type: "module.changed", environment: environment.id, module: agent.id });

  // Loading the environment shows the module as a summary.
  const loaded = await call(app.url, "GET", `/environments/${environment.id}`);
  assert.deepEqual(loaded.body.modules, [{ id: agent.id, environmentId: environment.id, kind: "agent", label: "Editor", folder: "editor" }]);

  // Deleting a module names the wires that went with it.
  const notes = (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label: "Notes" })).body.module;
  await events.next();
  const wire = (await call(app.url, "POST", `/environments/${environment.id}/wires`, { from: notes.id, to: agent.id, delivers: { kind: "whole" } })).body.wire;
  assert.deepEqual(await call(app.url, "DELETE", `/modules/${agent.id}`), { status: 200, body: { ok: true } });
  assert.deepEqual(withoutTime(await events.next()), {
    type: "module.changed", environment: environment.id, module: agent.id, deleted: true, wires: [wire.id],
  });
  assert.equal(fs.existsSync(path.join(envDir, "modules", "editor")), false);
  assert.equal((await call(app.url, "GET", `/modules/${agent.id}`)).status, 404);
  assert.deepEqual((await call(app.url, "GET", `/environments/${environment.id}/wires`)).body, { wires: [] });
});

test("modules: errors keep storage's message", async (t) => {
  const { app, environment } = await withEnvironment(t);
  const modules = `/environments/${environment.id}/modules`;

  assert.deepEqual(await call(app.url, "POST", modules, { kind: "robot", label: "X" }),
    { status: 400, body: { error: '"robot" is not a module kind this version knows (agent, context).' } });
  const extra = await call(app.url, "POST", modules, { kind: "agent", label: "X", settings: { ...AGENT, prompt: "hi" } });
  assert.equal(extra.status, 400);
  assert.match(extra.body.error, /"prompt" is not allowed/);
  assert.deepEqual(await call(app.url, "POST", "/environments/env_000000000000/modules", { kind: "context", label: "X" }),
    { status: 404, body: { error: "There is no environment with id env_000000000000." } });
  assert.deepEqual(await call(app.url, "GET", "/modules/mod_000000000000"),
    { status: 404, body: { error: "There is no module with id mod_000000000000." } });
  assert.equal((await call(app.url, "PUT", "/modules/mod_000000000000/label", { label: "Y" })).status, 404);
  assert.equal((await call(app.url, "DELETE", "/modules/mod_000000000000")).status, 404);

  const context = (await call(app.url, "POST", modules, { kind: "context", label: "Notes" })).body.module;
  assert.deepEqual(await call(app.url, "PUT", `/modules/${context.id}/label`, { label: "" }),
    { status: 400, body: { error: "A module label may not be empty." } });
  assert.equal((await call(app.url, "PUT", `/modules/${context.id}/settings`, { settings: { model: "x" } })).status, 400);
});

test("module files: list, write, read, delete with paths holding /, each with its event", async (t) => {
  const { app, environment, envDir } = await withEnvironment(t);
  const notes = (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label: "Notes" })).body.module;
  const events = await readEvents(`${app.url}/events?type=module.files.changed`);
  t.after(() => events.close());
  const file = (p: string) => `/modules/${notes.id}/file?path=${encodeURIComponent(p)}`;

  assert.deepEqual(await call(app.url, "GET", `/modules/${notes.id}/files`), { status: 200, body: { files: [] } });

  const text = "# Plan\nfirst line\n";
  assert.deepEqual(await call(app.url, "PUT", file("chapters/one plan.md"), { text }), { status: 200, body: { ok: true } });
  assert.deepEqual(withoutTime(await events.next()), {
    type: "module.files.changed", environment: environment.id, module: notes.id, path: "chapters/one plan.md",
  });
  assert.equal(fs.readFileSync(path.join(envDir, "modules", "notes", "files", "chapters", "one plan.md"), "utf8"), text);

  assert.deepEqual(await call(app.url, "GET", file("chapters/one plan.md")), { status: 200, body: { path: "chapters/one plan.md", text } });
  assert.deepEqual(await call(app.url, "GET", `/modules/${notes.id}/files`),
    { status: 200, body: { files: [{ path: "chapters/one plan.md", size: Buffer.byteLength(text) }] } });

  assert.deepEqual(await call(app.url, "DELETE", file("chapters/one plan.md")), { status: 200, body: { ok: true } });
  assert.deepEqual(withoutTime(await events.next()), {
    type: "module.files.changed", environment: environment.id, module: notes.id, path: "chapters/one plan.md", deleted: true,
  });
  assert.deepEqual((await call(app.url, "GET", `/modules/${notes.id}/files`)).body, { files: [] });
});

test("module files: errors", async (t) => {
  const { app, environment } = await withEnvironment(t);
  const notes = (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label: "Notes" })).body.module;
  const agent = (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "agent", label: "A", settings: AGENT })).body.module;
  const file = (id: string, p: string) => `/modules/${id}/file?path=${encodeURIComponent(p)}`;

  assert.deepEqual(await call(app.url, "GET", `/modules/${notes.id}/file`),
    { status: 400, body: { error: "This address needs ?path=<file path>" } });
  const escape = await call(app.url, "PUT", file(notes.id, "../../environment.json"), { text: "x" });
  assert.equal(escape.status, 400);
  assert.match(escape.body.error, /may not contain \. or \.\./);
  assert.deepEqual(await call(app.url, "PUT", file(notes.id, "a.md"), { text: 5 }),
    { status: 400, body: { error: 'The body needs "text": the file\'s content as text' } });
  assert.deepEqual(await call(app.url, "GET", file(notes.id, "missing.md")),
    { status: 404, body: { error: 'There is no file "missing.md".' } });
  assert.equal((await call(app.url, "DELETE", file(notes.id, "missing.md"))).status, 404);
  const agentFile = await call(app.url, "PUT", file(agent.id, "a.md"), { text: "x" });
  assert.equal(agentFile.status, 400);
  assert.match(agentFile.body.error, /An agent module holds no files/);
  assert.equal((await call(app.url, "GET", "/modules/mod_000000000000/files")).status, 404);
});

// Environment routes through real HTTP on a temp data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp as started, withoutTime as strip } from "../testing.ts";

test("environments: the whole route group", async (t) => {
  const app = await started(t);
  const events = await readEvents(`${app.url}/events?type=environment.changed`);
  t.after(() => events.close());

  const created = await call(app.url, "POST", "/environments", { name: "Writing", description: "Drafts" });
  assert.equal(created.status, 201);
  const environment = created.body.environment;
  assert.match(environment.id, /^env_/);
  assert.deepEqual({ ...environment, id: "" }, { id: "", name: "Writing", description: "Drafts", folder: "writing" });
  assert.deepEqual(strip(await events.next()), { type: "environment.changed", environment: environment.id });
  assert.ok(fs.existsSync(path.join(app.dataDir, "environments", "writing", "environment.json")));

  await call(app.url, "POST", "/environments", { name: "Archive" });
  await events.next();
  const list = await call(app.url, "GET", "/environments");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.environments.map((e: { name: string }) => e.name), ["Archive", "Writing"]);

  const loaded = await call(app.url, "GET", `/environments/${environment.id}`);
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.body, { environment, modules: [], wires: [] });

  const renamed = await call(app.url, "PUT", `/environments/${environment.id}/name`, { name: "Novel" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.environment.name, "Novel");
  assert.equal(renamed.body.environment.folder, "novel");
  assert.deepEqual(strip(await events.next()), { type: "environment.changed", environment: environment.id });

  const described = await call(app.url, "PUT", `/environments/${environment.id}/description`, { description: "Chapter work" });
  assert.equal(described.status, 200);
  assert.equal(described.body.environment.description, "Chapter work");
  assert.deepEqual(strip(await events.next()), { type: "environment.changed", environment: environment.id });

  const deleted = await call(app.url, "DELETE", `/environments/${environment.id}`);
  assert.deepEqual(deleted, { status: 200, body: { ok: true } });
  assert.deepEqual(strip(await events.next()), { type: "environment.changed", environment: environment.id, deleted: true });
  assert.equal(fs.existsSync(path.join(app.dataDir, "environments", "novel")), false);
  assert.equal((await call(app.url, "GET", `/environments/${environment.id}`)).status, 404);
});

test("environments: errors keep storage's message and publish nothing", async (t) => {
  const app = await started(t);
  const events = await readEvents(`${app.url}/events?type=environment.changed`);
  t.after(() => events.close());

  assert.deepEqual(await call(app.url, "POST", "/environments", { name: "  " }),
    { status: 400, body: { error: "An environment name may not be empty." } });
  assert.deepEqual(await call(app.url, "POST", "/environments", ["not", "an", "object"]),
    { status: 400, body: { error: "The request body must be a JSON object" } });
  assert.deepEqual(await call(app.url, "POST", "/environments"),
    { status: 400, body: { error: "This request needs a JSON object as its body" } });
  assert.deepEqual(await call(app.url, "GET", "/environments/env_000000000000"),
    { status: 404, body: { error: "There is no environment with id env_000000000000." } });
  assert.deepEqual(await call(app.url, "GET", "/environments/not-an-id"),
    { status: 400, body: { error: '"not-an-id" is not a valid environment id.' } });
  assert.equal((await call(app.url, "PUT", "/environments/env_000000000000/name", { name: "X" })).status, 404);
  assert.equal((await call(app.url, "DELETE", "/environments/env_000000000000")).status, 404);

  // Nothing above changed anything, so the next event is the one from this successful change.
  const made = await call(app.url, "POST", "/environments", { name: "Real" });
  const event = await events.next();
  assert.equal(event.environment, made.body.environment.id);
});

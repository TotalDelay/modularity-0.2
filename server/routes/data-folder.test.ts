// The data folder as a whole: problems at start, reindex, stored files the app refuses to read,
// and two pages seeing each other's changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";

test("problems found at start are logged and offered; reindex reads the folder again and says so", async (t) => {
  const lines: string[] = [];
  const app = await startTestApp(t, {
    log: (line) => lines.push(line),
    prepare: (dataDir) => {
      fs.mkdirSync(path.join(dataDir, "environments", "broken"), { recursive: true });
      fs.writeFileSync(path.join(dataDir, "environments", "broken", "environment.json"), "this is not JSON");
    },
  });

  const problems = await call(app.url, "GET", "/problems");
  assert.equal(problems.status, 200);
  assert.equal(problems.body.problems.length, 1);
  assert.match(problems.body.problems[0].path, /broken/);
  assert.equal(typeof problems.body.problems[0].message, "string");
  assert.ok(lines.some((line) => line.startsWith("data folder problem: ") && line.includes("broken")), lines.join("\n"));

  // Fix it by hand, and add an environment by hand.
  const handmade = path.join(app.dataDir, "environments", "broken");
  const id = "env_aaaaaaaaaaaa";
  fs.writeFileSync(path.join(handmade, "environment.json"), JSON.stringify({ format: 1, id, name: "By hand", description: "" }));
  fs.writeFileSync(path.join(handmade, "wires.json"), JSON.stringify({ format: 1, wires: [] }));
  fs.mkdirSync(path.join(handmade, "modules"));
  const events = await readEvents(`${app.url}/events?type=data.reindexed`);
  t.after(() => events.close());
  const reindexed = await call(app.url, "POST", "/reindex");
  assert.deepEqual(reindexed, { status: 200, body: { problems: [] } });
  assert.deepEqual(withoutTime(await events.next()), { type: "data.reindexed", problems: 0 });
  assert.deepEqual((await call(app.url, "GET", "/problems")).body, { problems: [] });
  assert.deepEqual((await call(app.url, "GET", "/environments")).body.environments.map((e: { id: string }) => e.id), [id]);
});

test("a stored file from a newer version or a broken one answers 422 with storage's message", async (t) => {
  const app = await startTestApp(t);
  const environment = (await call(app.url, "POST", "/environments", { name: "Work" })).body.environment;
  const wiresFile = path.join(app.dataDir, "environments", environment.folder, "wires.json");

  fs.writeFileSync(wiresFile, JSON.stringify({ format: 99, wires: [] }));
  const tooNew = await call(app.url, "GET", `/environments/${environment.id}/wires`);
  assert.equal(tooNew.status, 422);
  assert.equal(typeof tooNew.body.error, "string");
  assert.match(tooNew.body.error, /99/);

  fs.writeFileSync(wiresFile, "{ broken");
  const broken = await call(app.url, "GET", `/environments/${environment.id}`);
  assert.equal(broken.status, 422);
  assert.equal(typeof broken.body.error, "string");
});

test("a second page sees a change made by the first", async (t) => {
  const app = await startTestApp(t);
  const second = await readEvents(`${app.url}/events`);
  t.after(() => second.close());

  // The first page makes changes over HTTP; the second only listens, then reads.
  const environment = (await call(app.url, "POST", "/environments", { name: "Shared" })).body.environment;
  const seen = await second.next((event) => event.type === "environment.changed");
  assert.equal(seen.environment, environment.id);
  const notes = (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label: "Notes" })).body.module;
  await call(app.url, "PUT", `/modules/${notes.id}/file?path=a.md`, { text: "hello" });
  const fileEvent = await second.next((event) => event.type === "module.files.changed");
  assert.deepEqual(withoutTime(fileEvent), { type: "module.files.changed", environment: environment.id, module: notes.id, path: "a.md" });

  const read = await call(app.url, "GET", `/modules/${fileEvent.module}/file?path=${encodeURIComponent(fileEvent.path as string)}`);
  assert.deepEqual(read.body, { path: "a.md", text: "hello" });
  const loaded = await call(app.url, "GET", `/environments/${seen.environment}`);
  assert.deepEqual(loaded.body.modules.map((m: { id: string }) => m.id), [notes.id]);
});

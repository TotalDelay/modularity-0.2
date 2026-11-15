// Wire routes through real HTTP on a temp data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";

async function setUp(t: { after(fn: () => unknown): void }) {
  const app = await startTestApp(t);
  const environment = (await call(app.url, "POST", "/environments", { name: "Work" })).body.environment;
  const make = async (label: string) =>
    (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label })).body.module;
  const agent = (await call(app.url, "POST", `/environments/${environment.id}/modules`, {
    kind: "agent", label: "Agent", settings: { provider: "fake", model: "fake-small", effort: "low" },
  })).body.module;
  const a = await make("A");
  const b = await make("B");
  await call(app.url, "PUT", `/modules/${b.id}/file?path=${encodeURIComponent("part/two.md")}`, { text: "1\n2\n3\n" });
  return { app, environment, agent, a, b, envDir: path.join(app.dataDir, "environments", environment.folder) };
}

test("wires: add, list, list into a target, move, reorder, remove, each with its event", async (t) => {
  const { app, environment, agent, a, b, envDir } = await setUp(t);
  const events = await readEvents(`${app.url}/events?type=wires.changed`);
  t.after(() => events.close());
  const wires = `/environments/${environment.id}/wires`;
  const into = `/environments/${environment.id}/wires-into/${agent.id}`;

  const first = await call(app.url, "POST", wires, { from: a.id, to: agent.id, delivers: { kind: "whole" } });
  assert.equal(first.status, 201);
  const w1 = first.body.wire;
  assert.match(w1.id, /^wire_/);
  assert.deepEqual({ ...w1, id: "" }, { id: "", from: a.id, to: agent.id, delivers: { kind: "whole" }, position: 0 });
  assert.deepEqual(withoutTime(await events.next()), { type: "wires.changed", environment: environment.id, target: agent.id, wires: [w1.id] });

  const second = await call(app.url, "POST", wires, {
    from: b.id, to: agent.id, delivers: { kind: "lines", file: "part/two.md", from: 2, to: 3 }, position: 0,
  });
  assert.equal(second.status, 201);
  const w2 = second.body.wire;
  assert.equal(w2.position, 0);
  await events.next();
  const w3 = (await call(app.url, "POST", wires, { from: a.id, to: b.id, delivers: { kind: "whole" } })).body.wire;
  await events.next();

  const onDisk = JSON.parse(fs.readFileSync(path.join(envDir, "wires.json"), "utf8"));
  assert.equal(onDisk.format, 1);
  assert.equal(onDisk.wires.length, 3);

  const all = await call(app.url, "GET", wires);
  assert.deepEqual(all.body.wires.map((w: { id: string }) => w.id).sort(), [w1.id, w2.id, w3.id].sort());
  const ids = async () => (await call(app.url, "GET", into)).body.wires.map((w: { id: string }) => w.id);
  assert.deepEqual(await ids(), [w2.id, w1.id]);

  const moved = await call(app.url, "PUT", `${wires}/${w1.id}/position`, { position: 0 });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.wires.map((w: { id: string }) => w.id), [w1.id, w2.id]);
  assert.deepEqual(withoutTime(await events.next()), { type: "wires.changed", environment: environment.id, target: agent.id, wires: [w1.id] });

  const reordered = await call(app.url, "PUT", into, { wires: [w2.id, w1.id] });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.body.wires.map((w: { id: string; position: number }) => [w.id, w.position]), [[w2.id, 0], [w1.id, 1]]);
  assert.deepEqual(withoutTime(await events.next()), { type: "wires.changed", environment: environment.id, target: agent.id, wires: [w2.id, w1.id] });

  assert.deepEqual(await call(app.url, "DELETE", `${wires}/${w2.id}`), { status: 200, body: { ok: true } });
  assert.deepEqual(withoutTime(await events.next()), {
    type: "wires.changed", environment: environment.id, target: agent.id, wires: [w2.id], deleted: true,
  });
  assert.deepEqual(await ids(), [w1.id]);
  assert.equal((await call(app.url, "GET", into)).body.wires[0].position, 0);
});

test("wires: errors keep storage's message (invalid 400, conflict 409, not found 404)", async (t) => {
  const { app, environment, agent, a, b } = await setUp(t);
  const wires = `/environments/${environment.id}/wires`;
  const w1 = (await call(app.url, "POST", wires, { from: a.id, to: agent.id, delivers: { kind: "whole" } })).body.wire;

  assert.deepEqual(await call(app.url, "POST", wires, { from: a.id, to: agent.id, delivers: { kind: "whole" } }),
    { status: 409, body: { error: "The same wire already exists." } });
  assert.deepEqual(await call(app.url, "POST", wires, { from: a.id, to: a.id, delivers: { kind: "whole" } }),
    { status: 400, body: { error: "A wire cannot lead from a module to itself." } });
  assert.deepEqual(await call(app.url, "POST", wires, { from: b.id, to: agent.id, delivers: { kind: "files", files: ["nope.md"] } }),
    { status: 400, body: { error: 'The module "B" has no file "nope.md".' } });
  assert.deepEqual(await call(app.url, "POST", wires, { from: "mod_000000000000", to: agent.id, delivers: { kind: "whole" } }),
    { status: 404, body: { error: "There is no module with id mod_000000000000." } });
  assert.deepEqual(await call(app.url, "PUT", `${wires}/${w1.id}/position`, { position: 5 }),
    { status: 400, body: { error: "A wire position must be a whole number from 0 to 0." } });
  assert.deepEqual(await call(app.url, "DELETE", `${wires}/wire_000000000000`),
    { status: 404, body: { error: "There is no wire with id wire_000000000000 in this environment." } });
  const into = `/environments/${environment.id}/wires-into/${agent.id}`;
  assert.deepEqual(await call(app.url, "PUT", into, { wires: [] }),
    { status: 400, body: { error: "A new order must name every wire into this module exactly once." } });
  assert.deepEqual(await call(app.url, "PUT", into, { wires: "x" }),
    { status: 400, body: { error: 'The body needs "wires": the wire ids into this module, in their new order' } });

  // A wire is found only in its own environment.
  const other = (await call(app.url, "POST", "/environments", { name: "Other" })).body.environment;
  assert.equal((await call(app.url, "DELETE", `/environments/${other.id}/wires/${w1.id}`)).status, 404);
  assert.equal((await call(app.url, "GET", `${wires}`)).body.wires.length, 1);
});

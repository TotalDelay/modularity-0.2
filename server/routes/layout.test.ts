// Layout routes through real HTTP on a temp data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";

test("layout: read with free places, move some modules, event, merge, errors", async (t) => {
  const app = await startTestApp(t);
  const environment = (await call(app.url, "POST", "/environments", { name: "Work" })).body.environment;
  const make = async (label: string) =>
    (await call(app.url, "POST", `/environments/${environment.id}/modules`, { kind: "context", label })).body.module;
  const a = await make("A");
  const b = await make("B");
  const address = `/environments/${environment.id}/layout/context`;
  const events = await readEvents(`${app.url}/events?type=layout.changed`);
  t.after(() => events.close());

  const fresh = await call(app.url, "GET", address);
  assert.equal(fresh.status, 200);
  assert.deepEqual(Object.keys(fresh.body.positions).sort(), [a.id, b.id].sort());

  const moved = await call(app.url, "PUT", address, { positions: { [a.id]: { x: 700, y: 320 } } });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.positions[a.id], { x: 700, y: 320 });
  assert.ok(moved.body.positions[b.id]);
  assert.deepEqual(withoutTime(await events.next()), { type: "layout.changed", environment: environment.id, view: "context", modules: [a.id] });

  // Stored as a plain file with a format number in the environment's folder.
  const file = JSON.parse(fs.readFileSync(path.join(app.dataDir, "environments", environment.folder, "layout-context.json"), "utf8"));
  assert.deepEqual(file, { format: 1, positions: { [a.id]: { x: 700, y: 320 } } });

  // A rename moves the folder; the layout goes with it and writes keep working.
  await call(app.url, "PUT", `/environments/${environment.id}/name`, { name: "Renamed" });
  const again = await call(app.url, "PUT", address, { positions: { [b.id]: { x: 64, y: 640 } } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.positions, { [a.id]: { x: 700, y: 320 }, [b.id]: { x: 64, y: 640 } });

  // A deleted module drops out of the layout.
  await call(app.url, "DELETE", `/modules/${b.id}`);
  assert.deepEqual((await call(app.url, "GET", address)).body.positions, { [a.id]: { x: 700, y: 320 } });

  const notInHere = await call(app.url, "PUT", address, { positions: { mod_000000000000: { x: 1, y: 1 } } });
  assert.equal(notInHere.status, 404);
  const badShape = await call(app.url, "PUT", address, { positions: { [a.id]: { x: "left", y: 1 } } });
  assert.equal(badShape.status, 400);
  assert.match(badShape.body.error, /numbers x and y/);
  const noPositions = await call(app.url, "PUT", address, { places: {} });
  assert.equal(noPositions.status, 400);
  const unknownView = await call(app.url, "GET", `/environments/${environment.id}/layout/agent`);
  assert.equal(unknownView.status, 404);
  const unknownEnvironment = await call(app.url, "GET", "/environments/env_000000000000/layout/context");
  assert.equal(unknownEnvironment.status, 404);
});

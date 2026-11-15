// Cache pins through real HTTP: set and clear a wire's pin and the agent's conversation pin (with their events),
// the assembly report's pins, and warmth after sends with the test-only fake provider and its pretend cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, makeChatSetup, readEvents, startTestApp, withoutTime } from "../testing.ts";

test("pins: set and clear through the routes, each with its event, and wrong values refused", async (t) => {
  const app = await startTestApp(t, { fakeProvider: true });
  const setup = await makeChatSetup(app.url, "These rules are long enough to be cached by the fake provider.\n");
  const events = await readEvents(`${app.url}/events?type=wires.changed,module.changed`);
  t.after(() => events.close());
  const [wire] = (await call(app.url, "GET", `/environments/${setup.environment}/wires`)).body.wires;
  const pinAddress = `/environments/${setup.environment}/wires/${wire.id}/pin`;

  const set = await call(app.url, "PUT", pinAddress, { pin: "1h" });
  assert.equal(set.status, 200);
  assert.equal(set.body.wire.pin, "1h");
  assert.deepEqual(withoutTime(await events.next()), { type: "wires.changed", environment: setup.environment, target: setup.agent, wires: [wire.id] });
  const envFolder = (await call(app.url, "GET", `/environments/${setup.environment}`)).body.environment.folder;
  const onDisk = JSON.parse(fs.readFileSync(path.join(app.dataDir, "environments", envFolder, "wires.json"), "utf8"));
  assert.equal(onDisk.format, 2);
  assert.equal(onDisk.wires[0].pin, "1h");

  assert.equal((await call(app.url, "PUT", pinAddress, { pin: "2h" })).status, 400);
  assert.equal((await call(app.url, "PUT", pinAddress, {})).status, 400);
  const other = (await call(app.url, "POST", "/environments", { name: "Other" })).body.environment;
  assert.equal((await call(app.url, "PUT", `/environments/${other.id}/wires/${wire.id}/pin`, { pin: "5m" })).status, 404);

  const cleared = await call(app.url, "DELETE", pinAddress);
  assert.equal(cleared.status, 200);
  assert.equal("pin" in cleared.body.wire, false);
  await events.next((event) => event.type === "wires.changed");
  assert.equal((await call(app.url, "PUT", pinAddress, { pin: null })).body.wire.pin, undefined);
  await events.next((event) => event.type === "wires.changed");

  const conversation = await call(app.url, "PUT", `/modules/${setup.agent}/conversation-pin`, { conversationPin: "off" });
  assert.equal(conversation.status, 200);
  assert.equal(conversation.body.module.settings.conversationPin, "off");
  assert.deepEqual(withoutTime(await events.next()), { type: "module.changed", environment: setup.environment, module: setup.agent });
  assert.equal((await call(app.url, "PUT", `/modules/${setup.agent}/conversation-pin`, { conversationPin: "10m" })).status, 400);
  assert.equal((await call(app.url, "PUT", `/modules/${setup.context}/conversation-pin`, { conversationPin: "5m" })).status, 400);
  // Settings without the conversation pin keep it.
  const settings = await call(app.url, "PUT", `/modules/${setup.agent}/settings`, { settings: { provider: "fake", model: "fake-model", effort: "high" } });
  assert.equal(settings.body.module.settings.conversationPin, "off");
  const report = (await call(app.url, "GET", `/environments/${setup.environment}/assembly/${setup.agent}`)).body.report;
  assert.deepEqual(report.pins.conversationPin, { pin: "off", fromDefault: false });
  assert.deepEqual(report.pins.list, []);
});

test("pins: the report shows them, a send writes their cache, the next send reads it, warmth comes live", async (t) => {
  const app = await startTestApp(t, { fakeProvider: true });
  const setup = await makeChatSetup(app.url, "These rules are long enough to be cached by the fake provider.\n");
  const [wire] = (await call(app.url, "GET", `/environments/${setup.environment}/wires`)).body.wires;
  await call(app.url, "PUT", `/environments/${setup.environment}/wires/${wire.id}/pin`, { pin: "1h" });
  const assembly = `/environments/${setup.environment}/assembly/${setup.agent}`;
  const before = (await call(app.url, "GET", assembly)).body.report.pins;
  assert.equal(before.takesPins, true);
  assert.deepEqual(before.list.map((pin: { kind: string; pin: string; warmth: unknown[] }) => [pin.kind, pin.pin, pin.warmth]), [
    ["wire", "1h", []], ["conversation", "5m", []],
  ]);
  assert.deepEqual(before.problems, []);

  const events = await readEvents(`${app.url}/events?type=warmth.changed,call.ended`);
  t.after(() => events.close());
  const session = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session;
  await call(app.url, "POST", `/sessions/${session.id}/messages`, { text: "Hello" });
  const ended = await events.next((event) => event.type === "call.ended", 5000);
  assert.equal((ended.usage as { cacheRead: number }).cacheRead, 0);
  assert.ok((ended.usage as { cacheWrite: number }).cacheWrite > 0);
  const warmed = await events.next((event) => event.type === "warmth.changed", 5000);
  assert.deepEqual((warmed.entries as { pin: string; state: string }[]).map((entry) => [entry.pin, entry.state]), [[wire.id, "written"], ["conversation", "written"]]);
  await waitIdle(app.url, session.id);

  await call(app.url, "POST", `/sessions/${session.id}/messages`, { text: "Again" });
  const second = await events.next((event) => event.type === "call.ended", 5000);
  assert.ok((second.usage as { cacheRead: number }).cacheRead > 0);
  await events.next((event) => event.type === "warmth.changed", 5000);
  await waitIdle(app.url, session.id);
  const after = (await call(app.url, "GET", assembly)).body.report.pins.list;
  assert.deepEqual(after.map((pin: { warmth: { model: string; state: string; words: string }[] }) => pin.warmth.map((w) => [w.model, w.state, w.words])), [
    [["fake-model", "confirmed", "warm (the provider read it)"]], [["fake-model", "confirmed", "warm (the provider read it)"]],
  ]);

  // Rebuilt from the call files, the warmth is the same.
  const file = path.join(app.dataDir, "cache-warmth.json");
  const kept = fs.readFileSync(file, "utf8");
  fs.rmSync(file);
  assert.deepEqual((await call(app.url, "POST", "/cache-warmth/rebuild")).body, { problems: [] });
  assert.equal(fs.readFileSync(file, "utf8"), kept);
});

async function waitIdle(url: string, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const state = (await call(url, "GET", `/sessions/${id}`)).body.session.state;
    if (state === "idle") return;
    if (state === "error") throw new Error("the session ended in error");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("the session did not go idle");
}

test("pins: a provider built from the settings knows its sign-in route as its cache scope, and Claude its pin rules", async (t) => {
  const app = await startTestApp(t);
  await call(app.url, "PUT", "/settings", { providers: { claude: { signIn: "official" } } });
  const claude = app.providers.registry.get("claude");
  assert.equal(claude?.cacheScope, "official");
  assert.equal(claude?.cacheRules?.("claude-sonnet-4-5")?.most, 4);
});

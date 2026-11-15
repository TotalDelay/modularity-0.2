// The usage-window limit (T7): not retried; the session waits in state waiting_reset with the reset time and
// carries on by itself after the reset only when it wished so. Fake provider only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLab } from "./testing.ts";
import { GUESSED_RESET_MS } from "./turn.ts";
import { StorageError } from "../storage/errors.ts";
import type { FakeStep } from "../../providers/fake/fake.ts";

const limited = (resetAt?: number): FakeStep[] => [{
  type: "error", message: "Usage limit reached", retryable: false, usageLimit: resetAt === undefined ? {} : { resetAt },
}];
const answer = (text: string): FakeStep[] => [{ type: "text", text }];

test("the usage limit is not retried: the session waits with the reset time, for the user by default", async (t) => {
  const resetAt = Date.now() + 60_000;
  const lab = await makeLab(t, [limited(resetAt), answer("Back.")]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  assert.equal(session.carryOnAtReset, false);
  await lab.sessions.send(session.id, "Work");
  await lab.sessions.whenIdle(session.id);

  assert.equal(lab.fake.requests.length, 1, "no second try");
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.session.state, "waiting_reset");
  assert.equal(view.session.error, null);
  assert.deepEqual(view.session.limit, { reason: "Usage limit reached", until: resetAt, untilFrom: "provider", carryOnAt: null });
  const event = await lab.events.waitFor("turn.limit");
  assert.equal(event.until, resetAt);
  assert.equal(event.carryOnAt, null);
  assert.match(event.text, /^Usage limit reached: Usage limit reached\. It resets at .*; waiting for you to carry on\.$/);
  assert.equal(lab.events.ofType("turn.waiting").length, 0);
  assert.equal(lab.events.ofType("turn.error").length, 0);

  // A message while it waits is queued; carrying on puts it in and calls again.
  const sent = await lab.sessions.send(session.id, "Also this");
  assert.equal(sent.queued, true);
  assert.equal(sent.session.state, "waiting_reset");
  assert.equal(lab.fake.requests.length, 1);
  const carried = await lab.sessions.carryOn(session.id);
  assert.equal(carried.limit, null);
  await lab.sessions.whenIdle(session.id);
  assert.equal((await lab.events.waitFor("turn.carryOn")).why, "user");
  assert.equal(lab.fake.requests.length, 2);
  assert.deepEqual(lab.fake.requests[1]?.messages.at(-1)?.content, [{ type: "text", text: "Work" }, { type: "text", text: "Also this" }]);
  const after = await lab.sessions.loadSession(session.id);
  assert.equal(after.session.state, "idle");
  assert.equal(after.session.limit, null);
  assert.deepEqual(after.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Back." }] });

  await assert.rejects(lab.sessions.carryOn(session.id), (error) => error instanceof StorageError && error.code === "conflict");
});

test("a session started with the wish carries on by itself a little after the reset", async (t) => {
  const lab = await makeLab(t, [limited(Date.now() + 40), answer("Back.")], { resetMarginMs: 20 });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId, carryOnAtReset: true });
  await lab.sessions.send(session.id, "Work");
  const waiting = await lab.events.waitFor("turn.limit");
  assert.equal(waiting.carryOnAt, waiting.until + 20);
  assert.match(waiting.text, /carries on by itself after the reset\.$/);
  const carried = await lab.events.waitFor("turn.carryOn", () => true, 2000);
  assert.equal(carried.why, "reset");
  assert.ok(carried.at >= waiting.until + 20, "not before the reset and its margin");
  await lab.sessions.whenIdle(session.id);
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.session.state, "idle");
  assert.deepEqual(view.messages.map((m) => m.role), ["user", "assistant"]);
});

test("without a reset time from the provider the wait is a guess of an hour", async (t) => {
  const lab = await makeLab(t, [limited()]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const before = Date.now();
  await lab.sessions.send(session.id, "Work");
  await lab.sessions.whenIdle(session.id);
  const { limit } = (await lab.sessions.loadSession(session.id)).session;
  assert.equal(limit?.untilFrom, "guess");
  assert.ok(limit && limit.until >= before + GUESSED_RESET_MS && limit.until <= Date.now() + GUESSED_RESET_MS);
});

test("the wish can be changed while waiting; stop ends the wait; send now carries on", async (t) => {
  const lab = await makeLab(t, [limited(Date.now() + 30), limited(Date.now() + 60_000), answer("Back.")], { resetMarginMs: 10 });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "Work");
  await lab.sessions.whenIdle(session.id);

  // Switched on and off again before the reset: it does not carry on by itself.
  const on = await lab.sessions.setCarryOnAtReset(session.id, true);
  assert.equal(on.limit?.carryOnAt, (on.limit?.until ?? 0) + 10);
  const off = await lab.sessions.setCarryOnAtReset(session.id, false);
  assert.equal(off.limit?.carryOnAt, null);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(lab.fake.requests.length, 1);
  assert.equal(lab.events.ofType("turn.carryOn").length, 0);

  // Send now while waiting carries on; this call meets the limit again.
  await lab.sessions.sendNow(session.id);
  await lab.sessions.whenIdle(session.id);
  assert.equal(lab.fake.requests.length, 2);
  assert.equal((await lab.sessions.loadSession(session.id)).session.state, "waiting_reset");

  // Stop ends the wait: queued words go into the conversation, nothing is sent, the session is idle.
  await lab.sessions.send(session.id, "Later");
  const stopped = await lab.sessions.stop(session.id);
  assert.equal(stopped.state, "idle");
  assert.equal(stopped.limit, null);
  assert.deepEqual(stopped.queued, []);
  const view = await lab.sessions.loadSession(session.id);
  assert.deepEqual(view.messages.at(-1)?.content, [{ type: "text", text: "Work" }, { type: "text", text: "Later" }]);
  assert.equal(lab.fake.requests.length, 2);
  await assert.rejects(lab.sessions.setCarryOnAtReset(session.id, "yes" as unknown as boolean), /true or false/);
});

test("after a restart a waiting session keeps waiting, and carries on by itself when it wished so", async (t) => {
  const lab = await makeLab(t, [limited(Date.now() + 60_000), limited(Date.now() + 150)], { resetMarginMs: 10 });
  const plain = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const wished = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId, carryOnAtReset: true });
  await lab.sessions.send(plain.id, "One");
  await lab.sessions.whenIdle(plain.id);
  await lab.sessions.send(wished.id, "Two");
  await lab.sessions.whenIdle(wished.id);
  await lab.sessions.close();

  const again = await lab.reopen([answer("Back.")], { resetMarginMs: 10 });
  const report = await again.sessions.recover();
  assert.deepEqual(report.waiting.sort(), [plain.id, wished.id].sort());
  assert.deepEqual(report.resumed, []);
  assert.equal((await again.events.waitFor("turn.carryOn", (e) => e.session === wished.id, 2000)).why, "reset");
  await again.sessions.whenIdle(wished.id);
  assert.equal((await again.sessions.loadSession(wished.id)).session.state, "idle");
  assert.equal((await again.sessions.loadSession(plain.id)).session.state, "waiting_reset");
  assert.equal(again.fake.requests.length, 1);
});

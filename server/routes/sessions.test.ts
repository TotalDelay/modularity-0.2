// Sessions through real HTTP on temp data folders, with the test-only fake provider only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, makeChatSetup, readEvents, startTestApp } from "../testing.ts";
import type { FakeStep } from "../../providers/fake/fake.ts";

const QUICK: FakeStep[] = [
  { type: "text", text: "Hello " },
  { type: "wait", ms: 30 },
  { type: "text", text: "there." },
  { type: "usage", input: 10, cacheRead: 0, cacheWrite: 0, output: 2 },
];

// Streams one chunk and then waits long, so a turn is still running while the test acts.
const SLOW: FakeStep[] = [
  { type: "text", text: "Working" },
  { type: "wait", ms: 20_000 },
  { type: "text", text: " (never reached)" },
];

// The smallest PNG: one transparent pixel.
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const isIdle = (id: string) => (event: Record<string, unknown>) =>
  event.type === "session.changed" && event.session === id && (event.summary as { state: string }).state === "idle";

test("a whole chat: create, send, the events stream the text, load shows the answer, the call shows the pieces", async (t) => {
  const app = await startTestApp(t, { fakeProvider: { answer: QUICK } });
  const setup = await makeChatSetup(app.url, "Be brief.\n");

  const all = await readEvents(`${app.url}/events`);
  t.after(() => all.close());
  const created = await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent });
  assert.equal(created.status, 201);
  const id = created.body.session.id as string;
  assert.match(id, /^ses_/);
  assert.equal((await all.next((e) => e.type === "session.created")).session, id);

  const events = await readEvents(`${app.url}/events?session=${id}`);
  t.after(() => events.close());
  const sent = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "Hi" });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.queued, false);

  const started = await events.next((e) => e.type === "call.started");
  assert.equal(started.provider, "fake");
  assert.equal(started.model, "fake-model");
  const chunks = [(await events.next((e) => e.type === "text.chunk")).text, (await events.next((e) => e.type === "text.chunk")).text];
  assert.deepEqual(chunks, ["Hello ", "there."]);
  const ended = await events.next((e) => e.type === "call.ended");
  assert.deepEqual(ended.usage, { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 });
  await events.next(isIdle(id));

  const loaded = await call(app.url, "GET", `/sessions/${id}`);
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body.session.title, "Hi");
  assert.deepEqual(loaded.body.messages, [
    { role: "user", content: [{ type: "text", text: "Hi" }] },
    { role: "assistant", content: [{ type: "text", text: "Hello there." }] },
  ]);
  assert.deepEqual(loaded.body.meta.map((m: { from: string }) => m.from), ["user", "model"]);

  const calls = await call(app.url, "GET", `/sessions/${id}/calls`);
  assert.equal(calls.body.calls.length, 1);
  assert.equal(calls.body.calls[0].pieceTexts, undefined);
  const one = await call(app.url, "GET", `/sessions/${id}/calls/1`);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.call.pieceTexts, ["Be brief.\n"]);
  assert.deepEqual(one.body.call.pieces[0].source, { id: setup.context, label: "Rules" });
  assert.deepEqual(one.body.call.messages, { count: 1, lastParts: 1 });
  assert.deepEqual(one.body.call.outcome, { kind: "done", reason: "end" });
  assert.deepEqual(one.body.call.routePieces, []);

  assert.equal((await call(app.url, "GET", `/sessions/${id}/calls/2`)).status, 404);
  assert.equal((await call(app.url, "GET", `/sessions/${id}/calls/zero`)).status, 400);

  const listed = await call(app.url, "GET", `/sessions?environment=${setup.environment}`);
  assert.deepEqual(listed.body.sessions.map((s: { id: string }) => s.id), [id]);
  assert.deepEqual((await call(app.url, "GET", "/sessions?environment=env_none")).body.sessions, []);
  assert.equal((await call(app.url, "GET", "/sessions")).body.sessions.length, 1);
});

test("rename, draft, and plain errors for what does not exist or is not allowed", async (t) => {
  const app = await startTestApp(t, { fakeProvider: { answer: QUICK } });
  const setup = await makeChatSetup(app.url);
  const id = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent, title: "Plans" })).body.session.id;
  const events = await readEvents(`${app.url}/events?session=${id}`);
  t.after(() => events.close());

  const renamed = await call(app.url, "PUT", `/sessions/${id}/title`, { title: "  New   name " });
  assert.equal(renamed.body.session.title, "New name");
  assert.equal((await call(app.url, "PUT", `/sessions/${id}/title`, { title: " " })).status, 400);

  assert.equal((await call(app.url, "PUT", `/sessions/${id}/draft`, { text: "half a thought" })).status, 200);
  assert.equal((await events.next((e) => e.type === "session.draft")).text, "half a thought");
  assert.deepEqual((await call(app.url, "GET", `/sessions/${id}/draft`)).body, { text: "half a thought" });
  assert.equal((await call(app.url, "GET", `/sessions/${id}`)).body.draft, "half a thought");

  const missing = await call(app.url, "GET", "/sessions/ses_3kq9x2m7abtz");
  assert.equal(missing.status, 404);
  assert.match(missing.body.error, /no session/);
  assert.equal((await call(app.url, "GET", "/sessions/nonsense")).status, 404);
  assert.equal((await call(app.url, "POST", `/sessions/${id}/messages`, { text: "  " })).status, 400);
  assert.equal((await call(app.url, "POST", `/sessions/${id}/messages`, { text: 5 })).status, 400);
  const onContext = await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.context });
  assert.equal(onContext.status, 400);
  assert.match(onContext.body.error, /context module/);
  assert.equal((await call(app.url, "POST", `/sessions/${id}/tool-calls/call_1/cancel`)).body.cancelled, false);
});

test("words sent while a turn runs are queued; send now calls again with them; stop ends it and keeps them", async (t) => {
  const app = await startTestApp(t, { fakeProvider: { answer: SLOW } });
  const setup = await makeChatSetup(app.url);
  const id = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id;
  const events = await readEvents(`${app.url}/events?session=${id}`);
  t.after(() => events.close());

  assert.equal((await call(app.url, "POST", `/sessions/${id}/messages`, { text: "first" })).body.queued, false);
  assert.equal((await events.next((e) => e.type === "text.chunk")).text, "Working");

  const second = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "second" });
  assert.equal(second.body.queued, true);
  assert.deepEqual(second.body.session.queued.map((q: { text: string }) => q.text), ["second"]);
  const running = (await call(app.url, "GET", `/sessions/${id}`)).body.session;
  assert.equal(running.state, "running");
  assert.equal(running.queued.length, 1);

  assert.equal((await call(app.url, "POST", `/sessions/${id}/send-now`)).status, 200);
  const again = await events.next((e) => e.type === "call.started" && e.call === 2);
  assert.equal(again.messageCount, 1);
  await events.next((e) => e.type === "text.chunk" && e.call === 2);

  const third = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "third" });
  assert.equal(third.body.queued, true);
  const stopped = await call(app.url, "POST", `/sessions/${id}/stop`);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.session.state, "idle");
  assert.deepEqual(stopped.body.session.queued, []);

  const loaded = (await call(app.url, "GET", `/sessions/${id}`)).body;
  const words = JSON.stringify(loaded.messages);
  assert.match(words, /first/);
  assert.match(words, /second/);
  assert.match(words, /third/);
  assert.match(words, /Working/);
  assert.doesNotMatch(words, /never reached/);
  const calls = (await call(app.url, "GET", `/sessions/${id}/calls`)).body.calls;
  assert.deepEqual(calls.map((c: { outcome: unknown }) => c.outcome), [{ kind: "cut", why: "now" }, { kind: "cut", why: "stop" }]);
});

test("?session= gives only that session's events", async (t) => {
  const app = await startTestApp(t, { fakeProvider: { answer: QUICK } });
  const setup = await makeChatSetup(app.url);
  const make = async () => (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id as string;
  const a = await make();
  const b = await make();
  const onlyA = await readEvents(`${app.url}/events?session=${a}`);
  t.after(() => onlyA.close());
  const all = await readEvents(`${app.url}/events?type=text.chunk`);
  t.after(() => all.close());

  await call(app.url, "POST", `/sessions/${b}/messages`, { text: "to b" });
  await app.sessions.whenIdle(b);
  await call(app.url, "POST", `/sessions/${a}/messages`, { text: "to a" });
  await app.sessions.whenIdle(a);

  await onlyA.next(isIdle(a));
  await assert.rejects(onlyA.next((e) => e.session !== a, 200), /No fitting event/);
  const chunkSessions = [];
  for (let i = 0; i < 4; i++) chunkSessions.push((await all.next()).session);
  assert.deepEqual(chunkSessions, [b, b, a, a]);
});

test("pictures go in as base64 and come back as files of the session", async (t) => {
  const app = await startTestApp(t, { fakeProvider: { answer: QUICK } });
  const setup = await makeChatSetup(app.url);
  const id = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id;

  const sent = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "What is this?", images: [{ data: PIXEL, mediaType: "image/png" }] });
  assert.equal(sent.status, 200);
  await app.sessions.whenIdle(id);
  const first = (await call(app.url, "GET", `/sessions/${id}`)).body.messages[0];
  assert.deepEqual(first.content, [
    { type: "image", path: "images/0001.png", mediaType: "image/png" },
    { type: "text", text: "What is this?" },
  ]);

  const picture = await fetch(`${app.url}/sessions/${id}/images/0001.png`);
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), Buffer.from(PIXEL, "base64"));

  const onlyPicture = await call(app.url, "POST", `/sessions/${id}/messages`, { images: [{ data: PIXEL, mediaType: "image/png" }] });
  assert.equal(onlyPicture.status, 200);
  await app.sessions.whenIdle(id);

  assert.equal((await fetch(`${app.url}/sessions/${id}/images/0009.png`)).status, 404);
  assert.equal((await fetch(`${app.url}/sessions/${id}/images/session.json`)).status, 404);
  assert.equal((await fetch(`${app.url}/sessions/${id}/images/..%2Fsession.json`)).status, 404);
  const notBase64 = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "x", images: [{ data: "data:image/png;base64,AAAA", mediaType: "image/png" }] });
  assert.equal(notBase64.status, 400);
  assert.match(notBase64.body.error, /base64/);
  const wrongType = await call(app.url, "POST", `/sessions/${id}/messages`, { text: "x", images: [{ data: PIXEL, mediaType: "image/tiff" }] });
  assert.equal(wrongType.status, 400);
  assert.match(wrongType.body.error, /PNG, JPEG, GIF or WebP/);
});

test("an agent whose provider is not registered ends in a plain error, and the fake is absent without the flag", async (t) => {
  const app = await startTestApp(t);
  const setup = await makeChatSetup(app.url);
  const id = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id;
  await call(app.url, "POST", `/sessions/${id}/messages`, { text: "Hi" });
  await app.sessions.whenIdle(id);
  const session = (await call(app.url, "GET", `/sessions/${id}`)).body.session;
  assert.equal(session.state, "error");
  assert.match(session.error, /provider "fake", which this app does not know/);
  assert.deepEqual((await call(app.url, "GET", "/providers")).body.providers.map((p: { id: string }) => p.id), ["claude", "gemini"]);
});

test("the usage-limit wait over HTTP: the wish at creation, changing it, carrying on now", async (t) => {
  const resetAt = Date.now() + 3_600_000;
  const app = await startTestApp(t, { fakeProvider: { answer: [{ type: "error", message: "Usage limit reached", retryable: false, usageLimit: { resetAt } }] } });
  const setup = await makeChatSetup(app.url, "Be brief.\n");
  const created = await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent, carryOnAtReset: false });
  const id = created.body.session.id as string;
  assert.equal(created.body.session.carryOnAtReset, false);
  assert.equal((await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent, carryOnAtReset: "no" })).status, 400);

  const events = await readEvents(`${app.url}/events?session=${id}`);
  t.after(() => events.close());
  await call(app.url, "POST", `/sessions/${id}/messages`, { text: "Hi" });
  const limit = await events.next((e) => e.type === "turn.limit");
  assert.equal(limit.until, resetAt);
  assert.equal(limit.carryOnAt, null);
  assert.equal((await call(app.url, "GET", `/sessions/${id}`)).body.session.state, "waiting_reset");

  const wish = await call(app.url, "PUT", `/sessions/${id}/carry-on-at-reset`, { carryOnAtReset: true });
  assert.equal(wish.status, 200);
  assert.equal(wish.body.session.carryOnAtReset, true);
  assert.equal(wish.body.session.limit.carryOnAt, resetAt + 30_000);
  assert.equal((await call(app.url, "PUT", `/sessions/${id}/carry-on-at-reset`, { carryOnAtReset: 1 })).status, 400);

  const carried = await call(app.url, "POST", `/sessions/${id}/carry-on`);
  assert.equal(carried.status, 200);
  assert.equal((await events.next((e) => e.type === "turn.carryOn")).why, "user");
  await events.next((e) => e.type === "turn.limit" && (e.at as number) >= (carried.body.session.updatedAt as number));
  await call(app.url, "POST", `/sessions/${id}/stop`);
  assert.equal((await call(app.url, "POST", `/sessions/${id}/carry-on`)).status, 409);
});

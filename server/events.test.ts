import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createEventStream } from "./events.ts";
import type { EventStreamOptions } from "./events.ts";
import { readEvents, waitUntil } from "./testing.ts";

async function serve(options: EventStreamOptions = {}) {
  const stream = createEventStream({ log: () => {}, ...options });
  const server = http.createServer((request, response) => {
    stream.open(request, response, new URL(request.url ?? "/", "http://127.0.0.1"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => { stream.close(); server.closeAllConnections(); server.close(() => resolve()); });
  return { stream, base, close };
}

test("a published event reaches every open page, in order", async (t) => {
  const s = await serve();
  t.after(s.close);
  const a = await readEvents(`${s.base}/events`);
  const b = await readEvents(`${s.base}/events`);
  t.after(() => { a.close(); b.close(); });
  await waitUntil(() => s.stream.clientCount() === 2, 3000, "two streams");

  const before = Date.now();
  s.stream.publish({ type: "session.changed", id: "s1", text: "two\nlines" });
  s.stream.publish({ type: "other", n: 2, at: 5 });
  for (const reader of [a, b]) {
    const { at, ...first } = await reader.next();
    assert.deepEqual(first, { type: "session.changed", id: "s1", text: "two\nlines" });
    assert.ok(typeof at === "number" && at >= before && at <= Date.now(), "every event carries its time");
    assert.deepEqual(await reader.next(), { type: "other", n: 2, at: 5 }, "a time given by the sender is kept");
  }
});

test("a stream can ask for some types only, or one session only", async (t) => {
  const s = await serve();
  t.after(s.close);
  const only = await readEvents(`${s.base}/events?type=wanted,also`);
  const session = await readEvents(`${s.base}/events?session=s7`);
  t.after(() => { only.close(); session.close(); });
  await waitUntil(() => s.stream.clientCount() === 2);
  s.stream.publish({ type: "unwanted", at: 1 });
  s.stream.publish({ type: "also", n: 1, at: 1 });
  s.stream.publish({ type: "message", session: "s8", at: 1 });
  s.stream.publish({ type: "message", session: "s7", at: 1 });
  assert.deepEqual(await only.next(), { type: "also", n: 1, at: 1 });
  assert.deepEqual(await session.next(), { type: "message", session: "s7", at: 1 });
});

test("pings keep the full stream visibly alive", async (t) => {
  const s = await serve({ pingMs: 30 });
  t.after(s.close);
  const reader = await readEvents(`${s.base}/events`);
  t.after(() => reader.close());
  const ping = await reader.next((e) => e.type === "ping");
  assert.equal(typeof ping.at, "number");
});

test("a page that leaves is forgotten; close ends every stream", async (t) => {
  const s = await serve();
  t.after(s.close);
  const leaving = await readEvents(`${s.base}/events`);
  const staying = await readEvents(`${s.base}/events`);
  await waitUntil(() => s.stream.clientCount() === 2);
  leaving.close();
  await waitUntil(() => s.stream.clientCount() === 1, 3000, "the left page to be forgotten");
  s.stream.close();
  await staying.ended;
  assert.equal(s.stream.clientCount(), 0);
});

test("publish refuses an event without a type", () => {
  const stream = createEventStream({ log: () => {} });
  try {
    assert.throws(() => stream.publish({ type: "" }), /needs a type/);
    assert.throws(() => stream.publish({} as { type: string }), /needs a type/);
  } finally {
    stream.close();
  }
});

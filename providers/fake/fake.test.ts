import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeProvider, fakeModel } from "./fake.ts";
import type { ProviderEvent, ProviderRequest } from "../types.ts";

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "fake-model",
    effort: "low",
    pieces: [
      { text: "First piece", source: { id: "m1", label: "Module one" }, cachePin: "1h" },
      { text: "Second piece", source: { id: "m2", label: "Module two" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    ...overrides,
  };
}

const never = new AbortController().signal;

test("plays text chunks and usage, then ends with done", async () => {
  const fake = createFakeProvider({
    answers: [[
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "usage", input: 10, cacheRead: 4, cacheWrite: 6, output: 2 },
    ]],
  });
  assert.deepEqual(await collect(fake.send(request(), never)), [
    { type: "text", text: "Hel" },
    { type: "text", text: "lo" },
    { type: "usage", input: 10, cacheRead: 4, cacheWrite: 6, output: 2 },
    { type: "done", reason: "end" },
  ]);
});

test("a scripted tool call ends with done toolUse", async () => {
  const fake = createFakeProvider({
    answers: [[{ type: "toolCall", id: "call-1", name: "read_file", input: { path: "notes.txt" } }]],
  });
  const events = await collect(fake.send(request(), never));
  assert.deepEqual(events, [
    { type: "toolCall", id: "call-1", name: "read_file", input: { path: "notes.txt" } },
    { type: "done", reason: "toolUse" },
  ]);
});

test("a scripted error ends the stream with no done after it", async () => {
  const fake = createFakeProvider({
    answers: [[{ type: "text", text: "partial" }, { type: "error", message: "overloaded", retryable: true }]],
  });
  assert.deepEqual(await collect(fake.send(request(), never)), [
    { type: "text", text: "partial" },
    { type: "error", message: "overloaded", retryable: true },
  ]);
});

test("a scripted done reason is kept as given", async () => {
  const fake = createFakeProvider({ answers: [[{ type: "text", text: "cut" }, { type: "done", reason: "maxTokens" }]] });
  const events = await collect(fake.send(request(), never));
  assert.deepEqual(events.at(-1), { type: "done", reason: "maxTokens" });
  assert.equal(events.length, 2);
});

test("records every request with the exact pieces in their order", async () => {
  const fake = createFakeProvider({ answers: [[{ type: "text", text: "one" }], [{ type: "text", text: "two" }]] });
  const first = request();
  await collect(fake.send(first, never));
  await collect(fake.send(request({ effort: "high", pieces: [] }), never));
  assert.equal(fake.requests.length, 2);
  assert.deepEqual(fake.requests[0]?.pieces, [
    { text: "First piece", source: { id: "m1", label: "Module one" }, cachePin: "1h" },
    { text: "Second piece", source: { id: "m2", label: "Module two" } },
  ]);
  assert.equal(fake.requests[1]?.effort, "high");
  assert.deepEqual(fake.requests[1]?.pieces, []);
});

test("the record is a copy taken at send time", async () => {
  const fake = createFakeProvider({ answers: [[]] });
  const sent = request();
  const stream = fake.send(sent, never);
  sent.pieces.reverse();
  sent.messages.push({ role: "assistant", content: [{ type: "text", text: "added later" }] });
  await collect(stream);
  assert.equal(fake.requests[0]?.pieces[0]?.text, "First piece");
  assert.equal(fake.requests[0]?.messages.length, 1);
});

test("records the request even if the stream is never read", () => {
  const fake = createFakeProvider({ answers: [[]] });
  fake.send(request(), never);
  assert.equal(fake.requests.length, 1);
});

test("answers are used one per send, in order", async () => {
  const fake = createFakeProvider({ answers: [[{ type: "text", text: "A" }], [{ type: "text", text: "B" }]] });
  assert.equal(fake.answersLeft(), 2);
  assert.deepEqual((await collect(fake.send(request(), never)))[0], { type: "text", text: "A" });
  assert.deepEqual((await collect(fake.send(request(), never)))[0], { type: "text", text: "B" });
  assert.equal(fake.answersLeft(), 0);
});

test("a send beyond the script yields an error event instead of throwing", async () => {
  const fake = createFakeProvider({ answers: [] });
  const events = await collect(fake.send(request(), never));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "error");
  assert.match(events[0]?.type === "error" ? events[0].message : "", /no answer for request 1/);
});

test("refuses a script with steps after done or error", () => {
  assert.throws(
    () => createFakeProvider({ answers: [[{ type: "done", reason: "end" }, { type: "text", text: "late" }]] }),
    /steps after its done event/,
  );
});

test("an abort during a wait ends the stream with done stopped", async () => {
  const fake = createFakeProvider({
    answers: [[{ type: "text", text: "before" }, { type: "wait", ms: 10_000 }, { type: "text", text: "after" }]],
  });
  const controller = new AbortController();
  const events: ProviderEvent[] = [];
  const started = Date.now();
  for await (const event of fake.send(request(), controller.signal)) {
    events.push(event);
    if (event.type === "text") controller.abort();
  }
  assert.ok(Date.now() - started < 5_000, "the wait must end at the abort");
  assert.deepEqual(events, [{ type: "text", text: "before" }, { type: "done", reason: "stopped" }]);
});

test("an already aborted signal yields only done stopped", async () => {
  const fake = createFakeProvider({ answers: [[{ type: "text", text: "never shown" }]] });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await collect(fake.send(request(), controller.signal)), [{ type: "done", reason: "stopped" }]);
});

test("a short wait passes and the answer goes on", async () => {
  const fake = createFakeProvider({ answers: [[{ type: "wait", ms: 5 }, { type: "text", text: "late" }]] });
  assert.deepEqual(await collect(fake.send(request(), never)), [
    { type: "text", text: "late" },
    { type: "done", reason: "end" },
  ]);
});

test("offers the default model, or the models it was given", async () => {
  assert.deepEqual(await createFakeProvider({ answers: [] }).models(), [fakeModel]);
  const custom = { id: "m", label: "M", efforts: [], supports: { cachePins: false, images: false, thinking: false } };
  assert.deepEqual(await createFakeProvider({ answers: [], models: [custom] }).models(), [custom]);
});

test("changing the script after making the provider does not change its answers", async () => {
  const answers = [[{ type: "text" as const, text: "kept" }]];
  const fake = createFakeProvider({ answers });
  answers[0]?.push({ type: "text", text: "added later" });
  assert.deepEqual(await collect(fake.send(request(), never)), [
    { type: "text", text: "kept" },
    { type: "done", reason: "end" },
  ]);
});

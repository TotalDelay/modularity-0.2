import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createGeminiProvider } from "./gemini.ts";
import type { GeminiRoute } from "./route.ts";
import { collect, hangingResponse, jsonResponse, scriptedFetch, sseResponse } from "./testing.ts";
import type { FetchAnswer } from "./testing.ts";
import type { ProviderRequest } from "../types.ts";

/** A route for tests: sends the shared body unchanged to a made-up address. */
function testRoute(refused: number[] = []): GeminiRoute {
  return {
    label: "test",
    models: () => Promise.resolve([]),
    prepare: (request) =>
      Promise.resolve({ url: `https://example.invalid/${request.model}`, headers: {}, body: JSON.stringify(request.body) }),
    unwrap: (frame) => frame as never,
    signInRefused: (status) => {
      refused.push(status);
    },
  };
}

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "gemini-test",
    effort: "medium",
    pieces: [{ text: "Be brief.", source: { id: "m1", label: "Rules" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    ...overrides,
  };
}

function provider(answers: FetchAnswer[], refused: number[] = []) {
  const fetch = scriptedFetch(answers);
  return { fetch, gemini: createGeminiProvider({ signIn: testRoute(refused), fetch }) };
}

const never = new AbortController().signal;
const text = (t: string, extra: object = {}) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] }, ...extra }] });

test("plain text streams as text events, then usage and done end", async () => {
  const { gemini } = provider([sseResponse([
    text("Hel"),
    text("lo there"),
    { ...text("!", { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } },
  ])]);
  assert.deepEqual(await collect(gemini.send(request(), never)), [
    { type: "text", text: "Hel" },
    { type: "text", text: "lo there" },
    { type: "text", text: "!" },
    { type: "usage", input: 12, cacheRead: 0, cacheWrite: 0, output: 3 },
    { type: "done", reason: "end" },
  ]);
});

test("thoughts with signatures and a tool call come out complete, and end with toolUse", async () => {
  const { gemini } = provider([sseResponse([
    { candidates: [{ content: { parts: [{ text: "Let me ", thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: "look.", thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: "Checking.", thoughtSignature: "sig-text" }] } }] },
    { candidates: [{ content: { parts: [
      { functionCall: { name: "read_file", args: { path: "a.txt" } }, thoughtSignature: "sig-call" },
      { functionCall: { id: "given-id", name: "list", args: {} } },
    ] }, finishReason: "STOP" }] },
  ])]);
  const events = await collect(gemini.send(request(), never));
  const first = events[4];
  assert.ok(first?.type === "toolCall");
  assert.match(first.id, /^call_/);
  assert.deepEqual(events, [
    { type: "thinking", text: "Let me " },
    { type: "thinking", text: "look." },
    { type: "thinking", text: "", signature: "google:sig-text" },
    { type: "text", text: "Checking." },
    { type: "toolCall", id: first.id, name: "read_file", input: { path: "a.txt" }, signature: "google:sig-call" },
    { type: "toolCall", id: "given-id", name: "list", input: {}, signature: "google:" },
    { type: "done", reason: "toolUse" },
  ]);
});

test("pieces become the system part in exactly their order, with no text added and pins ignored", async () => {
  const { gemini, fetch } = provider([sseResponse([text("ok", { finishReason: "STOP" })])]);
  await collect(gemini.send(request({
    pieces: [
      { text: "Third module text", source: { id: "c", label: "C" }, cachePin: "1h" },
      { text: "First module text", source: { id: "a", label: "A" } },
      { text: "Second module text", source: { id: "b", label: "B" }, cachePin: "5m" },
    ],
    tools: [{ name: "run", description: "Runs a command", inputSchema: { type: "object", properties: {} } }],
  }), never));
  const body = JSON.parse(fetch.calls[0]!.body);
  assert.deepEqual(body.systemInstruction, {
    parts: [{ text: "Third module text" }, { text: "First module text" }, { text: "Second module text" }],
  });
  assert.deepEqual(body.contents, [{ role: "user", parts: [{ text: "Hello" }] }]);
  assert.deepEqual(body.tools, [{ functionDeclarations: [{ name: "run", description: "Runs a command", parameters: { type: "object", properties: {} } }] }]);
  assert.deepEqual(Object.keys(body).sort(), ["contents", "generationConfig", "systemInstruction", "tools"]);
  assert.ok(!fetch.calls[0]!.body.includes("cachePin") && !fetch.calls[0]!.body.includes("1h"));
});

test("usage: cached tokens are read from the cache, thinking counts as output, the last report wins", async () => {
  const { gemini } = provider([sseResponse([
    { ...text("a"), usageMetadata: { promptTokenCount: 100 } },
    { ...text("b", { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 } },
  ])]);
  const events = await collect(gemini.send(request(), never));
  assert.deepEqual(events.filter((e) => e.type === "usage"), [{ type: "usage", input: 60, cacheRead: 40, cacheWrite: 0, output: 15 }]);
});

test("an error status becomes an error event; 429 and 5xx may be retried, 400 not", async () => {
  const busy = { error: { code: 429, message: "Resource has been exhausted", status: "RESOURCE_EXHAUSTED" } };
  const { gemini } = provider([
    jsonResponse(busy, 429),
    jsonResponse({ error: { code: 400, message: "Invalid argument" } }, 400),
    new Response("upstream down", { status: 503 }),
  ]);
  const [first] = await collect(gemini.send(request(), never));
  assert.deepEqual(first, { type: "error", message: "Gemini (test, gemini-test): Google answered with status 429: Resource has been exhausted", retryable: true });
  assert.deepEqual(await collect(gemini.send(request(), never)), [
    { type: "error", message: "Gemini (test, gemini-test): Google answered with status 400: Invalid argument", retryable: false },
  ]);
  const [third] = await collect(gemini.send(request(), never));
  assert.equal(third?.type === "error" && third.retryable, true);
});

test("a refused sign-in tells the route, and may be retried", async () => {
  const refused: number[] = [];
  const { gemini } = provider([jsonResponse({ error: { code: 401, message: "Invalid credentials" } }, 401)], refused);
  const events = await collect(gemini.send(request(), never));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type === "error" && events[0].retryable, true);
  assert.deepEqual(refused, [401]);
});

test("aborting mid-stream ends with done stopped and nothing after it", async () => {
  const { gemini } = provider([hangingResponse([text("Partial ")])]);
  const controller = new AbortController();
  const events = [];
  for await (const event of gemini.send(request(), controller.signal)) {
    events.push(event);
    if (event.type === "text") controller.abort();
  }
  assert.deepEqual(events, [{ type: "text", text: "Partial " }, { type: "done", reason: "stopped" }]);
});

test("an already aborted signal makes no call", async () => {
  const { gemini, fetch } = provider([]);
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await collect(gemini.send(request(), controller.signal)), [{ type: "done", reason: "stopped" }]);
  assert.equal(fetch.calls.length, 0);
});

test("an abort while the call is being made ends with done stopped", async () => {
  const controller = new AbortController();
  const { gemini } = provider([(_call, init) => {
    controller.abort();
    return Promise.reject(init.signal?.reason ?? new Error("aborted"));
  }]);
  assert.deepEqual(await collect(gemini.send(request(), controller.signal)), [{ type: "done", reason: "stopped" }]);
});

test("a network failure is an error that may be retried", async () => {
  const { gemini } = provider([() => Promise.reject(new TypeError("fetch failed"))]);
  const events = await collect(gemini.send(request(), never));
  assert.deepEqual(events, [{ type: "error", message: "Gemini (test, gemini-test): could not reach Google: fetch failed", retryable: true }]);
});

test("an error inside the stream ends it with an error event", async () => {
  const { gemini } = provider([sseResponse([text("Start"), { error: { code: 503, message: "The model is overloaded." } }, text("never seen")])]);
  assert.deepEqual(await collect(gemini.send(request(), never)), [
    { type: "text", text: "Start" },
    { type: "error", message: "Gemini (test, gemini-test): The model is overloaded.", retryable: true },
  ]);
});

test("finish reasons map to done reasons", async () => {
  const cases: [object, object][] = [
    [text("x", { finishReason: "MAX_TOKENS" }), { type: "done", reason: "maxTokens" }],
    [text("x", { finishReason: "SAFETY", finishMessage: "Blocked for safety" }), {
      type: "done", reason: "refused",
      refusal: { category: "SAFETY", explanation: "Blocked for safety", raw: '{"finishReason":"SAFETY","finishMessage":"Blocked for safety"}' },
    }],
    [{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }, {
      type: "done", reason: "refused", refusal: { category: "PROHIBITED_CONTENT", raw: '{"blockReason":"PROHIBITED_CONTENT"}' },
    }],
    [text("x", { finishReason: "OTHER" }), { type: "done", reason: "end" }],
  ];
  for (const [chunk, expected] of cases) {
    const { gemini } = provider([sseResponse([chunk])]);
    assert.deepEqual((await collect(gemini.send(request(), never))).at(-1), expected);
  }
  const { gemini } = provider([sseResponse([text("x", { finishReason: "MALFORMED_FUNCTION_CALL", finishMessage: "bad args" })])]);
  const last = (await collect(gemini.send(request(), never))).at(-1);
  assert.equal(last?.type, "error");
  assert.equal(last?.type === "error" && last.retryable, true);
});

test("without a finish reason the answer ends with toolUse after a call, else end", async () => {
  const { gemini } = provider([sseResponse([text("no reason")]), sseResponse([{ candidates: [{ content: { parts: [{ functionCall: { name: "x" } }] } }] }])]);
  assert.deepEqual((await collect(gemini.send(request(), never))).at(-1), { type: "done", reason: "end" });
  assert.deepEqual((await collect(gemini.send(request(), never))).at(-1), { type: "done", reason: "toolUse" });
});

test("a signature on a part of its own goes to the unsigned call after it, or ends the answer", async () => {
  const { gemini } = provider([sseResponse([
    { candidates: [{ content: { parts: [{ text: "", thoughtSignature: "for-the-call" }] } }] },
    { candidates: [{ content: { parts: [{ functionCall: { id: "c1", name: "go", args: {} } }] } }] },
    { candidates: [{ content: { parts: [{ text: "", thoughtSignature: "at-the-end" }] }, finishReason: "STOP" }] },
  ])]);
  assert.deepEqual(await collect(gemini.send(request(), never)), [
    { type: "toolCall", id: "c1", name: "go", input: {}, signature: "google:for-the-call" },
    { type: "thinking", text: "", signature: "google:at-the-end" },
    { type: "done", reason: "toolUse" },
  ]);
});

test("the wait Google asks for is in the error message", async () => {
  const delay = { error: { code: 429, message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "31.5s" }] } };
  const { gemini } = provider([jsonResponse(delay, 429), new Response("busy", { status: 503, headers: { "retry-after": "20" } })]);
  const [first] = await collect(gemini.send(request(), never));
  assert.ok(first?.type === "error" && first.message.endsWith("Quota exceeded (retry after 32 s)"));
  const [second] = await collect(gemini.send(request(), never));
  assert.ok(second?.type === "error" && second.message.endsWith("busy (retry after 20 s)"));
});

test("a chunk that is not JSON is an error event", async () => {
  const { gemini } = provider([new Response("data: {broken\n\n", { status: 200 })]);
  const events = await collect(gemini.send(request(), never));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "error");
});

test("a route that cannot sign in gives an error event, not a throw", async () => {
  const route = testRoute();
  route.prepare = () => Promise.reject(new Error("no key"));
  const gemini = createGeminiProvider({ signIn: route, fetch: scriptedFetch([]) });
  assert.deepEqual(await collect(gemini.send(request(), never)), [
    { type: "error", message: "Gemini (test, gemini-test): no key", retryable: false },
  ]);
});

test("the provider has its id, label and the route's models", async () => {
  const gemini = createGeminiProvider({ signIn: testRoute(), fetch: scriptedFetch([]) });
  assert.equal(gemini.id, "gemini");
  assert.equal(gemini.label, "Gemini");
  assert.deepEqual(await gemini.models(), []);
});

test("with the built-in fetch against a local stand-in server, streaming and an abort both work", async () => {
  // The stand-in sends one chunk, waits, then would send the rest; the abort comes in between.
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(text("First"))}\r\n\r\n`);
    const later = setTimeout(() => response.end(`data: ${JSON.stringify(text("Late", { finishReason: "STOP" }))}\n\n`), 2000);
    response.on("close", () => clearTimeout(later));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const local = (_url: string, init: RequestInit) => globalThis.fetch(`http://127.0.0.1:${port}/`, init);
    const gemini = createGeminiProvider({ signIn: testRoute(), fetch: local });
    const controller = new AbortController();
    const events = [];
    for await (const event of gemini.send(request(), controller.signal)) {
      events.push(event);
      if (event.type === "text") controller.abort();
    }
    assert.deepEqual(events, [{ type: "text", text: "First" }, { type: "done", reason: "stopped" }]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("usage has the shared meaning: input without what was read from the cache, output with thinking", async () => {
  const { gemini } = provider([sseResponse([
    {
      ...text("ok", { finishReason: "STOP" }),
      usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, toolUsePromptTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
    },
  ])]);
  const events = await collect(gemini.send(request(), never));
  assert.deepEqual(events.find((event) => event.type === "usage"), { type: "usage", input: 240, cacheRead: 800, cacheWrite: 0, output: 15 });
});

test("a used-up quota is the usage limit (not retried, reset from the wait asked for); a short wait is retried", async () => {
  const daily = { error: { code: 429, message: "Quota exceeded for metric: generate_content_requests_per_day", status: "RESOURCE_EXHAUSTED" } };
  const capacity = { error: { code: 429, message: "You have exhausted your capacity on this model. Your quota will reset after 2h30m5s." } };
  const short = { error: { code: 429, message: "Quota exceeded", details: [{ retryDelay: "20s" }] } };
  const { gemini } = provider([jsonResponse(daily, 429), jsonResponse(capacity, 429), jsonResponse(short, 429)]);
  const before = Date.now();
  const [one] = await collect(gemini.send(request(), never));
  assert.deepEqual(one, {
    type: "error", retryable: false, usageLimit: {},
    message: "Gemini (test, gemini-test): the usage limit is reached: Quota exceeded for metric: generate_content_requests_per_day",
  });
  const [two] = await collect(gemini.send(request(), never));
  assert.equal(two?.type === "error" && two.retryable, false);
  const resetAt = two?.type === "error" ? two.usageLimit?.resetAt ?? 0 : 0;
  assert.ok(resetAt >= before + 9005_000 && resetAt <= Date.now() + 9005_000, String(resetAt));
  const [three] = await collect(gemini.send(request(), never));
  assert.equal(three?.type === "error" && three.retryable, true);
  assert.equal(three?.type === "error" && three.usageLimit, undefined);
});

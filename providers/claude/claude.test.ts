import { test } from "node:test";
import assert from "node:assert/strict";
import { createClaudeProvider } from "./claude.ts";
import type { ClaudeSignIn } from "./signin.ts";
import { collect, messageStart, plainRequest, testFetch, testSignIn } from "./testing.ts";

const never = new AbortController().signal;

const textAnswer = [
  messageStart({ input_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }),
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "ping" },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ", world" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];

test("plain text: streams the text, sends the sign-in's headers, ends with done end", async () => {
  const { fetch, seen } = testFetch([{ stream: textAnswer, chunkSize: 13 }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const events = await collect(claude.send(plainRequest(), never));
  assert.deepEqual(events, [
    { type: "usage", input: 12, cacheRead: 0, cacheWrite: 0, output: 1 },
    { type: "text", text: "Hello" },
    { type: "text", text: ", world" },
    { type: "usage", input: 12, cacheRead: 0, cacheWrite: 0, output: 5 },
    { type: "done", reason: "end" },
  ]);
  assert.equal(seen.length, 1);
  const sent = seen[0]!;
  assert.equal(sent.url, "https://api.anthropic.com/v1/messages");
  assert.equal(sent.method, "POST");
  assert.equal(sent.headers["x-api-key"], "test-key");
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  assert.equal(sent.headers["anthropic-beta"], "test-beta");
  const body = sent.body as Record<string, unknown>;
  assert.equal(body.model, "claude-test-1");
  assert.equal(body.stream, true);
  assert.deepEqual(body.messages, [{ role: "user", content: [{ type: "text", text: "Hello" }] }]);
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(body.tools, undefined);
});

test("thinking plus tool call: thinking streams, signature kept, tool call yielded complete", async () => {
  const { fetch, seen } = testFetch([{
    stream: [
      messageStart({ input_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 }),
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Need the " } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "file." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCkYIBxgC+sig/part1" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "==" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "read", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\": \"no" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "tes.md\", \"lines\": [1, 2]}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 61 } },
      { type: "message_stop" },
    ],
    chunkSize: 7,
  }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const tools = [{ name: "read", description: "Reads a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
  const events = await collect(claude.send(plainRequest({ tools }), never));
  assert.deepEqual(events.filter((e) => e.type !== "usage"), [
    { type: "thinking", text: "Need the " },
    { type: "thinking", text: "file." },
    { type: "thinking", text: "", signature: "EqQBCkYIBxgC+sig/part1==" },
    { type: "toolCall", id: "toolu_01", name: "read", input: { path: "notes.md", lines: [1, 2] } },
    { type: "done", reason: "toolUse" },
  ]);
  const body = seen[0]!.body as Record<string, unknown>;
  assert.deepEqual(body.tools, [{ name: "read", description: "Reads a file", input_schema: tools[0]!.inputSchema }]);
});

test("cache pins: each piece its own block in the given order, a mark exactly where pinned", async () => {
  const { fetch, seen } = testFetch([{ stream: textAnswer }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const pieces = [
    { text: "D first", source: { id: "d", label: "D" }, cachePin: "1h" as const },
    { text: "A second", source: { id: "a", label: "A" } },
    { text: "C third", source: { id: "c", label: "C" }, cachePin: "5m" as const },
    { text: "B fourth", source: { id: "b", label: "B" } },
  ];
  await collect(claude.send(plainRequest({ pieces }), never));
  const body = seen[0]!.body as { system: unknown; messages: unknown };
  assert.deepEqual(body.system, [
    { type: "text", text: "D first", cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: "A second" },
    { type: "text", text: "C third", cache_control: { type: "ephemeral", ttl: "5m" } },
    { type: "text", text: "B fourth" },
  ]);
  assert.ok(!JSON.stringify(body.messages).includes("cache_control"), "no cache mark on the messages");
});

test("cache pins: an empty piece is left out and its pin moves to the piece before it", async () => {
  const { fetch, seen } = testFetch([{ stream: textAnswer }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const pieces = [
    { text: "Rules", source: { id: "r", label: "Rules" } },
    { text: "", source: { id: "e", label: "Empty" }, cachePin: "1h" as const },
    { text: "Notes", source: { id: "n", label: "Notes" } },
  ];
  await collect(claude.send(plainRequest({ pieces }), never));
  assert.deepEqual((seen[0]!.body as { system: unknown }).system, [
    { type: "text", text: "Rules", cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: "Notes" },
  ]);
});

test("route blocks of a sign-in come first, without a cache mark; pieces follow unchanged", async () => {
  const { fetch, seen } = testFetch([{ stream: textAnswer }]);
  const signIn: ClaudeSignIn = {
    ...testSignIn,
    prepare: () => Promise.resolve({ headers: {}, betas: [], routeBlocks: ["route block"], query: { beta: "true" } }),
  };
  const claude = createClaudeProvider({ signIn, fetch, baseUrl: "http://127.0.0.1:9" });
  await collect(claude.send(plainRequest({ pieces: [{ text: "Only", source: { id: "o", label: "O" }, cachePin: "5m" }] }), never));
  assert.equal(seen[0]!.url, "http://127.0.0.1:9/v1/messages?beta=true");
  assert.equal(seen[0]!.headers["anthropic-beta"], undefined);
  assert.deepEqual((seen[0]!.body as { system: unknown }).system, [
    { type: "text", text: "route block" },
    { type: "text", text: "Only", cache_control: { type: "ephemeral", ttl: "5m" } },
  ]);
});

test("usage has the shared meaning (input without cache reads and writes, given apart), updated by the end of the answer", async () => {
  const { fetch } = testFetch([{
    stream: [
      messageStart({ input_tokens: 7, cache_read_input_tokens: 18000, cache_creation_input_tokens: 2500, output_tokens: 1 }),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { input_tokens: 7, cache_read_input_tokens: 18000, cache_creation_input_tokens: 2500, output_tokens: 64000 } },
      { type: "message_stop" },
    ],
  }]);
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), never));
  const usages = events.filter((e) => e.type === "usage");
  assert.deepEqual(usages.at(-1), { type: "usage", input: 7, cacheRead: 18000, cacheWrite: 2500, output: 64000 });
  assert.deepEqual(usages[0], { type: "usage", input: 7, cacheRead: 18000, cacheWrite: 2500, output: 1 });
  assert.deepEqual(events.at(-1), { type: "done", reason: "maxTokens" });
});

test("error status: 429 is retryable and names the wait, 400 is not, 529 is", async () => {
  const { fetch } = testFetch([
    { status: 429, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }), headers: { "retry-after": "30" } },
    { status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages: bad" } }) },
    { status: 529, body: "Overloaded" },
  ]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  assert.deepEqual(await collect(claude.send(plainRequest(), never)), [
    { type: "error", message: "Claude 429: Rate limited (Claude asks to wait 30 s)", retryable: true },
  ]);
  assert.deepEqual(await collect(claude.send(plainRequest(), never)), [
    { type: "error", message: "Claude 400: messages: bad", retryable: false },
  ]);
  assert.deepEqual(await collect(claude.send(plainRequest(), never)), [
    { type: "error", message: "Claude 529: Overloaded", retryable: true },
  ]);
});

test("an error event inside the stream ends it as an error", async () => {
  const { fetch } = testFetch([{
    stream: [
      messageStart({ input_tokens: 3, output_tokens: 1 }),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Part" } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ],
  }]);
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), never));
  assert.deepEqual(events.at(-1), { type: "error", message: "Claude: overloaded_error: Overloaded", retryable: true });
  assert.equal(events.filter((e) => e.type === "error" || e.type === "done").length, 1);
});

test("abort mid-stream: the answer ends with done stopped and nothing after it", async () => {
  const { fetch } = testFetch([{ stream: textAnswer.slice(0, 4), holdOpen: true }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const controller = new AbortController();
  const events = [];
  for await (const event of claude.send(plainRequest(), controller.signal)) {
    events.push(event);
    if (event.type === "text") controller.abort();
  }
  assert.deepEqual(events, [
    { type: "usage", input: 12, cacheRead: 0, cacheWrite: 0, output: 1 },
    { type: "text", text: "Hello" },
    { type: "done", reason: "stopped" },
  ]);
});

test("abort before sending: done stopped and no request made", async () => {
  const { fetch, seen } = testFetch([]);
  const controller = new AbortController();
  controller.abort();
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), controller.signal));
  assert.deepEqual(events, [{ type: "done", reason: "stopped" }]);
  assert.equal(seen.length, 0);
});

test("a connection that closes early is a retryable error", async () => {
  const { fetch } = testFetch([{ stream: textAnswer.slice(0, 4) }]);
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), never));
  assert.deepEqual(events.at(-1), { type: "error", message: "The connection to Claude closed before the answer was complete", retryable: true });
});

test("a network failure is a retryable error", async () => {
  const fetch = (() => Promise.reject(new TypeError("fetch failed"))) as typeof globalThis.fetch;
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), never));
  assert.deepEqual(events, [{ type: "error", message: "Could not reach Claude: fetch failed", retryable: true }]);
});

test("a sign-in that cannot sign in is an error that trying again will not fix", async () => {
  const { fetch, seen } = testFetch([]);
  const signIn: ClaudeSignIn = { id: "none", label: "No key", prepare: () => Promise.reject(new Error("No key set")) };
  const events = await collect(createClaudeProvider({ signIn, fetch }).send(plainRequest(), never));
  assert.deepEqual(events, [{ type: "error", message: "Claude sign-in (No key): No key set", retryable: false }]);
  assert.equal(seen.length, 0);
});

test("cut-off tool arguments: dropped when the answer ran out of tokens, an error otherwise", async () => {
  const cut = (stopReason: string) => [
    messageStart({ input_tokens: 1, output_tokens: 1 }),
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_9", name: "write", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"text\": \"unfin" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
  const { fetch } = testFetch([{ stream: cut("max_tokens") }, { stream: cut("tool_use") }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const first = await collect(claude.send(plainRequest(), never));
  assert.ok(!first.some((e) => e.type === "toolCall"));
  assert.deepEqual(first.at(-1), { type: "done", reason: "maxTokens" });
  const second = await collect(claude.send(plainRequest(), never));
  assert.deepEqual(second.at(-1), { type: "error", message: "Claude sent incomplete arguments for the tool write", retryable: true });
});

test("stop reasons: refusal maps to refused, an unknown one to an error", async () => {
  const end = (reason: string) => [messageStart({ input_tokens: 1, output_tokens: 0 }), { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 0 } }, { type: "message_stop" }];
  const { fetch } = testFetch([{ stream: end("refusal") }, { stream: end("something_new") }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  assert.deepEqual((await collect(claude.send(plainRequest(), never))).at(-1), { type: "done", reason: "refused" });
  assert.deepEqual((await collect(claude.send(plainRequest(), never))).at(-1), {
    type: "error",
    message: "Claude ended with an unknown stop reason \"something_new\"",
    retryable: false,
  });
});

test("a refusal the sign-in learns from is sent once more, then reported", async () => {
  const tooOld = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "claude_code_version_too_old" } });
  const { fetch, seen } = testFetch([{ status: 400, body: tooOld }, { stream: textAnswer }, { status: 400, body: tooOld }, { status: 400, body: tooOld }]);
  let learned = 0;
  const signIn: ClaudeSignIn = { ...testSignIn, learnFromRefusal: () => ++learned > 0 };
  const claude = createClaudeProvider({ signIn, fetch });
  assert.deepEqual((await collect(claude.send(plainRequest(), never))).at(-1), { type: "done", reason: "end" });
  assert.equal(seen.length, 2);
  const failed = await collect(claude.send(plainRequest(), never));
  assert.deepEqual(failed, [{ type: "error", message: "Claude 400: claude_code_version_too_old", retryable: false }]);
  assert.equal(seen.length, 4, "only one more attempt per send");
});

test("the built-in fetch against a local server: text streams, abort mid-stream ends with done stopped", async () => {
  const { createServer } = await import("node:http");
  const { sseText } = await import("./testing.ts");
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (request.headers["x-api-key"] !== "test-key") return response.end();
    response.write(sseText(textAnswer.slice(0, 4)));
    if (request.url?.includes("hold")) return; // keeps the answer open until the client goes away
    response.end(sseText(textAnswer.slice(4)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const whole = createClaudeProvider({ signIn: testSignIn, baseUrl: `http://127.0.0.1:${port}` });
    const events = await collect(whole.send(plainRequest(), never));
    assert.equal(events.map((e) => (e.type === "text" ? e.text : "")).join(""), "Hello, world");
    assert.deepEqual(events.at(-1), { type: "done", reason: "end" });

    const held = createClaudeProvider({ signIn: { ...testSignIn, prepare: async () => ({ ...(await testSignIn.prepare({ kind: "models" })), query: { hold: "1" } }) }, baseUrl: `http://127.0.0.1:${port}` });
    const controller = new AbortController();
    const seenEvents = [];
    for await (const event of held.send(plainRequest(), controller.signal)) {
      seenEvents.push(event);
      if (event.type === "text") controller.abort();
    }
    assert.deepEqual(seenEvents.at(-1), { type: "done", reason: "stopped" });
    assert.equal(seenEvents.filter((e) => e.type === "done" || e.type === "error").length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("too many pins: an error that trying again will not fix, and no request made", async () => {
  const { fetch, seen } = testFetch([]);
  const pieces = [1, 2, 3, 4, 5].map((n) => ({ text: `P${n}`, source: { id: `p${n}`, label: `P${n}` }, cachePin: "1h" as const }));
  const events = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest({ pieces }), never));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "error");
  assert.equal(events[0]!.type === "error" && events[0]!.retryable, false);
  assert.equal(seen.length, 0);
});

test("a refusal keeps Claude's stop details; a paused turn is an error", async () => {
  const details = { type: "refusal", category: "cyber", explanation: "This request was declined." };
  const { fetch } = testFetch([
    { stream: [messageStart({ input_tokens: 5, output_tokens: 0 }), { type: "message_delta", delta: { stop_reason: "refusal", stop_details: details }, usage: { output_tokens: 0 } }, { type: "message_stop" }] },
    { stream: [messageStart({ input_tokens: 5, output_tokens: 0 }), { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 3 } }, { type: "message_stop" }] },
  ]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  assert.deepEqual((await collect(claude.send(plainRequest(), never))).at(-1), {
    type: "done",
    reason: "refused",
    refusal: { category: "cyber", explanation: "This request was declined.", raw: JSON.stringify(details) },
  });
  assert.deepEqual((await collect(claude.send(plainRequest(), never))).at(-1), {
    type: "error",
    message: "Claude paused the turn (pause_turn), which this app does not continue",
    retryable: false,
  });
});

test("route pieces: the sign-in's own blocks, labelled, so the app can show them", async () => {
  const signIn: ClaudeSignIn = {
    id: "route",
    label: "Route",
    prepare: () => Promise.resolve({ headers: {}, betas: [], routeBlocks: ["billing line"], query: {} }),
  };
  assert.deepEqual(await createClaudeProvider({ signIn }).routePieces("claude-test-1"), [
    { text: "billing line", source: { id: "signin-route", label: "Route (required by this sign-in route)" } },
  ]);
  assert.deepEqual(await createClaudeProvider({ signIn: testSignIn }).routePieces("claude-test-1"), []);
});

test("a send reports the route's blocks as a routePieces event before the answer; a route without blocks sends none", async () => {
  const { fetch } = testFetch([{ stream: textAnswer }, { stream: textAnswer }]);
  const signIn: ClaudeSignIn = {
    id: "route",
    label: "Route",
    prepare: () => Promise.resolve({ headers: {}, betas: [], routeBlocks: ["billing line"], query: {} }),
  };
  const events = await collect(createClaudeProvider({ signIn, fetch }).send(plainRequest(), never));
  assert.deepEqual(events[0], {
    type: "routePieces",
    pieces: [{ text: "billing line", source: { id: "signin-route", label: "Route (required by this sign-in route)" } }],
  });
  assert.equal(events.filter((event) => event.type === "routePieces").length, 1);
  const plain = await collect(createClaudeProvider({ signIn: testSignIn, fetch }).send(plainRequest(), never));
  assert.equal(plain.some((event) => event.type === "routePieces"), false);
});

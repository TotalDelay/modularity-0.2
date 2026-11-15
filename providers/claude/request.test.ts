import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBody, systemBlocks } from "./request.ts";
import type { ClaudeModel } from "./models.ts";
import { plainRequest } from "./testing.ts";

const readImage = (path: string) => Promise.resolve(`base64-of:${path}`);

test("messages: signatures go back unchanged, unsigned thinking and empty text are left out", async () => {
  const body = await buildBody(plainRequest({
    messages: [
      { role: "user", content: [{ type: "text", text: "Read it" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "A plan", signature: "sig+/==" },
          { type: "thinking", text: "no signature" },
          { type: "thinking", text: "", signature: "redacted:opaque-data" },
          { type: "text", text: "" },
          { type: "text", text: "Reading." },
          { type: "toolCall", id: "toolu_1", name: "read", input: { path: "a.md" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Also this" },
          { type: "toolResult", callId: "toolu_1", content: [{ type: "text", text: "file text" }, { type: "image", path: "/pics/a.png", mediaType: "image/png" }] },
          { type: "toolResult", callId: "toolu_2", content: [{ type: "text", text: "failed" }], isError: true },
        ],
      },
      { role: "assistant", content: [{ type: "thinking", text: "only unsigned" }] },
      { role: "user", content: [{ type: "image", path: "/pics/b.jpg", mediaType: "image/jpeg" }] },
    ],
  }), [], undefined, readImage);
  assert.deepEqual(body.messages, [
    { role: "user", content: [{ type: "text", text: "Read it" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "A plan", signature: "sig+/==" },
        { type: "redacted_thinking", data: "opaque-data" },
        { type: "text", text: "Reading." },
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.md" } },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: "file text" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "base64-of:/pics/a.png" } }],
        },
        { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "failed" }], is_error: true },
        { type: "text", text: "Also this" },
      ],
    },
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "base64-of:/pics/b.jpg" } }] },
  ]);
});

test("nothing is added: no pieces and no route blocks give an empty system part", () => {
  assert.deepEqual(systemBlocks([], []), []);
  assert.deepEqual(systemBlocks([], [{ text: "", source: { id: "e", label: "E" }, cachePin: "5m" }]), []);
});

test("an empty piece's pin keeps the longer time when the piece before is pinned too", () => {
  assert.deepEqual(systemBlocks([], [
    { text: "A", source: { id: "a", label: "A" }, cachePin: "5m" },
    { text: "", source: { id: "e", label: "E" }, cachePin: "1h" },
    { text: "", source: { id: "f", label: "F" }, cachePin: "5m" },
  ]), [{ type: "text", text: "A", cache_control: { type: "ephemeral", ttl: "1h" } }]);
});

const model = (efforts: string[], thinking: ClaudeModel["thinking"]): ClaudeModel => ({
  info: { id: "claude-test-1", label: "Test", efforts, supports: { cachePins: true, images: true, thinking: thinking !== "none" } },
  thinking,
});

test("effort: the asked one when taken, else the highest below, else the lowest; none when the model takes none", async () => {
  const effort = async (m: ClaudeModel | undefined, asked: string) => (await buildBody(plainRequest({ effort: asked }), [], m)).output_config;
  assert.deepEqual(await effort(model(["low", "high", "max"], "adaptive"), "high"), { effort: "high" });
  assert.deepEqual(await effort(model(["low", "high", "max"], "adaptive"), "xhigh"), { effort: "high" });
  assert.deepEqual(await effort(model(["medium", "high"], "adaptive"), "low"), { effort: "medium" });
  assert.equal(await effort(model([], "enabled"), "high"), undefined);
  assert.deepEqual(await effort(undefined, "xhigh"), { effort: "xhigh" });
});

test("thinking: adaptive, a budget by effort, or none, as the model takes it", async () => {
  const adaptive = await buildBody(plainRequest(), [], model(["medium"], "adaptive"));
  assert.deepEqual(adaptive.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(adaptive.context_management, { edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
  const budget = await buildBody(plainRequest({ effort: "high" }), [], model([], "enabled"));
  assert.deepEqual(budget.thinking, { type: "enabled", budget_tokens: 16000 });
  const none = await buildBody(plainRequest(), [], model([], "none"));
  assert.equal(none.thinking, undefined);
  assert.equal(none.context_management, undefined);
});

test("a picture that cannot be read makes the request fail with the reason", async () => {
  await assert.rejects(
    buildBody(plainRequest({ messages: [{ role: "user", content: [{ type: "image", path: "/no/such/picture.png", mediaType: "image/png" }] }] }), [], undefined),
    /ENOENT/,
  );
});

test("assistant messages are ordered thinking, text, tool calls, keeping the order within each", async () => {
  const body = await buildBody(plainRequest({
    messages: [{
      role: "assistant",
      content: [
        { type: "text", text: "first text" },
        { type: "toolCall", id: "t1", name: "a", input: {} },
        { type: "thinking", text: "think", signature: "s1" },
        { type: "text", text: "second text" },
        { type: "toolCall", id: "t2", name: "b", input: {} },
      ],
    }],
  }), [], undefined);
  assert.deepEqual(body.messages[0]!.content.map((b) => b.type === "text" ? b.text : b.type === "tool_use" ? b.id : b.type), [
    "thinking",
    "first text",
    "second text",
    "t1",
    "t2",
  ]);
});

test("a message's pin marks its last block that can carry one, or the nearest block before it", async () => {
  const body = await buildBody(plainRequest({
    pieces: [{ text: "Rules", source: { id: "r", label: "R" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Q1" }], cachePin: "1h" },
      { role: "assistant", content: [{ type: "text", text: "A1" }, { type: "thinking", text: "later thought", signature: "s" }] },
      { role: "user", content: [{ type: "toolResult", callId: "t", content: [{ type: "text", text: "out" }] }, { type: "text", text: "Q2" }], cachePin: "5m" },
      { role: "assistant", content: [{ type: "thinking", text: "only thought", signature: "s2" }], cachePin: "5m" },
    ],
  }), [], undefined);
  const marked = JSON.stringify(body.messages);
  assert.deepEqual(body.messages[0]!.content, [{ type: "text", text: "Q1", cache_control: { type: "ephemeral", ttl: "1h" } }]);
  assert.deepEqual(body.messages[2]!.content[1], { type: "text", text: "Q2", cache_control: { type: "ephemeral", ttl: "5m" } });
  assert.equal(marked.split("cache_control").length - 1, 2, "the thinking-only message's pin falls on Q2, already marked");
  assert.equal(body.system[0]!.cache_control, undefined);

  const first = await buildBody(plainRequest({
    pieces: [{ text: "Rules", source: { id: "r", label: "R" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "" }], cachePin: "1h" }],
  }), [], undefined);
  assert.deepEqual(first.system, [{ type: "text", text: "Rules", cache_control: { type: "ephemeral", ttl: "1h" } }]);
  assert.deepEqual(first.messages, []);
});

test("more than 4 pins is refused with a message, never dropped", async () => {
  const pin = (n: number) => ({ text: `P${n}`, source: { id: `p${n}`, label: `P${n}` }, cachePin: "5m" as const });
  await assert.doesNotReject(buildBody(plainRequest({ pieces: [pin(1), pin(2), pin(3), pin(4)] }), [], undefined));
  await assert.rejects(
    buildBody(plainRequest({ pieces: [pin(1), pin(2), pin(3)], messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], cachePin: "5m" }, { role: "assistant", content: [{ type: "text", text: "Yo" }], cachePin: "5m" }] }), [], undefined),
    /Claude takes at most 4 cache pins in one request; this one has 5\. Remove 1\./,
  );
});

test("parts another provider made: thinking left out, tool calls and results as text, pictures kept", async () => {
  const body = await buildBody(plainRequest({
    messages: [
      { role: "user", content: [{ type: "text", text: "Look" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Gemini's notes", signature: "google:abc", provider: "gemini" },
          { type: "toolCall", id: "fc_1", name: "shot", input: {}, signature: "google:def", provider: "gemini" },
          { type: "toolCall", id: "fc_2", name: "run", input: { command: "x" }, provider: "gemini" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "toolResult", callId: "fc_1", content: [{ type: "text", text: "a picture" }, { type: "image", path: "/pics/s.png", mediaType: "image/png" }] },
          { type: "toolResult", callId: "fc_2", content: [{ type: "text", text: "no such command" }], isError: true },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Mine", signature: "claude-sig", provider: "claude" },
          { type: "toolCall", id: "toolu_9", name: "run", input: {}, provider: "claude" },
        ],
      },
      { role: "user", content: [{ type: "toolResult", callId: "toolu_9", content: [{ type: "text", text: "ok" }] }] },
    ],
  }), [], undefined, readImage);
  assert.deepEqual(body.messages.slice(1), [
    {
      role: "assistant",
      content: [
        { type: "text", text: "[Called tool shot with {}]" },
        { type: "text", text: "[Called tool run with {\"command\":\"x\"}]" },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "[Tool shot result]: a picture" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "base64-of:/pics/s.png" } },
        { type: "text", text: "[Tool run error]: no such command" },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Mine", signature: "claude-sig" }, { type: "tool_use", id: "toolu_9", name: "run", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: [{ type: "text", text: "ok" }] }] },
  ]);
});

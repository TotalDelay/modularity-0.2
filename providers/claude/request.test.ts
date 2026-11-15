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

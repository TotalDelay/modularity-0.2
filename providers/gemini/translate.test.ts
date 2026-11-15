import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standInSignature, toContents, toGeminiRequest, TranslateError } from "./translate.ts";
import type { Message } from "../types.ts";

test("an answer read from Google goes back with its signatures where Google put them", async () => {
  // As the stream reported it: thinking, a signature before the text, a signed call, an end signature.
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
    { role: "assistant", content: [
      { type: "thinking", text: "Let me look.", signature: "google:sig-text" },
      { type: "text", text: "Checking." },
      { type: "toolCall", id: "call_1", name: "read_file", input: { path: "a.txt" }, signature: "google:sig-call" },
    ] },
    { role: "user", content: [{ type: "toolResult", callId: "call_1", content: [{ type: "text", text: "hello" }] }] },
    { role: "assistant", content: [{ type: "text", text: "It says hello." }, { type: "thinking", text: "", signature: "google:sig-end" }] },
  ];
  assert.deepEqual(await toContents(messages), [
    { role: "user", parts: [{ text: "Read a.txt" }] },
    { role: "model", parts: [
      { text: "Checking.", thoughtSignature: "sig-text" },
      { thoughtSignature: "sig-call", functionCall: { id: "call_1", name: "read_file", args: { path: "a.txt" } } },
    ] },
    { role: "user", parts: [{ functionResponse: { id: "call_1", name: "read_file", response: { output: "hello" } } }] },
    { role: "model", parts: [{ text: "It says hello." }, { text: "", thoughtSignature: "sig-end" }] },
  ]);
});

test("signatures from another provider are never sent; its tool calls get Google's stand-in", async () => {
  const contents = await toContents([
    { role: "user", content: [{ type: "text", text: "Hi" }] },
    { role: "assistant", content: [
      { type: "thinking", text: "Other maker's thinking", signature: "EqQBCkYIBxgCKkB" },
      { type: "toolCall", id: "toolu_1", name: "list", input: {}, signature: "EqQBother" },
    ] },
    { role: "user", content: [{ type: "toolResult", callId: "toolu_1", content: [{ type: "text", text: "boom" }], isError: true }] },
  ]);
  assert.deepEqual(contents[1], {
    role: "model",
    parts: [{ thoughtSignature: standInSignature, functionCall: { id: "toolu_1", name: "list", args: {} } }],
  });
  assert.deepEqual(contents[2], {
    role: "user",
    parts: [{ functionResponse: { id: "toolu_1", name: "list", response: { error: "boom" } } }],
  });
});

test("tool answers come first and together, their pictures after them, then the rest", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gemini-translate-"));
  try {
    const picture = join(folder, "p.png");
    await writeFile(picture, Buffer.from([1, 2, 3]));
    const contents = await toContents([
      { role: "assistant", content: [
        { type: "toolCall", id: "a", name: "shot", input: {}, signature: "google:s" },
        { type: "toolCall", id: "b", name: "shot", input: {}, signature: "google:" },
      ] },
      { role: "user", content: [
        { type: "toolResult", callId: "a", content: [{ type: "text", text: "one" }, { type: "image", path: picture, mediaType: "image/png" }] },
        { type: "text", text: "Look at both" },
        { type: "toolResult", callId: "b", content: [{ type: "image", path: picture, mediaType: "image/png" }] },
      ] },
    ]);
    assert.deepEqual(contents[0]?.parts, [
      { thoughtSignature: "s", functionCall: { id: "a", name: "shot", args: {} } },
      { functionCall: { id: "b", name: "shot", args: {} } },
    ]);
    const picturePart = { inlineData: { mimeType: "image/png", data: "AQID" } };
    assert.deepEqual(contents[1]?.parts, [
      { functionResponse: { id: "a", name: "shot", response: { output: "one" } } },
      { functionResponse: { id: "b", name: "shot", response: { output: "" } } },
      picturePart,
      picturePart,
      { text: "Look at both" },
    ]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("turns of the same role next to each other are joined", async () => {
  const contents = await toContents([
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "user", content: [{ type: "text", text: "two" }] },
  ]);
  assert.deepEqual(contents, [{ role: "user", parts: [{ text: "one" }, { text: "two" }] }]);
});

test("a broken conversation or a missing picture is reported, not sent", async () => {
  await assert.rejects(
    toContents([{ role: "user", content: [{ type: "toolResult", callId: "nope", content: [] }] }]),
    TranslateError,
  );
  await assert.rejects(
    toContents([{ role: "user", content: [{ type: "image", path: join(tmpdir(), "does-not-exist.png"), mediaType: "image/png" }] }]),
    /cannot read the picture/,
  );
});

test("no pieces and no tools: no system part and no tools are sent", async () => {
  const body = await toGeminiRequest({ model: "m", effort: "low", pieces: [], messages: [], tools: [] });
  assert.deepEqual(body, { contents: [], generationConfig: { thinkingConfig: { includeThoughts: true } } });
});

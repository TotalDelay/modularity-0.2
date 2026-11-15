import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findUnanswered, gatherAnswer, queuedParts, titleFrom, withImagePaths } from "./history.ts";
import { defaultRetryDelay, thrownTrouble, waitingText } from "./trouble.ts";
import { makeSessionFolder, saveImage } from "./files.ts";
import { makeLab, tempFolder } from "./testing.ts";
import { INTERRUPTED_TEXT } from "./history.ts";
import type { Message } from "../../providers/types.ts";

const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "t", input: {} });
const result = (callId: string) => ({ type: "toolResult" as const, callId, content: [] });

test("findUnanswered names every call without a result in the next message", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [toolCall("a"), toolCall("b")] },
    { role: "user", content: [result("a")] },
    { role: "assistant", content: [toolCall("c")] },
  ];
  assert.deepEqual(findUnanswered(messages), [{ assistantIndex: 1, callIds: ["b"] }, { assistantIndex: 3, callIds: ["c"] }]);
  assert.deepEqual(findUnanswered(messages.slice(0, 1)), []);
});

test("gatherAnswer keeps the streamed order, joins chunks and tags thinking and calls with the provider", () => {
  const gather = gatherAnswer("p");
  gather.thinking({ type: "thinking", text: "a" });
  gather.thinking({ type: "thinking", text: "b", signature: "s1" });
  gather.thinking({ type: "thinking", text: "c" });
  gather.text("x");
  gather.text("y");
  gather.toolCall({ type: "toolCall", id: "1", name: "n", input: { k: 1 }, signature: "s2" });
  gather.text("z");
  assert.deepEqual(gather.parts(), [
    { type: "thinking", text: "ab", provider: "p", signature: "s1" },
    { type: "thinking", text: "c", provider: "p" },
    { type: "text", text: "xy" },
    { type: "toolCall", id: "1", name: "n", input: { k: 1 }, provider: "p", signature: "s2" },
    { type: "text", text: "z" },
  ]);
  assert.equal(gather.estimate(), Math.ceil((1 + 1 + 1 + 1 + 1 + JSON.stringify({ k: 1 }).length + 1) / 4));
});

test("queued words keep their order, pictures before each message's words; picture paths can be made absolute", () => {
  const image = { type: "image" as const, path: "images/0001.png", mediaType: "image/png" };
  const parts = queuedParts([
    { text: "one", images: [image], from: "user", at: 1 },
    { text: "", images: [], from: "user", at: 2 },
    { text: "two", images: [], from: "app", at: 3 },
  ]);
  assert.deepEqual(parts, [image, { type: "text", text: "one" }, { type: "text", text: "two" }]);
  const stored: Message[] = [{ role: "user", content: [image, { type: "toolResult", callId: "c", content: [image] }] }];
  const sent = withImagePaths(stored, (path) => `/abs/${path}`);
  assert.deepEqual(sent[0]?.content, [
    { ...image, path: "/abs/images/0001.png" }, { type: "toolResult", callId: "c", content: [{ ...image, path: "/abs/images/0001.png" }] },
  ]);
  assert.equal(image.path, "images/0001.png");
});

test("titles, waits and thrown trouble", () => {
  assert.equal(titleFrom("  \n\t "), "");
  assert.equal(titleFrom("a\n\nb"), "a b");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(defaultRetryDelay), [2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(waitingText("busy", 4000), "Waiting: busy, trying again in 4 s");
  assert.deepEqual(thrownTrouble(new Error("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) })),
    { message: "fetch failed", retryable: true });
  assert.deepEqual(thrownTrouble(new TypeError("cannot read x of undefined")), { message: "cannot read x of undefined", retryable: false });
});

test("pictures are copied in by path or bytes; other files are refused", async (t) => {
  const folder = await tempFolder(t);
  await makeSessionFolder(folder);
  const source = join(folder, "shot.JPG");
  await writeFile(source, "jpeg bytes");
  assert.deepEqual(await saveImage(folder, { path: source }, 3), { type: "image", path: "images/0003.jpg", mediaType: "image/jpeg" });
  await assert.rejects(saveImage(folder, { path: join(folder, "notes.txt") }, 4), /not a PNG, JPEG, GIF or WebP/);
  await assert.rejects(saveImage(folder, { path: join(folder, "missing.png") }, 4), /could not be read/);
});

test("repair puts a user message between two answers when a stored history lacks one", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "ok" }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.close();
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [toolCall("a")] },
    { role: "assistant", content: [{ type: "text", text: "odd" }] },
  ];
  await writeFile(join(lab.dataDir, "sessions", session.id, "messages.jsonl"), history.map((m) => JSON.stringify(m) + "\n").join(""));
  const again = await lab.reopen([[{ type: "text", text: "ok" }]]);
  await again.sessions.send(session.id, "next");
  await again.sessions.whenIdle(session.id);
  const { messages } = await again.sessions.loadSession(session.id);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
  assert.deepEqual(messages[2]?.content, [{ type: "toolResult", callId: "a", content: [{ type: "text", text: INTERRUPTED_TEXT }], isError: true }]);
  assert.deepEqual(again.fake.requests[0]?.messages, messages.slice(0, 5));
  assert.equal(again.events.ofType("messages.truncated")[0]?.length, 2);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyEvent, applyReading, atBottom, chatBlocks, chooseDraft, commandOf, createHistory, durationText, emptyModel, imageTag, isBusy, isStreamEvent,
  outcomeText, removeImageTag, senderLabel, shownState, stateWord, usageText, wheelStep,
} from "./logic.ts";
import type { ChatModel } from "./logic.ts";
import type { SessionSummary } from "../../core/session/types.ts";

function summary(changes: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "ses_1", environmentId: "env_1", agentModuleId: "mod_a", title: "Hello", titleFromUser: false, state: "idle", error: null,
    waiting: null, limit: null, carryOnAtReset: false, queued: [], messageCount: 0, calls: 0, createdAt: 1, updatedAt: 1, ...changes,
  };
}
const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
const answer = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] });
const meta = (index: number, from: "user" | "model", call?: number) => ({ index, at: 1, from, ...(call ? { call } : {}), changes: [] });

function opened(): ChatModel {
  const model = emptyModel();
  applyReading(model, { session: summary(), messages: [], meta: [], draft: "" }, []);
  return model;
}

test("a whole answer streams in, then its message replaces the live text in one step", () => {
  const model = opened();
  applyEvent(model, { type: "message.added", index: 0, message: user("Hi"), meta: meta(0, "user") });
  applyEvent(model, { type: "session.changed", summary: summary({ state: "running", updatedAt: 2 }) });
  applyEvent(model, { type: "call.started", call: 1, index: 1, provider: "fake", model: "fake-model", effort: "low", messageCount: 1, at: 3 });
  applyEvent(model, { type: "text.chunk", call: 1, index: 1, text: "Hel" });
  applyEvent(model, { type: "text.chunk", call: 1, index: 1, text: "lo" });
  assert.equal(model.live?.text, "Hello");
  assert.deepEqual(chatBlocks(model).map((block) => block.key), ["m0", "live"]);
  applyEvent(model, { type: "call.ended", call: 1, index: 1, outcome: { kind: "done", reason: "end" }, usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 } });
  // Not cleared at the end of the call: the message is not there yet.
  assert.equal(model.live?.text, "Hello");
  applyEvent(model, { type: "message.added", index: 1, message: answer("Hello"), meta: meta(1, "model", 1) });
  assert.equal(model.live, null);
  applyEvent(model, { type: "session.changed", summary: summary({ state: "idle", updatedAt: 4 }) });
  const blocks = chatBlocks(model);
  assert.deepEqual(blocks.map((block) => block.key), ["m0", "m1"]);
  const last = blocks[1]!;
  assert.ok(last.kind === "message" && last.call?.usage?.output === 2);
});

test("while a send is on its way an 'idle' never shows", () => {
  const model = opened();
  model.sending = 1;
  applyEvent(model, { type: "session.changed", summary: summary({ state: "idle", updatedAt: 2, messageCount: 1 }) });
  assert.equal(shownState(model), "running");
  assert.equal(stateWord(model.session!, true).word, "Working");
  model.sending = 0;
  assert.equal(shownState(model), "idle");
});

test("an older summary never replaces a newer one", () => {
  const model = opened();
  applyEvent(model, { type: "session.changed", summary: summary({ state: "running", updatedAt: 5 }) });
  assert.equal(applyEvent(model, { type: "session.changed", summary: summary({ state: "idle", updatedAt: 4 }) }), "same");
  assert.equal(model.session?.state, "running");
});

test("a message beyond the end asks for a fresh reading", () => {
  const model = opened();
  assert.equal(applyEvent(model, { type: "message.added", index: 2, message: user("x"), meta: meta(2, "user") }), "reload");
});

test("send now drops the partial answer; the cut call shows as its own line after the messages it was sent", () => {
  const model = opened();
  applyEvent(model, { type: "message.added", index: 0, message: user("one"), meta: meta(0, "user") });
  applyEvent(model, { type: "session.changed", summary: summary({ state: "running", updatedAt: 2 }) });
  applyEvent(model, { type: "call.started", call: 1, index: 1, provider: "fake", model: "m", effort: "low", messageCount: 1, at: 3 });
  applyEvent(model, { type: "text.chunk", call: 1, index: 1, text: "partial" });
  applyEvent(model, { type: "call.ended", call: 1, index: 1, outcome: { kind: "cut", why: "now" }, usage: null });
  assert.equal(model.live, null);
  applyEvent(model, { type: "message.updated", index: 0, message: { role: "user", content: [...user("one").content, ...user("two").content] }, meta: meta(0, "user") });
  applyEvent(model, { type: "call.started", call: 2, index: 1, provider: "fake", model: "m", effort: "low", messageCount: 1, at: 4 });
  assert.deepEqual(chatBlocks(model).map((block) => block.key), ["m0", "c1", "live"]);
  const cut = chatBlocks(model)[1]!;
  assert.ok(cut.kind === "call");
  assert.equal(outcomeText(cut.call.outcome), "cut by Send now");
});

test("chunks of a call that started before the page listened are marked partial", () => {
  const model = opened();
  applyEvent(model, { type: "text.chunk", call: 3, index: 4, text: "…rest" });
  assert.equal(model.live?.partial, true);
  assert.equal(isStreamEvent({ type: "text.chunk" }), true);
  assert.equal(isStreamEvent({ type: "call.started" }), false);
});

test("a fresh reading keeps the streaming answer while the session still runs", () => {
  const model = opened();
  applyEvent(model, { type: "session.changed", summary: summary({ state: "running", updatedAt: 2 }) });
  applyEvent(model, { type: "text.chunk", call: 1, index: 1, text: "so far" });
  applyReading(model, { session: summary({ state: "running", updatedAt: 3 }), messages: [user("q")], meta: [meta(0, "user")], draft: "" }, null);
  assert.equal(model.live?.text, "so far");
  applyReading(model, { session: summary({ state: "idle", updatedAt: 4 }), messages: [user("q"), answer("so far!")], meta: [meta(0, "user"), meta(1, "model", 1)], draft: "" }, null);
  assert.equal(model.live, null);
});

test("errors, waiting and queued words have their own blocks", () => {
  const model = opened();
  applyEvent(model, {
    type: "session.changed",
    summary: summary({ state: "running", updatedAt: 2, waiting: { reason: "overloaded", attempt: 2, until: 9000 }, queued: [{ text: "later", images: [], from: "user", at: 1 }] }),
  });
  assert.deepEqual(chatBlocks(model).map((block) => block.kind), ["waiting", "queued"]);
  applyEvent(model, { type: "session.changed", summary: summary({ state: "error", error: "Refused: because", updatedAt: 3 }) });
  const blocks = chatBlocks(model);
  assert.deepEqual(blocks.map((block) => block.kind), ["error"]);
  assert.ok(blocks[0]!.kind === "error" && blocks[0]!.text === "Refused: because");
});

test("words: senders, usage, outcomes", () => {
  assert.equal(senderLabel(answer("x"), undefined), "Agent");
  assert.equal(senderLabel(user("x"), meta(0, "user")), "You");
  assert.equal(senderLabel(user("x"), { index: 0, at: 1, from: "tools", changes: [] }), "Tool results");
  assert.equal(usageText({ input: 1200, cacheRead: 3, cacheWrite: 0, output: 45 }), "1,200 in · 3 cache read · 0 cache write · 45 out");
  assert.equal(usageText(null), "no usage reported");
  assert.equal(outcomeText({ kind: "done", reason: "end" }), null);
  assert.equal(outcomeText({ kind: "error", message: "boom", retryable: false }), "failed: boom");
});

test("the typing box's undo: typing in one go is one step, code resets the history", () => {
  const history = createHistory({ text: "", start: 0, end: 0 });
  history.record({ text: "h", start: 1, end: 1 }, "type", 0);
  history.record({ text: "hi", start: 2, end: 2 }, "type", 100);
  history.record({ text: "hi ", start: 3, end: 3 }, "type", 200);
  history.record({ text: "hi y", start: 4, end: 4 }, "type", 300);
  assert.equal(history.undo()?.text, "hi ");
  assert.equal(history.undo()?.text, "");
  assert.equal(history.undo(), null);
  assert.equal(history.redo()?.text, "hi ");
  history.record({ text: "hi there", start: 8, end: 8 }, "other", 400);
  assert.equal(history.redo(), null);
  history.reset({ text: "draft", start: 5, end: 5 });
  assert.equal(history.undo(), null);
  assert.equal(history.current().text, "draft");
});

test("a typing pause makes a new undo step", () => {
  const history = createHistory({ text: "", start: 0, end: 0 });
  history.record({ text: "a", start: 1, end: 1 }, "type", 0);
  history.record({ text: "ab", start: 2, end: 2 }, "type", 2000);
  assert.equal(history.undo()?.text, "a");
});

test("removing a picture takes its tag out and renumbers the later ones", () => {
  const text = `Look ${imageTag(1)} and ${imageTag(2)} then ${imageTag(3)}`;
  assert.equal(removeImageTag(text, 2), "Look [image #1] and then [image #2]");
  assert.equal(removeImageTag(text, 1), "Look and [image #1] then [image #2]");
});

test("commands are recognised, messages are not", () => {
  assert.equal(commandOf("/stop"), "stop");
  assert.equal(commandOf("  /stop "), "stop");
  assert.equal(commandOf("/home/user/file.txt"), null);
  assert.equal(commandOf("please /stop"), null);
});

test("the draft: the window's unsaved copy wins, else the app's", () => {
  assert.equal(chooseDraft("app", { text: "mine", saved: false }), "mine");
  assert.equal(chooseDraft("app", { text: "mine", saved: true }), "app");
  assert.equal(chooseDraft("app", null), "app");
});

test("a wheel notch becomes a share of the box, touchpad steps stay", () => {
  assert.equal(wheelStep(186, 0, 1000, 24), 80);
  assert.equal(wheelStep(-186, 0, 300, 24), -48);
  assert.equal(wheelStep(12, 0, 1000, 24), null);
  assert.equal(wheelStep(3, 1, 1000, 24), 80);
  assert.equal(atBottom(596, 1000, 400), true);
  assert.equal(atBottom(590, 1000, 400), false);
});

test("the usage-limit wait has its own block, counts as busy and never as working", () => {
  const model = opened();
  const limit = { reason: "Usage limit reached", until: 7_200_000, untilFrom: "provider" as const, carryOnAt: null };
  applyEvent(model, { type: "session.changed", summary: summary({ state: "waiting_reset", limit, updatedAt: 2 }) });
  model.sending = 1;
  assert.equal(shownState(model), "waiting_reset");
  assert.equal(isBusy(shownState(model)), true);
  const blocks = chatBlocks(model);
  assert.deepEqual(blocks.map((block) => block.kind), ["limit"]);
  assert.equal(stateWord(model.session!, true).word, "Usage limit");
});

test("time left in plain words", () => {
  assert.equal(durationText(4_200), "5 s");
  assert.equal(durationText(12 * 60_000), "12 min");
  assert.equal(durationText(125 * 60_000), "2 h 5 min");
  assert.equal(durationText(120 * 60_000), "2 h");
});

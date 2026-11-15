import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentPinProblems, conversationPinNote, conversationPinView, labelPin, leftWords, pinMarkHead, shortLeft, warmthLines, warmthNow,
  wirePinProblems,
} from "./pin-logic.ts";
import type { PinProblem, PinReport, PinsReport, WarmthReport } from "../../core/assembly/types.ts";

const NOW = 1_000_000_000;
const MIN = 60_000;

function warmth(model: string, state: WarmthReport["state"], leftMs: number | null): WarmthReport {
  const warm = state === "written" || state === "confirmed";
  const words: Record<WarmthReport["state"], string> = {
    written: "warm (written, not read yet)", confirmed: "warm (the provider read it)", "not-used": "cold (the provider did not use it)",
    expired: "cold: the time ran out", changed: "cold: the text changed",
  };
  return { provider: "claude", scope: "official", model, session: null, at: NOW - MIN, warmUntil: warm && leftMs !== null ? NOW + leftMs : null, state, warm, words: words[state] };
}

function pin(over: Partial<PinReport> = {}): PinReport {
  return {
    kind: "wire", wireId: "wire_a", pin: "5m", afterPiece: 1, after: '"b.md" of "Rules"', coversTokens: 1234, plusConversation: false,
    sent: true, piecesFingerprint: "f", warmth: [], ...over,
  };
}

function pins(over: Partial<PinsReport> = {}): PinsReport {
  return {
    provider: { id: "claude", label: "Claude" }, model: "claude-haiku-5-5", takesPins: true, rules: null,
    conversationPin: { pin: "5m", fromDefault: true }, list: [], problems: [], ...over,
  };
}

const label = (_provider: string, model: string) => (model === "claude-haiku-5-5" ? "Claude Haiku 5.5" : model);

test("countdown words: minutes and seconds in What it gets, short on a wire's label", () => {
  assert.equal(leftWords(54 * MIN + 10_500), "54 m 10 s left");
  assert.equal(leftWords(40_999), "40 s left");
  assert.equal(leftWords(-5), "0 s left");
  assert.equal(shortLeft(54 * MIN + 59_000), "54m");
  assert.equal(shortLeft(60_000), "1m");
  assert.equal(shortLeft(59_999), "59s");
});

test("a warm pin whose time ran out reads cold by itself; cold ones stay as the app said", () => {
  const warm = warmth("claude-haiku-5-5", "confirmed", 30_000);
  assert.deepEqual([warmthNow(warm, NOW).warm, warmthNow(warm, NOW).leftMs], [true, 30_000]);
  const later = warmthNow(warm, NOW + 30_000);
  assert.deepEqual([later.warm, later.state, later.words, later.leftMs], [false, "expired", "cold: the time ran out", null]);
  const changed = warmthNow(warmth("m", "changed", null), NOW);
  assert.deepEqual([changed.warm, changed.words], [false, "cold: the text changed"]);
});

test("warmth lines per model, with the countdown on warm ones", () => {
  const report = pin({ warmth: [warmth("claude-haiku-5-5", "confirmed", 54 * MIN + 10_000), warmth("claude-opus-5", "not-used", null), warmth("x", "written", 5_000)] });
  assert.deepEqual(warmthLines(report, label, NOW), [
    { text: "Claude Haiku 5.5 · warm (the provider read it) · 54 m 10 s left", warm: true },
    { text: "claude-opus-5 · cold (the provider did not use it)", warm: false },
    { text: "x · warm (written, not read yet) · 5 s left", warm: true },
  ]);
  assert.deepEqual(warmthLines(report, label, NOW + 6_000).at(-1), { text: "x · cold: the time ran out", warm: false });
});

test("pin marks say their time, what they cover, and the conversation pin's place", () => {
  assert.equal(pinMarkHead(pin()), "Cache pin 5 m · caches everything above · about 1,234 tokens");
  assert.equal(pinMarkHead(pin({ coversTokens: 1 })), "Cache pin 5 m · caches everything above · about 1 token");
  assert.equal(pinMarkHead(pin({ kind: "conversation", wireId: null, pin: "1h", afterPiece: null, plusConversation: true })),
    "Conversation pin 1 h · on the last message · caches everything above plus the conversation");
});

test("a wire's label: no pin, not sent, not cached yet, warm for the newest warm model, cold with its reason", () => {
  assert.deepEqual(labelPin(pins(), "wire_a", null, label, NOW), { pin: null, mark: "pin", warmth: "", reason: "", state: "", warm: false, sent: false });
  const notTaken = labelPin(pins({ takesPins: false, provider: { id: "gemini", label: "Gemini" }, list: [pin({ sent: false })] }), "wire_a", "5m", label, NOW);
  assert.deepEqual([notTaken.mark, notTaken.warmth, notTaken.reason, notTaken.state], ["◆ 5 m", "not sent", "not sent: Gemini takes no cache pins", "not sent"]);
  const notSetUp = labelPin(pins({ takesPins: null, provider: { id: "nope", label: "nope" }, list: [pin({ sent: false })] }), "wire_a", "5m", label, NOW);
  assert.equal(notSetUp.reason, 'not sent: the provider "nope" is not set up');
  const fresh = labelPin(pins({ list: [pin()] }), "wire_a", "5m", label, NOW);
  assert.deepEqual([fresh.warmth, fresh.reason, fresh.state], ["cold", "not cached yet: no call has sent it", "not cached yet"]);
  const both = pins({ list: [pin({ warmth: [warmth("claude-opus-5", "expired", null), warmth("claude-haiku-5-5", "written", 54 * MIN + 1_000)] })] });
  const warm = labelPin(both, "wire_a", "5m", label, NOW);
  assert.deepEqual([warm.warmth, warm.warm, warm.state], ["warm 54m", true, "warm 54m"]);
  assert.equal(warm.reason, "claude-opus-5 · cold: the time ran out\nClaude Haiku 5.5 · warm (written, not read yet) · 54 m 1 s left");
  const cold = labelPin(both, "wire_a", "5m", label, NOW + 55 * MIN);
  assert.deepEqual([cold.warmth, cold.warm, cold.state], ["cold", false, "cold: the time ran out"]);
  assert.match(cold.reason, /Claude Haiku 5\.5 · cold: the time ran out$/);
  // Stored on the wire but not in the report yet: the pin shows, without warmth.
  assert.deepEqual(labelPin(pins(), "wire_a", "1h", label, NOW).mark, "◆ 1 h");
});

test("which pin problems go where: a wire's on its label (blocking first), the agent's at the top", () => {
  const problem = (code: PinProblem["code"], wireId: string | null, blocksCall: boolean): PinProblem => ({ code, wireId, message: code, blocksCall });
  const report = pins({ problems: [
    problem("pin-too-short", "wire_a", false), problem("pin-order", "wire_a", true), problem("too-many-pins", null, true),
    problem("pin-caches-nothing", "wire_b", false), problem("pin-order", null, true),
  ] });
  assert.deepEqual(wirePinProblems(report, "wire_a").map((item) => item.code), ["pin-order", "pin-too-short"]);
  assert.deepEqual(wirePinProblems(report, "wire_b").map((item) => item.code), ["pin-caches-nothing"]);
  assert.deepEqual(wirePinProblems(report, "wire_c"), []);
  assert.deepEqual(agentPinProblems(report).map((item) => item.code), ["too-many-pins", "pin-order"]);
  assert.deepEqual(agentPinProblems(null), []);
});

test("the conversation pin menu: the default said as such, the agent's own value plainly", () => {
  const byDefault = conversationPinView(undefined);
  assert.equal(byDefault.button, "5 m (default)");
  assert.equal(byDefault.fromDefault, true);
  assert.deepEqual(byDefault.items.map((item) => [item.label, item.on, item.hint ?? ""]), [["Off", false, ""], ["5 m", true, "the default"], ["1 h", false, ""]]);
  const own = conversationPinView("1h");
  assert.deepEqual([own.button, own.fromDefault], ["1 h", false]);
  assert.deepEqual(own.items.map((item) => [item.label, item.on]), [["Off", false], ["5 m", false], ["1 h", true]]);
  assert.equal(conversationPinView("5m").button, "5 m");
  assert.equal(conversationPinView("off").button, "Off");
  assert.equal(conversationPinNote(pins(), undefined), null);
  assert.equal(conversationPinNote(null, "off"), "the conversation is not cached");
  assert.equal(conversationPinNote(pins({ takesPins: false, provider: { id: "gemini", label: "Gemini" } }), undefined), "not sent: Gemini takes no cache pins");
  assert.equal(conversationPinNote(pins({ takesPins: null, provider: { id: "claude", label: "claude" } }), undefined), null, "said under the provider already");
});

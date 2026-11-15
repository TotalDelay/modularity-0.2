// Cache warmth from calls alone: set, renewed, expired, changed, not used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCall, reportEntry } from "./warmth.ts";
import type { CallRecord, CallUsage } from "../session/types.ts";
import type { SentPin, WarmthEntry } from "./types.ts";

const MIN = 60_000;

function wirePin(fingerprint: string, pin: "5m" | "1h" = "5m"): SentPin {
  return { kind: "wire", id: "wire_aaaaaaaaaaaa", pin, fingerprint, piecesFingerprint: `text-${fingerprint}`, messageCount: null, continues: null };
}

function call(number: number, startedAt: number, usage: CallUsage | null, pins: SentPin[], model = "model-a"): CallRecord {
  return {
    number, startedAt, endedAt: startedAt + 1000, environmentId: "env_aaaaaaaaaaaa", agentModuleId: "mod_aaaaaaaaaaaa",
    provider: "fake", model, effort: "low", pieces: [], routePieces: [], tools: [], messages: { count: 1, lastParts: 1 },
    assembly: undefined as never, cacheScope: "official", pins, outcome: { kind: "done", reason: "end" }, usage, estimatedOutput: 0,
  };
}

const wrote = { input: 5, cacheRead: 0, cacheWrite: 100, output: 3 };
const readIt = { input: 5, cacheRead: 100, cacheWrite: 0, output: 3 };
const nothing = { input: 105, cacheRead: 0, cacheWrite: 0, output: 3 };

test("a pin is written by its first call and renewed (confirmed) by a later call reading the same prefix", () => {
  const entries = new Map<string, WarmthEntry>();
  const [first] = applyCall(entries, "ses_aaaaaaaaaaaa", call(1, 1000, wrote, [wirePin("p1")]));
  assert.equal(first?.state, "written");
  assert.equal(first?.warmUntil, 1000 + 5 * MIN);
  assert.deepEqual(reportEntry(first!, "text-p1", 2000), {
    provider: "fake", scope: "official", model: "model-a", session: null, at: 1000, warmUntil: 1000 + 5 * MIN,
    state: "written", warm: true, words: "warm (written, not read yet)",
  });
  const [second] = applyCall(entries, "ses_aaaaaaaaaaaa", call(2, 1000 + 4 * MIN, readIt, [wirePin("p1")]));
  assert.equal(second?.state, "confirmed");
  assert.equal(second?.warmUntil, 1000 + 9 * MIN);
  assert.equal(entries.size, 1);
});

test("warmth runs out with time, goes cold when the text changed, and a 1 h pin lasts an hour", () => {
  const entries = new Map<string, WarmthEntry>();
  const [entry] = applyCall(entries, "ses_aaaaaaaaaaaa", call(1, 0, wrote, [wirePin("p1", "1h")]));
  assert.equal(entry?.warmUntil, 60 * MIN);
  assert.equal(reportEntry(entry!, "text-p1", 59 * MIN).state, "written");
  const late = reportEntry(entry!, "text-p1", 60 * MIN);
  assert.deepEqual([late.state, late.warm, late.warmUntil, late.words], ["expired", false, null, "cold: the time ran out"]);
  const edited = reportEntry(entry!, "text-other", 10 * MIN);
  assert.deepEqual([edited.state, edited.warm, edited.words], ["changed", false, "cold: the text changed"]);
  // A call after it ran out writes it again.
  const [again] = applyCall(entries, "ses_aaaaaaaaaaaa", call(2, 61 * MIN, wrote, [wirePin("p1", "1h")]));
  assert.equal(again?.state, "written");
});

test("an unchanged warm prefix that the provider did not read is cold: the provider did not use it", () => {
  const entries = new Map<string, WarmthEntry>();
  applyCall(entries, "ses_aaaaaaaaaaaa", call(1, 0, wrote, [wirePin("p1")]));
  const [unused] = applyCall(entries, "ses_aaaaaaaaaaaa", call(2, MIN, wrote, [wirePin("p1")]));
  assert.equal(unused?.state, "not-used");
  assert.equal(unused?.warmUntil, null);
  const shown = reportEntry(unused!, "text-p1", MIN);
  assert.deepEqual([shown.state, shown.warm, shown.words], ["not-used", false, "cold (the provider did not use it)"]);
  // A first call that neither read nor wrote: not used either (too short, say).
  const fresh = new Map<string, WarmthEntry>();
  assert.equal(applyCall(fresh, "ses_aaaaaaaaaaaa", call(1, 0, nothing, [wirePin("p1")]))[0]?.state, "not-used");
});

test("a changed prefix is a new write, not a renewal; warmth is kept per model; calls without usage change nothing", () => {
  const entries = new Map<string, WarmthEntry>();
  applyCall(entries, "ses_aaaaaaaaaaaa", call(1, 0, wrote, [wirePin("p1")]));
  assert.equal(applyCall(entries, "ses_aaaaaaaaaaaa", call(2, MIN, { ...wrote, cacheRead: 50 }, [wirePin("p2")]))[0]?.state, "written");
  applyCall(entries, "ses_aaaaaaaaaaaa", call(3, 2 * MIN, wrote, [wirePin("p2")], "model-b"));
  assert.equal(entries.size, 2);
  assert.deepEqual([...entries.values()].map((entry) => [entry.model, entry.state]).sort(), [["model-a", "written"], ["model-b", "written"]]);
  assert.deepEqual(applyCall(entries, "ses_aaaaaaaaaaaa", call(4, 3 * MIN, null, [wirePin("p2")])), []);
});

test("the conversation pin is renewed only when the call carries on from the call that set it", () => {
  const entries = new Map<string, WarmthEntry>();
  const conversation = (fingerprint: string, continues: number | null): SentPin => ({
    kind: "conversation", id: "conversation", pin: "5m", fingerprint, piecesFingerprint: "text", messageCount: 3, continues,
  });
  const [first] = applyCall(entries, "ses_aaaaaaaaaaaa", call(1, 0, wrote, [conversation("c1", null)]));
  assert.equal(first?.session, "ses_aaaaaaaaaaaa");
  assert.equal(applyCall(entries, "ses_aaaaaaaaaaaa", call(2, MIN, { ...wrote, cacheRead: 80 }, [conversation("c2", 1)]))[0]?.state, "confirmed");
  assert.equal(applyCall(entries, "ses_aaaaaaaaaaaa", call(3, 2 * MIN, { ...wrote, cacheRead: 80 }, [conversation("c3", null)]))[0]?.state, "written");
  // Another session's conversation is its own entry.
  applyCall(entries, "ses_bbbbbbbbbbbb", call(1, 3 * MIN, wrote, [conversation("x", null)]));
  assert.equal(entries.size, 2);
});

// The fake provider's pretend cache: written, read, renewed, too short, run out, per model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeCache } from "./cache.ts";
import { createFakeProvider } from "./fake.ts";
import type { ProviderEvent, ProviderRequest } from "../types.ts";

const rules = { most: 4, longerFirst: true, minimumTokens: 5, minimumKnown: true };
const request = (text: string, model = "m"): ProviderRequest => ({
  model, effort: "low", tools: [],
  pieces: [{ text, source: { id: "a", label: "A" }, cachePin: "5m" }],
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
});

test("a pinned prefix is written first, read by the same prefix later, until its time runs out", () => {
  let now = 0;
  const cache = createFakeCache(rules, () => now);
  const text = "x".repeat(40); // 10 tokens
  const first = cache.usageOf(request(text), 2);
  assert.deepEqual(first, { type: "usage", input: first.input, cacheRead: 0, cacheWrite: 10, output: 2 });
  assert.ok(first.input > 0, "what comes after the pin is plain input");
  now = 4 * 60_000;
  assert.equal(cache.usageOf(request(text), 2).cacheRead, 10);
  now = 8 * 60_000; // renewed at 4 min, so still there at 8
  assert.equal(cache.usageOf(request(text), 2).cacheRead, 10);
  now = 20 * 60_000;
  assert.deepEqual([cache.usageOf(request(text), 2).cacheRead, cache.usageOf(request(text), 2).cacheRead], [0, 10]);
  assert.equal(cache.usageOf(request(text, "other"), 2).cacheRead, 0, "each model has its own cache");
  assert.equal(cache.usageOf(request(`${text}!`), 2).cacheRead, 0, "changed text is not read");
});

test("a prefix shorter than the minimum is neither written nor read", () => {
  const cache = createFakeCache(rules);
  assert.deepEqual([cache.usageOf(request("tiny"), 1).cacheWrite, cache.usageOf(request("tiny"), 1).cacheRead], [0, 0]);
  assert.equal(cache.size(), 0);
});

test("the fake takes pins only with cacheRules; its cache fills in usage only where the script has none", async () => {
  assert.equal(createFakeProvider({ answers: [] }).cacheRules, undefined);
  const cache = createFakeCache(rules);
  const fake = createFakeProvider({
    answers: [[{ type: "text", text: "abcd" }], [{ type: "usage", input: 1, cacheRead: 7, cacheWrite: 0, output: 1 }]],
    cacheRules: rules, cache,
  });
  assert.deepEqual(fake.cacheRules?.("any"), rules);
  const events = async (r: ProviderRequest) => {
    const out: ProviderEvent[] = [];
    for await (const event of fake.send(r, new AbortController().signal)) out.push(event);
    return out;
  };
  const first = await events(request("y".repeat(40)));
  assert.deepEqual(first.map((event) => event.type), ["text", "usage", "done"]);
  assert.equal((first[1] as { cacheWrite: number }).cacheWrite, 10);
  assert.deepEqual((await events(request("y".repeat(40))))[0], { type: "usage", input: 1, cacheRead: 7, cacheWrite: 0, output: 1 });
});

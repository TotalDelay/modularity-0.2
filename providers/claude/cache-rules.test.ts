import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCacheRules, unknownModelMinimum } from "./cache-rules.ts";

test("documented models get their minimum; others the highest, marked as a guess", () => {
  assert.deepEqual(claudeCacheRules("claude-sonnet-4-5-20250929"), { most: 4, longerFirst: true, minimumTokens: 1024, minimumKnown: true });
  assert.equal(claudeCacheRules("claude-opus-4-5").minimumTokens, 4096);
  assert.equal(claudeCacheRules("claude-opus-4-20250514").minimumTokens, 1024);
  assert.equal(claudeCacheRules("claude-3-5-haiku-20241022").minimumTokens, 2048);
  const unknown = claudeCacheRules("claude-sonnet-5");
  assert.equal(unknown.minimumTokens, unknownModelMinimum);
  assert.equal(unknown.minimumKnown, false);
});

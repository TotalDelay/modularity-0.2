// Claude's rules for cache pins (cache_control marks), so core can check pins before a call.
// - At most 4 marks in one request (maxCacheMarks in request.ts; a fifth is refused by Claude).
// - Longer times first: a 1 h mark may not come after a 5 m mark.
// - A prefix shorter than the model's minimum is not cached at all (no error: the mark is simply not used).
//   The minimums are those Anthropic's prompt caching documentation lists per model; for a model it does not
//   list, the highest listed minimum is used and marked as not known for sure.

import type { CacheRules } from "../types.ts";
import { maxCacheMarks } from "./request.ts";

/** Minimums Anthropic documents, by the start of the model id. */
const documentedMinimums: { prefix: string; tokens: number }[] = [
  { prefix: "claude-opus-4-5", tokens: 4096 },
  { prefix: "claude-haiku-4-5", tokens: 4096 },
  { prefix: "claude-sonnet-4-5", tokens: 1024 },
  { prefix: "claude-opus-4-1", tokens: 1024 },
  { prefix: "claude-opus-4-2", tokens: 1024 }, // claude-opus-4-20250514 (Opus 4)
  { prefix: "claude-sonnet-4-2", tokens: 1024 }, // claude-sonnet-4-20250514 (Sonnet 4)
  { prefix: "claude-3-7-sonnet", tokens: 1024 },
  { prefix: "claude-3-5-haiku", tokens: 2048 },
  { prefix: "claude-3-haiku", tokens: 2048 },
];

/** Used for models the documentation does not list: the highest documented minimum, so a warning errs on the safe side. */
export const unknownModelMinimum = 4096;

export function claudeCacheRules(model: string): CacheRules {
  const found = documentedMinimums.find((entry) => model === entry.prefix || model.startsWith(entry.prefix));
  return {
    most: maxCacheMarks,
    longerFirst: true,
    minimumTokens: found?.tokens ?? unknownModelMinimum,
    minimumKnown: found !== undefined,
  };
}

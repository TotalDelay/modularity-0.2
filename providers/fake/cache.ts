// A pretend provider cache for the fake provider, so tests and test instances see cache usage that behaves like a
// real one: a pinned prefix is written when first sent, read by a later request with exactly the same prefix while
// its time lasts (reading renews it), and not cached at all when shorter than the minimum. Tokens are characters / 4.
// Kept per model, as a real provider's cache is.

import { createHash } from "node:crypto";
import type { CacheRules, ProviderRequest, UsageEvent } from "../types.ts";

export type FakeCache = {
  /** The usage of one request (output as given), with what it read and wrote; also writes and renews entries. */
  usageOf(request: ProviderRequest, output: number): UsageEvent;
  /** How many prefixes are cached now. */
  size(): number;
  /** Forgets everything, as if every entry had run out. */
  clear(): void;
};

const tokens = (text: string) => Math.ceil(text.length / 4);
const ttlMs = (pin: "5m" | "1h") => (pin === "5m" ? 5 : 60) * 60_000;

export function createFakeCache(rules: CacheRules, now: () => number = Date.now): FakeCache {
  const entries = new Map<string, number>(); // prefix fingerprint -> until when it is kept
  return {
    usageOf(request, output) {
      // Every place a pin sits, with the fingerprint and the tokens of everything up to it.
      const marks: { key: string; tokens: number; pin: "5m" | "1h" }[] = [];
      let chain = createHash("sha256").update(request.model).update(JSON.stringify(request.tools)).digest("hex");
      let total = request.tools.length > 0 ? tokens(JSON.stringify(request.tools)) : 0;
      const step = (text: string, pin: "5m" | "1h" | undefined) => {
        chain = createHash("sha256").update(chain).update("\0").update(text).digest("hex");
        total += tokens(text);
        if (pin) marks.push({ key: chain, tokens: total, pin });
      };
      for (const piece of request.pieces) step(piece.text, piece.cachePin);
      for (const message of request.messages) step(JSON.stringify(message.content), message.cachePin);
      const at = now();
      const usable = marks.filter((mark) => mark.tokens >= rules.minimumTokens);
      let read = 0;
      let readUpTo = -1;
      usable.forEach((mark, place) => {
        const until = entries.get(mark.key);
        if (until !== undefined && until > at) {
          read = mark.tokens;
          readUpTo = place;
        }
      });
      let written = read;
      usable.forEach((mark, place) => {
        const until = Math.max(entries.get(mark.key) ?? 0, at + ttlMs(mark.pin));
        entries.set(mark.key, until);
        if (place > readUpTo) written = mark.tokens;
      });
      return { type: "usage", input: total - written, cacheRead: read, cacheWrite: written - read, output };
    },
    size: () => [...entries.values()].filter((until) => until > now()).length,
    clear: () => entries.clear(),
  };
}

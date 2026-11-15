// A pretend provider cache for the fake provider, so tests and test instances see cache usage that behaves like a
// real one: a pinned prefix is written when first sent, and read by a later request that starts with exactly that
// prefix while its time lasts (reading renews it), whether or not the later request pins that same place (as Claude
// looks back from its marks); a prefix shorter than the minimum is not cached at all. Tokens are characters / 4.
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
  const entries = new Map<string, { until: number; ms: number }>(); // prefix fingerprint -> until when it is kept
  return {
    usageOf(request, output) {
      // Every place between two items (where a cached prefix may end), and the pinned ones among them.
      const places: { key: string; tokens: number }[] = [];
      const marks: { key: string; tokens: number; pin: "5m" | "1h" }[] = [];
      let chain = createHash("sha256").update(request.model).update(JSON.stringify(request.tools)).digest("hex");
      let total = request.tools.length > 0 ? tokens(JSON.stringify(request.tools)) : 0;
      const step = (text: string, pin: "5m" | "1h" | undefined) => {
        chain = createHash("sha256").update(chain).update("\0").update(text).digest("hex");
        total += tokens(text);
        places.push({ key: chain, tokens: total });
        if (pin) marks.push({ key: chain, tokens: total, pin });
      };
      for (const piece of request.pieces) step(piece.text, piece.cachePin);
      for (const message of request.messages) step(JSON.stringify(message.content), message.cachePin);
      const at = now();
      const usable = marks.filter((mark) => mark.tokens >= rules.minimumTokens);
      let read = 0;
      let readEntry: { until: number; ms: number } | undefined;
      for (const place of places) {
        const entry = entries.get(place.key);
        if (entry !== undefined && entry.until > at) {
          read = place.tokens;
          readEntry = entry;
        }
      }
      if (readEntry) readEntry.until = at + readEntry.ms; // reading renews it
      let written = read;
      for (const mark of usable) {
        const ms = Math.max(entries.get(mark.key)?.ms ?? 0, ttlMs(mark.pin));
        entries.set(mark.key, { until: Math.max(entries.get(mark.key)?.until ?? 0, at + ms), ms });
        if (mark.tokens > read) written = mark.tokens;
      }
      return { type: "usage", input: total - written, cacheRead: read, cacheWrite: written - read, output };
    },
    size: () => [...entries.values()].filter((entry) => entry.until > now()).length,
    clear: () => entries.clear(),
  };
}

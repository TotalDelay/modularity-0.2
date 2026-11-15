// The test-only provider of `./start --fake-provider`: providers/fake under the id "fake", answering every
// message with the same short scripted text in a few chunks with pauses, so pages can be built and tried
// without spending tokens. Never registered without the flag (or startApp's fakeProvider option).
import { createFakeProvider, fakeModel } from "../providers/fake/fake.ts";
import type { FakeStep } from "../providers/fake/fake.ts";
import { createFakeCache } from "../providers/fake/cache.ts";
import type { CacheRules, Provider } from "../providers/types.ts";

export const FAKE_PROVIDER_ID = "fake";

// The built-in answer: four chunks 250 ms apart; its usage comes from the pretend cache (what was read and written).
export const FAKE_ANSWER: FakeStep[] = [
  { type: "text", text: "This is the fake provider. " },
  { type: "wait", ms: 250 },
  { type: "text", text: "It answers every message " },
  { type: "wait", ms: 250 },
  { type: "text", text: "with this same short text, " },
  { type: "wait", ms: 250 },
  { type: "text", text: "and no tokens are spent." },
];

// Its cache pin rules: like Claude's (4 pins, longer first), but caching from 10 tokens on, so small test files are cached.
export const FAKE_CACHE_RULES: CacheRules = { most: 4, longerFirst: true, minimumTokens: 10, minimumKnown: true };

// A provider that plays `answer` for every send (a fresh scripted fake per call). It takes cache pins and keeps a
// pretend cache (providers/fake/cache.ts), so the usage of each answer says what was read from and written to it.
export function createTestOnlyProvider(answer: FakeStep[] = FAKE_ANSWER): Provider {
  // Checks the script once, at once, so a broken one fails the start and not the first message.
  createFakeProvider({ answers: [answer] });
  const cache = createFakeCache(FAKE_CACHE_RULES);
  return {
    id: FAKE_PROVIDER_ID,
    label: "Fake (test only)",
    models: () => Promise.resolve([structuredClone(fakeModel)]),
    cacheRules: () => ({ ...FAKE_CACHE_RULES }),
    send: (request, signal) =>
      createFakeProvider({ id: FAKE_PROVIDER_ID, answers: [answer], cacheRules: FAKE_CACHE_RULES, cache }).send(request, signal),
  };
}

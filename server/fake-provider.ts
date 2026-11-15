// The test-only provider of `./start --fake-provider`: providers/fake under the id "fake", answering every
// message with the same short scripted text in a few chunks with pauses, so pages can be built and tried
// without spending tokens. Never registered without the flag (or startApp's fakeProvider option).
import { createFakeProvider, fakeModel } from "../providers/fake/fake.ts";
import type { FakeStep } from "../providers/fake/fake.ts";
import type { Provider } from "../providers/types.ts";

export const FAKE_PROVIDER_ID = "fake";

// The built-in answer: four chunks 250 ms apart, then made-up usage numbers.
export const FAKE_ANSWER: FakeStep[] = [
  { type: "text", text: "This is the fake provider. " },
  { type: "wait", ms: 250 },
  { type: "text", text: "It answers every message " },
  { type: "wait", ms: 250 },
  { type: "text", text: "with this same short text, " },
  { type: "wait", ms: 250 },
  { type: "text", text: "and no tokens are spent." },
  { type: "usage", input: 100, cacheRead: 0, cacheWrite: 0, output: 20 },
];

// A provider that plays `answer` for every send (a fresh scripted fake per call).
export function createTestOnlyProvider(answer: FakeStep[] = FAKE_ANSWER): Provider {
  // Checks the script once, at once, so a broken one fails the start and not the first message.
  createFakeProvider({ answers: [answer] });
  return {
    id: FAKE_PROVIDER_ID,
    label: "Fake (test only)",
    models: () => Promise.resolve([structuredClone(fakeModel)]),
    send: (request, signal) => createFakeProvider({ id: FAKE_PROVIDER_ID, answers: [answer] }).send(request, signal),
  };
}

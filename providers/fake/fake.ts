// A provider for tests: it answers from a script and records every request it receives.
// Each call to send() takes the next answer from the script. An answer is a list of steps:
// provider events, yielded as they are, and waits, which pause the stream (and notice an abort).
// If an answer has no done or error event at its end, done is added: "toolUse" when the answer
// made a tool call, otherwise "end".

import type { ModelInfo, Provider, ProviderEvent, ProviderRequest } from "../types.ts";

/** A pause of ms milliseconds inside a scripted answer. */
export type FakeWait = { type: "wait"; ms: number };

/** One step of a scripted answer. */
export type FakeStep = ProviderEvent | FakeWait;

/** Settings for a fake provider; answers are used one per send(), in order. */
export type FakeOptions = { id?: string; label?: string; models?: ModelInfo[]; answers: FakeStep[][] };

/** The fake provider: a normal provider plus the requests it has received, oldest first. */
export type FakeProvider = Provider & { requests: ProviderRequest[]; answersLeft(): number };

/** The model a fake provider offers when no models are given. */
export const fakeModel: ModelInfo = {
  id: "fake-model",
  label: "Fake model",
  efforts: ["low", "medium", "high"],
  supports: { cachePins: true, images: true, thinking: true },
};

function isEnd(step: FakeStep): boolean {
  return step.type === "done" || step.type === "error";
}

function checkAnswer(answer: FakeStep[], index: number): void {
  answer.forEach((step, at) => {
    if (isEnd(step) && at !== answer.length - 1) {
      throw new Error(`fake provider: answer ${index} has steps after its ${step.type} event`);
    }
  });
}

/** Waits ms milliseconds; resolves false early if the signal aborts. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function* play(answer: FakeStep[] | undefined, number: number, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  if (answer === undefined) {
    yield { type: "error", message: `fake provider: the script has no answer for request ${number}`, retryable: false };
    return;
  }
  let calledTool = false;
  for (const step of answer) {
    if (signal.aborted) {
      yield { type: "done", reason: "stopped" };
      return;
    }
    if (step.type === "wait") {
      if (!(await wait(step.ms, signal))) {
        yield { type: "done", reason: "stopped" };
        return;
      }
      continue;
    }
    if (step.type === "toolCall") calledTool = true;
    yield structuredClone(step);
    if (isEnd(step)) return;
  }
  if (signal.aborted) {
    yield { type: "done", reason: "stopped" };
    return;
  }
  yield { type: "done", reason: calledTool ? "toolUse" : "end" };
}

/** Makes a fake provider that plays the given answers. */
export function createFakeProvider(options: FakeOptions): FakeProvider {
  options.answers.forEach(checkAnswer);
  const answers = structuredClone(options.answers);
  const models = structuredClone(options.models ?? [fakeModel]);
  const requests: ProviderRequest[] = [];
  return {
    id: options.id ?? "fake",
    label: options.label ?? "Fake",
    requests,
    answersLeft: () => answers.length,
    models: () => Promise.resolve(structuredClone(models)),
    send(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      // Recorded at once, as a copy, so later changes by the caller do not alter the record.
      requests.push(structuredClone(request));
      return play(answers.shift(), requests.length, signal);
    },
  };
}

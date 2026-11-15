// Helpers for the session tests: a temp data folder with an environment, an agent on the fake provider,
// context modules wired into it, and a collector of the published events.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../storage/store.ts";
import type { Store } from "../storage/store.ts";
import { createProviderRegistry } from "../../providers/registry.ts";
import { createFakeProvider } from "../../providers/fake/fake.ts";
import type { FakeOptions, FakeProvider, FakeStep } from "../../providers/fake/fake.ts";
import { openSessions } from "./sessions.ts";
import type { Sessions, SessionsOptions } from "./sessions.ts";
import type { SessionEvent } from "./types.ts";

type TestContext = { after: (fn: () => Promise<void> | void) => void };

export async function tempFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-session-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** Collects events; waitFor resolves with the first event (already seen or still to come) that matches. */
export type EventLog = {
  all: SessionEvent[];
  publish: (event: SessionEvent) => void;
  waitFor<T extends SessionEvent["type"]>(type: T, match?: (event: Extract<SessionEvent, { type: T }>) => boolean, ms?: number):
    Promise<Extract<SessionEvent, { type: T }>>;
  ofType<T extends SessionEvent["type"]>(type: T): Extract<SessionEvent, { type: T }>[];
};

export function eventLog(): EventLog {
  const all: SessionEvent[] = [];
  const waiters: { test: (event: SessionEvent) => boolean; done: (event: SessionEvent) => void }[] = [];
  return {
    all,
    publish(event) {
      all.push(structuredClone(event));
      for (const waiter of [...waiters]) {
        if (waiter.test(event)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.done(event);
        }
      }
    },
    waitFor(type, match = () => true, ms = 3000) {
      type E = Extract<SessionEvent, { type: typeof type }>;
      const test = (event: SessionEvent) => event.type === type && match(event as E);
      const seen = all.find(test);
      if (seen) return Promise.resolve(seen as E);
      return new Promise<E>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event within ${ms} ms`)), ms);
        waiters.push({ test, done: (event) => { clearTimeout(timer); resolve(event as E); } });
      });
    },
    ofType(type) {
      return all.filter((event) => event.type === type) as Extract<SessionEvent, { type: typeof type }>[];
    },
  };
}

export type Lab = {
  dataDir: string;
  store: Store;
  environmentId: string;
  agentId: string;
  /** Two context modules wired into the agent: "First" at position 0, "Second" at position 1. */
  first: { id: string };
  second: { id: string };
  fake: FakeProvider;
  events: EventLog;
  sessions: Sessions;
  /** Opens the sessions again on the same data folder (as after a restart), with a new fake provider. */
  reopen(answers: FakeStep[][], more?: Partial<SessionsOptions>): Promise<Lab>;
};

/** fakeOptions go to every fake provider the lab makes (say cacheRules, so it takes pins). */
export async function makeLab(
  t: TestContext, answers: FakeStep[][], more: Partial<SessionsOptions> = {}, fakeOptions: Partial<FakeOptions> = {},
): Promise<Lab> {
  const dataDir = await tempFolder(t);
  const store = await openStore(dataDir);
  const env = await store.createEnvironment({ name: "Lab" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: { provider: "fake", model: "fake-model", effort: "low" } });
  const first = await store.createModule(env.id, { kind: "context", label: "First" });
  const second = await store.createModule(env.id, { kind: "context", label: "Second" });
  await store.writeModuleFile(first.id, "a.md", "first text\n");
  await store.writeModuleFile(second.id, "b.md", "second text\n");
  await store.addWire(env.id, { from: second.id, to: agent.id, delivers: { kind: "whole" } });
  await store.addWire(env.id, { from: first.id, to: agent.id, delivers: { kind: "whole" }, position: 0 });
  const base = { dataDir, store, environmentId: env.id, agentId: agent.id, first, second };
  const open = (scripted: FakeStep[][], options: Partial<SessionsOptions>): Lab => {
    const fake = createFakeProvider({ ...fakeOptions, answers: scripted });
    const providers = createProviderRegistry();
    providers.register(fake);
    const events = eventLog();
    const sessions = openSessions({ store, providers, publish: events.publish, retryDelay: () => 10, toolGraceMs: 200, ...options });
    t.after(() => sessions.close());
    return { ...base, fake, events, sessions, reopen: (next, nextOptions = {}) => Promise.resolve(open(next, nextOptions)) };
  };
  return open(answers, more);
}

/** A promise with its resolve outside, for tools that wait until a test lets them go. */
export function gate<T = void>(): { promise: Promise<T>; open: (value: T) => void } {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

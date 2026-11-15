import { test } from "node:test";
import assert from "node:assert/strict";
import { createProviderRegistry } from "./registry.ts";
import { createFakeProvider } from "./fake/fake.ts";

test("lists providers in the order they were registered and finds them by id", () => {
  const registry = createProviderRegistry();
  const first = createFakeProvider({ id: "first", answers: [] });
  const second = createFakeProvider({ id: "second", answers: [] });
  registry.register(first);
  registry.register(second);
  assert.deepEqual(registry.list().map((p) => p.id), ["first", "second"]);
  assert.equal(registry.get("second"), second);
  assert.equal(registry.get("missing"), undefined);
});

test("refuses a second provider with the same id and keeps the first", () => {
  const registry = createProviderRegistry();
  const original = createFakeProvider({ id: "same", answers: [] });
  registry.register(original);
  assert.throws(() => registry.register(createFakeProvider({ id: "same", answers: [] })), /already registered/);
  assert.equal(registry.get("same"), original);
  assert.equal(registry.list().length, 1);
});

test("refuses a provider without an id", () => {
  const registry = createProviderRegistry();
  assert.throws(() => registry.register(createFakeProvider({ id: "", answers: [] })), /needs an id/);
});

test("separate registries do not share providers", () => {
  const a = createProviderRegistry();
  const b = createProviderRegistry();
  a.register(createFakeProvider({ answers: [] }));
  assert.equal(b.list().length, 0);
});

test("list returns a copy that cannot change the registry", () => {
  const registry = createProviderRegistry();
  registry.register(createFakeProvider({ answers: [] }));
  registry.list().pop();
  assert.equal(registry.list().length, 1);
});

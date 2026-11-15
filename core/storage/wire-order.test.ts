import { test } from "node:test";
import assert from "node:assert/strict";
import { insertWire, moveWireInList, normalizePositions, reorderList, wiresTo } from "./wire-order.ts";
import type { Wire } from "./types.ts";

const whole = { kind: "whole" } as const;
const wire = (id: string, to: string, position: number): Wire => ({ id, from: "src", to, delivers: whole, position });

test("positions count per target and close gaps; ties keep list order", () => {
  const edited = [wire("a", "t", 5), wire("b", "t", 5), wire("c", "u", 9), wire("d", "t", 1)];
  const normal = normalizePositions(edited);
  assert.deepEqual(wiresTo(normal, "t").map((w) => [w.id, w.position]), [["d", 0], ["a", 1], ["b", 2]]);
  assert.deepEqual(wiresTo(normal, "u").map((w) => [w.id, w.position]), [["c", 0]]);
});

test("insert, move and reorder touch only the target's wires", () => {
  let wires = [wire("a", "t", 0), wire("b", "t", 1), wire("c", "u", 0)];
  wires = insertWire(wires, { id: "n", from: "src", to: "t", delivers: whole }, 1);
  assert.deepEqual(wiresTo(wires, "t").map((w) => w.id), ["a", "n", "b"]);
  wires = moveWireInList(wires, "a", 2);
  assert.deepEqual(wiresTo(wires, "t").map((w) => w.id), ["n", "b", "a"]);
  wires = reorderList(wires, "t", ["b", "a", "n"]);
  assert.deepEqual(wiresTo(wires, "t").map((w) => [w.id, w.position]), [["b", 0], ["a", 1], ["n", 2]]);
  assert.deepEqual(wiresTo(wires, "u").map((w) => [w.id, w.position]), [["c", 0]]);
  assert.throws(() => reorderList(wires, "t", ["b", "a"]));
  assert.throws(() => reorderList(wires, "t", ["b", "a", "a"]));
  assert.throws(() => moveWireInList(wires, "a", 3));
  assert.throws(() => insertWire(wires, { id: "x", from: "src", to: "t", delivers: whole }, -1));
});

// The order of wires into each target. Pure functions on one environment's wire list:
// positions count per target, from 0, with no gaps. The list itself keeps the order wires were added.

import { StorageError } from "./errors.ts";
import type { Wire } from "./types.ts";

/** The wires into this target, first to last. */
export function wiresTo(wires: readonly Wire[], target: string): Wire[] {
  // Array sort is stable, so equal positions (possible after a hand edit) keep the list order.
  return wires.filter((wire) => wire.to === target).sort((a, b) => a.position - b.position);
}

/** Renumbers every target's wires 0, 1, 2, ... keeping their order. */
export function normalizePositions(wires: readonly Wire[]): Wire[] {
  const positions = new Map<string, number>();
  for (const target of new Set(wires.map((wire) => wire.to))) {
    wiresTo(wires, target).forEach((wire, place) => positions.set(wire.id, place));
  }
  return wires.map((wire) => ({ ...wire, position: positions.get(wire.id) ?? 0 }));
}

/** Adds a wire into its target's order at the position (default: last); the others move down. */
export function insertWire(wires: readonly Wire[], wire: Omit<Wire, "position">, position?: number): Wire[] {
  const order = wiresTo(wires, wire.to).map((other) => other.id);
  const place = position ?? order.length;
  checkPlace(place, order.length);
  order.splice(place, 0, wire.id);
  return applyOrder([...wires, { ...wire, position: 0 }], wire.to, order);
}

/** Removes a wire; the target's later wires move up. */
export function removeWireFromList(wires: readonly Wire[], wireId: string): Wire[] {
  return normalizePositions(wires.filter((wire) => wire.id !== wireId));
}

/** Moves a wire to a new place among the wires into its target. */
export function moveWireInList(wires: readonly Wire[], wireId: string, position: number): Wire[] {
  const wire = wires.find((item) => item.id === wireId);
  if (!wire) throw new StorageError("not-found", `There is no wire with id ${wireId}.`);
  const order = wiresTo(wires, wire.to).map((item) => item.id).filter((id) => id !== wireId);
  checkPlace(position, order.length);
  order.splice(position, 0, wireId);
  return applyOrder(wires, wire.to, order);
}

/** Puts the wires into a target in exactly the given order; the list must name each of them once. */
export function reorderList(wires: readonly Wire[], target: string, wireIds: readonly string[]): Wire[] {
  const current = wiresTo(wires, target).map((wire) => wire.id);
  const sameSet = wireIds.length === current.length && new Set(wireIds).size === wireIds.length &&
    wireIds.every((id) => current.includes(id));
  if (!sameSet) {
    throw new StorageError("invalid", "A new order must name every wire into this module exactly once.");
  }
  return applyOrder(wires, target, wireIds);
}

function applyOrder(wires: readonly Wire[], target: string, order: readonly string[]): Wire[] {
  return wires.map((wire) => (wire.to === target ? { ...wire, position: order.indexOf(wire.id) } : wire));
}

function checkPlace(position: number, count: number): void {
  if (!Number.isInteger(position) || position < 0 || position > count) {
    throw new StorageError("invalid", `A wire position must be a whole number from 0 to ${count}.`);
  }
}

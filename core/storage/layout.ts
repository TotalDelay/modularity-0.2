// Where modules sit on a view's canvas: positions by module id, per environment and view, kept in a
// plain file in the environment's folder (`layout-<view>.json`). A view's layout is not the module,
// so it never goes into module.json.
// - Reading ignores ids that are not modules of the environment (deleted since); modules without a
//   stored place get a free one (`placeModules`), which is not written until someone moves them.
// - Writing merges: only the given modules move; ids that are no longer modules are dropped.

import { join } from "node:path";
import { StorageError, isMissing } from "./errors.ts";
import { isId } from "./ids.ts";
import { ENVIRONMENTS_FOLDER } from "./records.ts";
import { readFormatFile, writeFormatFile } from "./format-file.ts";
import type { EnvironmentRecord } from "./types.ts";

export const LAYOUT_FORMAT = 1;
/** The views that keep a layout; only the Context logic view for now. */
export type LayoutView = "context";
export const LAYOUT_VIEWS: readonly LayoutView[] = ["context"];

export type Point = { x: number; y: number };
export type Positions = Record<string, Point>;

/** How far a position may lie from the origin, so a broken number cannot push a module out of reach. */
export const MAX_COORDINATE = 100_000;

/** The room a module is given when a free place is looked for, and the grid of places tried. */
export const PLACE = { left: 64, top: 64, width: 256, height: 160, stepX: 320, stepY: 224, columns: 4 };

export function layoutPath(dataDir: string, environment: EnvironmentRecord, view: LayoutView): string {
  return join(dataDir, ENVIRONMENTS_FOLDER, environment.folder, `layout-${view}.json`);
}

/** The positions stored for the view, as they are (unknown ids included); no file means none. */
export async function readStoredPositions(dataDir: string, environment: EnvironmentRecord, view: LayoutView): Promise<Positions> {
  const path = layoutPath(dataDir, environment, view);
  let data: Record<string, unknown>;
  try {
    data = await readFormatFile(path, "The layout file", LAYOUT_FORMAT);
  } catch (error) {
    if (error instanceof StorageError && error.code === "not-found") return {};
    throw error;
  }
  try {
    return checkPositions(data.positions, "The layout file's positions");
  } catch (error) {
    if (error instanceof StorageError) {
      throw new StorageError("unreadable", `The file ${path} is not in the expected shape: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/** A place for every module in `moduleIds`: the stored one, or a free one. Ids not listed are left out. */
export async function readLayout(
  dataDir: string, environment: EnvironmentRecord, view: LayoutView, moduleIds: readonly string[],
): Promise<Positions> {
  return placeModules(await readStoredPositions(dataDir, environment, view), moduleIds);
}

/**
 * Stores new places for some modules and keeps the others; ids not in `moduleIds` (modules of the
 * environment) are refused, stored ids that are no longer modules are dropped. Gives the complete layout.
 * Callers run writes to one file one at a time.
 */
export async function writeLayout(
  dataDir: string, environment: EnvironmentRecord, view: LayoutView, moduleIds: readonly string[], changes: unknown,
): Promise<Positions> {
  const moved = checkPositions(changes, "The positions");
  const known = new Set(moduleIds);
  for (const id of Object.keys(moved)) {
    if (!known.has(id)) throw new StorageError("not-found", `There is no module with id ${id} in this environment.`);
  }
  const stored = await readStoredPositions(dataDir, environment, view);
  const kept: Positions = {};
  for (const id of moduleIds) {
    const place = moved[id] ?? stored[id];
    if (place) kept[id] = place;
  }
  try {
    await writeFormatFile(layoutPath(dataDir, environment, view), LAYOUT_FORMAT, { positions: kept });
  } catch (error) {
    // The environment's folder follows its name: a rename (or a delete) meanwhile leaves this path empty.
    if (isMissing(error)) {
      throw new StorageError("not-found", `The folder of environment "${environment.name}" is no longer at ${environment.folder}; it was renamed or deleted meanwhile.`, { cause: error });
    }
    throw error;
  }
  return placeModules(kept, moduleIds);
}

/** Every module gets its stored place; the rest get the first free places on the grid, in the given order. */
export function placeModules(stored: Positions, moduleIds: readonly string[]): Positions {
  const result: Positions = {};
  const taken: Point[] = [];
  for (const id of moduleIds) {
    const place = stored[id];
    if (place) {
      result[id] = { ...place };
      taken.push(place);
    }
  }
  let slot = 0;
  for (const id of moduleIds) {
    if (result[id]) continue;
    for (;; slot++) {
      const point = {
        x: PLACE.left + (slot % PLACE.columns) * PLACE.stepX,
        y: PLACE.top + Math.floor(slot / PLACE.columns) * PLACE.stepY,
      };
      if (!taken.some((other) => overlaps(point, other))) {
        result[id] = point;
        taken.push(point);
        slot++;
        break;
      }
    }
  }
  return result;
}

/** Two module rooms (with a gap around them) overlap. */
function overlaps(a: Point, b: Point): boolean {
  const gapX = PLACE.stepX - PLACE.width;
  const gapY = PLACE.stepY - PLACE.height;
  return Math.abs(a.x - b.x) < PLACE.width + gapX / 2 && Math.abs(a.y - b.y) < PLACE.height + gapY / 2;
}

/** Positions exactly as allowed: module ids to { x, y } with finite numbers in reach, rounded to whole pixels. */
export function checkPositions(value: unknown, what: string): Positions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} must be an object of module ids.`);
  const positions: Positions = {};
  for (const [id, point] of Object.entries(value)) {
    if (!isId(id, "module")) throw invalid(`${what}: "${id}" is not a module id.`);
    if (typeof point !== "object" || point === null || Array.isArray(point)) throw invalid(`${what}: the place of ${id} must be { x, y }.`);
    const keys = Object.keys(point).sort().join(",");
    const { x, y } = point as Record<string, unknown>;
    if (keys !== "x,y" || !inReach(x) || !inReach(y)) {
      throw invalid(`${what}: the place of ${id} needs numbers x and y between -${MAX_COORDINATE} and ${MAX_COORDINATE}, nothing else.`);
    }
    positions[id] = { x: Math.round(x), y: Math.round(y) };
  }
  return positions;
}

function inReach(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE;
}

function invalid(message: string): StorageError {
  return new StorageError("invalid", message);
}

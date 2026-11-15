// The files storage keeps, their format numbers, and the checks on everything that goes into them.
// The same checks run on what callers hand in and on what is read back from disk.

import { join } from "node:path";
import { StorageError } from "./errors.ts";
import { isId } from "./ids.ts";
import { checkFilePath } from "./file-paths.ts";
import { readFormatFile, writeFormatFile } from "./format-file.ts";
import type { AgentSettings, ContextSettings, Delivery, ModuleKind, Wire } from "./types.ts";

export const ENVIRONMENTS_FOLDER = "environments";
export const ENVIRONMENT_FILE = "environment.json";
export const WIRES_FILE = "wires.json";
export const MODULES_FOLDER = "modules";
export const MODULE_FILE = "module.json";
export const FILES_FOLDER = "files";

/** The newest format of each file this code reads and writes. */
export const ENVIRONMENT_FORMAT = 1;
export const MODULE_FORMAT = 1;
export const WIRES_FORMAT = 1;

const MAX_NAME = 200;
const MAX_DESCRIPTION = 20_000;

/** A name or label: trimmed, not empty, one line, at most 200 characters. */
export function checkName(value: unknown, what: string): string {
  if (typeof value !== "string") throw invalid(`${what} must be text.`);
  const name = value.trim();
  if (name === "") throw invalid(`${what} may not be empty.`);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw invalid(`${what} must be one line without control characters.`);
  if (name.length > MAX_NAME) throw invalid(`${what} may be at most ${MAX_NAME} characters long.`);
  return name;
}

export function checkDescription(value: unknown): string {
  if (typeof value !== "string") throw invalid("An environment description must be text.");
  if (value.length > MAX_DESCRIPTION) throw invalid(`An environment description may be at most ${MAX_DESCRIPTION} characters long.`);
  return value;
}

export function checkKind(value: unknown): ModuleKind {
  if (value === "agent" || value === "context") return value;
  throw invalid(`${JSON.stringify(value)} is not a module kind this version knows (agent, context).`);
}

/** Settings of a module of this kind; anything not belonging to the kind is refused. */
export function checkSettings(kind: "agent", value: unknown): AgentSettings;
export function checkSettings(kind: "context", value: unknown): ContextSettings;
export function checkSettings(kind: ModuleKind, value: unknown): AgentSettings | ContextSettings;
export function checkSettings(kind: ModuleKind, value: unknown): AgentSettings | ContextSettings {
  const settings = plainObject(value, "Module settings");
  if (kind === "context") {
    const extra = Object.keys(settings);
    if (extra.length > 0) throw invalid(`A context module has no settings; its files are its content (got ${extra.join(", ")}).`);
    return {};
  }
  const allowed = ["provider", "model", "effort"];
  for (const key of Object.keys(settings)) {
    if (!allowed.includes(key)) {
      throw invalid(`An agent module holds only provider, model and effort; "${key}" is not allowed. Text for the agent belongs in a context module.`);
    }
  }
  const { provider, model, effort } = settings;
  if (typeof provider !== "string" || typeof model !== "string" || typeof effort !== "string") {
    throw invalid("An agent module needs provider, model and effort, each as text.");
  }
  return { provider, model, effort };
}

/** A delivery exactly as allowed: whole, files (named, at least one, no repeats) or lines (1-based, from <= to). */
export function checkDelivery(value: unknown): Delivery {
  const delivery = plainObject(value, "What a wire delivers");
  const keys = Object.keys(delivery).sort().join(",");
  if (delivery.kind === "whole") {
    if (keys !== "kind") throw invalid('A wire delivering the whole module takes nothing besides kind "whole".');
    return { kind: "whole" };
  }
  if (delivery.kind === "files") {
    if (keys !== "files,kind") throw invalid('A wire delivering files takes kind "files" and a files list, nothing else.');
    const files = delivery.files;
    if (!Array.isArray(files) || files.length === 0) throw invalid("A wire delivering files needs at least one file.");
    const checked = files.map((file) => checkFilePath(file));
    if (new Set(checked).size !== checked.length) throw invalid("A wire names the same file twice.");
    return { kind: "files", files: checked };
  }
  if (delivery.kind === "lines") {
    if (keys !== "file,from,kind,to") throw invalid('A wire delivering lines takes kind "lines", file, from and to, nothing else.');
    const file = checkFilePath(delivery.file);
    const { from, to } = delivery;
    if (!isWholeNumber(from) || !isWholeNumber(to) || from < 1 || to < from) {
      throw invalid("A line range needs whole numbers from and to, starting at 1, with from no greater than to.");
    }
    return { kind: "lines", file, from, to };
  }
  throw invalid(`A wire delivers "whole", "files" or "lines", not ${JSON.stringify(delivery.kind)}.`);
}

// ---- environment.json ----

export type EnvironmentJson = { id: string; name: string; description: string };

export async function readEnvironmentJson(folderPath: string): Promise<EnvironmentJson> {
  const path = join(folderPath, ENVIRONMENT_FILE);
  const data = await readFormatFile(path, "The environment file", ENVIRONMENT_FORMAT);
  return inFile(path, () => {
    if (!isId(data.id, "environment")) throw invalid("It has no valid environment id.");
    return { id: data.id, name: checkName(data.name, "The environment name"), description: checkDescription(data.description) };
  });
}

export async function writeEnvironmentJson(folderPath: string, file: EnvironmentJson): Promise<void> {
  await writeFormatFile(join(folderPath, ENVIRONMENT_FILE), ENVIRONMENT_FORMAT, { ...file });
}

// ---- module.json ----

export type ModuleJson =
  | { id: string; kind: "agent"; label: string; settings: AgentSettings }
  | { id: string; kind: "context"; label: string; settings: ContextSettings };

export async function readModuleJson(folderPath: string): Promise<ModuleJson> {
  const path = join(folderPath, MODULE_FILE);
  const data = await readFormatFile(path, "The module file", MODULE_FORMAT);
  return inFile(path, () => {
    if (!isId(data.id, "module")) throw invalid("It has no valid module id.");
    const kind = checkKind(data.kind);
    const label = checkName(data.label, "The module label");
    if (kind === "agent") return { id: data.id, kind, label, settings: checkSettings("agent", data.settings) };
    return { id: data.id, kind, label, settings: checkSettings("context", data.settings) };
  });
}

export async function writeModuleJson(folderPath: string, file: ModuleJson): Promise<void> {
  await writeFormatFile(join(folderPath, MODULE_FILE), MODULE_FORMAT, { ...file });
}

// ---- wires.json ----

/** The wires of an environment; a missing wires.json means no wires. Positions come back as stored. */
export async function readWiresJson(environmentPath: string): Promise<Wire[]> {
  const path = join(environmentPath, WIRES_FILE);
  let data: Record<string, unknown>;
  try {
    data = await readFormatFile(path, "The wires file", WIRES_FORMAT);
  } catch (error) {
    if (error instanceof StorageError && error.code === "not-found") return [];
    throw error;
  }
  return inFile(path, () => {
    if (!Array.isArray(data.wires)) throw invalid("It has no wires list.");
    const seen = new Set<string>();
    return data.wires.map((item: unknown, number: number) => {
      const wire = plainObject(item, `Wire ${number + 1}`);
      const keys = Object.keys(wire).sort().join(",");
      if (keys !== "delivers,from,id,position,to") throw invalid(`Wire ${number + 1} must have exactly id, from, to, delivers and position.`);
      if (!isId(wire.id, "wire")) throw invalid(`Wire ${number + 1} has no valid wire id.`);
      if (seen.has(wire.id)) throw invalid(`The wire id ${wire.id} appears twice.`);
      seen.add(wire.id);
      if (!isId(wire.from, "module") || !isId(wire.to, "module")) throw invalid(`Wire ${wire.id} must join two module ids.`);
      if (!isWholeNumber(wire.position) || wire.position < 0) throw invalid(`Wire ${wire.id} has no valid position.`);
      return { id: wire.id, from: wire.from, to: wire.to, delivers: checkDelivery(wire.delivers), position: wire.position };
    });
  });
}

export async function writeWiresJson(environmentPath: string, wires: Wire[]): Promise<void> {
  await writeFormatFile(join(environmentPath, WIRES_FILE), WIRES_FORMAT, { wires });
}

// ---- helpers ----

function plainObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} must be an object.`);
  return value as Record<string, unknown>;
}

function isWholeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function invalid(message: string): StorageError {
  return new StorageError("invalid", message);
}

/** Runs checks on data read from a file; a failed check becomes "unreadable" and names the file. */
function inFile<T>(path: string, check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof StorageError) {
      throw new StorageError("unreadable", `The file ${path} is not in the expected shape: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

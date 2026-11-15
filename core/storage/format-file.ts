// Reading and writing our own JSON files. Every one carries "format": <number> as its first key.
// A file with a newer format than this code knows is refused, never half read.
// Every write is atomic: the text goes to a hidden file beside the target, then is renamed over it.

import { open, rename, rm, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { StorageError, isMissing } from "./errors.ts";

/** Writes the text to a hidden file beside the path, flushes it to disk, then renames it into place. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.tmp-${randomBytes(6).toString("hex")}`);
  try {
    const handle = await open(temporary, "wx");
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    // Leave nothing half written behind, then pass the original error on.
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Writes { format, ...body } as readable JSON, atomically. */
export async function writeFormatFile(path: string, format: number, body: Record<string, unknown>): Promise<void> {
  if ("format" in body) throw new Error("writeFormatFile: the body must not carry its own format key.");
  await writeFileAtomic(path, JSON.stringify({ format, ...body }, null, 2) + "\n");
}

/**
 * Reads one of our JSON files and checks its format number.
 * `what` names the file in messages ("The environment file"); `knownFormat` is the newest this code reads.
 * Throws StorageError: not-found when there is no file, too-new for a newer format, unreadable otherwise.
 */
export async function readFormatFile(path: string, what: string, knownFormat: number): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) throw new StorageError("not-found", `${what} ${path} does not exist.`, { cause: error });
    throw new StorageError("unreadable", `${what} ${path} could not be read: ${messageOf(error)}`, { cause: error });
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new StorageError("unreadable", `${what} ${path} is not valid JSON: ${messageOf(error)}`, { cause: error });
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new StorageError("unreadable", `${what} ${path} does not hold a JSON object.`);
  }
  const record = data as Record<string, unknown>;
  const format = record.format;
  if (typeof format !== "number" || !Number.isInteger(format) || format < 1) {
    throw new StorageError("unreadable", `${what} ${path} has no valid "format" number.`);
  }
  if (format > knownFormat) {
    throw new StorageError(
      "too-new",
      `${what} ${path} has format ${format}, but this version of Modularity only knows format ${knownFormat} or older. ` +
        `It was written by a newer version and was not read.`,
    );
  }
  return record;
}

/** The message of any thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

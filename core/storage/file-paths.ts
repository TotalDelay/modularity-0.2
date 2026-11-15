// Paths of files inside a module's files/ folder. A path is relative, uses "/" between parts and
// can never lead outside the folder: not by "..", not by an absolute path, not through a link.

import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { StorageError, isMissing } from "./errors.ts";

/**
 * Checks a path given for a file inside files/ and returns it unchanged.
 * Refused: empty, absolute, a drive letter, backslashes, empty parts, "." or "..",
 * parts starting with "." (hidden files are not module content), control characters.
 */
export function checkFilePath(path: unknown): string {
  if (typeof path !== "string" || path === "") throw invalidPath(path, "it is empty");
  if (/[\u0000-\u001f\u007f]/.test(path)) throw invalidPath(path, "it holds control characters");
  if (path.includes("\\")) throw invalidPath(path, "use / between folders, not \\");
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) throw invalidPath(path, "it must be relative to the module's files");
  for (const part of path.split("/")) {
    if (part === "") throw invalidPath(path, "it has an empty part");
    if (part === "." || part === "..") throw invalidPath(path, "it may not contain . or ..");
    if (part.startsWith(".")) throw invalidPath(path, "names starting with . are hidden and not module content");
  }
  return path;
}

/**
 * The real location of a path inside root, after following links, refused when it lies outside root.
 * `existing` is a path that exists (the file itself, or the folder it will be written into).
 */
export async function realPathInside(root: string, existing: string, shownPath: string): Promise<string> {
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await realpath(root);
    realTarget = await realpath(existing);
  } catch (error) {
    if (isMissing(error)) throw new StorageError("not-found", `There is no file "${shownPath}".`, { cause: error });
    throw error;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw invalidPath(shownPath, "it leads outside the module's files");
  }
  return realTarget;
}

/** Joins a checked relative path onto root, using this system's separator. */
export function joinInside(root: string, checkedPath: string): string {
  return join(root, ...checkedPath.split("/"));
}

function invalidPath(path: unknown, reason: string): StorageError {
  return new StorageError("invalid", `The file path ${JSON.stringify(path)} is not allowed: ${reason}.`);
}

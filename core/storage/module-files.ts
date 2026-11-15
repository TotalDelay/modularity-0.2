// The files inside one module's files/ folder: list, read, write (atomically), delete.
// Every path is checked first and must stay inside the folder, also through links.

import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { StorageError, isMissing } from "./errors.ts";
import { checkFilePath, joinInside, realPathInside } from "./file-paths.ts";
import { writeFileAtomic } from "./format-file.ts";
import type { ModuleFile } from "./types.ts";

/** Every visible regular file under root, sorted by path; links and hidden names are left out. */
export async function listFiles(root: string): Promise<ModuleFile[]> {
  const found: ModuleFile[] = [];
  async function walk(folder: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error) && prefix === "") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) await walk(joinInside(root, path), path + "/");
      else if (entry.isFile()) found.push({ path, size: (await lstat(joinInside(root, path))).size });
    }
  }
  await walk(root, "");
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The text of one file. */
export async function readTextFile(root: string, path: string): Promise<string> {
  const checked = checkFilePath(path);
  const real = await realPathInside(root, joinInside(root, checked), checked);
  if (!(await lstat(real)).isFile()) throw new StorageError("invalid", `"${checked}" is a folder, not a file.`);
  return await readFile(real, "utf8");
}

/** Writes the text to the file, making folders on the way; replaces what was there. */
export async function writeTextFile(root: string, path: string, text: string): Promise<void> {
  const checked = checkFilePath(path);
  if (typeof text !== "string") throw new StorageError("invalid", "A file's content must be text.");
  const full = joinInside(root, checked);
  await mkdir(dirname(full), { recursive: true });
  // Check the folder it lands in, then the file itself: a link there could point anywhere.
  await realPathInside(root, dirname(full), checked);
  const existing = await lstatOrNothing(full);
  if (existing?.isSymbolicLink()) throw new StorageError("invalid", `"${checked}" is a link; links are not written through.`);
  if (existing?.isDirectory()) throw new StorageError("invalid", `"${checked}" is a folder, not a file.`);
  await writeFileAtomic(full, text);
}

/** Deletes one file. */
export async function deleteFile(root: string, path: string): Promise<void> {
  const checked = checkFilePath(path);
  const full = joinInside(root, checked);
  await realPathInside(root, dirname(full), checked);
  const existing = await lstatOrNothing(full);
  if (!existing) throw new StorageError("not-found", `There is no file "${checked}".`);
  if (existing.isDirectory()) throw new StorageError("invalid", `"${checked}" is a folder, not a file.`);
  await rm(full);
}

/** True when the path names an existing regular file inside root. */
export async function fileExists(root: string, path: string): Promise<boolean> {
  const checked = checkFilePath(path);
  try {
    const real = await realPathInside(root, joinInside(root, checked), checked);
    return (await lstat(real)).isFile();
  } catch (error) {
    if (error instanceof StorageError && error.code === "not-found") return false;
    throw error;
  }
}

async function lstatOrNothing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

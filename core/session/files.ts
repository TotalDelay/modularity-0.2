// The files of one session, all inside <data>/sessions/<session-id>/:
//   session.json      { format, id, environmentId, agentModuleId, title, titleFromUser, state, error, waiting,
//                       limit, carryOnAtReset, queue, createdAt, updatedAt, calls, images }   (format 1 also fixes the layout below)
//   messages.jsonl    one message per line, exactly as sent to the model (picture paths are relative to the folder)
//   meta.jsonl        screen-only facts keyed by message index: { format, index, at, from, call? } or { format, index, at, change }
//   draft.json        { format, text }   the half-typed text
//   calls/<n>.json    { format, ...CallRecord }   one file per model call, n = 1, 2, … (zero-padded to 4)
//   pieces/<sha256>.txt  the text of every distinct piece ever sent, stored once
//   images/<n>.<ext>  the session's pictures; messages point to them
// JSON files are written atomically (core/storage/format-file.ts); the .jsonl files are appended line by line,
// and messages.jsonl is rewritten whole (atomically) only when its last message grows or a repair changes it.

import { appendFile, copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import { StorageError, isMissing } from "../storage/errors.ts";
import { messageOf, readFormatFile, writeFileAtomic, writeFormatFile } from "../storage/format-file.ts";
import type { ImagePart, Message } from "../../providers/types.ts";
import type { CallRecord, ImageInput, LimitWait, MessageMeta, QueuedMessage, SessionState, Waiting } from "./types.ts";

export const SESSIONS_FOLDER = "sessions";
export const SESSION_FORMAT = 1;
export const META_FORMAT = 1;
export const DRAFT_FORMAT = 1;
export const CALL_FORMAT = 1;

/** session.json without its format key. */
export type SessionJson = {
  id: string;
  environmentId: string;
  agentModuleId: string;
  title: string;
  titleFromUser: boolean;
  state: SessionState;
  error: string | null;
  waiting: Waiting | null;
  limit: LimitWait | null;
  carryOnAtReset: boolean;
  queue: QueuedMessage[];
  createdAt: number;
  updatedAt: number;
  calls: number;
  images: number;
};

/** One line of meta.jsonl: the facts of a new message, or a later change to it. */
export type MetaLine =
  | { index: number; at: number; from: MessageMeta["from"]; call?: number }
  | { index: number; at: number; change: string };

export const sessionsRoot = (dataDir: string) => join(dataDir, SESSIONS_FOLDER);
export const sessionFolder = (dataDir: string, id: string) => join(dataDir, SESSIONS_FOLDER, id);

const STATES: SessionState[] = ["idle", "running", "error", "waiting_reset"];

export async function makeSessionFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const name of ["calls", "pieces", "images"]) await mkdir(join(folder, name), { recursive: true });
}

export async function readSessionJson(folder: string): Promise<SessionJson> {
  const path = join(folder, "session.json");
  const data = await readFormatFile(path, "The session file", SESSION_FORMAT);
  const fail = (what: string) => new StorageError("unreadable", `The session file ${path} is not in the expected shape: ${what}`);
  for (const key of ["id", "environmentId", "agentModuleId", "title"] as const) {
    if (typeof data[key] !== "string") throw fail(`${key} must be text.`);
  }
  if (!STATES.includes(data.state as SessionState)) throw fail(`state ${JSON.stringify(data.state)} is not known.`);
  for (const key of ["createdAt", "updatedAt", "calls", "images"] as const) {
    if (typeof data[key] !== "number") throw fail(`${key} must be a number.`);
  }
  if (!Array.isArray(data.queue)) throw fail("queue must be a list.");
  return {
    id: data.id as string,
    environmentId: data.environmentId as string,
    agentModuleId: data.agentModuleId as string,
    title: data.title as string,
    titleFromUser: data.titleFromUser === true,
    state: data.state as SessionState,
    error: typeof data.error === "string" ? data.error : null,
    waiting: (data.waiting ?? null) as Waiting | null,
    limit: (data.limit ?? null) as LimitWait | null,
    carryOnAtReset: data.carryOnAtReset === true,
    queue: data.queue as QueuedMessage[],
    createdAt: data.createdAt as number,
    updatedAt: data.updatedAt as number,
    calls: data.calls as number,
    images: data.images as number,
  };
}

export async function writeSessionJson(folder: string, json: SessionJson): Promise<void> {
  await writeFormatFile(join(folder, "session.json"), SESSION_FORMAT, { ...json });
}

// ---- messages.jsonl and meta.jsonl ----

/** Reads the lines of a .jsonl file; a missing file has no lines. */
async function readLines(path: string, what: string): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw new StorageError("unreadable", `${what} ${path} could not be read: ${messageOf(error)}`, { cause: error });
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, at) => {
    try {
      return JSON.parse(line) as unknown;
    } catch (error) {
      throw new StorageError("unreadable", `${what} ${path} has a broken line ${at + 1}: ${messageOf(error)}`, { cause: error });
    }
  });
}

export async function readMessages(folder: string): Promise<Message[]> {
  const path = join(folder, "messages.jsonl");
  const lines = await readLines(path, "The messages file");
  return lines.map((line, at) => {
    const message = line as Message;
    if (typeof line !== "object" || line === null || (message.role !== "user" && message.role !== "assistant") ||
      !Array.isArray(message.content)) {
      throw new StorageError("unreadable", `The messages file ${path} has a line ${at + 1} that is not a message.`);
    }
    return message;
  });
}

export async function appendMessage(folder: string, message: Message): Promise<void> {
  await appendFile(join(folder, "messages.jsonl"), JSON.stringify(message) + "\n", "utf8");
}

export async function rewriteMessages(folder: string, messages: Message[]): Promise<void> {
  await writeFileAtomic(join(folder, "messages.jsonl"), messages.map((m) => JSON.stringify(m) + "\n").join(""));
}

export async function appendMeta(folder: string, line: MetaLine): Promise<void> {
  await appendFile(join(folder, "meta.jsonl"), JSON.stringify({ format: META_FORMAT, ...line }) + "\n", "utf8");
}

export async function readMeta(folder: string): Promise<MetaLine[]> {
  const path = join(folder, "meta.jsonl");
  const lines = await readLines(path, "The message facts file");
  return lines.map((line, at) => {
    const data = line as Record<string, unknown>;
    if (typeof data.format !== "number" || data.format > META_FORMAT) {
      throw new StorageError("too-new", `The message facts file ${path} line ${at + 1} has a format this version does not know.`);
    }
    const { format: _format, ...rest } = data;
    return rest as MetaLine;
  });
}

/** Folds meta lines into one entry per message; a message without a line gets time 0 and from "app". */
export function foldMeta(lines: MetaLine[], count: number): MessageMeta[] {
  const meta: MessageMeta[] = Array.from({ length: count }, (_, index) => ({ index, at: 0, from: "app", changes: [] }));
  for (const line of lines) {
    const entry = meta[line.index];
    if (!entry) continue; // a line about a message that was cut away later
    if ("change" in line) entry.changes.push({ at: line.at, what: line.change });
    else {
      entry.at = line.at;
      entry.from = line.from;
      if (line.call !== undefined) entry.call = line.call;
      entry.changes = [];
    }
  }
  return meta;
}

// ---- draft.json ----

export async function readDraft(folder: string): Promise<string> {
  try {
    const data = await readFormatFile(join(folder, "draft.json"), "The draft file", DRAFT_FORMAT);
    return typeof data.text === "string" ? data.text : "";
  } catch (error) {
    if (error instanceof StorageError && error.code === "not-found") return "";
    throw error;
  }
}

export async function writeDraft(folder: string, text: string): Promise<void> {
  await writeFormatFile(join(folder, "draft.json"), DRAFT_FORMAT, { text });
}

// ---- calls/ and pieces/ ----

const callFile = (folder: string, number: number) => join(folder, "calls", `${String(number).padStart(4, "0")}.json`);

export async function writeCall(folder: string, record: CallRecord): Promise<void> {
  await writeFormatFile(callFile(folder, record.number), CALL_FORMAT, { ...record });
}

export async function readCall(folder: string, number: number): Promise<CallRecord> {
  const data = await readFormatFile(callFile(folder, number), "The call file", CALL_FORMAT);
  const { format: _format, ...record } = data;
  // Call files written before these fields were kept have no route pieces, cache scope or pins recorded.
  return { routePieces: [], cacheScope: null, pins: [], ...record } as unknown as CallRecord;
}

export function pieceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Stores a piece's text once under its hash and gives the hash. */
export async function writePiece(folder: string, text: string): Promise<string> {
  const sha256 = pieceHash(text);
  const path = join(folder, "pieces", `${sha256}.txt`);
  try {
    await stat(path);
    return sha256;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await writeFileAtomic(path, text);
  return sha256;
}

export async function readPiece(folder: string, sha256: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new StorageError("unreadable", `"${sha256}" is not a piece hash.`);
  return await readFile(join(folder, "pieces", `${sha256}.txt`), "utf8");
}

// ---- images/ ----

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MEDIA_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** Copies a picture into images/ as number n and gives the part that points to it (path relative to the folder). */
export async function saveImage(folder: string, input: ImageInput, number: number): Promise<ImagePart> {
  const mediaType = input.mediaType ?? ("path" in input ? MEDIA_TYPES[extname(input.path).toLowerCase()] : undefined);
  const extension = mediaType ? EXTENSIONS[mediaType] : undefined;
  if (!mediaType || !extension) {
    const what = "path" in input ? `The picture ${input.path}` : "A picture";
    throw new StorageError("invalid", `${what} is not a PNG, JPEG, GIF or WebP picture.`);
  }
  const relative = `images/${String(number).padStart(4, "0")}.${extension}`;
  const target = join(folder, relative);
  if ("path" in input) {
    try {
      await copyFile(input.path, target);
    } catch (error) {
      throw new StorageError("invalid", `The picture ${input.path} could not be read: ${messageOf(error)}`, { cause: error });
    }
  } else {
    await writeFile(target, input.data);
  }
  return { type: "image", path: relative, mediaType };
}

/** The absolute path of a file named relative to the session folder; refuses paths that leave the folder. */
export function insideFolder(folder: string, relative: string): string {
  const root = resolve(folder);
  const full = resolve(root, relative);
  if (!full.startsWith(root + sep)) throw new StorageError("invalid", `"${relative}" is not a file of this session.`);
  return full;
}

/** The session ids found as folders under sessions/. */
export async function listSessionFolders(dataDir: string): Promise<string[]> {
  try {
    const entries = await readdir(sessionsRoot(dataDir), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

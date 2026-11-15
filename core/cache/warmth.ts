// Cache warmth: for every pin a call sent, per agent, provider, sign-in route and model (a provider's cache belongs
// to one model), what the provider saw before the pin and until when it stays warm.
// - After every call with usage: a pin whose prefix is unchanged and still warm is renewed when the call read from
//   the cache ("confirmed"), and marked "not-used" when it read nothing; any other pin is "written" when the call
//   wrote to the cache, "confirmed" when it only read, "not-used" when neither. Warm until the call's start + pin time.
// - Expired (the time ran out) and changed (the text before the pin changed) are worked out when shown.
// - Kept in <data>/cache-warmth.json, only an index: it is rebuilt from the call files (each keeps the pins it sent)
//   when missing or unreadable, or on request. Entries cold for more than a day are dropped when it is written.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { StorageError } from "../storage/errors.ts";
import { messageOf, readFormatFile, writeFormatFile } from "../storage/format-file.ts";
import { pinMs } from "../assembly/pins.ts";
import type { AssemblyReport, PinReport, WarmthReport, WarmthState } from "../assembly/types.ts";
import { listSessionFolders, readCall, sessionFolder } from "../session/files.ts";
import type { CallRecord } from "../session/types.ts";
import type { StoredWarmthState, WarmthEntry } from "./types.ts";

export const WARMTH_FILE = "cache-warmth.json";
export const WARMTH_FORMAT = 1;
const DAY = 24 * 60 * 60_000;

/** Which entry a pin of a call belongs to. */
export type WarmthKey = { agent: string; provider: string; scope: string | null; model: string; pin: string; session: string | null };

export function keyOf(key: WarmthKey): string {
  return JSON.stringify([key.agent, key.provider, key.scope, key.model, key.pin, key.session]);
}

/** The new state of every pin the call sent (applied to entries); empty when the call reported no usage. */
export function applyCall(entries: Map<string, WarmthEntry>, session: string, record: CallRecord): WarmthEntry[] {
  const usage = record.usage;
  if (!usage || record.pins.length === 0) return [];
  const at = record.startedAt;
  const changed: WarmthEntry[] = [];
  for (const sent of record.pins) {
    const key: WarmthKey = {
      agent: record.agentModuleId, provider: record.provider, scope: record.cacheScope, model: record.model,
      pin: sent.id, session: sent.kind === "conversation" ? session : null,
    };
    const before = entries.get(keyOf(key));
    const stillWarm = before !== undefined && before.state !== "not-used" && before.warmUntil !== null && before.warmUntil > at;
    const samePrefix = stillWarm && (sent.kind === "wire"
      ? before.fingerprint === sent.fingerprint
      : sent.continues !== null && before.call.session === session && before.call.number === sent.continues);
    const read = usage.cacheRead > 0;
    const state: StoredWarmthState = samePrefix
      ? (read ? "confirmed" : "not-used")
      : usage.cacheWrite > 0 ? "written" : read ? "confirmed" : "not-used";
    const entry: WarmthEntry = {
      ...key, ttl: sent.pin, fingerprint: sent.fingerprint, piecesFingerprint: sent.piecesFingerprint,
      messageCount: sent.messageCount, call: { session, number: record.number }, at,
      warmUntil: state === "not-used" ? null : at + pinMs(sent.pin), state,
    };
    entries.set(keyOf(key), entry);
    changed.push(entry);
  }
  return changed;
}

const WORDS: Record<WarmthState, string> = {
  written: "warm (written, not read yet)",
  confirmed: "warm (the provider read it)",
  "not-used": "cold (the provider did not use it)",
  expired: "cold: the time ran out",
  changed: "cold: the text changed",
};

/** One entry as the screen shows it, with expired and changed worked out for now and the current text. */
export function reportEntry(entry: WarmthEntry, piecesFingerprint: string, now: number): WarmthReport {
  let state: WarmthState = entry.state;
  if (state !== "not-used") {
    if (entry.piecesFingerprint !== piecesFingerprint) state = "changed";
    else if (entry.warmUntil === null || entry.warmUntil <= now) state = "expired";
  }
  const warm = state === "written" || state === "confirmed";
  return {
    provider: entry.provider, scope: entry.scope, model: entry.model, session: entry.session, at: entry.at,
    warmUntil: warm ? entry.warmUntil : null, state, warm, words: WORDS[state],
  };
}

/**
 * The warmth of one pin of an agent, newest first: a wire pin per model it was sent to; the conversation pin per
 * model the newest session's conversation.
 */
export function warmthOfPin(entries: Iterable<WarmthEntry>, agent: string, pin: PinReport, now: number): WarmthReport[] {
  const id = pin.kind === "conversation" ? "conversation" : pin.wireId;
  const mine = [...entries].filter((entry) => entry.agent === agent && entry.pin === id).sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const out: WarmthReport[] = [];
  for (const entry of mine) {
    const model = JSON.stringify([entry.provider, entry.scope, entry.model]);
    if (seen.has(model)) continue;
    seen.add(model);
    out.push(reportEntry(entry, pin.piecesFingerprint, now));
  }
  return out;
}

/** Fills in the warmth of every pin of an assembly report. */
export function addWarmth(report: AssemblyReport, entries: Iterable<WarmthEntry>, now: number): void {
  const list = [...entries];
  for (const pin of report.pins.list) pin.warmth = warmthOfPin(list, report.agent.id, pin, now);
}

export type Warmth = {
  /** Where the warmth file is. */
  file: string;
  /** Loads the file now (rebuilding it when missing or unreadable); gives what went wrong so far. */
  load(): Promise<string[]>;
  /** The entry for a key, as now (after loading the file). */
  entry(key: WarmthKey): Promise<WarmthEntry | undefined>;
  /** Applies a finished call and writes the file; gives the changed entries and a write problem, if any. */
  record(session: string, record: CallRecord): Promise<{ changed: WarmthEntry[]; problem: string | null }>;
  /** Every entry of one agent. */
  entriesFor(agent: string): Promise<WarmthEntry[]>;
  /** Reads every call file again and makes the warmth from them alone; gives what could not be read. */
  rebuild(): Promise<string[]>;
  /** What went wrong reading or writing the file (shown by the server). */
  problems(): string[];
};

/** Keeps the warmth of one data folder. Loads the file on first use (rebuilt from the call files when missing). */
export function openWarmth(dataDir: string, now: () => number = Date.now): Warmth {
  const file = join(dataDir, WARMTH_FILE);
  let entries = new Map<string, WarmthEntry>();
  const problems: string[] = [];
  let loading: Promise<void> | null = null;
  let writes: Promise<unknown> = Promise.resolve();

  const ready = () => (loading ??= load());

  /** Never fails: what goes wrong is kept in problems (warmth then starts empty), so sessions work without it. */
  async function load(): Promise<void> {
    try {
      entries = readEntries(await readFormatFile(file, "The cache warmth file", WARMTH_FORMAT));
      return;
    } catch (error) {
      if (!(error instanceof StorageError && error.code === "not-found")) {
        problems.push(`${messageOf(error)} It is rebuilt from the call files.`);
      }
    }
    try {
      await rebuildNow();
    } catch (error) {
      problems.push(`The cache warmth could not be rebuilt from the call files: ${messageOf(error)}`);
    }
  }

  async function rebuildNow(): Promise<string[]> {
    const { records, unread } = await allCalls(dataDir);
    const fresh = new Map<string, WarmthEntry>();
    for (const { session, record } of records) applyCall(fresh, session, record);
    entries = fresh;
    problems.push(...unread);
    const problem = await save();
    return problem ? [...unread, problem] : unread;
  }

  /** Writes the file (one write at a time); gives the problem when it failed. */
  function save(): Promise<string | null> {
    const cutoff = now() - DAY;
    for (const [key, entry] of entries) if ((entry.warmUntil ?? entry.at) < cutoff) entries.delete(key);
    const snapshot = [...entries.values()];
    const done = writes.then(() => writeFormatFile(file, WARMTH_FORMAT, { entries: snapshot })).then(
      () => null,
      (error: unknown) => {
        const problem = `The cache warmth file ${file} could not be written: ${messageOf(error)}`;
        problems.push(problem);
        return problem;
      },
    );
    writes = done;
    return done;
  }

  return {
    file,
    async load() {
      await ready();
      return [...problems];
    },
    async entry(key) {
      await ready();
      return entries.get(keyOf(key));
    },
    async record(session, record) {
      await ready();
      const changed = applyCall(entries, session, record);
      if (changed.length === 0) return { changed, problem: null };
      return { changed: structuredClone(changed), problem: await save() };
    },
    async entriesFor(agent) {
      await ready();
      return structuredClone([...entries.values()].filter((entry) => entry.agent === agent));
    },
    async rebuild() {
      await ready();
      return await rebuildNow();
    },
    problems: () => [...problems],
  };
}

/** Every call file of every session, oldest first, and what could not be read. */
async function allCalls(dataDir: string): Promise<{ records: { session: string; record: CallRecord }[]; unread: string[] }> {
  const records: { session: string; record: CallRecord }[] = [];
  const unread: string[] = [];
  for (const session of await listSessionFolders(dataDir)) {
    const folder = sessionFolder(dataDir, session);
    let names: string[];
    try {
      names = await readdir(join(folder, "calls"));
    } catch (error) {
      unread.push(`The calls of session ${session} could not be listed: ${messageOf(error)}`);
      continue;
    }
    for (const name of names) {
      const match = /^(\d{4,})\.json$/.exec(name);
      if (!match) continue;
      try {
        records.push({ session, record: await readCall(folder, Number(match[1])) });
      } catch (error) {
        unread.push(messageOf(error));
      }
    }
  }
  records.sort((a, b) => a.record.startedAt - b.record.startedAt || a.record.number - b.record.number);
  return { records, unread };
}

/** The entries of the file, checked enough that a broken file is noticed (and rebuilt) rather than half used. */
function readEntries(data: Record<string, unknown>): Map<string, WarmthEntry> {
  if (!Array.isArray(data.entries)) throw new StorageError("unreadable", "The cache warmth file has no entries list.");
  const out = new Map<string, WarmthEntry>();
  for (const item of data.entries as WarmthEntry[]) {
    const fine = typeof item === "object" && item !== null && typeof item.agent === "string" && typeof item.provider === "string" &&
      typeof item.model === "string" && typeof item.pin === "string" && (item.ttl === "5m" || item.ttl === "1h") &&
      typeof item.fingerprint === "string" && typeof item.at === "number" &&
      (item.state === "written" || item.state === "confirmed" || item.state === "not-used");
    if (!fine) throw new StorageError("unreadable", "The cache warmth file has an entry this version cannot read.");
    out.set(keyOf(item), item);
  }
  return out;
}

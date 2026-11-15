// One loaded session in memory: its record, its messages and its running controls. Memory is changed first
// (at once, so a running turn and a new message never see half a change), then the matching file writes are
// queued in order. flush() waits for them and throws the first write that failed.

import {
  appendMessage, appendMeta, foldMeta, rewriteMessages, writeSessionJson,
} from "./files.ts";
import type { MetaLine, SessionJson } from "./files.ts";
import type { Message } from "../../providers/types.ts";
import type { MessageMeta, Publish, SessionEvent, SessionSummary } from "./types.ts";

/** Why the running call or wait is being ended. */
export type AbortReason = "now" | "stop" | "shutdown";

export type LiveSession = {
  folder: string;
  record: SessionJson;
  messages: Message[];
  metaLines: MetaLine[];
  /** The turn now running, if any. */
  turn: Promise<void> | null;
  /** Ends the model call now streaming. */
  callAbort: AbortController | null;
  /** Ends a wait before trying again. */
  wake: (() => void) | null;
  /** One cancel per running tool call, by call id. */
  toolAborts: Map<string, AbortController>;
  abortReason: AbortReason | null;
  /** Pictures known to fit, as "path|maxSide|maxBytes", so each is read only once per set of limits. */
  fitted: Set<string>;
  writes: Promise<void>;
  writeError: unknown;
};

export function makeLive(folder: string, record: SessionJson, messages: Message[], metaLines: MetaLine[]): LiveSession {
  return {
    folder, record, messages, metaLines, turn: null, callAbort: null, wake: null, toolAborts: new Map(),
    abortReason: null, fitted: new Set(), writes: Promise.resolve(), writeError: undefined,
  };
}

/** Why the turn is being cut right now. A function, so checks after an await read it fresh. */
export function cutReason(live: LiveSession): AbortReason | null {
  return live.abortReason;
}

/** Queues a file write after the ones before it. A failure is kept and thrown by the next flush(). */
export function queueWrite(live: LiveSession, work: () => Promise<void>): void {
  live.writes = live.writes.then(work).catch((error: unknown) => {
    if (live.writeError === undefined) live.writeError = error;
  });
}

/** Waits for every queued write; throws the first one that failed (once). */
export async function flush(live: LiveSession): Promise<void> {
  await live.writes;
  if (live.writeError !== undefined) {
    const error = live.writeError;
    live.writeError = undefined;
    throw error;
  }
}

export function summaryOf(live: LiveSession): SessionSummary {
  const r = live.record;
  return {
    id: r.id, environmentId: r.environmentId, agentModuleId: r.agentModuleId, title: r.title, titleFromUser: r.titleFromUser,
    state: r.state, error: r.error, waiting: r.waiting ? { ...r.waiting } : null,
    limit: r.limit ? { ...r.limit } : null, carryOnAtReset: r.carryOnAtReset, queued: structuredClone(r.queue),
    messageCount: live.messages.length, calls: r.calls, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

export function metaOf(live: LiveSession, index: number): MessageMeta {
  const entry = foldMeta(live.metaLines.filter((line) => line.index === index), index + 1)[index];
  if (!entry) throw new Error(`session ${live.record.id} has no message ${index}`);
  return entry;
}

/** Everything a live session changes goes through these, so memory, files and events stay in step. */
export type Changes = {
  /** Saves the record (after a change to it) and publishes session.changed. */
  saved(live: LiveSession): void;
  add(live: LiveSession, message: Message, from: MessageMeta["from"], call?: number): number;
  /** Rewrites a message changed in memory (always the whole file, atomically) and publishes message.updated. */
  updated(live: LiveSession, index: number, what: string): void;
  /** Puts a message in at index (a repair between two stored messages) by cutting and adding again. */
  insert(live: LiveSession, index: number, message: Message, from: MessageMeta["from"]): void;
  publish: Publish;
};

type EventBody = SessionEvent extends infer E ? E extends SessionEvent ? Omit<E, "session" | "at"> : never : never;

export function makeChanges(publish: Publish): Changes {
  const send = (live: LiveSession, body: EventBody) => {
    publish({ ...body, session: live.record.id, at: Date.now() } as SessionEvent);
  };
  const changes: Changes = {
    publish,
    saved(live) {
      live.record.updatedAt = Date.now();
      const snapshot = structuredClone(live.record);
      queueWrite(live, () => writeSessionJson(live.folder, snapshot));
      send(live, { type: "session.changed", summary: summaryOf(live) });
    },
    add(live, message, from, call) {
      const index = live.messages.length;
      live.messages.push(message);
      const line: MetaLine = call === undefined ? { index, at: Date.now(), from } : { index, at: Date.now(), from, call };
      live.metaLines.push(line);
      const copy = structuredClone(message);
      queueWrite(live, async () => {
        await appendMessage(live.folder, copy);
        await appendMeta(live.folder, line);
      });
      send(live, { type: "message.added", index, message: structuredClone(message), meta: metaOf(live, index) });
      changes.saved(live);
      return index;
    },
    updated(live, index, what) {
      const line: MetaLine = { index, at: Date.now(), change: what };
      live.metaLines.push(line);
      const copy = structuredClone(live.messages);
      queueWrite(live, async () => {
        await rewriteMessages(live.folder, copy);
        await appendMeta(live.folder, line);
      });
      const message = live.messages[index];
      if (message) send(live, { type: "message.updated", index, message: structuredClone(message), meta: metaOf(live, index) });
    },
    insert(live, index, message, from) {
      const after = live.messages.splice(index);
      const afterMeta = after.map((_, at) => metaOf(live, index + at));
      send(live, { type: "messages.truncated", length: index });
      live.messages.push(message);
      live.metaLines.push({ index, at: Date.now(), from });
      after.forEach((moved, at) => {
        live.messages.push(moved);
        const old = afterMeta[at];
        live.metaLines.push({ index: index + 1 + at, at: old?.at ?? 0, from: old?.from ?? "app", ...(old?.call ? { call: old.call } : {}) });
      });
      const copy = structuredClone(live.messages);
      const lines = live.metaLines.slice(-(after.length + 1));
      queueWrite(live, async () => {
        await rewriteMessages(live.folder, copy);
        for (const line of lines) await appendMeta(live.folder, line);
      });
      for (let at = index; at < live.messages.length; at++) {
        const moved = live.messages[at];
        if (moved) send(live, { type: "message.added", index: at, message: structuredClone(moved), meta: metaOf(live, at) });
      }
      changes.saved(live);
    },
  };
  return changes;
}

/** Publishes any other event of a session (chunks, tools, calls, waiting, errors). */
export function publishFor(changes: Changes, live: LiveSession, body: EventBody): void {
  changes.publish({ ...body, session: live.record.id, at: Date.now() } as SessionEvent);
}

// Sessions of an instance: create, list, load, rename, drafts, sending, stop, recovery at start.
// A session belongs to one agent module of one environment and lives in <data>/sessions/<id>/ (see files.ts).
// The server makes one with openSessions() at start and hands in the providers, the tools and its publish().

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StorageError, isMissing } from "../storage/errors.ts";
import { messageOf } from "../storage/format-file.ts";
import type { Store } from "../storage/store.ts";
import type { ProviderRegistry } from "../../providers/registry.ts";
import {
  foldMeta, insideFolder, listSessionFolders, makeSessionFolder, readCall, readDraft, readMessages, readMeta, readPiece,
  readSessionJson, saveImage, sessionFolder, writeDraft, writeSessionJson,
} from "./files.ts";
import type { SessionJson } from "./files.ts";
import { DEFAULT_TITLE, RESTARTED_TEXT, TITLE_MAX, collapseSpaces, findUnanswered, titleFrom } from "./history.ts";
import { isSessionId, newSessionId } from "./ids.ts";
import { flush, makeChanges, makeLive, publishFor, queueWrite, summaryOf } from "./live.ts";
import type { LiveSession } from "./live.ts";
import { DEFAULT_TOOL_GRACE_MS } from "./tools.ts";
import { defaultRetryDelay } from "./trouble.ts";
import { repair, runTurn, takeQueue } from "./turn.ts";
import type { TurnDeps } from "./turn.ts";
import type {
  CallRecord, CallView, ImageInput, Publish, SenderKind, SessionList, SessionSummary, SessionView, ToolSource,
} from "./types.ts";

export type SessionsOptions = {
  store: Store;
  providers: ProviderRegistry;
  publish: Publish;
  /** The tools offered to agents; asked again before every call when it is a function. Default: none. */
  tools?: ToolSource;
  /** The wait before try number attempt (from 1) after temporary trouble. Default 2, 4, 8, 16, 30, 30 … s. */
  retryDelay?: (attempt: number) => number;
  /** How long a stopped or cancelled tool may take to answer by itself. Default 3 s. */
  toolGraceMs?: number;
};

export type SendOptions = {
  /** Cut the answer now streaming (or the wait before a retry) and put these words in at once. */
  now?: boolean;
  /** "app" for messages the app sends itself: they leave the draft alone. Default "user". */
  from?: SenderKind;
};

export type SendResult = { queued: boolean; session: SessionSummary };

export type RecoveryReport = { resumed: string[]; settled: string[]; problems: { path: string; message: string }[] };

export type Sessions = {
  createSession(input: { environmentId: string; agentModuleId: string; title?: string }): Promise<SessionSummary>;
  listSessions(environmentId?: string): Promise<SessionList>;
  loadSession(id: string): Promise<SessionView>;
  renameSession(id: string, title: string): Promise<SessionSummary>;
  getDraft(id: string): Promise<string>;
  setDraft(id: string, text: string): Promise<void>;
  send(id: string, text: string, images?: ImageInput[], options?: SendOptions): Promise<SendResult>;
  /** Send now for words already queued: cuts the answer streaming or the wait, then calls again with them. */
  sendNow(id: string): Promise<void>;
  /** Stops the turn: the call and every running tool; waits until the session is idle. */
  stop(id: string): Promise<SessionSummary>;
  /** Cancels one running tool call; false when no such call runs. */
  cancelTool(id: string, callId: string): boolean;
  listCalls(id: string): Promise<CallRecord[]>;
  loadCall(id: string, number: number): Promise<CallView>;
  /** The absolute path of a file of the session (a picture, say), checked to stay inside its folder. */
  sessionFile(id: string, relative: string): string;
  /** At start: sessions left running carry on (unanswered calls answered as interrupted), the rest go idle. */
  recover(): Promise<RecoveryReport>;
  /** Resolves when no turn runs in the session. */
  whenIdle(id: string): Promise<void>;
  /** Ends every turn without changing its state (they carry on at the next recover) and waits for the files. */
  close(): Promise<void>;
};

export function openSessions(options: SessionsOptions): Sessions {
  const dataDir = options.store.dataDir;
  const changes = makeChanges(options.publish);
  const deps: TurnDeps = {
    store: options.store, providers: options.providers, tools: options.tools ?? [], changes,
    retryDelay: options.retryDelay ?? defaultRetryDelay, toolGraceMs: options.toolGraceMs ?? DEFAULT_TOOL_GRACE_MS,
  };
  const loaded = new Map<string, Promise<LiveSession>>();
  /** The sessions whose loading has finished, for the few calls that cannot wait (cancelTool). */
  const ready = new Map<string, LiveSession>();
  let closing = false;

  function folderOf(id: string): string {
    if (!isSessionId(id)) throw new StorageError("not-found", `"${id}" is not a session id.`);
    return sessionFolder(dataDir, id);
  }

  function live(id: string): Promise<LiveSession> {
    let found = loaded.get(id);
    if (!found) {
      found = loadLive(id);
      loaded.set(id, found);
      // A failed load is not kept, so the next ask reads the folder again; the caller gets the error.
      found.catch(() => loaded.delete(id));
    }
    return found;
  }

  async function loadLive(id: string): Promise<LiveSession> {
    const folder = folderOf(id);
    let record: SessionJson;
    try {
      record = await readSessionJson(folder);
    } catch (error) {
      if (error instanceof StorageError && error.code === "not-found") {
        throw new StorageError("not-found", `There is no session ${id}.`, { cause: error });
      }
      throw error;
    }
    if (record.id !== id) throw new StorageError("unreadable", `The session file in ${folder} names another session (${record.id}).`);
    const messages = await readMessages(folder);
    const session = makeLive(folder, record, messages, await readMeta(folder));
    ready.set(id, session);
    return session;
  }

  function start(session: LiveSession): void {
    if (session.turn || closing) return;
    const after = () => {
      session.turn = null;
      // Words queued in the very moment the turn ended start the next one.
      if (session.record.queue.length > 0) start(session);
    };
    session.turn = runTurn(session, deps).then(after, (error: unknown) => {
      // runTurn ends every failure in state "error" itself; this is only reached when publishing that failed too.
      session.record.state = "error";
      session.record.error = messageOf(error);
      const snapshot = structuredClone(session.record);
      queueWrite(session, () => writeSessionJson(session.folder, snapshot));
      session.turn = null;
    });
  }

  async function whenIdle(id: string): Promise<void> {
    const session = await live(id);
    while (session.turn) await session.turn;
    await flush(session);
  }

  function triggerNow(session: LiveSession): void {
    if (!session.turn || session.abortReason === "stop" || session.abortReason === "shutdown") return;
    if (!session.callAbort && !session.wake) return; // tools are running: the words join their results
    session.abortReason = "now";
    session.callAbort?.abort();
    session.wake?.();
  }

  return {
    async createSession(input) {
      if (closing) throw new Error("The sessions are closed.");
      await options.store.loadEnvironment(input.environmentId);
      const agent = await options.store.loadModule(input.agentModuleId);
      if (agent.kind !== "agent") throw new StorageError("invalid", `"${agent.label}" is a context module; a session needs an agent module.`);
      if (agent.environmentId !== input.environmentId) {
        throw new StorageError("invalid", `The agent "${agent.label}" is not in that environment.`);
      }
      const title = input.title === undefined ? "" : checkTitle(input.title);
      const id = newSessionId();
      const folder = sessionFolder(dataDir, id);
      await makeSessionFolder(folder);
      const now = Date.now();
      const record: SessionJson = {
        id, environmentId: input.environmentId, agentModuleId: agent.id, title: title || DEFAULT_TITLE,
        titleFromUser: title !== "", state: "idle", error: null, waiting: null, queue: [], createdAt: now, updatedAt: now,
        calls: 0, images: 0,
      };
      await writeSessionJson(folder, record);
      await writeFile(join(folder, "messages.jsonl"), "", { flag: "a" });
      await writeFile(join(folder, "meta.jsonl"), "", { flag: "a" });
      const session = makeLive(folder, record, [], []);
      loaded.set(id, Promise.resolve(session));
      ready.set(id, session);
      const summary = summaryOf(session);
      publishFor(changes, session, { type: "session.created", summary });
      return summary;
    },

    async listSessions(environmentId) {
      const result: SessionList = { sessions: [], problems: [] };
      for (const name of await listSessionFolders(dataDir)) {
        const path = sessionFolder(dataDir, name);
        if (!isSessionId(name)) {
          result.problems.push({ path, message: `The folder ${path} is not a session folder (its name is not a session id).` });
          continue;
        }
        try {
          const known = ready.get(name);
          const summary = known ? summaryOf(known) : await summaryFromDisk(path);
          if (environmentId === undefined || summary.environmentId === environmentId) result.sessions.push(summary);
        } catch (error) {
          result.problems.push({ path, message: messageOf(error) });
        }
      }
      result.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      return result;
    },

    async loadSession(id) {
      const session = await live(id);
      await flush(session);
      return {
        session: summaryOf(session),
        messages: structuredClone(session.messages),
        meta: foldMeta(session.metaLines, session.messages.length),
        draft: await readDraft(session.folder),
      };
    },

    async renameSession(id, title) {
      const session = await live(id);
      const checked = checkTitle(title);
      if (checked === "") throw new StorageError("invalid", "A session needs a name.");
      session.record.title = checked;
      session.record.titleFromUser = true;
      changes.saved(session);
      await flush(session);
      return summaryOf(session);
    },

    async getDraft(id) {
      const session = await live(id);
      await flush(session);
      return await readDraft(session.folder);
    },

    async setDraft(id, text) {
      if (typeof text !== "string") throw new StorageError("invalid", "A draft must be text.");
      const session = await live(id);
      queueWrite(session, () => writeDraft(session.folder, text));
      publishFor(changes, session, { type: "session.draft", text });
      await flush(session);
    },

    async send(id, text, images = [], sendOptions = {}) {
      if (closing) throw new Error("The sessions are closed.");
      if (typeof text !== "string") throw new StorageError("invalid", "A message must be text.");
      if (text.trim() === "" && images.length === 0) throw new StorageError("invalid", "An empty message is not sent.");
      const from = sendOptions.from ?? "user";
      const session = await live(id);
      const record = session.record;
      const parts = [];
      for (const image of images) {
        record.images += 1;
        parts.push(await saveImage(session.folder, image, record.images));
      }
      if (from === "user" && !record.titleFromUser && record.title === DEFAULT_TITLE && session.messages.length === 0 &&
        record.queue.length === 0) {
        record.title = titleFrom(text) || DEFAULT_TITLE;
      }
      record.queue.push({ text, images: parts, from, at: Date.now() });
      if (from === "user") {
        queueWrite(session, () => writeDraft(session.folder, ""));
        publishFor(changes, session, { type: "session.draft", text: "" });
      }
      const queued = session.turn !== null;
      if (queued) {
        changes.saved(session);
        if (sendOptions.now) triggerNow(session);
      } else {
        takeQueue(session, changes);
        start(session);
      }
      await flush(session);
      return { queued, session: summaryOf(session) };
    },

    async sendNow(id) {
      triggerNow(await live(id));
    },

    async stop(id) {
      const session = await live(id);
      if (session.turn) {
        session.abortReason = "stop";
        session.callAbort?.abort();
        session.wake?.();
        for (const control of session.toolAborts.values()) control.abort();
      }
      await whenIdle(id);
      return summaryOf(session);
    },

    cancelTool(id, callId) {
      const control = ready.get(id)?.toolAborts.get(callId);
      if (!control) return false;
      control.abort();
      return true;
    },

    async listCalls(id) {
      const session = await live(id);
      await flush(session);
      const calls: CallRecord[] = [];
      for (let number = 1; number <= session.record.calls; number++) calls.push(await readCall(session.folder, number));
      return calls;
    },

    async loadCall(id, number) {
      const session = await live(id);
      await flush(session);
      const record = await readCall(session.folder, number);
      const pieceTexts: string[] = [];
      for (const piece of record.pieces) pieceTexts.push(await readPiece(session.folder, piece.sha256));
      return { ...record, pieceTexts };
    },

    sessionFile(id, relative) {
      return insideFolder(folderOf(id), relative);
    },

    async recover() {
      const report: RecoveryReport = { resumed: [], settled: [], problems: [] };
      for (const name of await listSessionFolders(dataDir)) {
        if (!isSessionId(name)) continue;
        let session: LiveSession;
        try {
          session = await live(name);
        } catch (error) {
          report.problems.push({ path: sessionFolder(dataDir, name), message: messageOf(error) });
          continue;
        }
        if (session.record.state !== "running" || session.turn) continue;
        session.record.waiting = null;
        repair(session, changes, RESTARTED_TEXT, "recovery");
        const last = session.messages.at(-1);
        if (last?.role === "user" || session.record.queue.length > 0 || findUnanswered(session.messages).length > 0) {
          report.resumed.push(name);
          start(session);
        } else {
          session.record.state = "idle";
          changes.saved(session);
          report.settled.push(name);
        }
        await flush(session);
      }
      return report;
    },

    whenIdle,

    async close() {
      closing = true;
      const all = [...ready.values()];
      for (const session of all) {
        if (!session.turn) continue;
        session.abortReason = "shutdown";
        session.callAbort?.abort();
        session.wake?.();
        for (const control of session.toolAborts.values()) control.abort();
      }
      for (const session of all) {
        while (session.turn) await session.turn;
        await flush(session);
      }
    },
  };
}

function checkTitle(title: unknown): string {
  if (typeof title !== "string") throw new StorageError("invalid", "A session name must be text.");
  return [...collapseSpaces(title)].slice(0, TITLE_MAX).join("").trim();
}

/** A summary read from the files of a session that is not loaded. */
async function summaryFromDisk(folder: string): Promise<SessionSummary> {
  const record = await readSessionJson(folder);
  let count = 0;
  try {
    const text = await readFile(join(folder, "messages.jsonl"), "utf8");
    for (const char of text) if (char === "\n") count++;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return summaryOf(makeLive(folder, record, new Array(count), []));
}

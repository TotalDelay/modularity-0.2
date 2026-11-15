// The turn: from "a message is waiting for an answer" to "the agent is done". Provider-neutral.
// Before every model call (not once per turn) it reads the agent module, assembles the context, asks for the
// tools, puts queued words in, repairs unanswered tool calls, and keeps a file of exactly what was sent.
// Tool calls of a step run side by side; their results go back in one user message with any queued words.
// Temporary trouble is waited out (2, 4, 8 … 30 s) until it works or the user stops; the usage-window limit is not
// tried again: the turn ends in state "waiting_reset" with the reset time (sessions.ts carries on later); a refusal
// or any other error ends the turn in state "error" with the words as they came.
// Cache pins: the wire pins come with the pieces, the agent's conversation pin goes on the last message; both only
// when the provider takes pins (otherwise none are sent). A pin problem that would make the provider refuse (more
// pins than it takes, wrong order) refuses the call before it goes out, with the same words the assembly report
// shows. After every call the pins sent and the usage update the cache warmth (core/cache/warmth.ts).

import { assembleContext } from "../assembly/assemble.ts";
import { NO_PIECES, pieceFingerprints, pinContextOf, refusalOf } from "../assembly/pins.ts";
import type { PinContext } from "../assembly/pins.ts";
import { requestChain } from "../cache/fingerprint.ts";
import type { SentPin } from "../cache/types.ts";
import type { Warmth } from "../cache/warmth.ts";
import type { Store } from "../storage/store.ts";
import { messageOf } from "../storage/format-file.ts";
import { insideFolder, writeCall, writePiece } from "./files.ts";
import {
  INTERRUPTED_TEXT, STOPPED_TEXT, errorResult, findUnanswered, gatherAnswer, queuedParts, toolCallsOf, withImagePaths,
} from "./history.ts";
import { cutReason, publishFor } from "./live.ts";
import type { Changes, LiveSession } from "./live.ts";
import { allFitted, fitPictures, limitsOf } from "./pictures.ts";
import { runToolCalls } from "./tools.ts";
import { thrownTrouble, waitingText } from "./trouble.ts";
import type { ContextAssembly } from "../assembly/types.ts";
import type { ProviderRegistry } from "../../providers/registry.ts";
import type { MessagePart, Piece, Provider, ProviderRequest, ToolDefinition } from "../../providers/types.ts";
import type { AgentModuleSettings } from "../storage/types.ts";
import type { CallOutcome, CallRecord, CallUsage, LimitWait, MessageMeta, SessionState, Tool, ToolSource } from "./types.ts";

export type TurnDeps = {
  store: Store;
  providers: ProviderRegistry;
  tools: ToolSource;
  changes: Changes;
  retryDelay: (attempt: number) => number;
  toolGraceMs: number;
  /** How long after a usage-limit reset a session that wished so carries on by itself. */
  resetMarginMs: number;
  /** The cache warmth of the data folder, updated after every call. */
  warmth: Warmth;
};

/** The wait for a usage-limit reset when the provider names no time. */
export const GUESSED_RESET_MS = 60 * 60 * 1000;

/** Runs the turn to its end. Never throws: a failure ends the turn in state "error" with its message. */
export async function runTurn(live: LiveSession, deps: TurnDeps): Promise<void> {
  try {
    await loop(live, deps);
  } catch (error) {
    fail(live, deps.changes, messageOf(error));
  } finally {
    live.abortReason = null;
    live.callAbort = null;
    live.wake = null;
  }
}

async function loop(live: LiveSession, deps: TurnDeps): Promise<void> {
  const { changes } = deps;
  setState(live, changes, "running", null);
  let attempt = 0;
  while (true) {
    if (cutReason(live) === "shutdown") return;
    if (cutReason(live) === "stop") return finishStopped(live, changes);
    if (!hasWork(live)) return setState(live, changes, "idle", null);

    const prepared = await prepareCall(live, deps);
    if (cutReason(live) === "shutdown") return;
    if (cutReason(live) === "stop") return finishStopped(live, changes);
    const refusal = refusalOf(prepared.assembly.report.pins);
    if (refusal !== null) return fail(live, changes, refusal);
    const limits = limitsOf(prepared.provider);
    try {
      await fitPictures(live, changes, limits, prepared.provider.label);
    } catch (error) {
      return fail(live, changes, messageOf(error));
    }
    if (cutReason(live) === "shutdown") return;
    if (cutReason(live) === "stop") return finishStopped(live, changes);
    if (!allFitted(live, limits)) continue; // a picture came in while fitting: fit it too before calling

    // From here to the call nothing waits, so no message can slip in between what is stored and what is sent.
    takeQueue(live, changes);
    repair(live, changes, INTERRUPTED_TEXT, "repair");
    if (cutReason(live) === "now") live.abortReason = null;
    if (live.messages.at(-1)?.role !== "user") return setState(live, changes, "idle", null);

    const { outcome, parts, number } = await callModel(live, deps, prepared);

    if (outcome.kind === "cut") {
      if (outcome.why === "shutdown") return;
      if (outcome.why === "now") {
        attempt = 0;
        continue; // the partial answer is dropped; the queued words go in at the top
      }
      if (parts.length > 0) changes.add(live, { role: "assistant", content: parts }, "model", number);
      return finishStopped(live, changes);
    }
    if (outcome.kind === "error") {
      if (outcome.usageLimit) return waitForReset(live, deps, outcome.message, outcome.usageLimit.resetAt);
      if (!outcome.retryable) return fail(live, changes, outcome.message);
      attempt += 1;
      await waitBeforeRetry(live, deps, outcome.message, attempt);
      continue;
    }
    attempt = 0;
    if (outcome.reason === "refused") {
      if (parts.length > 0) changes.add(live, { role: "assistant", content: parts }, "model", number);
      return fail(live, changes, refusalText(prepared.provider, outcome));
    }

    const answerIndex = changes.add(live, { role: "assistant", content: parts }, "model", number);
    const calls = toolCallsOf(live.messages[answerIndex]);
    if (calls.length === 0) {
      if (live.record.queue.length > 0) continue;
      return setState(live, changes, "idle", null);
    }
    const results = await runToolCalls(live, changes, calls, prepared.tools, answerIndex, deps.toolGraceMs);
    if (results === null) return; // the app is shutting down; recovery answers these calls at the next start
    const queued = live.record.queue.splice(0);
    changes.add(live, { role: "user", content: [...results, ...queuedParts(queued)] }, "tools");
  }
}

type Prepared = { provider: Provider; settings: AgentModuleSettings; pins: PinContext; assembly: ContextAssembly; tools: Tool[] };

/** Everything read fresh for one call: the agent's settings, its provider, the context and the tools. */
async function prepareCall(live: LiveSession, deps: TurnDeps): Promise<Prepared> {
  const { environmentId, agentModuleId, id } = live.record;
  const agent = await deps.store.loadModule(agentModuleId);
  if (agent.kind !== "agent") throw new Error(`"${agent.label}" is not an agent module, so it cannot answer.`);
  const provider = deps.providers.get(agent.settings.provider);
  if (!provider) {
    throw new Error(`The agent "${agent.label}" asks for the provider "${agent.settings.provider}", which this app does not know.`);
  }
  const pins = pinContextOf(agent.settings, provider);
  const assembly = await assembleContext(deps.store, environmentId, agentModuleId, pins);
  const source = deps.tools;
  const tools = Array.isArray(source) ? source : await source({ sessionId: id, environmentId, agentModuleId });
  return { provider, settings: agent.settings, pins, assembly, tools: [...tools] };
}

/** One model call: stores its record, streams the answer and publishes it live. The answer is not stored here. */
async function callModel(
  live: LiveSession, deps: TurnDeps, prepared: Prepared,
): Promise<{ outcome: CallOutcome; parts: MessagePart[]; number: number }> {
  const { changes } = deps;
  const { provider, settings, assembly, tools, pins: pinContext } = prepared;
  live.record.calls += 1;
  const number = live.record.calls;
  changes.saved(live);
  const index = live.messages.length;
  const last = live.messages.at(-1);
  const definitions: ToolDefinition[] = tools.map((tool) => ({
    name: tool.name, description: tool.description, inputSchema: structuredClone(tool.inputSchema),
  }));
  // Pins go out only to a provider that takes them; the conversation pin goes on the last message.
  const takesPins = pinContext.rules !== undefined;
  const conversationPin = takesPins && pinContext.conversationPin !== "off" ? pinContext.conversationPin : undefined;
  const request: ProviderRequest = {
    model: settings.model,
    effort: settings.effort,
    pieces: assembly.pieces.map((piece): Piece => {
      const copy = structuredClone(piece);
      if (!takesPins) delete copy.cachePin;
      return copy;
    }),
    messages: withImagePaths(live.messages, (path) => insideFolder(live.folder, path)),
    tools: definitions,
  };
  const lastMessage = request.messages.at(-1);
  if (conversationPin && lastMessage) lastMessage.cachePin = conversationPin;
  // Set up the cancel at once, so stop or send-now during the writes below already reaches this call.
  const control = new AbortController();
  live.callAbort = control;
  const pieces = [];
  for (const piece of request.pieces) {
    const stored: CallRecord["pieces"][number] = { sha256: await writePiece(live.folder, piece.text), source: { ...piece.source } };
    if (piece.cachePin) stored.cachePin = piece.cachePin;
    pieces.push(stored);
  }
  const record: CallRecord = {
    number, startedAt: Date.now(), endedAt: null, environmentId: live.record.environmentId,
    agentModuleId: live.record.agentModuleId, provider: provider.id, model: settings.model, effort: settings.effort,
    pieces, routePieces: [], tools: definitions, messages: { count: live.messages.length, lastParts: last?.content.length ?? 0 },
    assembly: assembly.report, cacheScope: provider.cacheScope ?? null, pins: [], outcome: null, usage: null, estimatedOutput: 0,
  };
  await writeCall(live.folder, record);
  publishFor(changes, live, {
    type: "call.started", index, call: number, provider: provider.id, model: settings.model, effort: settings.effort,
    totals: assembly.report.totals, problems: assembly.report.problems, messageCount: live.messages.length,
  });

  const gather = gatherAnswer(provider.id);
  let usage: CallUsage | null = null;
  let outcome: CallOutcome | null = null;
  try {
    if (control.signal.aborted) outcome = { kind: "done", reason: "stopped" };
    else {
      for await (const event of provider.send(request, control.signal)) {
        if (event.type === "text") {
          gather.text(event.text);
          publishFor(changes, live, { type: "text.chunk", index, call: number, text: event.text, estimatedOutput: gather.estimate() });
        } else if (event.type === "thinking") {
          gather.thinking(event);
          publishFor(changes, live, {
            type: "thinking.chunk", index, call: number, text: event.text, estimatedOutput: gather.estimate(),
            ...(event.signature === undefined ? {} : { signature: event.signature }),
          });
        } else if (event.type === "toolCall") {
          gather.toolCall(event);
          publishFor(changes, live, { type: "tool.called", index, call: number, callId: event.id, name: event.name, input: event.input });
        } else if (event.type === "routePieces") {
          record.routePieces = event.pieces.map((piece) => ({ source: { ...piece.source }, text: piece.text, size: piece.text.length }));
        } else if (event.type === "usage") {
          usage = { input: event.input, cacheRead: event.cacheRead, cacheWrite: event.cacheWrite, output: event.output };
        } else if (event.type === "done") {
          outcome = event.refusal ? { kind: "done", reason: event.reason, refusal: event.refusal } : { kind: "done", reason: event.reason };
          break;
        } else {
          outcome = { kind: "error", message: event.message, retryable: event.retryable };
          if (event.usageLimit) outcome.usageLimit = { ...event.usageLimit };
          break;
        }
      }
    }
  } catch (error) {
    outcome = { kind: "error", ...thrownTrouble(error) };
  }
  live.callAbort = null;
  outcome ??= { kind: "error", message: `${provider.label}'s answer ended without saying it was done.`, retryable: true };
  const cutBy = live.abortReason;
  if (cutBy && !(outcome.kind === "done" && outcome.reason !== "stopped")) outcome = { kind: "cut", why: cutBy };

  record.endedAt = Date.now();
  record.outcome = outcome;
  record.usage = usage;
  record.estimatedOutput = gather.estimate();
  record.pins = await sentPins(live, deps.warmth, record, request, prepared);
  await writeCall(live.folder, record);
  publishFor(changes, live, {
    type: "call.ended", index, call: number, outcome, usage, estimatedOutput: record.estimatedOutput,
    ms: record.endedAt - record.startedAt,
  });
  const warmth = await deps.warmth.record(live.record.id, record);
  if (warmth.changed.length > 0 || warmth.problem !== null) {
    publishFor(changes, live, {
      type: "warmth.changed", environment: record.environmentId, agent: record.agentModuleId, entries: warmth.changed, problem: warmth.problem,
    });
  }
  return { outcome, parts: gather.parts(), number };
}

/**
 * The pins a call sent, with fingerprints of everything the provider saw before each (route text, tools, pieces,
 * and for the conversation pin the messages). The conversation pin also says which earlier call of this session,
 * on this model, it carries on from (its whole conversation is still the start of this one).
 */
async function sentPins(live: LiveSession, warmth: Warmth, record: CallRecord, request: ProviderRequest, prepared: Prepared): Promise<SentPin[]> {
  const chain = requestChain(record.routePieces.map((piece) => piece.text), request.tools, request.pieces, request.messages);
  const textOnly = pieceFingerprints(request.pieces);
  const sent: SentPin[] = [];
  for (const pin of prepared.assembly.report.pins.list) {
    if (pin.kind !== "wire" || pin.afterPiece === null) continue;
    const piece = request.pieces[pin.afterPiece];
    if (!piece?.cachePin) continue;
    sent.push({
      kind: "wire", id: pin.wireId ?? "", pin: piece.cachePin, fingerprint: chain.pieces[pin.afterPiece] ?? chain.start,
      piecesFingerprint: textOnly[pin.afterPiece] ?? NO_PIECES, messageCount: null, continues: null,
    });
  }
  const last = request.messages.at(-1);
  if (last?.cachePin) {
    const before = await warmth.entry({
      agent: record.agentModuleId, provider: record.provider, scope: record.cacheScope, model: record.model,
      pin: "conversation", session: live.record.id,
    });
    const count = before?.messageCount ?? null;
    const carriesOn = before !== undefined && count !== null && count >= 1 && count <= request.messages.length &&
      chain.messages[count - 1] === before.fingerprint;
    sent.push({
      kind: "conversation", id: "conversation", pin: last.cachePin, fingerprint: chain.messages.at(-1) ?? chain.start,
      piecesFingerprint: textOnly.at(-1) ?? NO_PIECES, messageCount: request.messages.length,
      continues: carriesOn ? before.call.number : null,
    });
  }
  return sent;
}

/** Waits before trying again, visibly; send-now and stop end the wait early. */
async function waitBeforeRetry(live: LiveSession, deps: TurnDeps, reason: string, attempt: number): Promise<void> {
  const inMs = deps.retryDelay(attempt);
  const until = Date.now() + inMs;
  live.record.waiting = { reason, attempt, until };
  deps.changes.saved(live);
  publishFor(deps.changes, live, { type: "turn.waiting", reason, attempt, inMs, until, text: waitingText(reason, inMs) });
  if (cutReason(live) === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, inMs);
      function done() {
        clearTimeout(timer);
        live.wake = null;
        resolve();
      }
      live.wake = done;
    });
  }
  live.record.waiting = null;
  deps.changes.saved(live);
}

/** Queued words go into the conversation: into the last message when it is the user's, else as a new one. */
export function takeQueue(live: LiveSession, changes: Changes): void {
  const queued = live.record.queue.splice(0);
  if (queued.length === 0) return;
  const parts = queuedParts(queued);
  const last = live.messages.at(-1);
  if (last?.role === "user") {
    last.content.push(...parts);
    changes.updated(live, live.messages.length - 1, "queued words joined");
    changes.saved(live);
  } else {
    changes.add(live, { role: "user", content: parts }, queued[0]?.from ?? "user");
  }
}

/** Every tool call without a result in the next message gets an error result with the given words (T1). */
export function repair(live: LiveSession, changes: Changes, text: string, from: MessageMeta["from"]): void {
  for (const { assistantIndex, callIds } of findUnanswered(live.messages).reverse()) {
    const fills = callIds.map((id) => errorResult(id, text));
    const next = live.messages[assistantIndex + 1];
    if (!next) changes.add(live, { role: "user", content: fills }, from);
    else if (next.role === "user") {
      next.content.unshift(...fills);
      changes.updated(live, assistantIndex + 1, "results for unanswered tool calls put in front");
    } else changes.insert(live, assistantIndex + 1, { role: "user", content: fills }, from);
  }
}

function hasWork(live: LiveSession): boolean {
  return live.record.queue.length > 0 || live.messages.at(-1)?.role === "user" || findUnanswered(live.messages).length > 0;
}

/** After a stop: unanswered calls are answered as stopped, queued words are kept in the conversation, idle. */
function finishStopped(live: LiveSession, changes: Changes): void {
  repair(live, changes, STOPPED_TEXT, "stopped");
  takeQueue(live, changes);
  setState(live, changes, "idle", null);
}

function setState(live: LiveSession, changes: Changes, state: SessionState, error: string | null): void {
  live.record.state = state;
  live.record.error = error;
  live.record.waiting = null;
  live.record.limit = null;
  changes.saved(live);
}

/**
 * The usage limit is reached: the turn ends in state waiting_reset with the reset time and publishes it. Queued
 * words stay queued; they go in when the session carries on (by itself after the reset when it wished so, see
 * sessions.ts, or when the user says so).
 */
function waitForReset(live: LiveSession, deps: TurnDeps, reason: string, resetAt: number | undefined): void {
  const until = resetAt ?? Date.now() + GUESSED_RESET_MS;
  const limit: LimitWait = {
    reason, until, untilFrom: resetAt === undefined ? "guess" : "provider",
    carryOnAt: live.record.carryOnAtReset ? until + deps.resetMarginMs : null,
  };
  live.record.state = "waiting_reset";
  live.record.error = null;
  live.record.waiting = null;
  live.record.limit = limit;
  deps.changes.saved(live);
  publishFor(deps.changes, live, { type: "turn.limit", ...limit, text: limitText(limit) });
}

/** The words the screen shows while a session waits for a usage-limit reset. */
export function limitText(limit: LimitWait): string {
  const when = new Date(limit.until).toISOString();
  const guess = limit.untilFrom === "guess" ? " (the provider named no time; this is a guess)" : "";
  const next = limit.carryOnAt === null ? "waiting for you to carry on" : "carries on by itself after the reset";
  return `Usage limit reached: ${limit.reason}. It resets at ${when}${guess}; ${next}.`;
}

/** Ends the turn in error. Queued words go into the conversation first, so they are seen and not sent by themselves. */
function fail(live: LiveSession, changes: Changes, message: string): void {
  takeQueue(live, changes);
  setState(live, changes, "error", message);
  publishFor(changes, live, { type: "turn.error", message });
}

/** The refusal in the provider's own words: its category and explanation, then its raw answer. */
function refusalText(provider: Provider, outcome: CallOutcome & { kind: "done" }): string {
  const details = outcome.refusal;
  const why = [details?.category, details?.explanation].filter((part) => part !== undefined && part !== "").join(": ");
  return `${provider.label} refused to answer. Its reason: ${why === "" ? "none given" : why}` +
    `\nExact details: ${details ? details.raw : "none sent"}`;
}

// The shapes of sessions, their stored files, the tools a turn is given and the events it publishes.

import type {
  CachePin, DoneReason, ImagePart, JsonObject, Message, PieceSource, RefusalDetails, TextPart, ToolDefinition, UsageLimit,
} from "../../providers/types.ts";
import type { AssemblyProblem, AssemblyReport, AssemblyTotals } from "../assembly/types.ts";
import type { SentPin, WarmthEntry } from "../cache/types.ts";

/**
 * idle: nothing runs. running: a turn is under way (also while it waits to try again). error: the last turn failed.
 * waiting_reset: the provider's usage limit is reached; nothing runs until it carries on (see LimitWait).
 */
export type SessionState = "idle" | "running" | "error" | "waiting_reset";

/** The turn is waiting before it tries a call again (temporary trouble). until is a time in ms. */
export type Waiting = { reason: string; attempt: number; until: number };

/**
 * The session waits for the provider's usage limit to reset (state waiting_reset). until is the reset time in ms:
 * from the provider ("provider") or, when it said none, an hour after the refusal ("guess"). carryOnAt is when the
 * session carries on by itself (a little after until), or null when it waits for the user.
 */
export type LimitWait = { reason: string; until: number; untilFrom: "provider" | "guess"; carryOnAt: number | null };

/** Who a message came from: the user typing, or the app itself (a notice, later a helper's answer). */
export type SenderKind = "user" | "app";

/** A message waiting to join the conversation at the next step; its pictures are already files of the session. */
export type QueuedMessage = { text: string; images: ImagePart[]; from: SenderKind; at: number };

/** A session as lists and screens see it. */
export type SessionSummary = {
  id: string;
  environmentId: string;
  agentModuleId: string;
  title: string;
  /** True once the user named the session; then the first message never renames it. */
  titleFromUser: boolean;
  state: SessionState;
  /** The error text when state is "error", exactly as it should be shown. */
  error: string | null;
  waiting: Waiting | null;
  /** Set while state is waiting_reset. */
  limit: LimitWait | null;
  /** The wish to carry on by itself after a usage-limit reset (default false: wait for the user). */
  carryOnAtReset: boolean;
  /** Messages typed while the turn ran, not yet in the conversation (shown under the chat). */
  queued: QueuedMessage[];
  messageCount: number;
  /** How many model calls this session made; call files are numbered 1 to calls. */
  calls: number;
  createdAt: number;
  updatedAt: number;
};

/** Screen-only facts about one message, from meta.jsonl. */
export type MessageMeta = {
  index: number;
  /** When the message was added. */
  at: number;
  /** user / app: typed or sent by the app; model: a model's answer; tools: tool results; repair / recovery: added by the app. */
  from: "user" | "app" | "model" | "tools" | "repair" | "recovery" | "stopped";
  /** For a model's answer: the number of the call that made it. */
  call?: number;
  /** Later changes to the message (queued words joining it, repair results put in front). */
  changes: { at: number; what: string }[];
};

/** A whole session as loadSession gives it: the conversation exactly as sent, with screen facts beside it. */
export type SessionView = { session: SessionSummary; messages: Message[]; meta: MessageMeta[]; draft: string };

/** What listSessions gives: the sessions it could read (newest change first) and what it could not read. */
export type SessionList = { sessions: SessionSummary[]; problems: { path: string; message: string }[] };

/** Token counts of one call as the provider reported them; the meaning is the same for all (UsageEvent in providers/types.ts). */
export type CallUsage = { input: number; cacheRead: number; cacheWrite: number; output: number };

/** How a model call ended. */
export type CallOutcome =
  | { kind: "done"; reason: DoneReason; refusal?: RefusalDetails }
  | { kind: "error"; message: string; retryable: boolean; usageLimit?: UsageLimit }
  /** Ended on purpose by the app: "now" (send now), "stop" (the user stopped), "shutdown" (the app closed). */
  | { kind: "cut"; why: "now" | "stop" | "shutdown" };

/** One piece as a call file keeps it: the text is in pieces/<sha256>.txt of the session. */
export type StoredPiece = { sha256: string; source: PieceSource; cachePin?: CachePin };

/** Text the sign-in route itself put before the pieces of a call; size is its length in characters. */
export type RoutePiece = { source: PieceSource; text: string; size: number };

/** One model call, as stored in calls/<number>.json. */
export type CallRecord = {
  number: number;
  startedAt: number;
  endedAt: number | null;
  environmentId: string;
  agentModuleId: string;
  provider: string;
  model: string;
  effort: string;
  /** The pieces in the order sent. */
  pieces: StoredPiece[];
  /**
   * What the sign-in route itself put before the pieces (the provider's routePieces event), in the order sent;
   * empty for routes that add nothing. With pieces, tools and messages it is exactly what was sent.
   */
  routePieces: RoutePiece[];
  /** The tool definitions exactly as sent. */
  tools: ToolDefinition[];
  /**
   * Which messages were sent: lines 1..count of messages.jsonl, the last of them only with its first lastParts
   * parts (queued words can join the last user message after a call that was cut).
   */
  messages: { count: number; lastParts: number };
  /** The assembly report of this call: wires, pieces, totals and problems. */
  assembly: AssemblyReport;
  /** Whose cache it is beyond the model: the provider's sign-in route (Provider.cacheScope); null when it says none. */
  cacheScope: string | null;
  /**
   * The cache pins this call sent, in order (wire pins on their pieces, then the conversation pin on the last
   * message), with fingerprints of what came before each; empty when the provider takes no pins (none are sent).
   * Cache warmth is rebuilt from these.
   */
  pins: SentPin[];
  outcome: CallOutcome | null;
  usage: CallUsage | null;
  /** characters / 4 of the text, thinking and tool input streamed in this call. */
  estimatedOutput: number;
};

/** A call record with the texts of its pieces read back. */
export type CallView = CallRecord & { pieceTexts: string[] };

/** What a tool gives back: plain text, or parts (pictures are copied into the session). */
export type ToolOutput = string | { content: (TextPart | ImagePart)[]; isError?: boolean };

/** What a running tool knows: its own cancel signal (stop, or cancelling this call alone) and where it runs. */
export type ToolContext = {
  signal: AbortSignal;
  sessionId: string;
  callId: string;
  environmentId: string;
  agentModuleId: string;
};

/** A tool the turn may offer to the model. */
export type Tool = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  run(input: JsonObject, context: ToolContext): Promise<ToolOutput>;
};

/** The tools for one call: a fixed list, or a function asked again before every call. */
export type ToolSource =
  | Tool[]
  | ((who: { sessionId: string; environmentId: string; agentModuleId: string }) => Tool[] | Promise<Tool[]>);

/** A picture handed to send(): a file to copy in, or its bytes. */
export type ImageInput = { path: string; mediaType?: string } | { data: Uint8Array; mediaType: string };

/** Every event the sessions publish. Each carries session (the id) and at (time in ms). */
export type SessionEvent =
  | { type: "session.created"; session: string; at: number; summary: SessionSummary }
  | { type: "session.changed"; session: string; at: number; summary: SessionSummary }
  | { type: "session.draft"; session: string; at: number; text: string }
  | { type: "message.added"; session: string; at: number; index: number; message: Message; meta: MessageMeta }
  | { type: "message.updated"; session: string; at: number; index: number; message: Message; meta: MessageMeta }
  | { type: "messages.truncated"; session: string; at: number; length: number }
  | { type: "text.chunk"; session: string; at: number; index: number; call: number; text: string; estimatedOutput: number }
  | {
    type: "thinking.chunk"; session: string; at: number; index: number; call: number; text: string;
    signature?: string; estimatedOutput: number;
  }
  | { type: "tool.called"; session: string; at: number; index: number; call: number; callId: string; name: string; input: JsonObject }
  | { type: "tool.started"; session: string; at: number; index: number; callId: string; name: string; input: JsonObject }
  | {
    type: "tool.finished"; session: string; at: number; index: number; callId: string; name: string;
    isError: boolean; ms: number; preview: string;
  }
  | {
    type: "call.started"; session: string; at: number; index: number; call: number; provider: string; model: string;
    effort: string; totals: AssemblyTotals; problems: AssemblyProblem[]; messageCount: number;
  }
  | {
    type: "call.ended"; session: string; at: number; index: number; call: number; outcome: CallOutcome;
    usage: CallUsage | null; estimatedOutput: number; ms: number;
  }
  | { type: "turn.waiting"; session: string; at: number; reason: string; attempt: number; inMs: number; until: number; text: string }
  | { type: "turn.error"; session: string; at: number; message: string }
  | {
    type: "turn.limit"; session: string; at: number; reason: string; until: number; untilFrom: LimitWait["untilFrom"];
    carryOnAt: number | null; text: string;
  }
  | { type: "turn.carryOn"; session: string; at: number; why: "reset" | "user" }
  /**
   * A call changed the cache warmth of its agent's pins: entries are the new states (as stored: written, confirmed or
   * not-used, with warmUntil); problem says when the warmth file could not be written. Reload the assembly report.
   */
  | {
    type: "warmth.changed"; session: string; at: number; environment: string; agent: string; entries: WarmthEntry[];
    problem: string | null;
  };

/** Where sessions publish their events (the server passes its live stream; tests collect them). */
export type Publish = (event: SessionEvent) => void;

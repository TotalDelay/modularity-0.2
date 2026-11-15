// What the context assembly gives back: the pieces sent to the model and a report of the same for the screen.

import type { CachePin, CacheRules, Piece } from "../../providers/types.ts";
import type { ConversationPin, Delivery, ModuleKind } from "../storage/types.ts";

/** What went wrong with one wire; plain words meant to be shown to the user as they are. */
export type AssemblyProblemCode =
  /** The source module cannot be found: deleted, or its folder dropped out of the index (say a broken module.json). */
  | "missing-module"
  /** The source module exists but its module.json cannot be read (broken, or written by a newer version). */
  | "unreadable-module"
  /** The wire comes from an agent module, which holds no files. */
  | "agent-source"
  /** A file the wire names is not in the source module. */
  | "missing-file"
  /** A file exists but cannot be read (a folder, a link leading outside, no permission). */
  | "unreadable-file"
  /** A line range runs past the end of its file; the lines that exist are sent. */
  | "lines-beyond-end"
  /** A file is empty, so there is nothing to send for it. */
  | "empty-file"
  /** A whole-module wire from a module that has no files. */
  | "no-files"
  /** The wire carries a cache pin but delivers no text, so there is nothing for the pin to go on. */
  | "pin-caches-nothing";

/** One problem, tied to its wire and (when there is one) the file it is about. */
export type AssemblyProblem = { wireId: string; code: AssemblyProblemCode; path: string | null; message: string };

/** The module a wire comes from; found is false when it could not be loaded. */
export type ReportSource =
  | { found: true; id: string; label: string; kind: ModuleKind }
  | { found: false; id: string };

/** One piece as the screen shows it; index is its place in the pieces list that is sent. */
export type PieceReport = {
  index: number;
  path: string;
  /** For a lines wire, the lines actually sent (1-based, both included); null when the whole file is sent. */
  lines: { from: number; to: number } | null;
  /** Characters (Unicode code points) of the piece's text. */
  characters: number;
  /** characters / 4, rounded up: a rough guide, not the model's own count. */
  estimatedTokens: number;
  cachePin: CachePin | null;
};

/** One wire into the agent, in its place (position), with the pieces it delivered and its problems. */
export type WireReport = {
  wireId: string;
  position: number;
  source: ReportSource;
  delivers: Delivery;
  pieces: PieceReport[];
  problems: AssemblyProblem[];
};

export type AssemblyTotals = {
  wires: number;
  pieces: number;
  characters: number;
  /** The sum of the pieces' estimates. */
  estimatedTokens: number;
  problems: number;
  /** Pins in pins.list (wire pins and the conversation pin) and problems in pins.problems. */
  pins: number;
  pinProblems: number;
};

/**
 * How warm one pin's cache is for one model (a provider's cache belongs to one model and one sign-in route).
 * written: written by a call, not read by a later one yet; confirmed: a later call read it (or it was read
 * when sent); not-used: the provider did not use it (nothing read on an unchanged prefix, or nothing cached
 * at all); expired: the time ran out; changed: the text before the pin changed since it was cached.
 * warm is true for written and confirmed; warmUntil is when it goes cold (the page counts down), null when cold.
 */
export type WarmthState = "written" | "confirmed" | "not-used" | "expired" | "changed";
export type WarmthReport = {
  provider: string;
  scope: string | null;
  model: string;
  /** For the conversation pin: the session whose conversation it is. */
  session: string | null;
  /** When the call that set it started. */
  at: number;
  warmUntil: number | null;
  state: WarmthState;
  warm: boolean;
  /** The state in plain words, say "warm (written, not read yet)" or "cold: the text changed". */
  words: string;
};

/** One cache pin as sent, in order. */
export type PinReport = {
  kind: "wire" | "conversation";
  /** The wire it sits on; null for the conversation pin. */
  wireId: string | null;
  pin: CachePin;
  /** Index of the piece it sits on in the pieces list; null for the conversation pin (on the last message). */
  afterPiece: number | null;
  /** Where it sits, in plain words: `"notes.md" of "Notes"`, or "the last message". */
  after: string;
  /** Estimated tokens of everything up to and including where it sits (the pieces; route text and tools not counted). */
  coversTokens: number;
  /** True for the conversation pin: it covers coversTokens plus the whole conversation. */
  plusConversation: boolean;
  /** False when the provider takes no pins: then it is not sent. */
  sent: boolean;
  /** Fingerprint of the piece texts up to it, to tell whether the text changed since it was cached. */
  piecesFingerprint: string;
  /** Per model this agent sent the pin to: how warm its cache is (filled in by core/cache, newest first). */
  warmth: WarmthReport[];
};

export type PinProblemCode = "pin-caches-nothing" | "pins-ignored" | "pins-unchecked" | "too-many-pins" | "pin-order" | "pin-too-short";

/** A problem with the pins, in plain words; blocksCall means the turn refuses the call with exactly these words. */
export type PinProblem = { code: PinProblemCode; wireId: string | null; message: string; blocksCall: boolean };

/** Every cache pin of an agent, as they would be sent with its current provider and model. */
export type PinsReport = {
  provider: { id: string; label: string };
  model: string;
  /** Whether the provider takes pins for this model; null when the provider is not set up. */
  takesPins: boolean | null;
  rules: CacheRules | null;
  /** The agent's conversation pin; fromDefault when it has no setting of its own. */
  conversationPin: { pin: ConversationPin; fromDefault: boolean };
  /** Wire pins in piece order, then the conversation pin. */
  list: PinReport[];
  problems: PinProblem[];
};

/** The report for the screen: the same pieces as the pieces list, in the same order, grouped by wire. */
export type AssemblyReport = {
  agent: { id: string; label: string };
  wires: WireReport[];
  /** Every wire's problems, in wire order. */
  problems: AssemblyProblem[];
  totals: AssemblyTotals;
  /** How the token numbers were made, to show beside them. */
  tokenEstimate: string;
  /** The cache pins, their problems and their warmth. */
  pins: PinsReport;
};

/** The result of assembleContext: what is sent, and the report of exactly that. */
export type ContextAssembly = { pieces: Piece[]; report: AssemblyReport };

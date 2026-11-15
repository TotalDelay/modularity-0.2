// What the context assembly gives back: the pieces sent to the model and a report of the same for the screen.

import type { CachePin, Piece } from "../../providers/types.ts";
import type { Delivery, ModuleKind } from "../storage/types.ts";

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
  | "no-files";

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
};

/** The result of assembleContext: what is sent, and the report of exactly that. */
export type ContextAssembly = { pieces: Piece[]; report: AssemblyReport };

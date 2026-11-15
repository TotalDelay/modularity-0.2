// Context assembly: the wires into an agent module, turned into the exact pieces sent to the model,
// plus a report of the same pieces for the screen.
// - Pieces follow the wires' positions; inside a wire, a whole module gives all its files sorted by path,
//   named files come in the order named, a line range gives that range of its one file.
// - A piece's text is exactly the file's text (or exactly those lines, each with its own line ending).
//   Nothing is added: no headings, no paths, no wrappers. Words the user wants around it go in a file.
// - Problems are reported per wire and the rest is still assembled; nothing is dropped without a problem.
// - Pure reading: nothing on disk changes, and every file is read fresh on each call (no caching).
// - Cache pins are only those the user placed: a wire's pin goes on the last piece it delivers (pinFor), and the
//   report lists every pin with its problems (pins.ts) for the agent's provider and model (the PinContext).

import { StorageError } from "../storage/errors.ts";
import type { Store } from "../storage/store.ts";
import type { ModuleRecord, Wire } from "../storage/types.ts";
import type { CachePin, Piece } from "../../providers/types.ts";
import { countLines, cutLines } from "./lines.ts";
import { pinContextOf, pinWords, reportPins } from "./pins.ts";
import type { PinContext } from "./pins.ts";
import type {
  AssemblyProblemCode, AssemblyReport, ContextAssembly, PieceReport, WireReport,
} from "./types.ts";

export const TOKEN_ESTIMATE = "Estimated as characters / 4, rounded up per piece; a rough guide, not the model's own count.";

/**
 * Builds the pieces for one agent module from the wires into it in this environment, and the report of them.
 * pins says what the pins are checked against (pinContextOf: the agent's provider and model); without it the
 * provider counts as not set up.
 */
export async function assembleContext(
  store: Store, environmentId: string, agentModuleId: string, pins?: PinContext,
): Promise<ContextAssembly> {
  const agent = await store.loadModule(agentModuleId);
  if (agent.kind !== "agent") {
    throw new StorageError("invalid", `"${agent.label}" is a context module; context is assembled for agent modules.`);
  }
  const wires = await store.listWiresTo(environmentId, agentModuleId);
  const pieces: Piece[] = [];
  const reports: WireReport[] = [];
  for (const wire of wires) reports.push(await assembleWire(store, wire, pieces));

  const allPieces = reports.flatMap((report) => report.pieces);
  const problems = reports.flatMap((report) => report.problems);
  const pinsReport = reportPins(pieces, reports, pins ?? pinContextOf(agent.settings, undefined));
  const report: AssemblyReport = {
    agent: { id: agent.id, label: agent.label },
    wires: reports,
    problems,
    totals: {
      wires: reports.length,
      pieces: pieces.length,
      characters: allPieces.reduce((sum, piece) => sum + piece.characters, 0),
      estimatedTokens: allPieces.reduce((sum, piece) => sum + piece.estimatedTokens, 0),
      problems: problems.length,
      pins: pinsReport.list.length,
      pinProblems: pinsReport.problems.length,
    },
    tokenEstimate: TOKEN_ESTIMATE,
    pins: pinsReport,
  };
  return { pieces, report };
}

/** One wire: appends its pieces to `pieces` and returns its report (pins come after, in assembleWire). */
async function deliverWire(store: Store, wire: Wire, pieces: Piece[]): Promise<WireReport> {
  const report: WireReport = {
    wireId: wire.id, position: wire.position, source: { found: false, id: wire.from },
    delivers: structuredClone(wire.delivers), pieces: [], problems: [],
  };
  const problem = (code: AssemblyProblemCode, path: string | null, message: string) => {
    report.problems.push({ wireId: wire.id, code, path, message });
  };

  let source: ModuleRecord;
  try {
    source = await store.loadModule(wire.from);
  } catch (error) {
    const reason = readProblem(error);
    if (reason.missing) {
      problem("missing-module", null, `The module this wire comes from (${wire.from}) cannot be found: it was deleted, or its folder can no longer be read. Nothing from it is sent.`);
    } else {
      problem("unreadable-module", null, `The module this wire comes from (${wire.from}) cannot be read, so nothing from it is sent: ${reason.message}`);
    }
    return report;
  }
  const label = source.label;
  report.source = { found: true, id: source.id, label, kind: source.kind };
  if (source.kind === "agent") {
    problem("agent-source", null, `"${label}" is an agent module and holds no files; a wire from one agent to another sends nothing for now.`);
    return report;
  }

  /** Adds one piece and its report line, unless the text is empty (then it is reported instead). */
  const deliver = (path: string, text: string, lines: PieceReport["lines"]) => {
    if (text === "") {
      problem("empty-file", path, `The file "${path}" of "${label}" is empty; nothing is sent for it.`);
      return;
    }
    const piece: Piece = { text, source: { id: source.id, label } };
    const characters = countCharacters(text);
    report.pieces.push({
      index: pieces.length, path, lines, characters, estimatedTokens: Math.ceil(characters / 4), cachePin: null,
    });
    pieces.push(piece);
  };

  /** Reads one file fresh; on failure reports it and gives undefined. */
  const read = async (path: string): Promise<string | undefined> => {
    try {
      return await store.readModuleFile(source.id, path);
    } catch (error) {
      const reason = readProblem(error);
      if (reason.missing) problem("missing-file", path, `"${label}" has no file "${path}" any more; it is not sent.`);
      else problem("unreadable-file", path, `The file "${path}" of "${label}" cannot be read, so it is not sent: ${reason.message}`);
      return undefined;
    }
  };

  const delivers = wire.delivers;
  if (delivers.kind === "whole") {
    const files = await store.listModuleFiles(source.id);
    if (files.length === 0) problem("no-files", null, `"${label}" has no files; this wire sends nothing.`);
    for (const file of files) {
      const text = await read(file.path);
      if (text !== undefined) deliver(file.path, text, null);
    }
  } else if (delivers.kind === "files") {
    for (const path of delivers.files) {
      const text = await read(path);
      if (text !== undefined) deliver(path, text, null);
    }
  } else {
    const { file, from, to } = delivers;
    const text = await read(file);
    if (text === undefined) return report;
    if (text === "") {
      deliver(file, text, null);
      return report;
    }
    const cut = cutLines(text, from, to);
    if (to > cut.lineCount) {
      const sent = cut.to >= cut.from ? `lines ${cut.from} to ${cut.to} are sent` : "no lines are sent";
      problem("lines-beyond-end", file,
        `Lines ${from} to ${to} of "${file}" in "${label}" were asked for, but the file has ${countLines(text)} lines; ${sent}.`);
    }
    if (cut.text !== "") deliver(file, cut.text, { from: cut.from, to: cut.to });
  }
  return report;
}

/**
 * Runs pinFor on a wire's report once it delivered all it could, then puts the pin on its piece and its report line.
 * A pinned wire that delivered nothing is a problem: the pin caches nothing.
 */
async function assembleWire(store: Store, wire: Wire, pieces: Piece[]): Promise<WireReport> {
  const report = await deliverWire(store, wire, pieces);
  const placed = pinFor(wire, report.pieces);
  if (placed) {
    placed.line.cachePin = placed.pin;
    const piece = pieces[placed.line.index];
    if (piece) piece.cachePin = placed.pin;
  } else if (wire.pin) {
    const label = report.source.found ? `"${report.source.label}"` : "its module";
    report.problems.push({
      wireId: wire.id, code: "pin-caches-nothing", path: null,
      message: `This wire's ${pinWords(wire.pin)} pin caches nothing: the wire delivers no text from ${label}, so there is nothing for the pin to go on.`,
    });
  }
  return report;
}

/**
 * The one place where cache pins are set on pieces: a wire's pin (placed by the user) goes on the last piece the
 * wire delivers, so it caches everything up to the end of that wire. No pin is ever made up here.
 */
function pinFor(wire: Wire, delivered: PieceReport[]): { line: PieceReport; pin: CachePin } | undefined {
  const last = delivered.at(-1);
  return wire.pin && last ? { line: last, pin: wire.pin } : undefined;
}

/** Characters as a person counts them: Unicode code points, not UTF-16 units. */
function countCharacters(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/**
 * Turns a failed read into a problem's wording. Storage errors and file system errors become problems;
 * anything else is a fault in the code and is thrown on.
 */
function readProblem(error: unknown): { missing: boolean; message: string } {
  if (error instanceof StorageError) return { missing: error.code === "not-found", message: error.message };
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return { missing: error.code === "ENOENT", message: error.message };
  }
  throw error;
}

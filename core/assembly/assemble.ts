// Context assembly: the wires into an agent module, turned into the exact pieces sent to the model,
// plus a report of the same pieces for the screen.
// - Pieces follow the wires' positions; inside a wire, a whole module gives all its files sorted by path,
//   named files come in the order named, a line range gives that range of its one file.
// - A piece's text is exactly the file's text (or exactly those lines, each with its own line ending).
//   Nothing is added: no headings, no paths, no wrappers. Words the user wants around it go in a file.
// - Problems are reported per wire and the rest is still assembled; nothing is dropped without a problem.
// - Pure reading: nothing on disk changes, and every file is read fresh on each call (no caching).

import { StorageError } from "../storage/errors.ts";
import type { Store } from "../storage/store.ts";
import type { ModuleRecord, Wire } from "../storage/types.ts";
import type { CachePin, Piece } from "../../providers/types.ts";
import { countLines, cutLines } from "./lines.ts";
import type {
  AssemblyProblemCode, AssemblyReport, ContextAssembly, PieceReport, WireReport,
} from "./types.ts";

export const TOKEN_ESTIMATE = "Estimated as characters / 4, rounded up per piece; a rough guide, not the model's own count.";

/** Builds the pieces for one agent module from the wires into it in this environment, and the report of them. */
export async function assembleContext(store: Store, environmentId: string, agentModuleId: string): Promise<ContextAssembly> {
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
    },
    tokenEstimate: TOKEN_ESTIMATE,
  };
  return { pieces, report };
}

/** One wire: appends its pieces to `pieces` and returns its report. */
async function assembleWire(store: Store, wire: Wire, pieces: Piece[]): Promise<WireReport> {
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
    const cachePin = pinFor(wire, path);
    const piece: Piece = { text, source: { id: source.id, label } };
    if (cachePin) piece.cachePin = cachePin;
    const characters = countCharacters(text);
    report.pieces.push({
      index: pieces.length, path, lines, characters, estimatedTokens: Math.ceil(characters / 4), cachePin: cachePin ?? null,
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
 * The cache pin for a piece. This is the one place where a pin setting will be applied when pins get
 * their own job (from the wire, the module or the agent); until then no piece carries a pin.
 */
function pinFor(_wire: Wire, _path: string): CachePin | undefined {
  return undefined;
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

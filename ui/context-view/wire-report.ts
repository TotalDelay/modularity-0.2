/// <reference lib="dom" />
// Finding a wire's part of its target's assembly report, and the words its label shows.
import type { Wire } from "../../core/storage/types.ts";
import type { ContextAssembly, WireReport } from "../../core/assembly/types.ts";
import type { ViewData } from "./data.ts";
import { isError } from "./data.ts";
import { deliveryText, sizeText, wireSize } from "./logic.ts";
import { isPinProblemCode } from "./pin-logic.ts";

export function wireReportOf(data: ViewData, wire: Wire): { report: WireReport; assembly: ContextAssembly } | null {
  const assembly = data.assemblies.get(wire.to);
  if (!assembly || isError(assembly)) return null;
  const report = assembly.report.wires.find((item) => item.wireId === wire.id);
  return report ? { report, assembly } : null;
}

/** The two lines of a wire's label: what it delivers, then its size or its problem in the report's words. */
export function wireLabel(data: ViewData, wire: Wire, fileCountOf: (id: string) => number | null): { what: string; detail: string; bad: boolean } {
  const what = `${wire.position + 1} · ${deliveryText(wire.delivers, fileCountOf(wire.from))}`;
  const found = wireReportOf(data, wire);
  if (!found) {
    const assembly = data.assemblies.get(wire.to);
    return { what, detail: assembly && isError(assembly) ? assembly.error : "size not known yet", bad: Boolean(assembly && isError(assembly)) };
  }
  const { report } = found;
  // A pin's problems are shown with the pin (wire-pin.ts), red only when they block calls.
  const problems = report.problems.filter((problem) => !isPinProblemCode(problem.code));
  if (problems.length > 0) return { what, detail: problems.map((problem) => problem.message).join(" "), bad: true };
  const size = wireSize(report);
  return { what, detail: sizeText(size.characters, size.estimatedTokens), bad: false };
}

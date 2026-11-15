/// <reference lib="dom" />
// Everything the Context logic view shows for one environment, read from the app in one go:
// modules (agents with their settings), wires, places on the canvas, each context module's file
// list, each agent's assembled context and what its sign-in route puts before it. A part that cannot be read keeps its error, so the rest
// still shows and the problem is shown where it belongs.
import { api, messageOf } from "../lib/api.ts";
import type { Environment } from "../environment-picker/types.ts";
import type { ModuleFile, ModuleRecord, ModuleSummary, Wire } from "../../core/storage/types.ts";
import type { ContextAssembly } from "../../core/assembly/types.ts";
import type { AgentSettings } from "../../core/storage/types.ts";
import type { Piece } from "../../providers/types.ts";
import { asksRoute } from "./agent-choices.ts";
import type { RouteAnswer } from "./agent-choices.ts";

export type Point = { x: number; y: number };

/** A module as the view holds it: agents carry settings; `error` says why its details could not be read. */
export type ViewModule = ModuleSummary & { settings: ModuleRecord["settings"] | null; error: string | null };

export type ViewData = {
  environment: Environment;
  modules: ViewModule[];
  wires: Wire[];
  positions: Record<string, Point>;
  /** File lists of context modules, or the reason one could not be read. */
  files: Map<string, ModuleFile[] | { error: string }>;
  /** Each agent's assembled context, or the reason it could not be assembled. */
  assemblies: Map<string, ContextAssembly | { error: string }>;
  /** What the sign-in route puts before the pieces, per agent whose provider has such a route (Claude). */
  routes: Map<string, RouteAnswer>;
};

export async function loadViewData(environmentId: string): Promise<ViewData> {
  const [overview, layout] = await Promise.all([
    api<{ environment: Environment; modules: ModuleSummary[]; wires: Wire[] }>("GET", `/environments/${environmentId}`),
    api<{ positions: Record<string, Point> }>("GET", `/environments/${environmentId}/layout/context`),
  ]);
  const files = new Map<string, ModuleFile[] | { error: string }>();
  const assemblies = new Map<string, ContextAssembly | { error: string }>();
  const routes = new Map<string, RouteAnswer>();
  const modules = await Promise.all(overview.modules.map(async (summary): Promise<ViewModule> => {
    if (summary.kind === "context") {
      try {
        files.set(summary.id, (await api<{ files: ModuleFile[] }>("GET", `/modules/${summary.id}/files`)).files);
      } catch (error) {
        files.set(summary.id, { error: messageOf(error) });
      }
      return { ...summary, settings: {}, error: null };
    }
    const [detail, assembly] = await Promise.allSettled([
      api<{ module: ModuleRecord }>("GET", `/modules/${summary.id}`),
      api<ContextAssembly>("GET", `/environments/${environmentId}/assembly/${summary.id}`),
    ]);
    assemblies.set(summary.id, assembly.status === "fulfilled" ? assembly.value : { error: messageOf(assembly.reason) });
    if (detail.status === "fulfilled") {
      const settings = detail.value.module.settings as AgentSettings;
      if (asksRoute(settings)) {
        try {
          routes.set(summary.id, await api<{ signIn: string; pieces: Piece[] }>("GET", `/providers/claude/route-pieces?model=${encodeURIComponent(settings.model)}`));
        } catch (error) {
          routes.set(summary.id, { error: messageOf(error) });
        }
      }
      return { ...summary, settings: detail.value.module.settings, error: null };
    }
    return { ...summary, settings: null, error: messageOf(detail.reason) };
  }));
  return { environment: overview.environment, modules, wires: overview.wires, positions: layout.positions, files, assemblies, routes };
}

export function isError<T extends object>(value: T | { error: string } | undefined): value is { error: string } {
  return value !== undefined && "error" in value && typeof (value as { error: unknown }).error === "string";
}

// What an agent gets, with its cache pins checked against its provider's rules and their warmth filled in:
// the one reading the screen uses (the turn assembles the same way before every call).

import { assembleContext } from "../assembly/assemble.ts";
import { pinContextOf } from "../assembly/pins.ts";
import type { ContextAssembly } from "../assembly/types.ts";
import { StorageError } from "../storage/errors.ts";
import type { Store } from "../storage/store.ts";
import type { ProviderRegistry } from "../../providers/registry.ts";
import { addWarmth } from "./warmth.ts";
import type { Warmth } from "./warmth.ts";

export type AgentAssemblyDeps = { store: Store; providers: ProviderRegistry; warmth: Warmth };

export async function agentAssembly(deps: AgentAssemblyDeps, environmentId: string, agentId: string, now = Date.now()): Promise<ContextAssembly> {
  const agent = await deps.store.loadModule(agentId);
  if (agent.kind !== "agent") {
    throw new StorageError("invalid", `"${agent.label}" is a context module; context is assembled for agent modules.`);
  }
  const assembly = await assembleContext(deps.store, environmentId, agent.id, pinContextOf(agent.settings, deps.providers.get(agent.settings.provider)));
  addWarmth(assembly.report, await deps.warmth.entriesFor(agent.id), now);
  return assembly;
}

// The shapes storage hands out and takes in.

import type { CachePin } from "../../providers/types.ts";

/**
 * The cache pin the turn puts on the last message of every call of an agent (the conversation pin), or "off".
 * An agent module without one (all agents made before pins existed, and new ones until it is set) reads as "5m".
 */
export type ConversationPin = "off" | CachePin;

/** What an agent without its own conversation pin setting gets. */
export const DEFAULT_CONVERSATION_PIN: ConversationPin = "5m";

/** An environment as stored in its environment.json; folder is its folder name under environments/. */
export type EnvironmentRecord = { id: string; name: string; description: string; folder: string };

export type ModuleKind = "agent" | "context";

/** Which model an agent runs on. */
export type AgentSettings = { provider: string; model: string; effort: string };

/**
 * An agent module holds which model it runs on and its conversation pin, nothing else: every word it receives comes
 * from other modules. conversationPin is kept only once it is set; missing means DEFAULT_CONVERSATION_PIN.
 */
export type AgentModuleSettings = AgentSettings & { conversationPin?: ConversationPin };

/** The agent's conversation pin, with the default for agents that have none set. */
export function conversationPinOf(settings: AgentModuleSettings): ConversationPin {
  return settings.conversationPin ?? DEFAULT_CONVERSATION_PIN;
}

/** A context module has no settings yet; its files are its content. */
export type ContextSettings = Record<string, never>;

type ModuleBase = {
  id: string;
  environmentId: string;
  label: string;
  /** The module's folder name under its environment's modules/ folder; follows the label. */
  folder: string;
};

export type AgentModule = ModuleBase & { kind: "agent"; settings: AgentModuleSettings };
export type ContextModule = ModuleBase & { kind: "context"; settings: ContextSettings };
export type ModuleRecord = AgentModule | ContextModule;

/** What createModule takes. */
export type NewModule =
  | { kind: "agent"; label: string; settings: AgentModuleSettings }
  | { kind: "context"; label: string; settings?: ContextSettings };

/** A short view of a module, as lists give it. */
export type ModuleSummary = { id: string; environmentId: string; kind: ModuleKind; label: string; folder: string };

/** One file inside a module's files/ folder; path is relative and uses "/". */
export type ModuleFile = { path: string; size: number };

/**
 * Exactly what a wire delivers from its source module:
 * the whole module, some named files of it, or a range of lines (1-based, both ends included) of one file.
 */
export type Delivery =
  | { kind: "whole" }
  | { kind: "files"; files: string[] }
  | { kind: "lines"; file: string; from: number; to: number };

/**
 * A wire from one module to another, stored in the environment where it was drawn.
 * from and to are permanent module ids, so they keep working when folders are renamed (and can later
 * name modules of other environments). position is its place (0 = first) among the wires that the
 * target receives in this environment.
 */
export type Wire = {
  id: string; from: string; to: string; delivers: Delivery; position: number;
  /** A cache pin placed by the user on this wire: it goes on the last piece the wire delivers. */
  pin?: CachePin;
};

/** What addWire takes; without a position the wire goes last. */
export type NewWire = { from: string; to: string; delivers: Delivery; position?: number; pin?: CachePin };

/** Something the index found wrong in the data folder; the rest of the data is still usable. */
export type IndexProblem = { path: string; message: string };

// Claude's models as Anthropic lists them (GET /v1/models), and how a model takes effort and thinking.
// The list is read live, never hard-coded, so new models appear by themselves.

import type { ModelInfo } from "../types.ts";

/** Every effort level Claude knows, from least to most. */
export const claudeEfforts = ["low", "medium", "high", "xhigh", "max"];

/** How a model thinks: by itself as much as the effort asks, only with a set budget, or not at all. */
export type ThinkingMode = "adaptive" | "enabled" | "none";

/** What the provider knows about one model beyond what the app sees. */
export type ClaudeModel = { info: ModelInfo; thinking: ThinkingMode };

type Capability = { supported?: boolean } | undefined;

type ListedModel = {
  id?: unknown;
  display_name?: unknown;
  capabilities?: {
    effort?: { supported?: boolean } & Record<string, Capability | boolean | undefined>;
    thinking?: { supported?: boolean; types?: { adaptive?: Capability; enabled?: Capability } };
    image_input?: Capability;
  };
};

/** Reads one page of the model list; models without an id are left out. */
export function readModelPage(page: { data?: unknown }): ClaudeModel[] {
  const listed = Array.isArray(page.data) ? (page.data as ListedModel[]) : [];
  const models: ClaudeModel[] = [];
  for (const m of listed) {
    if (typeof m.id !== "string" || m.id === "") continue;
    const effort = m.capabilities?.effort;
    const efforts = effort?.supported
      ? claudeEfforts.filter((level) => (effort[level] as Capability)?.supported === true)
      : [];
    const thinkingTypes = m.capabilities?.thinking?.types;
    // Models listed without thinking details are taken as adaptive, like every current model.
    const thinking: ThinkingMode = m.capabilities?.thinking === undefined
      ? "adaptive"
      : thinkingTypes?.adaptive?.supported
      ? "adaptive"
      : thinkingTypes?.enabled?.supported
      ? "enabled"
      : "none";
    models.push({
      info: {
        id: m.id,
        label: typeof m.display_name === "string" && m.display_name !== "" ? m.display_name : m.id,
        efforts,
        supports: {
          cachePins: true,
          images: m.capabilities?.image_input?.supported !== false,
          thinking: thinking !== "none",
        },
      },
      thinking,
    });
  }
  return models;
}

/**
 * The effort to send for an asked effort: the asked one when the model takes it, else the highest
 * it takes below the asked one, else its lowest. Undefined when the model takes no effort at all.
 * A model not in the list gets the effort as asked.
 */
export function effortFor(model: ClaudeModel | undefined, asked: string): string | undefined {
  if (model === undefined) return asked;
  const known = model.info.efforts;
  if (known.length === 0) return undefined;
  if (known.includes(asked)) return asked;
  const want = claudeEfforts.indexOf(asked);
  const below = [...known].reverse().find((level) => claudeEfforts.indexOf(level) <= want);
  return below ?? known[0];
}

/** The thinking budget for models that only think with a set budget, by effort. */
export const thinkingBudgets: Record<string, number> = { low: 2048, medium: 8000, high: 16000, xhigh: 24000, max: 32000 };

// Official sign-in to Claude: an API key from the Anthropic console.
// The key is read on every request, so a changed key works at once, from (first found wins):
//   1. <data folder>/secrets/claude-api-key.json  { "format": 1, "apiKey": "..." }
//   2. the environment variable ANTHROPIC_API_KEY
// Nothing is added to what the model receives: this route has no blocks of its own.

import fs from "node:fs/promises";
import path from "node:path";
import type { ClaudeRoute, ClaudeSignIn } from "../signin.ts";

/** The file inside the data folder that holds the key. */
export const apiKeyFile = path.join("secrets", "claude-api-key.json");

/** The environment variable read when the file has no key. */
export const apiKeyVariable = "ANTHROPIC_API_KEY";

/** The beta features turned on for API key requests. */
export const officialBetas = [
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "effort-2025-11-24",
  "extended-cache-ttl-2025-04-11",
];

const keyFormat = 1;

export type OfficialSignInOptions = {
  /** The instance's data folder; leave out to use only the environment variable. */
  dataFolder?: string;
  /** The environment to read the variable from; tests pass their own. */
  env: Record<string, string | undefined>;
};

/** Reads the key from the data folder's file; undefined when there is no file. Throws when the file is broken. */
async function readKeyFile(dataFolder: string): Promise<string | undefined> {
  const file = path.join(dataFolder, apiKeyFile);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read the Claude API key file ${file}: ${(error as Error).message}`);
  }
  let saved: { format?: unknown; apiKey?: unknown };
  try {
    saved = JSON.parse(text);
  } catch (error) {
    throw new Error(`The Claude API key file ${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (saved.format !== keyFormat) throw new Error(`The Claude API key file ${file} has format ${String(saved.format)}, expected ${keyFormat}`);
  if (typeof saved.apiKey !== "string" || saved.apiKey.trim() === "") return undefined;
  return saved.apiKey.trim();
}

/** Saves a key in the data folder's file, readable only by the owner. */
export async function saveApiKey(dataFolder: string, apiKey: string): Promise<void> {
  const file = path.join(dataFolder, apiKeyFile);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify({ format: keyFormat, apiKey: apiKey.trim() }, null, 2) + "\n", { mode: 0o600 });
}

/** Makes the API key sign-in. */
export function createOfficialSignIn(options: OfficialSignInOptions): ClaudeSignIn {
  return {
    id: "official",
    label: "Anthropic API key",
    async prepare(): Promise<ClaudeRoute> {
      const fromFile = options.dataFolder === undefined ? undefined : await readKeyFile(options.dataFolder);
      const key = fromFile ?? options.env[apiKeyVariable]?.trim();
      if (!key) {
        const where = options.dataFolder === undefined ? apiKeyVariable : `${apiKeyFile} in the data folder or ${apiKeyVariable}`;
        throw new Error(`No Claude API key is set (looked in ${where})`);
      }
      return { headers: { "x-api-key": key }, betas: [...officialBetas], routeBlocks: [], query: {} };
    },
  };
}

// The instance's settings: <data>/settings.json. Read at start, changed through the settings routes.
// It holds choices only, never a secret: API keys and sign-ins live in <data>/secrets/, written by the providers.
//
//   { "format": 1,
//     "providers": { "claude": { "signIn": "off", "loginFile": null }, "gemini": { "signIn": "off" } },
//     "resumeOnStart": true }
//
// signIn is "official" (API key or the provider's official sign-in), "personal" (the removable personal route)
// or "off". loginFile is the full path of Claude Code's login file for Claude's personal sign-in; there is no
// default path in the code. A missing file means the defaults (both providers off, resume on).
import path from "node:path";
import { readFormatFile, writeFormatFile } from "../core/storage/format-file.ts";
import { StorageError } from "../core/storage/errors.ts";

export const SETTINGS_FILE = "settings.json";
export const SETTINGS_FORMAT = 1;

export type SignInChoice = "official" | "personal" | "off";
export const SIGN_IN_CHOICES: readonly SignInChoice[] = ["official", "personal", "off"];

export type Settings = {
  providers: {
    claude: { signIn: SignInChoice; loginFile: string | null };
    gemini: { signIn: SignInChoice };
  };
  // Whether sessions left running carry on when the instance starts (unless the start says otherwise).
  resumeOnStart: boolean;
};

export function defaultSettings(): Settings {
  return {
    providers: { claude: { signIn: "off", loginFile: null }, gemini: { signIn: "off" } },
    resumeOnStart: true,
  };
}

export const settingsPath = (dataDir: string) => path.join(dataDir, SETTINGS_FILE);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function refuse(message: string): never {
  throw new StorageError("invalid", message);
}

function checkSignIn(value: unknown, provider: string): SignInChoice {
  if (typeof value === "string" && (SIGN_IN_CHOICES as readonly string[]).includes(value)) return value as SignInChoice;
  return refuse(`The sign-in for ${provider} must be "official", "personal" or "off", not ${JSON.stringify(value)}.`);
}

function checkLoginFile(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.trim() === "") return refuse("The Claude login file must be a full path, or null for none.");
  if (!path.isAbsolute(value)) return refuse(`The Claude login file must be a full path (starting with /), not "${value}".`);
  return path.normalize(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) refuse(`${what} has no setting "${key}" (known: ${allowed.join(", ")}).`);
  }
}

// Applies a change (any part of the settings) to the current settings and gives the new whole; refuses
// unknown names and wrong values with a plain message (StorageError "invalid").
export function changeSettings(current: Settings, change: unknown): Settings {
  if (!isObject(change)) return refuse("The settings change must be a JSON object.");
  onlyKeys(change, ["providers", "resumeOnStart"], "The settings");
  const next = structuredClone(current);
  if (change.providers !== undefined) {
    if (!isObject(change.providers)) refuse("providers must be an object.");
    onlyKeys(change.providers, ["claude", "gemini"], "providers");
    const claude = change.providers.claude;
    if (claude !== undefined) {
      if (!isObject(claude)) refuse("providers.claude must be an object.");
      onlyKeys(claude, ["signIn", "loginFile"], "providers.claude");
      if (claude.signIn !== undefined) next.providers.claude.signIn = checkSignIn(claude.signIn, "Claude");
      if (claude.loginFile !== undefined) next.providers.claude.loginFile = checkLoginFile(claude.loginFile);
    }
    const gemini = change.providers.gemini;
    if (gemini !== undefined) {
      if (!isObject(gemini)) refuse("providers.gemini must be an object.");
      onlyKeys(gemini, ["signIn"], "providers.gemini");
      if (gemini.signIn !== undefined) next.providers.gemini.signIn = checkSignIn(gemini.signIn, "Gemini");
    }
  }
  if (change.resumeOnStart !== undefined) {
    if (typeof change.resumeOnStart !== "boolean") refuse("resumeOnStart must be true or false.");
    next.resumeOnStart = change.resumeOnStart;
  }
  return next;
}

export type SettingsKeeper = {
  get(): Settings;
  // Checks, saves (atomically) and keeps the change; changes run one at a time.
  change(change: unknown): Promise<Settings>;
};

// Reads <data>/settings.json (writing the defaults when there is none, so the file is there to see) and keeps it.
export async function openSettings(dataDir: string): Promise<SettingsKeeper> {
  const file = settingsPath(dataDir);
  let current: Settings;
  try {
    const stored = await readFormatFile(file, "The settings file", SETTINGS_FORMAT);
    const { format: _format, ...rest } = stored;
    try {
      current = changeSettings(defaultSettings(), rest);
    } catch (error) {
      throw new StorageError("unreadable", `The settings file ${file} is not valid: ${(error as Error).message}`, { cause: error });
    }
  } catch (error) {
    if (!(error instanceof StorageError && error.code === "not-found")) throw error;
    current = defaultSettings();
    await writeFormatFile(file, SETTINGS_FORMAT, current);
  }

  let queue: Promise<unknown> = Promise.resolve();
  return {
    get: () => structuredClone(current),
    change(change) {
      const run = queue.then(async () => {
        const next = changeSettings(current, change);
        await writeFormatFile(file, SETTINGS_FORMAT, next);
        current = next;
        return structuredClone(next);
      });
      queue = run.catch(() => undefined); // the caller gets the error from `run`; the next change still runs
      return run;
    },
  };
}

// Which providers the instance has, built from its settings at start and again whenever the settings change.
// The sessions get one registry that stays the same object; what is inside is swapped when the settings change
// (a turn already running keeps the provider it started with).
//
// The personal sign-in pieces (providers/*/signin-personal/) are removable: they are loaded only here, with a
// dynamic import by address, so a build without them still type checks, starts and serves; their absence is
// reported as the provider's problem ("this build has no personal sign-in for Claude").
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProviderRegistry } from "../providers/registry.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { Provider } from "../providers/types.ts";
import { createClaudeProvider } from "../providers/claude/claude.ts";
import type { ClaudeProvider } from "../providers/claude/claude.ts";
import type { ClaudeSignIn } from "../providers/claude/signin.ts";
import * as claudeOfficial from "../providers/claude/signin-official/official.ts";
import { createGeminiProvider } from "../providers/gemini/gemini.ts";
import type { GeminiRoute, Fetch } from "../providers/gemini/route.ts";
import * as geminiOfficial from "../providers/gemini/signin-official/official.ts";
import type { Settings, SignInChoice } from "./settings.ts";
import { HttpError } from "./router.ts";
import type { LiveEvent } from "./events.ts";

export type Env = Record<string, string | undefined>;

// What the app uses of the personal pieces. Written here (not imported) so nothing depends on their files.
type ClaudePersonalPiece = { createPersonalSignIn(options: { loginFile: string }): ClaudeSignIn };
type GeminiPersonalPiece = {
  createPersonalSignIn(options: { dataFolder: string; fetch?: Fetch }): GeminiRoute;
  readCredentials(dataFolder: string): Promise<{ email?: string }>;
};
type GeminiLoginPiece = {
  clientSecretVariable: string;
  clientIdVariable: string;
  startLogin(options: { dataFolder: string; fetch?: Fetch; env?: Env; port?: number }): Promise<GeminiLogin>;
};
type GeminiLogin = { url: string; finished: Promise<{ email?: string }>; cancel(): void };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PERSONAL_FILES = {
  claude: path.join(HERE, "..", "providers", "claude", "signin-personal", "personal.ts"),
  gemini: path.join(HERE, "..", "providers", "gemini", "signin-personal", "personal.ts"),
  geminiLogin: path.join(HERE, "..", "providers", "gemini", "signin-personal", "login.ts"),
};
const NAMES = { claude: "Claude", gemini: "Gemini", geminiLogin: "Gemini" };

type Loaded<T> = { piece: T } | { problem: string };

// Loads one personal piece; when its file is not in this build, says so plainly.
async function loadPersonal<T>(which: keyof typeof PERSONAL_FILES): Promise<Loaded<T>> {
  const file = PERSONAL_FILES[which];
  try {
    return { piece: (await import(file)) as T };
  } catch (error) {
    const absent = await fs.stat(file).then(() => false, (statError: NodeJS.ErrnoException) => statError.code === "ENOENT");
    if (absent) return { problem: `this build has no personal sign-in for ${NAMES[which]}` };
    return { problem: `the personal sign-in for ${NAMES[which]} could not be loaded: ${(error as Error).message}` };
  }
}

export type ProviderState = "off" | "ready" | "problem";

export type ProviderStatus = {
  id: string;
  label: string;
  // "built-in" only for the test-only fake provider.
  signIn: SignInChoice | "built-in";
  state: ProviderState;
  // The plain reason when state is "problem"; null otherwise.
  problem: string | null;
  // Whether an API key is set for the official sign-in, and where it is read from. Never the key itself.
  apiKey: { set: boolean; from: "data folder" | "environment" | null } | null;
  // Claude, personal: the login file named in the settings.
  loginFile?: string | null;
  // Gemini, personal: the Google account signed in, when known.
  account?: string | null;
};

export type ProviderSetupOptions = {
  dataDir: string;
  env: Env;
  publish(event: LiveEvent): void;
  log(line: string): void;
  // Replaces the network for the real providers (tests); default the built-in fetch.
  fetch?: typeof fetch;
  // The test-only fake provider, registered as "fake" when given.
  fake?: Provider;
  // The port the Google sign-in listens on (0: any free one); default the one the sign-in prefers.
  geminiLoginPort?: number;
};

export type ProviderSetup = {
  // The one registry the sessions use; its contents follow the settings.
  registry: ProviderRegistry;
  // Builds the providers again for whatever changed in these settings.
  apply(settings: Settings): Promise<void>;
  statuses(): Promise<ProviderStatus[]>;
  status(id: string): Promise<ProviderStatus>;
  // The registered provider, or a 409 with the plain reason why there is none.
  provider(id: string): Promise<Provider>;
  saveApiKey(id: string, apiKey: string): Promise<void>;
  startGeminiLogin(): Promise<{ url: string }>;
  cancelGeminiLogin(): boolean;
  close(): void;
};

const LABELS: Record<string, string> = { claude: "Claude", gemini: "Gemini" };
const REAL_IDS = ["claude", "gemini"] as const;
type RealId = (typeof REAL_IDS)[number];
const isRealId = (id: string): id is RealId => (REAL_IDS as readonly string[]).includes(id);

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw new Error(`Could not look at ${file}: ${error.message}`);
  });
}

// Where an API key would be read from: the data folder's file first, then the environment variable.
async function apiKeyState(file: string, variable: string, env: Env): Promise<{ set: boolean; from: "data folder" | "environment" | null; problem?: string }> {
  if (await exists(file)) {
    let saved: { format?: unknown; apiKey?: unknown };
    try {
      saved = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      return { set: false, from: null, problem: `The API key file ${file} cannot be read: ${(error as Error).message}` };
    }
    if (saved.format !== 1) return { set: false, from: null, problem: `The API key file ${file} has format ${String(saved.format)}; this version reads format 1` };
    if (typeof saved.apiKey === "string" && saved.apiKey.trim() !== "") return { set: true, from: "data folder" };
  }
  if (env[variable]?.trim()) return { set: true, from: "environment" };
  return { set: false, from: null };
}

export function createProviderSetup(options: ProviderSetupOptions): ProviderSetup {
  const { dataDir, env } = options;
  let current = createProviderRegistry();
  const built = new Map<RealId, { key: string; provider: Provider | null; problem: string | null }>();
  let settings: Settings | null = null;
  let login: GeminiLogin | null = null;

  const registry: ProviderRegistry = {
    register: (provider) => current.register(provider),
    list: () => current.list(),
    get: (id) => current.get(id),
  };

  // Every built provider is told its sign-in route, so cache warmth is kept apart per route (see Provider.cacheScope).
  async function build(id: RealId, choice: Settings["providers"]): Promise<{ provider: Provider | null; problem: string | null }> {
    const made = await buildPlain(id, choice);
    if (made.provider) made.provider.cacheScope = choice[id].signIn;
    return made;
  }

  async function buildPlain(id: RealId, choice: Settings["providers"]): Promise<{ provider: Provider | null; problem: string | null }> {
    const fetch = options.fetch;
    if (id === "claude") {
      const { signIn, loginFile } = choice.claude;
      const modelListFile = path.join(dataDir, "providers", "claude-models.json");
      if (signIn === "off") return { provider: null, problem: null };
      if (signIn === "official") {
        const piece = claudeOfficial.createOfficialSignIn({ dataFolder: dataDir, env });
        return { provider: createClaudeProvider({ signIn: piece, fetch, modelListFile }), problem: null };
      }
      const loaded = await loadPersonal<ClaudePersonalPiece>("claude");
      if ("problem" in loaded) return { provider: null, problem: loaded.problem };
      if (loginFile === null) return { provider: null, problem: "No Claude Code login file is set in the settings for the personal sign-in" };
      return { provider: createClaudeProvider({ signIn: loaded.piece.createPersonalSignIn({ loginFile }), fetch, modelListFile }), problem: null };
    }
    const { signIn } = choice.gemini;
    if (signIn === "off") return { provider: null, problem: null };
    if (signIn === "official") {
      return { provider: createGeminiProvider({ signIn: geminiOfficial.createOfficialSignIn({ dataFolder: dataDir, fetch, env }), fetch }), problem: null };
    }
    const loaded = await loadPersonal<GeminiPersonalPiece>("gemini");
    if ("problem" in loaded) return { provider: null, problem: loaded.problem };
    return { provider: createGeminiProvider({ signIn: loaded.piece.createPersonalSignIn({ dataFolder: dataDir, fetch }), fetch }), problem: null };
  }

  function swap(): void {
    const next = createProviderRegistry();
    if (options.fake) next.register(options.fake);
    for (const id of REAL_IDS) {
      const entry = built.get(id);
      if (entry?.provider) next.register(entry.provider);
    }
    current = next;
  }

  async function apply(next: Settings, force: RealId[] = []): Promise<void> {
    settings = structuredClone(next);
    for (const id of REAL_IDS) {
      const key = JSON.stringify(next.providers[id]);
      if (built.get(id)?.key === key && !force.includes(id)) continue;
      const result = await build(id, next.providers);
      built.set(id, { key, ...result });
      const what = next.providers[id].signIn;
      options.log(result.problem ? `provider ${id} (${what}): ${result.problem}` : `provider ${id}: ${what}`);
    }
    swap();
  }

  async function status(id: string): Promise<ProviderStatus> {
    if (id === "fake" && options.fake) {
      return { id: "fake", label: options.fake.label, signIn: "built-in", state: "ready", problem: null, apiKey: null };
    }
    if (!isRealId(id) || !settings) throw new HttpError(404, `There is no provider "${id}"`);
    const choice = settings.providers[id].signIn;
    const entry = built.get(id);
    const base: ProviderStatus = { id, label: LABELS[id]!, signIn: choice, state: "off", problem: null, apiKey: null };
    const variable = id === "claude" ? claudeOfficial.apiKeyVariable : geminiOfficial.apiKeyVariable;
    const keyFile = id === "claude" ? path.join(dataDir, claudeOfficial.apiKeyFile) : geminiOfficial.apiKeyFile(dataDir);
    const key = await apiKeyState(keyFile, variable, env);
    base.apiKey = { set: key.set, from: key.from };
    if (id === "claude") base.loginFile = settings.providers.claude.loginFile;
    if (choice === "off") return base;
    const problem = (text: string): ProviderStatus => ({ ...base, state: "problem", problem: text });
    if (entry?.problem) return problem(entry.problem);
    if (choice === "official") {
      if (key.problem) return problem(key.problem);
      if (!key.set) return problem(`No API key is set for ${LABELS[id]}: save one here or set ${variable}`);
      return { ...base, state: "ready" };
    }
    if (id === "claude") {
      const loginFile = settings.providers.claude.loginFile!;
      if (!(await exists(loginFile))) return problem(`There is no Claude Code login file at ${loginFile}; sign in with Claude Code first or set another path`);
      return { ...base, state: "ready" };
    }
    const loaded = await loadPersonal<GeminiPersonalPiece>("gemini");
    if ("problem" in loaded) return problem(loaded.problem);
    try {
      const credentials = await loaded.piece.readCredentials(dataDir);
      return { ...base, state: "ready", account: credentials.email ?? null };
    } catch (error) {
      return { ...problem(`${(error as Error).message}; start the Google sign-in`), account: null };
    }
  }

  async function provider(id: string): Promise<Provider> {
    const found = current.get(id);
    if (found) return found;
    const known = await status(id);
    if (known.state === "off") throw new HttpError(409, `${known.label} is off; choose a sign-in for it in the settings first`);
    throw new HttpError(409, `${known.label} cannot be used: ${known.problem}`);
  }

  async function saveApiKey(id: string, apiKey: string): Promise<void> {
    if (!isRealId(id)) throw new HttpError(404, `There is no provider "${id}" that takes an API key`);
    if (apiKey.trim() === "") throw new HttpError(400, "An API key cannot be empty");
    if (id === "claude") await claudeOfficial.saveApiKey(dataDir, apiKey);
    else await geminiOfficial.saveApiKey(dataDir, apiKey.trim());
  }

  async function startGeminiLogin(): Promise<{ url: string }> {
    const loaded = await loadPersonal<GeminiLoginPiece>("geminiLogin");
    if ("problem" in loaded) throw new HttpError(409, `The Google sign-in cannot start: ${loaded.problem}`);
    const variable = loaded.piece.clientSecretVariable;
    const secret = env[variable];
    if (!secret) {
      throw new HttpError(409, `The Google sign-in needs its client secret in the environment variable ${variable}, and it is not set for this app`);
    }
    const idVariable = loaded.piece.clientIdVariable;
    const clientId = env[idVariable];
    if (!clientId) {
      throw new HttpError(409, `The Google sign-in needs its client id in the environment variable ${idVariable}, and it is not set for this app`);
    }
    login?.cancel();
    // The client id and secret come from the environment only: nothing else is handed in.
    const started = await loaded.piece.startLogin({
      dataFolder: dataDir, fetch: options.fetch, env: { [variable]: secret, [idVariable]: clientId }, port: options.geminiLoginPort,
    });
    login = started;
    started.finished.then(
      async (result) => {
        if (login === started) login = null;
        options.log(`Google sign-in finished${result.email ? ` (${result.email})` : ""}`);
        options.publish({ type: "provider.login", provider: "gemini", ok: true, account: result.email ?? null });
        // The personal route keeps what it read; build it again so it reads the new sign-in.
        if (settings) await apply(settings, ["gemini"]);
        options.publish({ type: "providers.changed" });
      },
      (error: Error) => {
        if (login === started) login = null;
        options.log(`Google sign-in failed: ${error.message}`);
        options.publish({ type: "provider.login", provider: "gemini", ok: false, message: error.message });
      },
    ).catch((error: unknown) => options.log(`After the Google sign-in: ${error instanceof Error ? error.stack : String(error)}`));
    return { url: started.url };
  }

  return {
    registry,
    apply: (next) => apply(next),
    statuses: async () => {
      const ids = [...REAL_IDS, ...(options.fake ? ["fake"] : [])];
      return Promise.all(ids.map(status));
    },
    status,
    provider,
    saveApiKey,
    startGeminiLogin,
    cancelGeminiLogin() {
      if (!login) return false;
      login.cancel();
      return true;
    },
    close() {
      login?.cancel();
    },
  };
}

export function isClaude(provider: Provider): provider is ClaudeProvider {
  return provider.id === "claude" && typeof (provider as ClaudeProvider).routePieces === "function";
}

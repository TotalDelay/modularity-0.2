// Personal sign-in to Claude: uses the login of the Claude Code command line app and sends
// requests the way that app does. Removable: nothing outside this folder imports it except
// the place where the app starts, and the provider works without it.
//
// What this route needs, and nothing more:
// - the access token from Claude Code's login file (Claude Code owns that file and refreshes
//   it; when the token is about to run out, Claude Code is run once to refresh it, with HOME set
//   to the folder that holds the file's `.claude` folder, so it refreshes this very file);
// - the headers and beta features Claude Code sends, with its version (some models need a
//   newer version; when Claude names the version it needs, it is learned and the call is made once more);
// - one block at the start of the system part that this route requires for billing. It is
//   returned as a route block, so the app can show it; it carries no instruction.

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ClaudePurpose, ClaudeRoute, ClaudeSignIn } from "../signin.ts";

/**
 * Where Claude Code usually keeps its login, relative to a home folder. Only a suggestion for the
 * instance's settings: the sign-in never looks there by itself, it is always given the full path.
 */
export const claudeCodeLoginFile = ".claude/.credentials.json";

/** The Claude Code version this route reports by default. */
export const baseVersion = "2.1.220";

/** Models that need a newer reported version; most specific first. */
const minimumVersions: [RegExp, string][] = [
  [/fable-5-2/, "2.1.290"],
  [/opus-5-5/, "2.1.280"],
  [/fable-5/, "2.1.251"],
];

/** The beta features Claude Code turns on. */
export const personalBetas = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "thinking-token-count-2026-05-13",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "mid-conversation-system-2026-04-07",
  "advisor-tool-2026-03-01",
  "effort-2025-11-24",
  "fallback-credit-2026-06-01",
  "extended-cache-ttl-2025-04-11",
];

/** Refresh when the token has less than this left. */
const refreshMargin = 120_000;

export type PersonalSignInOptions = {
  /** The full path of Claude Code's login file, from the instance's settings. There is no default. */
  loginFile: string;
  /**
   * Gets Claude Code to refresh the login file kept under `claudeHome` (the HOME Claude Code is run
   * with); the default runs Claude Code once. Tests pass their own.
   */
  refreshLogin?: (claudeHome: string) => Promise<void>;
  /** The clock, in milliseconds; tests pass their own. */
  now?: () => number;
};

type Login = { accessToken: string; expiresAt: number };

async function readLogin(file: string): Promise<Login> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    throw new Error(`No Claude Code login found at ${file} (${(error as Error).message}); sign in with Claude Code first`);
  }
  let saved: { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
  try {
    saved = JSON.parse(text);
  } catch (error) {
    throw new Error(`The Claude Code login file ${file} is not valid JSON: ${(error as Error).message}`);
  }
  const login = saved.claudeAiOauth;
  if (typeof login?.accessToken !== "string" || login.accessToken === "") {
    throw new Error(`The Claude Code login file ${file} has no access token; sign in with Claude Code first`);
  }
  return { accessToken: login.accessToken, expiresAt: typeof login.expiresAt === "number" ? login.expiresAt : 0 };
}

/**
 * The HOME Claude Code must run with to refresh this login file: the file's grandparent when the
 * path ends in `.claude/.credentials.json`, else null (Claude Code keeps its login nowhere else).
 */
export function claudeHomeFor(loginFile: string): string | null {
  const file = path.resolve(loginFile);
  const folder = path.dirname(file);
  if (path.basename(file) !== ".credentials.json" || path.basename(folder) !== ".claude") return null;
  return path.dirname(folder);
}

/** The environment Claude Code is run with for a refresh: the app's own, with HOME and TERM set. */
export function refreshEnvironment(claudeHome: string, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return { ...base, HOME: claudeHome, TERM: "dumb" };
}

/** Runs Claude Code once (it refreshes its own login when it starts). Never blocks the process. */
function runClaudeCode(claudeHome: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", ".", "--model", "sonnet"], {
      stdio: "ignore",
      timeout: 60_000,
      env: refreshEnvironment(claudeHome),
    });
    child.on("error", (error) => reject(new Error(`Could not run Claude Code to refresh the login: ${error.message}`)));
    child.on("close", () => resolve());
  });
}

/** Makes the Claude Code sign-in. */
export function createPersonalSignIn(options: PersonalSignInOptions): ClaudeSignIn {
  const refreshLogin = options.refreshLogin ?? runClaudeCode;
  const now = options.now ?? Date.now;
  const claudeHome = claudeHomeFor(options.loginFile);
  const learnedVersion = new Map<string, string>();
  // One refresh at a time, shared by every request that needs it meanwhile.
  let refreshing: Promise<void> | null = null;

  function versionFor(model: string): string {
    return learnedVersion.get(model) ?? minimumVersions.find(([pattern]) => pattern.test(model))?.[1] ?? baseVersion;
  }

  async function token(): Promise<string> {
    let login = await readLogin(options.loginFile);
    if (login.expiresAt - now() >= refreshMargin) return login.accessToken;
    if (claudeHome === null) {
      throw new Error(
        `The Claude Code login needs a refresh, but Claude Code can only refresh a login file named ${claudeCodeLoginFile}; this one is ${options.loginFile}`,
      );
    }
    refreshing ??= refreshLogin(claudeHome).finally(() => {
      refreshing = null;
    });
    await refreshing;
    login = await readLogin(options.loginFile);
    if (login.expiresAt <= now()) {
      throw new Error(
        `The Claude Code login in ${options.loginFile} has run out and Claude Code did not refresh it; ` +
          `sign in with Claude Code for that account (run claude with HOME=${claudeHome})`,
      );
    }
    return login.accessToken;
  }

  return {
    id: "personal",
    label: "Claude Code login",
    async prepare(purpose: ClaudePurpose): Promise<ClaudeRoute> {
      const accessToken = await token();
      if (purpose.kind === "models") {
        return {
          headers: { authorization: `Bearer ${accessToken}`, "user-agent": `claude-cli/${baseVersion} (external, cli)` },
          betas: ["oauth-2025-04-20"],
          routeBlocks: [],
          query: {},
        };
      }
      const version = versionFor(purpose.model);
      return {
        headers: {
          authorization: `Bearer ${accessToken}`,
          "user-agent": `claude-cli/${version} (external, sdk-cli)`,
          "x-app": "cli",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        betas: [...personalBetas],
        routeBlocks: [`x-anthropic-billing-header: cc_version=${version}.52c; cc_entrypoint=sdk-cli;`],
        query: { beta: "true" },
      };
    },
    learnFromRefusal(purpose, status, body) {
      if (purpose.kind !== "messages" || status !== 400 || !/claude_code_version_too_old/.test(body)) return false;
      const needed = body.match(/version (\d+\.\d+\.\d+) or newer/)?.[1];
      if (needed === undefined || needed === versionFor(purpose.model)) return false;
      learnedVersion.set(purpose.model, needed);
      return true;
    },
  };
}

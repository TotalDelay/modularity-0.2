// Signing in for the personal route: Google's browser sign-in with a one-time code sent back to a
// small listener on this computer (the way the Antigravity app signs in). The app opens the
// returned address in a browser; when Google sends the browser back, the sign-in is saved.
// The client id and secret are not part of the code: they are given by the caller or the environment.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { Fetch } from "../route.ts";
import { clientIdVariable, personalClientId, setUpAccount, tokenUrl, writeCredentials } from "./personal.ts";
import type { PersonalCredentials } from "./personal.ts";

/** The environment variable the client secret is taken from when none is given. */
export const clientSecretVariable = "GEMINI_PERSONAL_CLIENT_SECRET";

/** The environment variable the client id is taken from when none is given. */
export { clientIdVariable };

/** What the sign-in asks Google to allow. */
export const signInScopes = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

/** The port the Antigravity app listens on; another free port is used if it is taken. */
export const preferredPort = 51121;

/** Settings for one sign-in. port 0 picks any free port. */
export type LoginOptions = {
  dataFolder: string;
  fetch?: Fetch;
  clientSecret?: string;
  clientId?: string;
  env?: Record<string, string | undefined>;
  port?: number;
  timeoutMs?: number;
};

/** A sign-in in progress: open url in a browser; finished settles when it is saved or has failed. */
export type Login = { url: string; finished: Promise<{ email?: string }>; cancel(): void };

function listen(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function openListener(port: number): Promise<Server> {
  try {
    return await listen(port);
  } catch (problem) {
    if (port === 0 || (problem as { code?: string }).code !== "EADDRINUSE") throw problem;
    return listen(0);
  }
}

function page(title: string): string {
  const safe = title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>${safe}</title><body style="font-family:sans-serif;padding:40px">${safe}. You can close this window.</body>`;
}

/** The e-mail address inside Google's id token, if it has one. */
function emailOf(idToken: string | undefined): string | undefined {
  const middle = idToken?.split(".")[1];
  if (!middle) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(middle, "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch (problem) {
    throw new Error(`Google's id token cannot be read: ${String(problem)}`);
  }
}

/** Starts a sign-in. */
export async function startLogin(options: LoginOptions): Promise<Login> {
  const fetch = options.fetch ?? globalThis.fetch;
  const clientSecret = options.clientSecret ?? (options.env ?? process.env)[clientSecretVariable];
  if (!clientSecret) throw new Error(`the personal sign-in needs the client secret (give it or set ${clientSecretVariable})`);
  const givenId = options.clientId ?? personalClientId(options.env ?? process.env);
  if (!givenId) throw new Error(`the personal sign-in needs a Google client id (give it or set ${clientIdVariable})`);
  const clientId: string = givenId;

  const server = await openListener(options.port ?? preferredPort);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const redirect = `http://localhost:${port}/oauth-callback`;
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirect,
    scope: signInScopes.join(" "),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    access_type: "offline",
    prompt: "select_account consent",
  }).toString();

  let settle: { resolve(value: { email?: string }): void; reject(problem: Error): void } | undefined;
  const finished = new Promise<{ email?: string }>((resolve, reject) => {
    settle = { resolve, reject };
  });
  const timer = setTimeout(() => end(new Error("the sign-in was not finished in time")), options.timeoutMs ?? 15 * 60_000);
  function end(result: Error | { email?: string }): void {
    clearTimeout(timer);
    server.close();
    if (result instanceof Error) settle?.reject(result);
    else settle?.resolve(result);
    settle = undefined;
  }

  async function finish(code: string): Promise<{ email?: string }> {
    const form = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret!,
      redirect_uri: redirect,
      grant_type: "authorization_code",
      code_verifier: verifier,
    });
    const response = await fetch(tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() });
    const text = await response.text();
    if (!response.ok) throw new Error(`Google refused the sign-in code (status ${response.status}): ${text.slice(0, 500)}`);
    const answer = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string };
    if (!answer.access_token || !answer.refresh_token) throw new Error("Google's sign-in answer has no access or refresh token");
    const email = emailOf(answer.id_token);
    const credentials: PersonalCredentials = {
      format: 1,
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token,
      expiresAt: Date.now() + (answer.expires_in ?? 3600) * 1000,
      clientId,
      clientSecret,
      ...(email ? { email } : {}),
    };
    credentials.project = await setUpAccount(fetch, credentials.accessToken);
    await writeCredentials(options.dataFolder, credentials);
    return email ? { email } : {};
  }

  server.on("request", (request, response) => {
    // One answer per connection, so the listener can close as soon as the sign-in ends.
    response.setHeader("connection", "close");
    const asked = new URL(request.url ?? "/", redirect);
    if (asked.pathname !== "/oauth-callback") {
      response.writeHead(404).end();
      return;
    }
    const code = asked.searchParams.get("code");
    if (asked.searchParams.get("state") !== state || !code) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(page("Sign-in cancelled or failed"));
      end(new Error(`the sign-in was cancelled or failed: ${asked.searchParams.get("error") ?? "no code came back"}`));
      return;
    }
    finish(code).then(
      (result) => {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(result.email ? `Signed in as ${result.email}` : "Signed in"));
        end(result);
      },
      (problem: unknown) => {
        const failure = problem instanceof Error ? problem : new Error(String(problem));
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(`Sign-in error: ${failure.message}`);
        end(failure);
      },
    );
  });

  return { url, finished, cancel: () => end(new Error("the sign-in was cancelled")) };
}

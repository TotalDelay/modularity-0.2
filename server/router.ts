// A small router: method + path pattern ("/sessions/:id") -> handler. JSON in, JSON out.
// Every error becomes a JSON answer { error: "<plain message>" } and a line in the log; none is dropped.
import type { IncomingMessage, ServerResponse } from "node:http";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Params = Record<string, string>;

export type RouteContext = {
  params: Params;
  query: URLSearchParams;
  // The parsed JSON body; undefined when the request had none.
  body: unknown;
  request: IncomingMessage;
  // For the rare handler that must write the answer itself (a file, a stream): it writes to
  // `response` and returns RESPONDED, and the router then sends nothing.
  response: ServerResponse;
};

export type Handler = (context: RouteContext) => unknown | Promise<unknown>;

export const RESPONDED: unique symbol = Symbol("responded");

// Throw this from a handler to answer with a given status and a plain message.
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Return this from a handler to answer with a status other than 200.
export type WithStatus = { withStatus: number; body: unknown };
export function withStatus(status: number, body: unknown): WithStatus {
  return { withStatus: status, body };
}

export type Router = {
  add(method: Method, pattern: string, handler: Handler): void;
  // Answers the request when a route's path matches (true), or leaves it alone (false).
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
};

export type RouterOptions = {
  log?: (line: string) => void;
  maxBodyBytes?: number;
  // Gives the status for an error that is not an HttpError (say a storage error with its code);
  // undefined leaves it a 500. The error's message goes back unchanged either way.
  statusOf?: (error: unknown) => number | undefined;
};

type Segment = { literal: string } | { param: string };
type Route = { method: Method; pattern: string; segments: Segment[]; handler: Handler };

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function parsePattern(pattern: string): Segment[] {
  if (!pattern.startsWith("/")) throw new Error(`A route pattern starts with "/": ${pattern}`);
  return pattern.split("/").slice(1).map((part) => {
    if (part.startsWith(":")) {
      const name = part.slice(1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Bad parameter name in route ${pattern}`);
      return { param: name };
    }
    return { literal: part };
  });
}

// Matches a path against a route; returns its parameters, or null when it does not fit.
function match(segments: Segment[], parts: string[]): Params | null {
  if (segments.length !== parts.length) return null;
  const params: Params = {};
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const part = parts[i]!;
    if ("literal" in segment) {
      if (segment.literal !== part) return null;
    } else {
      if (part === "") return null;
      let value: string;
      try {
        value = decodeURIComponent(part);
      } catch {
        throw new HttpError(400, `The address part "${part}" is not valid`);
      }
      params[segment.param] = value;
    }
  }
  return params;
}

function readBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    request.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        reject(new HttpError(413, `The request body is larger than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", (error) => { if (!failed) { failed = true; reject(error); } });
    request.on("end", () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") return resolve(undefined);
      // Only JSON is taken: this also keeps plain forms on other web pages from posting here.
      const type = request.headers["content-type"] ?? "";
      if (!/^application\/json\b/i.test(type)) {
        return reject(new HttpError(415, "The request body must be JSON (content-type application/json)"));
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new HttpError(400, `The request body is not valid JSON: ${(error as Error).message}`));
      }
    });
  });
}

export function createRouter(options: RouterOptions = {}): Router {
  const log = options.log ?? ((line: string) => console.error(line));
  const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  const routes: Route[] = [];

  function add(method: Method, pattern: string, handler: Handler): void {
    if (routes.some((route) => route.method === method && route.pattern === pattern)) {
      throw new Error(`The route ${method} ${pattern} is already registered`);
    }
    routes.push({ method, pattern, segments: parsePattern(pattern), handler });
  }

  async function handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const method = request.method ?? "GET";
    const label = `${method} ${url.pathname}`;
    const parts = url.pathname.split("/").slice(1);
    try {
      let found: { route: Route; params: Params } | null = null;
      const allowed: string[] = [];
      for (const route of routes) {
        const params = match(route.segments, parts);
        if (!params) continue;
        allowed.push(route.method);
        if (route.method === method || (method === "HEAD" && route.method === "GET")) {
          found = { route, params };
          break;
        }
      }
      if (!found) {
        if (allowed.length === 0) return false;
        response.setHeader("allow", allowed.join(", "));
        throw new HttpError(405, `${method} is not allowed here; this address takes ${allowed.join(", ")}`);
      }
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request, maxBodyBytes);
      const result = await found.route.handler({ params: found.params, query: url.searchParams, body, request, response });
      if (result === RESPONDED) return true;
      if (result && typeof result === "object" && "withStatus" in result) {
        const answer = result as WithStatus;
        sendJson(response, answer.withStatus, answer.body ?? { ok: true });
      } else {
        sendJson(response, 200, result === undefined ? { ok: true } : result);
      }
      return true;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : (options.statusOf?.(error) ?? 500);
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) log(`${label} failed: ${error instanceof Error ? error.stack : message}`);
      else log(`${label} answered ${status}: ${message}`);
      if (response.headersSent) {
        // The handler had started its own answer: all that can be done is to cut it off.
        response.destroy(error instanceof Error ? error : new Error(message));
      } else {
        sendJson(response, status, { error: message });
      }
      return true;
    }
  }

  return { add, handle };
}

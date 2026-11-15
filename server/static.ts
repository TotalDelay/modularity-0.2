// Serves the page's files from ui/. A .ts file goes out as JavaScript: Node's own type stripping
// removes the types and leaves everything else in place (same lines and columns), and the result
// is kept in memory until the file changes. No build step, nothing installed.
import fs from "node:fs/promises";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "./router.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

export type StaticFiles = {
  // Answers the request when it names a file under the root (true), or leaves it alone (false).
  serve(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  // How many .ts files were stripped so far (for tests: shows that the cache works).
  strippedCount(): number;
};

// Turns a .ts source into JavaScript, or throws a plain message naming the file.
export function stripTypes(source: string, file: string): string {
  try {
    return stripTypeScriptTypes(source, { mode: "strip" });
  } catch (error) {
    throw new HttpError(500, `${file} cannot be sent to the browser: ${(error as Error).message}`);
  }
}

export function createStaticFiles(root: string): StaticFiles {
  const base = path.resolve(root);
  const cache = new Map<string, { stamp: string; code: string }>();
  let stripped = 0;

  async function serve(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    let relative: string;
    try {
      relative = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, `The address ${url.pathname} is not valid`);
    }
    if (relative.endsWith("/")) relative += "index.html";
    if (relative.includes("\0") || relative.split("/").some((part) => part === ".." || part.startsWith("."))) return false;
    const file = path.resolve(base, "." + relative);
    if (!file.startsWith(base + path.sep)) return false;

    let info;
    try {
      info = await fs.stat(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
    if (!info.isFile()) return false;

    const extension = path.extname(file);
    const stamp = `"${info.size}-${Math.round(info.mtimeMs)}"`;
    const headers = {
      "content-type": TYPES[extension] ?? "application/octet-stream",
      // The browser asks again each time and gets "not changed" while the file is the same.
      "cache-control": "no-cache",
      etag: stamp,
    };
    if (request.headers["if-none-match"] === stamp) {
      response.writeHead(304, headers);
      response.end();
      return true;
    }

    let body: string | Buffer;
    if (extension === ".ts") {
      const kept = cache.get(file);
      if (kept && kept.stamp === stamp) {
        body = kept.code;
      } else {
        body = stripTypes(await fs.readFile(file, "utf8"), relative);
        stripped++;
        cache.set(file, { stamp, code: body });
      }
    } else {
      body = await fs.readFile(file);
    }
    response.writeHead(200, { ...headers, "content-length": Buffer.byteLength(body) });
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  }

  return { serve, strippedCount: () => stripped };
}

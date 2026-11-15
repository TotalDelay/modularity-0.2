import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createStaticFiles } from "./static.ts";
import { HttpError, sendJson } from "./router.ts";

async function serve() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "static-"));
  fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><p>hi</p>");
  fs.writeFileSync(path.join(root, "main.ts"), `import type { A } from "./a.ts";\nexport const n: number = 1;\nexport function f(x: string): string { return x; }\n`);
  fs.writeFileSync(path.join(root, "bad.ts"), "enum E { A }\n");
  fs.writeFileSync(path.join(root, ".secret"), "no");
  fs.mkdirSync(path.join(root, "style"));
  fs.writeFileSync(path.join(root, "style", "a.css"), "p{}");
  fs.writeFileSync(path.join(path.dirname(root), "outside-" + path.basename(root)), "outside");
  const files = createStaticFiles(root);
  const server = http.createServer(async (request, response) => {
    try {
      if (!(await files.serve(request, response, new URL(request.url ?? "/", "http://127.0.0.1")))) sendJson(response, 404, { error: "not found" });
    } catch (error) {
      sendJson(response, error instanceof HttpError ? error.status : 500, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    root, files, base: `http://127.0.0.1:${port}`, port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(path.join(path.dirname(root), "outside-" + path.basename(root)), { force: true });
    }),
  };
}

// fetch cleans up "..", so the raw request is sent by hand.
function rawGet(port: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: target }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.on("error", reject);
    request.end();
  });
}

test("serves files with their types, index.html for /", async (t) => {
  const s = await serve();
  t.after(s.close);
  let res = await fetch(`${s.base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(await res.text(), "<!doctype html><p>hi</p>");
  res = await fetch(`${s.base}/style/a.css`);
  assert.match(res.headers.get("content-type") ?? "", /text\/css/);
  res = await fetch(`${s.base}/nothing.js`);
  assert.equal(res.status, 404);
});

test("a .ts file goes out as JavaScript with its types removed, kept until it changes", async (t) => {
  const s = await serve();
  t.after(s.close);
  let res = await fetch(`${s.base}/main.ts`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/javascript/);
  const code = await res.text();
  assert.doesNotMatch(code, /import type|: number|: string/);
  assert.match(code, /export const n\s+= 1;/);
  assert.equal(code.split("\n").length, 4, "lines stay where they were");
  const tag = res.headers.get("etag");
  assert.ok(tag);

  await fetch(`${s.base}/main.ts`);
  assert.equal(s.files.strippedCount(), 1, "the second request uses the kept result");

  res = await fetch(`${s.base}/main.ts`, { headers: { "if-none-match": tag } });
  assert.equal(res.status, 304);

  fs.writeFileSync(path.join(s.root, "main.ts"), "export const changed: boolean = true; // longer now\n");
  res = await fetch(`${s.base}/main.ts`);
  assert.match(await res.text(), /export const changed\s+= true;/);
  assert.equal(s.files.strippedCount(), 2);
});

test("a .ts file with syntax that cannot be stripped answers with a plain error", async (t) => {
  const s = await serve();
  t.after(s.close);
  const res = await fetch(`${s.base}/bad.ts`);
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /bad\.ts cannot be sent to the browser: .*enum/);
});

test("nothing outside the folder and no hidden files", async (t) => {
  const s = await serve();
  t.after(s.close);
  const outside = "outside-" + path.basename(s.root);
  assert.equal(await rawGet(s.port, `/../${outside}`), 404);
  assert.equal(await rawGet(s.port, `/%2e%2e/${outside}`), 404);
  assert.equal(await rawGet(s.port, `/style/..%2f..%2f${outside}`), 404);
  assert.equal(await rawGet(s.port, "/.secret"), 404);
  assert.equal(await rawGet(s.port, "/%E0%A4%A"), 400);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRouter, HttpError, RESPONDED, sendJson, withStatus } from "./router.ts";
import type { Router } from "./router.ts";

// A server on a free port that answers through the router and 404 for anything else.
async function serve(setup: (router: Router) => void, maxBodyBytes?: number) {
  const logged: string[] = [];
  const router = createRouter({ log: (line) => logged.push(line), maxBodyBytes });
  setup(router);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!(await router.handle(request, response, url))) sendJson(response, 404, { error: "nothing here" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    logged,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test("routes by method and path, with parameters and query", async (t) => {
  const s = await serve((router) => {
    router.add("GET", "/things/:id/parts/:part", ({ params, query }) => ({ params, sort: query.get("sort") }));
    router.add("POST", "/things/:id", ({ params, body }) => ({ id: params.id, got: body }));
    router.add("GET", "/things", () => ["a", "b"]);
  });
  t.after(s.close);

  let res = await fetch(`${s.base}/things/a%20b/parts/7?sort=up`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(await res.json(), { params: { id: "a b", part: "7" }, sort: "up" });

  res = await fetch(`${s.base}/things/x`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: 1 }) });
  assert.deepEqual(await res.json(), { id: "x", got: { n: 1 } });

  res = await fetch(`${s.base}/things`);
  assert.deepEqual(await res.json(), ["a", "b"]);

  res = await fetch(`${s.base}/things/a/parts`);
  assert.equal(res.status, 404, "a path the router does not know is left to the caller");
});

test("a handler can answer with another status, nothing, or write the answer itself", async (t) => {
  const s = await serve((router) => {
    router.add("POST", "/made", () => withStatus(201, { id: "n1" }));
    router.add("DELETE", "/gone", () => undefined);
    router.add("GET", "/own", ({ response }) => { response.writeHead(200, { "content-type": "text/plain" }); response.end("own"); return RESPONDED; });
  });
  t.after(s.close);
  let res = await fetch(`${s.base}/made`, { method: "POST" });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: "n1" });
  res = await fetch(`${s.base}/gone`, { method: "DELETE" });
  assert.deepEqual(await res.json(), { ok: true });
  res = await fetch(`${s.base}/own`);
  assert.equal(await res.text(), "own");
});

test("errors come back as JSON with a plain message and are logged", async (t) => {
  const s = await serve((router) => {
    router.add("GET", "/missing/:id", ({ params }) => { throw new HttpError(404, `No thing called ${params.id}`); });
    router.add("GET", "/broken", () => { throw new Error("the disk is gone"); });
    router.add("GET", "/broken-later", async () => { await new Promise((r) => setTimeout(r, 5)); throw new Error("late failure"); });
    router.add("GET", "/odd", () => { throw "a plain string"; });
    router.add("POST", "/echo", ({ body }) => body);
  });
  t.after(s.close);

  let res = await fetch(`${s.base}/missing/x1`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "No thing called x1" });

  res = await fetch(`${s.base}/broken`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "the disk is gone" });

  res = await fetch(`${s.base}/broken-later`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "late failure" });

  res = await fetch(`${s.base}/odd`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "a plain string" });

  res = await fetch(`${s.base}/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /not valid JSON/);

  res = await fetch(`${s.base}/echo`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
  assert.equal(res.status, 415);

  res = await fetch(`${s.base}/echo`, { method: "GET" });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
  assert.match((await res.json()).error, /GET is not allowed/);

  res = await fetch(`${s.base}/missing/%E0%A4%A`);
  assert.equal(res.status, 400);

  assert.ok(s.logged.some((line) => line.startsWith("GET /broken failed: Error: the disk is gone")), "the stack of a 500 is logged");
  assert.ok(s.logged.some((line) => line.includes("GET /missing/x1 answered 404: No thing called x1")));
  assert.equal(s.logged.length, 8, "every error answer is logged once");
});

test("a body over the limit is refused", async (t) => {
  const s = await serve((router) => router.add("POST", "/echo", ({ body }) => body), 100);
  t.after(s.close);
  const res = await fetch(`${s.base}/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x".repeat(500) }) });
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /larger than 100 bytes/);
});

test("refuses a route registered twice and a bad pattern", () => {
  const router = createRouter({ log: () => {} });
  router.add("GET", "/a/:id", () => 1);
  assert.throws(() => router.add("GET", "/a/:id", () => 2), /already registered/);
  assert.throws(() => router.add("GET", "a", () => 2), /starts with/);
  assert.throws(() => router.add("GET", "/a/:1x", () => 2), /Bad parameter/);
  router.add("POST", "/a/:id", () => 3);
});

// Sessions: everything core/session offers, over HTTP. The sessions publish their own live events (each carries
// `session`, so GET /events?session=<id> follows one session).
import fs from "node:fs";
import path from "node:path";
import type { Router } from "../router.ts";
import { HttpError, RESPONDED, withStatus } from "../router.ts";
import type { Sessions } from "../../core/session/sessions.ts";
import type { ImageInput } from "../../core/session/types.ts";
import { bodyObject } from "./storage-routes.ts";

const PICTURE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new HttpError(400, `${what} must be text`);
  return value;
}

// Pictures in a message body: [{ data: "<base64>", mediaType: "image/png" }, …].
function pictures(value: unknown): ImageInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "images must be a list of { data, mediaType }");
  return value.map((item, index) => {
    const which = `Picture ${index + 1}`;
    if (item === null || typeof item !== "object") throw new HttpError(400, `${which} must be { data, mediaType }`);
    const { data, mediaType } = item as Record<string, unknown>;
    if (typeof mediaType !== "string") throw new HttpError(400, `${which} needs its mediaType (say "image/png")`);
    if (typeof data !== "string" || data === "") throw new HttpError(400, `${which} needs its data as base64 text`);
    const compact = data.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) throw new HttpError(400, `${which}: data is not base64 text (send it without a "data:" prefix)`);
    return { data: new Uint8Array(Buffer.from(compact, "base64")), mediaType };
  });
}

export function registerSessionRoutes(router: Router, { sessions }: { sessions: Sessions }): void {
  router.add("POST", "/sessions", async ({ body }) => {
    const input = bodyObject(body);
    const session = await sessions.createSession({
      environmentId: text(input.environmentId, "environmentId"),
      agentModuleId: text(input.agentModuleId, "agentModuleId"),
      ...(input.title === undefined ? {} : { title: text(input.title, "title") }),
      ...(input.carryOnAtReset === undefined ? {} : { carryOnAtReset: input.carryOnAtReset as boolean }),
    });
    return withStatus(201, { session });
  });

  router.add("GET", "/sessions", async ({ query }) => await sessions.listSessions(query.get("environment") || undefined));

  router.add("GET", "/sessions/:id", async ({ params }) => await sessions.loadSession(params.id!));

  router.add("PUT", "/sessions/:id/title", async ({ params, body }) => ({
    session: await sessions.renameSession(params.id!, text(bodyObject(body).title, "title")),
  }));

  router.add("GET", "/sessions/:id/draft", async ({ params }) => ({ text: await sessions.getDraft(params.id!) }));

  router.add("PUT", "/sessions/:id/draft", async ({ params, body }) => {
    await sessions.setDraft(params.id!, text(bodyObject(body).text, "text"));
  });

  router.add("POST", "/sessions/:id/messages", async ({ params, body }) => {
    const input = bodyObject(body);
    const words = input.text === undefined ? "" : text(input.text, "text");
    if (input.now !== undefined && typeof input.now !== "boolean") throw new HttpError(400, "now must be true or false");
    return await sessions.send(params.id!, words, pictures(input.images), { now: input.now === true });
  });

  router.add("POST", "/sessions/:id/send-now", async ({ params }) => {
    await sessions.sendNow(params.id!);
  });

  // The usage-limit wait (state waiting_reset): carry on now, or set the wish to carry on by itself after the reset.
  router.add("POST", "/sessions/:id/carry-on", async ({ params }) => ({ session: await sessions.carryOn(params.id!) }));

  router.add("PUT", "/sessions/:id/carry-on-at-reset", async ({ params, body }) => ({
    session: await sessions.setCarryOnAtReset(params.id!, bodyObject(body).carryOnAtReset as boolean),
  }));

  router.add("POST", "/sessions/:id/stop", async ({ params }) => ({ session: await sessions.stop(params.id!) }));

  router.add("POST", "/sessions/:id/tool-calls/:callId/cancel", ({ params }) => ({
    cancelled: sessions.cancelTool(params.id!, params.callId!),
  }));

  router.add("GET", "/sessions/:id/calls", async ({ params }) => ({ calls: await sessions.listCalls(params.id!) }));

  router.add("GET", "/sessions/:id/calls/:number", async ({ params }) => {
    const number = Number(params.number);
    if (!Number.isInteger(number) || number < 1) throw new HttpError(400, `"${params.number}" is not a call number`);
    return { call: await sessions.loadCall(params.id!, number) };
  });

  // A picture of the session, as messages name it ("images/0001.png" is GET /sessions/<id>/images/0001.png).
  router.add("GET", "/sessions/:id/images/:name", async ({ params, response }) => {
    const name = params.name!;
    const type = PICTURE_TYPES[path.extname(name).toLowerCase()];
    if (!type || name.includes("/") || name.includes("\\")) throw new HttpError(404, `"${name}" is not a picture of this session`);
    const file = sessions.sessionFile(params.id!, `images/${name}`);
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR") throw new HttpError(404, `The session has no picture "${name}"`);
      throw error;
    }
    response.writeHead(200, { "content-type": type, "content-length": bytes.length, "cache-control": "no-store" });
    response.end(bytes);
    return RESPONDED;
  });
}

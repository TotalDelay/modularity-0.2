// The one stream of live events to the page (server-sent events at GET /events).
// The rest of the app calls publish({ type, ... }); every open page gets the event as JSON.
import type { IncomingMessage, ServerResponse } from "node:http";

export type LiveEvent = { type: string; [key: string]: unknown };

export type EventStream = {
  // Sends an event to every open stream, with `at` (milliseconds since 1970) added when it has none.
  // Events published while no page is open are not kept.
  publish(event: LiveEvent): void;
  // Takes a GET /events request and keeps it open as a stream. `?type=a,b` limits it to those
  // types, `?session=<id>` to events whose `session` field is that id.
  open(request: IncomingMessage, response: ServerResponse, url: URL): void;
  clientCount(): number;
  // Ends every open stream (used when the app stops).
  close(): void;
};

export type EventStreamOptions = {
  // A "ping" event goes out this often, so a page can tell a quiet stream from a dead one.
  pingMs?: number;
  // A page that stops reading is cut off when this much is waiting for it.
  maxWaitingBytes?: number;
  log?: (line: string) => void;
};

type Client = { response: ServerResponse; types: Set<string> | null; session: string | null };

export function createEventStream(options: EventStreamOptions = {}): EventStream {
  const pingMs = options.pingMs ?? 20_000;
  const maxWaitingBytes = options.maxWaitingBytes ?? 4 * 1024 * 1024;
  const log = options.log ?? ((line: string) => console.error(line));
  const clients = new Set<Client>();
  let nextId = 1;
  let closed = false;

  function write(client: Client, text: string): void {
    if (client.response.writableLength > maxWaitingBytes) {
      log(`live events: a page stopped reading (${client.response.writableLength} bytes waiting); its stream is closed`);
      clients.delete(client);
      client.response.destroy();
      return;
    }
    client.response.write(text);
  }

  const ping = setInterval(() => {
    // The full stream gets a real event; a filtered one only a comment, so it keeps the connection warm.
    const event = `data: {"type":"ping","at":${Date.now()}}\n\n`;
    for (const client of clients) write(client, client.types || client.session ? ": ping\n\n" : event);
  }, pingMs);
  ping.unref();

  function publish(event: LiveEvent): void {
    if (!event || typeof event.type !== "string" || event.type === "") {
      throw new Error("A live event needs a type (a non-empty text)");
    }
    const id = nextId++;
    const text = `id: ${id}\ndata: ${JSON.stringify({ ...event, at: event.at ?? Date.now() })}\n\n`;
    for (const client of clients) {
      if (client.types && !client.types.has(event.type)) continue;
      if (client.session && event.session !== client.session) continue;
      write(client, text);
    }
  }

  function open(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (closed) {
      response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "The app is stopping" }));
      return;
    }
    const only = url.searchParams.get("type");
    const client: Client = {
      response,
      types: only ? new Set(only.split(",").filter(Boolean)) : null,
      session: url.searchParams.get("session"),
    };
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.write(": connected\n\n");
    clients.add(client);
    const forget = () => { clients.delete(client); };
    request.on("close", forget);
    response.on("error", (error) => {
      log(`live events: a stream failed: ${error.message}`);
      forget();
    });
  }

  function close(): void {
    closed = true;
    clearInterval(ping);
    for (const client of clients) client.response.end();
    clients.clear();
  }

  return { publish, open, clientCount: () => clients.size, close };
}

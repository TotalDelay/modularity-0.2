// Helpers for the Gemini tests: a replaceable fetch that answers from a script and records every
// call, and streamed bodies built from hand-written chunks. Nothing here reaches the network.

import type { ProviderEvent } from "../types.ts";
import type { Fetch } from "./route.ts";

/** One recorded call to the fake fetch. */
export type FetchCall = { url: string; method: string; headers: Record<string, string>; body: string };

/** One scripted answer: a Response, or a function that makes one from the call. */
export type FetchAnswer = Response | ((call: FetchCall, init: RequestInit) => Response | Promise<Response>);

/** A fetch that plays the given answers in order and records the calls. */
export function scriptedFetch(answers: FetchAnswer[]): Fetch & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const call: FetchCall = {
      url,
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string> | undefined) },
      body: typeof init.body === "string" ? init.body : "",
    };
    calls.push(call);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`scripted fetch: no answer for call ${calls.length} to ${url}`);
    return typeof answer === "function" ? answer(call, init) : answer;
  };
  return Object.assign(fetch, { calls });
}

/** A server-sent events body: one event per chunk, each chunk given as an object. */
export function sseText(chunks: unknown[]): string {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("");
}

/** A streaming 200 answer with the chunks, cut into small pieces to test joining across reads. */
export function sseResponse(chunks: unknown[], pieceSize = 7): Response {
  const bytes = new TextEncoder().encode(sseText(chunks));
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + pieceSize));
      at += pieceSize;
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A streaming answer that sends the first chunks and then waits for ever (until cancelled), like
 * a model in the middle of a long answer.
 */
export function hangingResponse(chunks: unknown[]): Response {
  const bytes = new TextEncoder().encode(sseText(chunks));
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return new Promise<void>(() => {});
      sent = true;
      controller.enqueue(bytes);
    },
  });
  return new Response(body, { status: 200 });
}

/** A JSON answer with a status. */
export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** Every event of a stream. */
export async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// Helpers for the Claude tests: hand-written answer streams fed through a replaceable fetch,
// and a sign-in piece that signs nothing. Never used outside tests; never calls the network.

import type { ProviderEvent, ProviderRequest } from "../types.ts";
import type { ClaudeSignIn } from "./signin.ts";

/** One request the test fetch received. */
export type SeenRequest = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** How the test fetch answers one request. */
export type Reply =
  | { stream: unknown[]; chunkSize?: number; holdOpen?: boolean }
  | { status: number; body: string; headers?: Record<string, string> };

/** Writes events as Claude's server-sent events. */
export function sseText(events: unknown[]): string {
  return events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function streamBody(text: string, chunkSize: number, holdOpen: boolean, signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      // Chunks cut at fixed sizes, so events arrive split across chunks as on a real connection.
      for (let at = 0; at < bytes.length; at += chunkSize) controller.enqueue(bytes.slice(at, at + chunkSize));
      const fail = () => controller.error(new DOMException("This operation was aborted", "AbortError"));
      if (holdOpen) {
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      } else controller.close();
    },
  });
}

/** A fetch that plays the given replies in order and records every request. */
export function testFetch(replies: Reply[]): { fetch: typeof fetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const queue = [...replies];
  const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ url: String(input), method: init?.method ?? "GET", headers, body });
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) return Promise.reject(new DOMException("This operation was aborted", "AbortError"));
    const reply = queue.shift();
    if (reply === undefined) return Promise.reject(new Error("test fetch: no reply left"));
    if ("stream" in reply) {
      const text = sseText(reply.stream);
      return Promise.resolve(
        new Response(streamBody(text, reply.chunkSize ?? 37, reply.holdOpen ?? false, signal), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );
    }
    return Promise.resolve(new Response(reply.body, { status: reply.status, headers: reply.headers }));
  };
  return { fetch: fake as typeof fetch, seen };
}

/** A sign-in piece for tests: a made-up key, no route blocks. */
export const testSignIn: ClaudeSignIn = {
  id: "test",
  label: "Test sign-in",
  prepare: () => Promise.resolve({ headers: { "x-api-key": "test-key" }, betas: ["test-beta"], routeBlocks: [], query: {} }),
};

/** A plain request with two pieces and one user message. */
export function plainRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "claude-test-1",
    effort: "medium",
    pieces: [
      { text: "Piece one", source: { id: "m1", label: "Module one" } },
      { text: "Piece two", source: { id: "m2", label: "Module two" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    ...overrides,
  };
}

/** Collects every event of a stream. */
export async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Usage as Claude reports it at the start of an answer. */
export function messageStart(usage: Record<string, number>): unknown {
  return {
    type: "message_start",
    message: { id: "msg_test", type: "message", role: "assistant", model: "claude-test-1", content: [], stop_reason: null, usage },
  };
}

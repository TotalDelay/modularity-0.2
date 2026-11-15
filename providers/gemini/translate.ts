// Turns a provider-neutral request into Google's generateContent body. Shared by both routes.
// Pieces become the system instruction, one part per piece, in exactly the given order.
// Cache pins are ignored: neither route has cache marks inside the request.

import { readFile } from "node:fs/promises";
import type { ImagePart, Message, ProviderRequest } from "../types.ts";
import type { GeminiContent, GeminiPart, GeminiRequest } from "./wire.ts";

/**
 * Thought signatures this provider hands out start with this mark, so that a signature made by
 * another provider (in a conversation that changed provider) is never sent to Google. The part
 * after the mark is Google's token, sent back unchanged.
 */
export const signatureMark = "google:";

/**
 * Google's documented stand-in signature for a function call that did not come from Google (one
 * made by another provider or written into the conversation); without it newer models refuse it.
 */
export const standInSignature = "skip_thought_signature_validator";

/** Marks a signature from Google as ours. */
export function markSignature(raw: string): string {
  return signatureMark + raw;
}

/** Google's token inside one of our signatures, or undefined for a signature from elsewhere. */
export function ownSignature(signature: string | undefined): string | undefined {
  if (!signature?.startsWith(signatureMark)) return undefined;
  return signature.slice(signatureMark.length);
}

/** A request that cannot be put into Google's format (a broken conversation, a missing picture). */
export class TranslateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslateError";
  }
}

async function imageData(image: ImagePart): Promise<GeminiPart> {
  let bytes: Buffer;
  try {
    bytes = await readFile(image.path);
  } catch (problem) {
    throw new TranslateError(`cannot read the picture ${image.path}: ${String(problem)}`);
  }
  return { inlineData: { mimeType: image.mediaType, data: bytes.toString("base64") } };
}

/**
 * An assistant message. Thinking text is shown to the user but not sent back; its signature is.
 * A thinking signature goes onto the text part right after it (where Google put it), otherwise
 * onto an empty part of its own, the way Google sends a signature at the end of a stream.
 */
async function modelParts(message: Message, toolNames: Map<string, string>): Promise<GeminiPart[]> {
  const parts: GeminiPart[] = [];
  let pending: string | undefined;
  const flush = () => {
    if (pending !== undefined) parts.push({ text: "", thoughtSignature: pending });
    pending = undefined;
  };
  for (const part of message.content) {
    if (part.type === "thinking") {
      const own = ownSignature(part.signature);
      if (own === undefined) continue;
      flush();
      pending = own;
    } else if (part.type === "text") {
      if (!part.text) continue;
      const out: GeminiPart = { text: part.text };
      if (pending !== undefined) out.thoughtSignature = pending;
      pending = undefined;
      parts.push(out);
    } else if (part.type === "toolCall") {
      flush();
      toolNames.set(part.id, part.name);
      const own = ownSignature(part.signature);
      const signature = own === undefined ? standInSignature : own;
      parts.push({
        ...(signature ? { thoughtSignature: signature } : {}),
        functionCall: { id: part.id, name: part.name, args: part.input },
      });
    } else if (part.type === "image") {
      flush();
      parts.push(await imageData(part));
    } else {
      throw new TranslateError("a tool result is in an assistant message; tool results belong in user messages");
    }
  }
  flush();
  return parts;
}

/** A user message: tool answers first and together, then their pictures, then everything else. */
async function userParts(message: Message, toolNames: Map<string, string>): Promise<GeminiPart[]> {
  const answers: GeminiPart[] = [];
  const answerPictures: GeminiPart[] = [];
  const rest: GeminiPart[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text) rest.push({ text: part.text });
    } else if (part.type === "image") {
      rest.push(await imageData(part));
    } else if (part.type === "toolResult") {
      const name = toolNames.get(part.callId);
      if (name === undefined) throw new TranslateError(`the tool result ${part.callId} has no tool call before it`);
      const text = part.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
      answers.push({
        functionResponse: { id: part.callId, name, response: part.isError ? { error: text } : { output: text } },
      });
      for (const item of part.content) if (item.type === "image") answerPictures.push(await imageData(item));
    } else {
      throw new TranslateError(`a ${part.type} part is in a user message; it belongs in an assistant message`);
    }
  }
  return [...answers, ...answerPictures, ...rest];
}

/** Google's turns for the messages; turns of the same role next to each other are joined. */
export async function toContents(messages: Message[]): Promise<GeminiContent[]> {
  const toolNames = new Map<string, string>();
  const contents: GeminiContent[] = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "model" : "user";
    const parts = role === "model" ? await modelParts(message, toolNames) : await userParts(message, toolNames);
    if (parts.length === 0) continue;
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

/** The whole shared body; the route then sets how much the model thinks. */
export async function toGeminiRequest(request: ProviderRequest): Promise<GeminiRequest> {
  const body: GeminiRequest = {
    contents: await toContents(request.messages),
    generationConfig: { thinkingConfig: { includeThoughts: true } },
  };
  const system = request.pieces.filter((piece) => piece.text !== "").map((piece) => ({ text: piece.text }));
  if (system.length) body.systemInstruction = { parts: system };
  if (request.tools.length) {
    body.tools = [{
      functionDeclarations: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      })),
    }];
  }
  return body;
}

// The parts of Google's generateContent format that this provider uses. Both sign-in routes speak
// this format inside; a route may wrap the request and the streamed answers in an envelope of its own.

import type { JsonObject } from "../types.ts";

/** A function call as Google sends and receives it; id is optional on Google's side. */
export type GeminiFunctionCall = { id?: string; name: string; args?: JsonObject };

/** The answer to one function call; response holds { output } or { error }. */
export type GeminiFunctionResponse = { id?: string; name: string; response: JsonObject };

/** One part of a turn. thought marks thinking; thoughtSignature is Google's opaque token. */
export type GeminiPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
};

/** One turn of the conversation. */
export type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/** A tool as Google expects it. */
export type GeminiFunctionDeclaration = { name: string; description: string; parameters: JsonObject };

/** How much the model thinks; a route fills in the fields its models accept. */
export type GeminiThinkingConfig = { includeThoughts: boolean; thinkingLevel?: string; thinkingBudget?: number };

/** The request body shared by both routes. */
export type GeminiRequest = {
  contents: GeminiContent[];
  systemInstruction?: { parts: { text: string }[] };
  tools?: { functionDeclarations: GeminiFunctionDeclaration[] }[];
  generationConfig: { thinkingConfig?: GeminiThinkingConfig };
};

/** Token counts as Google reports them. */
export type GeminiUsage = {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
};

/** One streamed answer chunk. */
export type GeminiResponse = {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string; finishMessage?: string; safetyRatings?: unknown }[];
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string; safetyRatings?: unknown };
  usageMetadata?: GeminiUsage;
};

/** An error as Google reports it, in an error status body or inside the stream. */
export type GeminiError = { code?: number; message?: string; status?: string };

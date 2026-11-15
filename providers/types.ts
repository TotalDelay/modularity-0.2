// The one interface every provider implements. Provider-neutral: nothing here belongs to one provider.
// Rules every provider follows:
// - Pieces are sent in exactly the given order; the provider adds no text of its own.
// - Nothing reaches the model that is not a piece, a message or a tool definition, except text a sign-in
//   route requires before the pieces, which the provider reports with a routePieces event before the request goes out.
// - Usage has one meaning for every provider (see UsageEvent).
// - Parts another provider made (their provider field names another one) are sent in a form this provider
//   accepts: never with the other provider's signature or ids where they would be refused.
// - send() does not throw for a failed request: it yields an error event instead.
// - Every stream ends with exactly one done or error event, and nothing comes after it.
// - When the signal aborts, the stream ends with done { reason: "stopped" }.

/** How long the provider should keep its cache of everything up to and including a piece. */
export type CachePin = "5m" | "1h";

/** The module a piece came from, so the user can see where every word was taken from. */
export type PieceSource = { id: string; label: string };

/** One visible part of the context, sent to the model before the messages. */
export type Piece = { text: string; source: PieceSource; cachePin?: CachePin };

/** What a model can do beyond plain text. */
export type ModelSupports = { cachePins: boolean; images: boolean; thinking: boolean };

/** One model a provider offers; efforts are the effort levels it accepts, in order from least to most. */
export type ModelInfo = { id: string; label: string; efforts: string[]; supports: ModelSupports };

/** A run of plain text inside a message. */
export type TextPart = { type: "text"; text: string };

/** A picture inside a message, given as a file on disk that the provider reads when sending. */
export type ImagePart = { type: "image"; path: string; mediaType: string };

/**
 * Thinking the model did earlier; signature is the provider's opaque token, sent back unchanged.
 * provider is the id of the provider that made it (filled in by core when it stores what was streamed).
 */
export type ThinkingPart = { type: "thinking"; text: string; signature?: string; provider?: string };

/**
 * A tool call the model made; id links it to its result, input is the parsed JSON arguments.
 * provider is the id of the provider that made it (filled in by core when it stores what was streamed).
 */
export type ToolCallPart = {
  type: "toolCall"; id: string; name: string; input: JsonObject; signature?: string; provider?: string;
};

/** The answer to one tool call, matched to it by callId; isError marks a failed tool run. */
export type ToolResultPart = { type: "toolResult"; callId: string; content: (TextPart | ImagePart)[]; isError?: boolean };

/** Anything a message can contain. */
export type MessagePart = TextPart | ImagePart | ThinkingPart | ToolCallPart | ToolResultPart;

/**
 * One message of the conversation; tool results travel in user messages, tool calls in assistant messages.
 * cachePin, when set (placed by core, shown to the user), caches everything up to and including this message.
 */
export type Message = { role: "user" | "assistant"; content: MessagePart[]; cachePin?: CachePin };

/** Any JSON value. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** A JSON object. */
export type JsonObject = { [key: string]: JsonValue };

/** A tool the model may call; inputSchema is a JSON Schema object describing the input. */
export type ToolDefinition = { name: string; description: string; inputSchema: JsonObject };

/** Everything one call to a model is made of. */
export type ProviderRequest = {
  model: string;
  effort: string;
  pieces: Piece[];
  messages: Message[];
  tools: ToolDefinition[];
};

/** A chunk of the answer text. */
export type TextEvent = { type: "text"; text: string };

/** A chunk of thinking; a signature, when given, ends the current thinking block and must be kept with it. */
export type ThinkingEvent = { type: "thinking"; text: string; signature?: string };

/** One complete tool call (the provider gathers the arguments before yielding it). */
export type ToolCallEvent = { type: "toolCall"; id: string; name: string; input: JsonObject; signature?: string };

/**
 * Token counts for this request so far; a later usage event replaces an earlier one. The same meaning for every
 * provider, so counts can be added across providers:
 * - input: input tokens neither read from the cache nor written to it (charged at the plain input price);
 * - cacheRead: input tokens read from the cache; cacheWrite: input tokens written to the cache (0 where the
 *   provider does not report writes); input + cacheRead + cacheWrite is the whole input of the request;
 * - output: every token the model produced, thinking included.
 */
export type UsageEvent = { type: "usage"; input: number; cacheRead: number; cacheWrite: number; output: number };

/** Why an answer ended normally. */
export type DoneReason = "end" | "toolUse" | "maxTokens" | "refused" | "stopped";

/** Why the model refused, as far as the provider says: its category, its explanation, its raw answer as JSON text. */
export type RefusalDetails = { category?: string; explanation?: string; raw: string };

/** The answer ended; always the last event unless an error came instead. refusal may come with reason "refused". */
export type DoneEvent = { type: "done"; reason: DoneReason; refusal?: RefusalDetails };

/**
 * The account's usage window is used up: a hard limit, not a short rate limit, so trying again before it opens
 * only burns calls. resetAt is when it opens again (ms since 1970), when the provider said.
 */
export type UsageLimit = { resetAt?: number };

/**
 * The request failed; message is shown to the user, retryable says whether trying again soon may help.
 * usageLimit is set (and retryable false) when the failure is the usage-window limit.
 */
export type ErrorEvent = { type: "error"; message: string; retryable: boolean; usageLimit?: UsageLimit };

/**
 * The text the sign-in route itself puts before the pieces in this request, as pieces labelled with the route.
 * Sent before the request goes out; a later one replaces an earlier one (the request was made again).
 * A provider whose route adds nothing never sends it.
 */
export type RoutePiecesEvent = { type: "routePieces"; pieces: Piece[] };

/** Anything a provider stream yields. */
export type ProviderEvent = TextEvent | ThinkingEvent | ToolCallEvent | UsageEvent | RoutePiecesEvent | DoneEvent | ErrorEvent;

/**
 * The largest picture a provider takes: no side over maxSide pixels, no file over maxBytes bytes (the file itself,
 * before any encoding for the request). Core fits every picture to these before each call.
 */
export type ImageLimits = { maxSide: number; maxBytes: number };

/**
 * How a provider takes cache pins for one model, so core can check pins before a call and say what is wrong in
 * plain words (a provider without cacheRules takes no pins: core sends none and says so).
 */
export type CacheRules = {
  /** The most pins one request may carry (pieces and messages together). */
  most: number;
  /** True when a longer pin may not come after a shorter one (1h pins before 5m pins). */
  longerFirst: boolean;
  /** The fewest tokens before a pin (everything up to and including it) for the provider to cache it. */
  minimumTokens: number;
  /** False when minimumTokens is a careful guess (the model's own minimum is not known for sure). */
  minimumKnown: boolean;
};

/** A connection to one model maker. */
export type Provider = {
  id: string;
  label: string;
  /** The picture limits; without them core uses the strictest it knows. */
  imageLimits?: ImageLimits;
  /** The cache pin rules for a model; missing, or undefined for a model, when pins are not taken (and none are sent). */
  cacheRules?(model: string): CacheRules | undefined;
  /**
   * Whose cache this is beyond the model: the sign-in route in use (say "official"), set by the app when it builds
   * the provider. A cache written through one route is not read through another, so warmth is kept apart per scope.
   */
  cacheScope?: string;
  models(): Promise<ModelInfo[]>;
  send(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
};

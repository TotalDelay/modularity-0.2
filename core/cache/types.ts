// The shapes of cache warmth: the pins a call sent (kept in its call file) and what is remembered about them.

import type { CachePin } from "../../providers/types.ts";

/** One pin as a call sent it, kept in the call file so warmth can be rebuilt from the call files alone. */
export type SentPin = {
  kind: "wire" | "conversation";
  /** The wire id, or "conversation". */
  id: string;
  pin: CachePin;
  /** Everything the provider saw up to and including the pin (route text, tools, pieces, and for the conversation the messages). */
  fingerprint: string;
  /** The piece texts up to the pin alone, to tell later whether the text changed. */
  piecesFingerprint: string;
  /** Conversation pin: how many messages it covered. */
  messageCount: number | null;
  /**
   * Conversation pin: the number of the earlier call of this session (the newest one with a conversation pin)
   * whose conversation this call starts with exactly; null when there was none or the conversation changed.
   */
  continues: number | null;
};

/** What a stored warmth entry says; expired and changed are worked out when it is shown. */
export type StoredWarmthState = "written" | "confirmed" | "not-used";

/** What is remembered about one pin for one agent, provider, sign-in route and model (and session, for the conversation). */
export type WarmthEntry = {
  agent: string;
  provider: string;
  scope: string | null;
  model: string;
  /** The wire id, or "conversation". */
  pin: string;
  /** The session, for the conversation pin; null for wire pins (they belong to the agent). */
  session: string | null;
  ttl: CachePin;
  fingerprint: string;
  piecesFingerprint: string;
  messageCount: number | null;
  /** The call that set this entry last. */
  call: { session: string; number: number };
  /** When that call started. */
  at: number;
  /** When it goes cold; null when the provider did not use it. */
  warmUntil: number | null;
  state: StoredWarmthState;
};

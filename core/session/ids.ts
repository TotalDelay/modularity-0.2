// Session ids: "ses_" and 12 random characters, from the same alphabet as the storage ids
// (core/storage/ids.ts knows only environments, modules and wires, so sessions make their own here).

import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const LENGTH = 12;
const PATTERN = /^ses_[0-9a-hjkmnp-tv-z]{12}$/;

/** A fresh session id, e.g. "ses_3kq9x2m7abtz". */
export function newSessionId(): string {
  let body = "";
  for (const byte of randomBytes(LENGTH)) body += ALPHABET.charAt(byte & 31);
  return `ses_${body}`;
}

/** True when the value is a well-formed session id. */
export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && PATTERN.test(value);
}

// Permanent ids: a prefix that says what kind of thing it is, then 12 random characters
// (60 bits). An id is made once and never changes, whatever happens to names and folders.

import { randomBytes } from "node:crypto";

export type IdKind = "environment" | "module" | "wire";

const PREFIXES: Record<IdKind, string> = { environment: "env", module: "mod", wire: "wire" };

// Lower-case letters and digits without i, l, o and u, so ids are easy to read and say.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const LENGTH = 12;
const BODY = "[0-9a-hjkmnp-tv-z]{12}";

/** A fresh random id for a thing of this kind, e.g. "mod_3kq9x2m7abtz". */
export function newId(kind: IdKind): string {
  const bytes = randomBytes(LENGTH);
  let body = "";
  for (const byte of bytes) body += ALPHABET.charAt(byte & 31);
  return `${PREFIXES[kind]}_${body}`;
}

/** True when the value is a well-formed id of this kind. */
export function isId(value: unknown, kind: IdKind): value is string {
  return typeof value === "string" && new RegExp(`^${PREFIXES[kind]}_${BODY}$`).test(value);
}

/** The kind of thing an id names, or undefined when it is not one of our ids. */
export function idKindOf(value: string): IdKind | undefined {
  for (const kind of Object.keys(PREFIXES) as IdKind[]) {
    if (isId(value, kind)) return kind;
  }
  return undefined;
}

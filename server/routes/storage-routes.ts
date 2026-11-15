// What the storage route groups share: their dependencies, the status for each storage error
// code, and reading a JSON body that must be an object.
import type { Store } from "../../core/storage/store.ts";
import { StorageError } from "../../core/storage/errors.ts";
import type { StorageErrorCode } from "../../core/storage/errors.ts";
import { HttpError } from "../router.ts";
import type { LiveEvent } from "../events.ts";

export type StorageRouteDeps = {
  store: Store;
  publish(event: LiveEvent): void;
};

// not-found and invalid are about the request; conflict clashes with what is stored; too-new and
// unreadable mean a stored file the app will not read (the request was fine, the data is not).
export const STATUS_OF_STORAGE_CODE: Record<StorageErrorCode, number> = {
  "not-found": 404,
  invalid: 400,
  conflict: 409,
  "too-new": 422,
  unreadable: 422,
};

export function storageErrorStatus(error: unknown): number | undefined {
  return error instanceof StorageError ? STATUS_OF_STORAGE_CODE[error.code] : undefined;
}

// The request body as an object; anything else is refused with 400.
export function bodyObject(body: unknown): Record<string, unknown> {
  if (body === undefined) throw new HttpError(400, "This request needs a JSON object as its body");
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "The request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

// A query parameter that must be there.
export function requiredQuery(query: URLSearchParams, name: string, what: string): string {
  const value = query.get(name);
  if (value === null || value === "") throw new HttpError(400, `This address needs ?${name}=<${what}>`);
  return value;
}

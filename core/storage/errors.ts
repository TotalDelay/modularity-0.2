// The one error type storage throws. The code lets a caller (the server, say) pick a fitting
// answer; the message is a plain sentence meant to be shown to the user as it is.

/**
 * not-found: the thing asked for does not exist.
 * invalid: the request itself is wrong (bad name, bad path, bad settings).
 * conflict: the request is fine but clashes with what is stored (a duplicate wire, say).
 * too-new: a file was written by a newer version and is refused, never half read.
 * unreadable: a file exists but is broken (not JSON, no format number, wrong shape).
 */
export type StorageErrorCode = "not-found" | "invalid" | "conflict" | "too-new" | "unreadable";

export class StorageError extends Error {
  code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

/** True when a file system error means "there is nothing at that path". */
export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR");
}

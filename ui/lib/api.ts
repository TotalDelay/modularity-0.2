/// <reference lib="dom" />
// Talking to the app: JSON in and out. A failed request throws an ApiError carrying the server's
// own words ({ error: "..." }), so the page can show them where the action happened.

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function api<T = Record<string, unknown>>(method: string, address: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(address, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new ApiError(0, `The app does not answer (${error instanceof Error ? error.message : String(error)}).`);
  }
  const text = await response.text();
  let data: unknown = undefined;
  if (text !== "") {
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new ApiError(response.status, `The app answered something that is not JSON (${response.status}): ${text.slice(0, 200)}`);
    }
  }
  if (!response.ok) {
    const words = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `The app answered ${response.status}.`;
    throw new ApiError(response.status, words);
  }
  return data as T;
}

/** The address part for a file path inside a module. */
export function fileQuery(path: string): string {
  return `?path=${encodeURIComponent(path)}`;
}

/** The plain message of anything thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

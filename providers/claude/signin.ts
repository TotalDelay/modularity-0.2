// What a sign-in piece gives the Claude provider. A sign-in piece lives in its own folder
// (signin-official/, signin-personal/) and is handed to createClaudeProvider() by the app,
// so the provider never imports one directly and works with any of them deleted.

/** What a request is for: one model answer, or the list of models. */
export type ClaudePurpose = { kind: "messages"; model: string } | { kind: "models" };

/** How one request goes out through a sign-in route. */
export type ClaudeRoute = {
  /** Headers that prove who is asking (key or token) and say which client is asking. */
  headers: Record<string, string>;
  /** Beta features this route turns on; joined into the anthropic-beta header. */
  betas: string[];
  /**
   * Blocks this route requires at the very start of the system part, before the pieces.
   * The official route has none. A route that has some shows them here, so they are never hidden.
   */
  routeBlocks: string[];
  /** Extra query parameters for the request address. */
  query: Record<string, string>;
};

/** A way to sign in to Claude. prepare() throws with a message the user can act on when it cannot sign in. */
export type ClaudeSignIn = {
  id: string;
  label: string;
  prepare(purpose: ClaudePurpose): Promise<ClaudeRoute>;
  /**
   * Told about a refused request before it becomes an error. Returns true when the route has
   * learned what was wrong and the same request should be made once more.
   */
  learnFromRefusal?(purpose: ClaudePurpose, status: number, body: string): boolean;
};

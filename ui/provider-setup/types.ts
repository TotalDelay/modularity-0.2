/// <reference lib="dom" />
// The provider state the page reads from GET /providers (the same as ProviderStatus in server/provider-setup.ts).

export type ProviderStatus = {
  id: string;
  label: string;
  signIn: "official" | "personal" | "off" | "built-in";
  state: "off" | "ready" | "problem";
  problem: string | null;
  apiKey: { set: boolean; from: "data folder" | "environment" | null } | null;
  loginFile?: string | null;
  account?: string | null;
};

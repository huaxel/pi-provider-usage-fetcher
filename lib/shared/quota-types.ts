/**
 * The cadence a window measures. Providers keep inventing cadences, so `other`
 * is a valid answer rather than a guess.
 */
export type QuotaWindowKind = "session" | "daily" | "weekly" | "monthly" | "credits" | "other";

export interface QuotaWindow {
  label: string;
  usedPercent: number;
  /** Nominal length of the window, when the provider's window has one. Enables pace math. */
  windowMinutes?: number;
  /** Machine-readable cadence, so consumers need not re-parse `label`. */
  kind?: QuotaWindowKind;
  resetsIn?: string;
  resetsAt?: string | null;
  resetDescription?: string | null;
  slot?: string;
}

/** Credit balance a provider reports next to its usage windows. */
export interface QuotaCredits {
  /** Balance as the provider states it; a string keeps values like "0.00" intact. */
  balance?: string;
  unlimited?: boolean;
  hasCredits?: boolean;
}

/** Banked resets that can be spent on demand, e.g. Codex "full reset" credits. */
export interface QuotaResetCredits {
  available: number;
  /** When the soonest unused credit expires. */
  nextExpiresAt?: string;
}

export interface QuotaSnapshot {
  provider: string;
  windows: QuotaWindow[];
  credits?: QuotaCredits;
  resetCredits?: QuotaResetCredits;
  /** Plan name the provider reported, when it states one. */
  plan?: string;
  error?: string;
  fetchedAt: number;
}

export interface QuotaFetchOptions {
  /** Resolved by pi's model registry or caller, when available. */
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** z.ai API region; keys are region-specific. */
  region?: "global" | "bigmodel-cn";
  /** Optional z.ai organization scope; both organization and project are required. */
  organization?: string;
  project?: string;
  /** Where to read Codex usage from: its HTTP endpoint (default) or the local CLI. */
  codexSource?: "http" | "app-server";
  /** Codex CLI executable for `codexSource: "app-server"`; defaults to `codex` on PATH. */
  codexBinary?: string;
  /** Override the Vibe CLI OS keyring lookup for the Mistral fetcher (tests). */
  vibeKeyringApiKey?: () => Promise<string | undefined>;
}

export type CursorLabelStyle = "footer" | "agentq";

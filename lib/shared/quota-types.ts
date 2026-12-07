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

export interface QuotaSnapshot {
  provider: string;
  windows: QuotaWindow[];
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
}

export type CursorLabelStyle = "footer" | "agentq";

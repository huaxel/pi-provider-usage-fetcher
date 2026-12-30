// LiteLLM proxy key budget via GET {base}/key/info.
//
// The endpoint looks up the key in the Authorization header when no `key`
// query parameter is passed and returns:
//   { key, info: { spend, max_budget, budget_duration, budget_reset_at, ... } }
// `spend` covers the current budget window; `budget_reset_at` is when that
// window ends. The proxy root is used (the `/v1` suffix of LITELLM_BASE_URL is
// stripped) because `/key/info` lives outside the model API namespace.

import { authCredential, resolveAuthValue } from "../auth/auth.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { fetchJson } from "../shared/http.ts";
import { asObject, finiteNumber, parseDateString } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";

export const LITELLM_PROVIDER = "litellm";
export const LITELLM_DEFAULT_BASE_URL = "http://localhost:4000";
export const LITELLM_DEFAULT_TIMEOUT_MS = 10_000;

export interface FetchLiteLlmUsageOptions extends QuotaFetchOptions {
  /** Proxy root (or `/v1` URL; the suffix is stripped). Defaults to LITELLM_BASE_URL. */
  baseUrl?: string;
}

/** Resolve the proxy root from options, env, or the localhost default. */
export function resolveLiteLlmBaseUrl(
  options: FetchLiteLlmUsageOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = options.baseUrl?.trim() || env.LITELLM_BASE_URL?.trim() || LITELLM_DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Budget duration ("30d", "1mo", "7d", "1h", "30m", "45s") in minutes, when parseable. */
export function budgetDurationMinutes(duration: string | undefined): number | undefined {
  if (typeof duration !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w|mo|y)$/i.exec(duration.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2]!.toLowerCase();
  const minutes: Record<string, number> = {
    s: 1 / 60,
    m: 1,
    h: 60,
    d: 1440,
    w: 7 * 1440,
    mo: 30 * 1440,
    y: 365 * 1440,
  };
  return amount * (minutes[unit] ?? 1);
}

function windowKind(minutes: number | undefined): QuotaWindow["kind"] {
  if (minutes === undefined) return "other";
  if (minutes >= 28 * 1440) return "monthly";
  if (minutes >= 7 * 1440) return "weekly";
  if (minutes >= 1440) return "daily";
  return "session";
}

/** Parse a `/key/info` response into the key's budget window. */
export function parseLiteLlmUsage(raw: unknown, fetchedAt: number = Date.now()): QuotaSnapshot {
  const body = asObject(raw);
  const info = asObject(body?.info);
  if (!body || !info) {
    return { provider: LITELLM_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  const spend = finiteNumber(info.spend);
  const maxBudget = finiteNumber(info.max_budget);
  const windows: QuotaWindow[] = [];
  if (spend !== undefined && maxBudget !== undefined && maxBudget > 0) {
    const windowMinutes = budgetDurationMinutes(
      typeof info.budget_duration === "string" ? info.budget_duration : undefined,
    );
    const resetDate = parseDateString(info.budget_reset_at);
    windows.push({
      label: "Budget",
      usedPercent: clampPercent((spend / maxBudget) * 100),
      kind: windowKind(windowMinutes),
      ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      ...(resetDate
        ? { resetsAt: resetDate.toISOString(), resetsIn: formatResetTime(resetDate) }
        : {}),
    });
  }
  return { provider: LITELLM_PROVIDER, windows, fetchedAt };
}

/** Fetch the LiteLLM key's budget usage. Never throws. */
export async function fetchLiteLlmUsage(
  options: FetchLiteLlmUsageOptions = {},
): Promise<QuotaSnapshot> {
  const fetchedAt = Date.now();
  const key =
    options.apiKey?.trim() ||
    resolveAuthValue(process.env.LITELLM_API_KEY) ||
    authCredential("litellm");
  if (!key) {
    return { provider: LITELLM_PROVIDER, windows: [], error: "no-auth", fetchedAt };
  }
  const baseUrl = resolveLiteLlmBaseUrl(options);
  try {
    const { data } = await fetchJson(
      `${baseUrl}/key/info`,
      {
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          "User-Agent": "pi-obs-footer",
        },
      },
      options.timeoutMs ?? LITELLM_DEFAULT_TIMEOUT_MS,
      options.fetchImpl ?? fetch,
    );
    return parseLiteLlmUsage(data, fetchedAt);
  } catch (error) {
    return { provider: LITELLM_PROVIDER, windows: [], error: safeError(error), fetchedAt };
  }
}

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { authCredential, loadAuthJson } from "../auth/auth.ts";
import { clampPercent, formatResetSeconds, formatResetTime, safeError } from "../shared/format.ts";
import { fetchJson } from "../shared/http.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import { kindForWindowMinutes } from "../shared/windows.ts";

/**
 * Label a rate-limit window by the duration it covers rather than by its
 * position in the payload: which window sits in `primary_window` varies by
 * plan, so a weekly-only account would otherwise report "5h" over a 7-day
 * budget. `reset_after_seconds` cannot stand in for this — it is time left
 * until the window resets, not the window's length. Falls back to the
 * positional label when the payload omits the duration.
 */
function windowLabel(seconds: unknown, fallback: string): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  if (seconds === 604800) return "Week";
  if (seconds === 2592000) return "Month";
  for (const [unit, suffix] of [[86400, "d"], [3600, "h"], [60, "m"]] as const) {
    if (seconds % unit === 0) return `${seconds / unit}${suffix}`;
  }
  return `${seconds}s`;
}

/** Label and nominal length of a window, from the duration it reports. */
function windowSpec(seconds: unknown, fallback: string): { label: string; windowMinutes?: number } {
  const label = windowLabel(seconds, fallback);
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return { label };
  return { label, windowMinutes: Math.round(seconds / 60) };
}

export async function fetchCodexUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  let token = options.apiKey || authCredential("openai-codex");
  let accountId = (loadAuthJson() as Record<string, any>)["openai-codex"]?.accountId;

  if (!token) {
    const codexPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
    try {
      const data = JSON.parse(readFileSync(codexPath, "utf-8"));
      token = data.OPENAI_API_KEY || data.tokens?.access_token;
      accountId ||= data.tokens?.account_id;
    } catch {
      // No Codex credential.
    }
  }

  if (!token) return { provider: "Codex", windows: [], error: "no-auth", fetchedAt: Date.now() };

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "User-Agent": "pi-agent",
      Accept: "application/json",
    };
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;

    const { data } = await fetchJson(
      "https://chatgpt.com/backend-api/wham/usage",
      { headers },
      options.timeoutMs ?? 10_000,
      options.fetchImpl ?? fetch,
    );
    const windows: QuotaWindow[] = [];

    const rateLimit = data.rate_limit ?? {};
    for (const [label, window] of [
      ["5h", rateLimit.primary_window],
      ["Week", rateLimit.secondary_window],
      ["Month", rateLimit.monthly_window ?? rateLimit.tertiary_window],
    ] as const) {
      if (!window) continue;
      const resetAt = typeof window.reset_at === "number" ? new Date(window.reset_at * 1000) : undefined;
      const usedPercent = Number(window.used_percent);
      if (!Number.isFinite(usedPercent)) continue;
      const spec = windowSpec(window.limit_window_seconds, label);
      const kind = kindForWindowMinutes(spec.windowMinutes);
      windows.push({
        label: spec.label,
        usedPercent: clampPercent(usedPercent),
        ...(spec.windowMinutes !== undefined ? { windowMinutes: spec.windowMinutes } : {}),
        ...(kind ? { kind } : {}),
        resetsIn: resetAt ? formatResetTime(resetAt) : formatResetSeconds(Number(window.reset_after_seconds)),
      });
    }

    return { provider: "Codex", windows, fetchedAt: Date.now() };
  } catch (error) {
    return { provider: "Codex", windows: [], error: safeError(error), fetchedAt: Date.now() };
  }
}

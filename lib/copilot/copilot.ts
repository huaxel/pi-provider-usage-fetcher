import { authCredential } from "../auth/auth.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { fetchJson } from "../shared/http.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";

/** `ai_credits`: token-based billing (AI Credits); `premium_requests`: legacy request billing. */
export type CopilotUnit = "ai_credits" | "premium_requests";

interface CopilotSnapshot {
  entitlement?: unknown;
  remaining?: unknown;
  quota_remaining?: unknown;
  percent_remaining?: unknown;
  credits_used?: unknown;
  unlimited?: unknown;
  token_based_billing?: unknown;
}

export interface CopilotInternalUser {
  copilot_plan?: unknown;
  quota_reset_date_utc?: unknown;
  quota_reset_date?: unknown;
  token_based_billing?: unknown;
  quota_snapshots?: {
    premium_interactions?: CopilotSnapshot | null;
    chat?: CopilotSnapshot | null;
  } | null;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resetOf(data: CopilotInternalUser): { resetsIn?: string; resetsAt?: string } {
  const raw = data.quota_reset_date_utc ?? data.quota_reset_date;
  if (typeof raw !== "string" || !raw.trim()) return {};
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return {};
  return { resetsIn: formatResetTime(date), resetsAt: date.toISOString() };
}

/**
 * Windows of a `copilot_internal/user` reply. Pure.
 *
 * Two billing models report through the same snapshot: legacy premium requests
 * and token-based AI Credits. A token-based account reports negative remaining
 * once usage goes over the entitlement, next to a provider-clamped percentage —
 * so the reported percentage wins when it is valid, and a percentage that is
 * present but invalid is dropped rather than replaced by a derived one.
 */
export function parseCopilotUsage(input: unknown): QuotaWindow[] {
  if (!input || typeof input !== "object") return [];
  const data = input as CopilotInternalUser;
  const windows: QuotaWindow[] = [];
  const reset = resetOf(data);

  const premium = data.quota_snapshots?.premium_interactions ?? undefined;
  const tokenBased = data.token_based_billing === true || premium?.token_based_billing === true;
  if (premium && premium.unlimited !== true) {
    const reported = finite(premium.percent_remaining);
    const validReported = reported !== undefined && reported >= 0 && reported <= 100 ? reported : undefined;
    const entitlement = finite(premium.entitlement);
    const remaining = finite(premium.quota_remaining ?? premium.remaining);

    let usedPercent: number | undefined;
    if (reported !== undefined) {
      usedPercent = validReported === undefined ? undefined : 100 - validReported;
    } else if (entitlement !== undefined && entitlement > 0 && remaining !== undefined && remaining >= 0 && remaining <= entitlement) {
      usedPercent = ((entitlement - remaining) / entitlement) * 100;
    }

    if (usedPercent !== undefined) {
      windows.push({
        label: tokenBased ? "AI credits" : "Premium",
        usedPercent: clampPercent(usedPercent),
        kind: "credits",
        ...reset,
      });
    }
  }

  const chat = data.quota_snapshots?.chat ?? undefined;
  if (chat && chat.unlimited !== true) {
    const reported = finite(chat.percent_remaining);
    const validReported = reported !== undefined && reported >= 0 && reported <= 100 ? reported : undefined;
    if (validReported !== undefined) {
      windows.push({ label: "Chat", usedPercent: clampPercent(100 - validReported), kind: "other", ...reset });
    }
  }

  return windows;
}

export async function fetchCopilotUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const token = options.apiKey || authCredential("github-copilot");
  if (!token) return { provider: "Copilot", windows: [], error: "no-auth", fetchedAt: Date.now() };

  try {
    const { data } = await fetchJson(
      "https://api.github.com/copilot_internal/user",
      {
        headers: {
          "Editor-Version": "vscode/1.96.2",
          "User-Agent": "GitHubCopilotChat/0.26.7",
          "X-Github-Api-Version": "2025-04-01",
          Accept: "application/json",
          Authorization: `token ${token}`,
        },
      },
      options.timeoutMs ?? 10_000,
      options.fetchImpl ?? fetch,
    );

    const windows = parseCopilotUsage(data);
    return { provider: "Copilot", windows, fetchedAt: Date.now() };
  } catch (error) {
    return { provider: "Copilot", windows: [], error: safeError(error), fetchedAt: Date.now() };
  }
}

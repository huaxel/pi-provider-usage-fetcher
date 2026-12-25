// Vercel AI Gateway usage via its REST credits endpoint.
//
// Pi's provider id is `vercel-ai-gateway`; the credential lives in Pi's
// auth.json, AI_GATEWAY_API_KEY, or a Vercel OIDC token. GET /v1/credits
// reports the team's credit balance plus the Token Pass grant and its 5-hour
// window, which is the allowance that actually stops requests (HTTP 402).

import type { QuotaCredits, QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import { authCredential, resolveAuthValue } from "../auth/auth.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";

export const VERCEL_GATEWAY_CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";
const WINDOW_MINUTES = 5 * 60;

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

/** Vercel sends money as decimal strings; accept numbers too. */
function amount(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resetFields(
  raw: unknown,
  windowMinutes?: number,
): Pick<QuotaWindow, "windowMinutes" | "resetsAt" | "resetsIn" | "kind"> {
  if (typeof raw !== "string") return {};
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return {};
  return {
    ...(windowMinutes ? { windowMinutes, kind: "other" as const } : { kind: "monthly" as const }),
    resetsAt: date.toISOString(),
    resetsIn: formatResetTime(date),
  };
}

function window(label: string, used: number, limit: number, rawReset: unknown, windowMinutes?: number): QuotaWindow | null {
  if (!(limit > 0) || !Number.isFinite(used)) return null;
  return {
    label,
    usedPercent: clampPercent((used / limit) * 100),
    ...resetFields(rawReset, windowMinutes),
  };
}

/** Parse GET /v1/credits into footer windows and an optional credit balance. */
export function parseVercelCredits(raw: unknown): { windows: QuotaWindow[]; credits?: QuotaCredits } {
  const object = asObject(raw);
  if (!object) return { windows: [] };

  const windows: QuotaWindow[] = [];
  const pass = asObject(object.token_pass);
  if (pass) {
    const granted = amount(pass.granted);
    const remaining = amount(pass.remaining);
    if (granted !== undefined && remaining !== undefined) {
      const month = window("Pass", Math.max(0, granted - remaining), granted, pass.resets_at);
      if (month) windows.push(month);
    }
    const liveWindow = asObject(pass.window);
    if (liveWindow) {
      const limit = amount(liveWindow.limit);
      const used = amount(liveWindow.used);
      if (limit !== undefined && used !== undefined) {
        const fiveHour = window("5h", used, limit, liveWindow.resets_at, WINDOW_MINUTES);
        if (fiveHour) windows.push(fiveHour);
      }
    }
  }

  const rawBalance = object.balance;
  const balanceText =
    typeof rawBalance === "string" && rawBalance.trim()
      ? rawBalance.trim()
      : typeof rawBalance === "number" && Number.isFinite(rawBalance)
        ? String(rawBalance)
        : undefined;
  const balance = amount(rawBalance);
  const credits: QuotaCredits | undefined =
    balanceText === undefined
      ? undefined
      : {
          balance: balanceText.startsWith("$") ? balanceText : `$${balanceText}`,
          hasCredits: (balance ?? 0) > 0,
        };

  return { windows, ...(credits ? { credits } : {}) };
}

/** Resolve the credential Pi already has for the gateway. */
export function resolveVercelGatewayKey(options: QuotaFetchOptions = {}): string | undefined {
  return (
    options.apiKey?.trim() ||
    resolveAuthValue(process.env.AI_GATEWAY_API_KEY) ||
    resolveAuthValue(process.env.VERCEL_OIDC_TOKEN) ||
    authCredential("vercel-ai-gateway")
  );
}

/** Fetch Vercel AI Gateway credits. Never throws. */
export async function fetchVercelGatewayUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const fetchedAt = Date.now();
  const key = resolveVercelGatewayKey(options);
  if (!key) {
    return { provider: "vercel-ai-gateway", windows: [], error: "no-auth", fetchedAt };
  }

  const { timeoutMs = 10_000, fetchImpl = fetch } = options;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(VERCEL_GATEWAY_CREDITS_URL, {
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 || response.status === 403) {
      return { provider: "vercel-ai-gateway", windows: [], error: "auth-expired", fetchedAt };
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const raw: unknown = await response.json();
    const { windows, credits } = parseVercelCredits(raw);
    return {
      provider: "vercel-ai-gateway",
      windows,
      ...(credits ? { credits } : {}),
      ...(windows.length === 0 && !credits ? { error: "invalid-response" } : {}),
      fetchedAt,
    };
  } catch (error) {
    return { provider: "vercel-ai-gateway", windows: [], error: safeError(error), fetchedAt };
  }
}

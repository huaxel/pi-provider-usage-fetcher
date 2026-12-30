// OpenDesign dashboard quota via its cookie-authenticated workspace API.
//
// The billing snapshot's `designPlanWindows` carries the 5h and 7d credit
// windows. Cookies come from the environment or quota-sessions.json under
// `opendesign`, matching the local pi extension.

import { resolveAuthValue } from "../auth/auth.ts";
import { envCookie } from "../auth/codexbar-config.ts";
import { loadQuotaSessions, quotaSessionCookie } from "../auth/web-sessions.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { readTextLimited } from "../shared/http.ts";
import { asObject, numericValue, parseDateString } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";

export const OPENDESIGN_PROVIDER = "opendesign";
export const OPENDESIGN_API_ORIGIN = "https://amr-api.open-design.ai/api";
export const OPENDESIGN_DEFAULT_TIMEOUT_MS = 10_000;

export interface FetchOpenDesignUsageOptions extends QuotaFetchOptions {
  /** Override the dashboard cookie for tests or callers. */
  authCookie?: string;
  /** Override the workspace id for tests or callers. */
  workspaceId?: string;
  now?: () => number;
}

export function resolveOpenDesignCookie(options: FetchOpenDesignUsageOptions = {}): string | undefined {
  if (options.authCookie?.trim()) return options.authCookie.trim();
  const env = envCookie("OPENDESIGN_SESSION_COOKIE") || envCookie("OPENDESIGN_QUOTA_COOKIE");
  if (env) return env;
  return quotaSessionCookie(OPENDESIGN_PROVIDER);
}

export function resolveOpenDesignWorkspaceId(options: FetchOpenDesignUsageOptions = {}): string | undefined {
  if (options.workspaceId?.trim()) return options.workspaceId.trim();
  const envId = process.env.OPENDESIGN_WORKSPACE_ID?.trim();
  if (envId) return envId;
  const entry = loadQuotaSessions()[OPENDESIGN_PROVIDER];
  if (entry && typeof entry === "object") {
    const value = resolveAuthValue((entry as Record<string, unknown>).workspaceId);
    if (value?.trim()) return value.trim();
  }
  return undefined;
}

/** Convert a workspace billing snapshot to normalized quota windows. Pure. */
export function parseOpenDesignDashboard(
  raw: unknown,
  fetchedAt: number = Date.now(),
): QuotaSnapshot {
  const body = asObject(raw);
  const items = Array.isArray(body?.designPlanWindows) ? body.designPlanWindows : [];
  const windows: QuotaWindow[] = [];
  for (const entry of items) {
    const item = asObject(entry);
    if (!item) continue;
    const kind = item.kind;
    if (kind !== "5h" && kind !== "7d") continue;
    const limit = numericValue(item.limitCredits);
    const remaining = numericValue(item.remainingCredits);
    if (limit === undefined || limit <= 0 || remaining === undefined) continue;
    const resetDate = parseDateString(item.resetsAt);
    const weekly = kind === "7d";
    windows.push({
      label: weekly ? "Week" : "5h",
      usedPercent: clampPercent(((limit - remaining) / limit) * 100),
      windowMinutes: weekly ? 7 * 24 * 60 : 5 * 60,
      kind: weekly ? "weekly" : "session",
      ...(resetDate
        ? { resetsAt: resetDate.toISOString(), resetsIn: formatResetTime(resetDate) }
        : {}),
    });
  }
  if (windows.length === 0) {
    return { provider: OPENDESIGN_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  return { provider: OPENDESIGN_PROVIDER, windows, fetchedAt };
}

async function fetchJsonResponse(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; raw: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    const text = await readTextLimited(response);
    let raw: unknown;
    try {
      raw = text.trim() ? JSON.parse(text) : undefined;
    } catch {
      raw = undefined;
    }
    return { response, raw };
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch OpenDesign dashboard quota. Never throws. */
export async function fetchOpenDesignUsage(
  options: FetchOpenDesignUsageOptions = {},
): Promise<QuotaSnapshot> {
  const fetchedAt = options.now?.() ?? Date.now();
  const cookie = resolveOpenDesignCookie(options);
  if (!cookie) {
    return { provider: OPENDESIGN_PROVIDER, windows: [], error: "no-auth", fetchedAt };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? OPENDESIGN_DEFAULT_TIMEOUT_MS;

  try {
    let workspaceId = resolveOpenDesignWorkspaceId(options);
    if (!workspaceId) {
      const { response, raw } = await fetchJsonResponse(
        fetchImpl,
        `${OPENDESIGN_API_ORIGIN}/v1/workspaces/current`,
        { headers: { accept: "application/json", cookie } },
        timeoutMs,
      );
      if (response.status === 401 || response.status === 403) {
        return { provider: OPENDESIGN_PROVIDER, windows: [], error: "auth-expired", fetchedAt };
      }
      if (!response.ok) {
        return { provider: OPENDESIGN_PROVIDER, windows: [], error: `HTTP ${response.status}`, fetchedAt };
      }
      const data = asObject(raw);
      const resolved = data?.workspaceId ?? data?.activeWorkspaceId;
      if (typeof resolved !== "string" || !resolved.trim()) {
        return { provider: OPENDESIGN_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
      }
      workspaceId = resolved.trim();
    }

    const { response, raw } = await fetchJsonResponse(
      fetchImpl,
      `${OPENDESIGN_API_ORIGIN}/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/snapshot`,
      {
        headers: {
          accept: "application/json",
          cookie,
          "x-vela-workspace-id": workspaceId,
        },
      },
      timeoutMs,
    );
    if (response.status === 401 || response.status === 403) {
      return { provider: OPENDESIGN_PROVIDER, windows: [], error: "auth-expired", fetchedAt };
    }
    if (!response.ok) {
      return { provider: OPENDESIGN_PROVIDER, windows: [], error: `HTTP ${response.status}`, fetchedAt };
    }
    return parseOpenDesignDashboard(raw, fetchedAt);
  } catch (error) {
    return { provider: OPENDESIGN_PROVIDER, windows: [], error: safeError(error), fetchedAt };
  }
}

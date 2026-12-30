import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { kindForWindowMinutes } from "../shared/windows.ts";
import { numericValue, parseDateString } from "../shared/parse.ts";
import { authProviderBlock, loadAuthJson, resolveAuthValue } from "../auth/auth.ts";
import { codexBarProviderCookie, envCookie } from "../auth/codexbar-config.ts";
import { quotaSessionCookie } from "../auth/web-sessions.ts";

const COMMAND_CODE_ORIGIN = "https://commandcode.ai";
const COMMAND_CODE_API = "https://api.commandcode.ai";
const COMMAND_CODE_SESSION_NAMES = [
  "__Secure-commandcode_prod_.session_token",
  "commandcode_prod_.session_token",
  "__Host-commandcode_prod_.session_token",
  "__Host-better-auth.session_token",
  "__Secure-better-auth.session_token",
  "better-auth.session_token",
];

const COMMAND_CODE_PLANS: Record<string, number> = {
  "individual-go": 10,
  "individual-goat": 70,
  "individual-pro": 30,
  "individual-max": 150,
  "individual-ultra": 300,
};

function parseDate(value: unknown): Date | undefined {
  const numeric = numericValue(value);
  if (numeric !== undefined && numeric > 0) {
    const seconds = numeric > 10_000_000_000 ? numeric / 1000 : numeric;
    const date = new Date(seconds * 1000);
    return Number.isFinite(date.getTime()) ? date : undefined;
  }
  return parseDateString(value);
}

function extractSessionCookie(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (!trimmed.includes("=") && !trimmed.includes(";")) {
    return `__Secure-better-auth.session_token=${trimmed}`;
  }

  const pairs: Array<{ name: string; value: string }> = [];
  for (const chunk of trimmed.split(";")) {
    const part = chunk.trim();
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && value) pairs.push({ name, value });
  }

  const byLower = new Map(pairs.map((pair) => [pair.name.toLowerCase(), pair]));
  for (const expected of COMMAND_CODE_SESSION_NAMES) {
    const match = byLower.get(expected.toLowerCase());
    if (match) return `${match.name}=${match.value}`;
  }

  return trimmed;
}

export function resolveCommandCodeCookieHeader(): string | undefined {
  const session = quotaSessionCookie("commandcode");
  if (session) return extractSessionCookie(session);

  const env = envCookie("COMMANDCODE_COOKIE");
  if (env) return extractSessionCookie(env);

  const auth = loadAuthJson();
  const entry = authProviderBlock(auth, "commandcode");
  if (entry) {
    const cookie = resolveAuthValue(entry.cookie);
    if (cookie) return extractSessionCookie(cookie);
  }

  const codexBar = codexBarProviderCookie("commandcode");
  if (codexBar) return extractSessionCookie(codexBar);

  return undefined;
}

export function resolveCommandCodeBearerToken(explicit?: string): string | undefined {
  const explicitToken = explicit?.trim();
  if (explicitToken) return explicitToken;
  for (const envName of ["COMMAND_CODE_API_KEY", "COMMANDCODE_API_KEY"]) {
    const fromEnv = process.env[envName]?.trim();
    if (fromEnv) return fromEnv;
  }

  const auth = loadAuthJson();
  for (const providerId of ["commandcode", "command-code"]) {
    const entry = auth[providerId];
    if (typeof entry === "string") {
      const value = resolveAuthValue(entry);
      if (value) return value;
      continue;
    }
    const block = authProviderBlock(auth, providerId);
    if (!block) continue;
    for (const field of ["access", "key", "token"]) {
      const value = resolveAuthValue(block[field]);
      if (value) return value;
    }
  }

  try {
    const path = join(homedir(), ".commandcode", "auth.json");
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      const apiKey = parsed.apiKey;
      if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
    }
  } catch {
    // Missing or malformed file: fall through to the cookie path.
  }
  return undefined;
}

function rateWindowFromLimit(
  limit: Record<string, unknown> | undefined,
  label: string,
  windowMinutes: number,
): QuotaWindow | undefined {
  if (!limit) return undefined;
  const cap = numericValue(limit.cap);
  if (cap === undefined || cap <= 0) return undefined;
  const used = numericValue(limit.used) ?? 0;
  const resetAt = parseDate(limit.resetAt);
  const resetsAt = resetAt ? resetAt.toISOString() : null;
  const kind = kindForWindowMinutes(windowMinutes);
  return {
    label,
    usedPercent: clampPercent((used / cap) * 100),
    windowMinutes,
    ...(kind ? { kind } : {}),
    resetsIn: resetAt ? formatResetTime(resetAt) : undefined,
    resetsAt,
    resetDescription: resetAt ? formatResetTime(resetAt) : undefined,
  };
}

export function parseCommandCodeCredits(data: any): {
  monthlyRemaining: number;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
} {
  const credits = data?.credits ?? {};
  const windowLimits = data?.windowLimits ?? credits?.windowLimits;
  return {
    monthlyRemaining: numericValue(credits.monthlyCredits) ?? 0,
    fiveHour: rateWindowFromLimit(windowLimits?.fiveHour, "5h", 5 * 60),
    weekly: rateWindowFromLimit(windowLimits?.weekly, "Week", 7 * 24 * 60),
  };
}

export function parseCommandCodeSubscription(data: any): {
  planId?: string;
  periodEnd?: Date;
} {
  if (data?.success !== true) return {};
  if (data?.data == null) return {};
  const planId = typeof data.data.planId === "string" ? data.data.planId.toLowerCase() : undefined;
  return {
    planId,
    periodEnd: parseDate(data.data.currentPeriodEnd),
  };
}

export function buildCommandCodeWindows(
  credits: ReturnType<typeof parseCommandCodeCredits>,
  subscription: ReturnType<typeof parseCommandCodeSubscription>,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  if (credits.fiveHour) windows.push(credits.fiveHour);
  if (credits.weekly) windows.push(credits.weekly);

  const monthlyTotal = subscription.planId
    ? COMMAND_CODE_PLANS[subscription.planId]
    : undefined;
  const periodEnd = subscription.periodEnd;
  const resetsIn = periodEnd ? formatResetTime(periodEnd) : undefined;
  const resetsAt = periodEnd ? periodEnd.toISOString() : null;
  const resetDescription = periodEnd ? formatResetTime(periodEnd) : undefined;

  if (monthlyTotal && monthlyTotal > 0) {
    const used = Math.max(0, Math.min(monthlyTotal, monthlyTotal - credits.monthlyRemaining));
    windows.push({
      label: "Month",
      usedPercent: clampPercent((used / monthlyTotal) * 100),
      windowMinutes: 30 * 24 * 60,
      kind: "monthly",
      resetsIn,
      resetsAt,
      resetDescription,
    });
  }
  // Unknown plan total: remaining credits do not imply 0% used, so no Month window.

  return windows;
}

async function fetchCommandCodeJson(
  path: string,
  cookieHeader: string,
  options: QuotaFetchOptions = {},
): Promise<any> {
  const { timeoutMs = 10_000, fetchImpl = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${COMMAND_CODE_API}${path}`, {
      headers: {
        Accept: "application/json, text/plain, */*",
        Cookie: cookieHeader,
        Origin: COMMAND_CODE_ORIGIN,
        Referer: `${COMMAND_CODE_ORIGIN}/`,
        "User-Agent": "pi-provider-usage",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error("HTTP 401");
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCommandCodeAlphaJson(
  path: string,
  token: string,
  options: QuotaFetchOptions = {},
): Promise<any> {
  const { timeoutMs = 10_000, fetchImpl = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${COMMAND_CODE_API}${path}`, {
      headers: {
        Accept: "application/json, text/plain, */*",
        Authorization: `Bearer ${token}`,
        "User-Agent": "pi-provider-usage",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCommandCodeUsageWithBearer(
  token: string,
  options: QuotaFetchOptions = {},
): Promise<QuotaSnapshot> {
  let orgId = "";
  try {
    const whoami = await fetchCommandCodeAlphaJson("/alpha/whoami", token, options);
    if (typeof whoami?.org?.id === "string") orgId = whoami.org.id;
  } catch {
    // Personal accounts return org: null; credits still work without orgId.
  }
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";

  const creditsData = await fetchCommandCodeAlphaJson(`/alpha/billing/credits${qs}`, token, options);
  const credits = parseCommandCodeCredits(creditsData);
  const windows = buildCommandCodeWindows(credits, {}).filter((w) => w.label !== "Month");

  let spent = 0;
  try {
    const summary = await fetchCommandCodeAlphaJson(`/alpha/usage/summary${qs}`, token, options);
    spent = numericValue(summary?.totalCost) ?? 0;
  } catch {
    // Monthly percent is optional; 5h/weekly windows still render.
  }
  const rawCredits = creditsData?.credits ?? {};
  const remaining =
    (numericValue(rawCredits.monthlyCredits) ?? 0) +
    (numericValue(rawCredits.purchasedCredits) ?? 0) +
    (numericValue(rawCredits.freeCredits) ?? 0);
  const total = remaining + spent;
  if (total > 0 && spent >= 0) {
    const monthlyResetAt = parseDate(rawCredits.monthlyResetAt);
    windows.push({
      label: "Month",
      usedPercent: clampPercent((spent / total) * 100),
      windowMinutes: 30 * 24 * 60,
      kind: "monthly",
      resetsIn: monthlyResetAt ? formatResetTime(monthlyResetAt) : undefined,
      resetsAt: monthlyResetAt ? monthlyResetAt.toISOString() : null,
      resetDescription: monthlyResetAt ? formatResetTime(monthlyResetAt) : undefined,
    });
  }

  return { provider: "CommandCode", windows, fetchedAt: Date.now() };
}

export async function fetchCommandCodeUsage(
  options: QuotaFetchOptions = {},
): Promise<QuotaSnapshot> {
  const bearerToken = resolveCommandCodeBearerToken(options.apiKey);
  let bearerError: unknown;
  let bearerEmpty = false;
  if (bearerToken) {
    try {
      const snapshot = await fetchCommandCodeUsageWithBearer(bearerToken, options);
      if (snapshot.windows.length > 0) return snapshot;
      // The call succeeded but exposed no windows; do not call that an auth failure.
      bearerEmpty = true;
    } catch (error) {
      bearerError = error;
    }
  }

  const cookieHeader = resolveCommandCodeCookieHeader();
  if (!cookieHeader) {
    return {
      provider: "CommandCode",
      windows: [],
      error: bearerEmpty
        ? "invalid-response"
        : bearerToken
          ? safeError(bearerError)
          : "no-auth",
      fetchedAt: Date.now(),
    };
  }

  try {
    const creditsData = await fetchCommandCodeJson("/internal/billing/credits", cookieHeader, options);
    const credits = parseCommandCodeCredits(creditsData);

    let subscription: ReturnType<typeof parseCommandCodeSubscription> = {};
    try {
      const subscriptionData = await fetchCommandCodeJson(
        "/internal/billing/subscriptions",
        cookieHeader,
        options,
      );
      subscription = parseCommandCodeSubscription(subscriptionData);
    } catch {
      // Subscription enrichment is optional; credits windows still render.
    }

    const windows = buildCommandCodeWindows(credits, subscription);
    return { provider: "CommandCode", windows, fetchedAt: Date.now() };
  } catch (error) {
    return { provider: "CommandCode", windows: [], error: safeError(error), fetchedAt: Date.now() };
  }
}

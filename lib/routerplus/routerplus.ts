// RouterPlus usage: prepaid balance/spend, monthly pass usage, and live rate
// limit headroom. Ported from the local pi extension so the shared package can
// meter RouterPlus without runtime patching.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { clampPercent, safeError } from "../shared/format.ts";
import { readTextLimited } from "../shared/http.ts";
import { asObject, finiteNumber, type JsonObject } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow, QuotaWindowKind } from "../shared/quota-types.ts";

export const ROUTERPLUS_PROVIDER = "routerplus";
export const ROUTERPLUS_DEFAULT_BASE_URL = "https://api.routerplus.com/v1";
export const ROUTERPLUS_CONSOLE_PASS_URL = "https://app.routerplus.com/console/pass";
export const ROUTERPLUS_ACTIVITY_URL = "https://api.routerplus.com/v1/activity";
export const ROUTERPLUS_PASS_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const ROUTERPLUS_PASS_PRICES = { input: 0.3, cachedInput: 0.006, output: 1.2 } as const;

export type RouterPlusWindowKind = QuotaWindowKind;
export type RouterPlusQuotaWindow = QuotaWindow;
export type RouterPlusQuotaSnapshot = QuotaSnapshot;

export interface PassPlan {
  id: "pass" | "plus" | "max";
  name: string;
  allowanceUsd: number;
  rpm: number;
  tpm: number;
}

export const PASS_PLANS: readonly PassPlan[] = [
  { id: "pass", name: "Pass", allowanceUsd: 125, rpm: 60, tpm: 6_000_000 },
  { id: "plus", name: "Pass Plus", allowanceUsd: 260, rpm: 120, tpm: 12_000_000 },
  { id: "max", name: "Pass Max", allowanceUsd: 1500, rpm: 300, tpm: 30_000_000 },
];

export interface RouterPlusHeaderState {
  remainingRpm?: number;
  remainingTpm?: number;
  observedAt: number;
}

/** Current monthly pass cycle: RouterPlus bills from the day the pass started. */
export interface RouterPlusPassPeriod {
  startMs: number;
  endMs: number;
  /** Renewal day-of-month the period came from, when known. */
  renewalDay?: number;
}

export interface RouterPlusPassUsage {
  planName: string;
  usedUsd: number;
  allowanceUsd: number;
  /** Credit the console says the cycle carried in, already part of the allowance. */
  carriedOverUsd?: number;
  /** Renewal day-of-month the console prints, e.g. 1 for "Renews February 1". */
  renewalDay?: number;
  renews?: string;
  period?: RouterPlusPassPeriod;
}

export interface RouterPlusPassConfig {
  renewalDay?: number;
  allowanceUsd?: number;
  planName?: string;
}

export interface RouterPlusUsageOptions extends QuotaFetchOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  agentDir?: string;
  sessionFile?: string;
}

export interface ParseRouterPlusUsageOptions {
  env?: NodeJS.ProcessEnv;
  observed?: { maxRpm: number; maxTpm: number };
  headers?: RouterPlusHeaderState;
  passPage?: RouterPlusPassUsage;
  /** Billing cycle the pass spend was measured over; gives the pass window its timing. */
  passPeriod?: RouterPlusPassPeriod;
}

let lastHeaders: RouterPlusHeaderState | undefined;
let maxRemainingRpm = 0;
let maxRemainingTpm = 0;

function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function headerNumber(headers: Record<string, string> | undefined, name: string): number | undefined {
  const raw = headerValue(headers, name);
  if (raw === undefined) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Record RouterPlus rate-limit headers from a provider response. */
export function recordRouterPlusHeaders(
  headers: Record<string, string> | undefined,
  now: number = Date.now(),
): void {
  if (!headers) return;
  const provider = headerValue(headers, "x-tm-provider");
  if (provider && provider.trim().toLowerCase() !== ROUTERPLUS_PROVIDER) return;
  const remainingRpm = headerNumber(headers, "x-tm-remaining-rpm");
  const remainingTpm = headerNumber(headers, "x-tm-remaining-tpm");
  if (remainingRpm === undefined && remainingTpm === undefined) return;
  lastHeaders = { remainingRpm, remainingTpm, observedAt: now };
  if (remainingRpm !== undefined) maxRemainingRpm = Math.max(maxRemainingRpm, remainingRpm);
  if (remainingTpm !== undefined) maxRemainingTpm = Math.max(maxRemainingTpm, remainingTpm);
}

/** Test support: forget headers observed in this process. */
export function resetRouterPlusUsageState(): void {
  lastHeaders = undefined;
  maxRemainingRpm = 0;
  maxRemainingTpm = 0;
}

export function routerPlusHeaderState(): {
  last?: RouterPlusHeaderState;
  maxRpm: number;
  maxTpm: number;
} {
  return { last: lastHeaders, maxRpm: maxRemainingRpm, maxTpm: maxRemainingTpm };
}

/** The pass plan, from an explicit override or the highest remaining values seen. */
export function inferPassPlan(
  env: NodeJS.ProcessEnv = process.env,
  observed: { maxRpm: number; maxTpm: number } = { maxRpm: 0, maxTpm: 0 },
): PassPlan {
  const override = env.ROUTERPLUS_PASS_PLAN?.trim().toLowerCase();
  let plan: PassPlan | undefined;
  if (override) {
    plan = PASS_PLANS.find(
      (candidate) => candidate.id === override || candidate.name.toLowerCase() === override,
    );
  }
  if (!plan) {
    if (observed.maxRpm > 120 || observed.maxTpm > 12_000_000) plan = PASS_PLANS[2];
    else if (observed.maxRpm > 60 || observed.maxTpm > 6_000_000) plan = PASS_PLANS[1];
    else plan = PASS_PLANS[0];
  }
  const allowance = Number(env.ROUTERPLUS_PASS_ALLOWANCE_USD);
  if (Number.isFinite(allowance) && allowance > 0) {
    return { ...plan!, allowanceUsd: allowance };
  }
  return plan!;
}

/** RouterPlus inference key from the environment or pi's auth store. */
export function resolveRouterPlusKey(
  env: NodeJS.ProcessEnv = process.env,
  agentDir: string = defaultAgentDir(env),
): string | undefined {
  const envKey = env.ROUTERPLUS_API_KEY?.trim();
  if (envKey) return envKey;
  try {
    const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
    const entry = auth?.routerplus;
    if (typeof entry === "string") return entry.trim() || undefined;
    if (entry && typeof entry === "object") {
      for (const field of ["key", "apiKey", "token", "access"]) {
        const value = (entry as Record<string, unknown>)[field];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  } catch {
    // Missing or malformed auth is an unavailable bar, not a crash.
  }
  return undefined;
}

function defaultSessionFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".config", "routerplus", "session.json");
}

/** RouterPlus console session cookie from env, a session file, or quota-sessions.json. */
export function resolveRouterPlusSessionCookie(
  env: NodeJS.ProcessEnv = process.env,
  agentDir: string = defaultAgentDir(env),
  sessionFile?: string,
): string | undefined {
  const envCookie = env.ROUTERPLUS_SESSION_COOKIE?.trim();
  if (envCookie) return envCookie;
  const candidates = [
    sessionFile?.trim(),
    env.ROUTERPLUS_SESSION_FILE?.trim(),
    defaultSessionFile(env),
  ].filter((value): value is string => Boolean(value));
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, "utf8").trim();
      if (!raw) continue;
      if (!raw.startsWith("{")) return raw;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const cookie = typeof parsed.cookie === "string" ? parsed.cookie.trim() : "";
      if (cookie) return cookie;
      const routerplus = parsed.routerplus;
      if (typeof routerplus === "string" && routerplus.trim()) return routerplus.trim();
      if (routerplus && typeof routerplus === "object") {
        const nested = (routerplus as Record<string, unknown>).cookie;
        if (typeof nested === "string" && nested.trim()) return nested.trim();
      }
    } catch {
      // Try the next candidate.
    }
  }
  try {
    const shared = JSON.parse(readFileSync(join(agentDir, "quota-sessions.json"), "utf8")) as Record<string, unknown>;
    const entry = shared.routerplus;
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry === "object") {
      const cookie = (entry as Record<string, unknown>).cookie;
      if (typeof cookie === "string" && cookie.trim()) return cookie.trim();
    }
  } catch {
    // No shared session file is fine.
  }
  return undefined;
}

/** RouterPlus management key from env, a key file, or auth.json. */
export function resolveRouterPlusManagementKey(
  env: NodeJS.ProcessEnv = process.env,
  agentDir: string = defaultAgentDir(env),
): string | undefined {
  const envKey = env.ROUTERPLUS_MANAGEMENT_KEY?.trim();
  if (envKey) return envKey;
  const home = env.HOME?.trim() || homedir();
  const candidates = [
    env.ROUTERPLUS_MANAGEMENT_KEY_FILE?.trim(),
    join(home, ".config", "routerplus", "management-key"),
  ].filter((value): value is string => Boolean(value));
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, "utf8").trim();
      if (raw) return raw;
    } catch {
      // Try the next candidate.
    }
  }
  try {
    const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
    const entry = auth["routerplus-management"];
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry === "object") {
      for (const field of ["key", "apiKey", "token"]) {
        const value = (entry as Record<string, unknown>)[field];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  } catch {
    // No management key is fine; the console cookie or recent attempts remain.
  }
  return undefined;
}

/** Pass period and allowance settings from ~/.config/routerplus/pass.json or env. */
export function resolveRouterPlusPassConfig(env: NodeJS.ProcessEnv = process.env): RouterPlusPassConfig {
  const home = env.HOME?.trim() || homedir();
  const path = env.ROUTERPLUS_PASS_CONFIG_FILE?.trim() || join(home, ".config", "routerplus", "pass.json");
  let config: RouterPlusPassConfig = {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const renewalDay = Number(parsed.renewalDay);
    const allowanceUsd = Number(parsed.allowanceUsd);
    const planName = typeof parsed.planName === "string" ? parsed.planName.trim() : undefined;
    config = {
      ...(Number.isInteger(renewalDay) && renewalDay >= 1 && renewalDay <= 31 ? { renewalDay } : {}),
      ...(Number.isFinite(allowanceUsd) && allowanceUsd > 0 ? { allowanceUsd } : {}),
      ...(planName ? { planName } : {}),
    };
  } catch {
    // Missing config falls back to the inferred plan and calendar month.
  }
  const envRenewalDay = Number(env.ROUTERPLUS_PASS_RENEWAL_DAY);
  if (Number.isInteger(envRenewalDay) && envRenewalDay >= 1 && envRenewalDay <= 31) {
    config.renewalDay = envRenewalDay;
  }
  const envAllowance = Number(env.ROUTERPLUS_PASS_ALLOWANCE_USD);
  if (Number.isFinite(envAllowance) && envAllowance > 0) {
    config.allowanceUsd = envAllowance;
  }
  const envPlan = env.ROUTERPLUS_PASS_PLAN?.trim();
  if (envPlan) config.planName = envPlan;
  return config;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** Start of the current monthly pass period, from the renewal day. */
export function passPeriodStart(nowMs: number, renewalDay?: number): Date {
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  if (!renewalDay || renewalDay < 1 || renewalDay > 31) {
    return new Date(Date.UTC(year, month, 1));
  }
  const currentDay = Math.min(renewalDay, daysInMonth(year, month));
  if (day >= currentDay) return new Date(Date.UTC(year, month, currentDay));
  const prevYear = month === 0 ? year - 1 : year;
  const prevMonth = month === 0 ? 11 : month - 1;
  return new Date(
    Date.UTC(prevYear, prevMonth, Math.min(renewalDay, daysInMonth(prevYear, prevMonth))),
  );
}

/** Next renewal date after now, from the renewal day. */
export function nextRenewalDate(nowMs: number, renewalDay?: number): Date | undefined {
  if (!renewalDay || renewalDay < 1 || renewalDay > 31) return undefined;
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const currentDay = Math.min(renewalDay, daysInMonth(year, month));
  if (day < currentDay) return new Date(Date.UTC(year, month, currentDay));
  const nextMonth = month === 11 ? 0 : month + 1;
  const nextYear = month === 11 ? year + 1 : year;
  return new Date(
    Date.UTC(nextYear, nextMonth, Math.min(renewalDay, daysInMonth(nextYear, nextMonth))),
  );
}

/**
 * The current pass cycle. The console reports a monthly pass ("Renews
 * February 1"), so the cycle is the calendar month; `renewalDay` exists for
 * accounts whose renewal lands on another day.
 */
export function passPeriodFor(nowMs: number, renewalDay?: number): RouterPlusPassPeriod {
  const start = passPeriodStart(nowMs, renewalDay);
  const end =
    nextRenewalDate(nowMs, renewalDay) ??
    new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate()));
  return { startMs: start.getTime(), endMs: end.getTime(), ...(renewalDay ? { renewalDay } : {}) };
}

/** Countdown such as "30d1h", measured from the snapshot's fetch time. */
function formatCountdown(fromMs: number, toMs: number): string {
  const diffMins = Math.floor(Math.max(0, toMs - fromMs) / 60_000);
  if (diffMins <= 0) return "now";
  if (diffMins < 60) return `${diffMins}m`;
  const hours = Math.floor(diffMins / 60);
  if (hours < 24) {
    const mins = diffMins % 60;
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem > 0 ? `${days}d${rem}h` : `${days}d`;
}

/** Money as the console prints it: "$9.96", "$1,741.27", "$312". */
function formatUsd(value: number): string {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.replace(
    /\.00$/,
    "",
  );
}

function formatRenewalDate(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/** Console money such as "$1,741.27" or "$312". */
function parseConsoleUsd(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

/** Day-of-month from a console renewal label such as "February 1 for $50". */
function renewalDayFromLabel(label: string): number | undefined {
  const match = label.match(/([A-Za-z]+)\s+(\d{1,2})(?!\d)/);
  if (!match) return undefined;
  if (MONTH_NAMES.indexOf(match[1]!.toLowerCase()) < 0) return undefined;
  const day = Number(match[2]);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : undefined;
}

/** Parse the server-rendered /console/pass page into the exact pass usage. */
export function parseRouterPlusPassPage(html: string): RouterPlusPassUsage | undefined {
  if (!html || /data-auth="out"/.test(html)) return undefined;
  // Used and allowance both carry thousands separators once they pass $999, so
  // the numbers must be read with commas rather than as bare decimals.
  const used = html.match(
    /<h2>([^<]+)<\/h2>\s*<div class="ps-used">\s*\$([0-9.,]+)\s*<small>of \$([0-9.,]+) used<\/small>/,
  );
  if (!used) return undefined;
  const planName = used[1]!.trim().replace(/^RouterPlus\s+/i, "");
  const usedUsd = parseConsoleUsd(used[2]);
  const allowanceUsd = parseConsoleUsd(used[3]);
  if (usedUsd === undefined || allowanceUsd === undefined || allowanceUsd <= 0) return undefined;
  const facts = html.match(/<div class="ps-facts">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const carriedOverUsd = parseConsoleUsd(facts.match(/Includes \$([0-9.,]+) carried over/)?.[1]);
  const renews = facts.match(/<span>Renews ([^<]+)<\/span>/)?.[1].trim();
  const renewalDay = renews ? renewalDayFromLabel(renews) : undefined;
  return {
    planName,
    usedUsd,
    allowanceUsd,
    ...(carriedOverUsd !== undefined ? { carriedOverUsd } : {}),
    ...(renewalDay !== undefined ? { renewalDay } : {}),
    ...(renews ? { renews } : {}),
  };
}

function passPlanByName(name: string): PassPlan | undefined {
  const normalized = name.trim().toLowerCase();
  return PASS_PLANS.find(
    (plan) => plan.name.toLowerCase() === normalized || plan.id === normalized,
  );
}

function hasPassAttempts(raw: unknown): boolean {
  const body = asObject(raw);
  const attempts = Array.isArray(body?.recent_attempts) ? body.recent_attempts : [];
  return attempts.some((entry) => {
    const attempt = asObject(entry);
    return attempt !== undefined && isPassAttempt(attempt);
  });
}

function isPassAttempt(attempt: JsonObject): boolean {
  if (attempt.billing_source !== "house") return false;
  const cost = finiteNumber(attempt.cost_usd);
  const inference = finiteNumber(attempt.inference_cost_usd);
  return (cost === undefined || cost === 0) && inference !== undefined && inference > 0;
}

/** Turn GET /v1/usage into a normalized quota snapshot. Pure. */
export function parseRouterPlusUsage(
  raw: unknown,
  fetchedAt: number = Date.now(),
  options: ParseRouterPlusUsageOptions = {},
): QuotaSnapshot {
  const body = asObject(raw);
  if (!body) {
    return { provider: ROUTERPLUS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  const env = options.env ?? process.env;
  const observed = options.observed ?? { maxRpm: maxRemainingRpm, maxTpm: maxRemainingTpm };
  const headers = options.headers ?? lastHeaders;
  const balance = finiteNumber(body.balance_usd);
  const credited = finiteNumber(body.credited_usd);
  const spent = finiteNumber(body.spent_usd);
  const attempts = Array.isArray(body.recent_attempts)
    ? body.recent_attempts.map(asObject).filter((entry): entry is JsonObject => entry !== undefined)
    : [];
  const passAttempts = attempts.filter(isPassAttempt);

  if (passAttempts.length > 0) {
    const now = new Date(fetchedAt);
    const period = options.passPeriod;
    // Spend must be measured over the same cycle the window reports, otherwise
    // the percentage and the pace below describe different spans.
    const periodStart = period?.startMs ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const recentPassSpent = passAttempts.reduce((sum, attempt) => {
      const at = typeof attempt.at === "string" ? Date.parse(attempt.at) : Number.NaN;
      if (!Number.isFinite(at) || at < periodStart) return sum;
      return sum + (finiteNumber(attempt.inference_cost_usd) ?? 0);
    }, 0);
    const inferred = inferPassPlan(env, observed);
    const passPage = options.passPage;
    const planName = passPage?.planName ?? inferred.name;
    const allowanceUsd = passPage?.allowanceUsd ?? inferred.allowanceUsd;
    const passSpent = passPage?.usedUsd ?? recentPassSpent;
    const ratePlan = (passPage ? passPlanByName(passPage.planName) : undefined) ?? inferred;
    const periodMs = period ? period.endMs - period.startMs : 0;
    const windows: QuotaWindow[] = [
      {
        label: `Pass $${passSpent.toFixed(2)}`,
        usedPercent: clampPercent((passSpent / allowanceUsd) * 100),
        kind: "monthly",
        // Without cycle timing the pass reads as "unknown pace", which quota
        // policy ranks below any provider it can pace — for a prepaid pass that
        // is the wrong default.
        ...(period && periodMs > 0
          ? {
              windowMinutes: Math.round(periodMs / 60_000),
              cycleMs: periodMs,
              resetsAt: new Date(period.endMs).toISOString(),
              resetsIn: formatCountdown(fetchedAt, period.endMs),
            }
          : {}),
      },
    ];
    if (headers?.remainingRpm !== undefined) {
      windows.push({
        label: "RPM",
        usedPercent: clampPercent(100 - (headers.remainingRpm / ratePlan.rpm) * 100),
        kind: "other",
        windowMinutes: 1,
      });
    }
    if (headers?.remainingTpm !== undefined) {
      windows.push({
        label: "TPM",
        usedPercent: clampPercent(100 - (headers.remainingTpm / ratePlan.tpm) * 100),
        kind: "other",
        windowMinutes: 1,
      });
    }
    const plan = passPage
      ? `${planName} · ${formatUsd(passSpent)} of ${formatUsd(allowanceUsd)}${passPage.renews ? ` · renews ${passPage.renews}` : ""}`
      : `${planName} · ${formatUsd(passSpent)} of ${formatUsd(allowanceUsd)} (recent ${attempts.length})`;
    return { provider: ROUTERPLUS_PROVIDER, windows, plan, fetchedAt };
  }

  if (credited !== undefined && spent !== undefined && (credited > 0 || spent > 0)) {
    const total = credited > 0 ? credited : spent + (balance ?? 0);
    return {
      provider: ROUTERPLUS_PROVIDER,
      windows: [
        {
          label: "Credit",
          usedPercent: clampPercent(total > 0 ? (spent / total) * 100 : 0),
          kind: "credits",
        },
      ],
      ...(balance !== undefined ? { credits: { balance: balance.toFixed(2) } } : {}),
      plan: "Credit",
      fetchedAt,
    };
  }

  if (balance !== undefined) {
    return {
      provider: ROUTERPLUS_PROVIDER,
      windows: [{ label: "Credit", usedPercent: 0, kind: "credits" }],
      credits: { balance: balance.toFixed(2) },
      plan: "Credit",
      fetchedAt,
    };
  }

  return { provider: ROUTERPLUS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
}

async function requestText(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    const text = await readTextLimited(response);
    return { response, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pass tier from GET /v1/key. The key carries the plan's rate limit (for
 * example 300 rpm on Pass Max), which is the only tier signal available before
 * a provider response header has been observed.
 */
export async function fetchRouterPlusKeyRpm(
  options: RouterPlusUsageOptions = {},
): Promise<number | undefined> {
  const env = options.env ?? process.env;
  const key = options.apiKey?.trim() || resolveRouterPlusKey(env, options.agentDir);
  if (!key) return undefined;
  const baseUrl = env.ROUTERPLUS_BASE_URL?.trim().replace(/\/+$/, "") || ROUTERPLUS_DEFAULT_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const { response, text } = await requestText(
      fetchImpl,
      `${baseUrl}/key`,
      { headers: { accept: "application/json", authorization: `Bearer ${key}` } },
      options.timeoutMs ?? 10_000,
    );
    if (!response.ok) return undefined;
    const body = asObject(JSON.parse(text));
    const data = asObject(body?.data) ?? body;
    const limit = asObject(data?.rate_limit);
    return finiteNumber(limit?.requests);
  } catch {
    return undefined;
  }
}

/** Compute the current pass usage from GET /v1/activity token totals. */
export async function fetchRouterPlusActivityPassUsage(
  options: RouterPlusUsageOptions = {},
): Promise<RouterPlusPassUsage | undefined> {
  const env = options.env ?? process.env;
  const managementKey = resolveRouterPlusManagementKey(env, options.agentDir);
  if (!managementKey) return undefined;
  const config = resolveRouterPlusPassConfig(env);
  const nowMs = options.now?.() ?? Date.now();
  const period = passPeriodFor(nowMs, config.renewalDay);
  const end = new Date(nowMs);
  const baseUrl = env.ROUTERPLUS_BASE_URL?.trim().replace(/\/+$/, "") || ROUTERPLUS_DEFAULT_BASE_URL;
  const url = `${baseUrl}/activity?group_by=day&from=${isoDate(new Date(period.startMs))}&to=${isoDate(end)}&model=${encodeURIComponent(ROUTERPLUS_PASS_MODEL)}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  try {
    const { response, text } = await requestText(
      fetchImpl,
      url,
      { headers: { accept: "application/json", authorization: `Bearer ${managementKey}` } },
      timeoutMs,
    );
    if (!response.ok) return undefined;
    const body = asObject(JSON.parse(text));
    const rows = Array.isArray(body?.data)
      ? body.data.map(asObject).filter((row): row is JsonObject => row !== undefined)
      : [];
    if (rows.length === 0) return undefined;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    for (const row of rows) {
      // Rows outside the cycle are older spend the pass already reset. A row
      // without a date cannot be placed, so it counts rather than vanishing.
      const date = typeof row.date === "string" ? Date.parse(`${row.date}T00:00:00Z`) : Number.NaN;
      if (Number.isFinite(date) && date < period.startMs) continue;
      inputTokens += finiteNumber(row.input_tokens) ?? 0;
      cachedTokens += finiteNumber(row.cached_input_tokens) ?? 0;
      outputTokens += finiteNumber(row.output_tokens) ?? 0;
    }
    const nonCached = Math.max(0, inputTokens - cachedTokens);
    const usedUsd =
      (nonCached * ROUTERPLUS_PASS_PRICES.input +
        cachedTokens * ROUTERPLUS_PASS_PRICES.cachedInput +
        outputTokens * ROUTERPLUS_PASS_PRICES.output) /
      1_000_000;
    // Live rate-limit headers carry the plan's rpm; before any response has been
    // seen, the key's own limit does. With neither, the tier collapses to the
    // smallest pass and the allowance reads an order of magnitude too small.
    const keyRpm = maxRemainingRpm > 0 ? undefined : await fetchRouterPlusKeyRpm(options);
    const inferred = inferPassPlan(env, {
      maxRpm: maxRemainingRpm > 0 ? maxRemainingRpm : (keyRpm ?? 0),
      maxTpm: maxRemainingTpm,
    });
    const configuredPlan = config.planName ? passPlanByName(config.planName) : undefined;
    const planName = configuredPlan?.name ?? config.planName ?? inferred.name;
    const allowanceUsd = config.allowanceUsd ?? configuredPlan?.allowanceUsd ?? inferred.allowanceUsd;
    const renewal = nextRenewalDate(nowMs, period.renewalDay) ?? new Date(period.endMs);
    return {
      planName,
      usedUsd,
      allowanceUsd,
      renews: formatRenewalDate(renewal),
      period,
    };
  } catch {
    return undefined;
  }
}

/** Fetch the exact monthly pass usage from the signed-in console page. */
export async function fetchRouterPlusPassUsage(
  options: RouterPlusUsageOptions = {},
): Promise<RouterPlusPassUsage | undefined> {
  const env = options.env ?? process.env;
  const cookie = resolveRouterPlusSessionCookie(env, options.agentDir, options.sessionFile);
  if (!cookie) return undefined;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  try {
    const { response, text } = await requestText(
      fetchImpl,
      ROUTERPLUS_CONSOLE_PASS_URL,
      { headers: { accept: "text/html", cookie } },
      timeoutMs,
    );
    if (!response.ok) return undefined;
    return parseRouterPlusPassPage(text);
  } catch {
    return undefined;
  }
}

/** Fetch RouterPlus usage. Never throws. */
export async function fetchRouterPlusUsage(
  options: RouterPlusUsageOptions = {},
): Promise<QuotaSnapshot> {
  const fetchedAt = options.now?.() ?? Date.now();
  const env = options.env ?? process.env;
  const key = options.apiKey?.trim() || resolveRouterPlusKey(env, options.agentDir);
  if (!key) {
    return { provider: ROUTERPLUS_PROVIDER, windows: [], error: "no-auth", fetchedAt };
  }
  const baseUrl = env.ROUTERPLUS_BASE_URL?.trim().replace(/\/+$/, "") || ROUTERPLUS_DEFAULT_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  try {
    const { response, text } = await requestText(
      fetchImpl,
      `${baseUrl}/usage`,
      { headers: { accept: "application/json", authorization: `Bearer ${key}` } },
      timeoutMs,
    );
    if (response.status === 401 || response.status === 403) {
      return { provider: ROUTERPLUS_PROVIDER, windows: [], error: "auth-expired", fetchedAt };
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const raw: unknown = JSON.parse(text);
    // The console page is the provider's own billing display: it reports the
    // billed spend, the plan and the carryover the account actually has, so it
    // outranks both the token-priced estimate and any local pass config. The
    // activity estimate is only the fallback when no console session exists.
    const passPage = hasPassAttempts(raw)
      ? (await fetchRouterPlusPassUsage({ ...options, env, fetchImpl })) ??
        (await fetchRouterPlusActivityPassUsage({ ...options, env, fetchImpl }))
      : undefined;
    const renewalDay =
      passPage?.period?.renewalDay ??
      passPage?.renewalDay ??
      resolveRouterPlusPassConfig(env).renewalDay;
    return parseRouterPlusUsage(raw, fetchedAt, {
      env,
      observed: { maxRpm: maxRemainingRpm, maxTpm: maxRemainingTpm },
      headers: lastHeaders,
      passPage,
      passPeriod: passPage?.period ?? passPeriodFor(fetchedAt, renewalDay),
    });
  } catch (error) {
    return { provider: ROUTERPLUS_PROVIDER, windows: [], error: safeError(error), fetchedAt };
  }
}

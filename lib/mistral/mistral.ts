import { authCredential } from "../auth/auth.ts";
import { quotaSessionCookie } from "../auth/web-sessions.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { fetchJson, readTextLimited } from "../shared/http.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import {
  readVibeEnvFileApiKey,
  readVibeKeyringApiKey,
} from "./vibe-secrets.ts";
import { resolveVibeOidcHeaders } from "./vibe-oidc.ts";

export { readVibeEnvFileApiKey, readVibeKeyringApiKey } from "./vibe-secrets.ts";

export const MISTRAL_API_ORIGIN = "https://api.mistral.ai";
export const MISTRAL_BUDGET_PATH = "/v1/billing/budget";
export const MISTRAL_ADMIN_ORIGIN = "https://admin.mistral.ai";
export const MISTRAL_SUBSCRIPTION_PAGE_PATH = "/subscription";

const MAX_PAGE_BYTES = 2_000_000;
const FLIGHT_MARKER = "self.__next_f.push(";
const BUDGET_MARKER = '"budget":';
/** Bounds the work a hostile page can force: rows examined and JSON nesting. */
const MAX_FLIGHT_ROWS = 10_000;
const MAX_JSON_DEPTH = 64;

/**
 * admin.mistral.ai sits behind Cloudflare and its `cf_clearance` cookie is
 * bound to the user agent that minted it, so the request must present a
 * browser-like agent. This mirrors the admin web app; it does not attempt to
 * solve or bypass a challenge.
 */
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CURRENCY_SYMBOLS: Record<string, string> = { EUR: "\u20ac", USD: "$", GBP: "\u00a3" };

export interface MistralBudget {
  usagePercentage: number;
  initialBudget: number;
  currency: string;
  resetAt?: Date;
}

export interface MistralBudgets {
  api?: MistralBudget;
  vibe?: MistralBudget;
}

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/** End index (exclusive) of the JSON container starting at `start`, or -1. */
function matchJson(text: string, start: number): number {
  const open = text[start];
  if (open !== "[" && open !== "{") return -1;
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      closers.push(char === "[" ? "]" : "}");
      // Deep nesting is a hostile body, not a flight row.
      if (closers.length > MAX_JSON_DEPTH) return -1;
    } else if (char === "]" || char === "}") {
      if (closers.pop() !== char) return -1;
      if (closers.length === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * Concatenate the React Server Component text rows of a Next.js page.
 *
 * Scanning stops at the first unterminated row, so a body that repeats the
 * marker without ever closing a row costs one pass instead of one pass per
 * marker (the timer cannot interrupt synchronous work). The row count is
 * capped as well, for a body of many well-formed rows.
 */
function flightText(html: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  let rows = 0;
  while (cursor < html.length && rows < MAX_FLIGHT_ROWS) {
    const at = html.indexOf(FLIGHT_MARKER, cursor);
    if (at < 0) break;
    cursor = at + FLIGHT_MARKER.length;
    const start = html.indexOf("[", cursor);
    if (start < 0) break;
    const end = matchJson(html, start);
    if (end < 0) break;
    rows += 1;
    cursor = end;
    try {
      const row: unknown = JSON.parse(html.slice(start, end));
      if (Array.isArray(row) && row[0] === 1 && typeof row[1] === "string") chunks.push(row[1]);
    } catch {
      // Non-text rows carry no budget data.
    }
  }
  return chunks.join("");
}

function parseBudgetEntry(value: unknown): MistralBudget | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const usagePercentage = finiteNumber(record.usage_percentage);
  const initialBudget = finiteNumber(record.initial_budget);
  const currency =
    typeof record.currency === "string" ? record.currency.trim().toUpperCase() : "";
  if (usagePercentage === undefined || usagePercentage < 0) return undefined;
  if (initialBudget === undefined || initialBudget <= 0) return undefined;
  if (!currency) return undefined;
  return { usagePercentage, initialBudget, currency, resetAt: parseDate(record.reset_at) };
}

/**
 * `/v1/billing/budget` reports the monthly allowances: `api_budget` for the
 * API allowance and `vibe_budget` for Vibe Code. The same object is repeated
 * at the root for the API allowance, which is the fallback when a response
 * omits the nested key.
 */
export function parseMistralBudgets(data: unknown): MistralBudgets {
  const root = asRecord(data);
  if (!root) return {};
  return collectBudgets(root, true);
}

/**
 * `allowFlatFallback` is for the API response only: it repeats the API
 * allowance at the root. The admin page's `budget` object has no such copy, so
 * a page must never be read through the root fallback.
 */
function collectBudgets(record: JsonObject, allowFlatFallback: boolean): MistralBudgets {
  const api =
    parseBudgetEntry(record.api_budget) ??
    (allowFlatFallback ? parseBudgetEntry(record) : undefined);
  const vibe = parseBudgetEntry(record.vibe_budget);
  return { ...(api ? { api } : {}), ...(vibe ? { vibe } : {}) };
}

/** The `budget` object, only where `"budget":` is followed by an object. */
function findBudgetObject(text: string): JsonObject | undefined {
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf(BUDGET_MARKER, cursor);
    if (at < 0) return undefined;
    cursor = at + BUDGET_MARKER.length;
    let start = cursor;
    while (start < text.length && /\s/.test(text[start]!)) start += 1;
    // `"budget":null`, `"budget":"$undefined"` and `"budget":"$1f"` are
    // references, not budgets; keep looking instead of grabbing a later object.
    if (text[start] !== "{") continue;
    const end = matchJson(text, start);
    if (end < 0) throw new Error("invalid-response");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end));
    } catch {
      throw new Error("invalid-response");
    }
    const record = asRecord(parsed);
    if (record) return record;
  }
  return undefined;
}

/**
 * The admin subscription page embeds the same budgets as React Server
 * Component flight data, so the session-cookie path parses the page instead of
 * calling a JSON endpoint.
 *
 * A page with no flight data at all is not the subscription page (a Cloudflare
 * challenge or an error page also answers 200), so it fails rather than
 * reporting that the account has no allowance.
 */
export function parseMistralBudgetPage(html: string): MistralBudgets {
  const text = flightText(html);
  if (!text) throw new Error("invalid-response");
  const budget = findBudgetObject(text);
  if (!budget) return {};
  return collectBudgets(budget, false);
}

function formatAmount(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${symbol}${amount.toFixed(2)}`;
}

function budgetWindow(label: string, budget: MistralBudget): QuotaWindow {
  // Clamp so the description never reports more spent than the allowance.
  const used = Math.min(budget.initialBudget * (budget.usagePercentage / 100), budget.initialBudget);
  const remaining = Math.max(budget.initialBudget - used, 0);
  const resetDate =
    budget.resetAt && budget.resetAt.getTime() > Date.now() ? budget.resetAt : undefined;
  return {
    label,
    usedPercent: clampPercent(budget.usagePercentage),
    ...(resetDate
      ? { resetsAt: resetDate.toISOString(), resetsIn: formatResetTime(resetDate) }
      : {}),
    resetDescription:
      `${formatAmount(used, budget.currency)} / ${formatAmount(budget.initialBudget, budget.currency)}` +
      ` \u00b7 ${formatAmount(remaining, budget.currency)} left`,
  };
}

/** One window per allowance Mistral reports: the API allowance and Vibe Code. */
export function buildMistralWindows(budgets: MistralBudgets): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  if (budgets.api) windows.push(budgetWindow("Month", budgets.api));
  if (budgets.vibe) windows.push(budgetWindow("Vibe", budgets.vibe));
  return windows;
}

/** `safeError` keeps only HTTP statuses and timeouts; a page that is not the
 * subscription page is worth naming, because it is not an auth problem. */
function safeMistralError(error: unknown): string {
  if (error instanceof Error && error.message === "invalid-response") return "invalid-response";
  return safeError(error);
}

function mistralApiKeys(options: QuotaFetchOptions): string[] {
  const keys: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !keys.includes(trimmed)) keys.push(trimmed);
  };
  add(options.apiKey);
  add(process.env.MISTRAL_API_KEY);
  add(authCredential("mistral"));
  add(readVibeEnvFileApiKey());
  return keys;
}

async function vibeKeyringApiKey(options: QuotaFetchOptions): Promise<string | undefined> {
  try {
    const value = options.vibeKeyringApiKey
      ? await options.vibeKeyringApiKey()
      : await readVibeKeyringApiKey();
    return value?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function fetchMistralBudgetWindows(
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ windows?: QuotaWindow[]; error?: string }> {
  try {
    const { data } = await fetchJson(
      `${MISTRAL_API_ORIGIN}${MISTRAL_BUDGET_PATH}`,
      { headers: { Accept: "application/json", ...headers } },
      timeoutMs,
      fetchImpl,
    );
    const windows = buildMistralWindows(parseMistralBudgets(data));
    if (windows.length > 0) return { windows };
    return { error: "allowance-not-exposed" };
  } catch (error) {
    return { error: safeMistralError(error) };
  }
}

function apiKeyHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

async function fetchAdminSubscriptionPage(
  cookieHeader: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${MISTRAL_ADMIN_ORIGIN}${MISTRAL_SUBSCRIPTION_PAGE_PATH}`;
    const response = await fetchImpl(url, {
      headers: {
        Accept: "text/html",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: cookieHeader,
        Referer: url,
        "User-Agent": BROWSER_USER_AGENT,
      },
      redirect: "manual",
      signal: controller.signal,
    });
    // An expired ory_session_* cookie is answered with a redirect to auth.mistral.ai.
    if (response.status >= 300 && response.status < 400) throw new Error("HTTP 401");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await readTextLimited(response, MAX_PAGE_BYTES);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Monthly Mistral allowances.
 *
 * The API key reads `/v1/billing/budget`, which reports both the API and Vibe
 * Code allowances as percentages with their reset date. Keys are tried in
 * order (explicit, `MISTRAL_API_KEY`, `auth.json`, Vibe's `$VIBE_HOME/.env`,
 * then the Vibe CLI's OS keyring credential) so a stale pi key cannot hide
 * the account Vibe uses. A Vibe OIDC session is tried next, then the admin
 * subscription page with the browser session cookie from
 * `quota-sessions.json` (`mistral.cookie`). No allowance means no percentage:
 * an account whose plan exposes neither reports `allowance-not-exposed`
 * rather than a fake 0%.
 */
export async function fetchMistralUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKeys = mistralApiKeys(options);
  const cookieHeader = quotaSessionCookie("mistral");
  let failure: string | undefined;

  for (const apiKey of apiKeys) {
    const attempt = await fetchMistralBudgetWindows(apiKeyHeaders(apiKey), timeoutMs, fetchImpl);
    if (attempt.windows) return { provider: "Mistral", windows: attempt.windows, fetchedAt: Date.now() };
    failure = attempt.error;
  }

  const keyringKey = await vibeKeyringApiKey(options);
  if (keyringKey && !apiKeys.includes(keyringKey)) {
    const attempt = await fetchMistralBudgetWindows(apiKeyHeaders(keyringKey), timeoutMs, fetchImpl);
    if (attempt.windows) return { provider: "Mistral", windows: attempt.windows, fetchedAt: Date.now() };
    failure = attempt.error;
  }

  const oidcHeaders = await resolveVibeOidcHeaders(options);
  if (oidcHeaders) {
    const attempt = await fetchMistralBudgetWindows(oidcHeaders, timeoutMs, fetchImpl);
    if (attempt.windows) return { provider: "Mistral", windows: attempt.windows, fetchedAt: Date.now() };
    failure = attempt.error;
  }

  if (apiKeys.length === 0 && !keyringKey && !oidcHeaders && !cookieHeader) {
    return { provider: "Mistral", windows: [], error: "no-auth", fetchedAt: Date.now() };
  }

  if (cookieHeader) {
    try {
      const html = await fetchAdminSubscriptionPage(cookieHeader, timeoutMs, fetchImpl);
      const windows = buildMistralWindows(parseMistralBudgetPage(html));
      if (windows.length > 0) return { provider: "Mistral", windows, fetchedAt: Date.now() };
      failure = "allowance-not-exposed";
    } catch (error) {
      failure = safeMistralError(error);
    }
  }

  return {
    provider: "Mistral",
    windows: [],
    error: failure ?? "allowance-not-exposed",
    fetchedAt: Date.now(),
  };
}

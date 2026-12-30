// Fireworks (Nexus) plan usage.
//
// Nexus exposes the seat's plan usage through the Fireworks gateway:
//   GET /verifyApiKey
//   GET /v1/accounts/{account}/users/{user}/nexusPlanUsage
// The response carries the monthly and rolling (5h) used percentages. Keys
// live in FIREWORKS_API_KEY, pi's auth.json, or the Nexus CLI keychain.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { readTextLimited } from "../shared/http.ts";
import { asObject, finiteNumber, parseDateString } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";

const execFileAsync = promisify(execFile);

export const FIREWORKS_GATEWAY_URL = "https://api.fireworks.ai";
export const FIREWORKS_PROVIDER = "fireworks";
const MONTH_MINUTES = 30 * 24 * 60;
const SESSION_MINUTES = 5 * 60;

export interface FireworksFetchOptions extends QuotaFetchOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  home?: string;
  agentDir?: string;
  nexusBinary?: string;
  baseUrl?: string;
}

function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

function gatewayBase(options: FireworksFetchOptions): string {
  const env = options.env ?? process.env;
  const candidate = (
    options.baseUrl ||
    env.NEXUS_GATEWAY_URL ||
    env.FIREWORKS_GATEWAY_URL ||
    FIREWORKS_GATEWAY_URL
  ).trim().replace(/\/+$/, "");
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? candidate : FIREWORKS_GATEWAY_URL;
  } catch {
    return FIREWORKS_GATEWAY_URL;
  }
}

async function nexusKey(options: FireworksFetchOptions): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const binary = options.nexusBinary?.trim() || env.NEXUS_BINARY?.trim() || "nexus";
  try {
    const { stdout } = await execFileAsync(binary, ["key", "export", "--stored-only"], {
      encoding: "utf8",
      timeout: Math.min(options.timeoutMs ?? 5_000, 5_000),
      maxBuffer: 64 * 1024,
      env: options.env ?? process.env,
    });
    const key = stdout.trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

/** Fireworks API key from caller, env, auth.json, or Nexus's stored key. */
export async function resolveFireworksKey(options: FireworksFetchOptions = {}): Promise<string | undefined> {
  if (options.apiKey?.trim()) return options.apiKey.trim();
  const env = options.env ?? process.env;
  const envKey = env.FIREWORKS_API_KEY?.trim();
  if (envKey) return envKey;
  const agentDir = options.agentDir ?? defaultAgentDir(env);
  try {
    const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
    const entry = auth.fireworks;
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry === "object") {
      for (const field of ["key", "apiKey", "token", "access"]) {
        const value = (entry as Record<string, unknown>)[field];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  } catch {
    // Fall through to the Nexus CLI key.
  }
  return nexusKey(options);
}

function keyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function storedUserName(key: string, options: FireworksFetchOptions): string | undefined {
  const home = options.home ?? (options.env?.HOME?.trim() || homedir());
  try {
    const parsed = asObject(JSON.parse(readFileSync(join(home, ".nexus", "minted-key.json"), "utf8")));
    if (!parsed) return undefined;
    const userName = typeof parsed.userName === "string" ? parsed.userName.trim() : "";
    if (!/^accounts\/[^/\s]+\/users\/[^/\s]+$/.test(userName)) return undefined;
    const fingerprint = typeof parsed.keyFingerprint === "string" ? parsed.keyFingerprint : "";
    if (fingerprint && fingerprint !== keyFingerprint(key)) return undefined;
    return userName;
  } catch {
    return undefined;
  }
}

async function getText(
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

async function resolveUserName(
  fetchImpl: typeof fetch,
  base: string,
  key: string,
  timeoutMs: number,
  options: FireworksFetchOptions,
): Promise<{ userName?: string; response?: Response }> {
  const stored = storedUserName(key, options);
  if (stored) return { userName: stored };

  const verify = await getText(
    fetchImpl,
    `${base}/verifyApiKey`,
    { headers: { Authorization: `Bearer ${key}` } },
    timeoutMs,
  );
  if (!verify.response.ok) return { response: verify.response };
  const accountId = verify.response.headers.get("x-fireworks-account-id")?.trim().replace(/^accounts\//, "") ?? "";
  const email = verify.response.headers.get("x-fireworks-developer-email")?.trim() ?? "";
  if (!accountId || !email) return {};

  const query = new URLSearchParams({ filter: `email="${email}"`, pageSize: "2" });
  const users = await getText(
    fetchImpl,
    `${base}/v1/accounts/${encodeURIComponent(accountId)}/users?${query}`,
    { headers: { Authorization: `Bearer ${key}` } },
    timeoutMs,
  );
  if (!users.response.ok) return { response: users.response };
  let body: unknown;
  try {
    body = JSON.parse(users.text);
  } catch {
    return {};
  }
  const list = asObject(body)?.users;
  const names = Array.isArray(list)
    ? list
        .map((user) => asObject(user)?.name)
        .filter((name): name is string =>
          typeof name === "string" && /^accounts\/[^/\s]+\/users\/[^/\s]+$/.test(name.trim()),
        )
        .map((name) => name.trim())
    : [];
  return names.length === 1 ? { userName: names[0] } : {};
}

function parseWindow(
  value: unknown,
  label: string,
  windowMinutes: number,
  kind: QuotaWindow["kind"],
  fallbackReset?: unknown,
): QuotaWindow | undefined {
  const record = asObject(value);
  if (!record) return undefined;
  const usedPercent = finiteNumber(record.usedPercent ?? record.used_percent);
  if (usedPercent === undefined) return undefined;
  const resetDate =
    parseDateString(record.resetTime) ??
    parseDateString(record.reset_time) ??
    parseDateString(record.resetsAt) ??
    parseDateString(fallbackReset);
  return {
    label,
    usedPercent: clampPercent(usedPercent),
    windowMinutes,
    ...(kind ? { kind } : {}),
    ...(resetDate
      ? { resetsAt: resetDate.toISOString(), resetsIn: formatResetTime(resetDate) }
      : {}),
  };
}

/** Parse the Nexus plan usage response. Pure. */
export function parseFireworksPlanUsage(
  raw: unknown,
  fetchedAt: number = Date.now(),
): QuotaSnapshot {
  const body = asObject(raw);
  if (!body) {
    return { provider: FIREWORKS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  const windows: QuotaWindow[] = [];
  const monthly = parseWindow(body.monthly, "Month", MONTH_MINUTES, "monthly", body.monthlyResetTime);
  if (monthly) windows.push(monthly);
  const session = parseWindow(
    body.rollingWindow ?? body.rolling_window ?? body.session,
    "5h",
    SESSION_MINUTES,
    "session",
    body.rollingResetTime ?? body.sessionResetTime,
  );
  if (session) windows.push(session);
  if (windows.length === 0) {
    return { provider: FIREWORKS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  return { provider: FIREWORKS_PROVIDER, windows, fetchedAt };
}

/** Fetch Fireworks Nexus plan usage. Never throws. */
export async function fetchFireworksUsage(
  options: FireworksFetchOptions = {},
): Promise<QuotaSnapshot> {
  const fetchedAt = options.now?.() ?? Date.now();
  const key = await resolveFireworksKey(options);
  if (!key) {
    return { provider: FIREWORKS_PROVIDER, windows: [], error: "no-auth", fetchedAt };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const base = gatewayBase(options);
  try {
    const resolved = await resolveUserName(fetchImpl, base, key, timeoutMs, options);
    if (!resolved.userName) {
      const status = resolved.response?.status;
      if (status === 401 || status === 403) {
        return { provider: FIREWORKS_PROVIDER, windows: [], error: "auth-expired", fetchedAt };
      }
      if (status !== undefined && status >= 400) throw new Error(`HTTP ${status}`);
      return { provider: FIREWORKS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
    }
    const match = /^accounts\/([^/\s]+)\/users\/([^/\s]+)$/.exec(resolved.userName);
    if (!match) {
      return { provider: FIREWORKS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
    }
    const [, account, user] = match;
    const usage = await getText(
      fetchImpl,
      `${base}/v1/accounts/${encodeURIComponent(account!)}/users/${encodeURIComponent(user!)}/nexusPlanUsage`,
      { headers: { Authorization: `Bearer ${key}` } },
      timeoutMs,
    );
    if (usage.response.status === 401) {
      return { provider: FIREWORKS_PROVIDER, windows: [], error: "auth-expired", fetchedAt };
    }
    if (usage.response.status === 403 || usage.response.status === 404) {
      return { provider: FIREWORKS_PROVIDER, windows: [], error: "no-active-plan", fetchedAt };
    }
    if (!usage.response.ok) throw new Error(`HTTP ${usage.response.status}`);
    let raw: unknown;
    try {
      raw = JSON.parse(usage.text);
    } catch {
      return { provider: FIREWORKS_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
    }
    return parseFireworksPlanUsage(raw, fetchedAt);
  } catch (error) {
    return { provider: FIREWORKS_PROVIDER, windows: [], error: safeError(error), fetchedAt };
  }
}

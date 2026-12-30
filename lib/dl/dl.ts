// dl subscription usage via pi's own dl login, or DL_API_KEY for headless use.
//
// The OpenAI-compatible endpoint has no quota route; dl serves the weekly
// subscription budget at GET /v1/usage with the same Bearer key and harness
// header. The response exposes `budget.sharePct`/`usedShare`, `budget.left`
// and `resetsAt`; the footer needs only the used percentage and reset countdown.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import { clampPercent, formatResetTime, safeError } from "../shared/format.ts";
import { readTextLimited } from "../shared/http.ts";
import { asObject, finiteNumber, parseDateString, type JsonObject } from "../shared/parse.ts";

export const DEFAULT_DL_BASE_URL = "https://api.dl.new";
/** dl's weekly allowance is the one shared budget that stops the session. */
const WEEK_MINUTES = 7 * 24 * 60;

interface DlCredential {
  key: string;
  baseUrl: string;
}

/** Accept an origin, an origin ending in /v1, or leave it undefined. */
export function normalizeDlBaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return undefined;
  return trimmed.replace(/\/v1$/, "");
}

/** Where the `dl` CLI writes the key created by `dl login`. */
export function dlKeyFilePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || home, ".config");
  return join(configHome, "directionallylocal", "dl-key.json");
}

async function readSavedDlKey(path: string): Promise<DlCredential | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    const object = asObject(parsed);
    if (!object || typeof object.key !== "string" || !object.key.trim()) return undefined;
    return {
      key: object.key.trim(),
      baseUrl:
        normalizeDlBaseUrl(typeof object.baseUrl === "string" ? object.baseUrl : undefined) ??
        DEFAULT_DL_BASE_URL,
    };
  } catch {
    return undefined;
  }
}

/** Raw key from the caller, environment, or dl's sign-in file. */
export async function resolveDlCredential(
  options: QuotaFetchOptions = {},
): Promise<DlCredential | undefined> {
  const baseUrl = normalizeDlBaseUrl(process.env.DL_BASE_URL);
  if (options.apiKey?.trim()) return { key: options.apiKey.trim(), baseUrl: baseUrl ?? DEFAULT_DL_BASE_URL };
  const envKey = process.env.DL_API_KEY?.trim();
  if (envKey) return { key: envKey, baseUrl: baseUrl ?? DEFAULT_DL_BASE_URL };
  return readSavedDlKey(dlKeyFilePath());
}

/** Turn dl's budget object into the one weekly window the footer can meter. */
export function parseDlUsage(raw: unknown, now: number = Date.now()): QuotaWindow[] {
  const object = asObject(raw);
  const budget = asObject(object?.budget);
  if (!budget) return [];

  const sharePct = finiteNumber(budget.sharePct);
  const usedShare = finiteNumber(budget.usedShare);
  const usedPercent = sharePct ?? (usedShare !== undefined ? usedShare * 100 : undefined);
  if (usedPercent === undefined) return [];

  const validReset = parseDateString(object?.resetsAt);

  return [
    {
      label: "Week",
      usedPercent: clampPercent(usedPercent),
      windowMinutes: WEEK_MINUTES,
      kind: "weekly",
      ...(validReset
        ? { resetsAt: validReset.toISOString(), resetsIn: formatResetTime(validReset) }
        : {}),
    },
  ];
}

/** Fetch dl's weekly subscription usage. Never throws. */
export async function fetchDlUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const fetchedAt = Date.now();
  const credential = await resolveDlCredential(options);
  if (!credential) {
    return { provider: "dl", windows: [], error: "no-auth", fetchedAt };
  }

  const { timeoutMs = 10_000, fetchImpl = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${credential.baseUrl}/v1/usage`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${credential.key}`,
        "x-dl-harness": "pi",
      },
      redirect: "error",
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      return { provider: "dl", windows: [], error: "auth-expired", fetchedAt };
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    // Keep the abort timer active through the body read and cap its size.
    const raw: unknown = JSON.parse(await readTextLimited(response));
    const windows = parseDlUsage(raw);
    const body = asObject(raw);
    const plan = typeof body?.plan === "string" && body.plan.trim() ? body.plan.trim() : undefined;
    return {
      provider: "dl",
      windows,
      ...(plan ? { plan: plan.slice(0, 1).toUpperCase() + plan.slice(1) } : {}),
      ...(windows.length === 0 ? { error: "invalid-response" } : {}),
      fetchedAt,
    };
  } catch (error) {
    return { provider: "dl", windows: [], error: safeError(error), fetchedAt };
  } finally {
    clearTimeout(timer);
  }
}

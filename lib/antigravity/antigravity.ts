// Antigravity quota through the local `agy` CLI's read-only /usage command.
//
// `agy --output-format json -p /usage` returns quota groups with weekly and
// 5-hour buckets. The CLI owns the login, so no credential is read here.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { clampPercent, formatResetTime } from "../shared/format.ts";
import { asObject, finiteNumber, parseDateString } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_PROVIDER = "antigravity";
export const ANTIGRAVITY_USAGE_ARGS = ["--output-format", "json", "-p", "/usage"] as const;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface AntigravityFetchOptions extends QuotaFetchOptions {
  /** Override the agy executable for tests or custom installs. */
  agyBinary?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

interface BucketWindow {
  label: string;
  minutes?: number;
  kind?: QuotaWindow["kind"];
}

function bucketWindow(raw: unknown): BucketWindow {
  const window = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (window === "5h" || window === "five-hour" || window === "five_hour" || window === "session") {
    return { label: "5h", minutes: 5 * 60, kind: "session" };
  }
  if (window === "weekly" || window === "week") {
    return { label: "Week", minutes: 7 * 24 * 60, kind: "weekly" };
  }
  if (window === "daily" || window === "day") {
    return { label: "Day", minutes: 24 * 60, kind: "daily" };
  }
  if (window === "monthly" || window === "month") {
    return { label: "Month", minutes: 30 * 24 * 60, kind: "monthly" };
  }
  return { label: window || "Quota" };
}

function parseBucket(
  groupName: string,
  raw: unknown,
  fetchedAt: number,
): QuotaWindow | undefined {
  const bucket = asObject(raw);
  if (!bucket) return undefined;
  const window = bucketWindow(bucket.window);
  let usedPercent: number | undefined;
  const fraction = finiteNumber(
    bucket.remaining_fraction ?? bucket.remainingFraction ?? bucket.fractionRemaining,
  );
  const remainingPercent = finiteNumber(
    bucket.remaining_percent ?? bucket.remainingPercent ?? bucket.percentRemaining,
  );
  if (fraction !== undefined) {
    const remaining = fraction <= 1 ? fraction * 100 : fraction;
    usedPercent = clampPercent(100 - remaining);
  } else if (remainingPercent !== undefined) {
    usedPercent = clampPercent(100 - remainingPercent);
  } else if (bucket.exhausted === true || bucket.isExhausted === true) {
    usedPercent = 100;
  } else if (finiteNumber(bucket.used_percent ?? bucket.usedPercent) !== undefined) {
    usedPercent = clampPercent(finiteNumber(bucket.used_percent ?? bucket.usedPercent)!);
  }
  if (usedPercent === undefined) return undefined;

  const resetDate =
    parseDateString(bucket.reset_time) ??
    parseDateString(bucket.resetTime) ??
    parseDateString(bucket.reset_at) ??
    parseDateString(bucket.resetAt);
  const baseLabel = groupName.trim();
  const label = baseLabel && window.label !== "Quota"
    ? `${baseLabel} ${window.label}`
    : baseLabel || window.label;
  return {
    label,
    usedPercent,
    ...(window.minutes !== undefined ? { windowMinutes: window.minutes } : {}),
    ...(window.kind ? { kind: window.kind } : {}),
    ...(resetDate
      ? { resetsAt: resetDate.toISOString(), resetsIn: formatResetTime(resetDate) }
      : {}),
  };
}

function collectGroups(raw: unknown, fetchedAt: number): QuotaWindow[] {
  const root = asObject(raw);
  const command = asObject(root?.command);
  const data = asObject(command?.data) ?? asObject(root?.data);
  const groups = Array.isArray(data?.groups)
    ? data.groups
    : Array.isArray(root?.groups)
      ? root.groups
      : [];
  const windows: QuotaWindow[] = [];
  for (const entry of groups) {
    const group = asObject(entry);
    if (!group) continue;
    const name = typeof group.name === "string" ? group.name : "";
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      const window = parseBucket(name, bucket, fetchedAt);
      if (window) windows.push(window);
    }
  }
  return windows;
}

/** Parse the JSON envelope emitted by `agy --output-format json -p /usage`. Pure. */
export function parseAntigravityUsage(
  raw: unknown,
  fetchedAt: number = Date.now(),
): QuotaSnapshot {
  const windows = collectGroups(raw, fetchedAt);
  if (windows.length === 0) {
    return { provider: ANTIGRAVITY_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  return { provider: ANTIGRAVITY_PROVIDER, windows, fetchedAt };
}

/** Parse raw CLI stdout, including a JSON line mixed with other output. */
export function parseAntigravityOutput(
  output: string,
  fetchedAt: number = Date.now(),
): QuotaSnapshot {
  const trimmed = output.trim();
  if (!trimmed) {
    return { provider: ANTIGRAVITY_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
  }
  const candidates = [trimmed, ...trimmed.split("\n").reverse()];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const snapshot = parseAntigravityUsage(parsed, fetchedAt);
      if (snapshot.windows.length > 0) return snapshot;
    } catch {
      // Try the next candidate line.
    }
  }
  return { provider: ANTIGRAVITY_PROVIDER, windows: [], error: "invalid-response", fetchedAt };
}

/** Fetch Antigravity quota through the local CLI. Never throws. */
export async function fetchAntigravityUsage(
  options: AntigravityFetchOptions = {},
): Promise<QuotaSnapshot> {
  const fetchedAt = options.now?.() ?? Date.now();
  const binary = options.agyBinary?.trim() || "agy";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const { stdout } = await execFileAsync(binary, [...ANTIGRAVITY_USAGE_ARGS], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      env: options.env ?? process.env,
    });
    return parseAntigravityOutput(stdout, fetchedAt);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    if (err.code === "ENOENT") {
      return {
        provider: ANTIGRAVITY_PROVIDER,
        windows: [],
        error: "antigravity-cli-not-found",
        fetchedAt,
      };
    }
    if (err.killed || err.signal || err.code === "ETIMEDOUT") {
      return { provider: ANTIGRAVITY_PROVIDER, windows: [], error: "timeout", fetchedAt };
    }
    return { provider: ANTIGRAVITY_PROVIDER, windows: [], error: "unavailable", fetchedAt };
  }
}

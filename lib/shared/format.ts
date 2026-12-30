export function clampPercent(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (!Number.isFinite(value)) return value > 0 ? 100 : 0;
  return Math.max(0, Math.min(100, value));
}

export function normalizePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const normalized = value <= 1 && value >= 0 ? value * 100 : value;
  return clampPercent(normalized);
}

export function formatResetTime(date: Date): string {
  if (!Number.isFinite(date.getTime())) return "unknown";
  const diffMs = date.getTime() - Date.now();
  if (diffMs <= 0) return "now";
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 60) return `${diffMins}m`;
  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem > 0 ? `${days}d${rem}h` : `${days}d`;
}

export function formatResetSeconds(seconds: number | undefined): string | undefined {
  if (!Number.isFinite(seconds)) return undefined;
  return formatResetTime(new Date(Date.now() + Math.max(0, seconds!) * 1000));
}

import type { QuotaErrorCode } from "./quota-types.ts";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<QuotaErrorCode>([
  "no-auth",
  "auth-expired",
  "invalid-response",
  "timeout",
  "unavailable",
  "response-too-large",
  "allowance-not-exposed",
  "no-active-plan",
  "codex-cli-not-found",
  "antigravity-cli-not-found",
  "gemini-oauth-creds-corrupt",
  "gemini-oauth-creds-permission",
  "team-scope-requires-organization-and-project",
]);

export function safeError(error: unknown): QuotaErrorCode {
  if (error instanceof Error) {
    if (/^HTTP \d+$/.test(error.message)) {
      const status = Number(error.message.slice(5));
      // 401 and 403 are expired/absent credentials everywhere, not generic HTTP.
      if (status === 401 || status === 403) return "auth-expired";
      return `HTTP ${status}`;
    }
    if (KNOWN_ERROR_CODES.has(error.message)) return error.message as QuotaErrorCode;
    if (error.name === "AbortError") return "timeout";
  }
  if (error instanceof DOMException && error.name === "AbortError") return "timeout";
  return "unavailable";
}

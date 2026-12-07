import { clampPercent, formatResetTime } from "../shared/format.ts";
import type { QuotaWindow, QuotaWindowKind } from "../shared/quota-types.ts";

/**
 * Anthropic sends subscription quota on every `/v1/messages` response for a
 * claude.ai (Pro/Max/Ultra) login, as `anthropic-ratelimit-unified-*` headers:
 *
 *   anthropic-ratelimit-unified-5h-utilization: 0.26
 *   anthropic-ratelimit-unified-5h-reset: 1764554400
 *   anthropic-ratelimit-unified-7d-utilization: 0.54
 *   anthropic-ratelimit-unified-7d-reset: 1764554400
 *
 * These are undocumented but observed, and they ride the transport rather than
 * a polling endpoint, so a consumer that can see response headers (pi fires
 * `after_provider_response` with them) gets quota with no extra request.
 *
 * API-key accounts receive the `anthropic-ratelimit-*` limit family instead and
 * no unified headers, so an empty result is the correct answer there — never a
 * window reporting 0%.
 */

const PREFIX = "anthropic-ratelimit-unified-";

const WINDOWS: ReadonlyArray<{ key: string; label: string; kind: QuotaWindowKind; windowMinutes: number }> = [
  { key: "5h", label: "5h", kind: "session", windowMinutes: 5 * 60 },
  { key: "7d", label: "Week", kind: "weekly", windowMinutes: 7 * 24 * 60 },
];

/** Plain header objects and `Headers` instances are both accepted. */
export type HeaderSource = Record<string, string | undefined> | { get(name: string): string | null };

function readHeader(source: HeaderSource, name: string): string | undefined {
  if (typeof (source as { get?: unknown }).get === "function") {
    const value = (source as { get(name: string): string | null }).get(name);
    return value === null ? undefined : value;
  }
  const record = source as Record<string, string | undefined>;
  const direct = record[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function finiteNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse the unified rate-limit headers into quota windows. Returns `[]` when
 * none are present (API-key account, or a transport that drops them).
 */
export function parseClaudeRateLimitHeaders(source: HeaderSource): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const spec of WINDOWS) {
    const utilization = finiteNumber(readHeader(source, `${PREFIX}${spec.key}-utilization`));
    if (utilization === undefined) continue;

    const window: QuotaWindow = {
      label: spec.label,
      // A utilization fraction of 0.26 is 26% spent, not 0.26%.
      usedPercent: clampPercent(utilization * 100),
      kind: spec.kind,
      windowMinutes: spec.windowMinutes,
    };

    const resetSeconds = finiteNumber(readHeader(source, `${PREFIX}${spec.key}-reset`));
    if (resetSeconds !== undefined && resetSeconds > 0) {
      const resetAt = new Date(resetSeconds * 1000);
      if (Number.isFinite(resetAt.getTime())) {
        window.resetsAt = resetAt.toISOString();
        window.resetsIn = formatResetTime(resetAt);
      }
    }

    windows.push(window);
  }
  return windows;
}

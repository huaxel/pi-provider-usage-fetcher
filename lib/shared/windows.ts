import type { QuotaWindowKind } from "./quota-types.ts";

const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;

/**
 * The cadence implied by a window's nominal length.
 *
 * Deliberately coarse: it exists so consumers can group, order, and pace
 * windows without re-parsing display labels, not to name the provider's plan
 * semantics. Returns `undefined` when the length is unknown, which is an
 * honest answer rather than a guess.
 */
export function kindForWindowMinutes(minutes: number | undefined): QuotaWindowKind | undefined {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return undefined;
  if (minutes <= 6 * HOUR_MINUTES) return "session";
  if (minutes <= 26 * HOUR_MINUTES) return "daily";
  if (minutes <= 8 * DAY_MINUTES) return "weekly";
  return "monthly";
}

/**
 * Display label for a window of a known length, used when the provider reports
 * the duration but not a name. Providers move windows between plan tiers, so a
 * label derived from the duration stays true where a positional one would not.
 */
export function labelForWindowMinutes(minutes: number | undefined, fallback = "Quota"): string {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes === 5 * HOUR_MINUTES) return "5h";
  if (minutes === 7 * DAY_MINUTES) return "Week";
  if (minutes === 30 * DAY_MINUTES) return "Month";
  if (minutes % DAY_MINUTES === 0) return `${minutes / DAY_MINUTES}d`;
  if (minutes % HOUR_MINUTES === 0) return `${minutes / HOUR_MINUTES}h`;
  return Number.isInteger(minutes) ? `${minutes}m` : `${Number((minutes * 60).toPrecision(15))}s`;
}

import type { QuotaWindow } from "./quota-types.ts";

/**
 * Pace of a quota window: how much of the budget even use would have spent by
 * now (the even-use mark), and whether the observed spend runs out before the
 * window resets. Pure; the caller supplies the clock.
 *
 * Idea ported from `@jack-yang/pi-quota` `core/pace.ts` (itself a port of
 * opencode-quota), re-expressed against this package's `usedPercent` windows.
 */

/** Within this many percentage points of even use counts as on track. */
export const PACE_ON_TRACK_POINTS = 5;

/** Before this share of the window has passed, the observed rate says too little. */
const MIN_ELAPSED_SHARE = 0.1;

export type PaceKind = "spare" | "on_track" | "fast";

export interface Pace {
  /** Percent of the window's budget that even use would have spent by now. */
  evenUsedPercent: number;
  kind: PaceKind;
  /** Only for `fast`: too little of the window has passed for a run-out estimate. */
  early?: true;
  /** Only for `fast`: when the budget runs out at the pace so far, always before the reset. */
  runsOutInMs?: number;
}

/**
 * The pace of one window, or `undefined` when it cannot be known: no reset
 * time, no nominal window length, or the clock sits outside the window.
 *
 * `fast` never means "wrong", only "spending faster than the window refills";
 * a consumer decides whether to surface it.
 */
export function paceOf(window: QuotaWindow, nowMs: number = Date.now()): Pace | undefined {
  const endMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (!Number.isFinite(endMs)) return undefined;
  const windowMinutes = window.windowMinutes;
  if (windowMinutes === undefined || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined;

  const lengthMs = windowMinutes * 60_000;
  const startMs = endMs - lengthMs;
  if (nowMs < startMs || nowMs >= endMs) return undefined;

  const elapsedMs = nowMs - startMs;
  const evenUsedPercent = (elapsedMs / lengthMs) * 100;
  const used = Math.max(0, Math.min(100, Number.isFinite(window.usedPercent) ? window.usedPercent : 0));

  // Spending slower than the window refills: budget to spare.
  if (used < evenUsedPercent - PACE_ON_TRACK_POINTS) return { evenUsedPercent, kind: "spare" };
  if (used <= evenUsedPercent + PACE_ON_TRACK_POINTS) return { evenUsedPercent, kind: "on_track" };

  if (elapsedMs < lengthMs * MIN_ELAPSED_SHARE) return { evenUsedPercent, kind: "fast", early: true };
  if (used >= 100) return { evenUsedPercent, kind: "fast" };

  // Linear projection of the spend observed so far.
  return { evenUsedPercent, kind: "fast", runsOutInMs: ((100 - used) / used) * elapsedMs };
}

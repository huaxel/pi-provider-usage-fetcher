import assert from "node:assert/strict";
import test from "node:test";
import { paceOf, PACE_ON_TRACK_POINTS } from "../index.ts";
import type { QuotaWindow } from "../index.ts";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-01-01T12:00:00.000Z");

/** A weekly window resetting in `hoursLeft`, spending `usedPercent` so far. */
function weekly(usedPercent: number, hoursLeft: number): QuotaWindow {
  return {
    label: "Week",
    usedPercent,
    kind: "weekly",
    windowMinutes: 7 * 24 * 60,
    resetsAt: new Date(NOW + hoursLeft * HOUR).toISOString(),
  };
}

test("paceOf returns undefined without a reset time, a length, or inside the window", () => {
  assert.equal(paceOf({ label: "Week", usedPercent: 10 }, NOW), undefined);
  assert.equal(paceOf({ label: "Week", usedPercent: 10, windowMinutes: 10080 }, NOW), undefined);

  const exhausted = weekly(10, 0);
  assert.equal(paceOf(exhausted, NOW), undefined);
  const notStarted = weekly(10, 7 * 24 + 1);
  assert.equal(paceOf(notStarted, NOW), undefined);
});

test("paceOf reports on-track at even use", () => {
  // Half of a weekly window has passed, half the budget is spent.
  const pace = paceOf(weekly(50, 84), NOW);
  assert.equal(pace?.kind, "on_track");
  assert.equal(Math.round(pace!.evenUsedPercent), 50);
  assert.equal(pace?.runsOutInMs, undefined);
});

test("paceOf treats a small surplus or deficit around even use as on track", () => {
  const justUnder = paceOf(weekly(50 - PACE_ON_TRACK_POINTS, 84), NOW);
  const justOver = paceOf(weekly(50 + PACE_ON_TRACK_POINTS, 84), NOW);
  assert.equal(justUnder?.kind, "on_track");
  assert.equal(justOver?.kind, "on_track");
});

test("paceOf reports spare when spending slower than the window refills", () => {
  const pace = paceOf(weekly(10, 84), NOW);
  assert.equal(pace?.kind, "spare");
  assert.equal(pace?.runsOutInMs, undefined);
});

test("paceOf projects a run-out time when spending faster than the window refills", () => {
  // Half the window passed, 75% spent: the remaining 25% at that rate lasts
  // one third of the elapsed time (84h / 3 = 28h).
  const pace = paceOf(weekly(75, 84), NOW);
  assert.equal(pace?.kind, "fast");
  assert.equal(Math.round(pace!.runsOutInMs! / HOUR), 28);
});

test("paceOf calls fast-but-early instead of guessing a run-out time", () => {
  // 2% of a 168h window has passed with 20% spent: too early to project.
  const pace = paceOf(weekly(20, 168 * 0.98), NOW);
  assert.equal(pace?.kind, "fast");
  assert.equal(pace?.early, true);
  assert.equal(pace?.runsOutInMs, undefined);
});

test("paceOf reports an exhausted window as fast without a projection", () => {
  const pace = paceOf(weekly(100, 84), NOW);
  assert.equal(pace?.kind, "fast");
  assert.equal(pace?.runsOutInMs, undefined);
});

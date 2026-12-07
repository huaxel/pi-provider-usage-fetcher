import assert from "node:assert/strict";
import test from "node:test";
import { parseClaudeRateLimitHeaders } from "../index.ts";

test("parseClaudeRateLimitHeaders reads both subscription windows", () => {
  const windows = parseClaudeRateLimitHeaders({
    "anthropic-ratelimit-unified-5h-utilization": "0.26",
    "anthropic-ratelimit-unified-5h-reset": "1764554400",
    "anthropic-ratelimit-unified-7d-utilization": "0.54",
    "anthropic-ratelimit-unified-7d-reset": "1764900000",
  });

  assert.equal(windows.length, 2);
  assert.equal(windows[0]!.label, "5h");
  assert.equal(windows[0]!.usedPercent, 26); // a fraction, not a percent
  assert.equal(windows[0]!.kind, "session");
  assert.equal(windows[0]!.windowMinutes, 300);
  assert.equal(windows[0]!.resetsAt, new Date(1764554400 * 1000).toISOString());
  assert.equal(windows[1]!.label, "Week");
  assert.equal(windows[1]!.usedPercent, 54);
  assert.equal(windows[1]!.kind, "weekly");
  assert.equal(windows[1]!.windowMinutes, 10080);
});

test("parseClaudeRateLimitHeaders is case-insensitive and accepts a Headers instance", () => {
  const headers = new Headers({
    "Anthropic-Ratelimit-Unified-5h-Utilization": "1",
    "ANTHROPIC-RATELIMIT-UNIFIED-5H-RESET": "1764554400",
  });
  const windows = parseClaudeRateLimitHeaders(headers);
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.usedPercent, 100);
});

test("parseClaudeRateLimitHeaders returns nothing for API-key traffic", () => {
  // An API-key account gets the anthropic-ratelimit-* limit family instead of
  // the unified subscription headers: an absence, never a 0% window.
  const windows = parseClaudeRateLimitHeaders({
    "anthropic-ratelimit-requests-limit": "1000",
    "anthropic-ratelimit-requests-remaining": "999",
    "retry-after": "0",
  });
  assert.deepEqual(windows, []);
});

test("parseClaudeRateLimitHeaders keeps a window without a reset header", () => {
  const windows = parseClaudeRateLimitHeaders({ "anthropic-ratelimit-unified-7d-utilization": "0.1" });
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.resetsAt, undefined);
  assert.equal(windows[0]!.resetsIn, undefined);
});

test("parseClaudeRateLimitHeaders drops a window whose utilization is unreadable", () => {
  const windows = parseClaudeRateLimitHeaders({
    "anthropic-ratelimit-unified-5h-utilization": "n/a",
    "anthropic-ratelimit-unified-5h-reset": "1764554400",
  });
  assert.deepEqual(windows, []);
});

test("parseClaudeRateLimitHeaders clamps a utilization above the limit", () => {
  const windows = parseClaudeRateLimitHeaders({ "anthropic-ratelimit-unified-7d-utilization": "1.4" });
  assert.equal(windows[0]!.usedPercent, 100);
});

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fetchCodexUsageFromAppServer,
  fetchProviderUsage,
  parseAppServerRateLimits,
  parseAppServerWindow,
} from "../index.ts";

/** The real payload shape, trimmed to the fields the adapter reads. */
const RATE_LIMITS = {
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1796890897 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    planType: "prolite",
    rateLimitReachedType: null,
  },
  rateLimitResetCredits: {
    availableCount: 2,
    credits: [
      { status: "available", expiresAt: 1797114918 },
      { status: "available", expiresAt: 1798265210 },
      { status: "used", expiresAt: 1790000000 },
    ],
  },
};

test("parseAppServerRateLimits labels the window by its reported duration", () => {
  // On a weekly-primary plan the first slot is a week, not the old hardcoded 5h.
  const snapshot = parseAppServerRateLimits(RATE_LIMITS, 1);
  assert.equal(snapshot.provider, "Codex");
  assert.equal(snapshot.windows.length, 1);
  assert.equal(snapshot.windows[0]!.label, "Week");
  assert.equal(snapshot.windows[0]!.usedPercent, 61);
  assert.equal(snapshot.windows[0]!.windowMinutes, 10080);
  assert.equal(snapshot.windows[0]!.kind, "weekly");
  assert.equal(snapshot.windows[0]!.resetsAt, new Date(1796890897 * 1000).toISOString());
  assert.equal(snapshot.plan, "prolite");
  assert.equal(snapshot.error, undefined);
});

test("parseAppServerRateLimits reads credits and banked resets", () => {
  const snapshot = parseAppServerRateLimits(RATE_LIMITS, 1);
  assert.equal(snapshot.credits?.balance, "0");
  assert.equal(snapshot.credits?.hasCredits, false);
  assert.equal(snapshot.credits?.unlimited, false);
  // Three entries, one of them spent: the count is the provider's own.
  assert.equal(snapshot.resetCredits?.available, 2);
  // The soonest *available* expiry, not the earlier used one.
  assert.equal(snapshot.resetCredits?.nextExpiresAt, new Date(1797114918 * 1000).toISOString());
});

test("parseAppServerRateLimits reports both windows when a plan has two", () => {
  const snapshot = parseAppServerRateLimits({
    rateLimits: {
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1796890897 },
      secondary: { usedPercent: 45, windowDurationMins: 10080 },
    },
  }, 1);
  assert.deepEqual(snapshot.windows.map((w) => w.label), ["5h", "Week"]);
  assert.equal(snapshot.windows[0]!.kind, "session");
  assert.equal(snapshot.windows[1]!.resetsAt, undefined);
});

test("parseAppServerRateLimits never invents a window", () => {
  const empty = parseAppServerRateLimits({ rateLimits: { primary: null, secondary: null } }, 1);
  assert.deepEqual(empty.windows, []);
  assert.equal(empty.error, "invalid-response");

  const malformed = parseAppServerRateLimits("nope", 1);
  assert.deepEqual(malformed.windows, []);
  assert.equal(malformed.error, "invalid-response");
});

test("parseAppServerWindow ignores a window without a usable percentage", () => {
  assert.equal(parseAppServerWindow({ windowDurationMins: 10080 }, "Primary"), undefined);
  assert.equal(parseAppServerWindow(null, "Primary"), undefined);
  const clamped = parseAppServerWindow({ usedPercent: 140, windowDurationMins: 300 }, "Primary");
  assert.equal(clamped?.usedPercent, 100);
});

/** A stand-in for `codex app-server` that speaks the same line-delimited JSON. */
function writeStubBinary(dir: string, body: string): string {
  const path = join(dir, "codex");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const STUB_SCRIPT = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
  if (message.method === "initialize") return reply({});
  if (message.method === "account/rateLimits/read") return reply(${JSON.stringify(RATE_LIMITS)});
  reply({});
});
`;

test("fetchCodexUsageFromAppServer reads usage through the local CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-app-server-"));
  try {
    const binary = writeStubBinary(dir, STUB_SCRIPT);
    const snapshot = await fetchCodexUsageFromAppServer({ codexBinary: binary, timeoutMs: 5_000 });

    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows[0]!.usedPercent, 61);
    assert.equal(snapshot.resetCredits?.available, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchCodexUsageFromAppServer reports a missing CLI instead of throwing", async () => {
  const snapshot = await fetchCodexUsageFromAppServer({
    codexBinary: join(tmpdir(), "definitely-not-codex"),
    timeoutMs: 2_000,
  });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "codex-cli-not-found");
});

test("fetchCodexUsageFromAppServer ignores non-object JSON lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-app-server-"));
  try {
    const noisyScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  // A stray JSON null/array/number/string is valid JSON but not a protocol message.
  process.stdout.write("null\\n");
  process.stdout.write("[1,2]\\n");
  process.stdout.write("42\\n");
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== "object" || message.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
  if (message.method === "initialize") return reply({});
  if (message.method === "account/rateLimits/read") return reply(${JSON.stringify(RATE_LIMITS)});
  reply({});
});
`;
    const binary = writeStubBinary(dir, noisyScript);
    const snapshot = await fetchCodexUsageFromAppServer({ codexBinary: binary, timeoutMs: 5_000 });

    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows[0]!.usedPercent, 61);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchCodexUsageFromAppServer reports a request timeout as timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-app-server-"));
  try {
    const silentScript = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", () => {});
`;
    const binary = writeStubBinary(dir, silentScript);
    const snapshot = await fetchCodexUsageFromAppServer({ codexBinary: binary, timeoutMs: 100 });
    assert.equal(snapshot.error, "timeout");
    assert.deepEqual(snapshot.windows, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchCodexUsageFromAppServer reports a JSON-RPC error as unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-app-server-"));
  try {
    const errorScript = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== "object" || message.id === undefined) return;
  process.stdout.write(JSON.stringify({ id: message.id, error: { message: "nope" } }) + "\\n");
});
`;
    const binary = writeStubBinary(dir, errorScript);
    const snapshot = await fetchCodexUsageFromAppServer({ codexBinary: binary, timeoutMs: 1_000 });
    assert.equal(snapshot.error, "unavailable");
    assert.deepEqual(snapshot.windows, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchProviderUsage only spawns the CLI when the source is asked for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-app-server-"));
  try {
    const binary = writeStubBinary(dir, STUB_SCRIPT);
    const snapshot = await fetchProviderUsage("codex", { codexSource: "app-server", codexBinary: binary });
    assert.equal(snapshot?.windows[0]!.label, "Week");
    assert.equal(snapshot?.resetCredits?.available, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

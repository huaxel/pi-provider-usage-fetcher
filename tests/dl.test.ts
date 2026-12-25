import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_DL_BASE_URL,
  detectProvider,
  dlKeyFilePath,
  fetchDlUsage,
  normalizeDlBaseUrl,
  parseDlUsage,
} from "../index.ts";

const RESET = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();

function usagePayload() {
  return {
    plan: "plus",
    resetsAt: RESET,
    budget: {
      usedUnits: 33_369_794,
      limitUnits: 38_460_000,
      usedShare: 0.8676,
      sharePct: 86.7,
      left: 79_410_390,
    },
  };
}

test("detectProvider recognizes dl and its CLI name", () => {
  assert.equal(detectProvider("dl"), "dl");
  assert.equal(detectProvider("directionallylocal"), "dl");
});

test("normalizeDlBaseUrl accepts origins and /v1 suffixes", () => {
  assert.equal(normalizeDlBaseUrl(undefined), undefined);
  assert.equal(normalizeDlBaseUrl("not a url"), undefined);
  assert.equal(normalizeDlBaseUrl("https://api.dl.new/v1/"), "https://api.dl.new");
  assert.equal(normalizeDlBaseUrl("https://gateway.example"), "https://gateway.example");
  assert.equal(DEFAULT_DL_BASE_URL, "https://api.dl.new");
});

test("parseDlUsage builds one weekly window", () => {
  const windows = parseDlUsage(usagePayload());
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.label, "Week");
  assert.equal(windows[0]!.kind, "weekly");
  assert.equal(windows[0]!.windowMinutes, 10_080);
  assert.equal(windows[0]!.usedPercent, 86.7);
  assert.equal(windows[0]!.resetsAt, RESET);
  assert.match(windows[0]!.resetsIn ?? "", /^\d+d/);
  assert.deepEqual(parseDlUsage({}), []);
});

test("parseDlUsage falls back to usedShare and tolerates a bad reset", () => {
  const windows = parseDlUsage({
    resetsAt: "not-a-date",
    budget: { usedShare: 0.25, sharePct: null },
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.usedPercent, 25);
  assert.equal(windows[0]!.resetsAt, undefined);
  assert.equal(windows[0]!.resetsIn, undefined);
});

test("fetchDlUsage uses DL_API_KEY and reports the weekly budget", async () => {
  const previousKey = process.env.DL_API_KEY;
  const previousBase = process.env.DL_BASE_URL;
  process.env.DL_API_KEY = "dl_sk_env";
  delete process.env.DL_BASE_URL;
  try {
    let url = "";
    let headers: Record<string, string> = {};
    const snapshot = await fetchDlUsage({
      fetchImpl: async (input, init) => {
        url = String(input);
        headers = init?.headers as Record<string, string>;
        return Response.json(usagePayload());
      },
    });
    assert.equal(url, "https://api.dl.new/v1/usage");
    assert.equal(headers.authorization, "Bearer dl_sk_env");
    assert.equal(headers["x-dl-harness"], "pi");
    assert.equal(snapshot.provider, "dl");
    assert.equal(snapshot.plan, "Plus");
    assert.equal(snapshot.windows[0]!.usedPercent, 86.7);
    assert.equal(snapshot.error, undefined);
  } finally {
    if (previousKey === undefined) delete process.env.DL_API_KEY;
    else process.env.DL_API_KEY = previousKey;
    if (previousBase === undefined) delete process.env.DL_BASE_URL;
    else process.env.DL_BASE_URL = previousBase;
  }
});

test("fetchDlUsage reads the key written by dl login", async () => {
  const previousKey = process.env.DL_API_KEY;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  delete process.env.DL_API_KEY;
  const dir = mkdtempSync(join(tmpdir(), "dl-quota-"));
  process.env.XDG_CONFIG_HOME = dir;
  try {
    mkdirSync(join(dir, "directionallylocal"), { recursive: true });
    writeFileSync(
      dlKeyFilePath(),
      JSON.stringify({ version: 1, key: "dl_sk_file", baseUrl: "https://api.dl.new/v1", plan: "plus" }),
    );
    let headers: Record<string, string> = {};
    const snapshot = await fetchDlUsage({
      fetchImpl: async (_input, init) => {
        headers = init?.headers as Record<string, string>;
        return Response.json(usagePayload());
      },
    });
    assert.equal(headers.authorization, "Bearer dl_sk_file");
    assert.equal(snapshot.windows.length, 1);
  } finally {
    if (previousKey === undefined) delete process.env.DL_API_KEY;
    else process.env.DL_API_KEY = previousKey;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchDlUsage reports missing and expired credentials without throwing", async () => {
  const previousKey = process.env.DL_API_KEY;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  delete process.env.DL_API_KEY;
  const dir = mkdtempSync(join(tmpdir(), "dl-quota-none-"));
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const noAuth = await fetchDlUsage({
      apiKey: "",
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    assert.equal(noAuth.error, "no-auth");
    assert.deepEqual(noAuth.windows, []);

    const expired = await fetchDlUsage({
      apiKey: "dl_sk_expired",
      fetchImpl: async () => new Response("", { status: 401 }),
    });
    assert.equal(expired.error, "auth-expired");
  } finally {
    if (previousKey === undefined) delete process.env.DL_API_KEY;
    else process.env.DL_API_KEY = previousKey;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ROUTERPLUS_CONSOLE_PASS_URL,
  ROUTERPLUS_DEFAULT_BASE_URL,
  fetchRouterPlusActivityPassUsage,
  fetchRouterPlusUsage,
  inferPassPlan,
  nextRenewalDate,
  parseRouterPlusPassPage,
  parseRouterPlusUsage,
  fetchRouterPlusKeyRpm,
  passPeriodFor,
  passPeriodStart,
  recordRouterPlusHeaders,
  resetRouterPlusUsageState,
  resolveRouterPlusManagementKey,
  resolveRouterPlusPassConfig,
  resolveRouterPlusSessionCookie,
  routerPlusHeaderState,
} from "../lib/routerplus/routerplus.ts";

const NOW = Date.parse("2026-12-28T10:00:00Z");
const ISOLATED_ENV = {
  HOME: "/nonexistent",
  ROUTERPLUS_MANAGEMENT_KEY_FILE: "/nonexistent",
  ROUTERPLUS_PASS_CONFIG_FILE: "/nonexistent",
};

const MAX_PASS_PAGE = `<html data-auth="in"><h2>RouterPlus Pass Max</h2>
    <div class="ps-used">$9.96 <small>of $1,741.27 used</small></div>
    <div class="ps-facts"><span>Includes $241.26 carried over</span><span>Renews February 1 for $50</span></div></html>`;

const PASS_PAYLOAD = {
  balance_usd: 0,
  credited_usd: 0,
  spent_usd: 0,
  recent_attempts: [
    {
      billing_source: "house",
      cost_usd: 0,
      inference_cost_usd: 0.05,
      at: "2026-12-28T09:00:00Z",
    },
    {
      billing_source: "house",
      cost_usd: 0,
      inference_cost_usd: 0.01,
      at: "2026-11-30T09:00:00Z",
    },
    {
      billing_source: "house",
      cost_usd: 0.02,
      inference_cost_usd: 0.02,
      at: "2026-12-28T09:30:00Z",
    },
  ],
};

test("parseRouterPlusUsage parses pass attempts and observed headers", () => {
  const snapshot = parseRouterPlusUsage(PASS_PAYLOAD, NOW, {
    env: {},
    observed: { maxRpm: 112, maxTpm: 11_103_699 },
    headers: { remainingRpm: 112, remainingTpm: 11_103_699, observedAt: NOW },
  });
  assert.equal(snapshot.provider, "routerplus");
  assert.equal(snapshot.plan, "Pass Plus · $0.05 of $260 (recent 3)");
  assert.equal(snapshot.windows[0]!.label, "Pass $0.05");
  assert.ok(Math.abs(snapshot.windows[0]!.usedPercent - (0.05 / 260) * 100) < 1e-9);
  assert.equal(snapshot.windows[1]!.label, "RPM");
  assert.ok(Math.abs(snapshot.windows[1]!.usedPercent - (100 - (112 / 120) * 100)) < 1e-9);
  assert.equal(snapshot.windows[2]!.label, "TPM");
  assert.ok(Math.abs(snapshot.windows[2]!.usedPercent - (100 - (11_103_699 / 12_000_000) * 100)) < 1e-9);
});

test("parseRouterPlusUsage handles credits and invalid responses", () => {
  const credit = parseRouterPlusUsage(
    { balance_usd: 12, credited_usd: 20, spent_usd: 8 },
    NOW,
    { env: {} },
  );
  assert.equal(credit.plan, "Credit");
  assert.equal(credit.windows[0]!.usedPercent, 40);
  assert.deepEqual(credit.credits, { balance: "12.00" });
  assert.equal(parseRouterPlusUsage(null).error, "invalid-response");
});

test("parseRouterPlusPassPage reads the console pass page", () => {
  const html = `<!doctype html><html data-auth="in"><h2>RouterPlus Pass Plus</h2>
    <div class="ps-used">$14.06 <small>of $312 used</small></div>
    <div class="ps-facts"><span>Renews January 26 for $10</span><span>Card ending 5881</span></div></html>`;
  assert.deepEqual(parseRouterPlusPassPage(html), {
    planName: "Pass Plus",
    usedUsd: 14.06,
    allowanceUsd: 312,
    renewalDay: 26,
    renews: "January 26 for $10",
  });
  // The real card groups thousands once the pass carries credit over, so the
  // allowance has to survive a comma.
  assert.deepEqual(parseRouterPlusPassPage(MAX_PASS_PAGE), {
    planName: "Pass Max",
    usedUsd: 9.96,
    allowanceUsd: 1741.27,
    carriedOverUsd: 241.26,
    renewalDay: 1,
    renews: "February 1 for $50",
  });
  assert.equal(parseRouterPlusPassPage('<html data-auth="out"></html>'), undefined);

  const exact = parseRouterPlusUsage(PASS_PAYLOAD, NOW, {
    env: {},
    observed: { maxRpm: 112, maxTpm: 11_103_699 },
    headers: { remainingRpm: 112, remainingTpm: 11_103_699, observedAt: NOW },
    passPage: parseRouterPlusPassPage(html),
  });
  assert.equal(exact.plan, "Pass Plus · $14.06 of $312 · renews January 26 for $10");
  assert.equal(exact.windows[0]!.label, "Pass $14.06");
});

test("RouterPlus credential and pass config resolution", () => {
  const dir = mkdtempSync(join(tmpdir(), "routerplus-"));
  try {
    assert.equal(
      resolveRouterPlusSessionCookie(
        { ...ISOLATED_ENV, ROUTERPLUS_SESSION_COOKIE: "a=b" },
        "/nonexistent",
      ),
      "a=b",
    );
    const sessionFile = join(dir, "session.json");
    writeFileSync(sessionFile, JSON.stringify({ cookie: "file=cookie" }));
    assert.equal(
      resolveRouterPlusSessionCookie(ISOLATED_ENV, "/nonexistent", sessionFile),
      "file=cookie",
    );
    assert.equal(
      resolveRouterPlusManagementKey(
        { ...ISOLATED_ENV, ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test" },
        "/nonexistent",
      ),
      "tm_mk_test",
    );
    assert.deepEqual(
      resolveRouterPlusPassConfig({
        ...ISOLATED_ENV,
        ROUTERPLUS_PASS_RENEWAL_DAY: "26",
        ROUTERPLUS_PASS_ALLOWANCE_USD: "312",
        ROUTERPLUS_PASS_PLAN: "Pass Plus",
      }),
      { renewalDay: 26, allowanceUsd: 312, planName: "Pass Plus" },
    );
    assert.equal(passPeriodStart(NOW, 26).toISOString().slice(0, 10), "2026-12-26");
    assert.equal(
      passPeriodStart(Date.parse("2027-01-10T00:00:00Z"), 26).toISOString().slice(0, 10),
      "2026-12-26",
    );
    assert.equal(
      passPeriodStart(Date.parse("2027-01-26T00:00:00Z"), 26).toISOString().slice(0, 10),
      "2027-01-26",
    );
    assert.equal(nextRenewalDate(NOW, 26)?.toISOString().slice(0, 10), "2027-01-26");
    assert.equal(inferPassPlan({}, { maxRpm: 0, maxTpm: 0 }).id, "pass");
    assert.equal(inferPassPlan({}, { maxRpm: 61, maxTpm: 0 }).id, "plus");
    assert.equal(inferPassPlan({}, { maxRpm: 121, maxTpm: 0 }).id, "max");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RouterPlus header state is retained and ignores other providers", () => {
  resetRouterPlusUsageState();
  recordRouterPlusHeaders(
    {
      "x-tm-provider": "routerplus",
      "x-tm-remaining-rpm": "112",
      "x-tm-remaining-tpm": "11000000",
    },
    NOW,
  );
  assert.equal(routerPlusHeaderState().last?.remainingRpm, 112);
  recordRouterPlusHeaders({ "x-tm-provider": "other", "x-tm-remaining-rpm": "999" }, NOW + 1);
  assert.equal(routerPlusHeaderState().last?.remainingRpm, 112);
  resetRouterPlusUsageState();
  assert.equal(routerPlusHeaderState().last, undefined);
});

test("fetchRouterPlusActivityPassUsage sums monthly activity tokens", async () => {
  const env = {
    ...ISOLATED_ENV,
    ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test",
    ROUTERPLUS_PASS_RENEWAL_DAY: "26",
  };
  const urls: string[] = [];
  const pass = await fetchRouterPlusActivityPassUsage({
    env,
    now: () => NOW,
    fetchImpl: async (input) => {
      urls.push(String(input));
      return Response.json({
        data: [
          {
            input_tokens: 1_000_000,
            cached_input_tokens: 0,
            output_tokens: 0,
          },
        ],
      });
    },
  });
  assert.match(urls[0]!, /\/activity\?/);
  assert.equal(pass?.planName, "Pass");
  assert.equal(pass?.allowanceUsd, 125);
  assert.ok(Math.abs((pass?.usedUsd ?? 0) - 0.3) < 1e-9);
  assert.equal(pass?.renews, "January 26");
});

test("fetchRouterPlusUsage fetches usage and falls back to the pass page", async () => {
  resetRouterPlusUsageState();
  const dir = mkdtempSync(join(tmpdir(), "routerplus-fetch-"));
  try {
    const env = {
      ...ISOLATED_ENV,
      HOME: dir,
      ROUTERPLUS_API_KEY: "rpa_test",
      ROUTERPLUS_SESSION_COOKIE: "session=pass",
    };
    const urls: string[] = [];
    const snapshot = await fetchRouterPlusUsage({
      env,
      now: () => NOW,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url === `${ROUTERPLUS_DEFAULT_BASE_URL}/usage`) return Response.json(PASS_PAYLOAD);
        if (url === ROUTERPLUS_CONSOLE_PASS_URL) {
          return new Response(
            `<html data-auth="in"><h2>RouterPlus Pass Plus</h2>
             <div class="ps-used">$14.06 <small>of $312 used</small></div>
             <div class="ps-facts"><span>Renews January 26 for $10</span></div></html>`,
            { status: 200 },
          );
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    assert.deepEqual(urls, [`${ROUTERPLUS_DEFAULT_BASE_URL}/usage`, ROUTERPLUS_CONSOLE_PASS_URL]);
    assert.equal(snapshot.plan, "Pass Plus · $14.06 of $312 · renews January 26 for $10");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchRouterPlusUsage prefers the console page over estimates and config", async () => {
  resetRouterPlusUsageState();
  const dir = mkdtempSync(join(tmpdir(), "routerplus-console-"));
  try {
    mkdirSync(join(dir, ".config", "routerplus"), { recursive: true });
    writeFileSync(
      join(dir, ".config", "routerplus", "pass.json"),
      JSON.stringify({ renewalDay: 26, allowanceUsd: 312, planName: "Pass Plus" }),
    );
    const env = {
      ...ISOLATED_ENV,
      HOME: dir,
      ROUTERPLUS_PASS_CONFIG_FILE: "",
      ROUTERPLUS_API_KEY: "rpa_test",
      ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test",
      ROUTERPLUS_SESSION_COOKIE: "session=pass",
    };
    const urls: string[] = [];
    const now = Date.parse("2027-01-02T18:30:00Z");
    const snapshot = await fetchRouterPlusUsage({
      env,
      now: () => now,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url === `${ROUTERPLUS_DEFAULT_BASE_URL}/usage`) return Response.json(PASS_PAYLOAD);
        if (url === ROUTERPLUS_CONSOLE_PASS_URL) return new Response(MAX_PASS_PAGE, { status: 200 });
        throw new Error(`unexpected url: ${url}`);
      },
    });
    // The console answered, so neither the token-priced estimate nor the stale
    // local pass config is consulted.
    assert.deepEqual(urls, [`${ROUTERPLUS_DEFAULT_BASE_URL}/usage`, ROUTERPLUS_CONSOLE_PASS_URL]);
    assert.equal(snapshot.plan, "Pass Max · $9.96 of $1,741.27 · renews February 1 for $50");
    assert.equal(snapshot.windows[0]!.label, "Pass $9.96");
    assert.equal(snapshot.windows[0]!.resetsAt, "2027-02-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchRouterPlusUsage reports missing and expired keys", async () => {
  const noAuth = await fetchRouterPlusUsage({
    env: ISOLATED_ENV,
    agentDir: "/nonexistent",
    fetchImpl: async () => { throw new Error("must not fetch"); },
  });
  assert.equal(noAuth.error, "no-auth");

  const expired = await fetchRouterPlusUsage({
    apiKey: "rpa_bad",
    env: ISOLATED_ENV,
    fetchImpl: async () => new Response("", { status: 401 }),
  });
  assert.equal(expired.error, "auth-expired");
});

test("passPeriodFor spans the calendar cycle the console reports", () => {
  const now = Date.parse("2027-01-02T12:00:00Z");
  const period = passPeriodFor(now);
  assert.equal(period.startMs, Date.parse("2027-01-01T00:00:00Z"));
  assert.equal(period.endMs, Date.parse("2027-02-01T00:00:00Z"));
  assert.equal(period.renewalDay, undefined);
  const offset = passPeriodFor(now, 26);
  assert.equal(offset.startMs, Date.parse("2026-12-26T00:00:00Z"));
});

test("passPeriodFor rolls over at the month boundary", () => {
  const lastDay = passPeriodFor(Date.parse("2027-01-31T23:59:00Z"));
  assert.equal(lastDay.startMs, Date.parse("2027-01-01T00:00:00Z"));
  assert.equal(lastDay.endMs, Date.parse("2027-02-01T00:00:00Z"));
  const newCycle = passPeriodFor(Date.parse("2027-02-01T00:01:00Z"));
  assert.equal(newCycle.startMs, Date.parse("2027-02-01T00:00:00Z"));
  assert.equal(newCycle.endMs, Date.parse("2027-03-01T00:00:00Z"));
  // A February cycle is shorter than January, so the window length must follow it.
  assert.equal((newCycle.endMs - newCycle.startMs) / 86_400_000, 28);
});

test("fetchRouterPlusActivityPassUsage sums only the current cycle", async () => {
  const env = { ...ISOLATED_ENV, ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test" };
  const now = Date.parse("2027-01-02T12:00:00Z");
  const urls: string[] = [];
  const pass = await fetchRouterPlusActivityPassUsage({
    env,
    now: () => now,
    fetchImpl: async (input) => {
      urls.push(String(input));
      return Response.json({
        data: [
          { date: "2026-12-20", attempts: 3, input_tokens: 10_000_000, cached_input_tokens: 0, output_tokens: 0 },
          { date: "2027-01-02", attempts: 7, input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 },
        ],
      });
    },
  });
  assert.match(urls[0]!, /from=2027-01-01/);
  assert.equal(pass?.period?.startMs, Date.parse("2027-01-01T00:00:00Z"));
  assert.equal(pass?.renews, "February 1");
  assert.ok(Math.abs((pass?.usedUsd ?? 0) - 0.3) < 1e-9);
});

test("fetchRouterPlusKeyRpm reads the tier the key carries", async () => {
  const env = { ...ISOLATED_ENV, ROUTERPLUS_API_KEY: "rpa_test" };
  const urls: string[] = [];
  const rpm = await fetchRouterPlusKeyRpm({
    env,
    fetchImpl: async (input) => {
      urls.push(String(input));
      return Response.json({ data: { label: "DeepSeek Pass", rate_limit: { requests: 300, interval: "1m" } } });
    },
  });
  assert.equal(rpm, 300);
  assert.match(urls[0]!, /\/key$/);
});

test("fetchRouterPlusActivityPassUsage prices the tier from the key when no header exists", async () => {
  resetRouterPlusUsageState();
  const env = { ...ISOLATED_ENV, ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test", ROUTERPLUS_API_KEY: "rpa_test" };
  const now = Date.parse("2027-01-02T12:00:00Z");
  const base = ROUTERPLUS_DEFAULT_BASE_URL;
  const pass = await fetchRouterPlusActivityPassUsage({
    env,
    now: () => now,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === base + "/key") return Response.json({ data: { rate_limit: { requests: 300 } } });
      return Response.json({
        data: [{ date: "2027-01-02", attempts: 1, input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 }],
      });
    },
  });
  assert.equal(pass?.planName, "Pass Max");
  assert.equal(pass?.allowanceUsd, 1500);
  assert.ok(Math.abs((pass?.usedUsd ?? 0) - 0.3) < 1e-9);
});

test("parseRouterPlusUsage times the pass window from the cycle", () => {
  const period = passPeriodFor(Date.parse("2027-01-02T12:00:00Z"));
  const snapshot = parseRouterPlusUsage(PASS_PAYLOAD, Date.parse("2027-01-02T12:00:00Z"), {
    env: {},
    passPeriod: period,
  });
  const window = snapshot.windows[0]!;
  assert.equal(window.windowMinutes, 44_640);
  assert.equal(window.resetsAt, "2027-02-01T00:00:00.000Z");
  assert.equal(window.resetsIn, "29d12h");
  assert.equal(window.label, "Pass $0.00");
});

test("fetchRouterPlusUsage emits a timed pass window on the calendar cycle", async () => {
  resetRouterPlusUsageState();
  const env = {
    ...ISOLATED_ENV,
    ROUTERPLUS_API_KEY: "rpa_test",
    ROUTERPLUS_MANAGEMENT_KEY: "tm_mk_test",
  };
  const base = ROUTERPLUS_DEFAULT_BASE_URL;
  const snapshot = await fetchRouterPlusUsage({
    env,
    now: () => NOW,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === base + "/usage") return Response.json(PASS_PAYLOAD);
      if (url === base + "/key") return Response.json({ data: { rate_limit: { requests: 300 } } });
      return Response.json({
        data: [{ date: "2026-12-28", attempts: 4, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }],
      });
    },
  });
  const window = snapshot.windows[0]!;
  assert.equal(snapshot.error, undefined);
  assert.equal(window.resetsAt, "2027-01-01T00:00:00.000Z");
  assert.ok((window.windowMinutes ?? 0) > 44_000);
  assert.match(snapshot.plan ?? "", /renews January 1/);
});

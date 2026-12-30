import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    renews: "January 26 for $10",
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

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  buildCommandCodeWindows,
  fetchCommandCodeUsage,
  fetchCursorUsage,
  fetchProviderUsage,
  parseCommandCodeCredits,
  parseCommandCodeSubscription,
  resolveCommandCodeCookieHeader,
  resolveCursorCookieHeader,
  cursorCookieFromAccessToken,
  parseCursorUsageSummary,
} from "../index.ts";

let tmpDir: string;
let savedAgentDir: string | undefined;
let savedFetch: typeof globalThis.fetch | undefined;

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "provider-usage-test-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = tmpDir;
});

after(async () => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedFetch) globalThis.fetch = savedFetch;
  else delete (globalThis as Record<string, unknown>).fetch;
  await rm(tmpDir, { recursive: true, force: true });
});

test("parseCursorUsageSummary keeps fractional percent units", () => {
  const windows = parseCursorUsageSummary({
    billingCycleEnd: "2026-06-01T00:00:00.000Z",
    individualUsage: {
      plan: {
        totalPercentUsed: 0.40625,
        autoPercentUsed: 0.36,
        apiPercentUsed: 12.5,
      },
    },
  });
  assert.equal(windows[0]!.label, "Plan");
  assert.equal(windows[0]!.slot, "primary");
  assert.equal(windows[1]!.slot, "secondary");
  assert.equal(windows[2]!.slot, "tertiary");
  assert.equal(windows[0]!.usedPercent, 0.40625);
});

test("parseCursorUsageSummary omits the plan window when no data is present", () => {
  assert.deepEqual(parseCursorUsageSummary({}), []);
  assert.deepEqual(parseCursorUsageSummary({ individualUsage: { plan: {} } }), []);
});

test("parseCursorUsageSummary supports agentq labels", () => {
  const windows = parseCursorUsageSummary({
    billingCycleEnd: "2026-06-01T00:00:00.000Z",
    individualUsage: {
      plan: { totalPercentUsed: 50, autoPercentUsed: 60, apiPercentUsed: 40 },
    },
  }, "agentq");
  assert.deepEqual(windows.map((w) => w.label), ["total", "auto-composer", "api-models"]);
});

test("buildCommandCodeWindows omits Month when the plan total is unknown", () => {
  const credits = parseCommandCodeCredits({ credits: { monthlyCredits: 8.5 } });
  assert.deepEqual(buildCommandCodeWindows(credits, {}), []);
});

test("parseCommandCodeCredits reads rolling windows", () => {
  const credits = parseCommandCodeCredits({
    credits: { monthlyCredits: 8.5 },
    windowLimits: {
      fiveHour: { cap: 3, used: 0.75, resetAt: 1_780_000_000_000 },
      weekly: { cap: 15, used: 1.5, resetAt: 1_780_100_000_000 },
    },
  });
  assert.equal(credits.fiveHour?.usedPercent, 25);
  assert.equal(credits.fiveHour?.windowMinutes, 300);
  assert.equal(credits.fiveHour?.kind, "session");
  assert.equal(credits.weekly?.windowMinutes, 10_080);
  assert.equal(credits.weekly?.kind, "weekly");
});

test("resolveCursorCookieHeader prefers quota-sessions.json", async () => {
  await writeFile(
    join(tmpDir, "quota-sessions.json"),
    JSON.stringify({ cursor: { cookie: "WorkosCursorSessionToken=from-sessions" } }),
    "utf-8",
  );
  await writeFile(
    join(tmpDir, "auth.json"),
    JSON.stringify({ cursor: { cookie: "WorkosCursorSessionToken=from-auth" } }),
    "utf-8",
  );
  assert.equal(await resolveCursorCookieHeader(), "WorkosCursorSessionToken=from-sessions");
});

test("resolveCursorCookieHeader prefers env over auth.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-cookie-"));
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  const savedEnv = process.env.CURSOR_COOKIE;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    await writeFile(
      join(dir, "auth.json"),
      JSON.stringify({ cursor: { cookie: "WorkosCursorSessionToken=from-auth" } }),
      "utf-8",
    );
    process.env.CURSOR_COOKIE = "WorkosCursorSessionToken=from-env";
    assert.equal(await resolveCursorCookieHeader(), "WorkosCursorSessionToken=from-env");
  } finally {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    if (savedEnv === undefined) delete process.env.CURSOR_COOKIE;
    else process.env.CURSOR_COOKIE = savedEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchProviderUsage threads fetch options to cursor", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-dispatch-"));
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  const savedEnv = process.env.CURSOR_COOKIE;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.CURSOR_COOKIE = "WorkosCursorSessionToken=from-env";
    const snapshot = await fetchProviderUsage("cursor", {
      timeoutMs: 50,
      fetchImpl: async () =>
        Response.json({
          billingCycleEnd: "2026-06-01T00:00:00.000Z",
          individualUsage: { plan: { totalPercentUsed: 25 } },
        }),
    });
    assert.equal(snapshot?.windows[0]?.usedPercent, 25);
  } finally {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    if (savedEnv === undefined) delete process.env.CURSOR_COOKIE;
    else process.env.CURSOR_COOKIE = savedEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveCursorCookieHeader reads the desktop app token through sqlite3", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-sqlite-"));
  const binDir = join(dir, "bin");
  const dbDir = join(dir, "config", "Cursor", "User", "globalStorage");
  const saved = {
    dir: process.env.PI_CODING_AGENT_DIR,
    xdg: process.env.XDG_CONFIG_HOME,
    path: process.env.PATH,
    cookie: process.env.CURSOR_COOKIE,
    codexbar: process.env.CODEXBAR_CONFIG,
  };
  try {
    await mkdir(binDir, { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(join(dir, "agent"), { recursive: true });
    await writeFile(join(dbDir, "state.vscdb"), "", "utf-8");
    const payload = Buffer.from(JSON.stringify({
      sub: "user|abc123",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })).toString("base64url");
    const token = `header.${payload}.signature`;
    const sqlite = join(binDir, "sqlite3");
    await writeFile(sqlite, `#!/bin/sh\nprintf '%s' '${token}'\n`, "utf-8");
    await chmod(sqlite, 0o755);

    process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    process.env.PATH = `${binDir}:${saved.path ?? ""}`;
    delete process.env.CURSOR_COOKIE;
    process.env.CODEXBAR_CONFIG = join(dir, "missing-codexbar.json");

    assert.equal(
      await resolveCursorCookieHeader(),
      `WorkosCursorSessionToken=abc123%3A%3A${token}`,
    );
  } finally {
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
    if (saved.cookie === undefined) delete process.env.CURSOR_COOKIE;
    else process.env.CURSOR_COOKIE = saved.cookie;
    if (saved.codexbar === undefined) delete process.env.CODEXBAR_CONFIG;
    else process.env.CODEXBAR_CONFIG = saved.codexbar;
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchCommandCodeUsage reports an empty Bearer response as invalid-response", async () => {
  const dir = await mkdtemp(join(tmpdir(), "commandcode-empty-"));
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  const savedCookie = process.env.COMMANDCODE_COOKIE;
  const savedCodexBar = process.env.CODEXBAR_CONFIG;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.COMMANDCODE_COOKIE;
    process.env.CODEXBAR_CONFIG = join(dir, "missing-codexbar.json");
    const snapshot = await fetchCommandCodeUsage({
      apiKey: "tok",
      fetchImpl: async () => Response.json({}),
    });
    assert.equal(snapshot.error, "invalid-response");
    assert.deepEqual(snapshot.windows, []);
  } finally {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    if (savedCookie === undefined) delete process.env.COMMANDCODE_COOKIE;
    else process.env.COMMANDCODE_COOKIE = savedCookie;
    if (savedCodexBar === undefined) delete process.env.CODEXBAR_CONFIG;
    else process.env.CODEXBAR_CONFIG = savedCodexBar;
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchCommandCodeUsage uses configured session cookie", async () => {
  await writeFile(
    join(tmpDir, "quota-sessions.json"),
    JSON.stringify({
      commandcode: { cookie: "__Secure-better-auth.session_token=session-token-value" },
    }),
    "utf-8",
  );

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    assert.match(headers?.Cookie ?? "", /session-token-value/);
    if (url.includes("/internal/billing/credits")) {
      return Response.json({
        credits: { monthlyCredits: 5 },
        windowLimits: { fiveHour: { cap: 2, used: 1, resetAt: 1_780_000_000_000 } },
      });
    }
    if (url.includes("/internal/billing/subscriptions")) {
      return Response.json({ success: true, data: null });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const snapshot = await fetchCommandCodeUsage();
  assert.equal(snapshot.provider, "CommandCode");
  assert.equal(snapshot.windows[0]!.label, "5h");
});

test("fetchCommandCodeUsage prefers Bearer token over cookie", async () => {
  await writeFile(join(tmpDir, "quota-sessions.json"), "{}", "utf-8");
  await writeFile(
    join(tmpDir, "auth.json"),
    JSON.stringify({ commandcode: { type: "api_key", key: "bearer-test-token" } }),
    "utf-8",
  );
  const savedKey = process.env.COMMAND_CODE_API_KEY;
  delete process.env.COMMAND_CODE_API_KEY;
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.Authorization, "Bearer bearer-test-token");
      assert.equal(headers?.Cookie, undefined);
      if (url.includes("/alpha/whoami")) {
        return Response.json({ success: true, user: { id: "u1" }, org: null });
      }
      if (url.includes("/alpha/billing/credits")) {
        assert.ok(!url.includes("orgId="), "personal accounts send no orgId");
        return Response.json({
          credits: { monthlyCredits: 30, purchasedCredits: 10, freeCredits: 0 },
          windowLimits: {
            fiveHour: { cap: 10, used: 5 },
            weekly: { cap: 20, used: 5 },
          },
        });
      }
      if (url.includes("/alpha/usage/summary")) {
        return Response.json({ totalCost: 40 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const snapshot = await fetchCommandCodeUsage();
    assert.equal(snapshot.provider, "CommandCode");
    assert.deepEqual(snapshot.windows.map((w) => w.label), ["5h", "Week", "Month"]);
    assert.deepEqual(snapshot.windows.map((w) => w.usedPercent), [50, 25, 50]);
  } finally {
    if (savedKey === undefined) delete process.env.COMMAND_CODE_API_KEY;
    else process.env.COMMAND_CODE_API_KEY = savedKey;
  }
});

test("fetchCommandCodeUsage falls back to cookie when Bearer is rejected", async () => {
  await writeFile(
    join(tmpDir, "quota-sessions.json"),
    JSON.stringify({
      commandcode: { cookie: "__Secure-better-auth.session_token=fallback-session" },
    }),
    "utf-8",
  );
  await writeFile(
    join(tmpDir, "auth.json"),
    JSON.stringify({ "command-code": { key: "stale-bearer-token" } }),
    "utf-8",
  );
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      if (url.includes("/alpha/")) {
        assert.equal(headers?.Authorization, "Bearer stale-bearer-token");
        return new Response("unauthorized", { status: 401 });
      }
      if (url.includes("/internal/billing/credits")) {
        assert.match(headers?.Cookie ?? "", /fallback-session/);
        assert.equal(headers?.Authorization, undefined);
        return Response.json({
          credits: { monthlyCredits: 5 },
          windowLimits: { fiveHour: { cap: 2, used: 1, resetAt: 1_780_000_000_000 } },
        });
      }
      if (url.includes("/internal/billing/subscriptions")) {
        return Response.json({ success: true, data: null });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const snapshot = await fetchCommandCodeUsage();
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows[0]!.label, "5h");
  } finally {
    await writeFile(join(tmpDir, "auth.json"), "{}", "utf-8");
  }
});

test("fetchCursorUsage parses usage-summary response", async () => {
  await writeFile(
    join(tmpDir, "quota-sessions.json"),
    JSON.stringify({ cursor: { cookie: "WorkosCursorSessionToken=test" } }),
    "utf-8",
  );

  globalThis.fetch = async (input) => {
    assert.match(String(input), /cursor\.com\/api\/usage-summary/);
    return Response.json({
      billingCycleEnd: "2026-06-01T00:00:00.000Z",
      individualUsage: {
        plan: { totalPercentUsed: 30, autoPercentUsed: 12, apiPercentUsed: 18 },
      },
    });
  };

  const snapshot = await fetchCursorUsage();
  assert.equal(snapshot.provider, "Cursor");
  assert.deepEqual(snapshot.windows.map((w) => w.label), ["Plan", "Auto", "API"]);
});

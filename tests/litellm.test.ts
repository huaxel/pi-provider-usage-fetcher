import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  budgetDurationMinutes,
  fetchLiteLlmUsage,
  parseLiteLlmUsage,
  resolveLiteLlmBaseUrl,
} from "../lib/litellm/litellm.ts";
import { detectProvider, fetchProviderUsage } from "../lib/provider/dispatch.ts";

test("parseLiteLlmUsage maps the key budget to a window", () => {
  const reset = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
  const snapshot = parseLiteLlmUsage(
    {
      key: "sk-...",
      info: { spend: 25, max_budget: 100, budget_duration: "30d", budget_reset_at: reset },
    },
    1_000,
  );
  assert.equal(snapshot.provider, "litellm");
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.windows.length, 1);
  const [window] = snapshot.windows;
  assert.equal(window!.label, "Budget");
  assert.equal(window!.usedPercent, 25);
  assert.equal(window!.kind, "monthly");
  assert.equal(window!.windowMinutes, 30 * 1440);
  assert.equal(window!.resetsAt, reset);
  assert.equal(typeof window!.resetsIn, "string");
  assert.equal(snapshot.fetchedAt, 1_000);
});

test("parseLiteLlmUsage clamps spend and handles missing budgets", () => {
  const over = parseLiteLlmUsage({ info: { spend: 150, max_budget: 100 } });
  assert.equal(over.windows[0]!.usedPercent, 100);
  assert.equal(over.windows[0]!.kind, "other");
  assert.equal(over.windows[0]!.resetsAt, undefined);

  const unbounded = parseLiteLlmUsage({ info: { spend: 12 } });
  assert.equal(unbounded.error, undefined);
  assert.deepEqual(unbounded.windows, []);

  assert.equal(parseLiteLlmUsage({}).error, "invalid-response");
  assert.equal(parseLiteLlmUsage(null).error, "invalid-response");
  assert.equal(parseLiteLlmUsage({ info: { spend: 1, max_budget: 0 } }).windows.length, 0);

  const hourly = parseLiteLlmUsage({
    info: { spend: 1, max_budget: 2, budget_duration: "1h" },
  });
  assert.equal(hourly.windows[0]!.kind, "session");
  assert.equal(hourly.windows[0]!.windowMinutes, 60);
});

test("budgetDurationMinutes parses LiteLLM duration strings", () => {
  assert.equal(budgetDurationMinutes("30d"), 30 * 1440);
  assert.equal(budgetDurationMinutes("1mo"), 30 * 1440);
  assert.equal(budgetDurationMinutes("7d"), 7 * 1440);
  assert.equal(budgetDurationMinutes("1h"), 60);
  assert.equal(budgetDurationMinutes("45s"), 0.75);
  assert.equal(budgetDurationMinutes("nonsense"), undefined);
  assert.equal(budgetDurationMinutes(undefined), undefined);
});

test("resolveLiteLlmBaseUrl strips /v1 and honors options/env", () => {
  assert.equal(resolveLiteLlmBaseUrl({ baseUrl: "http://proxy:4000/v1/" }, {}), "http://proxy:4000");
  assert.equal(resolveLiteLlmBaseUrl({}, { LITELLM_BASE_URL: "https://llm.example/v1" }), "https://llm.example");
  assert.equal(resolveLiteLlmBaseUrl({}, {}), "http://localhost:4000");
});

test("fetchLiteLlmUsage calls /key/info with the bearer key", async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      auth: (init?.headers as Record<string, string>)?.Authorization ?? null,
    });
    return Response.json({
      key: "sk-test",
      info: { spend: 40, max_budget: 100, budget_duration: "7d" },
    });
  };
  const snapshot = await fetchLiteLlmUsage({
    apiKey: "sk-test",
    baseUrl: "http://proxy:4000/v1",
    fetchImpl: mockFetch,
  });
  assert.deepEqual(calls, [{ url: "http://proxy:4000/key/info", auth: "Bearer sk-test" }]);
  assert.equal(snapshot.windows[0]!.usedPercent, 40);
  assert.equal(snapshot.windows[0]!.kind, "weekly");
});

test("fetchLiteLlmUsage reports no-auth, auth-expired, and invalid responses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litellm-usage-"));
  const previous = { key: process.env.LITELLM_API_KEY, agent: process.env.PI_CODING_AGENT_DIR };
  delete process.env.LITELLM_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const noAuth = await fetchLiteLlmUsage({ fetchImpl: async () => Response.json({}) });
    assert.equal(noAuth.error, "no-auth");

    const expired = await fetchLiteLlmUsage({
      apiKey: "sk-bad",
      fetchImpl: async () => new Response("{}", { status: 401 }),
    });
    assert.equal(expired.error, "auth-expired");

    const invalid = await fetchLiteLlmUsage({
      apiKey: "sk-test",
      fetchImpl: async () => Response.json({ key: "sk-test" }),
    });
    assert.equal(invalid.error, "invalid-response");
  } finally {
    if (previous.key === undefined) delete process.env.LITELLM_API_KEY;
    else process.env.LITELLM_API_KEY = previous.key;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatch resolves LiteLLM by id and alias", async () => {
  assert.equal(detectProvider("litellm"), "litellm");
  assert.equal(detectProvider("lite-llm"), "litellm");
  const snapshot = await fetchProviderUsage("litellm", {
    apiKey: "sk-test",
    fetchImpl: async () =>
      Response.json({ info: { spend: 10, max_budget: 50 } }),
  });
  assert.equal(snapshot?.provider, "litellm");
  assert.equal(snapshot?.windows[0]?.usedPercent, 20);
});

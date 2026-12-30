import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  VERCEL_GATEWAY_CREDITS_URL,
  detectProvider,
  fetchVercelGatewayUsage,
  parseVercelCredits,
  resolveVercelGatewayKey,
} from "../index.ts";

const PASS_RESET = new Date(Date.now() + 20 * 24 * 60 * 60_000).toISOString();
const WINDOW_RESET = new Date(Date.now() + 3 * 60 * 60_000).toISOString();

function creditsPayload() {
  return {
    balance: "0",
    token_pass: {
      granted: "5",
      remaining: "4.8983285342",
      resets_at: PASS_RESET,
      window: {
        limit: "1",
        resets_at: WINDOW_RESET,
        started_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
        used: "0.0077528022",
      },
    },
    total_used: "4.4559841324",
  };
}

test("detectProvider recognizes Vercel AI Gateway aliases", () => {
  assert.equal(detectProvider("vercel-ai-gateway"), "vercel-ai-gateway");
  assert.equal(detectProvider("vercel-gateway"), "vercel-ai-gateway");
  assert.equal(detectProvider("vercel"), "vercel-ai-gateway");
});

test("parseVercelCredits builds the pass and 5h windows", () => {
  const parsed = parseVercelCredits(creditsPayload());
  assert.equal(parsed.windows.length, 2);

  const [pass, fiveHour] = parsed.windows;
  assert.equal(pass!.label, "Pass");
  assert.equal(pass!.kind, "monthly");
  assert.ok(pass!.usedPercent > 2 && pass!.usedPercent < 2.1);
  assert.equal(pass!.resetsAt, PASS_RESET);

  assert.equal(fiveHour!.label, "5h");
  assert.equal(fiveHour!.kind, "session");
  assert.equal(fiveHour!.windowMinutes, 300);
  assert.ok(fiveHour!.usedPercent > 0.7 && fiveHour!.usedPercent < 0.8);
  assert.equal(fiveHour!.resetsAt, WINDOW_RESET);

  assert.deepEqual(parsed.credits, { balance: "$0", hasCredits: false });
});

test("parseVercelCredits handles a null pass and a positive balance", () => {
  const parsed = parseVercelCredits({ balance: "12.50", token_pass: null, total_used: "1" });
  assert.deepEqual(parsed.windows, []);
  assert.deepEqual(parsed.credits, { balance: "$12.50", hasCredits: true });
  assert.deepEqual(parseVercelCredits(undefined).windows, []);
});

test("fetchVercelGatewayUsage uses the caller's key and reports both windows", async () => {
  let url = "";
  let headers: Record<string, string> = {};
  const snapshot = await fetchVercelGatewayUsage({
    apiKey: "vck_test",
    fetchImpl: async (input, init) => {
      url = String(input);
      headers = init?.headers as Record<string, string>;
      return Response.json(creditsPayload());
    },
  });

  assert.equal(url, VERCEL_GATEWAY_CREDITS_URL);
  assert.equal(headers.authorization, "Bearer vck_test");
  assert.equal(snapshot.provider, "vercel-ai-gateway");
  assert.equal(snapshot.windows.length, 2);
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.credits?.balance, "$0");
});

test("resolveVercelGatewayKey prefers the explicit key, then env vars", () => {
  const originalGateway = process.env.AI_GATEWAY_API_KEY;
  const originalOidc = process.env.VERCEL_OIDC_TOKEN;
  try {
    assert.equal(resolveVercelGatewayKey({ apiKey: "vck_explicit" }), "vck_explicit");
    process.env.AI_GATEWAY_API_KEY = "vck_env";
    delete process.env.VERCEL_OIDC_TOKEN;
    assert.equal(resolveVercelGatewayKey({}), "vck_env");
    delete process.env.AI_GATEWAY_API_KEY;
    process.env.VERCEL_OIDC_TOKEN = "oidc_token";
    assert.equal(resolveVercelGatewayKey({}), "oidc_token");
  } finally {
    if (originalGateway === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalGateway;
    if (originalOidc === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = originalOidc;
  }
});

test("fetchVercelGatewayUsage reports missing and expired credentials", async () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalGateway = process.env.AI_GATEWAY_API_KEY;
  const originalOidc = process.env.VERCEL_OIDC_TOKEN;
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.VERCEL_OIDC_TOKEN;
  const dir = mkdtempSync(join(tmpdir(), "vercel-quota-none-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const noAuth = await fetchVercelGatewayUsage({
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    assert.equal(noAuth.error, "no-auth");

    const expired = await fetchVercelGatewayUsage({
      apiKey: "vck_expired",
      fetchImpl: async () => new Response("", { status: 403 }),
    });
    assert.equal(expired.error, "auth-expired");
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalGateway === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalGateway;
    if (originalOidc === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = originalOidc;
    rmSync(dir, { recursive: true, force: true });
  }
});

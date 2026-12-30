import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  FIREWORKS_GATEWAY_URL,
  fetchFireworksUsage,
  parseFireworksPlanUsage,
  resolveFireworksKey,
} from "../lib/fireworks/fireworks.ts";

const PLAN = { monthly: { usedPercent: 12.5 }, rollingWindow: { usedPercent: 40 } };

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), "fireworks-usage-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("parseFireworksPlanUsage maps monthly and 5h windows", () => {
  const snapshot = parseFireworksPlanUsage(PLAN);
  assert.equal(snapshot.provider, "fireworks");
  assert.equal(snapshot.windows.length, 2);
  assert.equal(snapshot.windows[0]!.label, "Month");
  assert.equal(snapshot.windows[0]!.kind, "monthly");
  assert.equal(snapshot.windows[0]!.usedPercent, 12.5);
  assert.equal(snapshot.windows[1]!.label, "5h");
  assert.equal(snapshot.windows[1]!.kind, "session");
  assert.equal(snapshot.windows[1]!.usedPercent, 40);
  assert.equal(parseFireworksPlanUsage({}).error, "invalid-response");
});

test("fetchFireworksUsage uses the stored Nexus user name and plan endpoint", async () => {
  const home = tempHome();
  try {
    const key = "fw_test_key";
    const fingerprint = createHash("sha256").update(key).digest("hex");
    mkdirSync(join(home.dir, ".nexus"), { recursive: true });
    writeFileSync(
      join(home.dir, ".nexus", "minted-key.json"),
      JSON.stringify({
        userName: "accounts/acct/users/user1",
        keyFingerprint: fingerprint,
      }),
    );
    const calls: Array<{ url: string; auth: string | null }> = [];
    const snapshot = await fetchFireworksUsage({
      apiKey: key,
      home: home.dir,
      env: {},
      fetchImpl: async (input, init) => {
        calls.push({
          url: String(input),
          auth: new Headers(init?.headers).get("authorization"),
        });
        return Response.json(PLAN);
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.url,
      `${FIREWORKS_GATEWAY_URL}/v1/accounts/acct/users/user1/nexusPlanUsage`,
    );
    assert.equal(calls[0]!.auth, `Bearer ${key}`);
    assert.equal(snapshot.windows[0]!.usedPercent, 12.5);
  } finally {
    home.cleanup();
  }
});

test("fetchFireworksUsage resolves the user from verifyApiKey and users", async () => {
  const home = tempHome();
  try {
    const urls: string[] = [];
    const snapshot = await fetchFireworksUsage({
      apiKey: "fw_test_key",
      home: home.dir,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith("/verifyApiKey")) {
          return new Response(null, {
            status: 200,
            headers: {
              "x-fireworks-account-id": "acct-1",
              "x-fireworks-developer-email": "dev@example.com",
            },
          });
        }
        if (url.includes("/users?")) {
          return Response.json({ users: [{ name: "accounts/acct-1/users/u1" }] });
        }
        if (url.endsWith("/nexusPlanUsage")) return Response.json(PLAN);
        throw new Error(`unexpected url: ${url}`);
      },
    });
    assert.equal(urls[0], `${FIREWORKS_GATEWAY_URL}/verifyApiKey`);
    assert.match(urls[1]!, /\/v1\/accounts\/acct-1\/users\?/);
    assert.equal(
      urls[2],
      `${FIREWORKS_GATEWAY_URL}/v1/accounts/acct-1/users/u1/nexusPlanUsage`,
    );
    assert.equal(snapshot.windows.length, 2);
  } finally {
    home.cleanup();
  }
});

test("fetchFireworksUsage reads a key from the Nexus CLI", async () => {
  const home = tempHome();
  try {
    const key = "fw_from_nexus";
    const fingerprint = createHash("sha256").update(key).digest("hex");
    mkdirSync(join(home.dir, ".nexus"), { recursive: true });
    writeFileSync(
      join(home.dir, ".nexus", "minted-key.json"),
      JSON.stringify({ userName: "accounts/acct/users/u1", keyFingerprint: fingerprint }),
    );
    const nexus = join(home.dir, "nexus");
    writeFileSync(nexus, `#!/bin/sh\nprintf '%s' '${key}'\n`);
    chmodSync(nexus, 0o755);
    const snapshot = await fetchFireworksUsage({
      home: home.dir,
      env: { HOME: home.dir },
      nexusBinary: nexus,
      fetchImpl: async () => Response.json(PLAN),
    });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows[1]!.usedPercent, 40);
  } finally {
    home.cleanup();
  }
});

test("resolveFireworksKey reports no-auth without any source", async () => {
  const home = tempHome();
  try {
    const key = await resolveFireworksKey({
      home: home.dir,
      agentDir: join(home.dir, "agent"),
      env: {},
      nexusBinary: join(home.dir, "missing-nexus"),
    });
    assert.equal(key, undefined);
    const snapshot = await fetchFireworksUsage({
      home: home.dir,
      agentDir: join(home.dir, "agent"),
      env: {},
      nexusBinary: join(home.dir, "missing-nexus"),
    });
    assert.equal(snapshot.error, "no-auth");
  } finally {
    home.cleanup();
  }
});

test("fetchFireworksUsage reports rejected keys and missing plans", async () => {
  const home = tempHome();
  try {
    const rejected = await fetchFireworksUsage({
      apiKey: "fw_bad",
      home: home.dir,
      env: {},
      fetchImpl: async () => new Response("", { status: 401 }),
    });
    assert.equal(rejected.error, "auth-expired");

    mkdirSync(join(home.dir, ".nexus"), { recursive: true });
    const key = "fw_noplan";
    writeFileSync(
      join(home.dir, ".nexus", "minted-key.json"),
      JSON.stringify({
        userName: "accounts/acct/users/u1",
        keyFingerprint: createHash("sha256").update(key).digest("hex"),
      }),
    );
    const noPlan = await fetchFireworksUsage({
      apiKey: key,
      home: home.dir,
      env: {},
      fetchImpl: async () => new Response("", { status: 403 }),
    });
    assert.equal(noPlan.error, "no-active-plan");
  } finally {
    home.cleanup();
  }
});

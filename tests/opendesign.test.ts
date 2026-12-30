import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  OPENDESIGN_API_ORIGIN,
  fetchOpenDesignUsage,
  parseOpenDesignDashboard,
} from "../lib/opendesign/opendesign.ts";

const RESET_5H = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
const RESET_WEEK = new Date(Date.now() + 4 * 24 * 60 * 60_000).toISOString();

function snapshotPayload() {
  return {
    designPlanWindows: [
      { kind: "5h", limitCredits: "100", remainingCredits: "75", resetsAt: RESET_5H },
      { kind: "7d", limitCredits: "1000", remainingCredits: "400", resetsAt: RESET_WEEK },
    ],
  };
}

function withCleanEnv<T>(run: () => Promise<T>): Promise<T> {
  const keys = [
    "OPENDESIGN_SESSION_COOKIE",
    "OPENDESIGN_QUOTA_COOKIE",
    "OPENDESIGN_WORKSPACE_ID",
    "PI_CODING_AGENT_DIR",
    "PI_QUOTA_SESSIONS_FILE",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return run().finally(() => {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("parseOpenDesignDashboard maps 5h and weekly windows", () => {
  const snapshot = parseOpenDesignDashboard(snapshotPayload());
  assert.equal(snapshot.provider, "opendesign");
  assert.equal(snapshot.windows.length, 2);
  assert.deepEqual(snapshot.windows[0], {
    label: "5h",
    usedPercent: 25,
    windowMinutes: 300,
    kind: "session",
    resetsAt: RESET_5H,
    resetsIn: snapshot.windows[0]!.resetsIn,
  });
  assert.equal(snapshot.windows[1]!.label, "Week");
  assert.equal(snapshot.windows[1]!.usedPercent, 60);
  assert.equal(snapshot.windows[1]!.kind, "weekly");
  assert.deepEqual(parseOpenDesignDashboard({}).windows, []);
  assert.equal(parseOpenDesignDashboard({}).error, "invalid-response");
});

test("fetchOpenDesignUsage uses env cookie and workspace id", async () => {
  await withCleanEnv(async () => {
    process.env.OPENDESIGN_SESSION_COOKIE = "session=env";
    process.env.OPENDESIGN_WORKSPACE_ID = "ws-1";
    let url = "";
    let headers: Record<string, string> = {};
    const snapshot = await fetchOpenDesignUsage({
      fetchImpl: async (input, init) => {
        url = String(input);
        headers = init?.headers as Record<string, string>;
        return Response.json(snapshotPayload());
      },
    });
    assert.equal(url, `${OPENDESIGN_API_ORIGIN}/v1/workspaces/ws-1/billing/snapshot`);
    assert.equal(headers.cookie, "session=env");
    assert.equal(headers["x-vela-workspace-id"], "ws-1");
    assert.equal(snapshot.windows[0]!.usedPercent, 25);
  });
});

test("fetchOpenDesignUsage resolves the workspace from quota-sessions.json", async () => {
  await withCleanEnv(async () => {
    const dir = mkdtempSync(join(tmpdir(), "opendesign-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(
      join(dir, "quota-sessions.json"),
      JSON.stringify({ opendesign: { cookie: "session=shared", workspaceId: "ws-shared" } }),
    );
    try {
      const urls: string[] = [];
      const snapshot = await fetchOpenDesignUsage({
        fetchImpl: async (input) => {
          urls.push(String(input));
          return Response.json(snapshotPayload());
        },
      });
      assert.deepEqual(urls, [`${OPENDESIGN_API_ORIGIN}/v1/workspaces/ws-shared/billing/snapshot`]);
      assert.equal(snapshot.windows.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("fetchOpenDesignUsage resolves the current workspace when id is absent", async () => {
  await withCleanEnv(async () => {
    process.env.OPENDESIGN_QUOTA_COOKIE = "session=env";
    const urls: string[] = [];
    const snapshot = await fetchOpenDesignUsage({
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith("/workspaces/current")) return Response.json({ workspaceId: "ws-current" });
        return Response.json(snapshotPayload());
      },
    });
    assert.deepEqual(urls, [
      `${OPENDESIGN_API_ORIGIN}/v1/workspaces/current`,
      `${OPENDESIGN_API_ORIGIN}/v1/workspaces/ws-current/billing/snapshot`,
    ]);
    assert.equal(snapshot.windows.length, 2);
  });
});

test("fetchOpenDesignUsage reports missing and expired cookies", async () => {
  await withCleanEnv(async () => {
    const noAuth = await fetchOpenDesignUsage({ fetchImpl: async () => { throw new Error("must not fetch"); } });
    assert.equal(noAuth.error, "no-auth");

    process.env.OPENDESIGN_SESSION_COOKIE = "session=expired";
    const expired = await fetchOpenDesignUsage({
      fetchImpl: async () => new Response("", { status: 401 }),
    });
    assert.equal(expired.error, "auth-expired");
  });
});

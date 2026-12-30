import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fetchAntigravityUsage,
  parseAntigravityOutput,
  parseAntigravityUsage,
} from "../lib/antigravity/antigravity.ts";

const FIXTURE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t71%\t2027-01-02T21:51:32Z\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.7076746,
              reset_time: "2027-01-02T21:51:32Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-12-30T14:45:48Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5906925,
              reset_time: "2026-12-31T23:16:06Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
};

function writeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

test("parseAntigravityUsage maps groups and windows", () => {
  const snapshot = parseAntigravityUsage(FIXTURE);
  assert.equal(snapshot.provider, "antigravity");
  assert.equal(snapshot.windows.length, 4);
  const weekly = snapshot.windows[0]!;
  assert.equal(weekly.label, "Gemini Models Week");
  assert.equal(weekly.kind, "weekly");
  assert.equal(weekly.windowMinutes, 10_080);
  assert.ok(weekly.usedPercent > 29 && weekly.usedPercent < 30);
  assert.equal(weekly.resetsAt, "2027-01-02T21:51:32.000Z");
  assert.equal(snapshot.windows[1]!.usedPercent, 0);
  assert.equal(snapshot.windows[1]!.kind, "session");
  assert.equal(snapshot.windows[2]!.label, "Claude and GPT models Week");
  assert.equal(snapshot.windows[3]!.usedPercent, 0);
  assert.equal(snapshot.windows[3]!.resetsAt, undefined);
});

test("parseAntigravityOutput accepts JSON on a noisy line", () => {
  const snapshot = parseAntigravityOutput(`diagnostic\n${JSON.stringify(FIXTURE)}\n`);
  assert.equal(snapshot.windows.length, 4);
  assert.equal(parseAntigravityOutput("not json").error, "invalid-response");
});

test("fetchAntigravityUsage runs the CLI and parses its JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-usage-"));
  try {
    const binary = writeScript(
      dir,
      "agy",
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(FIXTURE))});\n`,
    );
    const snapshot = await fetchAntigravityUsage({ agyBinary: binary, timeoutMs: 2_000 });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAntigravityUsage reports a missing CLI and a timeout", async () => {
  const missing = await fetchAntigravityUsage({
    agyBinary: join(tmpdir(), `missing-agy-${process.pid}-${Date.now()}`),
  });
  assert.equal(missing.error, "antigravity-cli-not-found");

  const dir = mkdtempSync(join(tmpdir(), "agy-slow-"));
  try {
    const binary = writeScript(dir, "agy", "#!/usr/bin/env node\nsetTimeout(() => {}, 5000);\n");
    const timedOut = await fetchAntigravityUsage({ agyBinary: binary, timeoutMs: 100 });
    assert.equal(timedOut.error, "timeout");
    assert.deepEqual(timedOut.windows, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  buildMistralWindows,
  detectProvider,
  fetchMistralUsage,
  fetchProviderUsage,
  parseMistralBudgetPage,
  parseMistralBudgets,
  readVibeKeyringApiKey,
} from "../index.ts";

// Invented numbers, shaped like the observed payloads.
const RESET_AT = new Date(Date.now() + 20 * 24 * 60 * 60_000).toISOString();

const budgetFixture = {
  vibe_budget: {
    usage_percentage: 12.5,
    initial_budget: 200,
    currency: "EUR",
    reset_at: RESET_AT,
    payg_enabled: false,
  },
  api_budget: {
    usage_percentage: 40,
    initial_budget: 50,
    currency: "EUR",
    reset_at: RESET_AT,
    payg_enabled: false,
  },
  usage_percentage: 40,
  initial_budget: 50,
  currency: "EUR",
  reset_at: RESET_AT,
};

const SENTINEL_COOKIE = "ory_session_sentinelvalue0000=not-a-real-session";
const SENTINEL_KEY = "sentinel-api-key-0000";

let tmpDir: string;
let savedAgentDir: string | undefined;
let savedSessionsFile: string | undefined;
let savedApiKeyEnv: string | undefined;
let savedVibeHome: string | undefined;
const OIDC_ENV_KEYS = [
  "VIBE_TOKEN_STORE",
  "VIBE_CLI_OIDC_ENABLED",
  "VIBE_CLI_OIDC_ISSUER",
  "VIBE_CLI_OIDC_CLIENT_ID",
  "VIBE_CLI_OIDC_AUDIENCE",
  "VIBE_CLI_OIDC_ORGANIZATION_ID",
  "VIBE_CLI_OIDC_WORKSPACE_ID",
  "VIBE_PYTHON",
  "VIBE_ACP_BIN",
  "UV_TOOL_DIR",
] as const;
const savedOidcEnv: Record<string, string | undefined> = {};

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "mistral-usage-test-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedSessionsFile = process.env.PI_QUOTA_SESSIONS_FILE;
  savedApiKeyEnv = process.env.MISTRAL_API_KEY;
  savedVibeHome = process.env.VIBE_HOME;
  delete process.env.PI_QUOTA_SESSIONS_FILE;
  delete process.env.MISTRAL_API_KEY;
  process.env.PI_CODING_AGENT_DIR = tmpDir;
  process.env.VIBE_HOME = join(tmpDir, "vibe-home");
  for (const key of OIDC_ENV_KEYS) {
    savedOidcEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.VIBE_TOKEN_STORE = "file";
});

after(async () => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedSessionsFile === undefined) delete process.env.PI_QUOTA_SESSIONS_FILE;
  else process.env.PI_QUOTA_SESSIONS_FILE = savedSessionsFile;
  if (savedApiKeyEnv === undefined) delete process.env.MISTRAL_API_KEY;
  else process.env.MISTRAL_API_KEY = savedApiKeyEnv;
  if (savedVibeHome === undefined) delete process.env.VIBE_HOME;
  else process.env.VIBE_HOME = savedVibeHome;
  for (const key of OIDC_ENV_KEYS) {
    const value = savedOidcEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(tmpDir, { recursive: true, force: true });
});

async function writeSessions(contents: unknown): Promise<void> {
  await writeFile(join(tmpDir, "quota-sessions.json"), JSON.stringify(contents), "utf-8");
}

async function clearSessions(): Promise<void> {
  await writeFile(join(tmpDir, "quota-sessions.json"), "{}", "utf-8");
}

const noVibeKeychain = async (): Promise<string | undefined> => undefined;

/** The host keychain must never decide a test's outcome. */
function fetchMistral(
  options: Parameters<typeof fetchMistralUsage>[0] = {},
): ReturnType<typeof fetchMistralUsage> {
  return fetchMistralUsage({ vibeKeyringApiKey: noVibeKeychain, ...options });
}

function pageWithFlightText(text: string): string {
  const row = JSON.stringify([1, text]);
  return `<!doctype html><html><body><script>self.__next_f.push(${row})</script></body></html>`;
}

function subscriptionPage(budget: unknown): string {
  return pageWithFlightText(JSON.stringify({ name: "sentinel-plan", budget }));
}

test("fetchMistralUsage reports no-auth without a key or a session cookie", async () => {
  await clearSessions();
  const snapshot = await fetchMistral();
  assert.equal(snapshot.provider, "Mistral");
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "no-auth");
});

test("parseMistralBudgets maps both allowances into windows", () => {
  const windows = buildMistralWindows(parseMistralBudgets(budgetFixture));
  assert.deepEqual(windows.map((w) => w.label), ["Month", "Vibe"]);
  assert.equal(windows[0]!.usedPercent, 40);
  assert.equal(windows[1]!.usedPercent, 12.5);
  assert.equal(windows[0]!.resetsAt, RESET_AT);
  assert.equal(windows[0]!.windowMinutes, 43_200);
  assert.equal(windows[0]!.kind, "monthly");
  assert.equal(windows[0]!.resetDescription, "\u20ac20.00 / \u20ac50.00 \u00b7 \u20ac30.00 left");
});

test("parseMistralBudgets clamps an allowance above 100 percent", () => {
  const windows = buildMistralWindows(
    parseMistralBudgets({ api_budget: { ...budgetFixture.api_budget, usage_percentage: 140 } }),
  );
  assert.equal(windows[0]!.usedPercent, 100);
  assert.equal(windows[0]!.resetDescription, "\u20ac50.00 / \u20ac50.00 \u00b7 \u20ac0.00 left");
});

test("parseMistralBudgets falls back to the flat root allowance", () => {
  const windows = buildMistralWindows(parseMistralBudgets({
    usage_percentage: 25,
    initial_budget: 80,
    currency: "USD",
    reset_at: RESET_AT,
  }));
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.usedPercent, 25);
  assert.equal(windows[0]!.resetDescription, "$20.00 / $80.00 \u00b7 $60.00 left");
});

test("parseMistralBudgets drops unusable allowances", () => {
  assert.deepEqual(parseMistralBudgets({}), {});
  assert.deepEqual(parseMistralBudgets(null), {});
  assert.deepEqual(parseMistralBudgets("not-json"), {});
  assert.deepEqual(parseMistralBudgets([]), {});
  assert.deepEqual(
    parseMistralBudgets({
      api_budget: { usage_percentage: -1, initial_budget: 10, currency: "EUR" },
      vibe_budget: { usage_percentage: 10, initial_budget: 0, currency: "EUR" },
    }),
    {},
  );
  assert.deepEqual(
    parseMistralBudgets({ api_budget: { usage_percentage: 10, initial_budget: 10, currency: " " } }),
    {},
  );
});

test("parseMistralBudgets omits a reset date that already passed", () => {
  const windows = buildMistralWindows(parseMistralBudgets({
    api_budget: {
      usage_percentage: 10,
      initial_budget: 10,
      currency: "EUR",
      reset_at: "2026-01-01T00:00:00Z",
    },
  }));
  assert.equal(windows[0]!.resetsAt, undefined);
  assert.equal(windows[0]!.resetsIn, undefined);
});

test("parseMistralBudgetPage reads the budgets out of the flight data", () => {
  const windows = buildMistralWindows(parseMistralBudgetPage(subscriptionPage(budgetFixture)));
  assert.deepEqual(windows.map((w) => w.label), ["Month", "Vibe"]);
  assert.equal(windows[0]!.usedPercent, 40);
});

test("parseMistralBudgetPage reports no allowance when the page has none", () => {
  assert.deepEqual(parseMistralBudgetPage(pageWithFlightText('{"name":"sentinel-plan"}')), {});
});

test("parseMistralBudgetPage rejects a page with no flight data", () => {
  // A Cloudflare challenge or an error page also answers 200.
  assert.throws(
    () => parseMistralBudgetPage("<html><body>Just a moment...</body></html>"),
    /invalid-response/,
  );
});

test("parseMistralBudgetPage ignores a budget reference followed by an unrelated object", () => {
  for (const reference of ["null", '"$undefined"', '"$1f"']) {
    const text =
      `{"budget":${reference},"other":` +
      `{"usage_percentage":50,"initial_budget":10,"currency":"EUR"}}`;
    assert.deepEqual(parseMistralBudgetPage(pageWithFlightText(text)), {}, reference);
  }
});

test("parseMistralBudgetPage does not read the page through the flat fallback", () => {
  const page = subscriptionPage({ usage_percentage: 50, initial_budget: 10, currency: "EUR" });
  assert.deepEqual(parseMistralBudgetPage(page), {});
});

test("parseMistralBudgetPage bounds work on a hostile repeated marker", () => {
  const hostile = "self.__next_f.push([".repeat(100_000);
  const started = Date.now();
  assert.throws(() => parseMistralBudgetPage(hostile), /invalid-response/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `hostile body took ${elapsed}ms`);
});

test("parseMistralBudgetPage bounds JSON nesting", () => {
  const deep = `self.__next_f.push(${"[".repeat(5000)})`;
  const started = Date.now();
  assert.throws(() => parseMistralBudgetPage(deep), /invalid-response/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `deep body took ${elapsed}ms`);
});

test("parseMistralBudgetPage caps the number of flight rows", () => {
  const many = 'self.__next_f.push([1,"x"])'.repeat(20_000);
  const started = Date.now();
  assert.deepEqual(parseMistralBudgetPage(many), {});
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `many rows took ${elapsed}ms`);
});

test("parseMistralBudgetPage rejects a truncated budget object", () => {
  const html = `<script>self.__next_f.push(${JSON.stringify([1, '{"budget":{"api_budget":{'])})</script>`;
  assert.throws(() => parseMistralBudgetPage(html), /invalid-response/);
});

test("fetchMistralUsage reads the budget with the API key", async () => {
  await clearSessions();
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${SENTINEL_KEY}`);
    return Response.json(budgetFixture);
  };

  const snapshot = await fetchMistral({ apiKey: SENTINEL_KEY, fetchImpl: mockFetch });
  assert.equal(snapshot.error, undefined);
  assert.deepEqual(snapshot.windows.map((w) => w.label), ["Month", "Vibe"]);
});

test("fetchMistralUsage falls back to the admin page when the key is rejected", async () => {
  await writeSessions({ mistral: { cookie: SENTINEL_COOKIE } });
  const seen: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url.startsWith("https://api.mistral.ai")) return new Response(null, { status: 401 });
    assert.equal(new Headers(init?.headers).get("cookie"), SENTINEL_COOKIE);
    assert.equal(init?.redirect, "manual");
    return new Response(subscriptionPage(budgetFixture), {
      headers: { "content-type": "text/html" },
    });
  };

  const snapshot = await fetchMistral({ apiKey: SENTINEL_KEY, fetchImpl: mockFetch });
  assert.equal(snapshot.error, undefined);
  assert.deepEqual(snapshot.windows.map((w) => w.label), ["Month", "Vibe"]);
  assert.equal(seen.length, 2);
});

test("fetchMistralUsage uses the session cookie when no key is configured", async () => {
  await writeSessions({ mistral: { cookie: SENTINEL_COOKIE } });
  const mockFetch: typeof fetch = async (input) => {
    assert.equal(String(input), "https://admin.mistral.ai/subscription");
    return new Response(subscriptionPage(budgetFixture), {
      headers: { "content-type": "text/html" },
    });
  };

  const snapshot = await fetchMistral({ fetchImpl: mockFetch });
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.windows[0]!.usedPercent, 40);
});

test("fetchMistralUsage maps a rejected key and no cookie to auth-expired", async () => {
  await clearSessions();
  const mockFetch: typeof fetch = async () => new Response(null, { status: 403 });
  const snapshot = await fetchMistral({ apiKey: SENTINEL_KEY, fetchImpl: mockFetch });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "auth-expired");
});

test("fetchMistralUsage treats a login redirect as an expired session", async () => {
  await writeSessions({ mistral: { cookie: SENTINEL_COOKIE } });
  const mockFetch: typeof fetch = async () =>
    new Response(null, {
      status: 307,
      headers: { location: "https://auth.mistral.ai/self-service/login/browser" },
    });
  const snapshot = await fetchMistral({ fetchImpl: mockFetch });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "auth-expired");
});

test("fetchMistralUsage reports an invalid response for a challenge page", async () => {
  await writeSessions({ mistral: { cookie: SENTINEL_COOKIE } });
  const mockFetch: typeof fetch = async () =>
    new Response("<html><body>Just a moment...</body></html>", {
      headers: { "content-type": "text/html" },
    });
  const snapshot = await fetchMistral({ fetchImpl: mockFetch });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "invalid-response");
});

test("fetchMistralUsage reports a missing allowance instead of a fake zero", async () => {
  await clearSessions();
  const mockFetch: typeof fetch = async () => Response.json({});
  const snapshot = await fetchMistral({ apiKey: SENTINEL_KEY, fetchImpl: mockFetch });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "allowance-not-exposed");
});

test("fetchMistralUsage reports a timeout", async () => {
  await clearSessions();
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
    });

  const snapshot = await fetchMistral({
    apiKey: SENTINEL_KEY,
    fetchImpl: hangingFetch,
    timeoutMs: 5,
  });
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, "timeout");
});

test("credentials never appear in a snapshot", async () => {
  await writeSessions({ mistral: { cookie: SENTINEL_COOKIE } });
  const okFetch: typeof fetch = async () =>
    new Response(subscriptionPage(budgetFixture), { headers: { "content-type": "text/html" } });
  const okSnapshot = await fetchMistral({ apiKey: SENTINEL_KEY, fetchImpl: okFetch });
  assert.equal(JSON.stringify(okSnapshot).includes("sentinelvalue"), false);
  assert.equal(JSON.stringify(okSnapshot).includes(SENTINEL_KEY), false);

  const failingFetch: typeof fetch = async () => new Response(null, { status: 403 });
  const failedSnapshot = await fetchMistral({
    apiKey: SENTINEL_KEY,
    fetchImpl: failingFetch,
  });
  assert.equal(JSON.stringify(failedSnapshot).includes("sentinelvalue"), false);
  assert.equal(JSON.stringify(failedSnapshot).includes(SENTINEL_KEY), false);
});


test("fetchMistralUsage falls back to the Vibe keyring when the configured key is rejected", async () => {
  await clearSessions();
  const VIBE_KEY = "vibe-keychain-sentinel";
  const sent: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    const auth = new Headers(init?.headers).get("authorization");
    sent.push(auth ?? "");
    if (auth !== `Bearer ${VIBE_KEY}`) return new Response(null, { status: 401 });
    return Response.json(budgetFixture);
  };

  const snapshot = await fetchMistral({
    apiKey: SENTINEL_KEY,
    vibeKeyringApiKey: async () => VIBE_KEY,
    fetchImpl: mockFetch,
  });
  assert.equal(snapshot.error, undefined);
  assert.deepEqual(snapshot.windows.map((w) => w.label), ["Month", "Vibe"]);
  assert.deepEqual(sent, [`Bearer ${SENTINEL_KEY}`, `Bearer ${VIBE_KEY}`]);
  assert.equal(JSON.stringify(snapshot).includes(VIBE_KEY), false);
});

test("fetchMistralUsage uses the Vibe keyring key when pi has no Mistral key", async () => {
  await clearSessions();
  const VIBE_KEY = "vibe-keychain-only-sentinel";
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${VIBE_KEY}`);
    return Response.json(budgetFixture);
  };

  const snapshot = await fetchMistral({
    vibeKeyringApiKey: async () => VIBE_KEY,
    fetchImpl: mockFetch,
  });
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.windows.length, 2);
});

test("fetchMistralUsage does not read the Vibe keyring when a configured key works", async () => {
  await clearSessions();
  let keychainReads = 0;
  const mockFetch: typeof fetch = async () => Response.json(budgetFixture);

  const snapshot = await fetchMistral({
    apiKey: SENTINEL_KEY,
    vibeKeyringApiKey: async () => {
      keychainReads += 1;
      return undefined;
    },
    fetchImpl: mockFetch,
  });
  assert.equal(snapshot.error, undefined);
  assert.equal(keychainReads, 0);
});


async function writeVibeEnv(contents: string): Promise<string> {
  const dir = process.env.VIBE_HOME!;
  await mkdir(dir, { recursive: true });
  const path = join(dir, ".env");
  await writeFile(path, contents, "utf-8");
  return path;
}

test("fetchMistralUsage falls back to Vibe's .env file when pi has no key", async () => {
  await clearSessions();
  const ENV_KEY = "vibe-envfile-sentinel";
  const envPath = await writeVibeEnv(
    `# Vibe persisted this because no keyring was available\nexport MISTRAL_API_KEY="${ENV_KEY}" # comment\n`,
  );
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${ENV_KEY}`);
    return Response.json(budgetFixture);
  };
  try {
    const snapshot = await fetchMistral({ fetchImpl: mockFetch });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows.length, 2);
    assert.equal(JSON.stringify(snapshot).includes(ENV_KEY), false);
  } finally {
    await rm(envPath, { force: true });
  }
});

test("readVibeKeyringApiKey reads the Vibe key from Linux Secret Service", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs a POSIX shell for the secret-tool stand-in");
    return;
  }
  const binDir = join(tmpDir, "bin");
  await mkdir(binDir, { recursive: true });
  const scriptPath = join(binDir, "secret-tool");
  const SENTINEL = "secret-service-sentinel";
  await writeFile(
    scriptPath,
    `#!/bin/sh
if [ "$1" = "lookup" ] && [ "$2" = "service" ] && [ "$3" = "ai.mistral.vibe" ] && [ "$4" = "username" ] && [ "$5" = "MISTRAL_API_KEY" ]; then
  printf '%s\\n' '${SENTINEL}'
  exit 0
fi
exit 1
`,
    "utf-8",
  );
  await chmod(scriptPath, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    assert.equal(await readVibeKeyringApiKey("linux"), SENTINEL);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});


const OIDC_ISSUER = "https://auth.mistral.ai";
const OIDC_CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const OIDC_AUDIENCE = "https://api.mistral.ai";

function oidcToken(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now() / 1000;
  return {
    version: 1,
    issuer: OIDC_ISSUER,
    client_id: OIDC_CLIENT_ID,
    audience: OIDC_AUDIENCE,
    subject: "subject-1",
    access_token: "access-sentinel",
    refresh_token: "refresh-sentinel",
    id_token: "oidc.fresh.token",
    expires_at: now + 3600,
    id_token_expires_at: now + 3600,
    tenant: { selection: "", organization_id: "org-1", workspace_id: "ws-1" },
    ...overrides,
  };
}

async function writeOidcTokens(tokens: Record<string, unknown>): Promise<string> {
  const dir = process.env.VIBE_HOME!;
  await mkdir(dir, { recursive: true });
  const path = join(dir, "oidc_tokens.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      entries: { "cli-oidc:v1:tokens": JSON.stringify(tokens) },
    }),
    "utf-8",
  );
  return path;
}

test("fetchMistralUsage uses a fresh Vibe OIDC session", async () => {
  await clearSessions();
  const tokensPath = await writeOidcTokens(oidcToken());
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer oidc.fresh.token");
    assert.equal(headers.get("x-external-organization-id"), "org-1");
    assert.equal(headers.get("x-external-workspace-id"), "ws-1");
    return Response.json(budgetFixture);
  };
  try {
    const snapshot = await fetchMistral({ fetchImpl: mockFetch });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows.length, 2);
    assert.equal(JSON.stringify(snapshot).includes("oidc.fresh.token"), false);
  } finally {
    await rm(tokensPath, { force: true });
  }
});

test("fetchMistralUsage refreshes a stale Vibe OIDC token through Vibe", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs a POSIX shell for the Python stand-in");
    return;
  }
  await clearSessions();
  const expiredAt = Date.now() / 1000 - 60;
  const tokensPath = await writeOidcTokens(
    oidcToken({ expires_at: expiredAt, id_token_expires_at: expiredAt }),
  );
  const pythonPath = join(tmpDir, "fake-vibe-python");
  await writeFile(
    pythonPath,
    "#!/bin/sh\nprintf '%s' 'VIBE_ID_TOKEN=oidc.refreshed.token'\n",
    "utf-8",
  );
  await chmod(pythonPath, 0o755);
  const savedPython = process.env.VIBE_PYTHON;
  process.env.VIBE_PYTHON = pythonPath;
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://api.mistral.ai/v1/billing/budget");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer oidc.refreshed.token");
    assert.equal(headers.get("x-external-organization-id"), "org-1");
    return Response.json(budgetFixture);
  };
  try {
    const snapshot = await fetchMistral({ fetchImpl: mockFetch });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows.length, 2);
    assert.equal(JSON.stringify(snapshot).includes("oidc.refreshed.token"), false);
  } finally {
    if (savedPython === undefined) delete process.env.VIBE_PYTHON;
    else process.env.VIBE_PYTHON = savedPython;
    await rm(tokensPath, { force: true });
  }
});

test("fetchMistralUsage discovers the OIDC tenant when none is stored", async () => {
  await clearSessions();
  const { tenant: _tenant, ...withoutTenant } = oidcToken();
  const tokensPath = await writeOidcTokens(withoutTenant);
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer oidc.fresh.token");
    if (url === "https://api.mistral.ai/v1/users/me/workspaces?limit=100&offset=0") {
      return Response.json({
        workspaces: [{ id: "ws-discovered", organization_id: "org-discovered" }],
      });
    }
    if (url === "https://api.mistral.ai/v1/billing/budget") {
      assert.equal(headers.get("x-external-organization-id"), "org-discovered");
      assert.equal(headers.get("x-external-workspace-id"), "ws-discovered");
      return Response.json(budgetFixture);
    }
    assert.fail(`unexpected URL ${url}`);
  };
  try {
    const snapshot = await fetchMistral({ fetchImpl: mockFetch });
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.windows.length, 2);
    assert.equal(calls.length, 2);
  } finally {
    await rm(tokensPath, { force: true });
  }
});

test("provider dispatch maps vibe to Mistral and uses the Vibe keyring", async () => {
  await clearSessions();
  const VIBE_KEY = "vibe-dispatch-sentinel";
  const mockFetch: typeof fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${VIBE_KEY}`);
    return Response.json(budgetFixture);
  };

  const snapshot = await fetchProviderUsage("vibe", {
    vibeKeyringApiKey: async () => VIBE_KEY,
    fetchImpl: mockFetch,
  });
  assert.equal(snapshot?.provider, "Mistral");
  assert.deepEqual(snapshot?.windows.map((w) => w.label), ["Month", "Vibe"]);
});

test("provider dispatch recognizes Mistral aliases", async () => {
  assert.equal(detectProvider("mistral"), "mistral");
  assert.equal(detectProvider("le-chat"), "mistral");

  await clearSessions();
  const mockFetch: typeof fetch = async () => Response.json(budgetFixture);
  const snapshot = await fetchProviderUsage("le-chat", {
    apiKey: SENTINEL_KEY,
    fetchImpl: mockFetch,
  });
  assert.equal(snapshot?.provider, "Mistral");
  assert.equal(snapshot?.windows[0]?.label, "Month");
});

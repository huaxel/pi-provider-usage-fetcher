# @juanbenjumea/pi-provider-usage-fetcher

Shared **provider usage** library for Pi extensions, agentq, and other tooling.

Despite the name (historical), this package covers more than OpenCode Go:

| Provider | Auth | Source |
|---|---|---|
| **OpenCode Go** | API key (same as chat) | `GET https://opencode.ai/zen/go/v1/usage` |
| **Claude** | macOS keychain, `auth.json`, explicit apiKey | `GET https://api.anthropic.com/api/oauth/usage` |
| **Codex** | `auth.json`, `~/.codex/auth.json`, explicit apiKey | `GET https://chatgpt.com/backend-api/wham/usage` |
| **ClinePass** | `CLINE_API_KEY`, `auth.json`, explicit apiKey | `api.cline.bot/api/v1/*` |
| **Umans** | `UMANS_API_KEY`, `auth.json`, explicit apiKey | `GET https://api.code.umans.ai/v1/usage` |
| **Copilot** | `auth.json` (`github-copilot`), explicit apiKey | `GET https://api.github.com/copilot_internal/user` |
| **Gemini** | `auth.json`, `~/.gemini/oauth_creds.json`, explicit apiKey | `POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` |
| **Kimi Coding** | `KIMI_API_KEY`, `auth.json`, explicit apiKey | `GET https://api.kimi.com/coding/v1/usages` |
| **Synthetic** | `SYNTHETIC_API_KEY`, `auth.json`, explicit apiKey | `GET https://api.synthetic.new/v2/quotas` |
| **z.ai / GLM** | Region-specific environment key, `auth.json`, explicit apiKey | `GET {api.z.ai or open.bigmodel.cn}/api/monitor/usage/quota/limit` |
| **Grok / SuperGrok** | `GROK_OAUTH_TOKEN`, `GROK_ACCESS_TOKEN`, `auth.json` (`grok`), or `~/.grok/auth.json` | Grok CLI billing proxy (`cli-chat-proxy.grok.com/v1/billing?format=credits`) |
| **Mistral** | API key (`auth.json`, `MISTRAL_API_KEY`, Vibe CLI OS keyring / `$VIBE_HOME/.env`), Vibe OIDC session, or `quota-sessions.json` (`mistral.cookie`) | `GET https://api.mistral.ai/v1/billing/budget` |
| **Cursor** | `quota-sessions.json`, env, CodexBar, Cursor app DB | `cursor.com/api/usage-summary` |
| **CommandCode** | Bearer token (`COMMAND_CODE_API_KEY`, `auth.json`, `~/.commandcode/auth.json`), then cookie fallback (`quota-sessions.json`, env, CodexBar) | `api.commandcode.ai/alpha/billing/*`, fallback `api.commandcode.ai/internal/billing/*` |
| **Openference** | API key from caller, `OPENFERENCE_API_KEY`, or `auth.json` | `GET https://openference.com/api/user/me` |
| **OpenDesign** | `OPENDESIGN_SESSION_COOKIE`, `OPENDESIGN_QUOTA_COOKIE`, or `quota-sessions.json` (`opendesign`) | OpenDesign workspace dashboard (`workspaces/current` and `billing/snapshot`) |
| **RouterPlus** | `ROUTERPLUS_API_KEY` or `auth.json` (`routerplus`), plus management key / pass config / session cookie | `GET /v1/usage`, `/v1/activity`, and console pass page |
| **Fireworks** | `FIREWORKS_API_KEY`, `auth.json` (`fireworks`), or the Nexus CLI keychain | `GET /verifyApiKey` and `nexusPlanUsage` on the Fireworks gateway |
| **Antigravity** | Local `agy` CLI login | `agy --output-format json -p /usage` |
| **LiteLLM** | `LITELLM_API_KEY`, `auth.json` (`litellm`), explicit apiKey; `LITELLM_BASE_URL` for the proxy root | `GET {base}/key/info` (`spend`, `max_budget`, `budget_duration`, `budget_reset_at`) |

Legacy OpenCode Go dashboard cookie scraping remains as a fallback when no API key is configured.

Grok reports **subscription credits**, not xAI API spend. Its quota adapter follows the Grok CLI billing route observed in CodexBar; this is a private CLI endpoint and may change. It does not use xAI inference API keys or xAI Management API spend endpoints.

## Install

```bash
npm install @juanbenjumea/pi-provider-usage-fetcher
```

Monorepo consumers: `"@juanbenjumea/pi-provider-usage-fetcher": "file:../pi-provider-usage-fetcher"`.

## Pace and header sources

`paceOf(window, now)` compares a window's spend against even use and projects a
run-out time when spending faster than the window refills. It needs
`windowMinutes` and `resetsAt` on the window, which adapters fill where the
provider reports a duration.

`parseClaudeRateLimitHeaders(headers)` turns Anthropic's
`anthropic-ratelimit-unified-*` response headers into windows, so a consumer that
can see response headers (pi fires `after_provider_response`) gets Claude quota
with no extra request. API-key accounts receive no unified headers and therefore
no windows — an absence, never a 0% one. See [`docs/harvest.md`](docs/harvest.md)
for the provenance of these adapters.

### Codex through the local CLI

`fetchCodexUsageFromAppServer()` (or `fetchProviderUsage("codex", { codexSource: "app-server" })`)
spawns `codex app-server --listen stdio://` and asks for `account/rateLimits/read`. That
answer carries the same windows as the HTTP endpoint plus the credit balance and
banked reset credits, and it authenticates with the CLI's own login instead of a
token read out of `auth.json`. It is opt-in: it needs the CLI installed and costs
a process spawn.

## Unified Dispatch

```ts
import { detectProvider, fetchProviderUsage, fetchAllProviderUsage } from "@juanbenjumea/pi-provider-usage-fetcher";

// Automatically detects alias ("anthropic", "github-copilot", "opencode", etc.)
const canonical = detectProvider("anthropic"); // "claude"

// Fetches and normalizes quota snapshot across any supported provider
const snapshot = await fetchProviderUsage("anthropic", { apiKey: "..." });
// { provider: "Claude", windows: [ { label: "5h", usedPercent: 45, resetsIn: "1h30m" }, ... ], fetchedAt }

// Or collect several providers concurrently; unknown providers are omitted.
const snapshots = await fetchAllProviderUsage(["anthropic", "openai-codex", "cursor"]);
```

## OpenCode Go (API-first)

```ts
import { fetchUsageApi } from "@juanbenjumea/pi-provider-usage-fetcher";

const usage = await fetchUsageApi(process.env.OPENCODE_GO_KEY!);
// { rolling, weekly, monthly, error? }
```

## Cursor / CommandCode

```ts
import { fetchCursorUsage } from "@juanbenjumea/pi-provider-usage-fetcher/cursor.ts";
import { fetchCommandCodeUsage } from "@juanbenjumea/pi-provider-usage-fetcher/commandcode.ts";
import { fetchOpenferenceUsage } from "@juanbenjumea/pi-provider-usage-fetcher/openference.ts";

// Footer labels (Plan / Auto / API)
await fetchCursorUsage();

// agentq labels (total / auto-composer / api-models) — deprecated:
// map labels from each window's stable `slot` (primary/secondary/tertiary) instead.
await fetchCursorUsage({ labelStyle: "agentq" });

await fetchCommandCodeUsage();

// Uses the dashboard profile endpoint (openference.com/api/user/me), which the
// inference API key authenticates via Bearer. window = usage.windowQuotaUsed /
// plan.requestsPerWindow, week = usage.weekQuotaUsed / plan.requestsPerWeek.
const openference = await fetchOpenferenceUsage(process.env.OPENFERENCE_API_KEY);
```

Auth resolution order: provider-specific explicit key → environment variable → `auth.json` credential. For CommandCode usage, a Bearer token (env `COMMAND_CODE_API_KEY`/`COMMANDCODE_API_KEY`, Pi `auth.json` `commandcode`/`command-code`, then `~/.commandcode/auth.json`) is tried first against `alpha/billing/credits` + `alpha/usage/summary` (`?orgId=` only when `whoami` returns an org; personal accounts return `org: null` and need none); the browser-session cookie path remains as fallback. For Cursor and CommandCode cookies, the existing order is `quota-sessions.json` → env vars → legacy `auth.json` cookies → CodexBar manual cookies → (Cursor only) desktop app token. Mistral tries its API keys in order (explicit → `MISTRAL_API_KEY` → `auth.json` → Vibe's `$VIBE_HOME/.env` → Vibe CLI OS keyring), then a Vibe OIDC session, and then falls back to `quota-sessions.json`.

## Mistral

Mistral reports the monthly allowances as percentages, not as an API spend report:

```ts
import { fetchMistralUsage } from "@juanbenjumea/pi-provider-usage-fetcher/mistral.ts";

const snapshot = await fetchMistralUsage();
// { provider: "Mistral", windows: [
//     { label: "Month", usedPercent: 40, resetsAt, resetsIn, resetDescription: "\u20ac20.00 / \u20ac50.00 \u00b7 \u20ac30.00 left" },
//     { label: "Vibe", usedPercent: 12.5, resetsAt, resetsIn, resetDescription: "..." },
//   ], fetchedAt }
```

`Month` is the API allowance (`api_budget`) and `Vibe` is the Vibe Code allowance (`vibe_budget`). Each window carries the allowance's own reset date and a used / total / remaining description. When Mistral reports no allowance for the account the fetcher returns `windows: []` with `error: "allowance-not-exposed"`; it never invents a 0% window.

### With an API key (preferred)

The API key comes from `options.apiKey`, then `MISTRAL_API_KEY`, then the `mistral` entry in `auth.json`. If that key is missing or rejected, the fetcher also reads Vibe's own credential: the `ai.mistral.vibe` entry (`MISTRAL_API_KEY`) from the macOS Keychain or Linux Secret Service (via `secret-tool`), and the plaintext `$VIBE_HOME/.env` fallback Vibe writes on headless/container/SSH hosts. This lets the `vibe` provider's row follow the account Vibe actually bills even when `auth.json` holds an older key.

When Vibe is signed in through OIDC instead (`ai.mistral.vibe.oidc` in the OS keyring or `$VIBE_HOME/oidc_tokens.json`, scoped by `VIBE_CLI_OIDC_*`), the fetcher sends Vibe's ID token with the organization/workspace headers the Mistral API requires. A fresh ID token is used as-is; an expired one is refreshed through the installed Vibe CLI's own resolver so token rotation, locking and validation stay with Vibe. It reads:

- `GET https://api.mistral.ai/v1/billing/budget` — `api_budget` and `vibe_budget`, each with `usage_percentage`, `initial_budget`, `currency`, `reset_at`

### With a browser session (fallback)

If no API key is configured, or the key is rejected, the fetcher reads the same budgets out of the admin subscription page with the browser session. Configure it in the pi agent dir (`~/.pi/agent/quota-sessions.json`, or the file named by `PI_QUOTA_SESSIONS_FILE`):

```json
{
  "mistral": {
    "cookie": "<Cookie header copied from an authenticated admin.mistral.ai request>"
  }
}
```

Copy the whole `Cookie` request header from the browser devtools on `https://admin.mistral.ai/`, not a single cookie. The value is a credential: it is only ever sent as a request header, and is never logged or returned in a snapshot or error.

- `GET https://admin.mistral.ai/subscription` — the page embeds `budget: { api_budget, vibe_budget }` in its React Server Component flight data

`admin.mistral.ai` is behind Cloudflare, so the request presents a browser user agent to match the `cf_clearance` cookie; a challenge response is reported as an error rather than bypassed. An expired session is answered with a redirect to `auth.mistral.ai` and is reported as `HTTP 401`.

Background and source links for both paths: [`docs/mistral-usage-research.md`](docs/mistral-usage-research.md).

## Consumers

- `@juanbenjumea/pi-dynamic-footer` — subscription quota bars
- `@juanbenjumea/pi-multi-opencode-go` — failover usage polling
- **agentq** — `data/quota.json` collector

## Package rename

This package is published as `@juanbenjumea/pi-provider-usage-fetcher` and its repository is now `huaxel/pi-provider-usage-fetcher`. Existing consumers of the former `@juanbenjumea/opencode-go-usage` npm package must switch their dependency and imports when adopting this package; the old package identity remains separate. The former repository URL `github.com/huaxel/opencode-go-usage` redirects to the new one, so existing `git+` dependencies keep resolving.

## CodexBar

The fetcher reads CodexBar's manual cookies and config for providers whose subscriptions are web-only (`lib/auth/codexbar-config.ts`). It does not shell out to CodexBar: pi extensions import this package in-process, and spawning a helper per refresh would cost more than a typed fetch.

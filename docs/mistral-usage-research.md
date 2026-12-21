# Mistral allowance discovery

Where the Le Chat / Vibe monthly allowance actually lives, and why the first
implementation reported 0%.

Probed 2026-11-08. All requests were `GET`. No cookie value, API key, CSRF
token, session id or user identifier is reproduced here; only status codes,
header names, JSON key structure and numbers.

## Summary

| Question | Answer |
| --- | --- |
| Is there a monthly allowance? | Yes. `api_budget` (API/Le Chat) and `vibe_budget` (Vibe Code), each with a percentage, an amount, a currency and a reset date. |
| Readable with an API key? | **Yes** — `GET https://api.mistral.ai/v1/billing/budget`. This contradicts the earlier note that API keys cannot read the allowance; that note only tested `/v1/billing/usage` (404) and `/v1/admin/usage` (401). |
| Readable with a browser session? | Yes — `GET https://admin.mistral.ai/subscription`, which embeds the same budgets in its React Server Component flight data. |
| Does `/api/billing/v2/usage` carry the allowance? | No. It is a spend report (per-model `value`/`value_paid` plus a price catalogue) and has no limit field. That is why the first fetcher could only report a fake 0%. |

## What CodexBar does

Source: [steipete/CodexBar](https://github.com/steipete/CodexBar), provider
`mistral`, read 2026-11-08.

- [`docs/mistral.md`](https://github.com/steipete/CodexBar/blob/main/docs/mistral.md) — describes the three data sources and the "Included API" / "Monthly Plan" display.
- [`MistralUsageFetcher.swift`](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/Mistral/MistralUsageFetcher.swift) — `baseURL = https://admin.mistral.ai`; calls `/api/billing/v2/usage?month=&year=`, `/subscription`, `/api/billing/credits`, and the console fallback `https://console.mistral.ai/api-ui/trpc/billing.vibeUsage?batch=1&input=...` with `X-CSRFToken` plus only the `csrftoken` and `ory_session_*` cookies.
- [`MistralSubscriptionBudgetParser.swift`](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/Mistral/MistralSubscriptionBudgetParser.swift) — joins `self.__next_f.push([1,"..."])` text rows, finds `budget`, and decodes `api_budget` / `vibe_budget` as `{usage_percentage, initial_budget, currency, reset_at}`.
- [`MistralProviderDescriptor.swift`](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/Mistral/MistralProviderDescriptor.swift) — maps `api_budget.usage_percentage` to the primary window ("Included API") and `vibe_budget` to the `mistral-monthly-plan` extra window; the description is `used / limit · remaining left`.
- [`MistralCookieImporter.swift`](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/Mistral/MistralCookieImporter.swift) — imports cookies for `mistral.ai`, `admin.mistral.ai`, `auth.mistral.ai`, `console.mistral.ai`; requires an `ory_session_*` cookie and takes `csrftoken` as the CSRF header value.

CodexBar never used the public billing API for the allowance, which is why the
API-key path was missed on the first pass.

## What the installed Mistral Vibe CLI does

`mistral-vibe 3.1.0` (Python, `uv tool` install at
`~/.local/share/uv/tools/mistral-vibe`), read only; nothing was executed except
`command -v`.

- [`vibe/app_server/_billing.py`](https://github.com/mistralai/mistral-vibe) — module docstring: "Read the plan and the Vibe Code budget from the public billing API. `/v1/billing/subscription` names the organization's plan and whether pay-as-you-go is on; `/v1/billing/budget` reports how much of the monthly Vibe Code allowance is used." Paths: `billing/subscription`, `billing/budget`, both under the provider `api_base` (`https://api.mistral.ai/v1`), authenticated with the same credential the CLI uses for inference.
- Models: `BudgetDetail {usage_percentage, initial_budget, reset_at, payg_enabled}` and `BudgetResult {vibe_budget}`; `SubscriptionResult {plan_name, vibe_payg_enabled}`.
- The module notes `/budget` needs the `see_org_inference_usage` permission, and that every failure reads as `None` so the account read carries on.
- `vibe/setup/auth/whoami.py` — `GET /api/vibe/whoami` on the Vibe base (`https://chat.mistral.ai`) reports the plan type; unrelated to the allowance percentage.
- `vibe/app_server/_account.py` — maps plan names for display: `FREE` → Free, `INDIVIDUAL` → Pro, `EDU` → Student, `TEAM` → Team.

The CLI is the source that pointed at `/v1/billing/budget`.

## Verified endpoints

| Endpoint | Auth | Status | Allowance fields |
| --- | --- | --- | --- |
| `GET https://api.mistral.ai/v1/billing/budget` | `Authorization: Bearer <api key>` | **200** | `vibe_budget`, `api_budget`, plus a flat root copy of `api_budget` |
| `GET https://admin.mistral.ai/subscription` | admin session cookie | **200** (`text/html`, ~450 KB) | `budget.api_budget`, `budget.vibe_budget` inside the flight data |

Observed response shape (numbers from the live account; the flat root fields
mirror `api_budget`):

```json
{
  "vibe_budget": {
    "usage_percentage": 6.93,
    "initial_budget": 127.5,
    "currency": "EUR",
    "reset_at": "<ISO 8601, 20 chars>",
    "payg_enabled": false
  },
  "api_budget": {
    "usage_percentage": 0,
    "initial_budget": 12.75,
    "currency": "EUR",
    "reset_at": "<ISO 8601, 20 chars>",
    "payg_enabled": false
  },
  "usage_percentage": 0,
  "initial_budget": 12.75,
  "currency": "EUR",
  "reset_at": "<ISO 8601, 20 chars>"
}
```

The admin page carries the same values: `budget` with `usage_percentage`,
`initial_budget`, `currency`, `reset_at`, `api_budget` and `vibe_budget`. The two
sources agreed on the allowance amounts and were within 0.1 percentage points on
Vibe usage, read a few minutes apart.

Dead ends, for the record: `/api/billing/subscription`, `/api/subscription`,
`/api/billing/v2/subscription`, `/api/billing/plan`, `/api/billing/v2/plan`,
`/api/billing/v2/credits` all return 404; `/v1/billing/usage` is not routed for
an API key (404) and `/v1/admin/usage` returns 401.

## Change made

`lib/mistral/mistral.ts` now reads the allowance instead of guessing:

1. API key path (preferred, JSON): `GET /v1/billing/budget`. Key resolution is `options.apiKey` → `MISTRAL_API_KEY` → the `mistral` entry in `auth.json` → Vibe's `$VIBE_HOME/.env` → the Vibe CLI OS keyring (macOS Keychain or Linux Secret Service via `secret-tool`, services `ai.mistral.vibe` / legacy `vibe`, username `MISTRAL_API_KEY`) when a configured key is missing or rejected. Vibe's own `vibe/utils/keyring.py` and `api_key_persistence.py` store its current key there (falling back to `$VIBE_HOME/.env` without a keyring), so an older `auth.json` key cannot turn the `vibe` row into a 401 while Vibe itself is signed in.
2. Vibe OIDC session: reads `ai.mistral.vibe.oidc` / `cli-oidc:v1:tokens` from the OS keyring or `oidc_tokens.json` under `$VIBE_HOME`, requires the token bundle to match the `VIBE_CLI_OIDC_*` config, sends its ID token plus the `x-external-organization-id` / `x-external-workspace-id` headers, and discovers the workspace from `/v1/users/me/workspaces` when none is stored. An expired ID token is refreshed through Vibe's own `_resolve_id_token_with_generation()`, so Vibe owns refresh-token rotation and persistence.
3. Session fallback: `GET https://admin.mistral.ai/subscription`, parsing `budget` out of the flight data. Only used when there is no key or OIDC session, or the key is rejected.
4. Windows: `Month` from `api_budget`, `Vibe` from `vibe_budget`, `usedPercent` from `usage_percentage` (clamped), `resetsAt`/`resetsIn` from `reset_at`, and a `used / total · remaining left` description.
5. No allowance means no percentage: `windows: []` with `error: "allowance-not-exposed"`. The previous credit-balance ratio and the spend report are gone, because neither is an allowance. A 200 page that is not the subscription page at all (a Cloudflare challenge, an error page) has no flight data and reports `invalid-response` instead, so a challenge is never read as "this account has no allowance".

## Open questions

- `reset_at` is the allowance period end. The live value was `2026-12-01T00:00:00Z` for a subscription created on 2026-11-07, so the boundary is the calendar month, not the subscription anniversary. This is one observation, not a documented rule.
- The API-key path needs the `see_org_inference_usage` permission; a key without it presumably 403s and falls back to the cookie path. Not reproduced here.
- `payg_enabled` is parsed by the Vibe CLI but not surfaced by this fetcher; it could become a window description hint.
- The console `billing.vibeUsage` trpc route is a third source that CodexBar uses as a fallback. It needs console-scoped cookies and was not needed here.

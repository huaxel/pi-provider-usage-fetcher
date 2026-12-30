# Harvest log

Where this package's provider knowledge comes from, and what it deliberately
does not take. All sources are MIT-licensed; ideas are re-expressed against this
package's own `QuotaWindow`/`QuotaSnapshot` types rather than copied, so that one
normalized shape stays the seam every consumer depends on.

| Source | Taken | Now lives in | Deliberately not taken |
|---|---|---|---|
| `@jack-yang/pi-quota` | Even-use pace model (`spare` / `on_track` / `fast`, run-out projection), itself a port of opencode-quota | `lib/shared/pace.ts` | Rendering, alerts, i18n, store, monitor loop, panel |
| `@jack-yang/pi-quota` | Window cadence table as machine-readable metadata | `lib/shared/windows.ts`, `QuotaWindow.kind` / `windowMinutes` | Its fixed three-window vocabulary |
| `@jack-yang/pi-quota` | Copilot billing-unit distinction (AI credits vs premium requests), over-limit negative remaining, "a present-but-invalid percentage is dropped, never replaced" | `lib/copilot/copilot.ts` | Its row/result rendering types |
| `pi-usage` | Provider-selection-by-active-model, `/usage` command shape | footer: active model first and `/usage` | Its own fetch/parse duplication |
| `pi-quota` | Poller backoff | footer: session-local cooldowns | Its renderer and switcher UI |
| `pi-codex-usage` | Codex `app-server` transport (`codex app-server --listen stdio://`, `account/rateLimits/read`) yielding credits and banked resets | `lib/codex/app-server.ts` | Its tool/prompt surface, 750-line extension shell |
| CodexBar (steipete) | Per-provider auth routes and endpoint knowledge, `rateWindowLabels` / `dataConfidence` / `resetCredits` semantics | provider adapters, roadmap | Its 115-provider catalog, dashboard/serve surface, cost scans |
| Anthropic unified headers (community-observed, undocumented) | `anthropic-ratelimit-unified-{5h,7d}-utilization|-reset` → windows | `lib/claude/rate-limit-headers.ts` | Polled `/api/oauth/usage` stays as the fallback source |

## Rules

1. **Normalize here, display there.** Nothing in this package decides labels for
   a UI, thresholds, or colors.
2. **Absence is not zero.** A provider that reports no window yields no window,
   never a 0% one — API-key accounts, Ultra plans without a 5h limit, and
   transports that drop headers all look like "no data".
3. **Reimplement, don't paste.** Ideas are ported against our types. If code is
   ever copied verbatim, it carries an attribution comment and a line in this
   table.
4. **One source of truth per number.** If `pi` can hand us a value (response
   headers via `after_provider_response`), prefer it over an extra poll; poll
   only what the transport cannot observe.

## Roadmap

1. **Pace-ready windows** — `kind` / `windowMinutes` and `paceOf()` exist. Windows whose
   provider reports a cadence populate them (Claude, Codex, dl, Vercel, z.ai, Mistral,
   Cursor, CommandCode, Openference, Cline, Grok, Kimi, OpenCode Go, OpenDesign,
   Fireworks, Antigravity); providers that report no window length (Copilot, Gemini,
   Synthetic, Umans, RouterPlus credits/pass windows) leave `windowMinutes` unset,
   so `paceOf()` returns `undefined` for them.
2. **Header-derived Claude** — done here (parser); wiring in the footer still
   needs an empirical check that pi's Anthropic transport actually carries the
   unified headers.
3. **Copilot billing units** — done.
4. **Codex `app-server` source** — done: `codexSource: "app-server"` gives
   credits and banked resets from the CLI's own login; `/wham/usage` stays the
   default.
5. **Confidence** — `dataConfidence: "reported" | "estimated"` once an estimated
   source (local cost history) exists; do not add the field before then.
6. **Footer side** — `/usage`, active-provider-first rendering, pace/run-out,
   header merge, and polling backoff implemented. Multi-account subscription
   switching is deferred.

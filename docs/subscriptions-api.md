# `GET /api/subscriptions` — AI plan usage

Plan-limit usage of each AI subscription on this host, for the iOS usage widget.
Bearer-gated like every `/api/*`. Code: `server/lib/subscriptions.ts`, route in
`server/routes/gauge.ts`. Fixture: `contracts/subscriptions/api.json`.

```json
{ "ok": true, "subscriptions": [Subscription, ...] }
```

Always three entries, in this order: `chatgpt`, `gemini`, `kimi` (Claude was retired from active subscriptions).

## Subscription

| field | type | notes |
|---|---|---|
| `provider` | `"chatgpt" \| "gemini" \| "kimi"` | |
| `plan` | string \| null | Display name (`"Pro Lite"`, `"Advanced"`). null = no source names it. |
| `windows` | Window[] | `[]` when nothing is measured. |
| `status` | `"ok" \| "near" \| "limited" \| "unknown"` | `unknown` ⇔ no windows (and no "limit reached" flag). `limited`: a window ≥ 100 % or the provider says the limit is reached. `near`: a window ≥ 80 %. Else `ok`. |
| `updatedAt` | ISO string \| null | When the source last measured, not when the server answered. null = never. |

## Window

| field | type | notes |
|---|---|---|
| `label` | `"5h" \| "weekly" \| "daily" \| "monthly"` | Closed set; a source window that maps to none is left out. |
| `usedPct` | number | 0–100+, may be fractional. |
| `resetsAt` | ISO string \| null | Once a window's reset passes the server reports it as `usedPct: 0, resetsAt: null` until the source measures again. |
| `modelGroup` | `"Gemini models"` | Optional; marks Antigravity's Gemini model pool. Absent from other providers. |

## Sources (no source spends model tokens)

- **chatgpt** — the newest `token_count` event with the account-wide `rate_limits` (`limit_id` `"codex"` or absent, at least one window or a reached flag) in a Codex CLI rollout (`~/.codex/sessions/**/rollout-*.jsonl`, newest threads from `~/.codex/state_5.sqlite`, the last 512 KB of each). `primary` / `secondary` by `window_minutes` (300 → `5h`, 1440 → `daily`, 10080 → `weekly`, ~30 d → `monthly`); `plan_type` → `plan`; `rate_limit_reached_type` set → `limited` until its window resets (`"primary"` / `"secondary"` → that slot's, else any window's). As fresh as the last Codex turn on this host.
- **gemini** — `agy usage`, refreshed at most every 5 min on `/api/subscriptions`. This is a local CLI account-status command, not a model call. Only `Gemini Models` rows are surfaced (retired Claude rows are excluded). Remaining percentages become `usedPct`; both ISO and `YYYY-MM-DD HH:MM UTC` reset timestamps are parsed, and blank / 1970 resets become `null`.
- **kimi** — Kimi Code CLI's local OAuth credentials (`~/.kimi-code/credentials/*.json`) and strictly allowlisted managed endpoints (`https://api.kimi.ai/coding/v1` → `https://auth.kimi.ai/api/oauth/token`, `https://api.kimi.com/coding/v1` → `https://auth.kimi.com/api/oauth/token`, selected from `~/.kimi-code/config.toml` `[providers."managed:kimi-code"]` or `~/.kimi-code/region`). Non-allowlisted `base_url` values are rejected without sending credentials. Expired access tokens are refreshed via the fixed matching `/api/oauth/token` endpoint and persisted atomically. Parses both the `usages` map (`limit_month_total` / `limit_5h` / …) and legacy `usage` + `limits[]`, ordered longest-first (`monthly`, `weekly`, `daily`, `5h`). Refreshed at most every 5 min (including failed attempts) in parallel with `agy usage`; degrades to `unknown` when credentials are absent, config is non-allowlisted, or the endpoint is unreachable.

Reads and quota checks are cached 5 min; cached windows are re-rolled against `now` on every read.

## Example

See `contracts/subscriptions/api.json`.

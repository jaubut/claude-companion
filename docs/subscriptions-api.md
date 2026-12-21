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
| `plan` | string \| null | Display name (`"Max 20x"`, `"Pro Lite"`). null = no local source names it. |
| `windows` | Window[] | `[]` when nothing is measured. |
| `status` | `"ok" \| "near" \| "limited" \| "unknown"` | `unknown` ⇔ no windows (and no "limit reached" flag). `limited`: a window ≥ 100 % or the provider says the limit is reached. `near`: a window ≥ 80 %. Else `ok`. |
| `updatedAt` | ISO string \| null | When the source last measured, not when the server answered. null = never. |

## Window

| field | type | notes |
|---|---|---|
| `label` | `"5h" \| "weekly" \| "daily" \| "monthly"` | Closed set; a source window that maps to none is left out. |
| `usedPct` | number | 0–100+, may be fractional. |
| `resetsAt` | ISO string \| null | Once a window's reset passes the server reports it as `usedPct: 0, resetsAt: null` until the source measures again. |
| `modelGroup` | `"Gemini models" \| "Claude and GPT models"` | Optional; distinguishes Antigravity's separate shared pools. Absent from other providers. |

## Sources (all local, nothing spends tokens)

- **chatgpt** — the newest `token_count` event with the account-wide `rate_limits` (`limit_id` `"codex"` or absent, at least one window or a reached flag) in a Codex CLI rollout (`~/.codex/sessions/**/rollout-*.jsonl`, newest threads from `~/.codex/state_5.sqlite`, the last 512 KB of each). `primary` / `secondary` by `window_minutes` (300 → `5h`, 1440 → `daily`, 10080 → `weekly`, ~30 d → `monthly`); `plan_type` → `plan`; `rate_limit_reached_type` set → `limited` until its window resets (`"primary"` / `"secondary"` → that slot's, else any window's). As fresh as the last Codex turn on this host.
- **gemini** — `agy usage`, refreshed at most every 5 min on `/api/subscriptions`. This is a local CLI account-status command, not a model call. Remaining percentages become `usedPct`; Gemini and Claude/GPT pools are distinguished by `modelGroup`. The unset 1970 reset becomes null.
- **kimi** — `unknown` until a non-interactive local quota source is available. Kimi's documented `/usage` is interactive, so the server does not invent values from token telemetry.

File reads are cached 5 min.

## Example (real values, 2026-11-17)

See `contracts/subscriptions/api.json`.

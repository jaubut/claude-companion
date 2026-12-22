import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import {
  chatgptSubscription,
  parseAntigravityUsage,
  parseCodexRollout,
  parseKimiUsage,
  refreshAntigravityUsage,
  refreshKimiUsage,
  resetSubscriptionsCache,
  resolveKimiAuthUrl,
  resolveKimiBaseUrl,
  subscriptions,
  type Subscription,
} from "./subscriptions"

// Parsers run on captured fixtures (docs/fixtures/subscriptions/); the
// assembled shape is checked against the iOS contract fixture.

const FIX = join(import.meta.dir, "../../docs/fixtures/subscriptions")
const fixture = (name: string): string => readFileSync(join(FIX, name), "utf8")
const NOW = Date.parse("2026-11-17T10:30:00Z")

describe("chatgpt (codex rollout)", () => {
  const chatgpt = (text: string, now = NOW): Subscription => chatgptSubscription(parseCodexRollout(text), now)
  const event = (rl: Record<string, unknown>): string =>
    JSON.stringify({ timestamp: "2026-11-17T09:00:00.000Z", payload: { type: "token_count", rate_limits: rl } })

  test("captured tail: last rate_limits wins, partial first line skipped", () => {
    expect(chatgpt(fixture("codex-rollout-tail.jsonl"))).toEqual({
      provider: "chatgpt", plan: "Pro Lite", status: "ok", updatedAt: "2026-11-17T10:20:26.343Z",
      windows: [{ label: "weekly", usedPct: 55, resetsAt: "2026-11-18T15:30:13.000Z" }],
    })
  })

  test("5h + weekly, limit reached → limited", () => {
    const s = chatgpt(fixture("codex-rollout-limited.jsonl"))
    expect(s.plan).toBe("Plus")
    expect(s.status).toBe("limited")
    expect(s.windows.map((w) => [w.label, w.usedPct])).toEqual([["5h", 91.5], ["weekly", 100]])
  })

  test("limit reached ends when its window resets, not another's", () => {
    const text = fixture("codex-rollout-limited.jsonl") // reached: secondary (weekly, resets 2026-11-18T15:30:13Z)
    const afterPrimary = chatgpt(text, Date.parse("2026-11-18T14:30:00Z"))
    expect(afterPrimary.windows.map((w) => [w.label, w.usedPct])).toEqual([["5h", 0], ["weekly", 100]])
    expect(afterPrimary.status).toBe("limited")
    const afterAll = chatgpt(text, Date.parse("2026-11-26T00:00:00Z"))
    expect(afterAll.windows).toEqual([{ label: "5h", usedPct: 0, resetsAt: null }, { label: "weekly", usedPct: 0, resetsAt: null }])
    expect(afterAll.status).toBe("ok")
  })

  test("unnamed limit reached ends when any window resets", () => {
    const text = event({ primary: { used_percent: 40, window_minutes: 300, resets_at: 1795010400 }, rate_limit_reached_type: "workspace" })
    expect(chatgpt(text).status).toBe("limited")
    expect(chatgpt(text, Date.parse("2026-11-18T14:30:00Z")).status).toBe("ok")
  })

  test("model sub-limits and empty rate_limits don't shadow the plan's", () => {
    const text = [
      fixture("codex-rollout-limited.jsonl").trim(),
      event({ limit_id: "codex_spark", primary: { used_percent: 5, window_minutes: 300 }, plan_type: "plus" }),
      event({ limit_id: "codex", primary: null, secondary: null, plan_type: "plus", rate_limit_reached_type: null }),
    ].join("\n")
    expect(chatgpt(text).windows.map((w) => w.usedPct)).toEqual([91.5, 100])
  })

  test("out-of-range resets_at → resetsAt null, no throw", () => {
    const s = chatgpt(event({ primary: { used_percent: 10, window_minutes: 300, resets_at: 1e17 } }))
    expect(s.windows).toEqual([{ label: "5h", usedPct: 10, resetsAt: null }])
  })

  test("no rate_limits → null / unknown", () => {
    expect(parseCodexRollout('{"type":"event_msg","payload":{"type":"agent_message"}}\n')).toBeNull()
    expect(chatgptSubscription(null, NOW)).toEqual({ provider: "chatgpt", plan: null, windows: [], status: "unknown", updatedAt: null })
  })
})

describe("antigravity (gemini only)", () => {
  const pipedText = [
    "Gemini Models\tWeekly Limit Remaining\t85%\t2026-12-13T00:00:43Z",
    "Gemini Models\tFive Hour Limit Remaining\t40%\t2026-12-07T01:10:14Z",
    "Claude and GPT models\tWeekly Limit Remaining\t99%\t2026-12-10T19:13:25Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
  ].join("\n")

  const ttyText = [
    "Quota:",
    "Gemini Models          Weekly Limit Remaining     94%   2026-12-27 00:00 UTC",
    "Gemini Models          Five Hour Limit Remaining  100%  ",
    "Claude and GPT models  Weekly Limit Remaining     100%  ",
  ].join("\n")

  test("parses Gemini Models only (drops retired Claude rows) and handles ISO, space-UTC, blank, and 1970 resets", () => {
    expect(parseAntigravityUsage(pipedText, Date.parse("2026-12-06T20:00:00Z"))).toEqual({
      provider: "gemini", plan: null, status: "ok", updatedAt: "2026-12-06T20:00:00.000Z",
      windows: [
        { label: "weekly", usedPct: 15, resetsAt: "2026-12-13T00:00:43.000Z", modelGroup: "Gemini models" },
        { label: "5h", usedPct: 60, resetsAt: "2026-12-07T01:10:14.000Z", modelGroup: "Gemini models" },
      ],
    })
    expect(parseAntigravityUsage(ttyText, Date.parse("2026-12-22T19:00:00Z"))).toEqual({
      provider: "gemini", plan: null, status: "ok", updatedAt: "2026-12-22T19:00:00.000Z",
      windows: [
        { label: "weekly", usedPct: 6, resetsAt: "2026-12-27T00:00:00.000Z", modelGroup: "Gemini models" },
        { label: "5h", usedPct: 0, resetsAt: null, modelGroup: "Gemini models" },
      ],
    })
    const unset = "Gemini Models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z"
    expect(parseAntigravityUsage(unset, NOW)?.windows).toEqual([
      { label: "5h", usedPct: 0, resetsAt: null, modelGroup: "Gemini models" },
    ])
    expect(parseAntigravityUsage("failed", NOW)).toBeNull()
  })

  test("refreshes through an injected command, caches 5 min, and rolls over expired windows on read", async () => {
    resetSubscriptionsCache()
    let calls = 0
    const run = async () => { calls++; return pipedText }
    const now = Date.parse("2026-12-06T20:00:00Z")
    await refreshAntigravityUsage(now, "/unused", run)
    await refreshAntigravityUsage(now + 60_000, "/unused", run)
    expect(calls).toBe(1)
    expect(subscriptions(null, now).find((s) => s.provider === "gemini")?.windows).toHaveLength(2)

    // After the 5h reset passes, subscriptions() rolls it over to 0% without waiting for cache expiry.
    const after5h = subscriptions(null, Date.parse("2026-12-07T02:00:00Z")).find((s) => s.provider === "gemini")!
    expect(after5h.windows).toEqual([
      { label: "weekly", usedPct: 15, resetsAt: "2026-12-13T00:00:43.000Z", modelGroup: "Gemini models" },
      { label: "5h", usedPct: 0, resetsAt: null, modelGroup: "Gemini models" },
    ])
    resetSubscriptionsCache()
  })
})

describe("kimi (/usages)", () => {
  const livePayload = {
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", remaining: "100", resetTime: "2026-12-22T19:07:04Z" },
      },
    ],
    usages: {
      limit_5h: { used_ratio: 0, reset_time: "2026-12-22T19:07:03Z" },
      limit_month_total: { used_ratio: 0.8998, reset_time: "2027-01-04T00:00:00Z" },
      limit_month_code: { used_ratio: 0.7397, reset_time: "2027-01-04T00:00:00Z" },
    },
  }

  const legacyPayload = {
    user: { membership: { level: "LEVEL_ADVANCED" } },
    usage: { limit: "100", used: "24", remaining: "76", resetTime: "2026-12-29T00:00:00Z" },
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", used: "100", remaining: "0", resetTime: "2026-12-22T22:00:00Z" },
      },
    ],
  }

  test("parses current Kimi usages map (monthly + 5h, ordered longest-first, near status)", () => {
    const now = Date.parse("2026-12-22T19:00:00Z")
    expect(parseKimiUsage(livePayload, now)).toEqual({
      provider: "kimi",
      plan: null,
      status: "near",
      updatedAt: "2026-12-22T19:00:00.000Z",
      windows: [
        { label: "monthly", usedPct: 90, resetsAt: "2027-01-04T00:00:00.000Z" },
        { label: "5h", usedPct: 0, resetsAt: "2026-12-22T19:07:03.000Z" },
      ],
    })
  })

  test("parses legacy Kimi payload with membership plan, weekly + 5h windows, and limited status", () => {
    const now = Date.parse("2026-12-22T19:00:00Z")
    expect(parseKimiUsage(legacyPayload, now)).toEqual({
      provider: "kimi",
      plan: "Advanced",
      status: "limited",
      updatedAt: "2026-12-22T19:00:00.000Z",
      windows: [
        { label: "weekly", usedPct: 24, resetsAt: "2026-12-29T00:00:00.000Z" },
        { label: "5h", usedPct: 100, resetsAt: "2026-12-22T22:00:00.000Z" },
      ],
    })
  })

  test("rejects empty/non-object payloads cleanly", () => {
    expect(parseKimiUsage(null, NOW)).toBeNull()
    expect(parseKimiUsage("bad", NOW)).toBeNull()
    expect(parseKimiUsage({}, NOW)).toBeNull()
  })

  test("resolves base URL from config.toml or region and derives matching auth URL", () => {
    const home = mkdtempSync(join(tmpdir(), "kimi-cfg-"))
    mkdirSync(join(home, ".kimi-code"), { recursive: true })
    expect(resolveKimiBaseUrl(home)).toBe("https://api.kimi.ai/coding/v1")
    writeFileSync(join(home, ".kimi-code", "region"), "cn\n")
    expect(resolveKimiBaseUrl(home)).toBe("https://api.kimi.com/coding/v1")
    writeFileSync(
      join(home, ".kimi-code", "config.toml"),
      '[providers."managed:kimi-code"]\ntype = "kimi"\nbase_url = "https://api.kimi.ai/coding/v1/"\n',
    )
    expect(resolveKimiBaseUrl(home)).toBe("https://api.kimi.ai/coding/v1")
    expect(resolveKimiAuthUrl("https://api.kimi.ai/coding/v1")).toBe("https://auth.kimi.ai/api/oauth/token")
    expect(resolveKimiAuthUrl("https://api.kimi.com/coding/v1")).toBe("https://auth.kimi.com/api/oauth/token")
  })

  test("refreshes through injected fetcher, caches 5 min, rolls over on read, and tolerates errors", async () => {
    resetSubscriptionsCache()
    const now = Date.parse("2026-12-22T19:00:00Z")
    await refreshKimiUsage(now, "/unused", async () => { throw new Error("offline") })
    expect(subscriptions(null, now).find((s) => s.provider === "kimi")).toEqual({
      provider: "kimi", plan: null, windows: [], status: "unknown", updatedAt: null,
    })

    let calls = 0
    const run = async () => { calls++; return livePayload }
    await Promise.all([refreshKimiUsage(now, "/unused", run), refreshKimiUsage(now, "/unused", run)])
    await refreshKimiUsage(now + 60_000, "/unused", run)
    expect(calls).toBe(1)

    const live = subscriptions(null, now).find((s) => s.provider === "kimi")!
    expect(live.status).toBe("near")
    expect(live.windows.map((w) => [w.label, w.usedPct])).toEqual([["monthly", 90], ["5h", 0]])

    const rolledMonth = subscriptions(null, Date.parse("2027-01-05T00:00:00Z")).find((s) => s.provider === "kimi")!
    expect(rolledMonth.status).toBe("ok")
    expect(rolledMonth.windows).toEqual([
      { label: "monthly", usedPct: 0, resetsAt: null },
      { label: "5h", usedPct: 0, resetsAt: null },
    ])
    resetSubscriptionsCache()
  })
})

describe("subscriptions()", () => {
  test("reads a fake home: state db → rollout; ignores retired claude auth; matches the contract shape", () => {
    resetSubscriptionsCache()
    const home = mkdtempSync(join(tmpdir(), "subs-"))
    mkdirSync(join(home, ".codex"))
    const rollout = join(home, "rollout.jsonl")
    writeFileSync(rollout, fixture("codex-rollout-tail.jsonl"))
    const db = new Database(join(home, ".codex", "state_5.sqlite"))
    db.run("create table threads (rollout_path text, updated_at integer, updated_at_ms integer)")
    db.run("insert into threads values ('', 9, null), (?, 1, null)", [rollout])
    db.close()
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationRateLimitTier: "default_claude_max_20x" } }))

    const subs = subscriptions(null, NOW, home)
    expect(subs.map((s) => [s.provider, s.plan, s.status])).toEqual([["chatgpt", "Pro Lite", "ok"], ["gemini", null, "unknown"], ["kimi", null, "unknown"]])
    expect(subs.some((s) => (s.provider as string) === "claude")).toBe(false)

    // Cached: the rollout is not re-read within CACHE_MS.
    writeFileSync(rollout, "")
    expect(subscriptions(null, NOW + 60_000, home)[0]!.plan).toBe("Pro Lite")

    const contract = JSON.parse(readFileSync(join(import.meta.dir, "../../contracts/subscriptions/api.json"), "utf8")) as { ok: true; subscriptions: Subscription[] }
    expect(contract.subscriptions.map((s) => s.provider)).toEqual(["chatgpt", "gemini", "kimi"])
    const keys = (s: Subscription): string[] => Object.keys(s).sort()
    for (const s of contract.subscriptions) expect(keys(s)).toEqual(keys(subs[0]!))
    expect(Object.keys(contract.subscriptions[0]!.windows[0]!).sort()).toEqual(Object.keys(subs[0]!.windows[0]!).sort())
    resetSubscriptionsCache()
  })
})

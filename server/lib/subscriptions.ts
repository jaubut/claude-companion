// AI subscriptions' plan usage for the phone widget: ChatGPT (Codex), Gemini, Kimi.
// Contract: docs/subscriptions-api.md. Nothing here spends model tokens:
//   - chatgpt: the newest `rate_limits` a Codex rollout logged (~/.codex/sessions,
//              located through ~/.codex/state_5.sqlite).
//   - gemini:  `agy usage` refreshes Antigravity's Gemini model quotas.
//   - kimi:    Kimi Code CLI's local OAuth credentials + GET <base_url>/usages.
// Claude was retired from active subscriptions. Reads and quota checks are cached CACHE_MS.

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

type Provider = "chatgpt" | "gemini" | "kimi"
type WindowLabel = "5h" | "weekly" | "daily" | "monthly"
type SubStatus = "ok" | "near" | "limited" | "unknown"

interface SubWindow { label: WindowLabel; usedPct: number; resetsAt: string | null; modelGroup?: "Gemini models" }
export interface Subscription {
  provider: Provider
  plan: string | null
  windows: SubWindow[]
  status: SubStatus
  updatedAt: string | null // when the source last measured; null = never
}

const CACHE_MS = 5 * 60_000
const NEAR_PCT = 80
const TAIL_BYTES = 512 * 1024
const ROLLOUTS_MAX = 8
export interface KimiEndpoints {
  baseUrl: string
  usagesUrl: string
  authUrl: string
}

const KIMI_ALLOWED_HOSTS: Readonly<Record<string, KimiEndpoints>> = {
  "api.kimi.ai": {
    baseUrl: "https://api.kimi.ai/coding/v1",
    usagesUrl: "https://api.kimi.ai/coding/v1/usages",
    authUrl: "https://auth.kimi.ai/api/oauth/token",
  },
  "api.kimi.com": {
    baseUrl: "https://api.kimi.com/coding/v1",
    usagesUrl: "https://api.kimi.com/coding/v1/usages",
    authUrl: "https://auth.kimi.com/api/oauth/token",
  },
}
const KIMI_OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098"
const KIMI_TOKEN_SKEW_MS = 30_000

// null for NaN or a ms value outside Date's range (toISOString would throw).
function iso(ms: number): string | null {
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function parseResetTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return iso(raw < 1e12 ? raw * 1000 : raw)
  }
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const utcSpace = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?\s+UTC$/i.exec(trimmed)
  const normalized = utcSpace ? `${utcSpace[1]}T${utcSpace[2]}:${utcSpace[3] ?? "00"}Z` : trimmed
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

// A window whose reset already passed has rolled over: nothing used in it yet
// as far as this host knows.
function rolled(w: SubWindow, now: number): SubWindow {
  const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  return Number.isFinite(t) && t <= now ? { ...w, usedPct: 0, resetsAt: null } : w
}

function statusOf(windows: SubWindow[], limited = false): SubStatus {
  if (limited) return "limited"
  if (windows.length === 0) return "unknown"
  const max = Math.max(...windows.map((w) => w.usedPct))
  return max >= 100 ? "limited" : max >= NEAR_PCT ? "near" : "ok"
}

function rollSubscription(sub: Subscription, now: number): Subscription {
  const windows = sub.windows.map((w) => rolled(w, now))
  return { ...sub, windows, status: statusOf(windows) }
}

function labelForMinutes(min: number): WindowLabel | null {
  if (min === 300) return "5h"
  if (min === 1440) return "daily"
  if (min === 10080) return "weekly"
  if (min >= 40320 && min <= 44640) return "monthly"
  return null
}

function finiteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

function roundPct(pct: number): number {
  return Math.max(0, Math.round(pct * 10) / 10)
}

// ---- ChatGPT / Codex ----

const CODEX_PLANS: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" }

const CODEX_SLOTS = ["primary", "secondary"] as const
type CodexSlot = (typeof CODEX_SLOTS)[number]

// One rollout event's rate limits as logged: windows not rolled over yet, so
// the "limit reached" flag can be judged against the current time on each read.
export interface CodexRead {
  plan: string | null
  slots: Partial<Record<CodexSlot, SubWindow>>
  reached: string | null // rate_limit_reached_type
  updatedAt: string | null
}

// The last `token_count` event carrying the account-wide `rate_limits` in a
// rollout JSONL chunk (a partial first line from a tail read is skipped). null = none in it.
export function parseCodexRollout(text: string): CodexRead | null {
  const lines = text.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"rate_limits"')) continue
    let ev: Record<string, unknown>
    try { ev = JSON.parse(line) } catch { continue }
    const p = ev.payload as Record<string, unknown> | undefined
    const rl = p?.rate_limits as Record<string, unknown> | null | undefined
    if (!rl || typeof rl !== "object") continue
    // Model-specific sub-limits (e.g. Spark buckets) aren't the plan's usage.
    if (typeof rl.limit_id === "string" && rl.limit_id !== "codex") continue
    const slots: CodexRead["slots"] = {}
    for (const k of CODEX_SLOTS) {
      const s = rl[k] as Record<string, unknown> | null | undefined
      if (!s || typeof s !== "object") continue
      const label = typeof s.window_minutes === "number" ? labelForMinutes(s.window_minutes) : null
      if (!label || typeof s.used_percent !== "number") continue
      const resetsAt = typeof s.resets_at === "number" ? iso(s.resets_at * 1000) : null
      slots[k] = { label, usedPct: s.used_percent, resetsAt }
    }
    const reached = typeof rl.rate_limit_reached_type === "string" ? rl.rate_limit_reached_type : null
    if (!slots.primary && !slots.secondary && reached === null) continue
    const planType = typeof rl.plan_type === "string" ? rl.plan_type : null
    const ts = typeof ev.timestamp === "string" && Number.isFinite(Date.parse(ev.timestamp)) ? new Date(ev.timestamp).toISOString() : null
    return { plan: planType ? CODEX_PLANS[planType] ?? planType : null, slots, reached, updatedAt: ts }
  }
  return null
}

// Windows rolled over at `now`. A "limit reached" flag ends once its window
// resets: the named slot's ("primary" / "secondary"), else any window's.
export function chatgptSubscription(r: CodexRead | null, now: number): Subscription {
  if (!r) return { provider: "chatgpt", plan: null, windows: [], status: "unknown", updatedAt: null }
  const named = (r.reached === "primary" || r.reached === "secondary") && r.slots[r.reached] ? r.reached : null
  const windows: SubWindow[] = []
  let limited = r.reached !== null
  for (const k of CODEX_SLOTS) {
    const w = r.slots[k]
    if (!w) continue
    const cur = rolled(w, now)
    if (cur !== w && (named === null || named === k)) limited = false
    windows.push(cur)
  }
  return { provider: "chatgpt", plan: r.plan, windows, status: statusOf(windows, limited), updatedAt: r.updatedAt }
}

function tail(path: string): string {
  const fd = openSync(path, "r")
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return buf.toString("utf8")
  } finally {
    closeSync(fd)
  }
}

function readCodex(home: string): CodexRead | null {
  const db = join(home, ".codex", "state_5.sqlite")
  if (!existsSync(db)) return null
  let paths: string[]
  try {
    const d = new Database(db, { readonly: true })
    try {
      paths = (d.query(`select rollout_path as p from threads where rollout_path != ''
        order by coalesce(updated_at_ms, updated_at * 1000) desc limit ?`).all(ROLLOUTS_MAX) as Array<{ p: string }>).map((r) => r.p)
    } finally { d.close() }
  } catch { return null }
  for (const p of paths) {
    try {
      const read = parseCodexRollout(tail(p))
      if (read) return read
    } catch { /* rotated / unreadable: next */ }
  }
  return null
}

// ---- Antigravity (`agy usage` — Gemini models only) ----

export function parseAntigravityUsage(text: string, now = Date.now()): Subscription | null {
  const windows: SubWindow[] = []
  const re = /^Gemini Models[ \t]+(Weekly|Five Hour) Limit Remaining[ \t]+(\d+(?:\.\d+)?)%(?:[ \t]+([^\r\n]*))?$/gm
  for (const m of text.matchAll(re)) {
    const label: WindowLabel = m[1] === "Weekly" ? "weekly" : "5h"
    const remaining = Number(m[2])
    if (!Number.isFinite(remaining)) continue
    const resetsAt = parseResetTimestamp(m[3])
    windows.push(rolled({ label, usedPct: Math.min(100, roundPct(100 - remaining)), resetsAt, modelGroup: "Gemini models" }, now))
  }
  return windows.length ? { provider: "gemini", plan: null, windows, status: statusOf(windows), updatedAt: iso(now) } : null
}

let agyCache: { at: number; subscription: Subscription | null } | null = null
let agyRefresh: Promise<void> | null = null

export async function refreshAntigravityUsage(
  now = Date.now(), home = homedir(), run?: () => Promise<string>,
): Promise<void> {
  if (!run && process.env.NODE_ENV === "test") return
  if (agyCache && now - agyCache.at < CACHE_MS) return
  if (agyRefresh) return agyRefresh
  const execute = run ?? (async () => {
    const bin = join(home, ".local", "bin", "agy")
    const proc = Bun.spawn([existsSync(bin) ? bin : "agy", "usage"], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => { try { proc.kill() } catch { /* already exited */ } }, 10_000)
    try {
      const out = await new Response(proc.stdout).text()
      return await proc.exited === 0 ? out : ""
    } finally {
      clearTimeout(timer)
    }
  })
  agyRefresh = execute().then((text) => {
    const subscription = parseAntigravityUsage(text, now)
    agyCache = { at: now, subscription: subscription ?? agyCache?.subscription ?? null }
  }).catch(() => {
    agyCache = { at: now, subscription: agyCache?.subscription ?? null }
  }).finally(() => { agyRefresh = null })
  return agyRefresh
}

// ---- Kimi Code (`GET <base_url>/usages`) ----

function formatKimiPlan(level: unknown): string | null {
  if (typeof level !== "string") return null
  const cleaned = level.trim().replace(/^(?:LEVEL|MEMBERSHIP)_/i, "")
  if (!cleaned) return null
  return cleaned
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
    .join(" ")
}

function minutesFromKimiWindow(win: unknown): number | null {
  if (!win || typeof win !== "object" || Array.isArray(win)) return null
  const w = win as Record<string, unknown>
  const duration = finiteNumber(w.duration)
  if (duration === null || duration <= 0) return null
  const unit = typeof w.timeUnit === "string" ? w.timeUnit.trim().toUpperCase() : "TIME_UNIT_MINUTE"
  if (unit === "TIME_UNIT_SECOND" || unit === "SECOND" || unit === "SECONDS") return duration / 60
  if (unit === "TIME_UNIT_MINUTE" || unit === "MINUTE" || unit === "MINUTES") return duration
  if (unit === "TIME_UNIT_HOUR" || unit === "HOUR" || unit === "HOURS") return duration * 60
  if (unit === "TIME_UNIT_DAY" || unit === "DAY" || unit === "DAYS") return duration * 1440
  return null
}

function parseKimiWindowDetail(raw: unknown, label: WindowLabel, now: number): SubWindow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const d = raw as Record<string, unknown>
  const limit = finiteNumber(d.limit)
  const used = finiteNumber(d.used)
  const remaining = finiteNumber(d.remaining)
  let usedPct: number | null = null
  if (limit !== null && limit > 0) {
    if (used !== null) usedPct = roundPct((used / limit) * 100)
    else if (remaining !== null) usedPct = roundPct(((limit - remaining) / limit) * 100)
  } else if (used !== null && used >= 0 && used <= 100) {
    usedPct = roundPct(used)
  } else if (remaining !== null && remaining >= 0 && remaining <= 100) {
    usedPct = roundPct(100 - remaining)
  }
  if (usedPct === null) return null
  const resetsAt = parseResetTimestamp(d.resetTime ?? d.resetsAt ?? d.reset_at)
  return rolled({ label, usedPct, resetsAt }, now)
}

function parseKimiRatioEntry(raw: unknown, label: WindowLabel, now: number): SubWindow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const d = raw as Record<string, unknown>
  const ratio = finiteNumber(d.used_ratio ?? d.usedRatio)
  if (ratio === null || ratio < 0) return null
  const usedPct = roundPct(ratio * 100)
  const resetsAt = parseResetTimestamp(d.reset_time ?? d.resetTime ?? d.resetsAt ?? d.reset_at)
  return rolled({ label, usedPct, resetsAt }, now)
}

const WINDOW_ORDER: Record<WindowLabel, number> = { monthly: 0, weekly: 1, daily: 2, "5h": 3 }

export function parseKimiUsage(raw: unknown, now = Date.now()): Subscription | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const user = obj.user && typeof obj.user === "object" && !Array.isArray(obj.user) ? obj.user as Record<string, unknown> : null
  const membership = user?.membership && typeof user.membership === "object" && !Array.isArray(user.membership)
    ? user.membership as Record<string, unknown>
    : obj.membership && typeof obj.membership === "object" && !Array.isArray(obj.membership)
      ? obj.membership as Record<string, unknown>
      : null
  const plan = formatKimiPlan(membership?.level ?? obj.plan)

  const windows: SubWindow[] = []
  const seen = new Set<WindowLabel>()
  const addWindow = (w: SubWindow | null) => {
    if (!w || seen.has(w.label)) return
    seen.add(w.label)
    windows.push(w)
  }

  // Current Kimi Code API shape: `usages: { limit_month_total, limit_month_code, limit_5h, ... }` with `used_ratio`.
  const usages = obj.usages && typeof obj.usages === "object" && !Array.isArray(obj.usages)
    ? obj.usages as Record<string, unknown>
    : null
  if (usages) {
    addWindow(parseKimiRatioEntry(usages.limit_month_total ?? usages.limit_month ?? usages.limit_month_code, "monthly", now))
    addWindow(parseKimiRatioEntry(usages.limit_week_total ?? usages.limit_weekly ?? usages.limit_7d, "weekly", now))
    addWindow(parseKimiRatioEntry(usages.limit_day_total ?? usages.limit_daily ?? usages.limit_24h, "daily", now))
    addWindow(parseKimiRatioEntry(usages.limit_5h ?? usages.limit_5hour, "5h", now))
  }

  // Legacy / alternate Kimi Code API shape: top-level `usage` (weekly) + `limits[]` sliding windows.
  if (!usages) addWindow(parseKimiWindowDetail(obj.usage, "weekly", now))
  if (Array.isArray(obj.limits)) {
    for (const entry of obj.limits) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const e = entry as Record<string, unknown>
      const mins = minutesFromKimiWindow(e.window ?? e)
      const label = mins !== null ? labelForMinutes(mins) : null
      if (!label) continue
      addWindow(parseKimiWindowDetail(e.detail ?? e, label, now))
    }
  }

  windows.sort((a, b) => WINDOW_ORDER[a.label] - WINDOW_ORDER[b.label])

  if (windows.length === 0 && !plan) return null
  return {
    provider: "kimi",
    plan,
    windows,
    status: statusOf(windows),
    updatedAt: windows.length ? iso(now) : null,
  }
}

function allowlistedKimiEndpoints(rawUrl: string): KimiEndpoints | null {
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
      return null
    }
    const path = u.pathname.replace(/\/+$/, "")
    if (path !== "/coding/v1") return null
    const host = u.hostname.toLowerCase()
    return Object.hasOwn(KIMI_ALLOWED_HOSTS, host) ? KIMI_ALLOWED_HOSTS[host]! : null
  } catch {
    return null
  }
}

export function resolveKimiEndpoints(home = homedir()): KimiEndpoints | null {
  const configPath = join(home, ".kimi-code", "config.toml")
  if (existsSync(configPath)) {
    try {
      const toml = readFileSync(configPath, "utf8")
      let inKimiProvider = false
      for (const rawLine of toml.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line.startsWith("[")) {
          inKimiProvider = /^\[providers\."?managed:kimi-code"?\]$/i.test(line)
          continue
        }
        if (!inKimiProvider) continue
        const m = /^base_url\s*=\s*"([^"]*)"/.exec(line)
        if (m) return allowlistedKimiEndpoints(m[1]!)
      }
    } catch { /* fallback to region */ }
  }
  const regionPath = join(home, ".kimi-code", "region")
  if (existsSync(regionPath)) {
    try {
      if (readFileSync(regionPath, "utf8").trim().toLowerCase() === "cn") return KIMI_ALLOWED_HOSTS["api.kimi.com"]!
    } catch { /* default global */ }
  }
  return KIMI_ALLOWED_HOSTS["api.kimi.ai"]!
}

export function resolveKimiBaseUrl(home = homedir()): string | null {
  return resolveKimiEndpoints(home)?.baseUrl ?? null
}

export function resolveKimiAuthUrl(baseUrl: string): string | null {
  return allowlistedKimiEndpoints(baseUrl)?.authUrl ?? null
}

interface KimiCredential {
  path: string
  data: Record<string, unknown>
  accessToken: string | null
  refreshToken: string | null
  expiresAtMs: number | null
}

function readKimiCredential(home: string): KimiCredential | null {
  const dir = join(home, ".kimi-code", "credentials")
  if (!existsSync(dir)) return null
  let files: Array<{ path: string; mtimeMs: number }>
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const path = join(dir, f)
        try { return { path, mtimeMs: statSync(path).mtimeMs } } catch { return null }
      })
      .filter((x): x is { path: string; mtimeMs: number } => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return null
  }
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(file.path, "utf8")) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      const data = parsed as Record<string, unknown>
      const accessToken = typeof data.access_token === "string" && data.access_token.trim() ? data.access_token.trim() : null
      const refreshToken = typeof data.refresh_token === "string" && data.refresh_token.trim() ? data.refresh_token.trim() : null
      if (!accessToken && !refreshToken) continue
      const rawExp = finiteNumber(data.expires_at)
      const expiresAtMs = rawExp !== null && rawExp > 0 ? (rawExp < 1e12 ? rawExp * 1000 : rawExp) : null
      return { path: file.path, data, accessToken, refreshToken, expiresAtMs }
    } catch { /* malformed credential file */ }
  }
  return null
}

function persistKimiCredential(cred: KimiCredential, next: Record<string, unknown>): void {
  const tmp = `${cred.path}.tmp.${crypto.randomUUID()}`
  try {
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
    renameSync(tmp, cred.path)
  } catch {
    try { unlinkSync(tmp) } catch { /* already gone */ }
  }
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

async function refreshKimiOAuthToken(cred: KimiCredential, authUrl: string, now: number, fetchFn: FetchLike): Promise<string | null> {
  if (!cred.refreshToken) return null
  const body = new URLSearchParams({
    client_id: KIMI_OAUTH_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: cred.refreshToken,
  })
  const res = await fetchFn(authUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) return null
  const raw = await res.json().catch(() => null)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const payload = raw as Record<string, unknown>
  const accessToken = typeof payload.access_token === "string" && payload.access_token.trim() ? payload.access_token.trim() : null
  if (!accessToken) return null
  const expiresIn = finiteNumber(payload.expires_in)
  const next: Record<string, unknown> = { ...cred.data, access_token: accessToken }
  if (typeof payload.refresh_token === "string" && payload.refresh_token.trim()) next.refresh_token = payload.refresh_token.trim()
  if (typeof payload.token_type === "string" && payload.token_type.trim()) next.token_type = payload.token_type.trim()
  if (typeof payload.scope === "string" && payload.scope.trim()) next.scope = payload.scope.trim()
  if (expiresIn !== null && expiresIn > 0) {
    next.expires_in = Math.round(expiresIn)
    next.expires_at = Math.floor(now / 1000) + Math.round(expiresIn)
  }
  persistKimiCredential(cred, next)
  return accessToken
}

async function fetchKimiUsageJson(usagesUrl: string, token: string, fetchFn: FetchLike): Promise<{ status: number; json: unknown }> {
  const res = await fetchFn(usagesUrl, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) return { status: res.status, json: null }
  return { status: res.status, json: await res.json().catch(() => null) }
}

let kimiCache: { at: number; subscription: Subscription | null } | null = null
let kimiRefresh: Promise<void> | null = null

export async function refreshKimiUsage(
  now = Date.now(), home = homedir(), run?: () => Promise<unknown>, fetchFn?: FetchLike,
): Promise<void> {
  if (!run && !fetchFn && process.env.NODE_ENV === "test") return
  if (kimiCache && now - kimiCache.at < CACHE_MS) return
  if (kimiRefresh) return kimiRefresh
  const httpFetch: FetchLike = fetchFn ?? fetch
  const execute = run ?? (async () => {
    const endpoints = resolveKimiEndpoints(home)
    if (!endpoints) return null
    const cred = readKimiCredential(home)
    if (!cred) return null
    const tokenFresh = Boolean(cred.accessToken && (cred.expiresAtMs === null || cred.expiresAtMs > now + KIMI_TOKEN_SKEW_MS))
    if (tokenFresh && cred.accessToken) {
      const first = await fetchKimiUsageJson(endpoints.usagesUrl, cred.accessToken, httpFetch)
      if (first.status >= 200 && first.status < 300) return first.json
      if (first.status !== 401) return null
    }
    const refreshed = await refreshKimiOAuthToken(cred, endpoints.authUrl, now, httpFetch)
    if (!refreshed) return null
    const second = await fetchKimiUsageJson(endpoints.usagesUrl, refreshed, httpFetch)
    return second.status >= 200 && second.status < 300 ? second.json : null
  })
  kimiRefresh = execute().then((raw) => {
    const subscription = parseKimiUsage(raw, now)
    kimiCache = { at: now, subscription: subscription ?? kimiCache?.subscription ?? null }
  }).catch(() => {
    kimiCache = { at: now, subscription: kimiCache?.subscription ?? null }
  }).finally(() => { kimiRefresh = null })
  return kimiRefresh
}

// ---- assembly + cache ----

let cache: { at: number; chatgpt: CodexRead | null } | null = null

export function subscriptions(_account: unknown = null, now = Date.now(), home = homedir()): Subscription[] {
  if (!cache || now - cache.at >= CACHE_MS) {
    cache = { at: now, chatgpt: readCodex(home) }
  }
  return [
    chatgptSubscription(cache.chatgpt, now),
    agyCache?.subscription ? rollSubscription(agyCache.subscription, now) : { provider: "gemini", plan: null, windows: [], status: "unknown", updatedAt: null },
    kimiCache?.subscription ? rollSubscription(kimiCache.subscription, now) : { provider: "kimi", plan: null, windows: [], status: "unknown", updatedAt: null },
  ]
}

export function resetSubscriptionsCache(): void { cache = null; agyCache = null; kimiCache = null }

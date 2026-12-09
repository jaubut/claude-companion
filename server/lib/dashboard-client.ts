import { readSecretValue } from "./secret-store"

// tls-dashboard-v2 client for Quick Capture + receipts. Auth is the headless
// admin header `X-API-Key: <TLS_DASHBOARD_API_KEY>`, the key read per call from
// the vault store (~/.config/tls-agent/secrets.env) — never from process.env,
// never logged, never put in an error. Base URL: COMPANION_DASHBOARD_URL
// (default https://techlab.apies.dev). Redirects are refused: the key header
// must never follow a 30x to another origin.

export const DASHBOARD_KEY_NAME = "TLS_DASHBOARD_API_KEY"
const DASHBOARD_JEREMIE_KEY_NAMES = ["TRIPS_API_KEY_JEREMIE", "TLS_DASHBOARD_JEREMIE_API_KEY"] as const
const DASHBOARD_SYSTEM_KEY_NAMES = ["TLS_DASHBOARD_SYSTEM_API_KEY", "TRIPS_API_KEY_SYSTEM"] as const
const DEFAULT_URL = "https://techlab.apies.dev"
const DEFAULT_USER_AGENT = "claude-companion/1.0"
const DEFAULT_TIMEOUT_MS = 15_000
// extract = image → B&W PDF (puppeteer) + a vision call: slow by design.
export const EXTRACT_TIMEOUT_MS = 120_000

export class DashboardKeyMissing extends Error {
  constructor() { super("dashboard_key_missing"); this.name = "DashboardKeyMissing" }
}

/** Network error, timeout, redirect or 5xx/429: worth a retry later. */
export class DashboardUnreachable extends Error {
  constructor(public readonly status: number, reason: string) {
    super(`dashboard unreachable: ${reason}`)
    this.name = "DashboardUnreachable"
  }
}

export interface DashReply { status: number; json: Record<string, unknown> | null }

export function dashboardBase(): string {
  const raw = (process.env.COMPANION_DASHBOARD_URL || DEFAULT_URL).trim()
  return raw.replace(/\/+$/, "")
}

/**
 * Read the dashboard API key per call from the vault store (never cached in process.env, never logged).
 * Privileged-origin writes (`origin: "jeremie"` | `"system"` | `"client"`) prefer the matching scoped key
 * (matching tls-dashboard-v2 `API_KEYS` and ~/.agents/tools/dashboard-api.ts) and fall back to TLS_DASHBOARD_API_KEY.
 */
export function dashboardKey(origin?: string): string | null {
  const o = origin?.trim().toLowerCase()
  if (o === "jeremie") {
    for (const name of DASHBOARD_JEREMIE_KEY_NAMES) {
      const k = readSecretValue(name)
      if (k) return k
    }
  } else if (o === "system" || o === "client") {
    for (const name of DASHBOARD_SYSTEM_KEY_NAMES) {
      const k = readSecretValue(name)
      if (k) return k
    }
  }
  return readSecretValue(DASHBOARD_KEY_NAME)
}

/** `accounting/2026-10/x` → `accounting/2026-10/x` with each segment encoded. */
export function encodeIdPath(id: string): string {
  return id.split("/").map(encodeURIComponent).join("/")
}

export interface DashboardCallOpts {
  timeoutMs?: number
  /** Desired task origin for privileged write routes (`jeremie` | `system` | `client`). */
  origin?: string
}

function resolveCallOpts(opts?: number | DashboardCallOpts): { timeoutMs: number; origin?: string } {
  if (typeof opts === "number") return { timeoutMs: opts }
  return { timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, origin: opts?.origin }
}

async function send(method: string, path: string, body: unknown, timeoutMs: number, origin?: string): Promise<Response> {
  const key = dashboardKey(origin)
  if (!key) throw new DashboardKeyMissing()
  const headers: Record<string, string> = {
    "X-API-Key": key,
    Accept: "application/json",
    "User-Agent": DEFAULT_USER_AGENT,
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  let res: Response
  try {
    res = await fetch(dashboardBase() + path, {
      method, headers, redirect: "manual",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new DashboardUnreachable(0, e instanceof Error ? e.name : "network")
  }
  if (res.status >= 300 && res.status < 400) {
    void res.body?.cancel()
    throw new DashboardUnreachable(res.status, "redirect refused")
  }
  if (res.status >= 500 || res.status === 429) {
    void res.body?.cancel()
    throw new DashboardUnreachable(res.status, `http ${res.status}`)
  }
  return res
}

/** Any JSON body (arrays included); `value` is undefined for a non-JSON body. Same error rules as dashboardJson. */
export async function dashboardValue(method: string, path: string, body?: unknown, opts?: number | DashboardCallOpts): Promise<{ status: number; value: unknown }> {
  const { timeoutMs, origin } = resolveCallOpts(opts)
  const res = await send(method, path, body, timeoutMs, origin)
  const text = await res.text().catch(() => "")
  try {
    return { status: res.status, value: JSON.parse(text) as unknown }
  } catch {
    return { status: res.status, value: undefined } // non-JSON body (e.g. an HTML 404)
  }
}

/** JSON call. 4xx come back as a reply (caller decides); 5xx/network throw. */
export async function dashboardJson(method: string, path: string, body?: unknown, opts?: number | DashboardCallOpts): Promise<DashReply> {
  const { status, value } = await dashboardValue(method, path, body, opts)
  const json = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  return { status, json }
}

/** Raw bytes (receipt PDF, voice memo audio). null on 404. */
export async function dashboardBytes(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const res = await send("GET", path, undefined, timeoutMs)
  if (res.status === 404) { void res.body?.cancel(); return null }
  if (!res.ok) { void res.body?.cancel(); throw new DashboardUnreachable(res.status, `http ${res.status}`) }
  const mime = res.headers.get("content-type") || "application/octet-stream"
  return { bytes: new Uint8Array(await res.arrayBuffer()), mime }
}

// ── Typed calls ──

export function postInbox(text: string, typeHint: string): Promise<DashReply> {
  return dashboardJson("POST", "/api/inbox", { raw_text: text, type_hint: typeHint })
}

export function extractReceipt(input: { image?: string; pdf?: string }): Promise<DashReply> {
  return dashboardJson("POST", "/api/expense/extract", input, EXTRACT_TIMEOUT_MS)
}

export function saveExpense(fields: Record<string, unknown>): Promise<DashReply> {
  return dashboardJson("POST", "/api/expense/save", fields, 60_000)
}

export function patchExpense(id: string, fields: Record<string, unknown>): Promise<DashReply> {
  return dashboardJson("PATCH", `/api/expense/${encodeIdPath(id)}`, fields)
}

/** `{km, method, lat, lon}` | `{km: null, reason}` — tls-dashboard-v2 POST /api/geo/office-distance (Granby office). */
export function officeDistance(address: string): Promise<DashReply> {
  return dashboardJson("POST", "/api/geo/office-distance", { address })
}

export function fetchReceiptFile(filename: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  return dashboardBytes(`/api/expense/receipt/${encodeURIComponent(filename)}`)
}

// ── Voice memos (inbox_entries rows with type_hint "voice-memo") ──

// Deepgram on a 30-min memo, a ~30 MB audio download: both outlast the default.
export const VOICE_SLOW_TIMEOUT_MS = 120_000

export function startRecording(mime: string, typeHint: string): Promise<DashReply> {
  return dashboardJson("POST", "/api/inbox/recording/start", { mime, type_hint: typeHint })
}

export function postRecordingChunk(id: number, seq: number, audio: string): Promise<DashReply> {
  return dashboardJson("POST", `/api/inbox/recording/${id}/chunk`, { seq, audio }, 30_000)
}

export function finalizeRecording(id: number): Promise<DashReply> {
  return dashboardJson("POST", `/api/inbox/recording/${id}/finalize`, {}, 60_000)
}

export function transcribeInbox(id: number): Promise<DashReply> {
  return dashboardJson("POST", `/api/inbox/${id}/transcribe`, {}, VOICE_SLOW_TIMEOUT_MS)
}

/** `{ok, entry}` — tls-dashboard-v2 GET /api/inbox/:id. */
export function getInboxEntry(id: number): Promise<DashReply> {
  return dashboardJson("GET", `/api/inbox/${id}`)
}

/** Unprocessed rows (a JSON array). */
export function listInbox(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/inbox")
}

export function patchInbox(id: number, resultId: string): Promise<DashReply> {
  return dashboardJson("PATCH", `/api/inbox/${id}`, { result_id: resultId })
}

export function fetchInboxAudio(filename: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  return dashboardBytes(`/api/inbox/audio/${encodeURIComponent(filename)}`, VOICE_SLOW_TIMEOUT_MS)
}

export function createNote(note: Record<string, unknown>): Promise<DashReply> {
  return dashboardJson("POST", "/api/note", note, 30_000)
}

/** One note by id or ref_code (`PRJ-XXXX`); 404 → status 404. */
export function getNote(q: { id?: string; ref?: string }): Promise<DashReply> {
  const qs = q.ref ? `ref=${encodeURIComponent(q.ref)}` : `id=${encodeURIComponent(q.id ?? "")}`
  return dashboardJson("GET", `/api/note?${qs}`)
}

/** Index-only projection of every note (a JSON array). */
export function listNotesLite(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/notes?lite=1", undefined, 30_000)
}

/** List-view projection of every note (a JSON array; carries updated_at, body cut to 280 chars). */
export function listNotes(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/notes", undefined, 30_000)
}

/** `{ok, updated_at}` — tls-dashboard-v2 PUT /api/note (merge by id). */
export function updateNote(fields: Record<string, unknown>): Promise<DashReply> {
  return dashboardJson("PUT", "/api/note", fields, 30_000)
}

/** `{ok, id, url}` — tls-dashboard-v2 POST /api/note/image (base64 image → notes DB note_images). */
export function uploadNoteImage(input: { note_id?: string | null; mime: string; data: string }): Promise<DashReply> {
  return dashboardJson("POST", "/api/note/image", input, 30_000)
}

/** Raw bytes of a note image stored in tls-dashboard-v2 (`GET /api/note/image/:id`). */
export function fetchNoteImage(id: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  return dashboardBytes(`/api/note/image/${encodeURIComponent(id)}`, 30_000)
}

/** `{results:[{kind, id, title, ...}]}` — tls-dashboard-v2 POST /api/search (notes get ceil(limit/4) slots). */
export function searchDashboard(query: string, limit: number): Promise<DashReply> {
  return dashboardJson("POST", "/api/search", { query, limit })
}

// ── Backend switch + Postgres-backed read/write helpers (S6 Path A Step 4b) ──

export type CompanionDbBackend = "sqld" | "dashboard"

/**
 * Backend switch (default "sqld"): explicit COMPANION_DB_BACKEND wins (so COMPANION_DB_BACKEND=sqld forces
 * rollback even when TLS_DB_BACKEND=api); otherwise falls back to TLS_DB_BACKEND so Companion stays aligned
 * with pr-shepherd/pr-flow/dispatch-run. Accepts "dashboard", "api", or "http".
 */
export function companionDbBackend(env: Record<string, string | undefined> = process.env): CompanionDbBackend {
  const explicit = (env.COMPANION_DB_BACKEND ?? "").trim().toLowerCase()
  const raw = explicit || (env.TLS_DB_BACKEND ?? "").trim().toLowerCase()
  return raw === "dashboard" || raw === "api" || raw === "http" ? "dashboard" : "sqld"
}

const LIVE_SQLD_FNS = new WeakSet<Function>()

/** Register a live tls-sqld closure so backend-aware adapters switch to dashboard HTTP only on live paths, never test stubs. */
export function markLiveSqld<T extends Function>(fn: T): T {
  LIVE_SQLD_FNS.add(fn)
  return fn
}

export function isLiveSqld(fn: unknown): boolean {
  return typeof fn === "function" && LIVE_SQLD_FNS.has(fn)
}

/** True when COMPANION_DB_BACKEND=dashboard and no custom test query/exec/tx stub was injected. */
export function shouldUseDashboard(fn?: Function | null, env: Record<string, string | undefined> = process.env): boolean {
  if (companionDbBackend(env) !== "dashboard") return false
  return fn === undefined || fn === null || LIVE_SQLD_FNS.has(fn)
}

/** True for either a tls-sqld outage or a dashboard API outage / missing key (all map to 503 tls_sqld_unreachable). */
export function isDbUnreachable(err: unknown): boolean {
  return err instanceof DashboardKeyMissing || err instanceof DashboardUnreachable || (err instanceof Error && err.name === "TlsSqldUnreachable")
}

/** Full-body projection of every note (a JSON array; tls-dashboard-v2 GET /api/notes?full=1). */
export function listNotesFull(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/notes?full=1", undefined, 30_000)
}

/** All tasks with nested subtasks (a JSON array; tls-dashboard-v2 GET /api/tasks). */
export function listTasks(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/tasks", undefined, 30_000)
}

/** Nested tasks for one note (a JSON array; tls-dashboard-v2 GET /api/tasks/:noteId). */
export function listTasksByNote(noteId: string): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", `/api/tasks/${encodeIdPath(noteId)}`, undefined, 30_000)
}

/** `{ok}` — tls-dashboard-v2 PUT /api/task/:id (updates text/description/done/due_date/assignee). */
export function updateTask(id: string, fields: Record<string, unknown>): Promise<DashReply> {
  return dashboardJson("PUT", `/api/task/${encodeURIComponent(id)}`, fields)
}

/** Accounting/expense list (a JSON array; tls-dashboard-v2 GET /api/accounting). */
export function listAccounting(): Promise<{ status: number; value: unknown }> {
  return dashboardValue("GET", "/api/accounting", undefined, 30_000)
}

/** `{entries:[{code, name, ...}], by_type, summary}` — tls-dashboard-v2 GET /api/chart-of-accounts. */
export function getChartOfAccounts(): Promise<DashReply> {
  return dashboardJson("GET", "/api/chart-of-accounts", undefined, 30_000)
}

import { homedir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { markLiveSqld } from "./dashboard-client"

// Minimal notes DB client (tls-sqld on GCP, libSQL Hrana-over-HTTP): read-only proxy routes, plus
// the guarded dispatch-task writes (sqldExec, orchestrator-one-queue P2).
// The phone never holds the notes DB token; the server does. Token source is
// TLS_SQLD_AUTH_TOKEN from the shell env, ~/.claude-companion/.env (loaded by
// cli.ts), or the agent env files ~/.config/tls-agent/{env,secrets.env}. Never log it, and
// never put SQL or the token into an error message — callers surface
// `TlsSqldUnreachable` as a generic 503.

export type SqlArg = string | number | null
export type Row = Record<string, string | number | null>
export type QueryFn = (sql: string, args: SqlArg[]) => Promise<Row[]>
/** A write: rows (if any) plus the affected row count, for guarded compare-and-set. */
export type ExecFn = (sql: string, args: SqlArg[]) => Promise<{ rows: Row[]; affected: number }>
export interface Stmt { sql: string; args: SqlArg[] }
/** Statements run in ONE transaction: all commit or none (any failure rolls back and throws). */
export type TxFn = (stmts: Stmt[]) => Promise<{ rows: Row[]; affected: number }[]>

/** The 503 wire code for a notes DB outage. Shipped iOS builds pin the legacy "turso_unreachable"
 *  until the dual-read build is the floor; nothing server-side may branch on either literal. */
export const TLS_SQLD_UNREACHABLE = "tls_sqld_unreachable"

export class TlsSqldUnreachable extends Error {
  constructor(reason: string) {
    super(`tls-sqld unreachable: ${reason}`)
    this.name = "TlsSqldUnreachable"
  }
}

const DEFAULT_URL = "https://tls-sqld-1016439101738.northamerica-northeast1.run.app"
const TIMEOUT_MS = 8000

// De-Turso shim (2026-12): every notes-DB env var is read under its TLS_SQLD_* name first, with the
// legacy TURSO_* name as fallback so un-flipped hosts keep working. The legacy names live ONLY here
// and in the agent-file regex arm below.
const ENV_NAMES = {
  url: ["TLS_SQLD_DATABASE_URL", "TURSO_DATABASE_URL"],
  token: ["TLS_SQLD_AUTH_TOKEN", "TURSO_AUTH_TOKEN"],
  testUrl: ["TLS_SQLD_TEST_URL", "TURSO_TEST_URL"],
  testToken: ["TLS_SQLD_TEST_AUTH_TOKEN", "TURSO_TEST_AUTH_TOKEN"],
  testRequired: ["TLS_SQLD_TEST_REQUIRED", "TURSO_TEST_REQUIRED"],
} as const
export type SqldEnvKind = keyof typeof ENV_NAMES

/** Env read with the legacy fallback: the TLS_SQLD_* name wins, the TURSO_* name keeps working. */
export function tlsSqldEnv(kind: SqldEnvKind): string | undefined {
  const [next, legacy] = ENV_NAMES[kind]
  return process.env[next] || process.env[legacy] || undefined
}

let agentTokens: { tlsSqld?: string; turso?: string } | undefined
let agentEnvRead = false

// Only the notes DB token is read from the agent env files — never the whole
// file into process.env, which every spawned tmux/inject child would inherit.
// Both names are collected from both files (env first, then secrets.env, within
// each name) so the new name wins regardless of line order or file.
function readAgentTokens(): { tlsSqld?: string; turso?: string } {
  if (agentEnvRead) return agentTokens ?? {}
  agentEnvRead = true
  const found: { tlsSqld?: string; turso?: string } = {}
  // Zettlab keeps the token in secrets.env (the vault store); the Mac in env.
  // process.env.HOME first: os.homedir() ignores a runtime HOME override (Bun), which the tests rely on.
  const home = process.env.HOME || homedir()
  for (const file of ["env", "secrets.env"]) {
    try {
      const raw = readFileSync(join(home, ".config", "tls-agent", file), "utf8")
      for (const line of raw.split("\n")) {
        const m = /^\s*(?:export\s+)?(TLS_SQLD_AUTH_TOKEN|TURSO_AUTH_TOKEN)\s*=\s*([^#]*?)\s*(?:#.*)?$/.exec(line)
        if (!m) continue
        const v = m[2]!.trim().replace(/^["']|["']$/g, "")
        if (!v) continue
        if (m[1] === "TLS_SQLD_AUTH_TOKEN") found.tlsSqld ??= v
        else found.turso ??= v
      }
    } catch { /* file absent on this host */ }
  }
  agentTokens = found
  return found
}

// New-name-anywhere beats old-name-anywhere: a stale legacy systemd export must not defeat a fresh
// TLS_SQLD_* token in the agent file — the 401 re-read would otherwise return the stale env token,
// find nothing fresher, and hard-fail.
function token(): string | undefined {
  const [next, legacy] = ENV_NAMES.token
  const file = readAgentTokens()
  return process.env[next] || file.tlsSqld || process.env[legacy] || file.turso || undefined
}

function baseUrl(): string {
  const raw = tlsSqldEnv("url") || DEFAULT_URL
  return raw.replace(/^libsql:\/\//, "https://").replace(/\/+$/, "")
}

type HranaValue = { type: "null" } | { type: "integer" | "text" | "float" | "blob"; value?: string | number; base64?: string }

function toArg(v: SqlArg): HranaValue {
  if (v === null) return { type: "null" }
  if (typeof v === "number") return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v }
  return { type: "text", value: v }
}

function fromValue(v: HranaValue): string | number | null {
  if (v.type === "null") return null
  if (v.type === "integer" || v.type === "float") return Number(v.value)
  if (v.type === "blob") return v.base64 ?? null
  return v.value == null ? null : String(v.value)
}

interface ExecResult {
  cols: { name: string }[]
  rows: HranaValue[][]
  affected_row_count?: number
}

function parseResult(body: unknown): ExecResult {
  const results = (body as { results?: unknown[] })?.results
  const first = results?.[0] as { type?: string; response?: { result?: ExecResult } } | undefined
  if (first?.type !== "ok" || !first.response?.result) throw new TlsSqldUnreachable("query failed")
  return first.response.result
}

async function post(auth: string, request: unknown): Promise<Response> {
  try {
    return await fetch(`${baseUrl()}/v2/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [request, { type: "close" }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new TlsSqldUnreachable("network")
  }
}

/** One pipeline request (execute or batch) → the parsed body. */
async function send(request: unknown): Promise<unknown> {
  let auth = token()
  if (!auth) throw new TlsSqldUnreachable("no token configured")
  let res = await post(auth, request)
  if (res.status === 401) {
    // Token rotated under us: drop the cached agent tokens and re-read them once.
    agentTokens = undefined
    agentEnvRead = false
    const fresh = token()
    if (fresh && fresh !== auth) {
      auth = fresh
      res = await post(auth, request)
    }
  }
  if (!res.ok) throw new TlsSqldUnreachable(`http ${res.status}`)
  try {
    return await res.json()
  } catch {
    throw new TlsSqldUnreachable("bad response")
  }
}

const toRows = ({ cols, rows, affected_row_count }: ExecResult): { rows: Row[]; affected: number } => ({
  rows: rows.map((row) => Object.fromEntries(cols.map((c, i) => [c.name, fromValue(row[i] ?? { type: "null" })]))),
  affected: Number(affected_row_count ?? 0),
})

async function execute(sql: string, args: SqlArg[]): Promise<{ rows: Row[]; affected: number }> {
  return toRows(parseResult(await send({ type: "execute", stmt: { sql, args: args.map(toArg) } })))
}

// Hrana batch as a transaction: BEGIN, each statement only if the previous one
// succeeded, COMMIT only if the last one did, ROLLBACK if the COMMIT didn't run
// or failed (the same step conditions the libsql client uses).
async function transaction(stmts: Stmt[]): Promise<{ rows: Row[]; affected: number }[]> {
  const n = stmts.length
  const ok = (step: number) => ({ type: "ok", step })
  const steps = [
    { stmt: { sql: "BEGIN" } },
    ...stmts.map((s, i) => ({ stmt: { sql: s.sql, args: s.args.map(toArg) }, condition: ok(i) })),
    { stmt: { sql: "COMMIT" }, condition: ok(n) },
    { stmt: { sql: "ROLLBACK" }, condition: { type: "not", cond: ok(n + 1) } },
  ]
  const body = await send({ type: "batch", batch: { steps } })
  const first = (body as { results?: unknown[] })?.results?.[0] as
    | { type?: string; response?: { result?: { step_results?: (ExecResult | null)[]; step_errors?: (unknown | null)[] } } }
    | undefined
  const r = first?.type === "ok" ? first.response?.result : undefined
  const results = r?.step_results ?? []
  // Committed only if every statement and the COMMIT itself returned a result.
  if (!r || results.length < n + 2 || results.slice(0, n + 2).some((x) => !x)) throw new TlsSqldUnreachable("transaction failed")
  return results.slice(1, n + 1).map((x) => toRows(x!))
}

export const sqldQuery: QueryFn = markLiveSqld(async (sql, args) => (await execute(sql, args)).rows)

/** Writes only through the named functions in lib/dispatch-tasks.ts — never a generic SQL route. */
export const sqldExec: ExecFn = markLiveSqld(execute)

/** All-or-nothing writes (tasks agent: the activity row and its mutation commit together). */
export const sqldTx: TxFn = markLiveSqld(transaction)

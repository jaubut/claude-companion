import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { companionDbBackend } from "./dashboard-client"
import { type ExecFn, type QueryFn, type Row, type SqlArg, sqldExec, sqldQuery } from "./tls-sqld"

// Shared local Zettlab SQLite backend for `body_*` and `token_*` (S6 Path A).
// Jeremie confirmed these high-write local telemetry tables live in local SQLite
// on Zettlab — NOT Postgres — shared with `claude-config/tools/body/*`:
//   ${TLS_BODY_DB_PATH:-$HOME/.local/state/tls-body/body.db}
// Gated via TLS_BODY_BACKEND=sqlite|sqld (defaulting to "sqlite" when
// COMPANION_DB_BACKEND=dashboard, and "sqld" when COMPANION_DB_BACKEND=sqld).

export type BodyBackend = "sqlite" | "sqld"

const BODY_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS body_components (
    id TEXT PRIMARY KEY, host TEXT, kind TEXT, name TEXT, schedule_s INTEGER NULL,
    criticality TEXT DEFAULT 'med', depends_on TEXT DEFAULT '[]', notes TEXT DEFAULT '',
    first_seen TEXT, last_seen TEXT, retired INTEGER DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS body_vitals (
    component_id TEXT PRIMARY KEY, observed_at TEXT, state TEXT, last_exit INTEGER NULL,
    last_run_at TEXT NULL, last_ok_at TEXT NULL, runs_total INTEGER NULL, runs_delta INTEGER NULL,
    consecutive_failures INTEGER DEFAULT 0, detail TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS body_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, component_id TEXT, at TEXT, kind TEXT,
    from_state TEXT, to_state TEXT, detail TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_body_events_comp_at ON body_events(component_id, at)",
  "CREATE INDEX IF NOT EXISTS idx_body_events_at ON body_events(at)",
  "CREATE INDEX IF NOT EXISTS idx_body_events_comp_kind_id ON body_events(component_id, kind, id)",
  `CREATE TABLE IF NOT EXISTS token_usage (
    host TEXT NOT NULL, day TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
    input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0, cache_creation INTEGER DEFAULT 0,
    turns INTEGER DEFAULT 0, PRIMARY KEY (host, day, session_id, source, model)
  )`,
  `CREATE TABLE IF NOT EXISTS token_sessions (
    host TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT, name_source TEXT, tmux TEXT, cwd TEXT,
    first_seen TEXT, last_seen TEXT, PRIMARY KEY (host, session_id)
  )`,
]

/** Resolved backend for body_* / token_*: explicit TLS_BODY_BACKEND wins; else sqlite under dashboard, sqld under sqld. */
export function bodyBackend(env: Record<string, string | undefined> = process.env): BodyBackend {
  const explicit = (env.TLS_BODY_BACKEND ?? "").trim().toLowerCase()
  if (explicit === "sqlite") return "sqlite"
  if (explicit === "sqld") return "sqld"
  return companionDbBackend(env) === "dashboard" ? "sqlite" : "sqld"
}

/** Shared DB path contract matching claude-config/tools/body: ${TLS_BODY_DB_PATH:-$HOME/.local/state/tls-body/body.db}. */
export function bodyDbPath(env: Record<string, string | undefined> = process.env): string {
  const custom = env.TLS_BODY_DB_PATH?.trim()
  if (custom) return custom
  const home = env.HOME || homedir()
  return join(home, ".local", "state", "tls-body", "body.db")
}

const openDbs = new Map<string, Database>()

/** Open (or reuse) the local SQLite body DB with WAL + 5s busy_timeout and idempotent schema creation. */
export function openBodySqlite(path: string = bodyDbPath()): Database {
  const cached = openDbs.get(path)
  if (cached) return cached
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA busy_timeout = 5000;")
  for (const sql of BODY_SCHEMA) db.exec(sql)
  openDbs.set(path, db)
  return db
}

/** Close cached SQLite handles (for tests / clean shutdown). */
export function closeBodySqlite(path?: string): void {
  if (path !== undefined) {
    const db = openDbs.get(path)
    if (db) {
      db.close()
      openDbs.delete(path)
    }
    return
  }
  for (const db of openDbs.values()) db.close()
  openDbs.clear()
}

function normalizeRow(raw: Record<string, unknown>): Row {
  const out: Row = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) out[k] = null
    else if (typeof v === "number" || typeof v === "string") out[k] = v
    else if (typeof v === "bigint") out[k] = Number(v)
    else out[k] = String(v)
  }
  return out
}

function isReadSql(sql: string): boolean {
  return /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)
}

/** Create a QueryFn + ExecFn bound to a specific local SQLite body DB path. */
export function createBodySqliteClient(path?: string): { query: QueryFn; exec: ExecFn } {
  const exec: ExecFn = async (sql: string, args: SqlArg[]) => {
    const db = openBodySqlite(path ?? bodyDbPath())
    if (isReadSql(sql)) {
      const rows = (db.query(sql).all(...args) as Record<string, unknown>[]).map(normalizeRow)
      return { rows, affected: 0 }
    }
    const res = db.query(sql).run(...args)
    return { rows: [], affected: res.changes }
  }
  const query: QueryFn = async (sql: string, args: SqlArg[]) => (await exec(sql, args)).rows
  return { query, exec }
}

const sqliteClient = createBodySqliteClient()

/** Backend-aware Body/Tokens query: local SQLite when TLS_BODY_BACKEND=sqlite, else tls-sqld. */
export const bodyQuery: QueryFn = (sql, args) =>
  bodyBackend() === "sqlite" ? sqliteClient.query(sql, args) : sqldQuery(sql, args)

/** Backend-aware Body/Tokens exec: local SQLite when TLS_BODY_BACKEND=sqlite, else tls-sqld. */
export const bodyExec: ExecFn = (sql, args) =>
  bodyBackend() === "sqlite" ? sqliteClient.exec(sql, args) : sqldExec(sql, args)

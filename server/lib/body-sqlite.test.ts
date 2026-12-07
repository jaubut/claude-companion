import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildBody, buildComponentDetail } from "./body"
import { writeInvestigationEvent } from "./body-investigate-engine"
import { bodyBackend, bodyDbPath, bodyExec, bodyQuery, closeBodySqlite, createBodySqliteClient, openBodySqlite } from "./body-sqlite"
import { buildTokens, localDay } from "./body-tokens"

const tempDirs: string[] = []
const savedEnv = {
  COMPANION_DB_BACKEND: process.env.COMPANION_DB_BACKEND,
  TLS_BODY_BACKEND: process.env.TLS_BODY_BACKEND,
  TLS_BODY_DB_PATH: process.env.TLS_BODY_DB_PATH,
}

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-body-sqlite-"))
  tempDirs.push(dir)
  return join(dir, "nested", "state", "body.db")
}

afterEach(() => {
  closeBodySqlite()
  if (savedEnv.COMPANION_DB_BACKEND === undefined) delete process.env.COMPANION_DB_BACKEND
  else process.env.COMPANION_DB_BACKEND = savedEnv.COMPANION_DB_BACKEND
  if (savedEnv.TLS_BODY_BACKEND === undefined) delete process.env.TLS_BODY_BACKEND
  else process.env.TLS_BODY_BACKEND = savedEnv.TLS_BODY_BACKEND
  if (savedEnv.TLS_BODY_DB_PATH === undefined) delete process.env.TLS_BODY_DB_PATH
  else process.env.TLS_BODY_DB_PATH = savedEnv.TLS_BODY_DB_PATH
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("body-sqlite backend & path selection", () => {
  test("TLS_BODY_BACKEND defaults to sqld under sqld and sqlite under dashboard; explicit value wins", () => {
    expect(bodyBackend({})).toBe("sqld")
    expect(bodyBackend({ COMPANION_DB_BACKEND: "sqld" })).toBe("sqld")
    expect(bodyBackend({ COMPANION_DB_BACKEND: "dashboard" })).toBe("sqlite")
    expect(bodyBackend({ COMPANION_DB_BACKEND: "dashboard", TLS_BODY_BACKEND: "sqld" })).toBe("sqld")
    expect(bodyBackend({ COMPANION_DB_BACKEND: "sqld", TLS_BODY_BACKEND: "sqlite" })).toBe("sqlite")
  })

  test("bodyDbPath uses TLS_BODY_DB_PATH when set, else $HOME/.local/state/tls-body/body.db", () => {
    expect(bodyDbPath({ HOME: "/fake/home" })).toBe("/fake/home/.local/state/tls-body/body.db")
    expect(bodyDbPath({ HOME: "/fake/home", TLS_BODY_DB_PATH: "/custom/dir/body.db" })).toBe("/custom/dir/body.db")
  })
})

describe("body-sqlite WAL, schema, and CRUD", () => {
  test("creates parent dir, enables WAL + busy_timeout=5000, and creates all 5 tables idempotently", () => {
    const dbPath = makeTempDbPath()
    expect(existsSync(dbPath)).toBe(false)

    const db = openBodySqlite(dbPath)
    expect(existsSync(dbPath)).toBe(true)

    const journal = db.query("PRAGMA journal_mode").get() as { journal_mode?: string }
    expect(journal.journal_mode?.toLowerCase()).toBe("wal")

    const timeout = db.query("PRAGMA busy_timeout").get() as { timeout?: number }
    expect(timeout.timeout).toBe(5000)

    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((r) => r.name)
    expect(tables).toEqual(expect.arrayContaining([
      "body_components",
      "body_vitals",
      "body_events",
      "token_usage",
      "token_sessions",
    ]))

    // Second open on same path is idempotent
    const db2 = openBodySqlite(dbPath)
    expect(db2).toBe(db)
  })

  test("body_components, body_vitals, body_events CRUD works through buildBody, buildComponentDetail, and writeInvestigationEvent", async () => {
    const dbPath = makeTempDbPath()
    const { query, exec } = createBodySqliteClient(dbPath)

    await exec(
      `INSERT INTO body_components (id, host, kind, name, schedule_s, criticality, depends_on, notes, first_seen, last_seen, retired)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      ["zettlab:svc:companion", "zettlab", "service", "companion", 60, "critical", "[]", "core", "2026-10-01T00:00:00Z", "2026-12-07T00:00:00Z"],
    )
    await exec(
      `INSERT INTO body_components (id, host, kind, name, schedule_s, criticality, depends_on, notes, first_seen, last_seen, retired)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      ["zettlab:timer:dispatch", "zettlab", "timer", "dispatch", 300, "high", JSON.stringify(["zettlab:svc:companion"]), "", "2026-10-01T00:00:00Z", "2026-12-07T00:00:00Z"],
    )
    await exec(
      `INSERT INTO body_vitals (component_id, observed_at, state, last_exit, last_run_at, last_ok_at, runs_total, runs_delta, consecutive_failures, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["zettlab:svc:companion", "2026-12-07T12:00:00Z", "ok", 0, "2026-12-07T12:00:00Z", "2026-12-07T12:00:00Z", 100, 1, 0, "healthy"],
    )
    await exec(
      `INSERT INTO body_vitals (component_id, observed_at, state, last_exit, last_run_at, last_ok_at, runs_total, runs_delta, consecutive_failures, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["zettlab:timer:dispatch", "2026-12-07T12:00:00Z", "failing", 1, "2026-12-07T12:00:00Z", "2026-12-07T11:00:00Z", 50, 1, 3, "exit 1"],
    )

    await writeInvestigationEvent(exec, "zettlab:timer:dispatch", "2026-12-07T12:05:00Z", "failing", "root cause: timeout")

    const body = await buildBody(query)
    expect(body.summary.total).toBe(2)
    expect(body.summary.ok).toBe(1)
    expect(body.summary.failing).toBe(1)
    const svc = body.components.find((c) => c.id === "zettlab:svc:companion")
    expect(svc?.dependents_count).toBe(1)
    expect(body.recent_events).toHaveLength(1)
    expect(body.recent_events[0]?.kind).toBe("investigation")
    expect(body.recent_events[0]?.detail).toBe("root cause: timeout")

    const detail = await buildComponentDetail(query, "zettlab:timer:dispatch")
    expect(detail?.component.id).toBe("zettlab:timer:dispatch")
    expect(detail?.vitals?.state).toBe("failing")
    expect(detail?.vitals?.consecutive_failures).toBe(3)
    expect(detail?.events).toHaveLength(1)
  })

  test("token_usage and token_sessions work through buildTokens and backend-gated bodyQuery/bodyExec", async () => {
    const dbPath = makeTempDbPath()
    process.env.COMPANION_DB_BACKEND = "dashboard"
    delete process.env.TLS_BODY_BACKEND
    process.env.TLS_BODY_DB_PATH = dbPath

    const nowMs = Date.parse("2026-12-07T15:00:00Z")
    const today = localDay(nowMs)

    await bodyExec(
      `INSERT INTO token_usage (host, day, session_id, source, model, input, output, cache_read, cache_creation, turns)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["zettlab", today, "sess-1", "main", "claude-sonnet-4-5", 1000, 500, 2000, 100, 3],
    )
    await bodyExec(
      `INSERT INTO token_sessions (host, session_id, name, name_source, tmux, cwd, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["zettlab", "sess-1", "s6-wiring", "pid", "main:0", "/home/aubut/claude-companion", "2026-12-07T10:00:00Z", "2026-12-07T15:00:00Z"],
    )

    const res = await buildTokens(bodyQuery, "today", {
      now: () => nowMs,
      sessionNames: async () => new Map(),
    })
    expect(res.totals.total).toBe(3600)
    expect(res.by_host).toHaveLength(1)
    expect(res.by_host[0]?.host).toBe("zettlab")
    expect(res.top_sessions[0]?.name).toBe("s6-wiring")
    expect(res.top_sessions[0]?.tmux).toBe("main:0")
  })
})

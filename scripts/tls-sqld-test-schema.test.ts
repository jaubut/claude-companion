import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { type Obj, PROD_READ, keepObjects, parseTable, readTest, subsetSql, syncPlan, testDbExec } from "./tls-sqld-test-schema"
import { TEST_HOST } from "../server/lib/tls-sqld-test-guard.test-util"

const obj = (type: string, name: string, tbl: string, sql: string): Obj => ({ type, name, tbl, sql })
const T = obj("table", "t", "t", "CREATE TABLE t (a)")
const I = obj("index", "t_a", "t", "CREATE INDEX t_a ON t (a)")
const G = obj("trigger", "t_g", "t", "CREATE TRIGGER t_g BEFORE INSERT ON t BEGIN SELECT 1; END")

test("parseTable: columns by the header, multi-line SQL rejoined, NULL rows kept for keepObjects", () => {
  const out = [
    "TYPE      NAME        TBL NAME    SQL                ",
    "index     sqlite_au   tasks       NULL               ",
    "table     tasks       tasks       CREATE TABLE tasks (",
    "                                    id TEXT,         ",
    "                                                     ",
    "                                    x TEXT           ",
    "                                  )                  ",
    "",
  ].join("\n")
  expect(parseTable(out)).toEqual([
    obj("index", "sqlite_au", "tasks", "NULL"),
    obj("table", "tasks", "tasks", "CREATE TABLE tasks (\n  id TEXT,\n\n  x TEXT\n)"),
  ])
  expect(() => parseTable("Error: nope")).toThrow("no header")
})

test("keepObjects: no engine objects, no FTS shadows, tables before what hangs off them", () => {
  const v = obj("table", "n_fts", "n_fts", "CREATE VIRTUAL TABLE n_fts USING fts5(a)")
  const objs = [G, I, T, v, obj("table", "n_fts_data", "n_fts_data", "CREATE TABLE 'n_fts_data'(id)"), obj("table", "sqlite_sequence", "sqlite_sequence", "CREATE TABLE sqlite_sequence(name,seq)"), obj("index", "sqlite_autoindex_t_1", "t", "NULL")]
  expect(keepObjects(objs).map((o) => o.name)).toEqual(["n_fts", "t", "t_a", "t_g"])
})

describe("syncPlan", () => {
  test("in sync, whitespace aside: nothing to do", () => {
    expect(syncPlan([T, I, G], [{ ...T, sql: "CREATE  TABLE\n t (a)" }, I, G])).toEqual({ drops: [], creates: [] })
  })
  test("a changed guard is replaced alone", () => {
    const g2 = { ...G, sql: "CREATE TRIGGER t_g BEFORE INSERT ON t BEGIN SELECT 2; END" }
    expect(syncPlan([T, I, g2], [T, I, G])).toEqual({ drops: ['DROP TRIGGER IF EXISTS "t_g"'], creates: [g2] })
  })
  test("a changed table takes its index and trigger with it, and they come back", () => {
    const t2 = { ...T, sql: "CREATE TABLE t (a, b)" }
    const p = syncPlan([t2, I, G], [T, I, G])
    expect(p.drops).toEqual(['DROP TABLE IF EXISTS "t"'])
    expect(p.creates).toEqual([t2, I, G])
  })
  test("what production dropped goes", () => {
    expect(syncPlan([T], [T, I]).drops).toEqual(['DROP INDEX IF EXISTS "t_a"'])
  })
})

test("subsetSql: the four tables and guards, no FTS, nothing else", () => {
  const n = obj("table", "notes", "notes", "CREATE TABLE notes (id)")
  const q = obj("trigger", "tasks_queue_guard_ins", "tasks", "CREATE TRIGGER tasks_queue_guard_ins BEFORE INSERT ON tasks BEGIN SELECT 1; END")
  const fts = obj("trigger", "notes_fts_ai", "notes", "CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts VALUES (1); END")
  const sql = subsetSql([n, obj("table", "plaid_accounts", "plaid_accounts", "CREATE TABLE plaid_accounts (id)"), q, fts])
  expect(sql).toContain("CREATE TABLE notes")
  expect(sql).toContain("tasks_queue_guard_ins")
  expect(sql).not.toContain("plaid_accounts")
  expect(sql).not.toContain("notes_fts")
})

test("subsetSql: canvas_room_secret stays out of the public repo, the columns around it stay in", () => {
  const n = obj("table", "notes", "notes", "CREATE TABLE notes (id TEXT\n, canvas_preview TEXT DEFAULT NULL, canvas_room_secret TEXT DEFAULT NULL, author TEXT DEFAULT NULL)")
  expect(subsetSql([n])).toContain("CREATE TABLE notes (id TEXT\n, canvas_preview TEXT DEFAULT NULL, author TEXT DEFAULT NULL);")
})

describe("the write path", () => {
  const realFetch = globalThis.fetch
  const ENV_KEYS = ["TLS_SQLD_DATABASE_URL", "TURSO_DATABASE_URL", "TLS_SQLD_AUTH_TOKEN", "TURSO_AUTH_TOKEN"] as const
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  afterEach(() => {
    globalThis.fetch = realFetch
    for (const k of ENV_KEYS) {
      const v = savedEnv[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  test("every read and write goes through the allowlist: no statement leaves for any other target", async () => {
    let calls = 0
    globalThis.fetch = (async () => { calls += 1; return new Response("{}") }) as unknown as typeof fetch
    for (const url of ["libsql://tls-dashboard-jaubut.aws-us-east-1.turso.io", `https://${TEST_HOST}.evil.example`, "", undefined]) {
      await expect(testDbExec(url, "dummy")("DELETE FROM tasks")).rejects.toThrow("refused")
      await expect(readTest(testDbExec(url, "dummy"))).rejects.toThrow("refused")
    }
    expect(calls).toBe(0)
  })

  test("tls-test passes, with the caller's token", async () => {
    const seen: string[] = []
    globalThis.fetch = (async (u: string, init: RequestInit) => {
      seen.push(`${u} ${new Headers(init.headers).get("authorization")}`)
      return new Response(JSON.stringify({ results: [{ type: "ok", response: { result: { cols: [], rows: [] } } }] }))
    }) as unknown as typeof fetch
    await testDbExec(`libsql://${TEST_HOST}`, "tok")("SELECT 1")
    // An ambient production URL is overwritten, not inherited: the read's host comes from the allowlist too.
    process.env.TURSO_DATABASE_URL = "https://tls-dashboard-jaubut.aws-us-east-1.turso.io"
    expect(await readTest(testDbExec(`libsql://${TEST_HOST}`, "tok"))).toEqual([])
    expect(seen).toEqual([`https://${TEST_HOST}/v2/pipeline Bearer tok`, `https://${TEST_HOST}/v2/pipeline Bearer tok`])
  })

  test("an ambient NEW-name production URL is overwritten too — the H3 shadow can't redirect the sync (H3)", async () => {
    const seen: string[] = []
    globalThis.fetch = (async (u: string, init: RequestInit) => {
      seen.push(`${u} ${new Headers(init.headers).get("authorization")}`)
      return new Response(JSON.stringify({ results: [{ type: "ok", response: { result: { cols: [], rows: [] } } }] }))
    }) as unknown as typeof fetch
    // Post-migration shell: the new names are ambient and point at production. The redirect writes the
    // new names (a legacy-name write would lose to the fallback) and deletes the legacy ones.
    process.env.TLS_SQLD_DATABASE_URL = "https://tls-sqld-1016439101738.northamerica-northeast1.run.app"
    process.env.TLS_SQLD_AUTH_TOKEN = "ambient-production-token"
    process.env.TURSO_DATABASE_URL = "https://tls-dashboard-jaubut.aws-us-east-1.turso.io"
    expect(await readTest(testDbExec(`libsql://${TEST_HOST}`, "tok"))).toEqual([])
    expect(seen).toEqual([`https://${TEST_HOST}/v2/pipeline Bearer tok`])
    // …and the ambient values come back afterwards, exactly as they were.
    expect(process.env.TLS_SQLD_DATABASE_URL).toBe("https://tls-sqld-1016439101738.northamerica-northeast1.run.app")
    expect(process.env.TLS_SQLD_AUTH_TOKEN).toBe("ambient-production-token")
    expect(process.env.TURSO_DATABASE_URL).toBe("https://tls-dashboard-jaubut.aws-us-east-1.turso.io")
  })

  test("production appears once in the script, as the fixed read; it can't take a second statement", async () => {
    const src = await Bun.file(join(import.meta.dir, "tls-sqld-test-schema.ts")).text()
    expect(PROD_READ).toBe("SELECT type,name,tbl_name,sql FROM sqlite_master")
    expect(src.match(/\bPROD_URL\b/g)).toHaveLength(2)
    expect(src.match(/tls-sqld-1016439101738\.northamerica-northeast1\.run\.app/g)).toHaveLength(1)
  })
})

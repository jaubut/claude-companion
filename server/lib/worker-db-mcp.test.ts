import { describe, expect, test } from "bun:test"
import { TlsSqldUnreachable } from "./tls-sqld"
import { WORKER_DB_MCP_TOOLS, assertReadOnlySql, createWorkerDbMcp } from "./worker-db-mcp"

describe("assertReadOnlySql", () => {
  test("accepts plain SELECT, leading comments/whitespace and one trailing semicolon", () => {
    expect(assertReadOnlySql("SELECT id FROM notes WHERE ref_code = 'RES-C6M4'")).toBe("SELECT id FROM notes WHERE ref_code = 'RES-C6M4'")
    expect(assertReadOnlySql("  -- latest first\nSELECT 1;  \n")).toBe("  -- latest first\nSELECT 1")
    expect(assertReadOnlySql("/* block */ WITH x AS (SELECT 1) SELECT * FROM x")).toContain("WITH x AS")
    expect(assertReadOnlySql("select count(*) from tasks")).toBe("select count(*) from tasks")
  })

  test("write keywords inside string literals or identifiers do not trip the guard", () => {
    expect(assertReadOnlySql("SELECT * FROM notes WHERE title LIKE '%update%'")).toContain("LIKE '%update%'")
    expect(assertReadOnlySql("SELECT updated_at, created_at FROM tasks")).toContain("updated_at")
  })

  test("comments preserve SQL token separation", () => {
    expect(() => assertReadOnlySql("WITH x AS (SELECT 1) DELETE/**/FROM tasks")).toThrow(/"delete" is not allowed/)
    expect(assertReadOnlySql("SELECT/**/1")).toBe("SELECT/**/1")
  })

  test("rejects writes, DDL, pragmas and non-SELECT leads", () => {
    for (const sql of [
      "INSERT INTO notes (id) VALUES ('x')",
      "UPDATE tasks SET done = 1",
      "DELETE FROM tasks",
      "DROP TABLE notes",
      "PRAGMA journal_mode=WAL",
      "ATTACH DATABASE '/tmp/x.db' AS x",
      "WITH x AS (SELECT 1) DELETE FROM tasks",
      "WITH x AS (SELECT 1) UPDATE tasks SET done = 1",
      "EXPLAIN SELECT 1",
      "VALUES (1)",
      "",
      "   ",
    ]) {
      expect(() => assertReadOnlySql(sql)).toThrow(/read-only guard/)
    }
  })

  test("rejects stacked statements but tolerates semicolons inside literals and comments", () => {
    expect(() => assertReadOnlySql("SELECT 1; DROP TABLE notes")).toThrow(/one statement/)
    expect(() => assertReadOnlySql("SELECT 1; SELECT 2")).toThrow(/one statement/)
    expect(assertReadOnlySql("SELECT * FROM notes WHERE body LIKE '%;%'")).toContain("LIKE")
    expect(assertReadOnlySql("SELECT 1 -- trailing; comment")).toContain("SELECT 1")
  })
})

describe("createWorkerDbMcp", () => {
  const noteRow = {
    id: "resources/spec-tokenized-accounting",
    ref_code: "RES-C6M4",
    title: "Spec — Tokenized Accounting Command Bar",
    folder: "resources",
    status: "active",
    type: "spec",
    tags: "[]",
    updated_at: "2026-12-06 10:00:00",
    body: "v1: use sqlite",
  }

  test("tools/list exposes exactly the read-only surface (no note_create/note_update)", async () => {
    const server = createWorkerDbMcp({ query: async () => [] })
    expect(WORKER_DB_MCP_TOOLS.map((t) => t.name)).toEqual(["note", "search", "query"])
    const res = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    const tools = (res?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.map((t) => t.name)).toEqual(["note", "search", "query"])
    expect(tools.map((t) => t.name)).not.toContain("note_create")
    expect(tools.map((t) => t.name)).not.toContain("note_update")
  })

  test("initialize answers with the tls server identity and ping/notifications behave", async () => {
    const server = createWorkerDbMcp({ query: async () => [] })
    const init = await server.handleMessage({ jsonrpc: "2.0", id: "a", method: "initialize", params: {} })
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("tls")
    expect(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull()
    expect(await server.handleMessage({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 9 } })).toBeNull()
    expect((await server.handleMessage({ jsonrpc: "2.0", id: 9, method: "ping" }))?.result).toEqual({})
  })

  test("note fetches by ref_code through a parameterized SELECT", async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = []
    const server = createWorkerDbMcp({
      query: async (sql, args) => { calls.push({ sql, args }); return [noteRow] },
    })
    const res = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "note", arguments: { ref_code: "RES-C6M4" } } })
    const out = (res?.result as { structuredContent: { ok: boolean; note: { ref_code: string; title: string } } }).structuredContent
    expect(out.ok).toBe(true)
    expect(out.note.ref_code).toBe("RES-C6M4")
    expect(out.note.title).toContain("Tokenized Accounting")
    expect(calls[0]!.sql).toMatch(/^SELECT id, ref_code, title, folder, status, type, tags, updated_at, body FROM notes WHERE ref_code = \? OR id = \?/)
    expect(calls[0]!.args).toEqual(["RES-C6M4", "RES-C6M4", "RES-C6M4"])
  })

  test("query runs a guarded SELECT on tasks and reports rows", async () => {
    const server = createWorkerDbMcp({ query: async () => [{ n: 2918 }] })
    const res = await server.callTool("query", { sql: "SELECT count(*) AS n FROM tasks" })
    expect(res.isError).toBeUndefined()
    expect(res.structuredContent).toMatchObject({ ok: true, count: 1, rows: [{ n: 2918 }] })
  })

  test("a write attempt is refused before any SQL runs", async () => {
    let ran = 0
    const server = createWorkerDbMcp({ query: async () => { ran++; return [] } })
    for (const sql of ["DELETE FROM tasks", "WITH x AS (SELECT 1) DELETE/**/FROM tasks", "UPDATE tasks SET done = 1", "INSERT INTO notes (id) VALUES ('x')", "SELECT 1; DROP TABLE notes"]) {
      const res = await server.callTool("query", { sql })
      expect(res.isError).toBe(true)
      expect(res.structuredContent.ok).toBe(false)
      expect(String(res.structuredContent.error)).toMatch(/read-only guard/)
    }
    expect(ran).toBe(0)
  })

  test("unknown write-shaped tool names are refused", async () => {
    const server = createWorkerDbMcp({ query: async () => [] })
    const res = await server.callTool("note_create", { title: "x" })
    expect(res.isError).toBe(true)
    expect(String(res.structuredContent.error)).toContain("unknown_tool")
    const update = await server.callTool("note_update", { ref_code: "RES-C6M4" })
    expect(update.isError).toBe(true)
  })

  test("a missing DB token names the variable and never leaks a secret", async () => {
    const server = createWorkerDbMcp({ query: async () => { throw new TlsSqldUnreachable("no token configured") } })
    const res = await server.callTool("note", { ref_code: "RES-C6M4" })
    expect(res.isError).toBe(true)
    expect(String(res.structuredContent.error)).toContain("TLS_SQLD_AUTH_TOKEN")
    expect(String(res.structuredContent.error)).toContain("TURSO_AUTH_TOKEN")
    expect(String(res.structuredContent.error)).not.toMatch(/token\s*[:=]\s*\S{8}/i)
  })

  test("DB outages surface a generic unreachable error without SQL or token", async () => {
    const server = createWorkerDbMcp({ query: async () => { throw new TlsSqldUnreachable("http 401") } })
    const res = await server.callTool("query", { sql: "SELECT 1" })
    expect(res.isError).toBe(true)
    expect(String(res.structuredContent.error)).toBe("TLS database unreachable: http 401")
  })

  test("search escapes LIKE wildcards and caps the limit", async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = []
    const server = createWorkerDbMcp({ query: async (sql, args) => { calls.push({ sql, args }); return [] } })
    const res = await server.callTool("search", { query: "100%_done", limit: 500 })
    expect(res.structuredContent.ok).toBe(true)
    expect(calls[0]!.args[1]).toBe("%100\\%\\_done%")
    expect(calls[0]!.args[3]).toBe(25)
    expect(calls[0]!.sql).toContain("folder != 'journal'")
  })

  test("query clips oversized result sets and cells", async () => {
    const big = Array.from({ length: 250 }, (_, i) => ({ id: `t${i}`, body: "x".repeat(5000) }))
    const server = createWorkerDbMcp({ query: async () => big })
    const res = await server.callTool("query", { sql: "SELECT id, body FROM tasks" })
    const out = res.structuredContent as { count: number; truncated: boolean; rows: Array<{ body: string }> }
    expect(out.truncated).toBe(true)
    expect(out.count).toBe(200)
    expect(out.rows).toHaveLength(200)
    expect(out.rows[0]!.body.length).toBeLessThan(2100)
    expect(out.rows[0]!.body).toContain("[clipped")
  })
})

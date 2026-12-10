import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DashboardKeyMissing, DashboardUnreachable, companionDbBackend } from "./dashboard-client"
import {
  dashboardAutoCompactNoteState,
  dashboardBrainMemoryRef,
  dashboardCanvasContextPrompt,
  dashboardChartRows,
  dashboardDupExpenses,
  dashboardGetNote,
  dashboardReadCanvasReferences,
  dashboardSearchNotes,
  flattenDashboardTasks,
} from "./dashboard-reads"
import { createWorkerDbMcp } from "./worker-db-mcp"
import { createGoalsHandler } from "../routes/goals"
import { createMyTasks } from "../routes/my-tasks"
import type { CanvasNode } from "./canvas"

const TEST_KEY = "dash-test-key-never-leak-987654"

interface Hit {
  method: string
  path: string
  key: string | null
  auth: string | null
  contentType: string | null
  body: unknown
}

let server: ReturnType<typeof Bun.serve>
let tmpDir = ""
let secretsPath = ""
let hits: Hit[] = []
let handler: (req: Request, url: URL, body: unknown) => Response | Promise<Response>

const savedEnv = {
  TLS_SECRETS_FILE: process.env.TLS_SECRETS_FILE,
  COMPANION_DASHBOARD_URL: process.env.COMPANION_DASHBOARD_URL,
  COMPANION_DB_BACKEND: process.env.COMPANION_DB_BACKEND,
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "companion-dash-reads-"))
  secretsPath = join(tmpDir, "secrets.env")
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      const raw = req.method === "GET" || req.method === "HEAD" ? "" : await req.text()
      let body: unknown = undefined
      if (raw) {
        try { body = JSON.parse(raw) } catch { body = raw }
      }
      hits.push({
        method: req.method,
        path: url.pathname + url.search,
        key: req.headers.get("x-api-key"),
        auth: req.headers.get("authorization"),
        contentType: req.headers.get("content-type"),
        body,
      })
      return handler(req, url, body)
    },
  })
})

beforeEach(() => {
  hits = []
  writeFileSync(secretsPath, `TLS_DASHBOARD_API_KEY='${TEST_KEY}'\n`)
  process.env.TLS_SECRETS_FILE = secretsPath
  process.env.COMPANION_DASHBOARD_URL = `http://127.0.0.1:${server.port}`
  process.env.COMPANION_DB_BACKEND = "dashboard"
  handler = () => Response.json({ error: "unhandled" }, { status: 404 })
})

afterEach(() => {
  if (savedEnv.TLS_SECRETS_FILE === undefined) delete process.env.TLS_SECRETS_FILE
  else process.env.TLS_SECRETS_FILE = savedEnv.TLS_SECRETS_FILE
  if (savedEnv.COMPANION_DASHBOARD_URL === undefined) delete process.env.COMPANION_DASHBOARD_URL
  else process.env.COMPANION_DASHBOARD_URL = savedEnv.COMPANION_DASHBOARD_URL
  if (savedEnv.COMPANION_DB_BACKEND === undefined) delete process.env.COMPANION_DB_BACKEND
  else process.env.COMPANION_DB_BACKEND = savedEnv.COMPANION_DB_BACKEND
})

afterAll(() => {
  server.stop(true)
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

describe("companionDbBackend switch", () => {
  test("defaults to sqld, falls back to TLS_DB_BACKEND=api, and respects explicit COMPANION_DB_BACKEND override", () => {
    expect(companionDbBackend({})).toBe("sqld")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "" })).toBe("sqld")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "sqld" })).toBe("sqld")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "pg" })).toBe("sqld")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "dashboard" })).toBe("dashboard")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "  DASHBOARD  " })).toBe("dashboard")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "api" })).toBe("dashboard")
    expect(companionDbBackend({ TLS_DB_BACKEND: "api" })).toBe("dashboard")
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "", TLS_DB_BACKEND: "api" })).toBe("dashboard")
    expect(companionDbBackend({ TLS_DB_BACKEND: "dashboard" })).toBe("dashboard")
    expect(companionDbBackend({ TLS_DB_BACKEND: "http" })).toBe("dashboard")
    expect(companionDbBackend({ TLS_DB_BACKEND: "sqld" })).toBe("sqld")
    // Explicit rollback override beats TLS_DB_BACKEND=api.
    expect(companionDbBackend({ COMPANION_DB_BACKEND: "sqld", TLS_DB_BACKEND: "api" })).toBe("sqld")
  })
})

describe("flattenDashboardTasks", () => {
  test("flattens nested subtasks and avoids cycles", () => {
    const a: Record<string, unknown> = {
      id: "t1",
      noteId: "projects/alpha",
      parentId: "",
      text: "Parent",
      done: false,
      dueDate: "2026-12-10",
      position: 1,
      assignee: "human:jeremie",
      dispatchStatus: "",
      source: { id: "projects/alpha", title: "Alpha", folder: "projects" },
      subtasks: [
        {
          id: "t2",
          noteId: "projects/alpha",
          parentId: "t1",
          text: "Child",
          done: false,
          dueDate: "",
          position: 2,
          assignee: "human:jeremie",
          subtasks: [],
        },
      ],
    }
    ;(a.subtasks as unknown[]).push(a)
    const flat = flattenDashboardTasks([a])
    expect(flat.map((t) => [t.id, t.parentId, t.dueDate, t.dispatchStatus])).toEqual([
      ["t1", null, "2026-12-10", null],
      ["t2", "t1", null, null],
    ])
  })
})

describe("dashboard-reads notes, search, memory, and auth/error guards", () => {
  test("dashboardGetNote sends X-API-Key, looks up ref then falls back on 404, never leaks key", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/note" && url.searchParams.get("ref") === "RES-C6M4") {
        return Response.json({
          id: "resources/spec-bar",
          ref_code: "RES-C6M4",
          title: "Spec Bar",
          folder: "resources",
          status: "active",
          type: "spec",
          tags: ["accounting", "bar"],
          updated_at: "2026-12-07 04:00:00",
          body: "hello world",
        })
      }
      return Response.json({ error: "Not found" }, { status: 404 })
    }

    const note = await dashboardGetNote("res-c6m4")
    expect(note).toEqual({
      id: "resources/spec-bar",
      ref_code: "RES-C6M4",
      title: "Spec Bar",
      folder: "resources",
      status: "active",
      type: "spec",
      tags: ["accounting", "bar"],
      updated_at: "2026-12-07 04:00:00",
      body: "hello world",
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.method).toBe("GET")
    expect(hits[0]!.path).toBe("/api/note?ref=RES-C6M4")
    expect(hits[0]!.key).toBe(TEST_KEY)
    expect(hits[0]!.auth).toBeNull()

    const missing = await dashboardGetNote("resources/does-not-exist")
    expect(missing).toBeNull()
  })

  test("refuses redirects, surfaces 5xx and missing key without leaking secrets", async () => {
    handler = () => new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } })
    let err: unknown
    try { await dashboardGetNote("RES-C6M4") } catch (e) { err = e }
    expect(err).toBeInstanceOf(DashboardUnreachable)
    expect((err as Error).message).not.toContain(TEST_KEY)

    handler = () => Response.json({ error: "db down" }, { status: 503 })
    err = undefined
    try { await dashboardGetNote("RES-C6M4") } catch (e) { err = e }
    expect(err).toBeInstanceOf(DashboardUnreachable)
    expect((err as Error).message).not.toContain(TEST_KEY)

    writeFileSync(secretsPath, "")
    err = undefined
    try { await dashboardGetNote("RES-C6M4") } catch (e) { err = e }
    expect(err).toBeInstanceOf(DashboardKeyMissing)
    expect((err as Error).message).not.toContain(TEST_KEY)
  })

  test("dashboardSearchNotes excludes journal notes and merges /api/notes + POST /api/search newest-first", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/notes") {
        return Response.json([
          { id: "journal/2026-12-07", ref_code: "JRN-1111", title: "Postgres secret journal", folder: "journal", status: "active", updated_at: "2026-12-07 10:00:00", body: "Postgres" },
          { id: "resources/older", ref_code: "RES-AAAA", title: "Older Postgres note", folder: "resources", status: "active", updated_at: "2026-12-01 10:00:00", body: "cutover" },
          { id: "projects/newer", ref_code: "PRJ-BBBB", title: "Migration Plan", folder: "projects", status: "active", updated_at: "2026-12-06 10:00:00", body: "short intro" },
        ])
      }
      if (url.pathname === "/api/search") {
        return Response.json({
          results: [
            { kind: "note", id: "projects/newer", title: "Migration Plan", snippet: "Postgres cutover step 4b" },
            { kind: "note", id: "journal/2026-12-07", title: "Postgres secret journal", snippet: "journal" },
            { kind: "task", id: "t1", title: "Postgres task" },
          ],
        })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const found = await dashboardSearchNotes("Postgres", 5)
    expect(found.map((n) => n.ref_code)).toEqual(["PRJ-BBBB", "RES-AAAA"])
    expect(hits.some((h) => h.method === "POST" && h.path === "/api/search" && h.key === TEST_KEY)).toBe(true)
  })

  test("dashboardBrainMemoryRef picks newest resources/ note with brain-memory tag", async () => {
    handler = () => Response.json([
      { id: "projects/p1", ref_code: "PRJ-1111", title: "P1", folder: "projects", tags: ["brain-memory"], updated_at: "2026-12-07 12:00:00", body: "" },
      { id: "resources/old", ref_code: "RES-OLD1", title: "Old", folder: "resources", tags: ["brain-memory"], updated_at: "2026-12-01 12:00:00", body: "" },
      { id: "resources/new", ref_code: "RES-NEW2", title: "New", folder: "resources", tags: ["ops", "brain-memory"], updated_at: "2026-12-07 09:00:00", body: "" },
    ])
    expect(await dashboardBrainMemoryRef("brain-memory")).toBe("RES-NEW2")
  })
})

describe("worker-db-mcp on dashboard backend", () => {
  test("routes note & search to Dashboard HTTP API and explicitly blocks raw SQL query", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/note" && url.searchParams.get("ref") === "RES-C6M4") {
        return Response.json({
          id: "resources/spec",
          ref_code: "RES-C6M4",
          title: "Spec",
          folder: "resources",
          status: "active",
          type: "spec",
          tags: ["s6"],
          updated_at: "2026-12-07 03:32:00",
          body: "PG cutover",
        })
      }
      if (url.pathname === "/api/notes") {
        return Response.json([
          { id: "resources/spec", ref_code: "RES-C6M4", title: "Spec", folder: "resources", status: "active", updated_at: "2026-12-07 03:32:00", body: "PG cutover" },
        ])
      }
      if (url.pathname === "/api/search") return Response.json({ results: [] })
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const mcp = createWorkerDbMcp()
    const noteRes = await mcp.callTool("note", { ref_code: "RES-C6M4" })
    expect(noteRes.isError).toBeUndefined()
    expect(noteRes.structuredContent.ok).toBe(true)
    expect((noteRes.structuredContent.note as Record<string, unknown>).tags).toBe('["s6"]')

    const searchRes = await mcp.callTool("search", { query: "cutover", limit: 5 })
    expect(searchRes.structuredContent.ok).toBe(true)
    expect(searchRes.structuredContent.count).toBe(1)

    const sqlRes = await mcp.callTool("query", { sql: "SELECT * FROM tasks" })
    expect(sqlRes.isError).toBe(true)
    expect(String(sqlRes.structuredContent.error)).toContain("raw_sql_unavailable_on_dashboard_backend")

    // Missing key returns a clear error and never leaks any secret
    writeFileSync(secretsPath, "")
    const keyErr = await mcp.callTool("note", { ref_code: "RES-C6M4" })
    expect(keyErr.isError).toBe(true)
    expect(String(keyErr.structuredContent.error)).toContain("TLS_DASHBOARD_API_KEY")
    expect(String(keyErr.structuredContent.error)).not.toContain(TEST_KEY)
  })
})

describe("GET /api/goals on dashboard backend", () => {
  test("normalizes GET /api/notes?full=1 + GET /api/tasks into GoalsResponse and maps 5xx to 503", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/notes" && url.searchParams.get("full") === "1") {
        return Response.json([
          {
            id: "projects/alpha",
            ref_code: "PRJ-ALPH",
            title: "Alpha",
            folder: "projects",
            status: "active",
            updated_at: "2026-12-07 04:00:00",
            body: "## Status\nLive on Postgres.\n\n## Details\nMore text.",
          },
          {
            id: "projects/archived",
            ref_code: "PRJ-ARCH",
            title: "Archived",
            folder: "projects",
            status: "done",
            updated_at: "2026-12-07 05:00:00",
            body: "done",
          },
        ])
      }
      if (url.pathname === "/api/tasks") {
        return Response.json([
          { id: "t1", noteId: "projects/alpha", text: "First", done: false, dueDate: "2026-12-10", position: 1, assignee: "human:jeremie", dispatchStatus: "", subtasks: [
            { id: "t2", noteId: "projects/alpha", parentId: "t1", text: "Second", done: false, dueDate: "", position: 2, assignee: "agent:builder", dispatchStatus: "queued", subtasks: [] },
          ] },
          { id: "t3", noteId: "projects/alpha", text: "Third", done: false, dueDate: "", position: 3, assignee: "", dispatchStatus: "", subtasks: [] },
          { id: "t4", noteId: "projects/alpha", text: "Fourth", done: false, dueDate: "", position: 4, assignee: "", dispatchStatus: "", subtasks: [] },
          { id: "t5", noteId: "projects/alpha", text: "Closed", done: true, dueDate: "", position: 0, assignee: "", dispatchStatus: "", subtasks: [] },
        ])
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const handle = createGoalsHandler({ now: () => Date.parse("2026-12-07T11:00:00Z") })
    const res = await handle(new Request("http://local/api/goals"), new URL("http://local/api/goals"))
    expect(res?.status).toBe(200)
    const body = await res!.json() as { projects: Array<{ id: string; statusParagraph: string; openCount: number; nextTasks: Array<{ id: string; dueDate: string | null; dispatchStatus: string | null }> }> }
    expect(body.projects).toHaveLength(1)
    expect(body.projects[0]!.id).toBe("projects/alpha")
    expect(body.projects[0]!.statusParagraph).toBe("Live on Postgres.")
    expect(body.projects[0]!.openCount).toBe(4)
    expect(body.projects[0]!.nextTasks.map((t) => [t.id, t.dueDate, t.dispatchStatus])).toEqual([
      ["t1", "2026-12-10", null],
      ["t2", null, "queued"],
      ["t3", null, null],
    ])

    handler = () => Response.json({ error: "boom" }, { status: 500 })
    const errRes = await handle(new Request("http://local/api/goals?fresh=1"), new URL("http://local/api/goals?fresh=1"))
    expect(errRes?.status).toBe(503)
    expect(await errRes!.json()).toEqual({ error: "tls_sqld_unreachable" })
  })
})

describe("my-tasks route on dashboard backend", () => {
  test("lists Jeremie tasks and routes done/due updates via PUT /api/task/:id with assignee guard", async () => {
    const updates: Array<{ id: string; body: unknown }> = []
    handler = (req, url, body) => {
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        return Response.json([
          {
            id: "01955555-0000-7000-8000-000000000001",
            noteId: "projects/alpha",
            parentId: "",
            text: "Call client",
            description: "Quick sync",
            done: false,
            dueDate: "2026-12-07",
            position: 1,
            assignee: "human:jeremie",
            source: { id: "projects/alpha", title: "Alpha", folder: "projects" },
            subtasks: [],
          },
          {
            id: "01955555-0000-7000-8000-000000000002",
            noteId: "projects/alpha",
            parentId: "",
            text: "Agent build",
            done: false,
            dueDate: "2026-12-07",
            position: 2,
            assignee: "agent:builder",
            source: { id: "projects/alpha", title: "Alpha", folder: "projects" },
            subtasks: [],
          },
        ])
      }
      if (req.method === "GET" && url.pathname === "/api/notes" && url.searchParams.get("lite") === "1") {
        return Response.json([{ id: "projects/alpha", ref_code: "PRJ-ALPH" }])
      }
      if (req.method === "PUT" && url.pathname.startsWith("/api/task/")) {
        updates.push({ id: decodeURIComponent(url.pathname.slice("/api/task/".length)), body })
        return Response.json({ ok: true })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const frames: Record<string, unknown>[] = []
    const api = createMyTasks({ now: () => Date.parse("2026-12-07T15:00:00Z"), notify: (f) => frames.push(f) })

    const listRes = await api.handle(new Request("http://local/api/tasks/mine"), new URL("http://local/api/tasks/mine"))
    expect(listRes?.status).toBe(200)
    const listBody = await listRes!.json() as { total: number; sections: Array<{ key: string; projects: Array<{ ref: string | null; tasks: Array<{ id: string }> }> }> }
    expect(listBody.total).toBe(1)
    const todaySec = listBody.sections.find((s) => s.key === "today")!
    expect(todaySec.projects[0]!.ref).toBe("PRJ-ALPH")
    expect(todaySec.projects[0]!.tasks[0]!.id).toBe("01955555-0000-7000-8000-000000000001")

    // Refuses to touch an agent's task
    const agentRes = await api.handle(
      new Request("http://local/api/tasks/01955555-0000-7000-8000-000000000002/done", { method: "POST", body: JSON.stringify({ done: true }) }),
      new URL("http://local/api/tasks/01955555-0000-7000-8000-000000000002/done"),
    )
    expect(agentRes?.status).toBe(404)
    expect(updates).toHaveLength(0)

    // Marks Jeremie's task done via PUT /api/task/:id
    const doneRes = await api.handle(
      new Request("http://local/api/tasks/01955555-0000-7000-8000-000000000001/done", { method: "POST", body: JSON.stringify({ done: true }) }),
      new URL("http://local/api/tasks/01955555-0000-7000-8000-000000000001/done"),
    )
    expect(doneRes?.status).toBe(200)
    expect(await doneRes!.json()).toEqual({ ok: true, done: true, due: "2026-12-07" })
    expect(updates[0]).toEqual({ id: "01955555-0000-7000-8000-000000000001", body: { done: true } })

    // Drops due date via PUT /api/task/:id with due_date: ""
    const dueRes = await api.handle(
      new Request("http://local/api/tasks/01955555-0000-7000-8000-000000000001/due", { method: "POST", body: JSON.stringify({ due: null }) }),
      new URL("http://local/api/tasks/01955555-0000-7000-8000-000000000001/due"),
    )
    expect(dueRes?.status).toBe(200)
    expect(await dueRes!.json()).toEqual({ ok: true, done: false, due: null })
    expect(updates[1]).toEqual({ id: "01955555-0000-7000-8000-000000000001", body: { due_date: "" } })
    expect(frames).toHaveLength(2)
  })
})

describe("canvas, auto-compact, and receipt-qa dashboard adapters", () => {
  test("canvas linked notes & contextPrompt resolve through Dashboard API", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/note" && url.searchParams.get("ref") === "RES-ABCD") {
        return Response.json({ id: "resources/guide", ref_code: "RES-ABCD", title: "Guide", folder: "resources", body: "Step 1", updated_at: "2026-12-07 01:00:00" })
      }
      if (url.pathname === "/api/note" && url.searchParams.get("id") === "projects/alpha") {
        return Response.json({ id: "projects/alpha", ref_code: "PRJ-ALPH", title: "Alpha", folder: "projects", body: "", updated_at: "2026-12-07 01:00:00" })
      }
      if (url.pathname === "/api/tasks") {
        return Response.json([{ id: "task-123", noteId: "projects/alpha", text: "Ship cutover", description: "Step 4b", done: false, position: 1 }])
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const baseNode: Omit<CanvasNode, "id" | "kind" | "ref" | "data"> = { x: 0, y: 0, w: 100, h: 100, createdAt: 1, updatedAt: 2 }
    const refs = await dashboardReadCanvasReferences([
      { ...baseNode, id: "n1", kind: "turso_note", ref: "RES-ABCD", data: { title: "Fallback" } },
      { ...baseNode, id: "n2", kind: "note", ref: "", data: { title: "Sticky", text: "Local note" } },
      { ...baseNode, id: "n3", kind: "turso_note", ref: "RES-GONE", data: { title: "Gone" } },
    ])
    expect(refs[0]).toMatchObject({ ref: "RES-ABCD", refCode: "RES-ABCD", title: "Guide", body: "Step 1", source: "notes" })
    expect(refs[1]).toMatchObject({ ref: "canvas:n2", title: "Sticky", body: "Local note", source: "canvas" })
    expect(refs[2]).toMatchObject({ ref: "RES-GONE", missing: true })

    const prompt = await dashboardCanvasContextPrompt({ ...baseNode, id: "t-node", kind: "task", ref: "task-123", data: {} })
    expect(prompt).toEqual({
      ok: true,
      text: 'Canvas task (task task-123, note PRJ-ALPH "Alpha") — start working on it: Ship cutover | Step 4b',
    })
  })

  test("auto-compact noteState reads notes and per-note open tasks via Dashboard API", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/note" && url.searchParams.get("ref") === "PRJ-ALPH") {
        return Response.json({ id: "projects/alpha", ref_code: "PRJ-ALPH", title: "Alpha", folder: "projects", body: "" })
      }
      if (url.pathname === "/api/tasks/projects/alpha") {
        return Response.json([
          { id: "t1", noteId: "projects/alpha", text: "Human approval", done: false, position: 1, assignee: "human:jeremie", subtasks: [] },
          { id: "t2", noteId: "projects/alpha", text: "Run tests", done: false, position: 2, assignee: "agent:builder", subtasks: [] },
          { id: "t3", noteId: "projects/alpha", text: "Already done", done: true, position: 0, assignee: "human:jeremie", subtasks: [] },
        ])
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    const res = await dashboardAutoCompactNoteState([], ["PRJ-ALPH"])
    expect(res).toEqual({
      notes: [{ id: "projects/alpha", ref: "PRJ-ALPH", openTasks: ["Run tests"] }],
      human: ["Human approval"],
    })
  })

  test("receipt QA duplicate expenses and chart of accounts normalize Dashboard API responses", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/accounting") {
        return Response.json([
          { id: "exp-1", date: "2026-12-07", merchant: "Cafe A", total: "18.50" },
          { id: "exp-2", date: "2026-12-07", merchant: "Cafe B", total: "22.00" },
          { id: "exp-3", date: "2026-12-06", merchant: "Cafe C", total: "18.50" },
        ])
      }
      if (url.pathname === "/api/chart-of-accounts") {
        return Response.json({
          entries: [
            { code: "5216", name: "Travel Meals" },
            { code: "5783", name: "Software & SaaS" },
          ],
        })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }

    expect(await dashboardDupExpenses("2026-12-07", "exp-1")).toEqual([
      { id: "exp-2", merchant: "Cafe B", total: "22.00" },
    ])
    expect(await dashboardChartRows()).toEqual([
      { code: "5216", name: "Travel Meals" },
      { code: "5783", name: "Software & SaaS" },
    ])
  })
})

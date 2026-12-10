import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DashboardUnreachable } from "./dashboard-client"
import { dashboardClaimDispatchTask, dashboardCreateDispatchTask, dashboardListTaskStamps, dashboardQueryPrRows } from "./dashboard-dispatch"
import { listPrLedger } from "./dispatch-stage"
import {
  cancelDispatchTask,
  detectColumns,
  fileHandoff,
  fileTask,
  getDispatchTask,
  getNote,
  getTaskActivity,
  getTaskResult,
  listAllProjects,
  listDispatchTasks,
  listProjects,
  requeueTask,
  routeTask,
  unblockTask,
} from "./dispatch-tasks"
import { mintHandoffClaim } from "./handoff-claim"
import { addTodo } from "./my-tasks"
import { noteContextBlocks } from "./note-media"
import { listPipeline } from "./pipeline"
import { hasLedgerApproval, headReview } from "./pr-review-ledger"
import { buildDigest, dueHistory, insertSubtasks, listScope, maxActivityId, setTaskAssignee, setTaskDone, setTaskDue, undoActivity } from "./tasks-agent"
import { readTask, readTasks, versionOf } from "./tasks-agent-row"
import { sqldExec, sqldQuery, sqldTx } from "./tls-sqld"
import { closePr, mergePr } from "./triage-pr"
import { queryPrRows } from "./triage-sources"
import { readBackfill, readBandCounts, readHumanSince, readLocatedTrips, readTrip } from "./trip-dashboard"
import { createWorkerDbMcp } from "./worker-db-mcp"
import { bindWorkerTask, linkWorkerPr } from "./worker-pr-link"
import { syncWorkerTaskToSqld } from "../wiring/worker-mcp"
import { parked } from "../wiring/brain-pr-park"
import { deadReasons } from "../wiring/brain-pr-close"
import { createStuckEvents } from "../wiring/brain-stuck-events"
import { cancelAgentTask } from "../wiring/brain-task-cancel"

const TEST_KEY = "s6-final-wiring-key-never-leak-777"

interface Hit {
  method: string
  path: string
  key: string | null
  userAgent: string | null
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
  TLS_DB_BACKEND: process.env.TLS_DB_BACKEND,
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "companion-s6-wiring-"))
  secretsPath = join(tmpDir, "secrets.env")
  writeFileSync(secretsPath, `TLS_DASHBOARD_API_KEY=${TEST_KEY}\n`, { mode: 0o600 })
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
        userAgent: req.headers.get("user-agent"),
        body,
      })
      return handler(req, url, body)
    },
  })
})

beforeEach(() => {
  hits = []
  process.env.TLS_SECRETS_FILE = secretsPath
  process.env.COMPANION_DASHBOARD_URL = `http://127.0.0.1:${server.port}`
  process.env.COMPANION_DB_BACKEND = "dashboard"
  handler = () => Response.json({ ok: false, error: "unhandled" }, { status: 404 })
})

afterEach(() => {
  if (savedEnv.TLS_SECRETS_FILE === undefined) delete process.env.TLS_SECRETS_FILE
  else process.env.TLS_SECRETS_FILE = savedEnv.TLS_SECRETS_FILE
  if (savedEnv.COMPANION_DASHBOARD_URL === undefined) delete process.env.COMPANION_DASHBOARD_URL
  else process.env.COMPANION_DASHBOARD_URL = savedEnv.COMPANION_DASHBOARD_URL
  if (savedEnv.COMPANION_DB_BACKEND === undefined) delete process.env.COMPANION_DB_BACKEND
  else process.env.COMPANION_DB_BACKEND = savedEnv.COMPANION_DB_BACKEND
  if (savedEnv.TLS_DB_BACKEND === undefined) delete process.env.TLS_DB_BACKEND
  else process.env.TLS_DB_BACKEND = savedEnv.TLS_DB_BACKEND
  writeFileSync(secretsPath, `TLS_DASHBOARD_API_KEY=${TEST_KEY}\n`, { mode: 0o600 })
})

afterAll(() => {
  server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
})

function sampleDispatchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111222222223333333344444444",
    note_id: "projects/test-proj",
    text: "Wire S6 adapters",
    description: "Brief body",
    assignee: "agent:builder",
    done: 0,
    position: 1,
    due_date: "",
    origin: "jeremie",
    dispatch_status: "queued",
    dispatch_run_id: null,
    dispatch_started_at: null,
    dispatch_completed_at: null,
    dispatch_blocker: null,
    dispatch_owner: null,
    dispatch_result_ref: null,
    dispatch_pr_url: null,
    requires_host: null,
    note_title: "Test Project",
    note_ref: "PRJ-TEST",
    created_at: "2026-12-07 10:00:00",
    updated_at: "2026-12-07 11:00:00",
    ...overrides,
  }
}

describe("dashboard-client security headers & zero secret leakage", () => {
  test("sends X-API-Key + explicit User-Agent and refuses redirects without leaking the key", async () => {
    handler = () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } })
    let caught: unknown = null
    try {
      await maxActivityId(sqldQuery)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(DashboardUnreachable)
    expect(String(caught)).not.toContain(TEST_KEY)
    expect(hits[0]?.key).toBe(TEST_KEY)
    expect(hits[0]?.userAgent).toBe("claude-companion/1.0")
  })
})

describe("note-media & my-tasks (addTodo)", () => {
  test("noteContextBlocks resolves voice memo transcript via GET /api/inbox/by-audio/:filename", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/inbox/by-audio/2026-12-07-123.m4a") {
        expect(url.searchParams.get("type_hint")).toBe("voice-memo")
        return Response.json({
          id: 99,
          raw_text: "[voice note: 2026-12-07-123.m4a]\n\nShip S6 cleanly today",
          type_hint: "voice-memo",
          audio_filename: "2026-12-07-123.m4a",
        })
      }
      return Response.json({ ok: false }, { status: 404 })
    }
    const out = await noteContextBlocks(
      {
        nodeId: "n1",
        ref: "PRJ-TEST",
        refCode: "PRJ-TEST",
        title: "Test",
        body: "See memo /api/inbox/audio/2026-12-07-123.m4a",
        source: "notes",
        updatedAt: "2026-12-07",
        truncated: false,
      },
      sqldQuery,
    )
    expect(out.content.some((b) => b.type === "text" && b.text.includes("Ship S6 cleanly today"))).toBe(true)
    expect(hits[0]?.path).toBe("/api/inbox/by-audio/2026-12-07-123.m4a?type_hint=voice-memo")
  })

  test("addTodo calls POST /api/task with id + idempotency_key and posts task_created activity on insert", async () => {
    handler = (req, url, body) => {
      if (req.method === "POST" && url.pathname === "/api/task") {
        const b = body as Record<string, unknown>
        expect(b.id).toBe("todo-id-1234")
        expect(b.idempotency_key).toBe("todo-id-1234")
        expect(b.note_id).toBe("projects/test-proj")
        return Response.json({ ok: true, task: { id: "todo-id-1234" }, inserted: true, replay: false })
      }
      if (req.method === "POST" && url.pathname === "/api/agent-activity") {
        return Response.json({ ok: true, id: 501, ts: "2026-12-07 12:00:00" }, { status: 201 })
      }
      return Response.json({ ok: false }, { status: 404 })
    }
    const res = await addTodo(sqldExec, { id: "todo-id-1234", noteId: "projects/test-proj", text: "Call supplier", due: "2026-12-10" })
    expect(res.inserted).toBe(true)
    expect(hits.map((h) => `${h.method} ${h.path}`)).toEqual(["POST /api/task", "POST /api/agent-activity"])
  })
})

describe("trip-dashboard HTTP reads (PR #539 GET /api/trips & GET /api/trips/:id)", () => {
  const apiTrip = (over: Record<string, unknown> = {}) => ({
    id: "trip_1",
    started_at: "2026-12-06T14:00:00Z",
    ended_at: "2026-12-06T14:30:00Z",
    start_lat: 45.4,
    start_lon: -72.7,
    end_lat: 45.5,
    end_lon: -73.5,
    start_label: "Granby",
    end_label: "Montreal",
    km: 75,
    duration_min: 30,
    classification: "business",
    client_slug: "acme",
    status: "closed",
    updated_at: "2026-12-06 15:00:00",
    classified_by: "human",
    classifierConfidence: 0.95,
    approvalId: "2026-Q4",
    ...over,
  })

  test("reads located trips, backfill, human flips, single trip, and band counts via dashboard API", async () => {
    handler = (_req, url) => {
      if (url.pathname === "/api/trips/trip_1") return Response.json(apiTrip())
      if (url.pathname === "/api/trips") {
        if (url.searchParams.get("classification") === "unclassified") {
          return Response.json({ trips: [apiTrip({ id: "trip_u", classification: "unclassified", classified_by: null, approvalId: null })], totals: {} })
        }
        return Response.json({ trips: [apiTrip(), apiTrip({ id: "trip_2", km: 5, classification: "personal", approvalId: null, classifierConfidence: 0.9 })], totals: {} })
      }
      return Response.json({ error: "not_found" }, { status: 404 })
    }

    const located = await readLocatedTrips(sqldQuery, 100)
    expect(located).toHaveLength(2)
    expect(located[0]?.approvalId).toBe("2026-Q4")
    expect(located[0]?.classifierConfidence).toBe(0.95)

    const backfill = await readBackfill(sqldQuery, "2026-01-01T00:00:00Z", 50, 0)
    expect(backfill).toHaveLength(1)
    expect(backfill[0]?.id).toBe("trip_u")

    const human = await readHumanSince(sqldQuery, "2026-12-01 00:00:00", 50)
    expect(human).toHaveLength(2)

    const one = await readTrip(sqldQuery, "trip_1")
    expect(one.row?.id).toBe("trip_1")
    expect(one.classification).toBe("business")

    const bands = await readBandCounts(sqldQuery)
    expect(bands).toEqual([
      { minKm: 0, maxKm: 10, business: 0, personal: 1 },
      { minKm: 40, maxKm: 100_000, business: 1, personal: 0 },
    ])
  })
})

describe("dispatch-tasks, claim, transitions, stage, pipeline, and triage-sources", () => {
  test("detectColumns, list/get/activity/result/projects/note, fileTask, fileHandoff, claim, and CAS transitions", async () => {
    const row = sampleDispatchRow()
    handler = (req, url, body) => {
      if (req.method === "GET" && url.pathname === "/api/dispatch/tasks") {
        return Response.json({ ok: true, tasks: [row] })
      }
      if (req.method === "GET" && url.pathname === `/api/dispatch/tasks/${row.id}`) {
        return Response.json({ ok: true, task: row })
      }
      if (req.method === "GET" && url.pathname === "/api/agent-activity") {
        return Response.json([{ id: 10, agent_slug: "builder", action: "dispatch:queued", target_kind: "task", target_id: row.id, summary: "queued", meta: {}, ts: "2026-12-07 10:00:00" }])
      }
      if (req.method === "GET" && url.pathname === "/api/note") {
        return Response.json({ id: "projects/test-proj", ref_code: "PRJ-TEST", title: "Test Project", folder: "projects", status: "active", type: "dispatch-result", tags: [], updated_at: "2026-12-07 11:00:00", body: "Result body" })
      }
      if (req.method === "GET" && url.pathname === "/api/notes") {
        return Response.json([{ id: "projects/test-proj", ref_code: "PRJ-TEST", title: "Test Project", folder: "projects", status: "active", type: "project", tags: [], updated_at: "2026-12-07 11:00:00", body: "" }])
      }
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        return Response.json([{ id: row.id, noteId: "projects/test-proj", text: row.text, done: false, assignee: "agent:builder", position: 1, subtasks: [] }])
      }
      if (req.method === "POST" && url.pathname === "/api/dispatch/tasks") {
        return Response.json({ ok: true, id: row.id, inserted: true, status: "queued", origin: "jeremie", task: row }, { status: 201 })
      }
      if (req.method === "POST" && url.pathname === "/api/dispatch/handoffs") {
        return Response.json({ ok: true, id: row.id, inserted: true, origin: "jeremie" }, { status: 201 })
      }
      if (req.method === "POST" && url.pathname === "/api/dispatch/claim") {
        return Response.json({ ok: true, claimed: true, task: sampleDispatchRow({ dispatch_status: "running", dispatch_owner: "zettlab" }) })
      }
      if (req.method === "POST" && url.pathname === `/api/dispatch/tasks/${row.id}/transition`) {
        const op = (body as Record<string, unknown>).op
        if (op === "cancel") return Response.json({ ok: false, error: "running", task: sampleDispatchRow({ dispatch_status: "running" }) }, { status: 409 })
        return Response.json({ ok: true, task: sampleDispatchRow({ dispatch_status: "queued" }), activity_id: 42 })
      }
      if (req.method === "GET" && url.pathname === `/api/tasks/${row.id}/stamps`) {
        return Response.json({ ok: true, task_id: row.id, stamps: [{ id: 1, task_id: row.id, kind: "release", pr_url: null, head_sha: null, stamped_by: "jeremie", stamped_at: "2026-12-07 10:00:00" }] })
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const cols = await detectColumns(sqldQuery)
    expect(cols).toEqual({ prUrl: true, resultRef: true, origin: true, requiresHost: true })

    const listed = await listDispatchTasks(sqldQuery, cols)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(row.id)

    const got = await getDispatchTask(sqldQuery, cols, row.id)
    expect(got?.description).toBe("Brief body")

    const act = await getTaskActivity(sqldQuery, row.id)
    expect(act[0]?.action).toBe("dispatch:queued")

    const resNote = await getTaskResult(sqldQuery, { ...listed[0]!, resultRef: "RES-ABCD" })
    expect(resNote?.excerpt).toBe("Result body")

    const projects = await listProjects(sqldQuery)
    expect(projects[0]?.openAgentTasks).toBe(1)
    expect((await listAllProjects(sqldQuery))[0]?.status).toBe("active")
    expect((await getNote(sqldQuery, "projects/test-proj"))?.ref).toBe("PRJ-TEST")

    const ctx = { exec: sqldExec, cols, host: "zettlab", channel: "general" }
    const filed = await fileTask(ctx, { id: row.id, noteId: "projects/test-proj", agent: "builder", title: "Wire S6", description: "desc", origin: "jeremie" })
    expect(filed).toEqual({ id: row.id, inserted: true, status: "queued" })

    const handoff = await fileHandoff(ctx, { id: row.id, noteId: "projects/test-proj", title: "Handoff", description: "desc", origin: "jeremie" })
    expect(handoff).toEqual({ id: row.id, inserted: true })

    const claimed = await dashboardClaimDispatchTask({ task_id: row.id, owner: "zettlab" })
    expect(claimed.ok && claimed.claimed).toBe(true)

    const cancelRes = await cancelDispatchTask(ctx, row.id)
    expect(cancelRes.ok).toBe(false)
    if (!cancelRes.ok) expect(cancelRes.error).toBe("running")

    expect((await requeueTask(ctx, row.id, "blocked")).ok).toBe(true)
    expect((await unblockTask(ctx, row.id, "Use Postgres")).ok).toBe(true)
    expect((await routeTask(ctx, row.id, "claude-companion")).ok).toBe(true)

    const stamps = await dashboardListTaskStamps(row.id, "release")
    expect(stamps[0]?.kind).toBe("release")
  })

  test("listPrLedger, listPipeline, and queryPrRows batch through /api/dispatch/tasks & /api/agent-activity", async () => {
    const prUrl = "https://github.com/jaubut/claude-companion/pull/555"
    const prTask = sampleDispatchRow({ dispatch_status: "completed", dispatch_pr_url: prUrl })
    handler = (_req, url) => {
      if (url.pathname === "/api/dispatch/tasks") {
        return Response.json({ ok: true, tasks: [prTask] })
      }
      if (url.pathname === "/api/agent-activity") {
        if (url.searchParams.get("action") === "pr:flow-round") {
          return Response.json([{ id: 30, agent_slug: "pr-shepherd", action: "pr:flow-round", target_kind: "pr", target_id: prUrl, summary: "round 1", meta: { url: prUrl, head: "abc1234", verdict: "APPROVE", findings: [] }, ts: "2026-12-07 11:30:00" }])
        }
        return Response.json([{ id: 20, agent_slug: "pr-shepherd", action: "pr:needs-human", target_kind: "task", target_id: prTask.id, summary: "parked", meta: { url: prUrl, reason: "conflict" }, ts: "2026-12-07 11:20:00" }])
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const cols = await detectColumns(sqldQuery)
    const tasks = await listDispatchTasks(sqldQuery, cols)
    const ledger = await listPrLedger(sqldQuery, tasks)
    expect(ledger.get(prTask.id)?.length).toBe(2)

    const pipeline = await listPipeline(sqldQuery, cols, Date.parse("2026-12-07T12:00:00Z"))
    expect(pipeline[0]?.state).toBe("pr_open")
    expect(pipeline[0]?.shepherd?.review).toBe("approved")

    const prRows = await queryPrRows(sqldQuery, cols)
    expect(prRows.tasks).toHaveLength(1)
    expect(prRows.activity).toHaveLength(1)
  })

  test("listPrLedger skips done PRs and caps flow-round fan-out at four", async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => sampleDispatchRow({
      id: String(i + 1).padStart(32, "0"),
      dispatch_status: "completed",
      dispatch_pr_url: `https://github.com/jaubut/claude-companion/pull/${i + 1}`,
      done: i >= 10 ? 1 : 0,
    }))
    const flowUrls: string[] = []
    let inFlight = 0
    let maxInFlight = 0
    handler = async (_req, url) => {
      if (url.pathname === "/api/dispatch/tasks") return Response.json({ ok: true, tasks })
      if (url.pathname === "/api/agent-activity" && url.searchParams.get("action") === "pr:flow-round") {
        flowUrls.push(url.searchParams.get("meta_url")!)
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return Response.json([])
        } finally {
          inFlight--
        }
      }
      if (url.pathname === "/api/agent-activity") return Response.json([])
      return Response.json({ ok: false }, { status: 404 })
    }

    const cols = await detectColumns(sqldQuery)
    await listPrLedger(sqldQuery, await listDispatchTasks(sqldQuery, cols))
    expect(flowUrls).toHaveLength(10)
    expect(flowUrls).not.toContain("https://github.com/jaubut/claude-companion/pull/11")
    expect(flowUrls).not.toContain("https://github.com/jaubut/claude-companion/pull/12")
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBeGreaterThan(1)
  })

  test("queryPrRows caps missing parked-task fan-out at four", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(32, "0"))
    const parkedActs = ids.map((id, i) => ({
      id: i + 1, agent_slug: "pr-shepherd", action: "pr:needs-human", target_kind: "task", target_id: id,
      summary: "parked", meta: {}, ts: "2026-12-07 11:20:00",
    }))
    let inFlight = 0
    let maxInFlight = 0
    let fetched = 0
    handler = async (_req, url) => {
      if (url.pathname === "/api/dispatch/tasks") return Response.json({ ok: true, tasks: [] })
      if (url.pathname === "/api/agent-activity") {
        return Response.json(url.searchParams.get("action") === "pr:needs-human" ? parkedActs : [])
      }
      if (url.pathname.startsWith("/api/dispatch/tasks/")) {
        const id = url.pathname.split("/").pop()!
        inFlight++
        fetched++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return Response.json({ ok: true, task: sampleDispatchRow({ id, dispatch_status: "completed", done: 1, dispatch_pr_url: `https://github.com/jaubut/claude-companion/pull/${id}` }) })
        } finally {
          inFlight--
        }
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const out = await dashboardQueryPrRows()
    expect(fetched).toBe(12)
    expect(out.tasks).toHaveLength(12)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBeGreaterThan(1)
  })
})

describe("worker-pr-link, pr-review-ledger, triage-pr, and brain PR/task wiring", () => {
  test("bindWorkerTask (op:bind) and linkWorkerPr (op:link_pr) hit /api/dispatch/tasks/:id/transition", async () => {
    const taskId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    const claim = mintHandoffClaim(taskId, "claude-companion", "turn-1")
    const prUrl = "https://github.com/jaubut/claude-companion/pull/999"
    handler = (req, url, body) => {
      if (req.method === "POST" && url.pathname === `/api/dispatch/tasks/${taskId}/transition`) {
        const b = body as Record<string, unknown>
        if (b.op === "bind") {
          expect(b.dispatch_owner).toBe("companion:worker:zettlab")
          return Response.json({ ok: true, task: sampleDispatchRow({ id: taskId, assignee: "handoff", dispatch_status: "running", dispatch_owner: "companion:worker:zettlab" }), activity_id: 1 })
        }
        if (b.op === "link_pr") {
          expect(b.pr_url).toBe(prUrl)
          return Response.json({ ok: true, task: sampleDispatchRow({ id: taskId, assignee: "handoff", dispatch_pr_url: prUrl }), activity_id: 2 })
        }
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const bound = await bindWorkerTask(sqldExec, taskId, "claude-companion", claim, "companion:worker:zettlab")
    expect(bound).toBe(true)

    const gh = async () => ({ code: 0, stdout: JSON.stringify({ headRefName: `dispatch/${taskId}`, isCrossRepository: false, url: prUrl }), stderr: "" })
    const linked = await linkWorkerPr({ gh, exec: sqldExec }, { taskId, repo: "claude-companion", prUrl, claim })
    expect(linked).toBe("linked")

    // syncWorkerTaskToSqld routes running/completed/failed through op: "worker_status"
    const statusOps: Array<{ op: unknown; to: unknown }> = []
    handler = (req, url, body) => {
      if (req.method === "POST" && url.pathname === `/api/dispatch/tasks/${taskId}/transition`) {
        const b = body as Record<string, unknown>
        statusOps.push({ op: b.op, to: b.to })
        return Response.json({ ok: true, task: sampleDispatchRow({ id: taskId, dispatch_status: String(b.to) }), activity_id: 3 })
      }
      return Response.json({ ok: false }, { status: 404 })
    }
    await syncWorkerTaskToSqld({ taskId, status: "running", prUrl: null, error: null }, true, sqldExec)
    await syncWorkerTaskToSqld({ taskId, status: "completed", prUrl, error: null }, true, sqldExec)
    await syncWorkerTaskToSqld({ taskId, status: "failed", prUrl: null, error: "build failed" }, true, sqldExec)
    expect(statusOps).toEqual([
      { op: "worker_status", to: "running" },
      { op: "worker_status", to: "completed" },
      { op: "worker_status", to: "failed" },
    ])
  })

  test("headReview, hasLedgerApproval, parked, deadReasons, mergePr (merge_done), closePr, cancelAgentTask (brain_cancel), and stuckEvents cursor", async () => {
    const prUrl = "https://github.com/jaubut/claude-companion/pull/777"
    const headSha = "abcdef1234567890abcdef1234567890abcdef12"
    const taskId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    const ops: string[] = []

    handler = (req, url, body) => {
      if (req.method === "GET" && url.pathname === "/api/dispatch/tasks/by-pr") {
        return Response.json({ ok: true, tasks: [sampleDispatchRow({ id: taskId, dispatch_pr_url: prUrl, origin: "jeremie" })] })
      }
      if (req.method === "GET" && url.pathname === `/api/dispatch/tasks/${taskId}`) {
        return Response.json({ ok: true, task: sampleDispatchRow({ id: taskId, dispatch_status: "blocked", dispatch_blocker: "stuck" }) })
      }
      if (req.method === "GET" && url.pathname === "/api/agent-activity") {
        const actions = url.searchParams.get("actions") ?? url.searchParams.get("action") ?? ""
        if (actions.includes("pr:review")) {
          return Response.json([{ id: 5, agent_slug: "pr-shepherd", action: "pr:flow-round", target_kind: "pr", target_id: prUrl, summary: "ok", meta: { url: prUrl, head: headSha, verdict: "APPROVE", findings: [] }, ts: "2026-12-07 12:00:00" }])
        }
        if (actions.includes("pr:approved-merge")) {
          return Response.json([{ id: 6, agent_slug: "companion", action: "pr:approved-merge", target_kind: "task", target_id: taskId, summary: "ok", meta: { url: prUrl, approvedHeadSha: headSha, approvedAt: "2026-12-07T12:00:00Z" }, ts: "2026-12-07 12:00:00" }])
        }
        if (actions === "pr:brain-event") {
          expect(url.searchParams.get("after_id")).toBe("10")
          return Response.json([{ id: 11, agent_slug: "pr-shepherd", action: "pr:brain-event", target_kind: "pr", target_id: prUrl, summary: "stuck", meta: { stuck_key: "k1", kind: "stuck-parked", repo: "claude-companion", pr: 777, url: prUrl, reason: "CI failing" }, ts: "2026-12-07 12:01:00" }])
        }
        return Response.json([])
      }
      if (req.method === "POST" && url.pathname === `/api/dispatch/tasks/${taskId}/transition`) {
        ops.push(String((body as Record<string, unknown>).op))
        return Response.json({ ok: true, task: sampleDispatchRow({ id: taskId, dispatch_status: "cancelled", done: 1 }), activity_id: 99 })
      }
      if (req.method === "POST" && url.pathname === "/api/agent-activity") {
        ops.push(`act:${String((body as Record<string, unknown>).action)}`)
        return Response.json({ ok: true, id: 100, ts: "2026-12-07 12:02:00" }, { status: 201 })
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const rev = await headReview(sqldExec, prUrl, headSha)
    expect(rev?.verdict).toBe("APPROVE")
    expect(await hasLedgerApproval(sqldExec, prUrl, headSha, Date.parse("2026-12-07T12:05:00Z"))).toBe(true)

    const p = await parked(sqldExec, { url: prUrl, labels: [] })
    expect(p.reasons).toEqual([])
    expect(p.taskIds).toEqual([taskId])

    const dead = await deadReasons(sqldExec, { state: "OPEN", headRefName: `dispatch/${taskId.slice(0, 8)}`, mergeable: "CONFLICTING", url: prUrl })
    expect(dead.reasons).toContain("conflicting")

    const ghMerge = async (args: string[]) => {
      if (args[1] === "view" && args.includes("state")) return { code: 0, stdout: JSON.stringify({ state: ops.includes("gh-merged") ? "MERGED" : "OPEN" }), stderr: "" }
      if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: headSha, baseRefName: "main", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" }
      ops.push("gh-merged")
      return { code: 0, stdout: "", stderr: "" }
    }
    const merged = await mergePr(
      { gh: ghMerge, exec: sqldExec, host: "zettlab", gate: async () => ({ ok: true, head: headSha, base: "main" }) },
      { taskId, prUrl, number: 777 },
    )
    expect(merged.kind).toBe("done")
    expect(ops).toContain("merge_done")

    let closed = false
    const ghClose = async (args: string[]) => {
      if (args[1] === "close") { closed = true; return { code: 0, stdout: "", stderr: "" } }
      return { code: 0, stdout: JSON.stringify({ state: closed ? "CLOSED" : "OPEN" }), stderr: "" }
    }
    const closeOut = await closePr({ gh: ghClose, exec: sqldExec, host: "zettlab" }, { taskId, prUrl, number: 777 })
    expect(closeOut.kind).toBe("done")
    expect(ops).toContain("act:outcome:rejected")

    const cancelled = await cancelAgentTask(
      { task: taskId, reason: "obsolete" },
      {
        exec: sqldExec,
        tx: sqldTx,
        proposalOf: () => ({ threadId: "brain", status: "filed" }),
        prState: async () => "CLOSED",
        event: () => {},
        refresh: () => {},
      },
    )
    expect(cancelled.status).toBe(200)
    expect(ops).toContain("brain_cancel")

    const events: string[] = []
    let cursor: string | null = "10"
    const stuck = createStuckEvents({
      exec: sqldExec,
      event: (t) => events.push(t),
      getCursor: () => cursor,
      setCursor: (id) => { cursor = id },
      log: () => {},
    })
    await stuck.tick()
    expect(cursor).toBe("11")
    expect(events[0]).toContain("stuck claude-companion#777")
  })
})

describe("tasks-agent CAS, subtasks, undo, max-id, digest, and worker-db-mcp refusal", () => {
  test("listScope, readTask, PUT /api/task/:id CAS (200 & 409), POST /api/task/:id/subtasks, POST /api/agent-activity/:id/undo, and max-id", async () => {
    const taskId = "cccccccccccccccccccccccccccccccc"
    const serverTask = {
      id: taskId,
      noteId: "projects/my-proj",
      parentId: "",
      text: "Review contract",
      description: "",
      done: false,
      dueDate: "2026-12-08",
      position: 1,
      assignee: "human:jeremie",
      rowVersion: "deadbeef12345678",
      source: { id: "projects/my-proj", title: "My Project", folder: "projects" },
      subtasks: [],
    }
    let casMode: "ok" | "stale" = "ok"

    handler = (req, url, body) => {
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        return Response.json([serverTask])
      }
      if (req.method === "GET" && url.pathname === "/api/agent-activity/max-id") {
        return Response.json({ max_id: 420 })
      }
      if (req.method === "GET" && url.pathname === "/api/agent-activity") {
        if (url.searchParams.get("action") === "due_changed") {
          return Response.json([{ id: 101, agent_slug: "pm", action: "due_changed", target_kind: "task", target_id: taskId, summary: "due 2026-12-01 → 2026-12-08", meta: { from: "2026-12-01", to: "2026-12-08" }, ts: "2026-12-07 09:00:00" }])
        }
        if (url.searchParams.get("action") === "undo") return Response.json([])
        return Response.json([{ id: 101, agent_slug: "pm", action: "due_changed", target_kind: "task", target_id: taskId, summary: "due moved", meta: { from: "2026-12-01", to: "2026-12-08" }, ts: "2026-12-07 09:00:00" }])
      }
      if (req.method === "PUT" && url.pathname === `/api/task/${taskId}`) {
        const b = body as Record<string, unknown>
        expect(b.expected_row_version).toBe("deadbeef12345678")
        expect(b.require_assignees).toEqual(["human:jeremie"])
        if (casMode === "stale") return Response.json({ ok: false, error: "stale", current_row_version: "ffff000011112222" }, { status: 409 })
        return Response.json({ ok: true, row_version: "1111222233334444" })
      }
      if (req.method === "POST" && url.pathname === `/api/task/${taskId}/subtasks`) {
        const b = body as Record<string, unknown>
        expect(b.expected_parent_version).toBe("deadbeef12345678")
        return Response.json({ ok: true, parent_id: taskId, subtask_ids: ["sub-1", "sub-2"], subtasks: [] }, { status: 201 })
      }
      if (req.method === "POST" && url.pathname === "/api/agent-activity/101/undo") {
        return Response.json({ ok: true, taskId, field: "due", restored: "2026-12-01", undo_activity_id: 202 })
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    const scope = await listScope(sqldQuery)
    expect(scope[0]?.version).toBe("deadbeef12345678")

    const raw = await readTask(sqldExec, taskId)
    expect(raw).not.toBeNull()
    expect(versionOf(raw!)).toBe("deadbeef12345678")
    expect((await readTasks(sqldExec, [taskId])).size).toBe(1)

    expect(await maxActivityId(sqldQuery)).toBe(420)
    expect((await dueHistory(sqldQuery, [taskId]))[0]).toEqual({ taskId, from: "2026-12-01", to: "2026-12-08" })

    const digest = await buildDigest(sqldQuery, 50, Date.parse("2026-12-07T12:00:00Z"))
    expect(digest.items).toHaveLength(1)
    expect(digest.items[0]?.undoable).toBe(true)

    expect((await setTaskDue(sqldTx, raw!, "2026-12-12")).ok).toBe(true)
    expect((await setTaskDone(sqldTx, raw!, true)).ok).toBe(true)
    expect((await setTaskAssignee(sqldTx, raw!, "agent:builder")).ok).toBe(true)

    casMode = "stale"
    const conflict = await setTaskDue(sqldTx, raw!, "2026-12-15")
    expect(conflict).toEqual({ ok: false, status: 409, error: "changed_since" })

    const subs = await insertSubtasks(sqldTx, raw!, ["Draft outline", "Send email"], 2)
    expect(subs).toEqual(["sub-1", "sub-2"])

    const undone = await undoActivity(sqldExec, sqldTx, 101)
    expect(undone).toEqual({ ok: true, taskId, field: "due", restored: "2026-12-01" })

    // Verify worker-db-mcp still refuses raw SQL `query` cleanly on dashboard backend
    const mcp = createWorkerDbMcp()
    const mcpRes = await mcp.callTool("query", { sql: "SELECT 1" })
    expect(mcpRes.isError).toBe(true)
    expect(mcpRes.content[0]?.text).toContain("dashboard")
  })

  test("privileged-origin dispatch writes use TRIPS_API_KEY_JEREMIE / TRIPS_API_KEY_SYSTEM when present and route via TLS_DB_BACKEND=api when COMPANION_DB_BACKEND is unset", async () => {
    const JEREMIE_KEY = "jeremie-privileged-key-999"
    const SYSTEM_KEY = "system-privileged-key-888"
    writeFileSync(
      secretsPath,
      `TLS_DASHBOARD_API_KEY=${TEST_KEY}\nTRIPS_API_KEY_JEREMIE=${JEREMIE_KEY}\nTRIPS_API_KEY_SYSTEM=${SYSTEM_KEY}\n`,
      { mode: 0o600 },
    )
    delete process.env.COMPANION_DB_BACKEND
    process.env.TLS_DB_BACKEND = "api"

    const handoffId = "deadbeef111122223333444455556666"
    handler = (req, url, body) => {
      if (req.method === "GET" && url.pathname === "/api/note") {
        return Response.json({ id: "projects/test-proj", title: "Test Proj", ref_code: "PRJ-1" })
      }
      if (req.method === "POST" && url.pathname === "/api/dispatch/handoffs") {
        const b = body as Record<string, unknown>
        if (b.origin === "jeremie" && req.headers.get("x-api-key") !== JEREMIE_KEY) {
          return Response.json({ ok: false, error: "origin_forbidden" }, { status: 403 })
        }
        return Response.json({ ok: true, id: b.id, inserted: true, origin: b.origin }, { status: 201 })
      }
      if (req.method === "POST" && url.pathname === "/api/dispatch/tasks") {
        const b = body as Record<string, unknown>
        const key = req.headers.get("x-api-key")
        if (b.origin === "jeremie" && key !== JEREMIE_KEY) return Response.json({ ok: false, error: "origin_forbidden" }, { status: 403 })
        if (b.origin === "system" && key !== SYSTEM_KEY && key !== JEREMIE_KEY) return Response.json({ ok: false, error: "origin_forbidden" }, { status: 403 })
        return Response.json({ ok: true, id: b.id, inserted: true, status: "queued", origin: b.origin, task: sampleDispatchRow({ id: b.id, origin: b.origin }) }, { status: 201 })
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    // With COMPANION_DB_BACKEND unset and TLS_DB_BACKEND=api, live fileHandoff & fileTask hit the dashboard API
    // using the origin-appropriate key instead of falling back to tls-sqld or sending TRIPS_API_KEY.
    const ctx = { exec: sqldExec, cols: { prUrl: true, resultRef: true, origin: true }, host: "zettlab", channel: "brain" }
    const ho = await fileHandoff(ctx, { id: handoffId, noteId: "projects/test-proj", title: "Jeremie handoff", description: "Body", origin: "jeremie" })
    expect(ho).toEqual({ id: handoffId, inserted: true })

    const sys = await dashboardCreateDispatchTask({
      id: "aaaa1111222233334444555566667777",
      note_id: "projects/test-proj",
      agent: "builder",
      title: "System task",
      origin: "system",
      status: "queued",
    })
    expect(sys.origin).toBe("system")

    const handoffHit = hits.find((h) => h.path === "/api/dispatch/handoffs")
    expect(handoffHit?.key).toBe(JEREMIE_KEY)
    const sysHit = hits.find((h) => h.path === "/api/dispatch/tasks")
    expect(sysHit?.key).toBe(SYSTEM_KEY)
  })
})

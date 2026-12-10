import { describe, expect, test } from "bun:test"
import { type Mirror, createDispatchWiring } from "./dispatch-poller"
import { listPrLedger, shepherdOf, stageFields, taskStage } from "./dispatch-stage"
import { type DispatchTask, fromRow, phaseOf, seenKey } from "./dispatch-tasks"
import type { QueryFn, Row } from "./tls-sqld"

// Pipeline stage derivation (brain-tab-queue-graph F1): pure rules, then the
// poller end to end against a fake notes DB carrying tasks + shepherd ledger rows.

const PR = "https://github.com/jaubut/dash/pull/42"
const row = (over: Row = {}): Row => ({
  id: "a".repeat(32), note_id: "projects/dash", text: "t", assignee: "agent:builder", done: 0,
  created_at: "2026-10-16 10:00:00", updated_at: "2026-10-16 11:00:00",
  dispatch_status: "queued", dispatch_blocker: null, dispatch_owner: null, dispatch_run_id: null, ...over,
})
const t = (over: Row = {}): DispatchTask => fromRow(row(over))
let seq = 0
const act = (action: string, meta: Record<string, unknown> = {}, ts = "2026-10-16 12:00:00", target = "a".repeat(32)): Row =>
  ({ id: ++seq, target_id: target, action, meta: JSON.stringify(meta), ts })
// Newest first, like the query.
const ledger = (...rows: Row[]): Row[] => rows.reverse()
const NOW = Date.parse("2026-10-16T18:00:00Z")
const DAY = 24 * 60 * 60_000

describe("taskStage", () => {
  test("queued → queue; blocked / failed / cancelled pass through", () => {
    expect(taskStage(t())).toBe("queue")
    expect(taskStage(t({ dispatch_status: "blocked" }))).toBe("blocked")
    expect(taskStage(t({ dispatch_status: "failed" }))).toBe("failed")
    expect(taskStage(t({ dispatch_status: "cancelled", done: 1 }))).toBe("cancelled")
    expect(taskStage(t({ dispatch_status: "weird" }))).toBeNull()
  })

  test("headless run: claimed → dispatch until the runner reports start (run id), then builder", () => {
    const claimed = t({ dispatch_status: "running", dispatch_owner: "zettlab" })
    expect(taskStage(claimed)).toBe("dispatch")
    expect(taskStage(t({ dispatch_status: "running", dispatch_owner: "zettlab", dispatch_run_id: "run_abc" }))).toBe("builder")
  })

  test("live run is its own runner: builder at once", () => {
    expect(taskStage(t({ dispatch_status: "running", dispatch_owner: "companion:mac" }))).toBe("builder")
  })

  test("PR open → shepherd; PR merged (done) → merged; completed without a PR → merged", () => {
    expect(taskStage(t({ dispatch_status: "completed", dispatch_pr_url: PR }))).toBe("shepherd")
    expect(taskStage(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }))).toBe("merged")
    expect(taskStage(t({ dispatch_status: "completed" }))).toBe("merged")
  })
})

describe("stageFields", () => {
  test("requeued to a new PR: the old PR's park and review rows don't carry over", () => {
    const OLD = "https://github.com/jaubut/dash/pull/41"
    const rows = ledger(act("pr:review", { verdict: "CHANGES", url: OLD }), act("pr:needs-human", { reason: "auth change", url: OLD }))
    const f = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR }), rows, NOW)
    expect(f.shepherd).toMatchObject({ parked: false, review: "pending" })
  })
  test("merged PR: prNumber + mergedAt from the outcome:merged row", () => {
    const f = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), [act("outcome:merged", {}, "2026-10-16 13:30:00")], NOW)
    expect(f).toEqual({ stage: "merged", prNumber: 42, mergedAt: Date.parse("2026-10-16T13:30:00Z") })
  })

  test("merged PR without a ledger row (manual merge): mergedAt falls back to updated_at", () => {
    expect(stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), [], NOW).mergedAt).toBe(Date.parse("2026-10-16T11:00:00Z"))
  })

  test("done=1 PR still parked, no outcome:merged: shepherd + parked, no mergedAt", () => {
    const f = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), ledger(act("pr:needs-human", { reason: "auth change" })), NOW)
    expect(f).toEqual({ stage: "shepherd", prNumber: 42, shepherd: { ci: "pending", review: "pending", parked: true, parkedReason: "auth change" } })
  })

  test("done=1 with an outcome:merged row is merged even after a park", () => {
    const rows = ledger(act("pr:needs-human", { reason: "x" }), act("outcome:merged", {}, "2026-10-16 14:00:00"))
    expect(stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), rows, NOW)).toMatchObject({ stage: "merged", mergedAt: Date.parse("2026-10-16T14:00:00Z") })
  })

  test("completed without a PR: merged, no prNumber, no mergedAt, no shepherd", () => {
    expect(stageFields(t({ dispatch_status: "completed" }), [], NOW)).toEqual({ stage: "merged" })
  })

  test("only stage=shepherd carries shepherd", () => {
    expect(stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR }), [], NOW).shepherd).toEqual({ ci: "pending", review: "pending", parked: false })
    expect(stageFields(t({ dispatch_status: "running", dispatch_run_id: "r" }), [], NOW).shepherd).toBeUndefined()
  })
})

describe("shepherdOf", () => {
  test("no ledger yet: pending / pending, not parked", () => {
    expect(shepherdOf([], NOW)).toEqual({ ci: "pending", review: "pending", parked: false })
  })

  test("parked sensitive PR: reason without the cascade brief", () => {
    const s = shepherdOf(ledger(
      act("pr:local-gates", { tests: "pass", build: "pass" }),
      act("pr:review", { verdict: "APPROVE" }),
      act("pr:needs-human", { reason: "touches src/lib/auth — needs your review · Opus: cookie flag dropped" }),
    ), NOW)
    expect(s).toEqual({ ci: "passing", review: "approved", parked: true, parkedReason: "touches src/lib/auth — needs your review" })
  })

  test("an unpark or Jeremie's approval after the park lifts it", () => {
    expect(shepherdOf(ledger(act("pr:needs-human", { reason: "x" }), act("pr:unpark")), NOW).parked).toBe(false)
    const approved = shepherdOf(ledger(act("pr:needs-human", { reason: "x" }), act("pr:approved-merge")), NOW)
    expect(approved).toMatchObject({ parked: false, review: "approved" })
    expect(approved.parkedReason).toBeUndefined()
  })

  test("an approval older than 7 days lifts nothing: parked again, review not approved", () => {
    const old = new Date(NOW - 8 * DAY).toISOString()
    const rows = ledger(act("pr:needs-human", { reason: "touches auth" }), act("pr:approved-merge", { approvedAt: old }))
    expect(shepherdOf(rows, NOW)).toEqual({ ci: "pending", review: "pending", parked: true, parkedReason: "touches auth" })
    expect(shepherdOf(rows, NOW - 2 * DAY)).toMatchObject({ parked: false, review: "approved" })
    const done = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), rows, NOW)
    expect(done).toMatchObject({ stage: "shepherd", shepherd: { parked: true } })
    expect(done.mergedAt).toBeUndefined()
  })

  test("ci: newest local gates win; a fail anywhere is failing; nothing run is none", () => {
    expect(shepherdOf(ledger(act("pr:local-gates", { tests: "pass", build: "pass" }), act("pr:local-gates", { tests: "fail", build: "pass" })), NOW).ci).toBe("failing")
    expect(shepherdOf(ledger(act("pr:local-gates", { tests: "none", build: "none" })), NOW).ci).toBe("none")
    expect(shepherdOf(ledger(act("pr:local-gates", { tests: "none", build: "pass" })), NOW).ci).toBe("passing")
  })

  test("review: CHANGES → changes; UNVERIFIED → none; newest wins", () => {
    expect(shepherdOf(ledger(act("pr:review", { verdict: "APPROVE" }), act("pr:review", { verdict: "CHANGES" })), NOW).review).toBe("changes")
    expect(shepherdOf(ledger(act("pr:review", { verdict: "UNVERIFIED" })), NOW).review).toBe("none")
  })

  test("review reads pr:flow-round rows (#399): verdict, findings ⇒ changes, newest wins, legacy empty round pending", () => {
    expect(shepherdOf(ledger(act("pr:flow-round", { verdict: "APPROVE", findings: [] })), NOW).review).toBe("approved")
    expect(shepherdOf(ledger(act("pr:flow-round", { findings: ["still broken"] })), NOW).review).toBe("changes")
    expect(shepherdOf(ledger(act("pr:review", { verdict: "APPROVE" }), act("pr:flow-round", { verdict: "CHANGES", findings: [] })), NOW).review).toBe("changes")
    expect(shepherdOf(ledger(act("pr:flow-round", { findings: ["x"] }), act("pr:review", { verdict: "APPROVE" })), NOW).review).toBe("approved")
    expect(shepherdOf(ledger(act("pr:flow-round", { findings: [] })), NOW).review).toBe("pending")
  })
})

describe("listPrLedger: pr:flow-round rows keyed by PR url", () => {
  test("a weft round (target_kind pr, target_id url) lands on the task carrying that PR, ordered by id", async () => {
    const id = "9".repeat(32)
    const task = t({ id, dispatch_status: "completed", dispatch_pr_url: PR })
    const gates = act("pr:local-gates", { tests: "pass", build: "pass" }, "2026-10-16 12:00:00", id)
    const round = act("pr:flow-round", { url: PR, head: "abc1234", round: 2, verdict: "APPROVE", findings: [] }, "2026-10-16 12:05:00", PR)
    const other = act("pr:flow-round", { url: "https://github.com/jaubut/dash/pull/99", findings: ["x"] }, "2026-10-16 12:06:00", "https://github.com/jaubut/dash/pull/99")
    const query: QueryFn = async (sql, args) => {
      if (!sql.includes("FROM agent_activity")) return []
      if (sql.includes("target_kind = 'task'")) return [gates].filter((r) => args.includes(String(r.target_id)))
      return [other, round].filter((r) => args.includes(JSON.parse(String(r.meta)).url))
    }
    const ledgerRows = (await listPrLedger(query, [task])).get(id) ?? []
    expect(ledgerRows.map((r) => r.action)).toEqual(["pr:flow-round", "pr:local-gates"])
    expect(stageFields(task, ledgerRows, NOW).shepherd).toEqual({ ci: "passing", review: "approved", parked: false })
  })

  test("a parked done=1 PR still reads its rounds; a merged done=1 PR does not", async () => {
    const parkedId = "b".repeat(32)
    const mergedId = "c".repeat(32)
    const parkedUrl = "https://github.com/jaubut/dash/pull/50"
    const mergedUrl = "https://github.com/jaubut/dash/pull/51"
    const parked = t({ id: parkedId, dispatch_status: "completed", dispatch_pr_url: parkedUrl, done: 1 })
    const merged = t({ id: mergedId, dispatch_status: "completed", dispatch_pr_url: mergedUrl, done: 1 })
    const park = act("pr:needs-human", { reason: "auth", url: parkedUrl }, "2026-10-16 12:00:00", parkedId)
    const oldPark = act("pr:needs-human", { reason: "old", url: mergedUrl }, "2026-10-16 12:00:00", mergedId)
    const outcome = act("outcome:merged", {}, "2026-10-16 12:01:00", mergedId)
    const parkedRound = act("pr:flow-round", { url: parkedUrl, verdict: "CHANGES", findings: [] }, "2026-10-16 12:02:00", parkedUrl)
    const mergedRound = act("pr:flow-round", { url: mergedUrl, verdict: "APPROVE", findings: [] }, "2026-10-16 12:03:00", mergedUrl)
    let roundArgs: unknown[] = []
    const query: QueryFn = async (sql, args) => {
      if (sql.includes("target_kind = 'task'")) return [outcome, oldPark, park].filter((r) => args.includes(String(r.target_id)))
      if (sql.includes("FROM agent_activity")) {
        roundArgs = args
        return [mergedRound, parkedRound].filter((r) => args.includes(JSON.parse(String(r.meta)).url))
      }
      return []
    }
    const out = await listPrLedger(query, [parked, merged])
    expect(roundArgs).toContain(parkedUrl)
    expect(roundArgs).not.toContain(mergedUrl)
    expect(out.get(parkedId)?.map((r) => r.action)).toEqual(["pr:flow-round", "pr:needs-human"])
    expect(out.get(mergedId)?.some((r) => r.action === "pr:flow-round")).toBe(false)
    expect(stageFields(parked, out.get(parkedId) ?? [], NOW)).toMatchObject({ stage: "shepherd", shepherd: { review: "changes" } })
    expect(stageFields(merged, out.get(mergedId) ?? [], NOW).stage).toBe("merged")
  })
})

describe("poller: stage fields on the wire and counts", () => {
  const ids = { merged: "1".repeat(32), shep: "2".repeat(32), dispatch: "3".repeat(32), failed: "4".repeat(32), noPr: "5".repeat(32), parkedDone: "6".repeat(32) }
  const tasks: Row[] = [
    row({ id: ids.merged, dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }),
    row({ id: ids.shep, dispatch_status: "completed", dispatch_pr_url: "https://github.com/jaubut/dash/pull/43" }),
    row({ id: ids.dispatch, dispatch_status: "running", dispatch_owner: "zettlab" }),
    row({ id: ids.failed, dispatch_status: "failed", dispatch_blocker: "boom" }),
    row({ id: ids.noPr, dispatch_status: "completed", done: 1 }),
    row({ id: ids.parkedDone, dispatch_status: "completed", dispatch_pr_url: "https://github.com/jaubut/dash/pull/44", done: 1 }),
  ]
  const activity: Row[] = ledger(
    act("outcome:merged", {}, "2026-10-16 17:00:00", ids.merged),
    act("pr:needs-human", { reason: "touches migrations" }, "2026-10-16 17:00:00", ids.shep),
    act("pr:needs-human", { reason: "sensitive" }, "2026-10-16 17:00:00", ids.parkedDone),
  )
  const sqls: { sql: string; args: unknown[] }[] = []
  const query: QueryFn = async (sql, args) => {
    sqls.push({ sql, args })
    if (sql.includes("pragma_table_info")) return [{ name: "dispatch_pr_url" }, { name: "dispatch_result_ref" }]
    if (sql.includes("FROM tasks t")) return tasks
    if (sql.includes("FROM agent_activity")) return activity.filter((r) => args.includes(String(r.target_id)))
    return []
  }
  const store = new Map<string, { phase: string; updatedAt: string; key: string }>()
  const mirror: Mirror = {
    seenKey, lastSeen: (id) => store.get(id) ?? null,
    markSeen: (d) => { store.set(d.id, { phase: phaseOf(d), updatedAt: d.updatedAtRaw, key: seenKey(d) }) },
    seenCount: () => store.size, pruneSeen: () => 0,
  }

  test("GET-path DTOs carry stage / shepherd / mergedAt / prNumber; counts gain failed + mergedToday", async () => {
    const w = createDispatchWiring({
      query, broadcast: () => {}, appendTurn: () => ({ id: "0", threadId: "general", role: "orchestrator", text: "", taskId: null, createdAt: 0 }),
      push: () => {}, pushEnabled: () => false, linkedNotes: () => new Map(), getChannel: () => null,
      localQueue: () => ({ cap: 3, live: 0, queued: 0 }), mirror, generalChannel: "general", now: () => NOW, log: () => {},
    })
    expect(await w.poll()).toBe(true)
    const byId = new Map(w.tasksFor("general").map((d) => [d.taskId, d]))
    expect(byId.get(ids.merged)).toMatchObject({ stage: "merged", prNumber: 42, mergedAt: Date.parse("2026-10-16T17:00:00Z") })
    expect(byId.get(ids.shep)).toMatchObject({ stage: "shepherd", prNumber: 43, shepherd: { ci: "pending", review: "pending", parked: true, parkedReason: "touches migrations" } })
    expect(byId.get(ids.dispatch)).toMatchObject({ stage: "dispatch", dispatchStatus: "running" })
    expect(byId.get(ids.failed)?.stage).toBe("failed")
    expect(byId.get(ids.noPr)?.stage).toBe("merged")
    expect(byId.get(ids.noPr)?.mergedAt).toBeUndefined()
    // done=1 but parked without outcome:merged: shepherd, and not one of today's merges.
    expect(byId.get(ids.parkedDone)).toMatchObject({ stage: "shepherd", prNumber: 44, shepherd: { parked: true, parkedReason: "sensitive" } })
    expect(byId.get(ids.parkedDone)?.mergedAt).toBeUndefined()
    expect(w.queueSummary().dispatch).toEqual({ queued: 0, running: 1, blocked: 0, pr: 1, failed: 1, mergedToday: 1 })
    // Only PR tasks are looked up in the ledger, by parameter.
    const ledgerSql = sqls.find((q) => q.sql.includes("FROM agent_activity"))!
    expect(ledgerSql.args).toContain(ids.merged)
    expect(ledgerSql.args).not.toContain(ids.dispatch)
  })

  test("a failed ledger read backs off without failing polls, then recovers", async () => {
    let clock = NOW
    let ledgerDown = true
    let ledgerReads = 0
    const broken: QueryFn = async (sql, args) => {
      if (sql.includes("FROM agent_activity")) {
        ledgerReads++
        if (ledgerDown) throw new Error("down")
      }
      return query(sql, args)
    }
    const logs: string[] = []
    const w = createDispatchWiring({
      query: broken, broadcast: () => {}, appendTurn: () => ({ id: "0", threadId: "general", role: "orchestrator", text: "", taskId: null, createdAt: 0 }),
      push: () => {}, pushEnabled: () => false, linkedNotes: () => new Map(), getChannel: () => null,
      localQueue: () => ({ cap: 3, live: 0, queued: 0 }), mirror, generalChannel: "general", now: () => clock, log: (m) => logs.push(m),
    })
    expect(await w.poll()).toBe(true)
    expect(ledgerReads).toBe(1)
    expect(w.tasksFor("general").find((d) => d.taskId === ids.shep)?.shepherd).toEqual({ ci: "pending", review: "pending", parked: false })
    expect(logs.some((l) => l.includes("ledger read failed") && l.includes("retry in 40s"))).toBe(true)

    clock += 20_000
    expect(await w.poll()).toBe(true)
    expect(ledgerReads).toBe(1)
    ledgerDown = false
    clock += 20_000
    expect(await w.poll()).toBe(true)
    expect(ledgerReads).toBe(3)
    expect(logs.filter((l) => l.includes("ledger read recovered"))).toHaveLength(1)
  })

  test("dispatch → builder (runId set, same status / updated_at) sends an orchestrator_task frame", async () => {
    const id = "7".repeat(32)
    const live: Row[] = [row({ id, dispatch_status: "running", dispatch_owner: "zettlab" })]
    const q: QueryFn = async (sql, args) => (sql.includes("FROM tasks t") ? live : query(sql, args))
    const frames: { type: string; task?: { taskId: string; stage?: string | null } }[] = []
    const w = createDispatchWiring({
      query: q, broadcast: (f) => frames.push(f as (typeof frames)[number]), appendTurn: () => ({ id: "0", threadId: "general", role: "orchestrator", text: "", taskId: null, createdAt: 0 }),
      push: () => {}, pushEnabled: () => false, linkedNotes: () => new Map(), getChannel: () => null,
      localQueue: () => ({ cap: 3, live: 0, queued: 0 }), mirror, generalChannel: "general", now: () => NOW, log: () => {},
    })
    await w.poll()
    expect(frames.filter((f) => f.type === "orchestrator_task").map((f) => f.task?.stage)).toContain("dispatch")
    frames.length = 0
    live[0] = { ...live[0], dispatch_run_id: "run_1" }
    await w.poll()
    expect(frames.filter((f) => f.type === "orchestrator_task" && f.task?.taskId === id).map((f) => f.task?.stage)).toEqual(["builder"])
  })
})

describe("ledger-only changes (Codex review on #169)", () => {
  test("done=1 parked PR approved while CI fails stays in shepherd until outcome:merged", () => {
    const rows = ledger(
      act("pr:local-gates", { tests: "fail", build: "pass" }),
      act("pr:needs-human", { reason: "touches auth" }),
      act("pr:approved-merge", { approvedAt: new Date(NOW - DAY).toISOString() }),
    )
    const f = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), rows, NOW)
    expect(f).toEqual({ stage: "shepherd", prNumber: 42, shepherd: { ci: "failing", review: "approved", parked: false } })
    expect(f.mergedAt).toBeUndefined()
    const unparked = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), ledger(act("pr:needs-human", { reason: "x" }), act("pr:unpark")), NOW)
    expect(unparked.stage).toBe("shepherd")
    const merged = stageFields(t({ dispatch_status: "completed", dispatch_pr_url: PR, done: 1 }), [act("outcome:merged", {}, "2026-10-16 17:00:00"), ...rows], NOW)
    expect(merged).toMatchObject({ stage: "merged", mergedAt: Date.parse("2026-10-16T17:00:00Z") })
  })

  test("a ledger-only change (park, then its approval) re-sends the task frame; no turn, nothing when unchanged", async () => {
    const id = "8".repeat(32)
    const tasks: Row[] = [row({ id, dispatch_status: "completed", dispatch_pr_url: PR })]
    let activity: Row[] = []
    const q: QueryFn = async (sql) => {
      if (sql.includes("pragma_table_info")) return [{ name: "dispatch_pr_url" }]
      if (sql.includes("FROM tasks t")) return tasks
      if (sql.includes("FROM agent_activity")) return activity
      return []
    }
    const store = new Map<string, { phase: string; updatedAt: string; key: string }>()
    const mirror: Mirror = {
      seenKey, lastSeen: (k) => store.get(k) ?? null,
      markSeen: (d) => { store.set(d.id, { phase: phaseOf(d), updatedAt: d.updatedAtRaw, key: seenKey(d) }) },
      seenCount: () => store.size, pruneSeen: () => 0,
    }
    const frames: { type: string; task?: { taskId: string; shepherd?: { parked: boolean; review: string } } }[] = []
    let turns = 0
    let clock = NOW
    const w = createDispatchWiring({
      query: q, broadcast: (f) => frames.push(f as (typeof frames)[number]),
      appendTurn: () => { turns++; return { id: "0", threadId: "general", role: "orchestrator", text: "", taskId: null, createdAt: 0 } },
      push: () => {}, pushEnabled: () => false, linkedNotes: () => new Map(), getChannel: () => null,
      localQueue: () => ({ cap: 3, live: 0, queued: 0 }), mirror, generalChannel: "general", now: () => clock, log: () => {},
    })
    const taskFrames = () => frames.filter((f) => f.type === "orchestrator_task" && f.task?.taskId === id)
    await w.poll()
    frames.length = 0
    turns = 0

    activity = [act("pr:needs-human", { reason: "touches auth" }, "2026-10-16 12:00:00", id)]
    await w.poll()
    expect(taskFrames().map((f) => f.task?.shepherd?.parked)).toEqual([true])
    expect(turns).toBe(0)

    frames.length = 0
    await w.poll()
    expect(taskFrames()).toEqual([])

    activity = [act("pr:approved-merge", { approvedAt: new Date(NOW).toISOString() }, "2026-10-16 13:00:00", id), ...activity]
    await w.poll()
    expect(taskFrames().map((f) => f.task?.shepherd)).toEqual([expect.objectContaining({ parked: false, review: "approved" })])

    // The approval expiring (no new row) parks it again: the frame follows.
    frames.length = 0
    clock = NOW + 8 * DAY
    await w.poll()
    expect(taskFrames().map((f) => f.task?.shepherd)).toEqual([expect.objectContaining({ parked: true, review: "pending" })])
    expect(turns).toBe(0)
  })
})

import {
  dashboardListActivity,
  dashboardListActivityByTargets,
} from "./dashboard-activity"
import { DashboardUnreachable, dashboardJson } from "./dashboard-client"
import { type DashboardTask, dashboardListAllTasks } from "./dashboard-reads"
import { MINE, normDate } from "./my-tasks"
import { dashboardTaskToRaw, rowVersion } from "./tasks-agent-row"
import type { DueChange, ScopeTask } from "./tasks-agent-rules"

// Dashboard HTTP adapters for tasks-agent (S6 Path A, PR #539):
//   GET  /api/tasks                     → listScope, readTask, readTasks, merge open-subtask check
//   PUT  /api/task/:id                  → CAS update (expected_row_version, require_assignees, 409)
//   POST /api/task/:id/subtasks         → atomic subtask insert (expected_parent_version, 409)
//   GET  /api/agent-activity            → dueHistory, buildDigest, undoneIds
//   GET  /api/agent-activity/max-id     → maxActivityId (via dashboard-activity.ts)
//   POST /api/agent-activity/:id/undo   → undoActivity (via dashboard-activity.ts)

const SELF_SLUGS = new Set(["companion", "human", "human:jeremie"])
const DIGEST_ACTIONS = new Set([
  "status_changed",
  "due_changed",
  "assignee_changed",
  "subtask_created",
  "closed-as-duplicate",
  "auto_closed",
  "text_changed",
])
const PM_SLUGS = new Set(["pm", "pm-nightly", "project-manager"])
const SCOPE_LIMIT = 2000
const DIGEST_LIMIT = 100
const DIGEST_FIRST_OPEN_HOURS = 24

const isMine = (a: string | null): boolean => !!a && MINE.includes(a)
const optStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : null)

function normId(id: string): string {
  return id.replace(/-/g, "").toLowerCase()
}

function sqliteToIso(ts: string): string | null {
  const s = ts.trim()
  if (!s) return null
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(" ", "T") : `${s.replace(" ", "T")}Z`)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

export async function dashboardHasOpenSubtasks(parentId: string): Promise<boolean> {
  const tasks = await dashboardListAllTasks()
  const needle = normId(parentId)
  return tasks.some((t) => !t.done && !!t.parentId && (t.parentId === parentId || normId(t.parentId) === needle))
}

export async function dashboardListScope(): Promise<ScopeTask[]> {
  const tasks = await dashboardListAllTasks()
  return tasks
    .filter((t) => !t.done && (!t.assignee || MINE.includes(t.assignee)))
    .sort((a, b) => (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : a.position - b.position))
    .slice(0, SCOPE_LIMIT)
    .map((t): ScopeTask => {
      const raw = dashboardTaskToRaw(t)
      return {
        id: t.id,
        noteId: t.noteId,
        parentId: t.parentId,
        text: t.text,
        description: t.description,
        due: t.dueDate,
        position: t.position,
        assignee: t.assignee,
        mine: isMine(t.assignee),
        version: raw.serverVersion ?? rowVersion(raw.raw),
        project: t.noteTitle ?? (t.noteId || "No project"),
        folder: t.noteFolder,
      }
    })
}

export async function dashboardDueHistory(ids: string[]): Promise<DueChange[]> {
  if (!ids.length) return []
  const rows = await dashboardListActivityByTargets(ids, {
    target_kind: "task",
    action: "due_changed",
    order: "asc",
  })
  const out: DueChange[] = []
  for (const r of rows) {
    if (r.meta.proposal !== undefined) continue
    if (Object.prototype.hasOwnProperty.call(r.meta, "from")) {
      out.push({
        taskId: r.target_id,
        from: r.meta.from === null ? null : normDate(r.meta.from),
        to: r.meta.to === null || r.meta.to === undefined ? null : normDate(r.meta.to),
      })
      continue
    }
    const m = /due (\S+) → (\S+?):?(?:\s|$)/.exec(r.summary)
    if (m) out.push({ taskId: r.target_id, from: normDate(m[1]), to: normDate(m[2]) })
  }
  return out
}

export interface DashboardDigestItem {
  activityId: number
  at: string | null
  agent: string
  action: string
  taskId: string
  taskText: string
  project: string
  summary: string
  from: unknown
  to: unknown
  undoable: boolean
  undone: boolean
}

export async function dashboardBuildDigest(
  sinceId: number | null,
  nowMs: number,
  isUndoable: (action: string, meta: Record<string, unknown> | null) => boolean,
): Promise<{ since: { activityId: number | null; at: string | null }; items: DashboardDigestItem[] }> {
  const sinceIso = sinceId === null ? new Date(nowMs - DIGEST_FIRST_OPEN_HOURS * 3_600_000).toISOString() : undefined
  const [acts, tasks] = await Promise.all([
    dashboardListActivity({
      target_kind: "task",
      after_id: sinceId ?? 0,
      ...(sinceIso ? { since: sinceIso } : {}),
      order: "desc",
      limit: 500,
    }),
    dashboardListAllTasks(),
  ])
  const taskByExact = new Map<string, DashboardTask>()
  const taskByNorm = new Map<string, DashboardTask>()
  for (const t of tasks) {
    taskByExact.set(t.id, t)
    taskByNorm.set(normId(t.id), t)
  }

  const kept: DashboardDigestItem[] = []
  for (const a of acts) {
    if (kept.length >= DIGEST_LIMIT) break
    if (SELF_SLUGS.has(a.agent_slug)) continue
    if (!DIGEST_ACTIONS.has(a.action) && !PM_SLUGS.has(a.agent_slug)) continue
    if (a.meta.by === "jeremie") continue
    const task = taskByExact.get(a.target_id) ?? taskByNorm.get(normId(a.target_id))
    if (!task) continue
    if (!isMine(task.assignee) && a.action !== "assignee_changed") continue
    if (a.action === "assignee_changed" && !isMine(task.assignee) && !isMine(optStr(a.meta.from)) && !isMine(optStr(a.meta.to))) {
      continue
    }
    kept.push({
      activityId: a.id,
      at: sqliteToIso(a.ts),
      agent: a.agent_slug,
      action: a.action,
      taskId: a.target_id,
      taskText: task.text,
      project: task.noteTitle ?? "",
      summary: a.summary,
      from: a.meta.from ?? null,
      to: a.meta.to ?? null,
      undoable: isUndoable(a.action, a.meta),
      undone: false,
    })
  }

  const undoRows = await dashboardListActivityByTargets(
    [...new Set(kept.map((k) => k.taskId))],
    { agent: "tasks-agent", action: "undo", target_kind: "task" },
  )
  const undone = new Set<number>()
  for (const r of undoRows) {
    const u = Number(r.meta.undoes)
    if (Number.isInteger(u)) undone.add(u)
  }
  for (const k of kept) {
    if (undone.has(k.activityId)) {
      k.undone = true
      k.undoable = false
    }
  }
  return { since: { activityId: sinceId, at: sinceId === null ? sinceIso ?? null : null }, items: kept }
}

/** PUT /api/task/:id with expected_row_version + optional require_assignees (409 CAS). */
export async function dashboardUpdateTaskCas(
  id: string,
  body: {
    text?: string
    description?: string
    done?: boolean
    due_date?: string | null
    assignee?: string | null
    expected_row_version?: string
    require_assignees?: string[]
    agent_slug?: string
    meta?: Record<string, unknown>
  },
): Promise<{ ok: true; row_version: string } | { ok: false; status: number; error: string }> {
  const res = await dashboardJson("PUT", `/api/task/${encodeURIComponent(id)}`, body)
  if (res.status === 200 && res.json?.ok === true) {
    return { ok: true, row_version: typeof res.json.row_version === "string" ? res.json.row_version : "" }
  }
  if (res.status === 404) return { ok: false, status: 409, error: "changed_since" }
  if (res.status === 409 || res.status === 400) {
    const err = typeof res.json?.error === "string" && res.json.error ? res.json.error : "changed_since"
    return { ok: false, status: res.status, error: err === "stale" ? "changed_since" : err }
  }
  throw new DashboardUnreachable(res.status, `put task/:id http ${res.status}`)
}

/** POST /api/task/:id/subtasks with expected_parent_version (409 draft_stale / changed_since). */
export async function dashboardCreateSubtasksCas(
  parentId: string,
  body: { expected_parent_version: string; subtasks: string[]; agent_slug: string; meta?: Record<string, unknown> },
): Promise<string[] | null> {
  const res = await dashboardJson("POST", `/api/task/${encodeURIComponent(parentId)}/subtasks`, body)
  if ((res.status === 201 || res.status === 200) && res.json?.ok === true && Array.isArray(res.json.subtask_ids)) {
    return (res.json.subtask_ids as unknown[]).map(String)
  }
  if (res.status === 404 || res.status === 409) return null
  throw new DashboardUnreachable(res.status, `post task/:id/subtasks http ${res.status}`)
}

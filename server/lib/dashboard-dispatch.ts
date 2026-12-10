import {
  activityToRow,
  dashboardListActivity,
  dashboardListActivityByTargets,
} from "./dashboard-activity"
import { DashboardUnreachable, dashboardJson } from "./dashboard-client"
import { dashboardGetNote, dashboardListAllTasks, dashboardListNotes, dashboardListNotesFull } from "./dashboard-reads"
import { mapLimit } from "./map-limit"
import type { Row } from "./tls-sqld"

// Typed HTTP client + domain adapters for tls-dashboard-v2's `/api/dispatch/*`
// and `/api/tasks/:id/stamps` endpoints (PR #539). Used when COMPANION_DB_BACKEND=dashboard.

export interface DashboardDispatchRow extends Row {
  id: string
  note_id: string
  text: string
  description: string
  assignee: string
  done: number
  position: number
  due_date: string
  origin: string
  dispatch_status: string | null
  dispatch_run_id: string | null
  dispatch_started_at: string | null
  dispatch_completed_at: string | null
  dispatch_blocker: string | null
  dispatch_owner: string | null
  dispatch_result_ref: string | null
  dispatch_pr_url: string | null
  requires_host: string | null
  note_title: string | null
  note_ref: string | null
  created_at: string
  updated_at: string
}

export interface TaskStampRow {
  id: number
  task_id: string
  kind: string
  pr_url: string | null
  head_sha: string | null
  stamped_by: string
  stamped_at: string
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "")
const optStr = (v: unknown): string | null => {
  const s = str(v)
  return s ? s : null
}
const sortTs = (v: string | null | undefined): string => (v ?? "").replace("T", " ").slice(0, 19)

export function toDispatchRow(raw: unknown): DashboardDispatchRow | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id) return null
  return {
    id: raw.id,
    note_id: str(raw.note_id),
    text: str(raw.text),
    description: str(raw.description),
    assignee: str(raw.assignee),
    done: raw.done === true || Number(raw.done ?? 0) === 1 ? 1 : 0,
    position: Number(raw.position ?? 0) || 0,
    due_date: str(raw.due_date),
    origin: str(raw.origin || "unknown"),
    dispatch_status: optStr(raw.dispatch_status),
    dispatch_run_id: optStr(raw.dispatch_run_id),
    dispatch_started_at: optStr(raw.dispatch_started_at),
    dispatch_completed_at: optStr(raw.dispatch_completed_at),
    dispatch_blocker: optStr(raw.dispatch_blocker),
    dispatch_owner: optStr(raw.dispatch_owner),
    dispatch_result_ref: optStr(raw.dispatch_result_ref),
    dispatch_pr_url: optStr(raw.dispatch_pr_url),
    requires_host: optStr(raw.requires_host),
    note_title: optStr(raw.note_title),
    note_ref: optStr(raw.note_ref),
    created_at: str(raw.created_at),
    updated_at: str(raw.updated_at),
  }
}

/** Exact mirror of server/db/access/work-dispatch-transitions.ts isOwnable & worker-pr-link.ts OWNABLE. */
export function isOwnableDispatchRow(t: DashboardDispatchRow): boolean {
  if (t.done !== 0 || t.assignee !== "handoff" || t.dispatch_pr_url) return false
  return (!t.dispatch_status && !t.dispatch_owner) || Boolean(t.dispatch_owner?.startsWith("companion:worker:"))
}

/** GET /api/dispatch/tasks?window_days=&limit=&status=&assignee= */
export async function dashboardListDispatchTasks(
  opts: { windowDays?: number; limit?: number; statuses?: readonly string[]; assignee?: string } = {},
): Promise<DashboardDispatchRow[]> {
  const p = new URLSearchParams()
  if (opts.windowDays !== undefined) p.set("window_days", String(opts.windowDays))
  if (opts.limit !== undefined) p.set("limit", String(opts.limit))
  if (opts.statuses?.length) p.set("status", opts.statuses.join(","))
  if (opts.assignee) p.set("assignee", opts.assignee)
  const qs = p.toString()
  const res = await dashboardJson("GET", `/api/dispatch/tasks${qs ? `?${qs}` : ""}`, undefined, 20_000)
  if (res.status !== 200 || !Array.isArray(res.json?.tasks)) {
    throw new DashboardUnreachable(res.status, `dispatch/tasks http ${res.status}`)
  }
  return (res.json!.tasks as unknown[]).map(toDispatchRow).filter((r): r is DashboardDispatchRow => r !== null)
}

/** GET /api/dispatch/tasks/:id (exact id or unique 8-char prefix; 404 / 409 ambiguous_prefix -> null). */
export async function dashboardGetDispatchTask(idOrPrefix: string): Promise<DashboardDispatchRow | null> {
  const res = await dashboardJson("GET", `/api/dispatch/tasks/${encodeURIComponent(idOrPrefix)}`)
  if (res.status === 404 || res.status === 409) return null
  if (res.status !== 200 || !res.json?.task) {
    throw new DashboardUnreachable(res.status, `dispatch/tasks/:id http ${res.status}`)
  }
  return toDispatchRow(res.json.task)
}

/** GET /api/dispatch/tasks/by-pr?url=<github_pr_url> */
export async function dashboardGetDispatchTasksByPr(url: string): Promise<DashboardDispatchRow[]> {
  const res = await dashboardJson("GET", `/api/dispatch/tasks/by-pr?url=${encodeURIComponent(url)}`)
  if (res.status !== 200 || !Array.isArray(res.json?.tasks)) {
    throw new DashboardUnreachable(res.status, `dispatch/tasks/by-pr http ${res.status}`)
  }
  return (res.json!.tasks as unknown[]).map(toDispatchRow).filter((r): r is DashboardDispatchRow => r !== null)
}

export interface CreateDispatchTaskPayload {
  id?: string
  note_id: string
  agent: string
  title: string
  description?: string
  origin?: string
  requires_host?: string | null
  status?: "pending" | "queued" | "blocked"
  marker?: string | null
  blocker?: string | null
}

/** POST /api/dispatch/tasks — create or dedup an agent dispatch task. */
export async function dashboardCreateDispatchTask(
  payload: CreateDispatchTaskPayload,
): Promise<{ id: string; inserted: boolean; status: "queued" | "pending"; origin: string; task: DashboardDispatchRow | null }> {
  const res = await dashboardJson("POST", "/api/dispatch/tasks", payload, { origin: payload.origin })
  if ((res.status === 201 || res.status === 200) && res.json?.ok === true) {
    const rawStatus = str(res.json.status)
    return {
      id: str(res.json.id) || (payload.id ?? ""),
      inserted: res.json.inserted === true,
      status: rawStatus === "queued" ? "queued" : "pending",
      origin: str(res.json.origin || "unknown"),
      task: toDispatchRow(res.json.task),
    }
  }
  const err = str(res.json?.error).slice(0, 120)
  throw new DashboardUnreachable(res.status, `post dispatch/tasks http ${res.status}${err ? `: ${err}` : ""}`)
}

export interface CreateHandoffPayload {
  id: string
  note_id: string
  title: string
  description?: string
  origin?: string
  claim?: Record<string, unknown>
}

export type CreateHandoffOutcome =
  | { ok: true; id: string; inserted: boolean; origin: "jeremie" | "unknown" }
  | { ok: false; error: "note_not_found" }

/** POST /api/dispatch/handoffs — idempotent brain handoff task. */
export async function dashboardCreateHandoff(payload: CreateHandoffPayload): Promise<CreateHandoffOutcome> {
  const res = await dashboardJson("POST", "/api/dispatch/handoffs", payload, { origin: payload.origin })
  if (res.status === 404) return { ok: false, error: "note_not_found" }
  if ((res.status === 201 || res.status === 200) && res.json?.ok === true) {
    return {
      ok: true,
      id: str(res.json.id) || payload.id,
      inserted: res.json.inserted === true,
      origin: res.json.origin === "jeremie" ? "jeremie" : "unknown",
    }
  }
  const err = str(res.json?.error).slice(0, 120)
  throw new DashboardUnreachable(res.status, `post dispatch/handoffs http ${res.status}${err ? `: ${err}` : ""}`)
}

export interface ClaimDispatchPayload {
  task_id: string
  owner: string
  run_id?: string | null
  host?: string | null
  client_repo_lock?: string | null
}

export type ClaimDispatchOutcome =
  | { ok: true; claimed: true; task: DashboardDispatchRow }
  | { ok: false; status: number; claimed: false; error: string; task: DashboardDispatchRow | null }

/** POST /api/dispatch/claim — atomic queued -> running CAS. */
export async function dashboardClaimDispatchTask(payload: ClaimDispatchPayload): Promise<ClaimDispatchOutcome> {
  const res = await dashboardJson("POST", "/api/dispatch/claim", payload)
  if (res.status === 200 && res.json?.ok === true && res.json.claimed === true) {
    const task = toDispatchRow(res.json.task)
    if (task) return { ok: true, claimed: true, task }
  }
  if (res.status === 404 || res.status === 409 || res.status === 400) {
    return { ok: false, status: res.status, claimed: false, error: str(res.json?.error) || `http_${res.status}`, task: toDispatchRow(res.json?.task) }
  }
  throw new DashboardUnreachable(res.status, `post dispatch/claim http ${res.status}`)
}

export type TransitionDispatchOutcome =
  | { ok: true; task: DashboardDispatchRow; activity_id: number }
  | { ok: false; status: number; error: string; task: DashboardDispatchRow | null }

/** POST /api/dispatch/tasks/:id/transition — guarded CAS transition + atomic activity log. */
export async function dashboardTransitionDispatchTask(
  id: string,
  body: Record<string, unknown>,
): Promise<TransitionDispatchOutcome> {
  const res = await dashboardJson("POST", `/api/dispatch/tasks/${encodeURIComponent(id)}/transition`, body)
  if (res.status === 200 && res.json?.ok === true) {
    const task = toDispatchRow(res.json.task)
    if (task) return { ok: true, task, activity_id: Number(res.json.activity_id ?? 0) }
  }
  if (res.status >= 400 && res.status < 500) {
    return { ok: false, status: res.status, error: str(res.json?.error) || `http_${res.status}`, task: toDispatchRow(res.json?.task) }
  }
  throw new DashboardUnreachable(res.status, `post dispatch/tasks/:id/transition http ${res.status}`)
}

/** GET /api/tasks/:id/stamps?kind= */
export async function dashboardListTaskStamps(taskId: string, kind?: "release" | "review" | "merge" | "reject"): Promise<TaskStampRow[]> {
  const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ""
  const res = await dashboardJson("GET", `/api/tasks/${encodeURIComponent(taskId)}/stamps${qs}`)
  if (res.status !== 200 || !Array.isArray(res.json?.stamps)) {
    throw new DashboardUnreachable(res.status, `tasks/:id/stamps http ${res.status}`)
  }
  return (res.json!.stamps as unknown[])
    .filter((s): s is Record<string, unknown> => isObj(s))
    .map((s) => ({
      id: Number(s.id ?? 0),
      task_id: str(s.task_id),
      kind: str(s.kind),
      pr_url: optStr(s.pr_url),
      head_sha: optStr(s.head_sha),
      stamped_by: str(s.stamped_by),
      stamped_at: str(s.stamped_at),
    }))
}

/** Active (or all) projects/ notes with their open agent-task count. */
export async function dashboardListProjects(all: boolean): Promise<Array<{ noteId: string; ref: string | null; title: string; openAgentTasks: number; status: string | null }>> {
  const [notes, tasks] = await Promise.all([dashboardListNotes(), dashboardListAllTasks()])
  const openByNote = new Map<string, number>()
  for (const t of tasks) {
    if (!t.done && t.assignee?.startsWith("agent:")) {
      openByNote.set(t.noteId, (openByNote.get(t.noteId) ?? 0) + 1)
    }
  }
  return notes
    .filter((n) => n.folder === "projects" && (all || n.status === "active"))
    .sort((a, b) => {
      if (all) {
        const aAct = a.status === "active" ? 1 : 0
        const bAct = b.status === "active" ? 1 : 0
        if (aAct !== bAct) return bAct - aAct
      }
      return sortTs(b.updated_at).localeCompare(sortTs(a.updated_at))
    })
    .slice(0, all ? 300 : 200)
    .map((n) => ({
      noteId: n.id,
      ref: n.ref_code,
      title: n.title || n.id,
      openAgentTasks: openByNote.get(n.id) ?? 0,
      status: n.status,
    }))
}

/** Result note excerpt for a dispatch task (by dispatch_result_ref, else newest dispatch-result note naming task id). */
export async function dashboardGetTaskResult(
  task: { id: string; resultRef: string | null },
  excerptMax: number,
): Promise<{ ref: string; title: string; excerpt: string } | null> {
  if (task.resultRef) {
    const note = await dashboardGetNote(task.resultRef)
    if (!note) return null
    return { ref: note.ref_code ?? "", title: note.title, excerpt: note.body.slice(0, excerptMax) }
  }
  const needle = `from task \`${task.id}\``
  const notes = await dashboardListNotesFull()
  const hit = notes
    .filter((n) => n.type === "dispatch-result" && n.body.includes(needle))
    .sort((a, b) => sortTs(b.updated_at).localeCompare(sortTs(a.updated_at)))[0]
  return hit ? { ref: hit.ref_code ?? "", title: hit.title, excerpt: hit.body.slice(0, excerptMax) } : null
}

/** Triage PR rows (dashboard HTTP mirror of triage-sources.ts queryPrRows). */
export async function dashboardQueryPrRows(): Promise<{ tasks: Row[]; activity: Row[] }> {
  const [completed, parkedActs] = await Promise.all([
    dashboardListDispatchTasks({ windowDays: 30, limit: 500, statuses: ["completed"] }),
    dashboardListActivity({ target_kind: "task", action: "pr:needs-human", order: "desc", limit: 500 }),
  ])
  const parkedSet = new Set(parkedActs.map((a) => a.target_id).filter(Boolean))
  const byId = new Map<string, DashboardDispatchRow>()
  for (const t of completed) byId.set(t.id, t)
  // Older done=1 parked tasks may be outside the 30-day dispatch window; fetch missing ones directly.
  const missingParked = [...parkedSet].filter((id) => !byId.has(id)).slice(0, 50)
  if (missingParked.length) {
    const fetched = await mapLimit(missingParked, 4, (id) => dashboardGetDispatchTask(id).catch(() => null))
    for (const t of fetched) if (t) byId.set(t.id, t)
  }
  const tasks = [...byId.values()]
    .filter((t) => {
      const isAgentOrHandoff = t.assignee.startsWith("agent:") || t.assignee === "handoff"
      if (!isAgentOrHandoff) return false
      const hasPr = Boolean(t.dispatch_pr_url?.startsWith("https://github.com/"))
      const isParked = parkedSet.has(t.id)
      if (t.done === 0) return (t.dispatch_status === "completed" || t.dispatch_status === "pr") && (hasPr || isParked)
      return t.done === 1 && isParked
    })
    .sort((a, b) => a.done - b.done || sortTs(b.updated_at).localeCompare(sortTs(a.updated_at)))
    .slice(0, 200)
  if (!tasks.length) return { tasks: [], activity: [] }
  const acts = await dashboardListActivityByTargets(
    tasks.map((t) => t.id),
    { target_kind: "task", order: "desc" },
  )
  const activity = acts
    .filter((a) => a.action.startsWith("pr:") || a.action === "outcome:merged" || a.action === "outcome:rejected")
    .map(activityToRow)
  return { tasks, activity }
}

/** Shared transition helper for dispatch-tasks.ts (maps HTTP 200/404/409 to WriteOutcome). */
export async function dashboardTransitionTask<T>(
  id: string,
  body: Record<string, unknown>,
  meta: { host: string; channel: string | null },
  mapRow: (r: DashboardDispatchRow) => T,
): Promise<{ ok: true; task: T } | { ok: false; error: "no_such_task" } | { ok: false; error: "conflict" | "running"; task: T }> {
  const out = await dashboardTransitionDispatchTask(id, {
    ...body,
    meta: { source: "companion", host: meta.host, channel: meta.channel, ...((body.meta as Record<string, unknown>) ?? {}) },
  })
  if (out.ok) return { ok: true, task: mapRow(out.task) }
  if (out.status === 404 || !out.task) return { ok: false, error: "no_such_task" }
  return { ok: false, error: out.error === "running" ? "running" : "conflict", task: mapRow(out.task) }
}

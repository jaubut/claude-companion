import { DashboardUnreachable, dashboardJson, dashboardValue } from "./dashboard-client"
import type { Row } from "./tls-sqld"

// Typed HTTP client for tls-dashboard-v2's `/api/agent-activity*` endpoints (PR #539).
// Used when COMPANION_DB_BACKEND=dashboard. Reuses dashboard-client.ts (X-API-Key,
// explicit User-Agent, redirect: "manual", AbortSignal.timeout, zero secret leakage).

export interface DashboardActivityRow {
  id: number
  agent_slug: string
  action: string
  target_kind: string
  target_id: string
  summary: string
  meta: Record<string, unknown>
  ts: string
}

export interface ActivityQuery {
  agent?: string
  since?: string
  action?: string
  actions?: readonly string[]
  target_kind?: string
  target_id?: string
  target_ids?: readonly string[]
  after_id?: number
  meta_url?: string
  meta_sha?: string
  meta_repo?: string
  order?: "asc" | "desc"
  limit?: number
}

export interface PostActivityInput {
  agent_slug: string
  action: string
  target_kind?: string
  target_id?: string
  summary?: string
  meta?: Record<string, unknown>
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "")

function toActivityRow(raw: unknown): DashboardActivityRow | null {
  if (!isObj(raw)) return null
  const id = Number(raw.id)
  if (!Number.isFinite(id)) return null
  const meta = isObj(raw.meta)
    ? raw.meta
    : typeof raw.meta === "string"
      ? (() => {
          try {
            const p = JSON.parse(raw.meta) as unknown
            return isObj(p) ? p : {}
          } catch {
            return {}
          }
        })()
      : {}
  return {
    id,
    agent_slug: str(raw.agent_slug),
    action: str(raw.action),
    target_kind: str(raw.target_kind),
    target_id: str(raw.target_id),
    summary: str(raw.summary),
    meta,
    ts: str(raw.ts),
  }
}

/** Convert an HTTP ActivityRow (parsed meta object) into the legacy SQLite Row shape (JSON string meta). */
export function activityToRow(r: DashboardActivityRow): Row {
  return {
    id: r.id,
    agent_slug: r.agent_slug,
    action: r.action,
    target_kind: r.target_kind,
    target_id: r.target_id,
    summary: r.summary,
    meta: JSON.stringify(r.meta ?? {}),
    ts: r.ts,
  }
}

function buildQs(q: ActivityQuery): string {
  const p = new URLSearchParams()
  if (q.agent) p.set("agent", q.agent)
  if (q.since) p.set("since", q.since)
  if (q.action) p.set("action", q.action)
  if (q.actions?.length) p.set("actions", q.actions.join(","))
  if (q.target_kind) p.set("target_kind", q.target_kind)
  if (q.target_id) p.set("target_id", q.target_id)
  if (q.target_ids?.length) p.set("target_ids", q.target_ids.join(","))
  if (q.after_id !== undefined) p.set("after_id", String(q.after_id))
  if (q.meta_url) p.set("meta_url", q.meta_url)
  if (q.meta_sha) p.set("meta_sha", q.meta_sha)
  if (q.meta_repo) p.set("meta_repo", q.meta_repo)
  if (q.order) p.set("order", q.order)
  if (q.limit !== undefined) p.set("limit", String(q.limit))
  const s = p.toString()
  return s ? `?${s}` : ""
}

/** GET /api/agent-activity — filtered list of agent activity rows. */
export async function dashboardListActivity(q: ActivityQuery): Promise<DashboardActivityRow[]> {
  const res = await dashboardValue("GET", `/api/agent-activity${buildQs(q)}`, undefined, 20_000)
  if (res.status !== 200 || !Array.isArray(res.value)) {
    throw new DashboardUnreachable(res.status, `agent-activity http ${res.status}`)
  }
  return res.value.map(toActivityRow).filter((r): r is DashboardActivityRow => r !== null)
}

/** Batch target_ids across safe URL chunks, deduplicated by id and sorted according to `order`. */
export async function dashboardListActivityByTargets(
  targetIds: string[],
  q: Omit<ActivityQuery, "target_id" | "target_ids">,
  chunkSize = 40,
): Promise<DashboardActivityRow[]> {
  const unique = [...new Set(targetIds.filter(Boolean))]
  if (!unique.length) return []
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += chunkSize) chunks.push(unique.slice(i, i + chunkSize))
  const pages = await Promise.all(
    chunks.map((ids) => dashboardListActivity({ ...q, target_ids: ids, limit: q.limit ?? 1000 })),
  )
  const seen = new Set<number>()
  const out: DashboardActivityRow[] = []
  for (const page of pages) {
    for (const r of page) {
      if (seen.has(r.id)) continue
      seen.add(r.id)
      out.push(r)
    }
  }
  return q.order === "asc" ? out.sort((a, b) => a.id - b.id) : out.sort((a, b) => b.id - a.id)
}

/** POST /api/agent-activity — append one activity event row. */
export async function dashboardPostActivity(input: PostActivityInput): Promise<{ id: number; ts: string }> {
  const res = await dashboardJson("POST", "/api/agent-activity", {
    agent_slug: input.agent_slug,
    action: input.action,
    target_kind: input.target_kind ?? "",
    target_id: input.target_id ?? "",
    summary: input.summary ?? "",
    meta: input.meta ?? {},
  })
  if ((res.status !== 201 && res.status !== 200) || !res.json || res.json.ok !== true) {
    throw new DashboardUnreachable(res.status, `post agent-activity http ${res.status}`)
  }
  return { id: Number(res.json.id ?? 0), ts: str(res.json.ts) }
}

/** GET /api/agent-activity/max-id — highest activity id cursor (also serves as lightweight liveness probe). */
export async function dashboardMaxActivityId(): Promise<number> {
  const res = await dashboardJson("GET", "/api/agent-activity/max-id")
  if (res.status !== 200 || !res.json) {
    throw new DashboardUnreachable(res.status, `agent-activity max-id http ${res.status}`)
  }
  return Number(res.json.max_id ?? 0) || 0
}

export type DashboardUndoResult =
  | { ok: true; taskId: string; field: "due" | "done" | "assignee" | "created"; restored: unknown; undo_activity_id: number }
  | { ok: false; status: number; error: string }

/** POST /api/agent-activity/:id/undo — atomic server-side undo for tasks-agent mutations. */
export async function dashboardUndoActivity(activityId: number): Promise<DashboardUndoResult> {
  const res = await dashboardJson("POST", `/api/agent-activity/${activityId}/undo`, {})
  if (res.status === 200 && res.json?.ok === true) {
    return {
      ok: true,
      taskId: str(res.json.taskId),
      field: res.json.field as "due" | "done" | "assignee" | "created",
      restored: res.json.restored,
      undo_activity_id: Number(res.json.undo_activity_id ?? 0),
    }
  }
  if (res.status >= 400 && res.status < 500) {
    return { ok: false, status: res.status, error: str(res.json?.error) || `http_${res.status}` }
  }
  throw new DashboardUnreachable(res.status, `undo activity http ${res.status}`)
}

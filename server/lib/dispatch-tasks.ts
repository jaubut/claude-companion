import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import { agentProfilesDir } from "./agents-home"
import { dashboardListActivity } from "./dashboard-activity"
import { DashboardUnreachable, dashboardBase, shouldUseDashboard } from "./dashboard-client"
import * as dashDispatch from "./dashboard-dispatch"
import { dashboardGetNote } from "./dashboard-reads"
import type { Task, TaskStatus } from "./orchestrator-chat"
import type { ExecFn, QueryFn, Row, SqlArg } from "./tls-sqld"

// Notes DB `tasks` as the one work queue (orchestrator-one-queue). P1 = read path:
// the dispatch task model, the shared task DTO (local + notes DB), and the named
// read queries. P2 = the only Companion writes: file (as `pending`: the dashboard
// release stamp queues it — one work stream, docs/one-stream-plan.md), cancel,
// requeue, unblock — each a guarded compare-and-set plus one agent_activity row. Every function takes its QueryFn / ExecFn so tests inject a fake.
// Contract: docs/orchestrator-dispatch-api.md.

export type DispatchStatus = "pending" | "queued" | "running" | "blocked" | "pr" | "completed" | "failed" | "cancelled"
export type TaskSource = "dispatch" | "local" | "proposal"
export type TaskMode = "headless" | "live"

/** One notes DB agent task, as read. `status` is the raw notes DB state (never "pr"). */
export interface DispatchTask {
  id: string
  noteId: string
  title: string
  agent: string | null
  status: DispatchStatus | null
  done: boolean
  blocker: string | null
  owner: string | null
  runId?: string | null
  prUrl: string | null
  resultRef: string | null
  projectTitle: string | null
  projectRef: string | null
  createdAt: number
  updatedAt: number
  /** Notes DB's updated_at text, verbatim — the dedupe key uses it, not the parsed ms. */
  updatedAtRaw: string
}

/** The one task shape on the wire: `orchestrator_task` frames and `/thread` tasks[]; dispatch tasks add the stage fields (lib/dispatch-stage.ts). */
export interface TaskDto extends Partial<import("./dispatch-stage").StageFields> {
  taskId: string
  threadId: string
  prompt: string
  cwd: string
  reasoning: string | null
  status: TaskStatus
  logTail: string | null
  sessionKey: string | null
  tmuxSession: string | null
  createdAt: number
  updatedAt: number
  source: TaskSource
  dispatchStatus: DispatchStatus | null
  agent: string | null
  noteId: string | null
  projectTitle: string | null
  prUrl: string | null
  resultRef: string | null
  blocker: string | null
  done: boolean
  owner: string | null
  mode: TaskMode
  /** Always null (Stage 3b): shipped apps decode both; removed after one iOS release. */
  tmuxSocket?: string | null
  /** Local proposals only: the notes DB id it was filed as (status "filed"). */
  dispatchTaskId?: string | null
  /** Live notes DB tasks (P4): the local 8-char id worker output frames and worker turns are tagged with. */
  localTaskId?: string | null
}

/** Optional notes DB columns (added by P0); absent on an older schema. */
export interface DispatchColumns {
  prUrl: boolean
  resultRef: boolean
  /** tasks.origin (CaMeL): only a trusted origin may insert `queued` past the queue guard. */
  origin?: boolean
  /** tasks.requires_host (any | mac | zettlab): dispatch-run claims only its own host's rows (plan slice G). */
  requiresHost?: boolean
}

const KNOWN: readonly string[] = ["pending", "queued", "running", "blocked", "completed", "failed", "cancelled"]
export const BLOCKER_STATES: readonly DispatchStatus[] = ["blocked", "failed"]

// ── mapping ──────────────────────────────────────────────────────────────────

/** "pr" = completed with a PR URL; everything else is the notes DB state as-is. */
export function effectiveStatus(t: Pick<DispatchTask, "status" | "prUrl">): DispatchStatus | null {
  return t.status === "completed" && t.prUrl ? "pr" : t.status
}

/** Legacy `status` the shipped iOS build understands. */
export function legacyStatus(s: DispatchStatus | null): TaskStatus {
  switch (s) {
    case "running": return "running"
    case "completed":
    case "pr": return "done"
    case "blocked":
    case "failed": return "error"
    case "cancelled": return "cancelled"
    default: return "queued"
  }
}

/**
 * Announce phase: what a turn/push is keyed on. done=1 outranks the dispatch
 * state (merged / accepted), except a cancel, which also sets done=1.
 */
export function phaseOf(t: DispatchTask): string {
  if (t.done && t.status !== "cancelled") return "done"
  return effectiveStatus(t) ?? "none"
}

/** Announce-cursor value: (dispatch_status, updated_at, done, pr_url, run_id, owner). */
export function seenKey(t: DispatchTask): string {
  return JSON.stringify([t.status, t.updatedAtRaw, t.done, t.prUrl, t.runId ?? null, t.owner])
}

/** Notes DB datetime('now') text ("YYYY-MM-DD HH:MM:SS", UTC) or ISO → epoch ms. */
export function parseTs(raw: unknown): number {
  if (typeof raw !== "string" || !raw) return 0
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? raw.replace(" ", "T") + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? "" : "Z") : raw
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null
}

export function fromRow(r: Row): DispatchTask {
  const raw = str(r.dispatch_status)
  const assignee = str(r.assignee) ?? ""
  return {
    id: String(r.id),
    noteId: str(r.note_id) ?? "",
    title: str(r.text) ?? "",
    agent: assignee.startsWith("agent:") ? assignee.slice(6) : assignee || null,
    status: raw && KNOWN.includes(raw) ? (raw as DispatchStatus) : null,
    done: Number(r.done ?? 0) === 1,
    blocker: str(r.dispatch_blocker),
    owner: str(r.dispatch_owner),
    runId: str(r.dispatch_run_id),
    prUrl: str(r.dispatch_pr_url),
    resultRef: str(r.dispatch_result_ref),
    projectTitle: str(r.note_title),
    projectRef: str(r.note_ref),
    createdAt: parseTs(r.created_at),
    updatedAt: parseTs(r.updated_at),
    updatedAtRaw: str(r.updated_at) ?? "",
  }
}

// "PR <url> · <verdict>" — completed rows keep the review verdict in dispatch_blocker.
function prSummary(t: DispatchTask): string | null {
  if (!t.prUrl) return null
  const verdict = t.status === "completed" && t.blocker ? ` · ${t.blocker}` : ""
  return `PR ${t.prUrl}${verdict}`
}

/** The local worker behind a live notes DB row (P4): what iOS needs to open its side chat. */
export interface LiveIdentity {
  localTaskId: string
  sessionKey: string | null
  logTail: string | null
}

export function dispatchToDto(t: DispatchTask, threadId: string, live: LiveIdentity | null = null): TaskDto {
  const ds = effectiveStatus(t)
  const dto = dispatchDto(t, threadId, ds)
  if (!live) return dto
  return {
    ...dto, tmuxSocket: null, sessionKey: live.sessionKey,
    localTaskId: live.localTaskId, logTail: dto.logTail ?? live.logTail,
  }
}

function dispatchDto(t: DispatchTask, threadId: string, ds: DispatchStatus | null): TaskDto {
  return {
    taskId: t.id, threadId, prompt: t.title, cwd: t.projectTitle ?? t.noteId, reasoning: null,
    status: legacyStatus(ds), logTail: prSummary(t), sessionKey: null, tmuxSession: null,
    createdAt: t.createdAt, updatedAt: t.updatedAt || t.createdAt,
    source: "dispatch", dispatchStatus: ds, agent: t.agent, noteId: t.noteId || null,
    projectTitle: t.projectTitle, prUrl: t.prUrl, resultRef: t.resultRef,
    blocker: t.status && BLOCKER_STATES.includes(t.status) ? t.blocker : null,
    done: t.done, owner: t.owner, mode: t.owner?.startsWith("companion:") ? "live" : "headless",
  }
}

/** A local sqlite task (proposal or legacy worker) in the shared DTO. */
export function toTaskDto(t: Task): TaskDto {
  const proposal = t.status === "proposed" || t.status === "rejected" || t.status === "filed"
  const status = t.status
  // Spread first: every field the local frame carried before stays (additive).
  return {
    ...t, status, tmuxSession: null, tmuxSocket: null,
    source: proposal || status === "filed" ? "proposal" : "local", dispatchStatus: null, agent: t.agent ?? null, noteId: t.noteId ?? null,
    projectTitle: null, prUrl: null, resultRef: null, blocker: null, dispatchTaskId: t.dispatchTaskId ?? null,
    done: t.status === "done" || t.status === "cancelled", owner: null, mode: "live",
  }
}

// ── reads ────────────────────────────────────────────────────────────────────

/** Which optional columns exist. Throws TlsSqldUnreachable like any query. */
export async function detectColumns(query: QueryFn): Promise<DispatchColumns> {
  if (shouldUseDashboard(query)) return { prUrl: true, resultRef: true, origin: true, requiresHost: true }
  const rows = await query("SELECT name FROM pragma_table_info('tasks')", [])
  const names = new Set(rows.map((r) => String(r.name)))
  return {
    prUrl: names.has("dispatch_pr_url"), resultRef: names.has("dispatch_result_ref"),
    ...(names.has("origin") ? { origin: true } : {}), ...(names.has("requires_host") ? { requiresHost: true } : {}),
  }
}

// Column list built from a fixed vocabulary only — never from input.
function selectCols(cols: DispatchColumns): string {
  return [
    "t.id, t.note_id, t.text, t.assignee, t.done, t.created_at, t.updated_at",
    "t.dispatch_status, t.dispatch_blocker, t.dispatch_owner, t.dispatch_run_id",
    ...(cols.prUrl ? ["t.dispatch_pr_url"] : []),
    ...(cols.resultRef ? ["t.dispatch_result_ref"] : []),
    "n.title AS note_title, n.ref_code AS note_ref",
  ].join(", ")
}

export const POLL_WINDOW_DAYS = 7
export const POLL_LIMIT = 300

/** Agent and handoff tasks touched in the last 7 days, plus every still-open one. Newest first. */
export async function listDispatchTasks(query: QueryFn, cols: DispatchColumns): Promise<DispatchTask[]> {
  if (shouldUseDashboard(query)) return (await dashDispatch.dashboardListDispatchTasks({ windowDays: POLL_WINDOW_DAYS, limit: POLL_LIMIT })).map(fromRow)
  const rows = await query(
    `SELECT ${selectCols(cols)} FROM tasks t LEFT JOIN notes n ON n.id = t.note_id ` +
      "WHERE (t.assignee LIKE 'agent:%' OR t.assignee = 'handoff') AND t.dispatch_status IS NOT NULL " +
      "AND (t.updated_at >= datetime('now', ?) OR (t.done = 0 AND t.dispatch_status IN ('pending', 'queued', 'running', 'blocked'))) " +
      "ORDER BY t.updated_at DESC LIMIT ?",
    [`-${POLL_WINDOW_DAYS} days`, POLL_LIMIT],
  )
  return rows.map(fromRow)
}

export async function getDispatchTask(
  query: QueryFn, cols: DispatchColumns, id: string,
): Promise<{ task: DispatchTask; description: string } | null> {
  if (shouldUseDashboard(query)) {
    const r = await dashDispatch.dashboardGetDispatchTask(id)
    return r ? { task: fromRow(r), description: r.description } : null
  }
  const rows = await query(
    `SELECT ${selectCols(cols)}, t.description FROM tasks t LEFT JOIN notes n ON n.id = t.note_id WHERE t.id = ?`,
    [id],
  )
  const r = rows[0]
  return r ? { task: fromRow(r), description: str(r.description) ?? "" } : null
}

export interface ActivityItem { action: string; summary: string | null; ts: string }

export async function getTaskActivity(query: QueryFn, id: string): Promise<ActivityItem[]> {
  if (shouldUseDashboard(query)) {
    const rows = await dashboardListActivity({ target_kind: "task", target_id: id, order: "desc", limit: 20 })
    return rows.map((r) => ({ action: r.action, summary: r.summary || null, ts: r.ts }))
  }
  const rows = await query(
    "SELECT action, summary, ts FROM agent_activity WHERE target_kind = 'task' AND target_id = ? ORDER BY ts DESC, id DESC LIMIT 20",
    [id],
  )
  return rows.map((r) => ({ action: String(r.action ?? ""), summary: str(r.summary), ts: String(r.ts ?? "") }))
}

export const RESULT_EXCERPT_MAX = 4000

export interface TaskResult { ref: string; title: string; excerpt: string }

/**
 * The run's result note: by dispatch_result_ref when set, else (pre-P0 rows)
 * the newest dispatch-result note whose banner names this task.
 */
export async function getTaskResult(query: QueryFn, t: DispatchTask): Promise<TaskResult | null> {
  if (shouldUseDashboard(query)) return dashDispatch.dashboardGetTaskResult(t, RESULT_EXCERPT_MAX)
  const rows = t.resultRef
    ? await query("SELECT ref_code, title, body FROM notes WHERE ref_code = ? LIMIT 1", [t.resultRef])
    : await query(
      "SELECT ref_code, title, body FROM notes WHERE type = 'dispatch-result' AND body LIKE ? ORDER BY updated_at DESC LIMIT 1",
      [`%from task \`${t.id}\`%`],
    )
  const r = rows[0]
  if (!r) return null
  return { ref: str(r.ref_code) ?? "", title: str(r.title) ?? "", excerpt: (str(r.body) ?? "").slice(0, RESULT_EXCERPT_MAX) }
}

export interface ProjectRef { noteId: string; ref: string | null; title: string; openAgentTasks: number }

/** Active projects/ notes with their open agent-task count, most recently touched first. */
export async function listProjects(query: QueryFn): Promise<ProjectRef[]> {
  if (shouldUseDashboard(query)) return (await dashDispatch.dashboardListProjects(false)).map(({ status: _s, ...p }) => p)
  const rows = await query(
    "SELECT n.id, n.ref_code, n.title, " +
      "(SELECT COUNT(*) FROM tasks t WHERE t.note_id = n.id AND t.done = 0 AND t.assignee LIKE 'agent:%') AS open_tasks " +
      "FROM notes n WHERE n.folder = 'projects' AND n.status = 'active' ORDER BY n.updated_at DESC LIMIT 200",
    [],
  )
  return rows.map((r) => ({
    noteId: String(r.id), ref: str(r.ref_code), title: str(r.title) ?? String(r.id), openAgentTasks: Number(r.open_tasks ?? 0),
  }))
}

export type AnyProjectRef = ProjectRef & { status: string | null }

/** EVERY projects/ note (any status), active first then most recently touched — the brain and the front door resolve against these. */
export async function listAllProjects(query: QueryFn): Promise<AnyProjectRef[]> {
  if (shouldUseDashboard(query)) return dashDispatch.dashboardListProjects(true)
  const rows = await query(
    "SELECT n.id, n.ref_code, n.title, n.status, " +
      "(SELECT COUNT(*) FROM tasks t WHERE t.note_id = n.id AND t.done = 0 AND t.assignee LIKE 'agent:%') AS open_tasks " +
      "FROM notes n WHERE n.folder = 'projects' ORDER BY (n.status = 'active') DESC, n.updated_at DESC LIMIT 300",
    [],
  )
  return rows.map((r) => ({
    noteId: String(r.id), ref: str(r.ref_code), title: str(r.title) ?? String(r.id), openAgentTasks: Number(r.open_tasks ?? 0), status: str(r.status),
  }))
}

export async function getNote(query: QueryFn, id: string): Promise<{ noteId: string; title: string | null; ref: string | null } | null> {
  if (shouldUseDashboard(query)) {
    const n = await dashboardGetNote(id)
    return n ? { noteId: n.id, title: n.title || null, ref: n.ref_code } : null
  }
  const rows = await query("SELECT id, title, ref_code FROM notes WHERE id = ?", [id])
  const r = rows[0]
  return r ? { noteId: String(r.id), title: str(r.title), ref: str(r.ref_code) } : null
}

// ── writes (P2) ──────────────────────────────────────────────────────────────
// State machine (dispatch.sh semantics): cancel queued|blocked|failed → cancelled
// (done=1); requeue blocked|failed|cancelled|completed-not-done → queued (done=0,
// run fields cleared); unblock blocked → queued with the answer appended to
// description. A running task is never touched here (it belongs to its runner).

/** Skill names dispatch-run de-aliases (dispatch-run.ts AGENT_ALIASES). */
export const AGENT_ALIASES: Readonly<Record<string, string>> = {
  build: "builder", "frontend-design": "builder", "seo-audit": "claude", "business-profiler": "claude",
}
export const DEFAULT_AGENT = "builder"
export const ANSWER_MAX = 4000
export const TITLE_MAX = 120

function agentsDir(): string {
  return process.env.COMPANION_AGENTS_DIR || agentProfilesDir()
}

/** Agents dispatch-run can start: ~/.agents/agents/*.md (with ~/.claude/agents fallback) plus the catch-all `claude`. */
export function agentAllowlist(dir: string = agentsDir()): Set<string> {
  const set = new Set(["claude"])
  try {
    for (const f of readdirSync(dir)) if (f.endsWith(".md")) set.add(f.slice(0, -3))
  } catch { /* no agents dir on this host */ }
  return set
}

/** "agent:Builder" / "build" → "builder"; null when dispatch-run could not start it. */
export function resolveAgent(raw: string | null | undefined, allow: ReadonlySet<string> = agentAllowlist()): string | null {
  const bare = (raw ?? "").trim().toLowerCase().replace(/^(agent:)+/, "")
  const slug = AGENT_ALIASES[bare] ?? bare
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) && allow.has(slug) ? slug : null
}

/** A fresh notes DB task id: 32 lowercase hex, disjoint from the 8-char local ids. */
export function newDispatchId(): string {
  return randomUUID().replace(/-/g, "")
}

/** A notes DB task id: 32-hex (Companion, dispatch tools) or a dashed UUID (dashboard). Local ids are 8 chars. */
export const DISPATCH_ID = /^[A-Za-z0-9-]{16,64}$/

export interface WriteCtx {
  exec: ExecFn
  cols: DispatchColumns
  host: string
  /** Channel the command came from (ledger meta). */
  channel: string | null
  now?: () => number
  log?: (msg: string) => void
}

export type WriteOutcome =
  | { ok: true; task: DispatchTask }
  | { ok: false; error: "no_such_task" }
  /** Refused or lost the compare-and-set: `task` is the current, unchanged row. */
  | { ok: false; error: "conflict" | "running"; task: DispatchTask }

export const readVia = (exec: ExecFn): QueryFn => async (sql, args) => (await exec(sql, args)).rows

// Append-only ledger row. A failed insert is logged and never undoes the
// transition (dispatch.sh behaves the same).
export async function ledger(ctx: WriteCtx, t: Pick<DispatchTask, "id" | "agent">, to: string, summary: string, extra: Record<string, unknown> = {}): Promise<void> {
  const meta = JSON.stringify({ source: "companion", host: ctx.host, channel: ctx.channel, ...extra })
  try {
    await ctx.exec(
      "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
      [t.agent ?? "unknown", `dispatch:${to}`, "task", t.id, summary.slice(0, 200), meta],
    )
  } catch (err) {
    ctx.log?.(`[dispatch] ledger insert failed for ${t.id.slice(0, 8)} (${(err as Error)?.message ?? "error"})`)
  }
}

export type RequiresHost = "mac" | "zettlab"

export interface FileInput {
  id: string; noteId: string; agent: string; title: string; description: string
  /** "jeremie" only when he typed or tapped it; unset rows default to `unknown` and the queue guard refuses them. */
  origin?: "jeremie"
  /** Host-specific work (a Mac #Body fix): only that host's dispatch-run may claim it. Written only when the column exists. */
  requiresHost?: RequiresHost | null
}

/** Where Jeremie releases a pending row (task_stamps release stamp, MFA): the dashboard, never Companion. */
export function approveUrl(id: string): string {
  return `${dashboardBase()}/tasks?task=${encodeURIComponent(id)}`
}

/**
 * Insert an agent task under a pre-generated id — the one Companion write that
 * starts work. Jeremie's own (origin "jeremie": typed, or a tap on his
 * conversation's proposal) goes in `queued`; anything else `pending`, which the
 * dashboard release stamp queues. Never `running`. INSERT OR IGNORE: a replay
 * with the same id is a no-op (inserted=false) and writes no ledger row.
 */
export async function fileTask(ctx: WriteCtx, input: FileInput): Promise<{ id: string; inserted: boolean; status: "queued" | "pending" }> {
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX)
  if (shouldUseDashboard(ctx.exec)) {
    const out = await dashDispatch.dashboardCreateDispatchTask({
      id: input.id, note_id: input.noteId, agent: input.agent, title, description: input.description,
      origin: input.origin ?? "unknown", requires_host: input.requiresHost ?? null, status: input.origin ? "queued" : "pending",
    })
    return { id: input.id, inserted: out.inserted, status: out.status }
  }
  const origin = input.origin && ctx.cols.origin ? input.origin : null
  const host = input.requiresHost && ctx.cols.requiresHost ? input.requiresHost : null
  const status = origin ? "queued" : "pending"
  const cols = [...(origin ? ["origin"] : []), ...(host ? ["requires_host"] : [])]
  const { affected } = await ctx.exec(
    `INSERT OR IGNORE INTO tasks (id, note_id, text, description, done, position, assignee, dispatch_status, ${cols.map((c) => `${c}, `).join("")}created_at, updated_at) ` +
      `VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE note_id = ?), ?, ?, ${cols.map(() => "?, ").join("")}datetime('now'), datetime('now'))`,
    [input.id, input.noteId, title, input.description, input.noteId, `agent:${input.agent}`, status, ...(origin ? [origin] : []), ...(host ? [host] : [])],
  )
  const inserted = affected > 0
  if (inserted) await ledger(ctx, { id: input.id, agent: input.agent }, status, `→${status}: ${title}`, { op: "file", note: input.noteId, ...(host ? { requiresHost: host } : {}) })
  return { id: input.id, inserted, status }
}

/**
 * A brain handoff: a row for the relay to move (ACK → running, DONE → completed + the PR url the shepherd trusts), never
 * dispatch-run's. No status and a non-agent assignee keep dispatch-run, pm-nightly and the PM off it. Not `pending`: the
 * relay's ACK refuses that state.
 */
export async function fileHandoff(ctx: WriteCtx, input: Pick<FileInput, "id" | "noteId" | "title" | "description"> & { origin: "jeremie" | "unknown"; claim?: { repo: string; turnId: string; kid: string } }): Promise<{ id: string; inserted: boolean }> {
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX)
  if (shouldUseDashboard(ctx.exec)) {
    const out = await dashDispatch.dashboardCreateHandoff({
      id: input.id, note_id: input.noteId, title, description: input.description, origin: input.origin, claim: input.claim,
    })
    if (!out.ok) throw new DashboardUnreachable(404, out.error)
    return { id: input.id, inserted: out.inserted }
  }
  const { affected } = await ctx.exec(
    `INSERT OR IGNORE INTO tasks (id, note_id, text, description, done, position, assignee, ${ctx.cols.origin ? "origin, " : ""}created_at, updated_at) ` +
      `VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE note_id = ?), 'handoff', ${ctx.cols.origin ? "?, " : ""}datetime('now'), datetime('now'))`,
    [input.id, input.noteId, title, input.description, input.noteId, ...(ctx.cols.origin ? [input.origin] : [])],
  )
  const inserted = affected > 0
  if (inserted) await ledger(ctx, { id: input.id, agent: "handoff" }, "handoff", `→handoff: ${title}`, { op: "file", note: input.noteId, origin: input.origin, ...input.claim })
  return { id: input.id, inserted }
}

// Requeue resets exactly what dispatch.sh's `queued` resets; the P0 columns only when present.
function requeueSets(cols: DispatchColumns): string[] {
  return [
    "dispatch_status = 'queued'", "updated_at = datetime('now')", "done = 0", "dispatch_run_id = NULL",
    "dispatch_started_at = NULL", "dispatch_completed_at = NULL", "dispatch_blocker = NULL", "dispatch_owner = NULL",
    ...(cols.resultRef ? ["dispatch_result_ref = NULL"] : []),
    ...(cols.prUrl ? ["dispatch_pr_url = NULL"] : []),
  ]
}

interface Transition {
  to: DispatchStatus
  /** Pure pre-check on the current row (the SQL guard below is the real CAS). */
  allowed: (t: DispatchTask) => boolean
  guard: string
  guardArgs: SqlArg[]
  sets: string[]
  setArgs: SqlArg[]
  summary: (t: DispatchTask) => string
  meta?: Record<string, unknown>
}

async function transition(ctx: WriteCtx, id: string, tr: Transition): Promise<WriteOutcome> {
  const query = readVia(ctx.exec)
  const before = await getDispatchTask(query, ctx.cols, id)
  if (!before) return { ok: false, error: "no_such_task" }
  if (before.task.status === "running") return { ok: false, error: "running", task: before.task }
  // A handoff's builder session owns it and dispatch-run never claims it: back in `queued` it would sit forever.
  if (tr.to === "queued" && before.task.agent === "handoff") return { ok: false, error: "conflict", task: before.task }
  if (!tr.allowed(before.task)) return { ok: false, error: "conflict", task: before.task }
  const { affected } = await ctx.exec(
    `UPDATE tasks SET ${tr.sets.join(", ")} WHERE id = ? AND (${tr.guard})`,
    [...tr.setArgs, id, ...tr.guardArgs],
  )
  const after = await getDispatchTask(query, ctx.cols, id)
  if (!after) return { ok: false, error: "no_such_task" }
  // 0 rows: another writer (dispatch-run, dispatch.sh, a second phone) moved it first.
  if (affected === 0) return { ok: false, error: after.task.status === "running" ? "running" : "conflict", task: after.task }
  await ledger(ctx, before.task, tr.to, tr.summary(before.task), { from: before.task.status, ...tr.meta })
  return { ok: true, task: after.task }
}

const CANCELLABLE: readonly string[] = ["pending", "queued", "blocked", "failed"]
const REQUEUEABLE: readonly string[] = ["blocked", "failed", "cancelled"]

const dashTransition = (ctx: WriteCtx, id: string, body: Record<string, unknown>): Promise<WriteOutcome> =>
  dashDispatch.dashboardTransitionTask(id, body, ctx, fromRow)

/** queued | blocked | failed → cancelled (done=1). Running → `running` (its runner owns it). */
export function cancelDispatchTask(ctx: WriteCtx, id: string): Promise<WriteOutcome> {
  if (shouldUseDashboard(ctx.exec)) return dashTransition(ctx, id, { op: "cancel" })
  return transition(ctx, id, {
    to: "cancelled",
    allowed: (t) => !!t.status && CANCELLABLE.includes(t.status),
    guard: "dispatch_status IN ('pending', 'queued', 'blocked', 'failed')", guardArgs: [],
    sets: ["dispatch_status = 'cancelled'", "updated_at = datetime('now')", "done = 1", "dispatch_completed_at = datetime('now')"],
    setArgs: [],
    summary: (t) => `→cancelled: ${t.title}`,
  })
}

const requeueAllowed = (t: DispatchTask) => (!!t.status && REQUEUEABLE.includes(t.status)) || (t.status === "completed" && !t.done)
const REQUEUE_GUARD = "dispatch_status IN ('blocked', 'failed', 'cancelled') OR (dispatch_status = 'completed' AND done = 0)"

/**
 * blocked | failed | cancelled | completed-not-done → queued, done=0, run fields cleared.
 * `from` binds it to the status a card was read at, so a row that moved since (cancelled above all) stays put.
 * It replaces the guard: REQUEUE_GUARD has a top-level OR, an appended AND would bind to its last arm only.
 */
export function requeueTask(ctx: WriteCtx, id: string, from?: "blocked" | "failed"): Promise<WriteOutcome> {
  if (shouldUseDashboard(ctx.exec)) return dashTransition(ctx, id, { op: "requeue", ...(from ? { from } : {}) })
  return transition(ctx, id, {
    to: "queued", allowed: (t) => requeueAllowed(t) && (!from || t.status === from),
    guard: from ? "dispatch_status = ?" : REQUEUE_GUARD, guardArgs: from ? [from] : [],
    sets: requeueSets(ctx.cols), setArgs: [],
    summary: (t) => `→queued: ${t.title}`, meta: { op: "requeue" },
  })
}

/** The text appended to `description`; dispatch-run puts description into the worker's brief. */
export function unblockMarker(answer: string, nowMs: number): string {
  return `\n\n[unblock ${new Date(nowMs).toISOString().slice(0, 10)}] ${answer.trim()}`
}

/** blocked → queued, with the answer appended to description in one guarded UPDATE. */
export function unblockTask(ctx: WriteCtx, id: string, answer: string): Promise<WriteOutcome> {
  if (shouldUseDashboard(ctx.exec)) return dashTransition(ctx, id, { op: "unblock", answer: answer.trim() })
  const marker = unblockMarker(answer, (ctx.now ?? Date.now)())
  return transition(ctx, id, {
    to: "queued",
    allowed: (t) => t.status === "blocked",
    guard: "dispatch_status = 'blocked'", guardArgs: [],
    sets: ["description = COALESCE(description, '') || ?", ...requeueSets(ctx.cols)], setArgs: [marker],
    summary: () => `→queued (unblock): ${answer.trim()}`,
    meta: { op: "unblock" },
  })
}

/** dispatch-run's blocker when no repo matched the task (stored as "<line> — how-to: RES-…"). */
export const NO_REPO_BLOCKER = /^No local repo mapped/
/** Explicit routing marker dispatch-run honours before any other rule (claude-config repo-map). */
export const repoMarker = (repo: string): string => `[repo:${repo}] `

/** blocked on "No local repo mapped" → queued with `[repo:<name>]` prefixed (dispatch-run routes on it); never re-routes a marked task. */
export function routeTask(ctx: WriteCtx, id: string, repo: string): Promise<WriteOutcome> {
  if (shouldUseDashboard(ctx.exec)) return dashTransition(ctx, id, { op: "route", repo })
  return transition(ctx, id, {
    to: "queued",
    allowed: (t) => t.status === "blocked" && NO_REPO_BLOCKER.test(t.blocker ?? "") && !t.title.startsWith("[repo:"),
    guard: "dispatch_status = 'blocked' AND dispatch_blocker LIKE 'No local repo mapped%' AND substr(text, 1, 6) <> '[repo:'", guardArgs: [],
    sets: ["text = ? || text", ...requeueSets(ctx.cols)], setArgs: [repoMarker(repo)],
    summary: (t) => `→queued (routed to ${repo}): ${t.title}`,
    meta: { op: "route", repo },
  })
}

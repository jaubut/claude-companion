import { activityToRow, dashboardListActivity, dashboardListActivityByTargets } from "./dashboard-activity"
import { shouldUseDashboard } from "./dashboard-client"
import { type DispatchTask, parseTs } from "./dispatch-tasks"
import { mapLimit } from "./map-limit"
import { roundVerdict } from "./pr-review-ledger"
import { APPROVAL_TTL_MS, APPROVED_MERGE, NEEDS_HUMAN, approvalTime, parkPrefix, parsePrUrl } from "./triage-sources"
import type { QueryFn, Row, SqlArg } from "./tls-sqld"

// Pipeline stage of a notes DB agent task (brain-tab-queue-graph F1): the graph
// Queue → Dispatch → Builder → Shepherd → Merged (+ Blocked, Failed, Cancelled),
// derived server-side from the task row and the PR shepherd's agent_activity
// ledger. Pure over what it is given; the poller reads the ledger once per poll.
// Contract: docs/orchestrator-dispatch-api.md#pipeline-stage.

export type TaskStage = "queue" | "dispatch" | "builder" | "shepherd" | "merged" | "blocked" | "failed" | "cancelled"

export interface ShepherdState {
  ci: "pending" | "passing" | "failing" | "none"
  review: "pending" | "approved" | "changes" | "none"
  parked: boolean
  parkedReason?: string
}

export interface StageFields {
  /** Dispatch tasks: pipeline stage. */
  stage: TaskStage | null
  /** stage=shepherd only: the PR shepherd's view of the PR. */
  shepherd?: ShepherdState
  /** stage=merged with a PR: when it merged (epoch ms). */
  mergedAt?: number
  /** Parsed from prUrl. */
  prNumber?: number
}

/** The ledger actions the stage reads (newest first per task). */
export const LEDGER_ACTIONS = [NEEDS_HUMAN, "pr:unpark", APPROVED_MERGE, "pr:local-gates", "pr:review", "outcome:merged"] as const

/** weft pr-flow's round action — same literal as pr-review-ledger's private ROUND_ACTION (its export surface is pinned to the ledger reads). */
const ROUND_ACTION = "pr:flow-round"

/**
 * queued → queue; running → dispatch while a headless claim waits for its runner's
 * start (dispatch-run claims, then `dispatch.sh running` sets dispatch_run_id), else
 * builder (live rows are their own runner); completed + PR → shepherd until done=1,
 * then merged (stageFields keeps an ever-parked PR in shepherd until outcome:merged); completed without a PR → merged.
 */
export function taskStage(t: Pick<DispatchTask, "status" | "done" | "prUrl" | "owner" | "runId">): TaskStage | null {
  switch (t.status) {
    case "queued": return "queue"
    case "running": return t.runId || t.owner?.startsWith("companion:") ? "builder" : "dispatch"
    case "completed": return t.prUrl && !t.done ? "shepherd" : "merged"
    case "blocked":
    case "failed":
    case "cancelled": return t.status
    default: return null
  }
}

function meta(r: Row): Record<string, unknown> {
  try {
    const m = JSON.parse(String(r.meta ?? "{}")) as unknown
    return m && typeof m === "object" && !Array.isArray(m) ? m as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

const newest = (rows: Row[], actions: readonly string[]): Row | undefined => rows.find((r) => actions.includes(String(r.action)))

function ciOf(rows: Row[]): ShepherdState["ci"] {
  const r = newest(rows, ["pr:local-gates"])
  if (!r) return "pending"
  const m = meta(r)
  const checks = [m.tests, m.build]
  if (checks.includes("fail")) return "failing"
  return checks.includes("pass") ? "passing" : "none"
}

// Same rule as triage-sources approvalLive: an approval counts for APPROVAL_TTL_MS.
const approvalFresh = (r: Row, now: number): boolean => now - approvalTime(r) < APPROVAL_TTL_MS

// pr:review and pr:flow-round (weft pr-flow, the brain gates' source of truth) both
// count; newest row wins, so a CHANGES round vetoes an older APPROVE. Like pr:review
// here, rounds are not head-pinned: the stage shows the PR's latest review state.
function reviewOf(rows: Row[], now: number): ShepherdState["review"] {
  const r = newest(rows, ["pr:review", ROUND_ACTION, APPROVED_MERGE])
  if (!r) return "pending"
  if (r.action === APPROVED_MERGE) return approvalFresh(r, now) ? "approved" : "pending"
  if (r.action === ROUND_ACTION) {
    // A legacy round with no verdict and no findings settles nothing: still pending.
    const v = roundVerdict(meta(r))?.verdict
    return v === "APPROVE" ? "approved" : v === "CHANGES" ? "changes" : "pending"
  }
  const v = meta(r).verdict
  return v === "APPROVE" ? "approved" : v === "CHANGES" ? "changes" : "none"
}

/**
 * The shepherd's view of one PR from its ledger rows (newest first). Parked = a park
 * newer than every unpark and every live approval; an expired approval (> 7 days) lifts nothing.
 */
export function shepherdOf(rows: Row[], now: number): ShepherdState {
  const park = newest(rows, [NEEDS_HUMAN])
  const idx = park ? rows.indexOf(park) : -1
  const lifted = rows.slice(0, idx).some((r) => r.action === "pr:unpark" || (r.action === APPROVED_MERGE && approvalFresh(r, now)))
  const parked = !!park && !lifted
  const reason = parked ? parkPrefix(String(meta(park).reason ?? "")).trim() : ""
  return { ci: ciOf(rows), review: reviewOf(rows, now), parked, ...(reason ? { parkedReason: reason } : {}) }
}

/**
 * Optional DTO fields for one task. A done=1 PR is merged on an outcome:merged row
 * (`mergedAt` = its ts). Without one, a PR the shepherd ever parked stays in shepherd
 * (parked, or approved / unparked but not merged yet: done=1 closed the task, not the PR);
 * a never-parked one falls back to `mergedAt` = updated_at (a manual merge with no ledger row).
 */
export function stageFields(t: DispatchTask, rows: Row[], now: number): StageFields {
  // Ledger rows are keyed by task id; a requeued task's new PR must not inherit the old PR's rows (outcome:merged carries no url).
  rows = rows.filter((r) => { const u = meta(r).url; return u === undefined || u === t.prUrl })
  let stage = taskStage(t)
  const prNumber = parsePrUrl(t.prUrl)?.number
  let mergedAt: number | undefined
  if (stage === "merged" && t.prUrl) {
    const merged = newest(rows, ["outcome:merged"])
    if (merged) mergedAt = parseTs(merged.ts) || t.updatedAt
    else if (newest(rows, [NEEDS_HUMAN])) stage = "shepherd"
    else mergedAt = t.updatedAt
  }
  return {
    stage,
    ...(prNumber ? { prNumber } : {}),
    ...(stage === "shepherd" ? { shepherd: shepherdOf(rows, now) } : {}),
    ...(mergedAt ? { mergedAt } : {}),
  }
}

/**
 * weft pr-flow's `pr:flow-round` rows (target_kind 'pr', keyed by meta.url, not by
 * task id) for these PR urls, newest first. Same url match as pr-review-ledger.headReview.
 */
async function listFlowRounds(query: QueryFn, urls: string[]): Promise<Row[]> {
  if (!urls.length) return []
  if (shouldUseDashboard(query)) {
    const pages = await mapLimit(urls, 4, (url) =>
      dashboardListActivity({ action: ROUND_ACTION, meta_url: url, order: "desc", limit: 100 }),
    )
    const seen = new Set<number>()
    const out: Row[] = []
    for (const page of pages) {
      for (const r of page) {
        if (seen.has(r.id)) continue
        seen.add(r.id)
        if (r.action === ROUND_ACTION && typeof r.meta.url === "string") out.push(activityToRow(r))
      }
    }
    return out.sort((a, b) => Number(b.id) - Number(a.id))
  }
  const rows = await query(
    "SELECT id, target_id, action, meta, ts FROM agent_activity WHERE action = ? " +
      `AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.url') END IN (${urls.map(() => "?").join(", ")}) ` +
      "ORDER BY id DESC LIMIT 2000",
    [ROUND_ACTION, ...urls],
  )
  return rows.filter((r) => r.action === ROUND_ACTION && typeof meta(r).url === "string")
}

/** Merge round rows into each task's list by PR url (dedupe by row id), newest id first. */
function mergeRounds(out: Map<string, Row[]>, tasks: DispatchTask[], rounds: Row[]): void {
  for (const t of tasks) {
    const mine = rounds.filter((r) => meta(r).url === t.prUrl)
    if (!mine.length) continue
    const list = out.get(t.id) ?? []
    const seen = new Set(list.map((r) => String(r.id)))
    const merged = [...list, ...mine.filter((r) => !seen.has(String(r.id)))]
    out.set(t.id, merged.sort((a, b) => Number(b.id) - Number(a.id)))
  }
}

/** Ledger rows per task id (newest first) for the tasks that carry a PR, plus open PRs' flow rounds. The ids / urls come from the notes DB, never input. */
export async function listPrLedger(query: QueryFn, tasks: DispatchTask[]): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>()
  const prTasks = tasks.filter((t) => t.prUrl && t.status === "completed")
  const ids: string[] = prTasks.map((t) => t.id)
  if (!ids.length) return out
  const rows: Row[] = shouldUseDashboard(query)
    ? (await dashboardListActivityByTargets(ids, { target_kind: "task", actions: LEDGER_ACTIONS, order: "desc" })).map(activityToRow)
    : await query(
        "SELECT id, target_id, action, meta, ts FROM agent_activity WHERE target_kind = 'task' " +
          `AND action IN (${LEDGER_ACTIONS.map(() => "?").join(", ")}) AND target_id IN (${ids.map(() => "?").join(", ")}) ` +
          "ORDER BY id DESC LIMIT 2000",
        [...LEDGER_ACTIONS, ...(ids as SqlArg[])],
      )
  for (const r of rows) {
    const id = String(r.target_id)
    const list = out.get(id)
    if (list) list.push(r)
    else out.set(id, [r])
  }
  const urls = [...new Set(prTasks.filter((t) => stageFields(t, out.get(t.id) ?? [], 0).stage === "shepherd").map((t) => t.prUrl as string))]
  mergeRounds(out, prTasks, await listFlowRounds(query, urls))
  return out
}

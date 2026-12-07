import { activityToRow, dashboardListActivity } from "./dashboard-activity"
import { shouldUseDashboard } from "./dashboard-client"
import type { ExecFn } from "./tls-sqld"

// The brain PR gates' read side of the pr-flow ledger (notes DB `agent_activity`):
// weft pr-flow (`pr:flow-round`), the shepherd (`pr:review`, parks/holds) and
// Jeremie's Merge tap / CLI (`pr:approved-merge`) WRITE the rows; the gates and
// the PrGate card READ them here. PR comment stamps and reviewer flag files are
// human output, never gate inputs. Newest row per head wins by row **id** (ts has
// second resolution), mirroring the shepherd's own `ledgerOf`.
//
// Row schemas as written (a writer rename must turn pr-review-ledger.test.ts red):
//   pr:review      meta {url, sha, verdict, tag, summary, trigger, …} — verdict ∈
//                  APPROVE/CHANGES/UNVERIFIED/UNKNOWN; no findings key.
//   pr:flow-round  meta {url, repo, pr, head, round, verdict?, findings} — LEGACY
//                  rows lack verdict: findings > 0 ⇒ CHANGES; no verdict + empty
//                  findings ⇒ unsettled (`roundRow` coerces only at write time).
//   pr:approved-merge meta {repo, pr, url, approvedHeadSha, approvedAt, by, via, …},
//                  written by ~/.agents/tools/pr-shepherd-approval.ts AND this
//                  repo's lib/triage-pr.ts (Merge tap) — same meta keys, no source filter.

const REVIEW_ACTION = "pr:review"
const ROUND_ACTION = "pr:flow-round"
const APPROVED_ACTION = "pr:approved-merge"

/** Mirror of pr-shepherd-approval.ts APPROVAL_TTL_MS. */
const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Mirror of pr-shepherd-approval.ts toApproval's approved-head shape. */
const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i

export interface HeadReview {
  verdict: "APPROVE" | "CHANGES"
  /** The ledger action the verdict came from. */
  action: typeof REVIEW_ACTION | typeof ROUND_ACTION
  /** Reviewer summary / round findings, for gate diagnostics. */
  summary: string
}

function parseMeta(raw: unknown): Record<string, unknown> | null {
  try {
    const m = JSON.parse(String(raw ?? "{}"))
    return m && typeof m === "object" && !Array.isArray(m) ? (m as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * One `pr:flow-round` meta's settled verdict: findings > 0 or CHANGES ⇒ CHANGES,
 * APPROVE ⇒ APPROVE, a legacy round with no verdict and no findings ⇒ null.
 * Exported for dispatch-stage's reviewOf; mirrors headReview's inline coercion so
 * the stage and the gates read a round the same way.
 */
export function roundVerdict(meta: Record<string, unknown>): { verdict: HeadReview["verdict"]; summary: string } | null {
  const findings = Array.isArray(meta.findings) ? meta.findings.map(String) : []
  const raw = typeof meta.verdict === "string" ? meta.verdict.toUpperCase() : ""
  const verdict = findings.length > 0 || raw === "CHANGES" ? "CHANGES" : raw === "APPROVE" ? "APPROVE" : null
  return verdict ? { verdict, summary: findings.join("\n") } : null
}

/**
 * The newest settled review verdict on `head` across `pr:review` and `pr:flow-round`
 * (one PR, newest row id wins — a CHANGES vetoes an older APPROVE). UNVERIFIED /
 * UNKNOWN / a legacy round with no verdict and no findings settle nothing: null.
 * Notes DB errors propagate (callers answer 503 / fail closed).
 */
export async function headReview(exec: ExecFn, url: string, head: string): Promise<HeadReview | null> {
  if (!url || !head) return null
  const rows = shouldUseDashboard(exec)
    ? (await dashboardListActivity({ actions: [REVIEW_ACTION, ROUND_ACTION], meta_url: url, order: "asc", limit: 500 })).map(activityToRow)
    : (await exec(
        "SELECT id, action, meta FROM agent_activity WHERE action IN ('pr:review', 'pr:flow-round') AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.url') END = ? ORDER BY id ASC",
        [url],
      )).rows
  let newest: HeadReview | null = null
  for (const row of rows) {
    const meta = parseMeta(row.meta)
    if (!meta) continue
    if (String(row.action) === REVIEW_ACTION) {
      if (String(meta.sha ?? "") !== head) continue
      const verdict = String(meta.verdict ?? "").toUpperCase()
      newest =
        verdict === "APPROVE" || verdict === "CHANGES"
          ? { verdict, action: REVIEW_ACTION, summary: String(meta.summary ?? "") }
          : null
    } else if (String(row.action) === ROUND_ACTION) {
      if (String(meta.head ?? "") !== head) continue
      const findings = Array.isArray(meta.findings) ? meta.findings.map(String) : []
      const raw = typeof meta.verdict === "string" ? meta.verdict.toUpperCase() : ""
      const verdict = findings.length > 0 || raw === "CHANGES" ? "CHANGES" : raw === "APPROVE" ? "APPROVE" : null
      newest = verdict ? { verdict, action: ROUND_ACTION, summary: findings.join("\n") } : null
    }
  }
  return newest
}

/** Mirror of pr-shepherd-approval.ts tsMs: notes-DB `datetime('now')` text ("YYYY-MM-DD HH:MM:SS", UTC) or ISO → ms; NaN when unreadable. */
function tsMs(ts: string | null | undefined): number {
  const t = String(ts ?? "").trim()
  if (!t) return NaN
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(" ", "T")}Z`)
}

/**
 * A live `pr:approved-merge` row for `head` — the toApproval/approvalState mirror
 * (pr-shepherd-approval.ts): head-pinned, `approvedAt` (row ts fallback) younger
 * than 7 days, and the approval row id NEWER than the newest park/hold row id for
 * the PR (a park after the approval holds). Notes DB errors propagate.
 */
export async function hasLedgerApproval(exec: ExecFn, url: string, head: string, now = Date.now()): Promise<boolean> {
  if (!url || !HEAD_SHA_RE.test(head)) return false
  const rows = shouldUseDashboard(exec)
    ? (await dashboardListActivity({ actions: [APPROVED_ACTION, "pr:needs-human", "pr:hold"], meta_url: url, order: "asc", limit: 500 })).map(activityToRow)
    : (await exec(
        "SELECT id, action, meta, ts FROM agent_activity WHERE action IN ('pr:approved-merge', 'pr:needs-human', 'pr:hold') AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.url') END = ? ORDER BY id ASC",
        [url],
      )).rows
  let lastPark = 0
  let newest: { id: number; at: number } | null = null
  for (const row of rows) {
    const meta = parseMeta(row.meta)
    if (!meta) continue
    const id = Number(row.id)
    if (String(row.action) !== APPROVED_ACTION) {
      if (id > lastPark) lastPark = id
      continue
    }
    const headSha = String(meta.approvedHeadSha ?? "").trim()
    if (!HEAD_SHA_RE.test(headSha) || headSha !== head) continue
    newest = { id, at: tsMs(String(meta.approvedAt ?? "") || String(row.ts ?? "")) }
  }
  if (!newest || newest.id <= lastPark) return false
  return Number.isFinite(newest.at) && now - newest.at < APPROVAL_TTL_MS && newest.at - now < 10 * 60 * 1000
}

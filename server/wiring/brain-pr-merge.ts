import { BRAIN_AGENT, BRAIN_THREAD } from "../lib/brain"
import { dashboardPostActivity } from "../lib/dashboard-activity"
import { isDbUnreachable, markLiveSqld, shouldUseDashboard } from "../lib/dashboard-client"
import { companionLog } from "../lib/log"
import { type MergeGateFn, mergeGate } from "../lib/merge-gate"
import { type Turn, appendTurn, getThread } from "../lib/orchestrator-chat"
import { headReview, hasLedgerApproval } from "../lib/pr-review-ledger"
import { redactSecrets } from "../lib/secret-redact"
import { type GhFn, prReadiness, prState, realGh } from "../lib/triage-pr"
import { type ExecFn, TLS_SQLD_UNREACHABLE, TlsSqldUnreachable } from "../lib/tls-sqld"
import { parked } from "./brain-pr-park"
import { dispatchWiring } from "./dispatch"
import { orchEmit } from "./orchestrator"

export { retiredPark } from "./brain-pr-park"

// bin/pr-merge (POST /hooks/brain/pr-merge): the brain merges a ROUTINE agent
// PR. The brain's word counts for nothing: every check is made here, from
// GitHub and the notes DB, and any doubt refuses. In order:
//   open
//   merge gate (403 <stop>, 409 gate_unavailable / head_moved / base_moved, lib/merge-gate.ts):
//     before draft and the branch check, so no head is exempt, sync/* included
//   not draft · head `dispatch/*` (403 not_agent_branch)
//   parked (403): no live shepherd park or hold, except the client-origin /
//     sensitive-path review park (the MFA human-review policy, retired
//     2026-10-31: money, origin and paths alone no longer gate a green,
//     twice-approved agent PR) or non-tainted pr:needs-human parks when
//     humanApproved is true — a live pr:approved-merge ledger row counts as
//     human approval here. A tainted park that says `human merge` or a
//     `pr:hold` row is never retired or lifted, including with a client-origin prefix.
//   not_green (409): MERGEABLE + mergeStateStatus CLEAN + every check passed (≥ 1)
//   not_approved (409): review state comes from the pr-flow ledger
//     (lib/pr-review-ledger.ts), never from PR comment stamps or flag files —
//     for EVERY tier, no file-list exemption:
//     - a pr:review / pr:flow-round APPROVE row on the current head (newest row
//       id wins; UNVERIFIED/UNKNOWN and legacy verdict-less empty rounds settle
//       nothing), or a live pr:approved-merge row (head-pinned, ≤ 7 days, newer
//       than the newest park/hold row) satisfies the check
//     - a CHANGES row on the head vetoes, unless a live approval overrides
//   base read again (409 base_moved / gate_unavailable): the gate's reads are behind all of the above
//   caller still there (409 client_gone): nobody would hear the answer, so nothing merges
// Then `gh pr merge --squash --match-head-commit <checked sha>`: a head pushed
// after the checks makes GitHub refuse. Each merge is a `brain:pr-merge`
// agent_activity row (the machine digest lists them) and a brain-thread event.

export const PR_MERGE_ACTION = "brain:pr-merge"
const REASON_MAX = 300

interface PrMergeInput {
  repo: string
  pr: number
  reason: string
  signal?: AbortSignal
  humanApproved?: boolean
  expectedHeadSha?: string
  expectedTitle?: string | null
  expectedUrl?: string | null
}
interface PrMergeDeps {
  gh: GhFn
  exec: ExecFn
  event(text: string): void
  gate: MergeGateFn
  humanApproved?(pr: number, repo: string): boolean
}
const HUMAN_APPROVAL_WINDOW_MS = 30 * 60_000
const NEGATION_RE = /\b(don't|dont|do not|never|no|wait|hold|stop|refuse|pas)\b/i
const SYNTHESIZED_A2UI_USER_TURN_RE = /^(?:Email confirmed \[|Confirmed deploy \[)/i
const MERGE_VERB_RE = /\b(merge|ship|land|refresh|update|unblock|fusionne|fusionner)\b/i
const SHORT_CONFIRM_RE = /^(?:yes|yep|yeah|ok|okay|go|go ahead|go for it|do it|merge it|merge as is|you have (?:the )?permission|permission granted|approved?|proceed|unblock(?: it)?|oui|vas-y)[.!?\s]*$/i
const TASK_CANCEL_VERB_RE = /\b(cancel|permission|unblock|clear|close|drop|kill|yes|ok|okay|go|do it|approved?|oui|vas-y|annule)\b/i

/**
 * Verify from unforgeable `role === "user"` rows in `orchestrator_turns` that Jeremie explicitly
 * authorized merging or refreshing PR `#<pr>` in the Brain thread within the last 30 minutes.
 */
export function hasRecentUserMergeApproval(
  pr: number,
  turns: Array<Pick<Turn, "role" | "text" | "createdAt">> = getThread(BRAIN_THREAD),
  now = Date.now(),
): boolean {
  if (!Number.isInteger(pr) || pr <= 0) return false
  const prBoundaryRe = new RegExp(`(?:^|[\\s#/(])${pr}(?:$|[^0-9])`)
  const cutoff = now - HUMAN_APPROVAL_WINDOW_MS
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!
    if (t.createdAt < cutoff) break
    if (t.role !== "user") continue
    const text = t.text.trim()
    if (!text || SYNTHESIZED_A2UI_USER_TURN_RE.test(text) || NEGATION_RE.test(text)) continue
    if (MERGE_VERB_RE.test(text) && prBoundaryRe.test(text)) return true
    if (MERGE_VERB_RE.test(text) || SHORT_CONFIRM_RE.test(text) || /\bpermission\b/i.test(text)) {
      const userNamedAction = MERGE_VERB_RE.test(text) || /\bpermission\b/i.test(text)
      // Check if a recent preceding orchestrator turn referenced #<pr>
      for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
        const prev = turns[j]!
        if (prev.role === "orchestrator" && prBoundaryRe.test(prev.text) && (userNamedAction || MERGE_VERB_RE.test(prev.text) || /\b(refresh|permission|held|gate)\b/i.test(prev.text))) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * Verify from unforgeable `role === "user"` rows in `orchestrator_turns` that Jeremie explicitly
 * authorized cancelling task `<taskId>` (or a gate task) in the Brain thread within the last 30 minutes.
 */
export function hasRecentUserTaskCancelApproval(
  taskId: string,
  turns: Array<Pick<Turn, "role" | "text" | "createdAt">> = getThread(BRAIN_THREAD),
  now = Date.now(),
): boolean {
  const id8 = taskId.slice(0, 8).trim()
  if (id8.length < 8) return false
  const cutoff = now - HUMAN_APPROVAL_WINDOW_MS
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!
    if (t.createdAt < cutoff) break
    if (t.role !== "user") continue
    const text = t.text.trim()
    if (!text || SYNTHESIZED_A2UI_USER_TURN_RE.test(text) || NEGATION_RE.test(text)) continue
    if (text.includes(id8) && TASK_CANCEL_VERB_RE.test(text)) return true
    if (SHORT_CONFIRM_RE.test(text) || TASK_CANCEL_VERB_RE.test(text)) {
      for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
        const prev = turns[j]!
        if (prev.role === "orchestrator" && (prev.text.includes(id8) || /\b(infra-gate|gate task|cancel on the gate)\b/i.test(prev.text))) {
          return true
        }
      }
    }
  }
  return false
}
type Out = { status: number; body: Record<string, unknown> }

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): Out => ({ status, body: { ok: false, error, ...extra } })

interface Check { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string }
interface PrView {
  state: string; isDraft: boolean; headRefName: string; headRefOid: string; baseRefName: string; mergeable: string; mergeStateStatus: string
  url: string; title: string; labels: Array<{ name?: string }>
  statusCheckRollup: Check[]
}
const FIELDS = "state,isDraft,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,url,title,labels,statusCheckRollup"

async function view(gh: GhFn, p: PrMergeInput): Promise<PrView | Out> {
  let r: Awaited<ReturnType<GhFn>>
  try {
    r = await gh(["pr", "view", String(p.pr), "--repo", p.repo, "--json", FIELDS])
  } catch (err) {
    return fail(503, "gh_unreachable", { detail: String((err as Error)?.message ?? "").slice(0, 200) })
  }
  if (r.code !== 0) return fail(404, "pr_not_found", { detail: r.stderr.trim().slice(0, 200) })
  try {
    const v = JSON.parse(r.stdout) as Partial<PrView>
    return {
      state: String(v.state ?? ""), isDraft: v.isDraft !== false, headRefName: String(v.headRefName ?? ""), headRefOid: String(v.headRefOid ?? ""), baseRefName: String(v.baseRefName ?? ""),
      mergeable: String(v.mergeable ?? ""), mergeStateStatus: String(v.mergeStateStatus ?? ""),
      url: String(v.url ?? ""), title: String(v.title ?? ""),
      labels: Array.isArray(v.labels) ? v.labels : [], statusCheckRollup: Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup : [],
    }
  } catch {
    return fail(502, "gh_bad_json")
  }
}

/** A check run or a commit status that finished green; anything else (pending, failed, unknown) is not. */
function checkPassed(c: Check): boolean {
  if (c.__typename === "StatusContext" || (c.state !== undefined && c.conclusion === undefined)) return c.state === "SUCCESS"
  return c.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(c.conclusion))
}

/** Why CI is not green (empty = green). */
function notGreen(v: PrView): string[] {
  const out: string[] = []
  if (v.mergeable !== "MERGEABLE") out.push(`mergeable ${v.mergeable || "unknown"}`)
  if (v.mergeStateStatus !== "CLEAN") out.push(`mergeStateStatus ${v.mergeStateStatus || "unknown"}`)
  if (!v.statusCheckRollup.length) out.push("no CI checks")
  for (const c of v.statusCheckRollup) if (!checkPassed(c)) out.push(`check ${c.name ?? c.context ?? "?"}: ${c.conclusion || c.state || c.status || "?"}`)
  if (!v.statusCheckRollup.some((c) => c.conclusion === "SUCCESS" || c.state === "SUCCESS")) out.push("no passing check")
  return out
}

export async function mergeAgentPr(p: PrMergeInput, deps: Partial<PrMergeDeps> = realDeps): Promise<Out> {
  const fullDeps: PrMergeDeps = { ...realDeps, ...deps }
  const v = await view(fullDeps.gh, p)
  if ("status" in v) return v
  if (v.state !== "OPEN") return fail(409, "not_open", { state: v.state })
  if (p.expectedHeadSha !== undefined && v.headRefOid !== p.expectedHeadSha) {
    return fail(409, "head_moved", { expected: p.expectedHeadSha, actual: v.headRefOid })
  }
  if (p.expectedTitle !== undefined || p.expectedUrl !== undefined) {
    const actualTitle = (v.title || `${p.repo}#${p.pr}`).trim().replace(/</g, "‹").replace(/>/g, "›")
    const actualUrl = v.url || `https://github.com/${p.repo}/pull/${p.pr}`
    if (
      (p.expectedTitle !== undefined && p.expectedTitle !== actualTitle) ||
      (p.expectedUrl !== undefined && p.expectedUrl !== actualUrl)
    ) {
      return fail(409, "pr_metadata_stale", {
        expectedTitle: p.expectedTitle ?? null,
        actualTitle,
        expectedUrl: p.expectedUrl ?? null,
        actualUrl,
      })
    }
  }
  const cardApproved = p.humanApproved === true
  const humanApproved = cardApproved || fullDeps.humanApproved?.(p.pr, p.repo) === true
  const canCheckPark = !v.isDraft && /^dispatch\/[\w.-]+$/.test(v.headRefName)
  const readLedger = canCheckPark && !humanApproved
  // The ledger review + approval reads join the park ∥ gate fan-out; a live
  // approval also lifts the park exactly like a human ok (it is Jeremie's ok).
  const approvalPromise = readLedger
    ? hasLedgerApproval(fullDeps.exec, v.url, v.headRefOid).then(
        (ok) => ({ ok: true as const, value: ok }),
        (err: unknown) => ({ ok: false as const, err }),
      )
    : null
  const reviewPromise = readLedger
    ? headReview(fullDeps.exec, v.url, v.headRefOid).then(
        (review) => ({ ok: true as const, value: review }),
        (err: unknown) => ({ ok: false as const, err }),
      )
    : null
  const parkPromise = canCheckPark
    ? (approvalPromise ?? Promise.resolve(null))
        .then(async (approval) => {
          if (approval && !approval.ok) throw approval.err
          return parked(fullDeps.exec, v, humanApproved || approval?.value === true, cardApproved)
        })
        .then(
          (ok) => ({ ok: true as const, value: ok }),
          (err: unknown) => ({ ok: false as const, err }),
        )
    : null
  const [g, parkRes, reviewRes, approvalRes] = await Promise.all([
    fullDeps.gate(fullDeps, {
      url: v.url,
      approved: cardApproved,
      ...(cardApproved
        ? { head: { url: v.url, sha: v.headRefOid, base: v.baseRefName, labels: v.labels.map((l) => String(l.name ?? "")) } }
        : {}),
    }),
    parkPromise,
    reviewPromise,
    approvalPromise,
  ])
  if (!g.ok) return fail(g.status, g.error, g.extra)
  if (g.head !== v.headRefOid) return fail(409, "head_moved")
  if (g.base !== v.baseRefName) return fail(409, "base_moved")
  if (v.isDraft) return fail(409, "draft")
  if (!/^dispatch\/[\w.-]+$/.test(v.headRefName) || !parkRes) return fail(403, "not_agent_branch", { branch: v.headRefName })
  if (!parkRes.ok) {
    const err = parkRes.err
    companionLog(`[brain] pr-merge: tls-sqld ${isDbUnreachable(err) ? (err as Error).message : (err as Error)?.name ?? "error"}`)
    return fail(503, TLS_SQLD_UNREACHABLE)
  }
  const park = parkRes.value
  if (park.reasons.length) return fail(403, "parked", { reasons: park.reasons })
  const red = notGreen(v)
  if (red.length) return fail(409, "not_green", { reasons: red })
  if (!humanApproved) {
    if (!reviewRes || !reviewRes.ok || !approvalRes || !approvalRes.ok) {
      const err = reviewRes && !reviewRes.ok ? reviewRes.err : approvalRes && !approvalRes.ok ? approvalRes.err : null
      companionLog(`[brain] pr-merge: tls-sqld ${isDbUnreachable(err) ? (err as Error).message : (err as Error)?.name ?? "error"}`)
      return fail(503, TLS_SQLD_UNREACHABLE)
    }
    const review = reviewRes.value
    if (review?.verdict !== "APPROVE" && !approvalRes.value) {
      const reasons =
        review?.verdict === "CHANGES"
          ? [`ledger review CHANGES on this head (${review.action})${review.summary ? `: ${review.summary.slice(0, 120)}` : ""}`]
          : ["no ledger APPROVE on this head (pr:review / pr:flow-round) and no live pr:approved-merge row"]
      return fail(409, "not_approved", { reasons, head: v.headRefOid })
    }
  }
  // The head has --match-head-commit behind it. The base has only this read, so no answer means no merge.
  const last = await prReadiness(fullDeps.gh, v.url).catch(() => null)
  if (!last?.base) return fail(409, "gate_unavailable", { detail: "couldn't read the PR base" })
  if (last.base !== g.base) return fail(409, "base_moved")
  if (p.signal?.aborted) return fail(409, "client_gone")
  const reason = redactSecrets(p.reason).slice(0, REASON_MAX)
  let run: Awaited<ReturnType<GhFn>>
  try {
    run = await fullDeps.gh(["pr", "merge", String(p.pr), "--repo", p.repo, "--squash", "--delete-branch", "--match-head-commit", v.headRefOid])
  } catch (err) {
    return fail(503, "gh_unreachable", { detail: String((err as Error)?.message ?? "").slice(0, 200) })
  }
  const after = await prState(fullDeps.gh, v.url).catch(() => "unknown")
  if (after !== "MERGED") return fail(502, "merge_unverified", { state: after, detail: (run.stderr || run.stdout).trim().slice(0, 200) })
  const taskId = park.taskIds[0] ?? null
  try {
    const summary = `${p.repo}#${p.pr} merged by the brain: ${reason}`.slice(0, 200)
    const meta = { repo: p.repo, pr: p.pr, url: v.url, branch: v.headRefName, head: v.headRefOid, title: v.title.slice(0, 200), reason, tasks: park.taskIds, source: "companion" }
    if (shouldUseDashboard(fullDeps.exec)) {
      await dashboardPostActivity({ agent_slug: BRAIN_AGENT, action: PR_MERGE_ACTION, target_kind: taskId ? "task" : "pr", target_id: taskId ?? v.url, summary, meta })
    } else {
      await fullDeps.exec(
        "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
        [BRAIN_AGENT, PR_MERGE_ACTION, taskId ? "task" : "pr", taskId ?? v.url, summary, JSON.stringify(meta)],
      )
    }
  } catch (err) {
    companionLog(`[brain] pr-merge: activity row failed (${(err as Error)?.name ?? "error"})`)
  }
  fullDeps.event(`Brain merged ${p.repo}#${p.pr} (${v.title.slice(0, 80)}): ${reason}`)
  companionLog(`[brain] pr-merge ${p.repo}#${p.pr} merged at ${v.headRefOid.slice(0, 7)}`)
  return { status: 200, body: { ok: true, merged: true, url: v.url, head: v.headRefOid } }
}

const realDeps: PrMergeDeps = {
  gh: realGh,
  exec: markLiveSqld((sql, args) => dispatchWiring.exec(sql, args)),
  event: (text) => orchEmit(appendTurn("orchestrator", text, null, BRAIN_THREAD)),
  gate: mergeGate,
  humanApproved: (pr) => hasRecentUserMergeApproval(pr),
}

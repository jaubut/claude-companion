import { existsSync } from "node:fs"
import {
  CLAUDE_REVIEW_NORMAL_FLAG,
  CLAUDE_REVIEW_PAUSED_FLAG,
  KIMI_REVIEW_NORMAL_FLAG,
  KIMI_REVIEW_PAUSED_FLAG,
  resolveStatePath,
} from "../lib/agents-home"
import { BRAIN_AGENT, BRAIN_THREAD } from "../lib/brain"
import { companionLog } from "../lib/log"
import { type MergeGateFn, mergeGate } from "../lib/merge-gate"
import { type Turn, appendTurn, getThread } from "../lib/orchestrator-chat"
import { redactSecrets } from "../lib/secret-redact"
import { type GhFn, prReadiness, prState, realGh } from "../lib/triage-pr"
import { type ExecFn, TursoUnreachable } from "../lib/turso"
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
//     humanApproved is true. A tainted park that says `human merge` or a
//     `pr:hold` row is never retired or lifted, including with a client-origin prefix.
//   not_green (409): MERGEABLE + mergeStateStatus CLEAN + every check passed (≥ 1)
//   not_approved (409):
//     - low tier (allowlisted low files): 0 reviews required (any CHANGES still blocks)
//     - normal tier (non-client): Gemini (or historical Codex) VERDICT: APPROVE
//       stamped with the current head sha (or primary Auto-review / Kimi instead when
//       claude-review-normal exists and neither kimi-review-paused nor claude-review-paused is set)
//     - high tier, unmarked PRs, and client-origin PRs: BOTH primary (Auto-review / Kimi) AND Gemini
//       (or Codex) VERDICT: APPROVE stamped with the current head sha
//     - any VERDICT: CHANGES from Auto-review/Kimi/Gemini/Codex on the head or GitHub
//       CHANGES_REQUESTED always blocks merge
//   base read again (409 base_moved / gate_unavailable): the gate's reads are behind all of the above
//   caller still there (409 client_gone): nobody would hear the answer, so nothing merges
// Then `gh pr merge --squash --match-head-commit <checked sha>`: a head pushed
// after the checks makes GitHub refuse. Each merge is a `brain:pr-merge`
// agent_activity row (the machine digest lists them) and a brain-thread event.

export const PR_MERGE_ACTION = "brain:pr-merge"
const REASON_MAX = 300

const AUTO_REVIEW_HEADING = /^\s*🤖 \*\*Auto-review\*\*/u
// Pinned, from the first character: a quote (`>`) or code indent never counts as the heading.
const KIMI_HEADING = /^🌙️? \*\*Kimi review\*\* \(kimi\b/u
const GEMINI_HEADING = /^♊️? \*\*Gemini review\*\* \(agy\b/u
// TODO(gemini-cutover): drop once no open PR is waiting on a Codex review; until then a Codex
// verdict on the current head stands in for the second reviewer.
const CODEX_HEADING = /^\s*🧠 \*\*Codex review\*\*/u
const isPrimaryReviewHeading = (body: string): boolean =>
  AUTO_REVIEW_HEADING.test(body) || KIMI_HEADING.test(body)
/** Files the marker's low tier may cover here: a comment is writable by any agent, so the server checks. Narrower than the shepherd's rule: agent instructions (.md) need a review. */
const LOW_FILE = /^docs\/.+\.md$|^README\.md$|\.test\.ts$|^architecture\.(json|md)$/
const LOW_FILE_LIMIT = 100
const reviewedSha = (sha: string) => `<!-- reviewed-sha: ${sha} -->`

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
  pausedFlag?: string
  kimiPausedFlag?: string
  kimiNormalFlag?: string
  claudeNormalFlag?: string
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
interface Comment { body?: string; author?: { login?: string } | null }
interface PrView {
  state: string; isDraft: boolean; headRefName: string; headRefOid: string; baseRefName: string; mergeable: string; mergeStateStatus: string
  reviewDecision: string; url: string; title: string; author: { login?: string } | null; labels: Array<{ name?: string }>
  statusCheckRollup: Check[]; comments: Comment[]; files: Array<{ path?: string }>
}
const FIELDS = "state,isDraft,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,url,title,author,labels,statusCheckRollup,comments,files"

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
      mergeable: String(v.mergeable ?? ""), mergeStateStatus: String(v.mergeStateStatus ?? ""), reviewDecision: String(v.reviewDecision ?? ""),
      url: String(v.url ?? ""), title: String(v.title ?? ""), author: v.author ?? null,
      labels: Array.isArray(v.labels) ? v.labels : [], statusCheckRollup: Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup : [],
      comments: Array.isArray(v.comments) ? v.comments : [], files: Array.isArray(v.files) ? v.files : [],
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

/** Why the review cascade has not approved this head (empty = approved). */
function notApproved(v: PrView, claudeNormal = false, clientOrigin = false, kimiPaused = false): string[] {
  const out: string[] = []
  const login = v.author?.login
  if (!login || !v.headRefOid) return ["no PR author or head sha"]
  const head = v.comments.filter((c) => c.author?.login === login && String(c.body ?? "").includes(reviewedSha(v.headRefOid))).map((c) => String(c.body))
  const primary = head.filter(isPrimaryReviewHeading)
  const second = head.filter((b) => GEMINI_HEADING.test(b) || CODEX_HEADING.test(b))
  if ([...primary, ...second].some((b) => /VERDICT:\s*CHANGES/i.test(b))) out.push("CHANGES on this head")
  if (v.reviewDecision === "CHANGES_REQUESTED") out.push("GitHub review CHANGES_REQUESTED")
  // The shepherd's newest tier marker (claude-config PR 230); no marker counts as high.
  const tier = v.comments.filter((c) => c.author?.login === login).map((c) => /<!-- review-tier: (\w+) -->/.exec(String(c.body))?.[1]).filter(Boolean).at(-1)
  if (tier === "low" && v.files.length > 0 && v.files.length < LOW_FILE_LIMIT && v.files.every((f) => LOW_FILE.test(String(f.path)))) return out
  // Normal non-client PRs require Gemini (or historical Codex) APPROVE by default; claude-review-normal
  // opts back into primary-only normal-tier review (unless paused). High, unmarked, and client-origin PRs require both.
  const normalPrimaryOnly = claudeNormal && tier === "normal" && !clientOrigin
  const normalGeminiOnly = !claudeNormal && tier === "normal" && !clientOrigin
  if (!normalGeminiOnly && !primary.some((b) => /VERDICT:\s*APPROVE/i.test(b))) {
    out.push(
      kimiPaused
        ? `no Auto-review / Kimi APPROVE on this head (${KIMI_REVIEW_PAUSED_FLAG})`
        : "no Auto-review / Kimi APPROVE on this head",
    )
  }
  if (!normalPrimaryOnly && !second.some((b) => /VERDICT:\s*APPROVE/i.test(b))) out.push("no Gemini (or Codex) APPROVE on this head")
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
  const parkPromise = canCheckPark
    ? parked(fullDeps.exec, v, humanApproved, cardApproved).then(
        (ok) => ({ ok: true as const, value: ok }),
        (err: unknown) => ({ ok: false as const, err }),
      )
    : null
  const [g, parkRes] = await Promise.all([
    fullDeps.gate(fullDeps, {
      url: v.url,
      approved: cardApproved,
      ...(cardApproved
        ? { head: { url: v.url, sha: v.headRefOid, base: v.baseRefName, labels: v.labels.map((l) => String(l.name ?? "")) } }
        : {}),
    }),
    parkPromise,
  ])
  if (!g.ok) return fail(g.status, g.error, g.extra)
  if (g.head !== v.headRefOid) return fail(409, "head_moved")
  if (g.base !== v.baseRefName) return fail(409, "base_moved")
  if (v.isDraft) return fail(409, "draft")
  if (!/^dispatch\/[\w.-]+$/.test(v.headRefName) || !parkRes) return fail(403, "not_agent_branch", { branch: v.headRefName })
  if (!parkRes.ok) {
    const err = parkRes.err
    companionLog(`[brain] pr-merge: turso ${err instanceof TursoUnreachable ? err.message : (err as Error)?.name ?? "error"}`)
    return fail(503, "turso_unreachable")
  }
  const park = parkRes.value
  if (park.reasons.length) return fail(403, "parked", { reasons: park.reasons })
  const red = notGreen(v)
  if (red.length) return fail(409, "not_green", { reasons: red })
  if (!humanApproved) {
    const kimiPaused = existsSync(fullDeps.kimiPausedFlag ?? resolveStatePath(KIMI_REVIEW_PAUSED_FLAG))
    const claudePaused = existsSync(fullDeps.pausedFlag ?? resolveStatePath(CLAUDE_REVIEW_PAUSED_FLAG))
    const kimiNormal = !kimiPaused && existsSync(fullDeps.kimiNormalFlag ?? resolveStatePath(KIMI_REVIEW_NORMAL_FLAG))
    const claudeNormal =
      kimiNormal || (!kimiPaused && !claudePaused && existsSync(fullDeps.claudeNormalFlag ?? resolveStatePath(CLAUDE_REVIEW_NORMAL_FLAG)))
    const unapproved = notApproved(v, claudeNormal, park.clientOrigin, kimiPaused)
    if (unapproved.length) return fail(409, "not_approved", { reasons: unapproved, head: v.headRefOid })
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
    await fullDeps.exec(
      "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
      [BRAIN_AGENT, PR_MERGE_ACTION, taskId ? "task" : "pr", taskId ?? v.url, `${p.repo}#${p.pr} merged by the brain: ${reason}`.slice(0, 200),
        JSON.stringify({ repo: p.repo, pr: p.pr, url: v.url, branch: v.headRefName, head: v.headRefOid, title: v.title.slice(0, 200), reason, tasks: park.taskIds, source: "companion" })],
    )
  } catch (err) {
    companionLog(`[brain] pr-merge: activity row failed (${(err as Error)?.name ?? "error"})`)
  }
  fullDeps.event(`Brain merged ${p.repo}#${p.pr} (${v.title.slice(0, 80)}): ${reason}`)
  companionLog(`[brain] pr-merge ${p.repo}#${p.pr} merged at ${v.headRefOid.slice(0, 7)}`)
  return { status: 200, body: { ok: true, merged: true, url: v.url, head: v.headRefOid } }
}

const realDeps: PrMergeDeps = {
  gh: realGh,
  exec: (sql, args) => dispatchWiring.exec(sql, args),
  event: (text) => orchEmit(appendTurn("orchestrator", text, null, BRAIN_THREAD)),
  gate: mergeGate,
  humanApproved: (pr) => hasRecentUserMergeApproval(pr),
}

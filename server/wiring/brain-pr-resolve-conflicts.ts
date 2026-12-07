import { BRAIN_AGENT, BRAIN_THREAD } from "../lib/brain"
import { CONFLICT_RESOLVER_MODEL, buildConflictResolverPrompt, conflictTaskId } from "../lib/conflict-resolver"
import { dashboardPostActivity } from "../lib/dashboard-activity"
import { markLiveSqld, shouldUseDashboard } from "../lib/dashboard-client"
import { companionLog } from "../lib/log"
import { appendTurn } from "../lib/orchestrator-chat"
import { hasLedgerApproval } from "../lib/pr-review-ledger"
import { redactSecrets } from "../lib/secret-redact"
import { type GhFn, realGh } from "../lib/triage-pr"
import { TLS_SQLD_UNREACHABLE, type ExecFn } from "../lib/tls-sqld"
import type { DispatchTaskInput } from "../lib/worker-supervisor"
import { REASON_MAX } from "./brain-pr-close"
import { hasRecentUserMergeApproval } from "./brain-pr-merge"
import { parked } from "./brain-pr-park"
import { dispatchWiring } from "./dispatch"
import { orchEmit } from "./orchestrator"

// bin/pr-resolve-conflicts (POST /hooks/brain/pr-resolve-conflicts): a conflicting agent PR gets a fresh, neutral
// Gemini (gemini-4-carbon-high) worker on a fresh branch at its head (it pushes to the head), never a resumed builder session. Every check is made here from
// GitHub and the notes DB, never from the caller's word:
//   repo jaubut/* (403 not_own_repo) · open (409 not_open) · head `dispatch/*` (403 not_agent_branch) ·
//   not a fork (403 cross_repository) · base plain ref characters (403 unsafe_base) ·
//   no client origin (403 client_origin), no live park or hold (403 parked) ·
//   notes DB (GCP tls-sqld) must answer (503 tls_sqld_unreachable) ·
//   mergeable CONFLICTING (409 not_conflicting when MERGEABLE; 409 mergeable_unknown when UNKNOWN after one retry).
// The worker merges the base into the head locally and pushes the head branch; the new head has no
// ledger review yet, so bin/pr-merge answers not_approved until the cascade reviews it again.

export const PR_RESOLVE_ACTION = "brain:pr-resolve-conflicts"
const UNKNOWN_RETRY_MS = 3_000

interface ResolveInput { repo: string; pr: number; reason: string }
interface ResolveDeps {
  gh: GhFn; exec: ExecFn; event(text: string): void; sleep(ms: number): Promise<unknown>; humanApproved?(pr: number, repo: string): boolean
  dispatch(input: DispatchTaskInput): Promise<{ ok: true } | { ok: false; status: number; error: string }>
}
interface Out { status: number; body: Record<string, unknown> }
interface PrView {
  state: string; headRefName: string; baseRefName: string; headRefOid: string; mergeable: string; url: string; title: string
  labels: Array<{ name?: string }>; isCrossRepository: boolean
}
/** The base lands in the resolver's git commands: plain ref characters only, no `..`. */
const SAFE_BASE_RE = /^(?!.*\.\.)[\w./-]{1,200}$/

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): Out => ({ status, body: { ok: false, error, ...extra } })

async function view(gh: GhFn, p: ResolveInput): Promise<PrView | Out> {
  let r: Awaited<ReturnType<GhFn>>
  try {
    r = await gh(["pr", "view", String(p.pr), "--repo", p.repo, "--json", "state,headRefName,baseRefName,headRefOid,mergeable,url,title,labels,isCrossRepository"])
  } catch (err) {
    return fail(503, "gh_unreachable", { detail: String((err as Error)?.message ?? "").slice(0, 200) })
  }
  if (r.code !== 0) return fail(404, "pr_not_found", { detail: r.stderr.trim().slice(0, 200) })
  try {
    const v = JSON.parse(r.stdout) as Partial<PrView>
    return {
      state: String(v.state ?? ""), headRefName: String(v.headRefName ?? ""), baseRefName: String(v.baseRefName ?? ""), headRefOid: String(v.headRefOid ?? ""),
      mergeable: String(v.mergeable ?? ""), url: String(v.url ?? ""), title: String(v.title ?? ""), labels: Array.isArray(v.labels) ? v.labels : [],
      isCrossRepository: v.isCrossRepository !== false, // absent reads as a fork: refused
    }
  } catch {
    return fail(502, "gh_bad_json")
  }
}

export async function resolveAgentPrConflicts(p: ResolveInput, deps: ResolveDeps = realDeps): Promise<Out> {
  // The worker pushes to jaubut/<repo>: only a PR of that repo, from that repo, is resolved.
  if (p.repo.split("/")[0] !== "jaubut") return fail(403, "not_own_repo")
  let v = await view(deps.gh, p)
  if ("status" in v) return v
  if (v.state !== "OPEN") return fail(409, "not_open", { state: v.state })
  if (!/^dispatch\/[\w.-]+$/.test(v.headRefName)) return fail(403, "not_agent_branch", { branch: v.headRefName })
  const humanApproved = deps.humanApproved?.(p.pr, p.repo) === true
  let park: Awaited<ReturnType<typeof parked>>
  try {
    // A live pr:approved-merge ledger row lifts the park exactly like a human ok.
    const ledgerApproved = await hasLedgerApproval(deps.exec, v.url, v.headRefOid)
    park = await parked(deps.exec, v, humanApproved || ledgerApproved)
  } catch (err) {
    companionLog(`[brain] pr-resolve-conflicts: tls-sqld ${(err as Error)?.name ?? "error"}`)
    return fail(503, TLS_SQLD_UNREACHABLE)
  }
  if (park.clientOrigin) return fail(403, "client_origin")
  if (park.reasons.length) return fail(403, "parked", { reasons: park.reasons })
  if (v.mergeable === "UNKNOWN") {
    // GitHub computes mergeability lazily: ask once more before giving up.
    await deps.sleep(UNKNOWN_RETRY_MS)
    const again = await view(deps.gh, p)
    if ("status" in again) return again
    if (again.state !== "OPEN") return fail(409, "not_open", { state: again.state })
    if (again.headRefName !== v.headRefName || again.headRefOid !== v.headRefOid) return fail(409, "head_moved", { branch: again.headRefName })
    v = again
  }
  if (v.isCrossRepository) return fail(403, "cross_repository")
  if (!SAFE_BASE_RE.test(v.baseRefName)) return fail(403, "unsafe_base", { base: v.baseRefName.slice(0, 100) })
  if (v.mergeable === "UNKNOWN") return fail(409, "mergeable_unknown")
  if (v.mergeable !== "CONFLICTING") return fail(409, "not_conflicting", { mergeable: v.mergeable })

  const reason = redactSecrets(p.reason).slice(0, REASON_MAX)
  const taskId = conflictTaskId(p.repo, p.pr, v.headRefOid)
  const run = await deps.dispatch({
    taskId, repo: p.repo.split("/")[1]!, family: "gemini", model: CONFLICT_RESOLVER_MODEL, mode: "auto",
    title: `Resolve conflicts: ${v.title}`.slice(0, 200), targetBranch: v.headRefName, targetPrUrl: v.url,
    prompt: buildConflictResolverPrompt({ ...p, reason, url: v.url, title: v.title, headRefName: v.headRefName, baseRefName: v.baseRefName, headRefOid: v.headRefOid }),
  }).catch((err: unknown) => ({ ok: false as const, status: 500, error: String((err as Error)?.message ?? err).slice(0, 200) }))
  if (!run.ok) {
    if (run.error === "task_already_running") return fail(409, "already_resolving", { taskId })
    if (run.error === "target_task_exists") return fail(409, "already_attempted", { taskId })
    return fail(502, "dispatch_failed", { detail: run.error.slice(0, 200) })
  }
  try {
    const summary = `${p.repo}#${p.pr} conflict resolver dispatched: ${reason}`.slice(0, 200)
    const meta = { repo: p.repo, pr: p.pr, url: v.url, branch: v.headRefName, base: v.baseRefName, head: v.headRefOid, taskId, reason, source: "companion" }
    if (shouldUseDashboard(deps.exec)) {
      await dashboardPostActivity({ agent_slug: BRAIN_AGENT, action: PR_RESOLVE_ACTION, target_kind: "pr", target_id: v.url, summary, meta })
    } else {
      await deps.exec(
        "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
        [BRAIN_AGENT, PR_RESOLVE_ACTION, "pr", v.url, summary, JSON.stringify(meta)],
      )
    }
  } catch (err) {
    companionLog(`[brain] pr-resolve-conflicts: activity row failed (${(err as Error)?.name ?? "error"})`)
  }
  deps.event(`Brain dispatched a neutral conflict resolver (${taskId}) for ${p.repo}#${p.pr} (${v.title.slice(0, 80)}): ${reason}`)
  companionLog(`[brain] pr-resolve-conflicts ${p.repo}#${p.pr} ${v.headRefOid.slice(0, 7)} → ${taskId}`)
  return { status: 200, body: { ok: true, dispatched: true, taskId, url: v.url, branch: v.headRefName, head: v.headRefOid } }
}

const realDeps: ResolveDeps = {
  gh: realGh,
  exec: markLiveSqld((sql, args) => dispatchWiring.exec(sql, args)),
  event: (text) => orchEmit(appendTurn("orchestrator", text, null, BRAIN_THREAD)),
  sleep: (ms) => Bun.sleep(ms),
  humanApproved: (pr) => hasRecentUserMergeApproval(pr),
  // Lazy: the supervisor loads its state file on import, which a gate test never wants.
  dispatch: async (input) => (await import("./worker-mcp")).workerSupervisor.dispatchTask(input),
}

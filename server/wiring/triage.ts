import type { Database } from "bun:sqlite"
import type { BodySnapshot } from "../lib/body"
import { type DispatchTask, type WriteOutcome, cancelDispatchTask, getDispatchTask, requeueTask, unblockTask } from "../lib/dispatch-tasks"
import { type InvestigationStore, isProblemState } from "../lib/body-investigate"
import type { ConsiderInput, RequestOutcome } from "../lib/body-investigate-engine"
import { systemOne } from "../lib/jev"
import { companionLog } from "../lib/log"
import { type MergeGateFn, mergeGate } from "../lib/merge-gate"
import { runBrainCall } from "../lib/orchestrator-brain"
import { appendTurn, getTask, listProposals } from "../lib/orchestrator-chat"
import { getChannel } from "../lib/orchestrator-channels"
import { GENERAL_CHANNEL, db } from "../lib/orchestrator-db"
import { type Phrase, type ResolvingItem, type Severity, type SourceItem, type TriageOption, approvalSummary, clip, expiredDigest, phrasePrompt } from "../lib/triage"
import { type ExecOutcome, type TriageEngine, type TriageResolverHook, createTriageEngine } from "../lib/triage-engine"
import { type GhFn, type PrReadiness, closePr, holdReason, mergePr, prReadiness, realGh } from "../lib/triage-pr"
import { type ApprovedPr, type BodyLookup, NEEDS_HUMAN, bodySources, latestProposals, prApprovals, prGone, prSources, proposalSource, queryPrRows, taskSource, taskSources } from "../lib/triage-sources"
import { type TriageStore, createTriageStore } from "../lib/triage-store"
import { activityToRow, dashboardListActivity, dashboardMaxActivityId, dashboardPostActivity } from "../lib/dashboard-activity"
import { companionDbBackend, shouldUseDashboard } from "../lib/dashboard-client"
import { dashboardListMine, dashboardSetMineDone, dashboardSetMineDue } from "../lib/dashboard-reads"
import { listMine, setDone, setDue } from "../lib/my-tasks"
import { type MyTaskTriage, createMyTaskTriage } from "../lib/mytask-triage"
import { PollBackoff } from "../lib/poll-backoff"
import { sqldExec, sqldQuery } from "../lib/tls-sqld"
import { type RepoEntry, repoEntriesSafe, repoNameFor } from "../lib/live-repo"
import { HOST_INFO, broadcast as wsBroadcast } from "../state"
import { bodySnapshot } from "./body"
import { bodyFixStore, bodyInvestigator, investigationStore } from "./body-investigate"
import { type DispatchWiring, dispatchWiring, onDispatchPolled } from "./dispatch"
import { onTaskEmitted, orchEmit, setTriageDigest, writeCtx } from "./orchestrator"
import { approveProposal, rejectProposal, reviseProposal } from "./proposals"
import { type LiveResolver, type ResolverLiveOpts, createLiveResolver, repoMapSelfCheck, startResolverDigest } from "./resolver"
import { type RepoRunnerDeps, sweepInterruptedRuns } from "./triage-repos"
import { resolverConfig } from "../lib/resolver"
import { ownsTrips } from "./trips"
import { type OutboundSender, type OutboundStore, createOutboundStore, currentOutbound, executeOutbound, outboundSource } from "../lib/outbound"
import { gmailSender, outboundStore } from "./outbound"

// Brain triage, live instance (docs/orchestrator-triage-api.md): collectors
// over the poller snapshot, local proposals, notes DB PR rows and the Body
// investigation store; one lean sonnet call per new/changed item; Jev for
// severity; every option executed through the existing guarded paths.

export const PR_ROWS_TTL_MS = 60_000
/** A PR card's mergeable state is re-read from GitHub at most this often (stale "safe to merge" cards). */
export const PR_READY_TTL_MS = 2 * 60_000
export const JEV_MIN_CONF = 0.7
const TRIAGE_MODEL = process.env.COMPANION_TRIAGE_MODEL || "gemini-4-carbon-low"

export interface LiveTriageOpts {
  dispatch?: DispatchWiring
  db?: Database
  store?: TriageStore
  gh?: GhFn
  /** The merge gate; default = the real one (no env switch: a host without it refuses every merge). */
  gate?: MergeGateFn
  /** Raw model text for a prompt; default = the lean `claude -p` (never under `bun test`). */
  model?: (prompt: string) => Promise<string | null>
  /** Severity pre-classifier; default = Jev, off with COMPANION_TRIAGE_JEV=0. */
  severity?: (src: SourceItem, phrase: Phrase) => Promise<Severity | null>
  investigations?: () => InvestigationStore
  consider?: (input: ConsiderInput) => Promise<RequestOutcome>
  body?: BodySnapshot
  /** Overdue cards for Jeremie's own tasks (source `mytask`); default = live on the store host, none elsewhere. */
  mytasks?: Pick<MyTaskTriage, "collect" | "current" | "execute"> | null
  broadcast?: (frame: Record<string, unknown>) => void
  now?: () => number
  /** The Opus resolver; default = the live one on the store host (never under `bun test`), null = off. */
  resolver?: TriageResolverHook | null
  /** Build the live resolver anyway (tests), with seam overrides (e.g. a mock model). */
  resolverLive?: ResolverLiveOpts
  /** Source `outbound`: its store and sender; default = companion.db + gmail.py; null = off. */
  outbound?: { store: OutboundStore; sender: OutboundSender } | null
}

function defaultModel(prompt: string): Promise<string | null> {
  if (process.env.NODE_ENV === "test") return Promise.resolve(null)
  return runBrainCall(TRIAGE_MODEL, prompt)
}

async function jevSeverity(src: SourceItem, phrase: Phrase): Promise<Severity | null> {
  if (src.source === "mytask" || src.source === "outbound") return null
  if (process.env.COMPANION_TRIAGE_JEV?.trim() === "0" || process.env.NODE_ENV === "test") return null
  const out = await systemOne(
    { source: src.source, title: src.title, project: src.project, problem: phrase.problem, facts: src.facts },
    {
      severity: {
        type: "choice",
        instructions: "How soon must Jeremie (a one-person studio owner) act on this item from his work queue?",
        criteria: {
          urgent: "something is broken for a client or in production, money or a deadline is at stake, or a security fix waits",
          normal: "ordinary work waiting for a decision",
          low: "can wait days; housekeeping or an internal nice-to-have",
        },
      },
    },
  )
  if (!out.ok) return null
  const a = out.answers.severity
  return a?.type === "choice" && a.confidence >= JEV_MIN_CONF && (a.choice === "urgent" || a.choice === "normal" || a.choice === "low") ? a.choice : null
}

/** "Opus" → "", "Opus (your Yes on dash)" (a delegated run, lib/resolver-work.ts) → " (your Yes on dash)"; null = not Opus. */
function opusNote(by: string): string | null {
  if (by === "Opus") return ""
  return by.startsWith("Opus (") ? ` ${by.slice("Opus ".length)}` : null
}

/** `by` = who acted: "triage" (Jeremie's tap), "Opus" (the resolver) or "Opus (your Yes on <repo>)" (his Yes, delegated). */
export function actionTurn(kind: string, t: DispatchTask, answer: string | null, by = "triage"): string {
  const who = `[${t.id.slice(0, 8)}] ${t.agent ?? "agent"} — ${t.title}`
  const yes = opusNote(by)
  if (yes !== null) {
    if (kind === "cancel") return `🤖 Opus cancelled ${who}${yes}`
    if (kind === "requeue") return `🤖 Opus requeued ${who}${yes}`
    return `🤖 Opus answered ${who}${yes}\nAnswer: ${(answer ?? "").slice(0, 500)}`
  }
  if (kind === "cancel") return `cancelled ${who} (${by})`
  if (kind === "requeue") return `requeued ${who} (${by})`
  return `unblocked ${who} (${by})\nAnswer: ${(answer ?? "").slice(0, 500)}`
}

/**
 * The unblock answer keeps the blocker's `how-to: RES-…` ref: the requeue clears
 * dispatch_blocker, so the next run finds the how-to note only through the description.
 */
export function withHowTo(answer: string, blocker: string | null | undefined): string {
  const ref = /how-to:\s*(RES-[A-Z0-9]{4,8})\b/.exec(blocker ?? "")?.[1]
  return ref && !answer.includes(ref) ? `${answer.trim()} (how-to: ${ref})` : answer
}

export function createLiveTriage(opts: LiveTriageOpts = {}): TriageEngine {
  const dispatch = opts.dispatch ?? dispatchWiring
  const store = opts.store ?? createTriageStore(opts.db ?? db)
  const gh = opts.gh ?? realGh
  const gate = opts.gate ?? mergeGate
  const model = opts.model ?? defaultModel
  const investigations = opts.investigations ?? investigationStore
  const consider = opts.consider ?? ((input: ConsiderInput) => bodyInvestigator().consider(input))
  const body = opts.body ?? bodySnapshot
  const now = opts.now ?? Date.now
  const mytasks = opts.mytasks !== undefined ? opts.mytasks
    : ownsTrips() && process.env.NODE_ENV !== "test"
      ? createMyTaskTriage({
        query: sqldQuery,
        exec: sqldExec,
        list: () => (companionDbBackend() === "dashboard" ? dashboardListMine() : listMine(sqldQuery)),
        markDone: (id, done) => (companionDbBackend() === "dashboard" ? dashboardSetMineDone(id, done) : setDone(sqldExec, id, done)),
        markDue: (id, due) => (companionDbBackend() === "dashboard" ? dashboardSetMineDue(id, due) : setDue(sqldExec, id, due)),
        log: companionLog,
        onWrite: () => wsBroadcast({ type: "tasks_changed", why: "triage" }),
      })
      : null
  const outbound = opts.outbound !== undefined ? opts.outbound
    : { store: opts.db ? createOutboundStore(opts.db) : outboundStore(), sender: gmailSender }
  let prCache: { at: number; items: SourceItem[] } | null = null
  const prBackoff = new PollBackoff()
  const dropPrCache = () => { prCache = null; prBackoff.succeeded() }
  prCacheDrop.set(dispatch, dropPrCache)
  let approved: ResolvingItem[] = []
  const readyCache = new Map<string, { at: number; ready: PrReadiness | null }>()

  async function readyOf(url: string): Promise<PrReadiness | null> {
    const hit = readyCache.get(url)
    if (hit && now() - hit.at < PR_READY_TTL_MS) return hit.ready
    const ready = await prReadiness(gh, url, true).catch(() => null)
    readyCache.set(url, { at: now(), ready })
    return ready
  }

  /** The card carries GitHub's mergeable state now (facts only: the item version does not move); null = GitHub says merged/closed. */
  async function withReadiness(src: SourceItem): Promise<SourceItem | null> {
    if (src.ref.source !== "pr") return src
    const ready = await readyOf(src.ref.prUrl)
    // A done task's card needs GitHub to answer: unknown (gh down) drops it, or every old park would come back.
    if (!ready) return src.hints?.taskDone ? null : src
    if (prGone(ready.state)) return null
    const hold = holdReason(ready)
    const mergeable = hold === "conflict" ? "CONFLICTING" : ready.mergeable
    return { ...src, facts: { ...src.facts, ...(mergeable ? { mergeable } : {}), ...(ready.checks !== "none" ? { checks: ready.checks } : {}) } }
  }

  async function approvedRow(a: ApprovedPr): Promise<ResolvingItem | null> {
    const ready = await readyOf(a.url)
    if (prGone(ready?.state)) return null
    const reason = ready ? holdReason(ready) : a.reason
    const summary = approvalSummary(reason)
    return {
      id: a.id, source: "pr", title: clip(`${summary} · ${a.title}`, 120), project: a.project, repo: a.repo,
      resolver: { status: "queued", summary, model: "pr-shepherd", finishedAt: null },
      approval: { state: "approved_pending", reason, approvedAt: a.approvedAt, approvedHeadSha: a.approvedHeadSha },
    }
  }

  async function prItems(fresh = false): Promise<SourceItem[]> {
    if (!fresh && prCache && now() - prCache.at < PR_ROWS_TTL_MS) return prCache.items
    if (!fresh && prBackoff.blocked(now())) return prCache?.items ?? []
    try {
      const rows = await queryPrRows(dispatch.query, await dispatch.columns())
      const items = (await Promise.all(prSources(rows, now()).map(withReadiness))).filter((s): s is SourceItem => !!s)
      approved = (await Promise.all(prApprovals(rows, now()).map(approvedRow))).filter((r): r is ResolvingItem => !!r)
      prCache = { at: now(), items }
      if (prBackoff.succeeded()) companionLog("[triage] PR rows recovered")
      return items
    } catch (err) {
      const { failures, retryMs } = prBackoff.failed(now())
      if (fresh) throw err
      companionLog(`[triage] PR rows unavailable (${(err as Error)?.message ?? "error"}; failure ${failures}; retry in ${Math.ceil(retryMs / 1000)}s) — keeping the last list`)
      return prCache?.items ?? []
    }
  }

  async function bodyLookup(): Promise<BodyLookup> {
    const snap = await body.get().catch(() => null)
    const byId = new Map((snap?.components ?? []).map((c) => [c.id, c]))
    return {
      isProblem: (id) => (byId.has(id) ? isProblemState(byId.get(id)!.state) : null),
      criticality: (id) => (byId.get(id)?.criticality == null ? null : String(byId.get(id)!.criticality)),
    }
  }

  /**
   * The one repo lookup (docs/orchestrator-triage-api.md#repo): dispatch-run's routing over
   * REPO_MAP, read once per pass by the caller. Display only: never touches `version`. Never throws.
   */
  function repoOf(input: { text: string; noteId?: string | null; noteTitle?: string | null; cwd?: string | null }, entries: RepoEntry[]): string | null {
    try {
      const noteHay = input.noteId ? `${input.noteId} ${input.noteTitle ?? ""}` : null
      return repoNameFor({ text: input.text, noteHay, cwd: input.cwd ?? null }, entries)
    } catch {
      return null
    }
  }

  function proposalItem(taskId: string, entries: RepoEntry[] = repoEntriesSafe()): SourceItem | null {
    const t = getTask(taskId)
    if (!t) return null
    const ch = getChannel(t.threadId)
    const src = proposalSource(t, { channelName: ch?.name ?? null, project: ch?.noteTitle ?? null, macFix: bodyFixStore.card(t.taskId)?.host === "mac" })
    if (!src) return null
    return { ...src, repo: repoOf({ text: t.prompt, noteId: t.noteId || ch?.noteId, noteTitle: ch?.noteTitle, cwd: t.cwd }, entries) }
  }

  async function collect(): Promise<SourceItem[]> {
    const entries = repoEntriesSafe()
    const snapshot = dispatch.snapshot() ?? []
    const byId = new Map(snapshot.map((t) => [t.id, t]))
    const tasks = taskSources(snapshot, (t) => dispatch.threadIdFor(t)).map((s) => {
      const t = s.ref.source === "task" ? byId.get(s.ref.taskId) : undefined
      if (!t) return s
      return { ...s, repo: repoOf({ text: t.title, noteId: t.noteId, noteTitle: t.projectTitle }, entries) }
    })
    const proposals = latestProposals(listProposals(), (id) => bodyFixStore.card(id)?.componentId ?? null)
      .map((t) => proposalItem(t.taskId, entries)).filter((s): s is SourceItem => !!s)
    const [prs, lookup, mine] = await Promise.all([
      prItems(), bodyLookup(), mytasks ? mytasks.collect() : Promise.resolve([]),
    ])
    const outs = outbound ? outbound.store.listProposed().map(outboundSource) : []
    return [...tasks, ...proposals, ...prs, ...bodySources(investigations(), now(), lookup), ...mine, ...outs]
  }

  async function current(src: SourceItem): Promise<SourceItem | null> {
    const ref = src.ref
    if (ref.source === "task") {
      const found = await getDispatchTask(dispatch.query, await dispatch.columns(), ref.taskId)
      if (!found) return null
      if (found.task.updatedAtRaw !== dispatch.cached(ref.taskId)?.updatedAtRaw) dispatch.applyLocal(found.task)
      return taskSource(found.task, dispatch.threadIdFor(found.task))
    }
    if (ref.source === "proposal") return proposalItem(ref.taskId)
    if (ref.source === "pr") return (await prItems(true)).find((p) => p.refId === src.refId) ?? null
    if (ref.source === "mytask") return mytasks ? mytasks.current(src) : null
    if (ref.source === "outbound") return outbound ? currentOutbound(outbound.store, ref.outboundId) : null
    return bodySources(investigations(), now(), await bodyLookup()).find((b) => b.refId === src.refId) ?? null
  }

  async function phrase(src: SourceItem): Promise<string | null> {
    if (src.source === "mytask" || src.source === "outbound") return null // deterministic card (lib/triage.ts), no model call
    let item = src
    if (src.ref.source === "task") {
      const found = await getDispatchTask(dispatch.query, await dispatch.columns(), src.ref.taskId).catch(() => null)
      if (found?.description) item = { ...src, facts: { ...src.facts, description: clip(found.description, 1500) } }
    }
    return model(phrasePrompt(item))
  }

  async function taskWrite(kind: "answer" | "requeue" | "cancel", src: SourceItem, text: string | null, by: string): Promise<ExecOutcome> {
    if (src.ref.source !== "task") return { kind: "error", status: 400, error: "wrong_source" }
    const ctx = await writeCtx(dispatch, src.ref.channel)
    const out: WriteOutcome = kind === "cancel" ? await cancelDispatchTask(ctx, src.ref.taskId)
      : kind === "requeue" ? await requeueTask(ctx, src.ref.taskId, src.ref.status)
      : await unblockTask(ctx, src.ref.taskId, withHowTo(text ?? "", src.facts.blocker))
    if (!out.ok) {
      if (out.error !== "no_such_task") dispatch.applyLocal(out.task)
      return { kind: "stale", reason: out.error }
    }
    dispatch.applyLocal(out.task)
    const channelId = dispatch.threadIdFor(out.task)
    orchEmit(appendTurn("orchestrator", actionTurn(kind, out.task, text, by), out.task.id, channelId))
    return { kind: "done", detail: { dispatchStatus: out.task.status } }
  }

  async function proposalAction(src: SourceItem, option: TriageOption): Promise<ExecOutcome> {
    if (src.ref.source !== "proposal") return { kind: "error", status: 400, error: "wrong_source" }
    const task = getTask(src.ref.taskId)
    if (!task || task.status !== "proposed") return { kind: "stale" }
    const res = option.action.kind === "approve" ? await approveProposal(task, {}, dispatch) : rejectProposal(task, dispatch)
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.ok && json.ok !== false) return { kind: "done", detail: json }
    if (res.status === 409) return { kind: "stale", reason: String(json.error ?? "") }
    const { ok: _ok, error, ...extra } = json
    return { kind: "error", status: res.status, error: String(error ?? "approve_failed"), extra }
  }

  async function requeueBody(src: SourceItem): Promise<ExecOutcome> {
    if (src.ref.source !== "body") return { kind: "error", status: 400, error: "wrong_source" }
    const out = await consider({ componentId: src.ref.componentId, trigger: "manual", force: true })
    if (out.status === "started" || out.status === "forwarded" || out.status === "pending_host") return { kind: "done", detail: { investigation: out.status, id: out.id ?? null } }
    if (out.status === "duplicate") return { kind: "stale", reason: "an investigation is already running" }
    return { kind: "error", status: 409, error: `investigation_${out.status}`, extra: out.reason ? { reason: out.reason } : {} }
  }

  async function prAction(src: SourceItem, kind: "merge" | "close_pr", by: string, signal?: AbortSignal): Promise<ExecOutcome> {
    if (src.ref.source !== "pr") return { kind: "error", status: 400, error: "wrong_source" }
    const target = { taskId: src.ref.taskId, prUrl: src.ref.prUrl, number: src.ref.number }
    const deps = { gh, exec: dispatch.exec, host: HOST_INFO.name }
    const out = kind === "merge" ? await mergePr({ ...deps, gate, signal }, target) : await closePr(deps, target)
    if (out.kind === "queued") {
      dropPrCache()
      readyCache.delete(target.prUrl)
      const cached = dispatch.cached(target.taskId)
      const channelId = cached ? dispatch.threadIdFor(cached) : "general"
      const reason = (out.detail.reason as Parameters<typeof approvalSummary>[0]) ?? null
      orchEmit(appendTurn("orchestrator", `${by === "Opus" ? "🤖 Opus " : ""}approved the merge of ${src.ref.repo}#${target.number} (${by}) — ${approvalSummary(reason).replace(/^Approved — /, "")}\n${target.prUrl}`, target.taskId, channelId))
    }
    if (out.kind === "done") {
      dropPrCache()
      const cached = dispatch.cached(target.taskId)
      const channelId = cached ? dispatch.threadIdFor(cached) : "general"
      const yes = opusNote(by)
      orchEmit(appendTurn("orchestrator", `${yes !== null ? "🤖 Opus " : ""}${kind === "merge" ? "merged" : "closed"} ${src.ref.repo}#${target.number}${yes ?? ` (${by})`}\n${target.prUrl}`, target.taskId, channelId))
      void dispatch.poll()
    }
    return out
  }

  async function execute(src: SourceItem, option: TriageOption, text: string | null, by = "triage", signal?: AbortSignal): Promise<ExecOutcome> {
    const a = option.action
    if (src.ref.source === "outbound") {
      if (a.kind === "snooze") return { kind: "done" }
      return outbound ? executeOutbound({ ...outbound, now }, src, option, text, by) : { kind: "error", status: 400, error: "wrong_source" }
    }
    switch (a.kind) {
      case "answer": return taskWrite("answer", src, a.text, by)
      case "answer_custom": return taskWrite("answer", src, text, by)
      case "requeue": return src.ref.source === "body" ? requeueBody(src) : taskWrite("requeue", src, null, by)
      case "cancel": return taskWrite("cancel", src, null, by)
      case "approve":
        if (src.ref.source === "mytask") return mytasks ? mytasks.execute(src, option) : { kind: "error", status: 400, error: "wrong_source" }
        return proposalAction(src, option)
      case "reject": return proposalAction(src, option)
      case "merge":
      case "close_pr": return prAction(src, a.kind, by, signal)
      case "open_url": return { kind: "done", detail: { url: a.url } }
      case "snooze": return { kind: "done" }
      case "ask_opus": return { kind: "error", status: 409, error: "resolver_disabled" } // the engine handles it before execute
    }
  }

  let engine: TriageEngine | null = null
  // A finished run re-collects (its action moved the source); a start only re-renders.
  const onChange = (finished: boolean) => void (finished ? engine?.refresh() : engine?.render())
  let resolver: TriageResolverHook | null = opts.resolver ?? null
  if (opts.resolverLive) {
    resolver = createLiveResolver({ dispatch, gh, execute, onChange, ...opts.resolverLive }).engine
  } else if (opts.resolver === undefined && ownsTrips() && process.env.NODE_ENV !== "test") {
    liveResolver = createLiveResolver({ dispatch, gh, execute, onChange })
    resolver = liveResolver.engine
  }
  /** The agent_activity row for a TTL-dismissed card (lib/triage-engine.ts expireIdle); Notes DB down → throws, card kept. */
  async function expire(src: SourceItem, idleMs: number): Promise<void> {
    const kind = src.ref.source === "proposal" ? "proposal" : "task"
    const targetId = src.ref.source === "task" || src.ref.source === "proposal" ? src.ref.taskId : src.refId
    const days = Math.floor(idleMs / 86_400_000)
    const summary = clip(`Triage card dismissed after ${days} days idle: ${src.title}`, 200)
    const meta = { itemId: `${src.source}:${src.refId}`, version: src.version, idleDays: days, source: "companion", host: HOST_INFO.name }
    if (shouldUseDashboard(dispatch.exec)) {
      await dashboardPostActivity({ agent_slug: "companion", action: "triage:expired", target_kind: kind, target_id: targetId, summary, meta })
      return
    }
    await dispatch.exec(
      "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
      ["companion", "triage:expired", kind, targetId, summary, JSON.stringify(meta)],
    )
  }

  engine = createTriageEngine({
    collect, current, phrase, execute, store, resolver, expire,
    severity: opts.severity ?? jevSeverity,
    pending: () => approved,
    broadcast: opts.broadcast ?? wsBroadcast,
    now, log: companionLog,
  })
  return engine
}

let liveResolver: LiveResolver | null = null

let live: TriageEngine | null = null
/** The wired instance (built on first use). */
export function triageEngine(): TriageEngine {
  live ??= createLiveTriage()
  return live
}

export const TRIAGE_TICK_MS = 60_000

// ── repo cards: the runner's live seams (wiring/triage-repos.ts) ─────────────

/** Per dispatch wiring: drop the live triage's PR row cache (an unpark must show on the next refresh). */
const prCacheDrop = new WeakMap<DispatchWiring, () => void>()

const metaOf = (raw: unknown): Record<string, unknown> => {
  try {
    const m = JSON.parse(String(raw ?? "{}")) as unknown
    return m && typeof m === "object" && !Array.isArray(m) ? m as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

interface RepoSeamOpts {
  dispatch?: DispatchWiring
  /** The resolver store's markCreated (a rescope is never re-resolved); default = the live resolver's. */
  markCreated?: (taskId: string, now: number) => void
}

/**
 * Jeremie's Yes on a parked PR: hand it back to the shepherd with a human `pr:unpark` (by "manual": the fix
 * budget restarts, every gate applies again — never pr:approved-merge). The park row's url is the one the
 * shepherd reads. Deduped: nothing when the newest pr:* row is already an unpark (or no park is open).
 */
async function unparkPr(dispatch: DispatchWiring, src: SourceItem): Promise<"done" | "already"> {
  if (src.ref.source !== "pr") throw new Error("not a PR")
  const rows = shouldUseDashboard(dispatch.query)
    ? (await dashboardListActivity({ target_kind: "task", target_id: src.ref.taskId, order: "desc", limit: 50 })).filter((r) => r.action.startsWith("pr:")).map(activityToRow)
    : await dispatch.query(
        "SELECT action, meta FROM agent_activity WHERE target_kind = 'task' AND target_id = ? AND action LIKE 'pr:%' ORDER BY id DESC LIMIT 50",
        [src.ref.taskId],
      )
  if (!rows.length || rows[0]!.action === "pr:unpark") return "already"
  const park = rows.find((r) => r.action === NEEDS_HUMAN)
  if (!park) return "already"
  const meta = metaOf(park.meta)
  const url = typeof meta.url === "string" && meta.url ? meta.url : src.ref.prUrl
  const reason = `your Yes on the ${src.repo ?? "repo"} card`
  const summary = clip(`${src.ref.repo}#${src.ref.number} handed back to the PR shepherd: ${reason}`, 200)
  const actMeta = { url, by: "manual", via: "companion-repo-yes", reason, host: HOST_INFO.name }
  if (shouldUseDashboard(dispatch.exec)) {
    await dashboardPostActivity({ agent_slug: "companion", action: "pr:unpark", target_kind: "task", target_id: src.ref.taskId, summary, meta: actMeta })
  } else {
    await dispatch.exec(
      "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, 'pr:unpark', 'task', ?, ?, ?)",
      ["companion", src.ref.taskId, summary, JSON.stringify(actMeta)],
    )
  }
  prCacheDrop.get(dispatch)?.()
  return "done"
}

/** The repo runner's live seams over a dispatch wiring (tests pass their own). */
export function repoSeams(o: RepoSeamOpts = {}): Pick<RepoRunnerDeps, "unparkPr" | "revise" | "rework" | "probe" | "turn"> {
  const dispatch = o.dispatch ?? dispatchWiring
  const markCreated = o.markCreated ?? ((id: string, at: number) => liveResolver?.store.markCreated(id, at))
  return {
    unparkPr: (src) => unparkPr(dispatch, src),
    revise: async (src, title, prompt, why) => (src.ref.source === "proposal" ? reviseProposal(src.ref.taskId, { title, prompt, why }, markCreated, dispatch) : null),
    rework: (prompt) => (process.env.NODE_ENV === "test" ? Promise.resolve(null) : runBrainCall(resolverConfig().model, prompt)),
    probe: async () => {
      if (shouldUseDashboard(dispatch.query)) { await dashboardMaxActivityId(); return }
      await dispatch.query("SELECT 1", [])
    },
    turn: (text) => orchEmit(appendTurn("orchestrator", text, null, GENERAL_CHANNEL)),
  }
}

/** Boot (cli.ts): recompute after every dispatch poll, proposal change and minute; feed the brain digest. */
export function startTriage(): () => void {
  const engine = triageEngine()
  const swept = sweepInterruptedRuns(createTriageStore(db), Date.now())
  if (swept) companionLog(`[repo-cards] ${swept} run(s) a restart interrupted`)
  repoMapSelfCheck(!!liveResolver)
  const offPoll = onDispatchPolled(() => void engine.refresh())
  const offTask = onTaskEmitted(() => void engine.refresh())
  setTriageDigest(() => engine.digest())
  const offDigest = liveResolver ? startResolverDigest(liveResolver.store, (now) => expiredDigest(engine.expiredSince(now - 86_400_000))) : () => {}
  const tick = setInterval(() => void engine.refresh(), TRIAGE_TICK_MS)
  ;(tick as unknown as { unref?: () => void }).unref?.()
  void engine.refresh()
  return () => { offPoll(); offTask(); offDigest(); setTriageDigest(null); clearInterval(tick) }
}

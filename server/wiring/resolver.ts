import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveAgentsHome } from "../lib/agents-home"
import { BODY_CHANNEL, buildComponentDetail } from "../lib/body"
import { bodyQuery } from "../lib/body-sqlite"
import { dashboardPostActivity } from "../lib/dashboard-activity"
import { shouldUseDashboard } from "../lib/dashboard-client"
import { dashboardGetNote, dashboardListNoteTasks } from "../lib/dashboard-reads"
import { type InvestigationResult, localBodyHost, routeFor } from "../lib/body-investigate"
import { knownPaths, runInvestigatorCli } from "../lib/body-investigator"
import { type DispatchWiring } from "../lib/dispatch-poller"
import { NO_REPO_BLOCKER, getDispatchTask, getTaskActivity, routeTask } from "../lib/dispatch-tasks"
import { type RepoMapCheck, type ShFn, checkRepoMap, isDir, localRepoFor, parseRepoMap, readRepoMapSource, realSh, repoForNote, repoMapCheckLine } from "../lib/live-repo"
import { companionLog } from "../lib/log"
import { appendTurn, getTask, listProposals } from "../lib/orchestrator-chat"
import { getChannel } from "../lib/orchestrator-channels"
import { GENERAL_CHANNEL, db as companionDb } from "../lib/orchestrator-db"
import { QUICK_LOOK_ALLOWED, QUICK_LOOK_DISALLOWED } from "../lib/quick-look"
import { type ReadonlySpec, readonlyCwd, runReadonlyClaude } from "../lib/readonly-claude"
import { RESOLVER_SLUG, type ResolverConfig, isSensitivePr, resolverConfig, routable, sensitivePaths } from "../lib/resolver"
import { type ResolverEngine, createResolverEngine, maybeDigest } from "../lib/resolver-engine"
import type { EvidenceBlock, ResolverContext } from "../lib/resolver-prompt"
import { buildBodyResolverPrompt } from "../lib/resolver-prompt"
import { GUARD_WINDOW_MS, type ResolverStore, createResolverStore } from "../lib/resolver-store"
import { type WorkSeams, createResolverWork } from "../lib/resolver-work"
import type { SourceItem, TriageAction, TriageOption } from "../lib/triage"
import type { ExecOutcome } from "../lib/triage-engine"
import type { GhFn } from "../lib/triage-pr"
import type { QueryFn } from "../lib/tls-sqld"
import { bodyReportApplier, investigationStore } from "./body-investigate"
import { proposalHandedOff } from "./brain"
import { orchEmit } from "./orchestrator"
import { HOST_INFO } from "../state"
import { reviseProposal } from "./proposals"

// The Opus resolver, live (docs/orchestrator-triage-api.md#opus-resolver):
// the engine (lib/resolver-engine.ts) + the work (lib/resolver-work.ts) wired
// to the notes DB (evidence, read-only; agent_activity rows), `gh` (read-only review,
// comments), the read-only Opus runner, the triage executor (every write
// through the existing guarded paths) and #General / #Body turns. A PR that
// needs changes goes back to the PR shepherd's fix run (`pr:unpark`); the
// resolver runs no builder itself (docs/one-stream-plan.md, Q2).
// Store host only (wiring/triage.ts decides).

const SYSTEM =
  "You are Opus, the read-only resolver in Jeremie's work queue. You may only read files and run the allowlisted read-only commands; " +
  "anything else is denied. Never edit, write, commit, push, merge, close, comment or delete anything — the server acts on your JSON, " +
  "within its policy. Never print secrets or token values. Finish with ONE JSON object and nothing after it."

export const RESOLVER_ALLOWED: readonly string[] = [
  ...QUICK_LOOK_ALLOWED,
  "Bash(gh pr view *)", "Bash(gh pr diff *)", "Bash(gh pr checks *)", "Bash(gh pr list *)", "Bash(gh pr status*)", "Bash(gh run view *)",
]
export const RESOLVER_DISALLOWED: readonly string[] = [...QUICK_LOOK_DISALLOWED, "Bash(gh * --web*)"]

export function resolverSpec(model: string, addDirs: string[]): ReadonlySpec {
  return { model, system: SYSTEM, settingSources: "", tools: "Read,Grep,Glob,Bash", addDirs, allowed: RESOLVER_ALLOWED, disallowed: RESOLVER_DISALLOWED }
}

/** Jeremie's memory files (standing rules / decisions), readable by the run. */
export function memoryDirs(home: string = process.env.HOME || homedir(), env: Record<string, string | undefined> = process.env, dirOk: (p: string) => boolean = isDir): string[] {
  const listed = env.COMPANION_RESOLVER_MEMORY_DIRS?.split(":").map((d) => d.trim()).filter(Boolean)
  const base = join(home, ".claude", "projects")
  const candidates = listed?.length
    ? listed
    : [join(resolveAgentsHome(env, home), "memory"), join(base, "-Users-jeremieaubut", "memory"), join(base, home.replace(/[/.]/g, "-"), "memory")]
  return [...new Set(candidates)].filter(dirOk)
}

// ── evidence ─────────────────────────────────────────────────────────────────

const PR_JSON = "title,body,state,isDraft,headRefName,baseRefName,files,mergeable,mergeStateStatus,updatedAt,createdAt,statusCheckRollup"
const DIFF_MAX = 60_000

export { localRepoFor }

interface PrView { files?: { path: string; additions: number; deletions: number }[] }

async function noteBlock(q: QueryFn, noteId: string | null | undefined): Promise<{ block: EvidenceBlock | null; title: string | null }> {
  if (!noteId) return { block: null, title: null }
  if (shouldUseDashboard(q)) {
    const n = await dashboardGetNote(noteId).catch(() => null)
    if (!n) return { block: null, title: null }
    const title = n.title || null
    const body = n.body.trim()
    return { block: body ? { label: `Project note ${noteId} (${title ?? ""})`, text: body.slice(0, 6000) } : null, title }
  }
  const [n] = await q("SELECT title, body FROM notes WHERE id = ?", [noteId]).catch(() => [])
  if (!n) return { block: null, title: null }
  const title = String(n.title ?? "") || null
  const body = String(n.body ?? "").trim()
  return { block: body ? { label: `Project note ${noteId} (${title ?? ""})`, text: body.slice(0, 6000) } : null, title }
}

function stateBlock(repo: string | null): EvidenceBlock[] {
  return repo && existsSync(join(repo, "STATE.md")) ? [{ label: "STATE.md", text: `${join(repo, "STATE.md")} — read its Active Decisions before deciding.` }] : []
}

export interface LiveResolverOpts {
  dispatch: DispatchWiring
  gh: GhFn
  /** The triage executor (wiring/triage.ts). */
  execute: (src: SourceItem, option: TriageOption, text: string | null, by: string) => Promise<ExecOutcome>
  store: ResolverStore
  sh?: ShFn
}

export function liveSeams(o: LiveResolverOpts): WorkSeams {
  const q = o.dispatch.query
  const sh = o.sh ?? realSh
  const bodyPaths = new Map<string, { state: string; cwd: string | null; repo: boolean }>()

  async function gatherTask(taskId: string, blocks: EvidenceBlock[]): Promise<{ repo: string | null; text: string; noteTitle: string | null; noteId: string | null }> {
    const found = await getDispatchTask(q, await o.dispatch.columns(), taskId)
    if (!found) return { repo: null, text: "", noteTitle: null, noteId: null }
    blocks.push({ label: "Task description (the worker's brief; earlier answers appear as [unblock …] lines)", text: found.description || "(empty)" })
    const acts = await getTaskActivity(q, taskId).catch(() => [])
    if (acts.length) blocks.push({ label: "Task activity (newest first)", text: acts.map((a) => `${a.ts} ${a.action}: ${a.summary ?? ""}`).join("\n") })
    const note = await noteBlock(q, found.task.noteId)
    if (note.block) blocks.push(note.block)
    return { repo: repoForNote(found.task.noteId, note.title ?? found.task.projectTitle), text: found.task.title, noteTitle: note.title, noteId: found.task.noteId }
  }

  async function gh(args: string[]): Promise<string> {
    const r = await o.gh(args).catch(() => null)
    return r ? (r.stdout || r.stderr).trim() : ""
  }

  async function gather(src: SourceItem): Promise<ResolverContext> {
    const blocks: EvidenceBlock[] = []
    const ctx: ResolverContext = { repo: null, readableDirs: memoryDirs(), blocks, sensitivePaths: [], sensitive: false, rescuedBefore: false }
    const ref = src.ref
    if (ref.source === "task") {
      ctx.repo = (await gatherTask(ref.taskId, blocks)).repo
      if (NO_REPO_BLOCKER.test(src.facts.blocker ?? "")) ctx.repos = repoNames()
    } else if (ref.source === "pr") {
      const t = await gatherTask(ref.taskId, blocks)
      const raw = await gh(["pr", "view", ref.prUrl, "--json", PR_JSON])
      let view: PrView = {}
      try { view = JSON.parse(raw) as PrView } catch { blocks.push({ label: "gh pr view (unparsed)", text: raw.slice(0, 4000) }) }
      const paths = (view.files ?? []).map((f) => f.path)
      ctx.sensitivePaths = sensitivePaths(paths)
      ctx.sensitive = isSensitivePr(paths, src.facts.reason ?? "")
      ctx.rescuedBefore = o.store.hadAction(`pr:${src.refId}`, "fix")
      if (raw) blocks.push({ label: "gh pr view --json", text: raw.slice(0, 8000) })
      const checks = await gh(["pr", "checks", ref.prUrl])
      if (checks) blocks.push({ label: "gh pr checks", text: checks.slice(0, 4000) })
      const diff = await gh(["pr", "diff", ref.prUrl])
      if (diff) blocks.push({ label: "gh pr diff", text: diff.length > DIFF_MAX ? `${diff.slice(0, DIFF_MAX)}\n…(diff truncated — use gh pr diff for the rest)` : diff })
      ctx.repo = t.repo && (await sh("git", ["-C", t.repo, "remote", "get-url", "origin"], { cwd: t.repo, timeoutMs: 10_000 })).out.toLowerCase().includes(ref.repo.toLowerCase())
        ? t.repo : await localRepoFor(ref.repo, `${t.noteId ?? ""} ${t.noteTitle ?? ""}`, sh)
    } else if (ref.source === "proposal") {
      const t = getTask(ref.taskId)
      if (t) {
        blocks.push({ label: "Proposed worker prompt", text: t.prompt }, { label: "Why the brain proposed it", text: t.reasoning ?? "" })
        const others = listProposals().filter((p) => p.taskId !== t.taskId)
        if (others.length) blocks.push({ label: "Other pending proposals", text: others.map((p) => `- [${p.taskId}] ${(p.title || p.prompt).replace(/\s+/g, " ").slice(0, 200)}`).join("\n") })
        const noteId = t.noteId ?? getChannel(t.threadId)?.noteId ?? null
        const note = await noteBlock(q, noteId)
        if (note.block) blocks.push(note.block)
        if (noteId) {
          if (shouldUseDashboard(q)) {
            const list = (await dashboardListNoteTasks(noteId).catch(() => []))
              .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
              .slice(0, 25)
            if (list.length) blocks.push({ label: "Recent tasks of this project", text: list.map((r) => `- ${r.done ? "done" : r.dispatchStatus ?? "open"} · ${r.updatedAt ?? ""} · ${r.text.slice(0, 160)}`).join("\n") })
          } else {
            const rows = await q("SELECT text, dispatch_status, done, updated_at FROM tasks WHERE note_id = ? ORDER BY updated_at DESC LIMIT 25", [noteId]).catch(() => [])
            if (rows.length) blocks.push({ label: "Recent tasks of this project", text: rows.map((r) => `- ${r.done ? "done" : r.dispatch_status ?? "open"} · ${String(r.updated_at ?? "")} · ${String(r.text ?? "").slice(0, 160)}`).join("\n") })
          }
          ctx.repo = repoForNote(noteId, note.title)
        }
        ctx.repo ??= isDir(t.cwd) ? t.cwd : null
      }
    }
    blocks.push(...stateBlock(ctx.repo))
    return ctx
  }

  function channelOf(src: SourceItem): { channel: string; taskId: string | null } {
    const ref = src.ref
    if (ref.source === "task") return { channel: ref.channel ?? GENERAL_CHANNEL, taskId: ref.taskId }
    if (ref.source === "pr") {
      const cached = o.dispatch.cached(ref.taskId)
      return { channel: cached ? o.dispatch.threadIdFor(cached) : GENERAL_CHANNEL, taskId: ref.taskId }
    }
    if (ref.source === "proposal") return { channel: getTask(ref.taskId)?.threadId ?? GENERAL_CHANNEL, taskId: ref.taskId }
    return { channel: BODY_CHANNEL, taskId: null }
  }

  function target(src: SourceItem): [string, string] {
    const ref = src.ref
    if (ref.source === "task" || ref.source === "pr") return ["task", ref.taskId]
    if (ref.source === "proposal") return ["proposal", ref.taskId]
    if (ref.source === "body") return ["body", ref.componentId]
    return ["task", src.refId] // mytask
  }

  return {
    gather,
    analyze: (prompt, ctx, model, timeoutMs) =>
      runReadonlyClaude(prompt, resolverSpec(model, ctx.readableDirs), { timeoutMs, cwd: ctx.repo ?? readonlyCwd() }),
    async investigate(src, model, timeoutMs) {
      if (src.ref.source !== "body") return { ok: false, error: "not a body item" }
      const detail = await buildComponentDetail(bodyQuery, src.ref.componentId).catch(() => null)
      if (!detail) return { ok: false, error: "component record unavailable (notes DB)" }
      const paths = knownPaths(detail.component)
      bodyPaths.set(src.ref.componentId, { state: detail.vitals?.state ?? "unknown", cwd: paths.repo ?? paths.cwd, repo: !!paths.repo })
      const out = await runInvestigatorCli(buildBodyResolverPrompt(detail, paths, [src.facts.error ?? ""].filter(Boolean)), { timeoutMs, model })
      return out.ok ? { ok: true, result: out.result } : { ok: false, error: out.error }
    },
    async applyBody(src, result: InvestigationResult) {
      if (src.ref.source !== "body") return null
      const store = investigationStore()
      const p = bodyPaths.get(src.ref.componentId) ?? { state: "unknown", cwd: null, repo: false }
      const host = localBodyHost()
      const t = Date.now()
      const rec = store.insert({ componentId: src.ref.componentId, host, state: p.state, trigger: "resolver", status: "running", runOn: host, attempt: 1, startedAt: t }, t)
      const done = store.update(rec.id, { status: "done", finishedAt: Date.now(), result, error: null })!
      const proposalId = await bodyReportApplier()({
        id: rec.id, componentId: rec.componentId, host, state: p.state, status: "done", attempt: 1, startedAt: t, finishedAt: done.finishedAt ?? Date.now(),
        runOn: host, result, error: null, cwd: p.cwd, repo: p.repo,
      }, done)
      store.update(rec.id, { reported: true, proposalId: proposalId ?? undefined })
      if (proposalId) o.store.markCreated(proposalId, Date.now())
      return proposalId
    },
    execute: (src, action: TriageAction, by) => o.execute(src, { id: "resolver", label: action.kind, action }, null, by),
    async comment(src, body) {
      if (src.ref.source !== "pr") return false
      const r = await o.gh(["pr", "comment", src.ref.prUrl, "--body", body]).catch(() => null)
      return r?.code === 0
    },
    async unpark(src, reason) {
      if (src.ref.source !== "pr") return
      const summary = `${src.ref.repo}#${src.ref.number} handed back by Opus: ${reason}`.slice(0, 200)
      const meta = { url: src.ref.prUrl, by: RESOLVER_SLUG, reason }
      if (shouldUseDashboard(o.dispatch.exec)) {
        await dashboardPostActivity({ agent_slug: RESOLVER_SLUG, action: "pr:unpark", target_kind: "task", target_id: src.ref.taskId, summary, meta })
        return
      }
      await o.dispatch.exec(
        "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, 'pr:unpark', 'task', ?, ?, ?)",
        [RESOLVER_SLUG, src.ref.taskId, summary, JSON.stringify(meta)],
      )
    },
    async route(src, repo) {
      if (src.ref.source !== "task") return { ok: false, error: "not a task" }
      if (!repoNames().includes(repo)) return { ok: false, error: `unknown repo "${repo}"` }
      const out = await routeTask({ exec: o.dispatch.exec, cols: await o.dispatch.columns(), host: HOST_INFO.name, channel: src.ref.channel, log: companionLog }, src.ref.taskId, repo)
      if (!out.ok) return { ok: false, error: out.error }
      o.dispatch.applyLocal(out.task)
      return { ok: true }
    },
    async revise(src, title, prompt, why) {
      if (src.ref.source !== "proposal") return null
      return reviseProposal(src.ref.taskId, { title, prompt, why }, (id, at) => o.store.markCreated(id, at), o.dispatch)
    },
    async record(src, action, summary, meta) {
      const [kind, id] = target(src)
      if (shouldUseDashboard(o.dispatch.exec)) {
        await dashboardPostActivity({ agent_slug: RESOLVER_SLUG, action, target_kind: kind, target_id: id, summary: summary.slice(0, 200), meta: { source: "companion", ...meta } })
          .catch((err) => companionLog(`[resolver] activity row failed (${(err as Error)?.message ?? "error"})`))
        return
      }
      await o.dispatch.exec(
        "INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES (?, ?, ?, ?, ?, ?)",
        [RESOLVER_SLUG, action, kind, id, summary.slice(0, 200), JSON.stringify({ source: "companion", ...meta })],
      ).catch((err) => companionLog(`[resolver] activity row failed (${(err as Error)?.message ?? "error"})`))
    },
    turn(src, text) {
      const { channel, taskId } = channelOf(src)
      orchEmit(appendTurn("orchestrator", text, taskId, channel))
    },
    failures: (src, action) => o.store.failures(itemRef(src), action, Date.now() - GUARD_WINDOW_MS),
    attempt: (src, action, error) => o.store.attempt(itemRef(src), action, error, Date.now()),
    now: Date.now,
    log: companionLog,
  }
}

/** The resolver's stable ref for an item (the engine's refKey; a PR URL's refId survives version changes). */
const itemRef = (src: SourceItem): string => `${src.source}:${src.refId}`

/** A Body component this host can investigate itself (Mac components stay with the normal card on Zettlab). */
function bodyLocal(src: SourceItem): boolean {
  return routeFor(src.facts.host ?? null, localBodyHost()) === "local"
}

export interface LiveResolver { engine: ResolverEngine; store: ResolverStore }

/** Test / smoke knobs for the live resolver. */
export interface ResolverLiveOpts {
  db?: Database
  config?: () => ResolverConfig
  /** Replace some live seams (a mock model, a fake fix run). */
  overrides?: Partial<WorkSeams>
}

/** REPO_MAP names (deduped), read live from claude-config: what a `route` may name. */
function repoNames(): string[] {
  return [...new Set(parseRepoMap(readRepoMapSource() ?? "").map((e) => e.name).filter((n): n is string => !!n))]
}

export function createLiveResolver(o: Omit<LiveResolverOpts, "store"> & ResolverLiveOpts & { onChange: (finished: boolean) => void }): LiveResolver {
  const store = createResolverStore(o.db ?? companionDb)
  const work = createResolverWork({ ...liveSeams({ ...o, store }), ...o.overrides })
  const engine = createResolverEngine({
    store, work,
    config: o.config ?? (() => resolverConfig()),
    routable: (src) => routable(src, {
      createdByResolver: (id) => store.isCreated(id),
      handedOff: proposalHandedOff,
      bodyLocal: () => bodyLocal(src),
    }),
    refKey: itemRef,
    onChange: o.onChange,
    log: companionLog,
  })
  const closed = engine.recover()
  if (closed) companionLog(`[resolver] ${closed} run(s) a restart interrupted fall through to cards`)
  return { engine, store }
}

// ── REPO_MAP self-check ──────────────────────────────────────────────────────

/**
 * Boot: log where REPO_MAP comes from and how many entries parsed. 0 entries =
 * every fix run / live cwd / catalog lookup fails ("no local checkout"), so it
 * is loud: a warning in the log and, on the store host, a turn in #Body.
 */
export function repoMapSelfCheck(postToBody: boolean): RepoMapCheck {
  const c = checkRepoMap()
  const line = repoMapCheckLine(c)
  companionLog(line.text)
  if (line.warn) {
    console.warn(line.text)
    if (postToBody) {
      try {
        orchEmit(appendTurn("orchestrator", `⚠️ ${line.text.replace(/^\[repo-map\] /, "")}. Set COMPANION_REPO_MAP to the repo-map.ts path.`, null, BODY_CHANNEL))
      } catch (err) {
        companionLog(`[repo-map] #Body warning failed: ${(err as Error)?.message ?? err}`)
      }
    }
  }
  return c
}

// ── daily digest ─────────────────────────────────────────────────────────────

export const DIGEST_TICK_MS = 10 * 60_000
export const DIGEST_HOUR = 21

/** `extra` = more lines for the same daily post (triage's TTL-dismissed cards). */
export function startResolverDigest(store: ResolverStore, extra?: (now: number) => string | null): () => void {
  const hour = Number(process.env.COMPANION_RESOLVER_DIGEST_HOUR ?? DIGEST_HOUR)
  const tick = () => {
    try {
      maybeDigest(store, Date.now(), Number.isFinite(hour) ? hour : DIGEST_HOUR, (text) => orchEmit(appendTurn("orchestrator", text, null, GENERAL_CHANNEL)), extra)
    } catch (err) {
      companionLog(`[resolver] digest failed: ${(err as Error)?.message ?? err}`)
    }
  }
  const t = setInterval(tick, DIGEST_TICK_MS)
  ;(t as unknown as { unref?: () => void }).unref?.()
  return () => clearInterval(t)
}

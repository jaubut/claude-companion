import { ANSWER_MAX } from "./dispatch-tasks"
import type { Autonomy } from "./resolver"
import type { AskResult, ResolverView } from "./resolver-engine"
import {
  type Phrase, type ResolvingItem, type Severity, type SourceItem, type TriageItem, type TriageOption,
  buildItem, fallbackPhrase, heuristicSeverity, itemId, orderItems, triageDigest, validatePhrase, withAskOpus,
} from "./triage"
import { type RepoCard, buildRepoCards } from "./triage-repos"
import type { TriageStore } from "./triage-store"
import { TLS_SQLD_UNREACHABLE, TlsSqldUnreachable } from "./tls-sqld"

// The triage loop over injected seams (wiring/triage.ts is the live instance).
//   refresh  collect → cached phrase for (id, version) or the fallback now +
//            ONE background phrasing per new/changed item → order → emit the
//            `orchestrator_triage` frame only when the items, the resolving
//            rows or the repo cards (lib/triage-repos.ts, same snapshot) changed.
//   choose   Idempotency-Key replay (stored choice records) → 404 / 400 / 422
//            → snooze locally, or actOn: re-read the source (409 stale when its
//            version moved) and run the mapped action through the executor.
//   actOn / ask are also the repo-card runner's way in (wiring/triage-repos.ts).

export type ExecOutcome =
  | { kind: "done"; detail?: Record<string, unknown> }
  /** Accepted, lands later (merge intent: approval recorded, the PR shepherd merges) → 202 `queued`. */
  | { kind: "queued"; detail: Record<string, unknown> }
  | { kind: "stale"; reason?: string }
  | { kind: "error"; status: number; error: string; extra?: Record<string, unknown> }

/** The Opus resolver as triage sees it (lib/resolver-engine.ts; null = off). */
export interface TriageResolverHook {
  enabled(): boolean
  /** Start pending work / expire waits (once per render). */
  pump(): void
  consider(id: string, src: SourceItem): void
  view(id: string, src: SourceItem): ResolverView | null
  /** autonomy: "elevated" (ask_opus, the default) or "delegated" (a Yes on a repo card). */
  ask(id: string, src: SourceItem, instruction: string | null, autonomy?: Exclude<Autonomy, "normal">): AskResult
}

type EngineAskResult = AskResult | { ok: false; error: "no_such_item" }

export interface TriageEngineDeps {
  /** Everything that needs Jeremie right now (unphrased). */
  collect: () => Promise<SourceItem[]>
  /** The model's raw text for one item, or null (unavailable). */
  phrase: (src: SourceItem) => Promise<string | null>
  /** Optional pre-classifier (Jev); null = heuristics. */
  severity?: (src: SourceItem, phrase: Phrase) => Promise<Severity | null>
  /** Re-read one source now; null = it no longer needs Jeremie. May throw TlsSqldUnreachable. */
  current: (src: SourceItem) => Promise<SourceItem | null>
  /** `by` names the actor in turns ("triage" when absent: Jeremie's tap). */
  execute: (src: SourceItem, option: TriageOption, text: string | null, by?: string, signal?: AbortSignal) => Promise<ExecOutcome>
  store: TriageStore
  broadcast: (frame: Record<string, unknown>) => void
  now?: () => number
  log?: (msg: string) => void
  maxConcurrent?: number
  resolver?: TriageResolverHook | null
  /** Rows for the "Opus is on it" line that are not resolver runs (approved merges waiting on GitHub). */
  pending?: () => ResolvingItem[]
  /** Log a task / proposal card idle past CARD_TTL_MS (throws = not logged, so not dismissed). Absent = no TTL. */
  expire?: (src: SourceItem, idleMs: number) => Promise<void>
}

/** `version` = the card version the client saw (required to approve an `outbound` card). */
export interface ChooseInput { id: string; optionId: string; text?: string | null; idemKey?: string | null; version?: string | null; signal?: AbortSignal }
export interface ChooseResult { status: number; body: Record<string, unknown> }

export const HOUR_MS = 60 * 60_000
/** A task / proposal card with no activity for this long is auto-dismissed (logged, listed in the daily digest). */
export const CARD_TTL_MS = 14 * 24 * HOUR_MS
const EXPIRES: ReadonlySet<string> = new Set(["task", "proposal"])

export function createTriageEngine(deps: TriageEngineDeps) {
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const max = deps.maxConcurrent ?? 2
  let sources = new Map<string, SourceItem>()
  let items: TriageItem[] = []
  let resolving: ResolvingItem[] = []
  let repos: RepoCard[] = []
  let generatedAt = 0
  let lastKey = ""
  let collected = false
  let refreshing: Promise<void> | null = null
  let again = false
  const phrasing = new Map<string, Promise<void>>()
  const waiting: (() => void)[] = []
  let running = 0
  const choosing = new Map<string, Promise<ChooseResult>>()

  async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= max) await new Promise<void>((r) => waiting.push(r))
    running++
    try {
      return await fn()
    } finally {
      running--
      waiting.shift()?.()
    }
  }

  async function phraseOne(id: string, src: SourceItem): Promise<void> {
    const raw = await slot(() => deps.phrase(src)).catch(() => null)
    const valid = validatePhrase(raw, src)
    if (raw !== null && !valid) log(`[triage] ${id}: model output invalid — fallback`)
    const phrase = valid ?? fallbackPhrase(src)
    const severity = (await deps.severity?.(src, phrase).catch(() => null)) ?? heuristicSeverity(src)
    deps.store.savePhrase(id, { version: src.version, phrase, severity, origin: valid ? "model" : "fallback", createdAt: now() })
    if (sources.get(id)?.version === src.version) render()
  }

  function schedule(id: string, src: SourceItem): void {
    const key = `${id}\n${src.version}`
    if (phrasing.has(key)) return
    const p = phraseOne(id, src)
      .catch((err) => log(`[triage] phrase ${id} failed: ${(err as Error)?.message ?? err}`))
      .finally(() => phrasing.delete(key))
    phrasing.set(key, p)
  }

  function publish(next: TriageItem[], nextResolving: ResolvingItem[], nextRepos: RepoCard[]): void {
    items = next
    resolving = nextResolving
    repos = nextRepos
    const key = JSON.stringify([next, nextResolving, nextRepos])
    if (key === lastKey) return
    lastKey = key
    generatedAt = now()
    deps.broadcast({ type: "orchestrator_triage", items, resolving, repos, generatedAt })
  }

  /** Rebuild the list from the last collection (cache hits, else fallback + schedule). */
  function render(): void {
    const t = now()
    const out: TriageItem[] = []
    const busy: ResolvingItem[] = []
    const r = deps.resolver ?? null
    r?.pump()
    const card = r?.enabled() ? withAskOpus : (i: TriageItem) => i
    for (const [id, src] of sources) {
      if (deps.store.snoozedUntil(id, t) || deps.store.expired(id, src.version)) continue
      // An outbound action is Jeremie's call only: deterministic card built fresh, never the resolver or the model.
      if (src.source === "outbound") {
        out.push(buildItem(src, fallbackPhrase(src), heuristicSeverity(src)))
        continue
      }
      r?.consider(id, src)
      const v = r?.view(id, src) ?? null
      if (v?.state === "resolving") {
        busy.push({ id, source: src.source, title: src.title, project: src.project, repo: src.repo ?? null, resolver: v.info })
        continue
      }
      if (v?.state === "resolved") continue
      if (v?.state === "prepared") {
        out.push(card(buildItem(src, v.phrase, v.severity ?? heuristicSeverity(src), v.info)))
        continue
      }
      const failed = v?.state === "failed" ? v.info : undefined
      const cached = deps.store.phrase(id, src.version, t)
      if (cached) {
        out.push(card(buildItem(src, cached.phrase, cached.severity, failed)))
        continue
      }
      out.push(card(buildItem(src, fallbackPhrase(src), heuristicSeverity(src), failed)))
      schedule(id, src)
    }
    const shown = new Set([...out.map((i) => i.id), ...busy.map((b) => b.id)])
    const waiting = (deps.pending?.() ?? []).filter((p) => !shown.has(p.id))
    const ordered = orderItems(out)
    const nextResolving = [...(r ? orderBusy(busy, r) : busy), ...waiting]
    const inputs = ordered.map((item) => ({ item, src: sources.get(item.id)! }))
    publish(ordered, nextResolving, buildRepoCards(inputs, nextResolving, deps.store.latestRuns()))
  }

  /** Queue places settle once every item was considered; working runs first, then the queue in order. */
  function orderBusy(busy: ResolvingItem[], r: TriageResolverHook): ResolvingItem[] {
    const fresh = busy.map((b) => {
      const src = sources.get(b.id)
      const v = src ? r.view(b.id, src) : null
      return v?.state === "resolving" ? { ...b, resolver: v.info } : b
    })
    const place = (b: ResolvingItem) => b.resolver.status === "queued" ? b.resolver.queuePosition ?? Number.MAX_SAFE_INTEGER : 0
    return fresh.sort((x, y) => place(x) - place(y))
  }

  let lastPrune = 0
  async function refreshOnce(): Promise<void> {
    if (now() - lastPrune > HOUR_MS) {
      lastPrune = now()
      deps.store.prune(now())
    }
    const list = await deps.collect()
    sources = new Map(list.map((s) => [itemId(s.source, s.refId), s]))
    collected = true
    await expireIdle()
    render()
  }

  /** Task / proposal cards idle past CARD_TTL_MS: logged first, then dismissed for that version. */
  async function expireIdle(): Promise<void> {
    if (!deps.expire) return
    const t = now()
    for (const [id, src] of sources) {
      const idle = t - src.updatedAt
      if (!EXPIRES.has(src.source) || idle < CARD_TTL_MS || deps.store.expired(id, src.version)) continue
      try {
        await deps.expire(src, idle)
        deps.store.expire({ itemId: id, version: src.version, title: src.title, at: t })
        log(`[triage] ${id} expired after ${Math.floor(idle / (24 * HOUR_MS))} days idle`)
      } catch (err) {
        log(`[triage] expire ${id} not logged (${(err as Error)?.message ?? err}) — kept`)
      }
    }
  }

  /** Single-flight; a request during a run triggers exactly one more run. */
  function refresh(): Promise<void> {
    if (refreshing) {
      again = true
      return refreshing
    }
    refreshing = (async () => {
      try {
        do {
          again = false
          await refreshOnce().catch((err) => log(`[triage] refresh failed: ${(err as Error)?.message ?? err}`))
        } while (again)
      } finally {
        refreshing = null
      }
    })()
    return refreshing
  }

  async function list(): Promise<{ items: TriageItem[]; resolving: ResolvingItem[]; repos: RepoCard[]; generatedAt: number }> {
    if (!collected) await refresh()
    return { items, resolving, repos, generatedAt: generatedAt || now() }
  }

  const fail = (status: number, error: string, extra: Record<string, unknown> = {}): ChooseResult => ({ status, body: { ok: false, error, ...extra } })
  const itemNow = (id: string) => items.find((i) => i.id === id) ?? null

  async function stale(id: string, error = "stale"): Promise<ChooseResult> {
    await refresh()
    return fail(409, error, { id, next: itemNow(id) })
  }

  /** An outbound card acts only on the version the client saw: approve must echo it, any echo must match. */
  function outboundVersionOk(input: ChooseInput, src: SourceItem, kind: string): boolean {
    if (src.source !== "outbound") return true
    const v = input.version?.trim() || null
    if (kind === "approve" && !v) return false
    return v === null || v === src.version
  }

  async function runChoice(input: ChooseInput, seen: { kind: string }): Promise<ChooseResult> {
    if (!collected) await refresh()
    let item = itemNow(input.id)
    if (!item) {
      await refresh()
      item = itemNow(input.id)
    }
    const src = sources.get(input.id)
    if (!item && resolving.some((r) => r.id === input.id)) return fail(409, "resolving", { id: input.id, next: null })
    if (!item || !src) return fail(404, "no_such_item", { id: input.id })
    const option = item.options.find((o) => o.id === input.optionId)
    if (!option) return fail(400, "unknown_option", { id: input.id })
    seen.kind = option.action.kind
    const text = input.text?.trim() || null
    if (option.action.kind === "answer_custom" && !text) return fail(422, "text_required", { id: input.id })
    // An outbound edit is a whole email body: its limit is the send policy's (422 refused), not ANSWER_MAX.
    if (text && text.length > ANSWER_MAX && src.source !== "outbound") return fail(400, "text_too_long", { id: input.id })
    if (!outboundVersionOk(input, src, option.action.kind)) return stale(input.id, "stale_approval")
    if (option.action.kind === "ask_opus") return askOpus(input, src, option.action.instruction ?? null, text)
    if (option.action.kind === "snooze") {
      deps.store.snooze(input.id, now() + option.action.hours * HOUR_MS)
      render()
      return done(input)
    }
    let out: ExecOutcome
    try {
      out = await actOn(input.id, option, text, src.version, undefined, input.signal)
    } catch (err) {
      return unavailable(err)
    }
    if (out.kind === "stale") return stale(input.id, src.source === "outbound" ? "stale_approval" : "stale")
    if (out.kind === "error") return fail(out.status, out.error, { id: input.id, ...out.extra })
    await refresh()
    if (out.kind === "queued") return done(input, out.detail, 202, "queued")
    return done(input, out.detail)
  }

  /**
   * The one action core (a card's choose and the repo runner): re-read the source now, refuse when its
   * version is not the one the caller saw (stale), else run the option through the executor. Throws
   * when a source is unreachable (TlsSqldUnreachable, gh down).
   */
  async function actOn(id: string, option: TriageOption, text: string | null, expectVersion: string | null, by?: string, signal?: AbortSignal): Promise<ExecOutcome> {
    const src = sources.get(id)
    if (!src) return { kind: "stale", reason: "gone" }
    if (expectVersion !== null && src.version !== expectVersion) return { kind: "stale", reason: "changed" }
    const cur = await deps.current(src)
    if (!cur || cur.version !== src.version) return { kind: "stale", reason: "changed" }
    return deps.execute(src, option, text, by, signal)
  }

  /** Hand one item to the resolver at this autonomy (the repo runner's Yes / No). */
  function ask(id: string, instruction: string | null, autonomy: Exclude<Autonomy, "normal">): EngineAskResult {
    const src = sources.get(id)
    if (!src) return { ok: false, error: "no_such_item" }
    const r = deps.resolver
    if (!r || src.source === "outbound") return { ok: false, error: "resolver_disabled" }
    const out = r.ask(id, src, instruction, autonomy)
    if (out.ok) render()
    return out
  }

  /** Hand the item back to Opus: the typed text wins over a prefilled instruction. */
  function askOpus(input: ChooseInput, src: SourceItem, prefilled: string | null, text: string | null): ChooseResult {
    const r = deps.resolver
    if (!r) return fail(409, "resolver_disabled", { id: input.id })
    const out = r.ask(input.id, src, text ?? prefilled)
    if (!out.ok) return fail(409, out.error, { id: input.id })
    render()
    return done(input, { resolver: "resolving" })
  }

  function unavailable(err: unknown): ChooseResult {
    const name = (err as Error)?.name
    const what = err instanceof TlsSqldUnreachable ? TLS_SQLD_UNREACHABLE : name === "GhUnreachable" ? "gh_unreachable"
      : name === "DashboardUnreachable" || name === "DashboardKeyMissing" ? "dashboard_unreachable" : "unavailable"
    log(`[triage] choose failed: ${(err as Error)?.message ?? err}`)
    return fail(503, what)
  }

  function done(input: ChooseInput, detail?: Record<string, unknown>, status = 200, result: "done" | "queued" = "done"): ChooseResult {
    const next = items.find((i) => i.id !== input.id) ?? null
    const body = { ok: true, id: input.id, result, next, ...(detail ? { detail } : {}) }
    if (input.idemKey) {
      deps.store.saveChoice({ itemId: input.id, idemKey: input.idemKey, optionId: input.optionId, result: body, createdAt: now() })
    }
    return { status, body }
  }

  /** One line per choose, whatever the outcome: item, option + action, HTTP status, result or error code. */
  function logChoice(input: ChooseInput, kind: string, res: ChooseResult): void {
    const b = res.body
    const what = b.ok === false ? `error=${String(b.error ?? "?")}` : `result=${String(b.result ?? "?")}`
    // A merge-gate stop carries `reason`, gate_unavailable a string `detail`.
    const reason = b.detail && typeof b.detail === "object" ? (b.detail as Record<string, unknown>).reason : b.reason ?? b.detail
    log(`[triage] choose ${input.id} option=${input.optionId} → ${kind} · ${res.status} ${what}${reason ? ` reason=${String(reason)}` : ""}`)
  }

  /** At most once per (id, Idempotency-Key): a stored success replays; a concurrent repeat shares the run. */
  async function choose(input: ChooseInput): Promise<ChooseResult> {
    if (input.idemKey) {
      const rec = deps.store.choice(input.id, input.idemKey)
      if (rec) {
        const res = { status: 200, body: { ...rec.result, result: "replay" } }
        logChoice(input, "replay", res)
        return res
      }
      const inflight = choosing.get(`${input.id}\n${input.idemKey}`)
      if (inflight) return inflight
    }
    const seen = { kind: "?" }
    const run = runChoice(input, seen)
      .then((res) => {
        logChoice(input, seen.kind, res)
        return res
      }, (err: unknown) => {
        log(`[triage] choose ${input.id} option=${input.optionId} → ${seen.kind} · threw: ${(err as Error)?.message ?? err}`)
        throw err
      })
    if (!input.idemKey) return run
    const key = `${input.id}\n${input.idemKey}`
    const p = run.finally(() => choosing.delete(key))
    choosing.set(key, p)
    return p
  }

  return {
    refresh, list, choose, render, actOn, ask,
    items: (): TriageItem[] => items,
    resolving: (): ResolvingItem[] => resolving,
    repos: (): RepoCard[] => repos,
    /** The last collected source of an item (null = not in the last collection). */
    source: (id: string): SourceItem | null => sources.get(id) ?? null,
    resolverOn: (): boolean => deps.resolver?.enabled() ?? false,
    digest: (): string | null => triageDigest(items),
    /** Cards auto-dismissed since `since` (the daily digest line). */
    expiredSince: (since: number) => deps.store.expiredSince(since),
    /** Test seam: every background phrasing finished. */
    async idle(): Promise<void> {
      while (phrasing.size) await Promise.all([...phrasing.values()])
    },
  }
}

export type TriageEngine = ReturnType<typeof createTriageEngine>

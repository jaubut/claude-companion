import {
  emitChannel,
  emitTask,
  orchEmit,
  writeCtx,
} from "../wiring/orchestrator"
import {
  appendTurn as orchAppendTurn,
  getTask,
  getThread,
  listTasks,
  setTaskStatus,
  type Task as OrchTask,
} from "../lib/orchestrator-chat"
import {
  type Channel as OrchChannel, createChannel, getChannel, getChannelByNote, isReservedName, listChannels, setChannelNote,
} from "../lib/orchestrator-channels"
import type { TurnCard } from "../lib/orchestrator-chat"
import { BRAIN_THREAD, isBrainInternalEvent } from "../lib/brain"
import { brainWiring } from "../wiring/brain"
import { GENERAL_CHANNEL } from "../lib/orchestrator-db"
import {
  ANSWER_MAX, DEFAULT_AGENT, DISPATCH_ID, type DispatchTask, type WriteOutcome,
  cancelDispatchTask, fileTask, getDispatchTask, getNote, getTaskActivity, getTaskResult,
  newDispatchId, requeueTask, resolveAgent, toTaskDto, unblockTask,
} from "../lib/dispatch-tasks"
import { listPipeline } from "../lib/pipeline"
import { approveProposal, filedStatus, rejectProposal } from "../wiring/proposals"
import { frontDoor } from "../wiring/front-door"
import { withIdempotency } from "../lib/idempotency"
import { bodySnapshot } from "../wiring/body"
import { isDbUnreachable } from "../lib/dashboard-client"
import { TLS_SQLD_UNREACHABLE } from "../lib/tls-sqld"
import { type DispatchWiring, dispatchWiring } from "../wiring/dispatch"
import { handleKeyCommand, isKeyCommand } from "../lib/secret-store"
import { BODY_CHANNEL, type BodySnapshot, type BodyVitals, vitalsHeader } from "../lib/body"
import { keyCommandGate } from "../lib/vault-guard"
import { companionLog } from "../lib/log"
import { checked, jsonObject } from "../lib/json-body"

// Orchestrator routes (PRJ-OR1T): channels, thread, send, dispatch, proposal
// approve/reject, task cancel; plus the notes DB dispatch
// queue (orchestrator-one-queue): channel ↔ note link, task detail, projects
// (P1); approve files to the notes DB, cancel / requeue / unblock through the guarded
// writes in lib/dispatch-tasks.ts, #Body vitals header (P2/P3). Contract:
// docs/orchestrator-dispatch-api.md. Returns null for any other path. Notes DB (GCP tls-sqld)
// failures → 503 {ok:false, error:TLS_SQLD_UNREACHABLE}.

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/
const NOTE_ID_MAX = 300

function unreachable(err: unknown): Response {
  const what = isDbUnreachable(err) ? (err as Error).message : `unexpected error (${(err as Error)?.name ?? typeof err})`
  companionLog(`[orchestrator] ${what}`)
  return Response.json({ ok: false, error: TLS_SQLD_UNREACHABLE }, { status: 503 })
}

// Resolve a channel id from a request (query param or body field), defaulting to
// General. Returns null only when a non-empty id names a channel that doesn't
// exist — callers reject that as a 404.
function resolveChannel(id: string | null | undefined): OrchChannel | null {
  const wanted = id?.trim() || GENERAL_CHANNEL
  return getChannel(wanted)
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.json() as unknown
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null
  } catch {
    return null
  }
}

const optStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/

/** brain-v2 send `voice: {durationMs, locale}` → the turn's voice card. Brain thread only; anything malformed → no card. */
function voiceCard(raw: unknown, channelId: string): TurnCard | undefined {
  if (channelId !== BRAIN_THREAD || !raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const v = raw as { durationMs?: unknown; locale?: unknown }
  const card: TurnCard = { kind: "voice", source: "app" }
  if (typeof v.durationMs === "number" && Number.isFinite(v.durationMs) && v.durationMs >= 0 && v.durationMs <= 3_600_000) card.durationMs = Math.round(v.durationMs)
  if (typeof v.locale === "string" && LOCALE.test(v.locale)) card.locale = v.locale
  return card
}

// POST .../channels {name, cwd?, noteId?}: a noteId links the new channel to
// that project (404 unknown note, 409 note_linked_elsewhere — nothing created).
async function createChannelRoute(req: Request, dispatch: DispatchWiring): Promise<Response> {
  const body = await readJson(req)
  const name = optStr(body?.name)
  if (!name) return Response.json({ ok: false, error: "name required" }, { status: 400 })
  if (isReservedName(name)) return Response.json({ ok: false, error: "reserved_channel" }, { status: 409 })
  const noteId = optStr(body?.noteId)
  if (body?.noteId !== undefined && body.noteId !== null && (!noteId || noteId.length > NOTE_ID_MAX)) {
    return Response.json({ ok: false, error: "noteId must be a note id" }, { status: 400 })
  }
  let link = null
  if (noteId) {
    if (getChannelByNote(noteId)) return Response.json({ ok: false, error: "note_linked_elsewhere" }, { status: 409 })
    try {
      link = await getNote(dispatch.query, noteId)
    } catch (err) {
      return unreachable(err)
    }
    if (!link) return Response.json({ ok: false, error: "no such note" }, { status: 404 })
  }
  let channel = createChannel(name, optStr(body?.cwd))
  if (link) {
    const res = setChannelNote(channel.id, link)
    if (!res.ok) return Response.json({ ok: false, error: res.error }, { status: 409 })
    channel = res.channel
    dispatch.relink([link.noteId])
  }
  emitChannel(channel)
  return Response.json({ ok: true, channel: dispatch.decorate(channel) })
}

// POST .../channels/<id>/link {noteId: string|null}. Re-routes that note's
// dispatch tasks (frames re-emitted) and refreshes the rail counts.
async function linkChannel(req: Request, id: string, dispatch: DispatchWiring): Promise<Response> {
  const ch = getChannel(id)
  if (!ch) return Response.json({ ok: false, error: "no such channel" }, { status: 404 })
  if (id === GENERAL_CHANNEL || id === BODY_CHANNEL || id === BRAIN_THREAD) {
    return Response.json({ ok: false, error: "system channels cannot be linked" }, { status: 400 })
  }
  let raw: { noteId?: unknown }
  try {
    raw = await jsonObject<{ noteId?: unknown }>(req)
  } catch {
    return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })
  }
  const noteId = typeof raw?.noteId === "string" ? raw.noteId.trim() : raw?.noteId === null ? null : undefined
  if (noteId === undefined || noteId === "" || (noteId && noteId.length > NOTE_ID_MAX)) {
    return Response.json({ ok: false, error: "noteId must be a note id or null" }, { status: 400 })
  }
  let link = null
  if (noteId) {
    try {
      link = await getNote(dispatch.query, noteId)
    } catch (err) {
      return unreachable(err)
    }
    if (!link) return Response.json({ ok: false, error: "no such note" }, { status: 404 })
  }
  const res = setChannelNote(id, link)
  if (!res.ok) return Response.json({ ok: false, error: res.error }, { status: res.error === "no_such_channel" ? 404 : 409 })
  dispatch.relink([ch.noteId, link?.noteId].filter((n): n is string => !!n))
  emitChannel(res.channel)
  return Response.json({ ok: true, channel: dispatch.decorate(res.channel) })
}

// GET .../task/<id>: a local (8-char) task from sqlite, else the notes DB row with
// its description, result note excerpt and last 20 activity rows.
async function taskDetail(id: string, dispatch: DispatchWiring): Promise<Response> {
  if (!TASK_ID.test(id)) return Response.json({ ok: false, error: "no such task" }, { status: 404 })
  const local = getTask(id)
  if (local) return Response.json({ ok: true, task: toTaskDto(local), description: local.prompt, activity: [] })
  try {
    const found = await getDispatchTask(dispatch.query, await dispatch.columns(), id)
    if (!found) return Response.json({ ok: false, error: "no such task" }, { status: 404 })
    const [result, activity] = await Promise.all([getTaskResult(dispatch.query, found.task), getTaskActivity(dispatch.query, id)])
    return Response.json({
      ok: true, task: dispatch.dto(found.task), description: found.description,
      ...(result ? { result } : {}), activity,
    })
  } catch (err) {
    return unreachable(err)
  }
}

// Cancel a local legacy task: a status change, no worker has run since A2.
async function cancelLocal(task: OrchTask): Promise<Response> {
  if (task.status !== "queued" && task.status !== "dispatched" && task.status !== "running") {
    return Response.json({ ok: false, error: `not cancellable (status ${task.status})` }, { status: 409 })
  }
  setTaskStatus(task.taskId, "cancelled")
  emitTask(task.taskId)
  orchEmit(orchAppendTurn("orchestrator", `cancelled [${task.taskId}]`, task.taskId, task.threadId))
  return Response.json({ ok: true, taskId: task.taskId, status: "cancelled" })
}

type TaskAction = "cancel" | "requeue" | "unblock"

function actionTurn(action: TaskAction, t: DispatchTask, answer: string): string {
  const who = `[${t.id.slice(0, 8)}] ${t.agent ?? "agent"} — ${t.title}`
  if (action === "cancel") return `cancelled ${who}`
  if (action === "requeue") return `requeued ${who}`
  return `unblocked ${who}\nAnswer: ${answer.slice(0, 500)}`
}

// POST .../task/<32-hex>/{cancel|requeue|unblock}: one guarded notes DB write.
// 409 when the row is not in an allowed state or another writer moved it
// first (state unchanged); a running task names its owner instead.
async function dispatchAction(req: Request, id: string, action: TaskAction, dispatch: DispatchWiring): Promise<Response> {
  let answer = ""
  if (action === "unblock") {
    const raw = (await readJson(req))?.answer
    answer = typeof raw === "string" ? raw.trim() : ""
    if (!answer || answer.length > ANSWER_MAX) {
      return Response.json({ ok: false, error: `answer must be 1..${ANSWER_MAX} chars` }, { status: 400 })
    }
  }
  const cached = dispatch.cached(id)
  let out: WriteOutcome
  try {
    const ctx = await writeCtx(dispatch, cached ? dispatch.threadIdFor(cached) : null)
    out = action === "cancel" ? await cancelDispatchTask(ctx, id)
      : action === "requeue" ? await requeueTask(ctx, id)
      : await unblockTask(ctx, id, answer)
  } catch (err) {
    return unreachable(err)
  }
  if (!out.ok && out.error === "no_such_task") return Response.json({ ok: false, error: "no such task" }, { status: 404 })
  if (!out.ok) {
    const task = dispatch.dto(out.task)
    const error = out.error === "running" ? `running_on_${out.task.owner ?? "unknown"}` : "conflict"
    return Response.json({ ok: false, error, dispatchStatus: task.dispatchStatus, owner: out.task.owner, task }, { status: 409 })
  }
  dispatch.applyLocal(out.task)
  const channelId = dispatch.threadIdFor(out.task)
  orchEmit(orchAppendTurn("orchestrator", actionTurn(action, out.task, answer), out.task.id, channelId))
  const task = dispatch.dto(out.task)
  return Response.json(action === "cancel" ? { ok: true, taskId: id, status: "cancelled", task } : { ok: true, task })
}

async function taskActionRoute(req: Request, path: string, dispatch: DispatchWiring): Promise<Response> {
  const [taskId, action] = path.split("/")
  if (action !== "cancel" && action !== "requeue" && action !== "unblock") {
    return Response.json({ ok: false, error: "unknown action" }, { status: 400 })
  }
  if (!taskId || !TASK_ID.test(taskId)) return Response.json({ ok: false, error: "no such task" }, { status: 404 })
  const local = getTask(taskId)
  if (local) {
    if (action === "cancel") return withIdempotency(req, `task-cancel:${taskId}`, () => cancelLocal(local))
    return Response.json({ ok: false, error: `${action} needs a dispatch task` }, { status: 409 })
  }
  if (!DISPATCH_ID.test(taskId)) return Response.json({ ok: false, error: "no such task" }, { status: 404 })
  return withIdempotency(req, `task-${action}:${taskId}`, () => dispatchAction(req, taskId, action, dispatch))
}

// POST .../proposal/<id>/{approve|reject}. Approve files ONE `pending` notes DB
// row (replay on `filed` → 200 with the same dispatchTaskId); the dashboard
// release stamp queues it. Both paths live in wiring/proposals.ts (shared with triage).
async function proposalRoute(req: Request, path: string, dispatch: DispatchWiring): Promise<Response> {
  const [taskId, action] = path.split("/")
  const task = taskId ? getTask(taskId) : null
  if (!task) return Response.json({ ok: false, error: "no such proposal" }, { status: 404 })
  if (action === "reject") return withIdempotency(req, `reject:${task.taskId}`, async () => rejectProposal(task, dispatch))
  if (action !== "approve") return Response.json({ ok: false, error: "unknown action" }, { status: 400 })
  return withIdempotency(req, `approve:${task.taskId}`, async () => {
    const body = (await readJson(req)) ?? {}
    return approveProposal(task, { agent: optStr(body.agent), noteId: optStr(body.noteId) }, dispatch)
  })
}

// POST .../dispatch {prompt, channel?, noteId?, agent?, title?}: files ONE notes DB
// agent task as Jeremie's (he typed it): `queued`, or `pending` on a schema without origin.
async function dispatchRoute(req: Request, dispatch: DispatchWiring): Promise<Response> {
  const body = (await readJson(req)) ?? {}
  const prompt = optStr(body.prompt)
  if (!prompt) return Response.json({ ok: false, error: "prompt required" }, { status: 400 })
  const ch = resolveChannel(optStr(body.channel))
  if (!ch) return Response.json({ ok: false, error: "no such channel" }, { status: 404 })
  const noteId = optStr(body.noteId) || ch.noteId
  if (!noteId) return Response.json({ ok: false, error: "no_project" }, { status: 422 })
  const agent = resolveAgent(optStr(body.agent) ?? DEFAULT_AGENT)
  if (!agent) return Response.json({ ok: false, error: "unknown_agent" }, { status: 400 })
  const id = newDispatchId()
  const title = optStr(body.title) ?? prompt.split("\n")[0]!
  let queued: boolean
  try {
    if (!(await getNote(dispatch.query, noteId))) return Response.json({ ok: false, error: "no such note" }, { status: 404 })
    const filed = await fileTask(await writeCtx(dispatch, ch.id), { id, noteId, agent, title, description: `${prompt}\n\n— Filed from Companion #${ch.name}`, origin: "jeremie" })
    queued = filed.status === "queued"
  } catch (err) {
    return unreachable(err)
  }
  orchEmit(orchAppendTurn("orchestrator", `filed ${id.slice(0, 8)} → ${agent}: ${title} — ${queued ? "queued for dispatch-run" : "waits for your approval on the dashboard"}`, id, ch.id))
  void dispatch.poll()
  return Response.json({ ok: true, taskId: id, dispatchTaskId: id, ...filedStatus(id, queued) })
}

// #Body thread header (P3): vitals counts + blocked tasks. Never holds the
// thread up for long — a slow or failed Body read gives null.
async function bodyVitals(body: BodySnapshot, dispatch: DispatchWiring, timeoutMs: number): Promise<BodyVitals | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs) })
  try {
    const snap = await Promise.race([body.get().catch(() => null), timeout])
    return snap ? vitalsHeader(snap, dispatch.queueSummary().dispatch.blocked) : null
  } finally {
    clearTimeout(timer)
  }
}

export interface OrchestratorRouteOpts { body?: BodySnapshot; vitalsTimeoutMs?: number }

export function createOrchestratorHandler(dispatch: DispatchWiring = dispatchWiring, opts: OrchestratorRouteOpts = {}) {
  return (req: Request, url: URL) => handleRoute(req, url, dispatch, opts)
}

export const handleOrchestratorRoute = createOrchestratorHandler()

async function handleRoute(req: Request, url: URL, dispatch: DispatchWiring, opts: OrchestratorRouteOpts): Promise<Response | null> {
  // ── Orchestrator single-thread: chat + worker dispatch (PRJ-OR1T Phase 1) ──
  // One always-open thread per host. /send records a user message; /dispatch
  // spawns a worker bound to this thread (its turn-end reports back tagged by
  // task, via the session-start + stop hooks above); /thread reads it all.
  if (url.pathname === "/api/orchestrator/channels" && req.method === "GET") {
    return Response.json({ channels: listChannels().map(dispatch.decorate) })
  }
  if (url.pathname === "/api/orchestrator/channels" && req.method === "POST") {
    return withIdempotency(req, "orch-channel-create", () => createChannelRoute(req, dispatch))
  }
  if (url.pathname.startsWith("/api/orchestrator/channels/") && req.method === "POST") {
    const [id, action] = url.pathname.slice("/api/orchestrator/channels/".length).split("/")
    if (action === "link" && id) return linkChannel(req, id, dispatch)
    return Response.json({ ok: false, error: "unknown action" }, { status: 400 })
  }
  if (url.pathname === "/api/orchestrator/thread" && req.method === "GET") {
    const ch = resolveChannel(url.searchParams.get("channel"))
    if (!ch) return Response.json({ ok: false, error: "no such channel" }, { status: 404 })
    // Returns the channel roster too, so the client fills the rail and the
    // active thread in one round-trip.
    // tasks = this channel's local rows + its notes DB dispatch tasks (from the
    // poller's last read; never blocks on the notes DB). queue gains `dispatch`.
    // #Body adds `vitals` (P3): the header line + counts, null when unavailable.
    const vitals = ch.id === BODY_CHANNEL ? { vitals: await bodyVitals(opts.body ?? bodySnapshot, dispatch, opts.vitalsTimeoutMs ?? 1500) } : {}
    const turns = ch.id === BRAIN_THREAD ? getThread(ch.id).filter((t) => !isBrainInternalEvent(t)) : getThread(ch.id)
    return Response.json({
      channel: ch.id, channels: listChannels().map(dispatch.decorate), turns,
      tasks: [...listTasks(ch.id).map(toTaskDto), ...dispatch.tasksFor(ch.id)],
      queue: dispatch.queueSummary(), ...vitals,
    })
  }
  if (url.pathname === "/api/orchestrator/projects" && req.method === "GET") {
    try {
      return Response.json({ projects: await dispatch.projects(url.searchParams.get("fresh") === "1") })
    } catch (err) {
      return unreachable(err)
    }
  }
  if (url.pathname === "/api/orchestrator/pipeline" && req.method === "GET") {
    // One pipeline list (one-stream slice D): read from the notes DB on every call, never the poller cache.
    try {
      const now = Date.now()
      return Response.json({ items: await listPipeline(dispatch.query, await dispatch.columns(), now), generatedAt: now })
    } catch (err) {
      return unreachable(err)
    }
  }
  if (url.pathname.startsWith("/api/orchestrator/task/") && req.method === "GET") {
    const id = url.pathname.slice("/api/orchestrator/task/".length)
    return taskDetail(id, dispatch)
  }
  if (url.pathname === "/api/orchestrator/send" && req.method === "POST") {
    return withIdempotency(req, "orch-send", async () => {
      const { text, channel, voice } = checked(await jsonObject<{ text?: string; channel?: string; voice?: unknown }>(req), { text: "string", channel: "string" })
      if (!text?.trim()) return Response.json({ ok: false, error: "empty" }, { status: 400 })
      const ch = resolveChannel(channel)
      if (!ch) return Response.json({ ok: false, error: "no such channel" }, { status: 404 })
      // `/key NAME value` goes to secrets.env: the thread (and the brain) only
      // ever see the orchestrator's name-only confirmation.
      // Same gate as /api/inject: only from where the vault itself would accept
      // it, and a refused /key never reaches the thread (the value would land
      // in it and in the brain's prompt).
      let keyed: Awaited<ReturnType<typeof handleKeyCommand>> = null
      if (isKeyCommand(text)) {
        const gate = keyCommandGate(req)
        if (!gate.allowed) {
          const { status, ...refusal } = gate.refusal ?? { status: 403, error: "forbidden_network", message: "/key refusé. Rien enregistré." }
          companionLog(`/key refused (orchestrator) — ${refusal.error} peer=${gate.origin.peer}`)
          return Response.json({ ok: false, ...refusal }, { status })
        }
        keyed = await handleKeyCommand(text, gate.origin)
      }
      if (keyed) {
        const turn = orchAppendTurn("orchestrator", keyed.message, null, ch.id)
        orchEmit(turn)
        return Response.json({ ...keyed, turn }, { status: keyed.status })
      }
      const trimmed = text.trim()
      if (ch.id === BRAIN_THREAD && !voice) {
        const lastUser = getThread(ch.id).findLast((t) => t.role === "user")
        if (lastUser && lastUser.text === trimmed && Date.now() - lastUser.createdAt < 1_500) {
          return Response.json({ ok: true, turn: lastUser })
        }
      }
      const turn = orchAppendTurn("user", trimmed, null, ch.id, voiceCard(voice, ch.id))
      orchEmit(turn)
      // brain-v2: the brain thread goes to the supervised brain (persisted
      // outbox; 200 even while it is down), never to the front door.
      if (ch.id === BRAIN_THREAD) {
        brainWiring.enqueue(turn)
        return Response.json({ ok: true, turn })
      }
      // The front door (Jev route → status / quick look / old brain) answers
      // async; the user message is already recorded, so /send returns instantly
      // and the reply/proposal streams in.
      void frontDoor.handle(trimmed, ch)
      return Response.json({ ok: true, turn })
    })
  }
  if (url.pathname === "/api/orchestrator/dispatch" && req.method === "POST") {
    return withIdempotency(req, "orch-dispatch", () => dispatchRoute(req, dispatch))
  }
  if (url.pathname.startsWith("/api/orchestrator/task/") && req.method === "POST") {
    return taskActionRoute(req, url.pathname.slice("/api/orchestrator/task/".length), dispatch)
  }
  if (url.pathname.startsWith("/api/orchestrator/proposal/") && req.method === "POST") {
    return proposalRoute(req, url.pathname.slice("/api/orchestrator/proposal/".length), dispatch)
  }
  return null
}

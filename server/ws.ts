import { companionLog } from "./lib/log"
import type { ServerWebSocket, WebSocketHandler } from "bun"
import { resolveApproval, getPending } from "./lib/pty-manager"
import { resolveQuestion, getPendingQuestions, type QuestionAnswer } from "./lib/questions"
import { handleKeyCommand, isKeyCommand } from "./lib/secret-store"
import { isSuperAuto } from "./lib/super-auto"
import { listSessions, waitingSummary } from "./lib/sessions"
import { getActivity, listActivities } from "./lib/activity"
import { getFeed } from "./lib/feed"
import { clients, broadcast, describeClient, HOST_INFO, type WsData } from "./state"
import { dialogWatcher } from "./wiring/dialogs"
import { deliverInject } from "./wiring/desk-deliver"
import { copyJobs } from "./wiring/copy-jobs"
import { builderJobs } from "./wiring/builder-jobs"
import { canvasSnapshot } from "./wiring/canvas"
import { designStateSnapshotFrame } from "./wiring/design-state"
import { wireSessions } from "./lib/shell-sessions"
import { terminalClose, terminalMessage, terminalOpen } from "./wiring/shell-sessions"
import { mirrorClose, mirrorMessage, mirrorOpen } from "./wiring/pane-mirror"
import { boardClose, boardMessage, boardOpen, closeBoardSockets } from "./wiring/board"
import { laneWsClose, laneWsMessage, laneWsOpen } from "./lib/canvas-event-snapshot"
import { brainEnabled } from "./lib/brain"
import { latestRows } from "./lib/brain-trace"
import { brainWiring } from "./wiring/brain"

// Protocol-level RFC 6455 keepalive: NAT / WireGuard (`10.8.0.x` → Caddy →
// 127.0.0.1:4245) drops silent TCP streams after ~60 s when macOS App Nap or
// WebKit throttles client-side JS/Swift timers (`code=1006`). Pinging every
// 25 s keeps intermediate tunnels warm and refreshes Bun's `idleTimeout` via
// the OS/WebKit C++ network layer's automatic PONG frames.
export const WS_IDLE_TIMEOUT_S = 60
export const WS_KEEPALIVE_PING_MS = 25_000

const activeSockets = new Set<ServerWebSocket<WsData>>()
let keepaliveTimer: ReturnType<typeof setInterval> | null = null

function trackSocketOpen(ws: ServerWebSocket<WsData>): void {
  activeSockets.add(ws)
  if (keepaliveTimer) return
  keepaliveTimer = setInterval(() => {
    for (const sock of activeSockets) {
      try { if (sock.readyState === 1) sock.ping() } catch { /* closing */ }
    }
  }, WS_KEEPALIVE_PING_MS)
  keepaliveTimer.unref?.()
}

function trackSocketClose(ws: ServerWebSocket<WsData>): void {
  activeSockets.delete(ws)
  if (activeSockets.size === 0 && keepaliveTimer) {
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
}

/** Close all active `/ws`, `/api/board/sync`, and lane sockets cleanly (e.g. `1012` Service Restart). */
export function shutdownWebSockets(code = 1012, reason = "restart"): { clients: number; board: number } {
  const clientCount = clients.size
  for (const ws of clients) {
    try { ws.close(code, reason) } catch { /* ignore */ }
  }
  clients.clear()
  const boardCount = closeBoardSockets(code, reason)
  for (const ws of activeSockets) {
    try { ws.close(code, reason) } catch { /* ignore */ }
  }
  activeSockets.clear()
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
  return { clients: clientCount, board: boardCount }
}

// WebSocket handlers: on open, send the init frame, the host's copy jobs,
// then replay pending approvals/questions; on message, approve/deny/answer/input/ping; on close,
// drop the client. Same frames and log lines as before the split.
export const websocket: WebSocketHandler<WsData> = {
  idleTimeout: WS_IDLE_TIMEOUT_S,
  sendPings: true,
  open(ws) {
    trackSocketOpen(ws)
    if (ws.data.terminal) return terminalOpen(ws)
    if (ws.data.mirror) return mirrorOpen(ws)
    if (ws.data.board) return boardOpen(ws)
    if (ws.data.lane) return laneWsOpen(ws, ws.data.lane.laneId)
    clients.add(ws)
    companionLog(`\x1b[2mws open ${describeClient("ws", ws.data.client)} (${clients.size} client${clients.size === 1 ? "" : "s"})\x1b[0m`)

    const pendingList = getPending()
    // brain-v2: only on the brain host; absent everywhere else (shipped init unchanged).
    const brain = brainEnabled() ? brainWiring.status() : null

    // init FIRST, replays after: iOS treats init as "this host resynced" and
    // drops every approval/question it holds from the host (resetHostState).
    // Replaying before init meant a phone reconnecting mid-question (push
    // tap from the background) got the question and wiped it a frame later.
    ws.send(JSON.stringify({
      type: "init",
      pending: pendingList.length,
      ...waitingSummary(),
      activity: getActivity(),
      activities: listActivities(),
      feed: getFeed(),
      sessions: wireSessions(listSessions()),
      superAuto: isSuperAuto(),
      dialogs: dialogWatcher.current(),
      host: HOST_INFO,
      ...(brain ? { brain } : {}),
    }))
    // brain-v2 right after init (same reset trap): the brain's status, then the trace snapshot.
    if (brain) {
      ws.send(JSON.stringify({ type: "brain", ...brain }))
      ws.send(JSON.stringify({ type: "brain_trace", op: "snapshot", rows: latestRows() }))
      const activeDraft = brainWiring.activeDraftFrame?.() ?? null
      if (activeDraft) ws.send(JSON.stringify({ ...activeDraft, type: "brain_stream" }))
    }
    // The host's copy jobs right after init (same reset trap), only when any.
    const copies = copyJobs.frame()
    if (copies.jobs.length > 0) ws.send(JSON.stringify(copies))
    // The brain's builder jobs (wiring/builder-jobs.ts), only when any.
    const builds = builderJobs.frame()
    if (builds.jobs.length > 0) ws.send(JSON.stringify(builds))
    // The canvas board + tri-state status (wiring/canvas.ts), only when the board has nodes.
    const canvas = canvasSnapshot()
    if (canvas) ws.send(JSON.stringify(canvas))
    const designFrame = designStateSnapshotFrame()
    if (designFrame) ws.send(JSON.stringify(designFrame))
    for (const req of pendingList) {
      ws.send(JSON.stringify({
        type: "approval",
        id: req.id,
        agent: req.agent ?? "claude",
        tool: req.tool,
        input: req.input,
        sessionId: req.sessionId,
        cwd: req.cwd,
        ...(req.reason ? { reason: req.reason } : {}),
      }))
    }

    // Replay any pending questions too — without this, a phone that
    // reconnects mid-question would stay blank until Claude asks
    // something new.
    for (const q of getPendingQuestions()) {
      ws.send(JSON.stringify({
        type: "question",
        id: q.id,
        agent: q.agent ?? "claude",
        sessionId: q.sessionId,
        cwd: q.cwd,
        questions: q.questions,
      }))
    }
  },
  async message(ws, raw) {
    if (ws.data.terminal) return terminalMessage(ws, raw)
    if (ws.data.mirror) return mirrorMessage(ws, raw)
    if (ws.data.board) return boardMessage(ws, raw)
    if (ws.data.lane) return laneWsMessage(ws, ws.data.lane.laneId, raw)
    let msg: {
      type: string
      id?: string
      text?: string
      key?: string
      cwd?: string
      answers?: Array<{ selected?: string[]; otherText?: string }>
    }
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString())
    } catch { return }

    switch (msg.type) {
      case "approve":
      case "deny":
        if (msg.id) {
          const decision = msg.type === "approve" ? "allow" : "deny"
          const ok = resolveApproval(msg.id, decision, { device: ws.data.client?.device })
          logResolve(ws, "approval", msg.id, decision, ok)
          // Only a decision that actually reached a waiting hook is announced.
          // A late/duplicate one (already expired, answered elsewhere, or
          // decided on another phone) tells only its sender, so no phone
          // shows OK/DENY for something that never happened.
          if (ok) broadcast({ type: "resolved", id: msg.id, decision })
          else resolveFailed(ws, msg.id)
        }
        break
      case "answer":
        if (msg.id && Array.isArray(msg.answers) && msg.answers.length > 0) {
          const answers: QuestionAnswer[] = msg.answers.map((a) => ({
            selected: Array.isArray(a.selected) ? a.selected.filter((s) => typeof s === "string") : [],
            otherText: typeof a.otherText === "string" ? a.otherText : undefined,
          }))
          const ok = resolveQuestion(msg.id, answers, { device: ws.data.client?.device })
          logResolve(ws, "question", msg.id, "answered", ok)
          if (ok) broadcast({ type: "resolved", id: msg.id, decision: "answered" })
          else resolveFailed(ws, msg.id)
        }
        break
      case "input":
        if (msg.text?.trim()) {
          // `/key NAME value` goes to secrets.env, never into the pane or a log —
          // only on a socket that passed the vault's bar at upgrade (trusted
          // network + header bearer). Refused = reported, never injected.
          if (isKeyCommand(msg.text) && !ws.data.keyGate?.allowed) {
            const refusal = ws.data.keyGate?.refusal ?? { status: 403, error: "forbidden_network", message: "/key refusé. Rien enregistré." }
            companionLog(`ws /key refused — ${refusal.error} peer=${ws.data.keyGate?.origin.peer ?? "?"}`)
            try { ws.send(JSON.stringify({ type: "key_saved", key: msg.key, cwd: msg.cwd, ok: false, ...refusal })) } catch { /* ignore */ }
            break
          }
          const keyed = isKeyCommand(msg.text) ? await handleKeyCommand(msg.text, ws.data.keyGate?.origin) : null
          if (keyed) {
            companionLog(`ws /key ${keyed.name ?? "?"} → ${keyed.ok ? "saved" : keyed.error}`)
            try { ws.send(JSON.stringify({ type: "key_saved", key: msg.key, cwd: msg.cwd, ...keyed })) } catch { /* ignore */ }
            break
          }
          const reset = "\x1b[0m"; const cyan = "\x1b[36m"; const red = "\x1b[31m"
          companionLog(`${cyan}ws inject${reset} → ${msg.key || msg.cwd || "(no target)"} "${msg.text.slice(0, 60)}"`)
          // The one inject path (wiring/desk-deliver.ts): same refusals and delivery as POST /api/inject.
          const res = await deliverInject(msg.text.trim(), msg.key, msg.cwd)
          const body = await res.json().catch(() => ({})) as Record<string, unknown>
          // not_submitted / turn_failed already went to every client.
          if (body.ok !== true && body.error !== "not_submitted") {
            companionLog(`${red}ws inject refused${reset} — ${String(body.error ?? res.status)}`)
            // `osascript_failed` is the pane path's code shipped iOS builds switch on (it dies with that path, P3).
            const error = body.error === "deliver_failed" ? "osascript_failed" : body.error
            try { ws.send(JSON.stringify({ ...body, type: "inject_error", error, key: msg.key, cwd: msg.cwd })) } catch { /* ignore */ }
          }
        }
        break
      case "ping":
        ws.send(JSON.stringify({ type: "pong" }))
        break
    }
  },
  close(ws, code) {
    trackSocketClose(ws)
    if (ws.data.terminal) return terminalClose(ws)
    if (ws.data.mirror) return mirrorClose(ws)
    if (ws.data.board) return boardClose(ws)
    if (ws.data.lane) return laneWsClose(ws, ws.data.lane.laneId)
    clients.delete(ws)
    companionLog(`\x1b[2mws close ${describeClient("ws", ws.data.client)} code=${code} (${clients.size} left)\x1b[0m`)
  },
}

// `resolve_failed` goes to the requesting client only: the id is no longer
// pending (expired, ended elsewhere, or already decided).
function resolveFailed(ws: ServerWebSocket<WsData>, id: string): void {
  try { ws.send(JSON.stringify({ type: "resolve_failed", id, reason: "gone" })) } catch { /* ignore */ }
}

function logResolve(ws: ServerWebSocket<WsData>, what: "approval" | "question", id: string, decision: string, ok: boolean): void {
  const tag = ok ? "\x1b[36mresolve\x1b[0m" : "\x1b[33mresolve failed (gone)\x1b[0m"
  companionLog(`${tag} ${what} ${id.slice(0, 8)} → ${decision} ${describeClient("ws", ws.data.client)}`)
}

import { checkBearer, checkBearerHeaderOnly, unauthorized } from "./lib/auth"
import { BadJsonBody } from "./lib/json-body"
import { type WsData, HOST_INFO, broadcast, clientBuild, clientInfo } from "./state"
import "./wiring/events"
import { GITHUB_WEBHOOK_PATH, handleGithubWebhookRoute } from "./routes/github-webhook"
import { handleHookRoute } from "./routes/hooks"
import { deliverInject, handleApiRoute } from "./routes/api"
import { handleOrchestratorRoute } from "./routes/orchestrator"
import { handleTriageRoute } from "./routes/triage"
import { handleDialogRoute } from "./routes/dialogs"
import { handleModelRoute } from "./routes/model"
import { handleCommandRoute } from "./routes/command"
import { handleAttachRoute } from "./routes/attach"
import { handleMediaRoute } from "./routes/media"
import { handleFilesRoute } from "./routes/files"
import { handleGoalsRoute } from "./routes/goals"
import { handleBodyRoute } from "./routes/body"
import { handleVaultRoute } from "./routes/vault"
import { handleRecordsRoute } from "./routes/records"
import { VOICE_UPLOAD_PATH, handleCaptureRoute } from "./routes/capture"
import { handleTripsRoute } from "./routes/trips"
import { handleAutoCompactRoute } from "./routes/auto-compact"
import { handleGaugeRoute } from "./routes/gauge"
import { handleCopyJobsRoute } from "./routes/copy-jobs"
import { handleBuilderJobsRoute } from "./routes/builder-jobs"
import { handleWorkerMcpRoute } from "./routes/worker-mcp"
import { BOARD_SYNC_PATH, boardCors, handleBoardRoute } from "./routes/board"
import { handleMyTasksRoute } from "./routes/my-tasks"
import { handleTasteRoute } from "./routes/taste"
import { handleNotesRoute } from "./routes/notes"
import { createTasksAgentRoute } from "./routes/tasks-agent"
import { tasksAgent, tasksChat } from "./wiring/tasks-agent"
import { createCanvasRoute } from "./routes/canvas"
import { handleCanvasEventLogRoute, matchLaneWsPath, WS_LANES_PREFIX } from "./routes/canvas-event-log"
import { handleDesignStateRoute } from "./routes/design-state"
import { readReferences } from "./lib/canvas"
import { companionDbBackend } from "./lib/dashboard-client"
import { dashboardReadCanvasReferences } from "./lib/dashboard-reads"
import { sqldQuery } from "./lib/tls-sqld"
import { canvasPickNotify, canvasSend, canvasStatus, canvasStore, referencesFor, setCanvasDeliver } from "./wiring/canvas"
import { startDesignStateWatcher, syncDesignStateFromCanvasPick } from "./wiring/design-state"
import { keyCommandGate, originLabel, recordPeer } from "./lib/vault-guard"
import { funnelRequestAllowed, hookCallerAllowed, hostAllowed, watchTailscaleName } from "./lib/request-gate"
import { websocket } from "./ws"
import { disableAutoSelectFamily } from "./lib/apns"
import { waitForFirstDiscovery } from "./lib/discover"
import { getShellSession } from "./lib/shell-sessions"
import { listSessions, resolveSession } from "./lib/sessions"
import { MAX_ATTACHES_PER_KEY, TERMINAL_PATH, parseTerminalSize, shellNetworkRefusal } from "./lib/terminal-bridge"
import { attachCount } from "./wiring/shell-sessions"
import { PANE_MIRROR_PATH, paneMirrorUpgrade } from "./lib/pane-mirror"
import { mirrorViewerCount } from "./wiring/pane-mirror"
import { ensureUtf8Locale } from "./lib/tmux-pane"
import { brainRoute } from "./routes/brain"
import { sweepRoute } from "./routes/brain-sweeps"
import { handleWorkerBlockedRoute } from "./routes/worker-blocked"
import { brainWiring, setBrainDeliver } from "./wiring/brain"
import { brainEnabled } from "./lib/brain"
import { startAutoDeploy } from "./wiring/auto-deploy"
import { startBrainSyncOutbox } from "./wiring/brain-handoff"
import { replayWorkerPrLinks } from "./wiring/worker-mcp"

// How long a /ws upgrade may wait for the boot discovery pass. The phone
// treats init's `sessions` as authoritative, so an init sent before discovery
// finished wipes its list. Bounded: a slow ps/lsof must not lock clients out.
ensureUtf8Locale()

const WS_FIRST_DISCOVERY_WAIT_MS = 3_000
// Above the 150 s upstream timeout the forwarding host waits on.
const VOICE_UPLOAD_IDLE_TIMEOUT_S = 200

const handleTasksAgentRoute = createTasksAgentRoute({ agent: tasksAgent, chat: tasksChat, notify: broadcast })
setCanvasDeliver(deliverInject)
setBrainDeliver(deliverInject)
const handleCanvasRoute = createCanvasRoute({
  store: canvasStore,
  status: canvasStatus,
  host: HOST_INFO.name,
  notify: broadcast,
  send: canvasSend,
  references: referencesFor,
  pickNotify: canvasPickNotify,
  onPick: (node) => { void syncDesignStateFromCanvasPick(node) },
  query: sqldQuery,
  readRefs: (nodes) => (companionDbBackend() === "dashboard" ? dashboardReadCanvasReferences(nodes) : readReferences(nodes, sqldQuery)),
})

export function createCompanionServer(port: number) {
  // Before any outbound node:net / http2 connect (APNs, broker): Bun's
  // happy-eyeballs path is a known process crash — see lib/apns.ts.
  disableAutoSelectFamily()
  void startBrainSyncOutbox().finally(() => replayWorkerPrLinks())
  startDesignStateWatcher()
  // brain-v2: the supervised brain agent runs on the host that opts in (Zettlab).
  // and with it the auto-deployer (wiring/auto-deploy.ts: claude-companion + claude-config follow origin/main).
  // The stuck-events sweep is poked by the weft pr-watch flow via /hooks/brain/stuck-sweep.
  if (brainEnabled()) { brainWiring.start(); startAutoDeploy() }
  watchTailscaleName()
  const server = Bun.serve<WsData>({
    port,
    hostname: "0.0.0.0",
    async fetch(req, server) {
      const url = new URL(req.url)
      // DNS rebinding (lib/request-gate.ts): an unknown Host never reaches a route.
      if (!hostAllowed(req.headers.get("host"))) return new Response("Misdirected request\n", { status: 421 })
      // TCP peer for the vault's network gate and the resolve/WS audit log
      // (routes only get req + url). Weak map: dies with the Request.
      recordPeer(req, server.requestIP(req)?.address)
      // Public Tailscale Funnel requests may only hit the signature-verified webhook route.
      if (!funnelRequestAllowed(req, url.pathname)) {
        return Response.json({ ok: false, error: "forbidden_funnel" }, { status: 403 })
      }

      // ── Auth gate ──
      // Hooks endpoints are called by local Claude Code shell scripts on the
      // same machine, which carry no credentials: /hooks/* needs a direct
      // loopback peer (not tailscale serve) OR the Bearer — a tailnet/LAN
      // caller could otherwise push fake approval cards, register sessions
      // or end real ones. `/` and `/health` are open plain-text probes.
      // Everything else — /ws, /api/* — requires a valid Bearer token. Without this gate any device on the
      // LAN could hit /api/inject and paste arbitrary keystrokes.
      const isHookCall = url.pathname.startsWith("/hooks/")
      if (isHookCall && !hookCallerAllowed(req)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 })
      // CORS preflight for the Canvas page (routes/board.ts): carries no token by design.
      const preflight = boardCors(req, url)
      if (preflight) return preflight
      const isStateMutation = url.pathname === "/ws" || url.pathname.startsWith(WS_LANES_PREFIX) || url.pathname.startsWith("/api/")
      if (isStateMutation && !checkBearer(req)) {
        return unauthorized()
      }
      // A one-shot voice upload streams ~50 chunks + finalize (Deepgram) to the
      // dashboard before replying — far past Bun's 10 s idle default. After the
      // gate: unauthenticated callers keep the default.
      if (url.pathname === VOICE_UPLOAD_PATH) server.timeout(req, VOICE_UPLOAD_IDLE_TIMEOUT_S)
      // bin/lead waits for the lead's clone and start.
      if (url.pathname === "/hooks/brain/lead") server.timeout(req, 180)
      // await_task on the Inverted MCP worker plane can long-poll up to 120 s.
      if (url.pathname === "/api/mcp/workers" || url.pathname === "/hooks/brain/workers-mcp") server.timeout(req, 150)
      // A merge: the gate's 20 s, then readiness, `gh pr merge` and its read-back at 60 s each (GH_TIMEOUT_MS).
      if (url.pathname === "/hooks/brain/pr-merge" || url.pathname === "/hooks/brain/ui" || url.pathname === "/api/brain/a2ui/action" || /^\/api\/orchestrator\/triage\/[^/]+\/choose$/.test(url.pathname)) server.timeout(req, 200)
      // ask-secret long-polls GET /api/vault/requests/<id>?wait=25.
      if (req.method === "GET" && /^\/api\/vault\/requests\/[^/]+$/.test(url.pathname)) server.timeout(req, 40)
      // bin/media downloads and decodes a video: up to ~120 s (lib/link-media.ts).
      if (url.pathname === "/hooks/brain/media") server.timeout(req, 150)
      // First-time git clone during GitHub webhook dispatch can exceed 10 s.
      if (url.pathname === GITHUB_WEBHOOK_PATH) server.timeout(req, 60)

      // ── Public liveness probe ──
      // Used by the hook scripts to skip the 300s wait when the server is
      // down. Returns nothing sensitive — just confirms the port is alive.
      if (url.pathname === "/health") {
        return Response.json({ ok: true })
      }

      // ── WebSocket upgrade ──
      if (url.pathname === "/ws") {
        // Immediate except in the first seconds after boot (lib/discover.ts).
        await waitForFirstDiscovery(WS_FIRST_DISCOVERY_WAIT_MS)
        const upgraded = server.upgrade(req, {
          data: { id: crypto.randomUUID(), client: clientInfo(req, originLabel(req)), keyGate: keyCommandGate(req), build: clientBuild(req) },
        })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 500 })
      }

      // ── Canvas board sync (routes/board.ts, wiring/board.ts) ──
      // After the Bearer gate: the WKWebView page sends ?token= (no WS headers).
      if (url.pathname === BOARD_SYNC_PATH) {
        if (!brainEnabled()) return Response.json({ ok: false, error: "board_disabled" }, { status: 404 })
        const sessionId = url.searchParams.get("sessionId") ?? ""
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return Response.json({ ok: false, error: "bad_session" }, { status: 400 })
        const upgraded = server.upgrade(req, { data: { id: crypto.randomUUID(), client: clientInfo(req, originLabel(req)), board: { sessionId } } })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 500 })
      }

      // ── Event-sourced canvas lane sync (routes/canvas-event-log.ts) ──
      // Behind the Bearer gate above; the socket is bound to its URL lane.
      if (url.pathname.startsWith(WS_LANES_PREFIX)) {
        const laneId = matchLaneWsPath(url.pathname)
        if (!laneId) return Response.json({ ok: false, error: "bad_lane" }, { status: 400 })
        const upgraded = server.upgrade(req, {
          data: { id: crypto.randomUUID(), client: clientInfo(req, originLabel(req)), lane: { laneId } },
        })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 500 })
      }

      // ── Live terminal (lib/terminal-bridge.ts) ──
      // Behind the Bearer gate above like every /api/* path. Unknown key → 410
      // before any upgrade, so nothing is spawned for a stale row.
      // Header token only: a remote shell must not authenticate with a token
      // in the URL (URLs land in proxy and access logs).
      if (url.pathname === TERMINAL_PATH) {
        if (!checkBearerHeaderOnly(req)) return unauthorized()
        const refused = shellNetworkRefusal(req)
        if (refused) return refused
        const key = url.searchParams.get("key") ?? ""
        if (!getShellSession(key)) return Response.json({ ok: false, error: "target_gone" }, { status: 410 })
        const size = parseTerminalSize(url.searchParams.get("cols"), url.searchParams.get("rows"))
        if (!size) return Response.json({ ok: false, error: "bad_size" }, { status: 400 })
        if (attachCount(key) >= MAX_ATTACHES_PER_KEY) return Response.json({ ok: false, error: "too_many_attaches" }, { status: 429 })
        const upgraded = server.upgrade(req, {
          data: { id: crypto.randomUUID(), client: clientInfo(req, originLabel(req)), terminal: { key, ...size } },
        })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 500 })
      }

      // ── Pane mirror (lib/pane-mirror.ts) ──
      // Same gates as /api/terminal: header-only Bearer, the vault network
      // rule, a session key this server knows, and it must have a tmux pane.
      if (url.pathname === PANE_MIRROR_PATH) {
        const t = paneMirrorUpgrade(req, url, { authorized: checkBearerHeaderOnly, lookup: resolveSession, viewers: mirrorViewerCount })
        if (t instanceof Response) return t
        const upgraded = server.upgrade(req, {
          data: { id: crypto.randomUUID(), client: clientInfo(req, originLabel(req)), mirror: t },
        })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 500 })
      }

      // Route chain — hooks, phone API, orchestrator, dialog mirror. Each
      // returns null for paths it doesn't own; the plain `/` page is last.
      try {
        for (const route of [handleWorkerBlockedRoute, handleGithubWebhookRoute, handleHookRoute, sweepRoute, brainRoute, handleWorkerMcpRoute, handleBoardRoute, handleCanvasEventLogRoute, handleApiRoute, handleTriageRoute, handleOrchestratorRoute, handleDialogRoute, handleModelRoute, handleCommandRoute, handleAttachRoute, handleMediaRoute, handleFilesRoute, handleGoalsRoute, handleBodyRoute, handleVaultRoute, handleRecordsRoute, handleCaptureRoute, handleTripsRoute, handleAutoCompactRoute, handleGaugeRoute, handleCopyJobsRoute, handleBuilderJobsRoute, handleTasksAgentRoute, handleMyTasksRoute, handleTasteRoute, handleNotesRoute, handleDesignStateRoute, handleCanvasRoute]) {
          const handled = await route(req, url)
          if (handled) return handled
        }
      } catch (err) {
        if (err instanceof BadJsonBody) return Response.json({ ok: false, error: "bad_json" }, { status: 400 })
        throw err
      }

      // No browser client any more — the PWA was retired on 2026-09-24; the
      // iOS app is the only client. `/` says so in plain text, the rest 404s.
      if (url.pathname === "/") {
        return new Response(
          "Claude Companion server. Pair the iOS app with the host and the token printed at boot. GET /health for liveness.\n",
          { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" } },
        )
      }
      return new Response("Not found", { status: 404 })
    },
    websocket,
  })

  return server
}

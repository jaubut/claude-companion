import { checkBearer, unauthorized } from "../lib/auth"
import { pidInAncestry } from "../lib/agent-pid"
import { getHookSecret, verifyHookSecret } from "../lib/agent-sandbox"
import { BRAIN_AGENT, LEAD_PREFIX, brainEnabled } from "../lib/brain"
import { type Session, listSessions } from "../lib/sessions"
import { clientOrigin, peerOf } from "../lib/vault-guard"
import { RECEIPT_TOOLS, type WorkerMcpHandler } from "../lib/worker-mcp"
import { type BrainWiring, brainWiring } from "../wiring/brain"
import { workerMcp } from "../wiring/worker-mcp"

// Inverted MCP routes (BKM-Q24R Phase 3):
//   POST /api/mcp/workers         → JSON-RPC 2.0 MCP endpoint (Bearer-gated for cross-host delegation).
//   POST /hooks/brain/workers-mcp → Loopback endpoint for local `bin/worker` (verified brain or lead-<repo> pid).

export interface WorkerMcpRouteDeps {
  mcp?: WorkerMcpHandler
  enabled?: () => boolean
  wiring?: Pick<BrainWiring, "status"> & Partial<Pick<BrainWiring, "noteSideEffect">>
  sessions?: () => Array<Pick<Session, "key" | "sessionId" | "pid" | "taskId">>
  hookSecret?: (taskId: string, sessionId?: string) => string | null
}

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.json() as unknown
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function callerAuthorizedOnHook(req: Request, deps: WorkerMcpRouteDeps): boolean {
  const origin = clientOrigin(req, peerOf(req))
  if (origin.transport !== "loopback") return false
  if (checkBearer(req)) return true
  const taskId = req.headers.get("x-companion-task-id")?.trim() ?? ""
  if (!taskId) return false
  const providedSecret = req.headers.get("x-companion-hook-secret")?.trim() ?? ""
  const lookup = deps.hookSecret ?? getHookSecret
  const sessions = (deps.sessions ?? listSessions)()
  if (taskId === BRAIN_AGENT) {
    const st = (deps.wiring ?? brainWiring).status()
    if (!st.sessionKey) return false
    const s = sessions.find((x) => x.key === st.sessionKey)
    if (!s || s.taskId !== BRAIN_AGENT) return false
    const expectedSecret = lookup(BRAIN_AGENT, s.sessionId)
    if (expectedSecret) {
      return verifyHookSecret(providedSecret, expectedSecret)
    }
    if (providedSecret) return false
    const pid = req.headers.get("x-companion-pid")?.trim() ?? ""
    if (!pid) return false
    const brain = sessions.find((x) => x.key === st.sessionKey && (x.pid === pid || pidInAncestry(pid, x.pid))) ?? sessions.find((x) => x.pid === pid)
    return !!brain && brain.key === s.key && brain.sessionId === s.sessionId && brain.taskId === BRAIN_AGENT
  }
  if (taskId.startsWith(LEAD_PREFIX)) {
    const activeLeads = sessions.filter((x) => x.taskId === taskId)
    if (activeLeads.length === 0) return false
    const expectedSecret = activeLeads.map((x) => lookup(taskId, x.sessionId)).find((sec): sec is string => !!sec) ?? lookup(taskId)
    if (expectedSecret) {
      return verifyHookSecret(providedSecret, expectedSecret)
    }
    if (providedSecret) return false
    const pid = req.headers.get("x-companion-pid")?.trim() ?? ""
    if (!pid) return false
    return activeLeads.some((x) => x.pid === pid || pidInAncestry(pid, x.pid))
  }
  return false
}

export function createWorkerMcpRoute(deps: WorkerMcpRouteDeps = {}) {
  const mcp = deps.mcp ?? workerMcp
  return async function handleWorkerMcpRoute(req: Request, url: URL): Promise<Response | null> {
    if (url.pathname !== "/api/mcp/workers" && url.pathname !== "/hooks/brain/workers-mcp") {
      return null
    }
    if (req.method !== "POST") {
      return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 })
    }
    if (url.pathname === "/api/mcp/workers") {
      if (!checkBearer(req)) return unauthorized()
    } else {
      if (!(deps.enabled ?? brainEnabled)()) {
        return Response.json({ ok: false, error: "brain_disabled" }, { status: 403 })
      }
      if (!callerAuthorizedOnHook(req, deps)) {
        return Response.json({ ok: false, error: "forbidden" }, { status: 403 })
      }
    }

    const body = await readObject(req)
    if (!body) {
      return Response.json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }, { status: 400 })
    }

    // Only the brain host's receipt relay (Bearer, cross-host or in-process) may drain an outbox, never an agent.
    const tool = (body.params as { name?: unknown } | undefined)?.name
    if (url.pathname !== "/api/mcp/workers" && typeof tool === "string" && RECEIPT_TOOLS.has(tool)) {
      return Response.json({ ok: false, error: "forbidden" }, { status: 403 })
    }
    if (
      url.pathname === "/hooks/brain/workers-mcp" &&
      req.headers.get("x-companion-task-id")?.trim() === BRAIN_AGENT &&
      (tool === "dispatch_task" || tool === "interrupt_task")
    ) {
      ;(deps.wiring ?? brainWiring).noteSideEffect?.(`worker:${tool}`)
    }

    const res = await mcp.handleRpc(body)
    if (res === null) {
      return new Response(null, { status: 202 })
    }
    return Response.json(res)
  }
}

export const handleWorkerMcpRoute = createWorkerMcpRoute()

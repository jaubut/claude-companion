import { brainEnabled } from "../lib/brain"
import { resolveVaultKey } from "../lib/ops-triage"
import { clientOrigin, peerOf } from "../lib/vault-guard"
import { autoDeploy } from "../wiring/auto-deploy"
import { runStuckSweep } from "../wiring/brain-stuck-events"

// The weft pr-watch flow's sweep pokes (brain-as-flow slices 2-3): loopback +
// FLOW_INGRESS_KEY bearer, one tick per call. All logic and state live in the
// wiring modules; this route only authenticates the clock and runs one tick.

export interface SweepRouteDeps {
  enabled: () => boolean
  flowKey?: string | null
  runSweep?: () => Promise<void>
  runDeploySweep?: () => Promise<void>
}

const fail = (status: number, error: string): Response => Response.json({ ok: false, error }, { status })

function flowRefusal(req: Request, key: string | null): Response | null {
  const origin = clientOrigin(req, peerOf(req))
  if (origin.transport !== "loopback") return fail(403, "forbidden")
  if (!key) return fail(503, "flow_key_unset")
  if ((req.headers.get("authorization")?.trim() ?? "") !== `Bearer ${key}`) return fail(403, "forbidden")
  return null
}

export function createSweepRoute(deps: SweepRouteDeps = { enabled: brainEnabled }) {
  return async (req: Request, url: URL): Promise<Response | null> => {
    const p = url.pathname
    if (p !== "/hooks/brain/stuck-sweep" && p !== "/hooks/brain/deploy-sweep") return null
    if (req.method !== "POST") return fail(405, "method_not_allowed")
    if (!deps.enabled()) return fail(404, "brain_disabled")
    const key = deps.flowKey !== undefined ? deps.flowKey : resolveVaultKey("FLOW_INGRESS_KEY")
    const refused = flowRefusal(req, key)
    if (refused) return refused
    if (p === "/hooks/brain/stuck-sweep") {
      await (deps.runSweep ?? runStuckSweep)()
      return Response.json({ ok: true })
    }
    const tick = deps.runDeploySweep !== undefined ? deps.runDeploySweep : autoDeploy() ? () => autoDeploy()!.tick() : null
    if (!tick) return fail(503, "deploy_disabled")
    await tick()
    return Response.json({ ok: true })
  }
}

export const sweepRoute = createSweepRoute()

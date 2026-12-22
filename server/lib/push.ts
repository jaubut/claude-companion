import { listTokens, removeToken, type PushToken } from "./push-tokens"
import {
  apnsConfigured,
  resolveInterruptionLevel,
  sendApns,
  type ApnsPayload,
  type ApnsResult,
} from "./apns"
import { companionLog } from "./log"

export interface PushDispatchResult {
  sent: number
  pruned: number
  total: number
  failed?: number
}

export interface PushDeps {
  apnsConfigured: () => boolean
  listTokens: () => PushToken[]
  removeToken: (token: string) => void
  sendApns: (deviceToken: string, env: PushToken["environment"], payload: ApnsPayload) => Promise<ApnsResult>
  log: (msg: string) => void
}

export const pushDeps: PushDeps = {
  apnsConfigured,
  listTokens,
  removeToken,
  sendApns,
  log: companionLog,
}

/** Mask an APNs device token for safe operational logging (never exposes the raw token). */
export function maskDeviceToken(token: string): string {
  const t = token.trim()
  if (t.length <= 12) return "<redacted>"
  return `${t.slice(0, 6)}…${t.slice(-4)}`
}

function logPush(deps: PushDeps, msg: string): void {
  if (deps.log === companionLog && process.env.NODE_ENV === "test") return
  deps.log(msg)
}

// Fan out one payload to every registered device. Tokens that Apple rejects
// as BadDeviceToken / Unregistered / status 410 are removed so the DB stays
// self-cleaning (app uninstall, revoked token, etc). Actionable failures are
// logged with masked device metadata so silent APNs drops never go unnoticed.
export async function pushToAll(
  payload: ApnsPayload,
  deps: PushDeps = pushDeps,
): Promise<PushDispatchResult> {
  const level = resolveInterruptionLevel(payload)
  if (!deps.apnsConfigured()) {
    logPush(deps, `[push] skipped cat=${payload.category} level=${level} reason=not_configured`)
    return { sent: 0, pruned: 0, total: 0, failed: 0 }
  }
  const tokens = deps.listTokens()
  if (tokens.length === 0) {
    logPush(deps, `[push] skipped cat=${payload.category} level=${level} reason=no_tokens`)
    return { sent: 0, pruned: 0, total: 0, failed: 0 }
  }
  let sent = 0
  let pruned = 0
  let failed = 0
  await Promise.all(tokens.map(async t => {
    const r = await deps.sendApns(t.token, t.environment, payload)
    if (r.ok) {
      sent++
      return
    }
    failed++
    const shouldPrune = r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered"
    if (shouldPrune) {
      deps.removeToken(t.token)
      pruned++
    }
    const dev = t.deviceName ? ` dev=${t.deviceName}` : ""
    const reason = (r.reason ?? "unknown").replace(/\s+/g, " ").slice(0, 120)
    logPush(
      deps,
      `[push] failed cat=${payload.category} level=${level} env=${t.environment}${dev} token=${maskDeviceToken(t.token)} status=${r.status} reason=${reason}${shouldPrune ? " pruned=true" : ""}`,
    )
  }))
  logPush(
    deps,
    `[push] cat=${payload.category} level=${level} sent=${sent}/${tokens.length}${pruned ? ` pruned=${pruned}` : ""}${failed ? ` failed=${failed}` : ""}`,
  )
  return { sent, pruned, total: tokens.length, failed }
}

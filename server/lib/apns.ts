import { readFileSync } from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ApnsEnv } from "./push-tokens"

// Read env lazily — cli.ts loads ~/.claude-companion/.env AFTER all ES module
// imports have resolved, so grabbing these at module-init time would see empty
// strings. Instead, every call site goes through these getters.
function teamId(): string { return process.env.APNS_TEAM_ID ?? "" }
function keyId(): string { return process.env.APNS_KEY_ID ?? "" }
function p8Path(): string {
  const raw = (process.env.APNS_KEY_P8_PATH ?? "").trim()
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2))
  return raw
}
function bundleId(): string { return process.env.APNS_BUNDLE_ID ?? "" }

// Broker mode — if BROKER_URL + BROKER_TOKEN are set, forward sends to a
// hosted broker that holds the .p8 server-side. Beta testers who don't have
// their own Apple Dev account can still receive push by pointing at Jeremie's
// broker. Direct mode (apnsConfigured() below) remains the path for self-
// hosters who set up their own keys.
function brokerUrl(): string { return (process.env.BROKER_URL ?? "").trim() }
function brokerToken(): string { return (process.env.BROKER_TOKEN ?? "").trim() }
export function brokerConfigured(): boolean {
  return Boolean(brokerUrl() && brokerToken())
}

export function apnsConfigured(): boolean {
  if (brokerConfigured()) return true
  return Boolean(teamId() && keyId() && p8Path() && bundleId())
}

// .p8 PEM → CryptoKey, cached once per process.
let keyPromise: Promise<CryptoKey> | null = null
function getSigningKey(): Promise<CryptoKey> {
  if (!keyPromise) {
    keyPromise = (async () => {
      const pem = readFileSync(p8Path(), "utf8")
      const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g, "")
      const der = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
      return crypto.subtle.importKey(
        "pkcs8",
        der,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      )
    })().catch((err) => {
      keyPromise = null
      throw err
    })
  }
  return keyPromise
}

// JWT is valid up to 1h per Apple; refresh a bit early.
const JWT_TTL_MS = 50 * 60 * 1000
let cachedJwt: { token: string; issuedAt: number } | null = null

export function invalidateApnsJwt(): void {
  cachedJwt = null
}

export function resetApnsAuthForTests(): void {
  keyPromise = null
  cachedJwt = null
}

function b64url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function getJwt(): Promise<string> {
  if (cachedJwt && Date.now() - cachedJwt.issuedAt < JWT_TTL_MS) return cachedJwt.token
  const header = { alg: "ES256", kid: keyId(), typ: "JWT" }
  const payload = { iss: teamId(), iat: Math.floor(Date.now() / 1000) }
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const key = await getSigningKey()
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  )
  const jwt = `${signingInput}.${b64url(new Uint8Array(sigBuf))}`
  cachedJwt = { token: jwt, issuedAt: Date.now() }
  return jwt
}

export interface ApnsPayload {
  title: string
  /** One-line context shown between title and body on iOS banners. */
  subtitle?: string
  body: string
  // auto_compact: userInfo.cancelPath for a future iOS "Cancel" action (not
  // registered yet — a tap just opens the app; the push body says to type in
  // the pane). Contract: docs/auto-compact-api.md.
  category: "approval" | "question" | "waiting_input" | "briefing" | "body_alert" | "dispatch_task" | "auto_compact" | "auto_compact_done" | "secret_request" | "brain_reply" | "a2ui"
  /**
   * Overrides the category-derived level (`approval`/`question`/`secret_request` →
   * time-sensitive; `brain_reply`/`a2ui`/`dispatch_task`/`body_alert` → active;
   * `waiting_input`/`briefing`/`auto_compact*` → passive). `passive` = no sound,
   * priority 5; `active` and `time-sensitive` = sound, priority 10. Direct sends
   * only — the broker receives the payload as-is and may ignore it.
   */
  interruptionLevel?: "passive" | "active" | "time-sensitive"
  threadId?: string
  /**
   * `apns-collapse-id` (≤ 64 bytes): a later push with the same id replaces
   * the earlier banner instead of stacking. Set to the approval/question id so
   * a re-asked question does not leave two banners for one card.
   */
  collapseId?: string
  /** Arbitrary key/value data the iOS app can read from userInfo. */
  userInfo?: Record<string, string>
}

export interface ApnsResult {
  token: string
  ok: boolean
  status: number
  reason?: string
}

// APNs requires HTTP/2. Bun's `fetch` as of 1.3.x negotiates HTTP/1.1 with
// Apple's APNs endpoint and returns Malformed_HTTP_Response, so we use
// node:http2 directly. One session per env (sandbox/production) is reused
// across sends; Apple keeps idle connections alive for a while.
const sessions = new Map<ApnsEnv, http2.ClientHttp2Session>()

// Bun 1.3.11's happy-eyeballs (autoSelectFamily) connect path crashed the
// whole server 7x on 2026-09-14: `TypeError: null is not an object
// (evaluating 'context') at internalConnectMultipleTimeout (node:net:1129)`.
// That throw is inside a node:net timer, so no session 'error' listener can
// catch it — the only fix is to never take that path. Off per connect here,
// and process-wide at boot (disableAutoSelectFamily, called by
// createCompanionServer) for any other node:net client.
export const APNS_CONNECT_OPTIONS = { autoSelectFamily: false } as const

export function disableAutoSelectFamily(): boolean {
  try {
    net.setDefaultAutoSelectFamily(false)
    return net.getDefaultAutoSelectFamily() === false
  } catch {
    return false
  }
}

export function resolveInterruptionLevel(
  payload: Pick<ApnsPayload, "category" | "interruptionLevel">,
): "passive" | "active" | "time-sensitive" {
  if (payload.interruptionLevel) return payload.interruptionLevel
  if (payload.category === "approval" || payload.category === "question" || payload.category === "secret_request") {
    return "time-sensitive"
  }
  if (
    payload.category === "brain_reply" ||
    payload.category === "a2ui" ||
    payload.category === "dispatch_task" ||
    payload.category === "body_alert"
  ) {
    return "active"
  }
  return "passive"
}

export function buildApnsBody(payload: ApnsPayload): Record<string, unknown> {
  const level = resolveInterruptionLevel(payload)
  const interruptive = level !== "passive"
  const alert: Record<string, string> = { title: payload.title, body: payload.body }
  if (payload.subtitle) alert.subtitle = payload.subtitle
  const aps: Record<string, unknown> = {
    alert,
    "interruption-level": level,
    "thread-id": payload.threadId ?? payload.category,
    category: payload.category,
  }
  // Apple APNs expects `sound` to be omitted for silent/passive notifications.
  if (interruptive) aps.sound = "default"
  return {
    aps,
    ...(payload.userInfo ?? {}),
  }
}

export type ApnsConnect = (authority: string, options: http2.SecureClientSessionOptions) => http2.ClientHttp2Session

function dropSession(env: ApnsEnv, session: http2.ClientHttp2Session): void {
  if (sessions.get(env) === session) sessions.delete(env)
  try { session.close() } catch { /* already closed */ }
}

// `connect` is a test seam (a fake that emits 'error' like a failed dial).
export function getSession(env: ApnsEnv, connect: ApnsConnect = http2.connect): http2.ClientHttp2Session {
  const existing = sessions.get(env)
  if (existing && !existing.closed && !existing.destroyed) return existing
  const host = env === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com"
  // The 'error' listener is attached before anything can emit: an http2
  // session 'error' with no listener is an uncaught exception.
  const session = connect(host, { ...APNS_CONNECT_OPTIONS } as http2.SecureClientSessionOptions)
  session.on("error", () => { if (sessions.get(env) === session) sessions.delete(env) })
  session.on("close", () => { if (sessions.get(env) === session) sessions.delete(env) })
  session.on("goaway", () => { dropSession(env, session) })
  sessions.set(env, session)
  return session
}

export function closeApnsSessions(): void {
  for (const s of sessions.values()) { try { s.close() } catch { /* already closed */ } }
  sessions.clear()
}

export interface DirectApnsDeps {
  connect?: ApnsConnect
  getJwt?: () => Promise<string>
  invalidateJwt?: () => void
  topic?: () => string
  timeoutMs?: number
}

function isRetryableJwtError(res: ApnsResult): boolean {
  return res.status === 403 && (res.reason === "ExpiredProviderToken" || res.reason === "InvalidProviderToken")
}

async function sendDirectOnce(
  deviceToken: string,
  env: ApnsEnv,
  payload: ApnsPayload,
  bodyBytes: Buffer,
  interruptive: boolean,
  deps: DirectApnsDeps,
): Promise<{ result: ApnsResult; session: http2.ClientHttp2Session | null }> {
  let session: http2.ClientHttp2Session | null = null
  try {
    const jwt = await (deps.getJwt ?? getJwt)()
    session = getSession(env, deps.connect ?? http2.connect)
    const activeSession = session
    const timeoutMs = deps.timeoutMs ?? 10_000

    const result = await new Promise<ApnsResult>((resolve) => {
      const req = activeSession.request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${jwt}`,
        "apns-topic": (deps.topic ?? bundleId)(),
        "apns-push-type": "alert",
        "apns-priority": interruptive ? "10" : "5",
        "content-type": "application/json",
        "content-length": bodyBytes.length.toString(),
        ...(payload.collapseId && Buffer.byteLength(payload.collapseId) <= 64 ? { "apns-collapse-id": payload.collapseId } : {}),
      })

      // Manual timer instead of req.setTimeout() — http2's setTimeout
      // delegates to the underlying TLS socket and registers a `once`
      // listener there each call. The session is shared across all sends,
      // so listeners stack up and Node fires MaxListenersExceededWarning
      // after ~11 pushes. A plain setTimeout has no socket affinity.
      let settled = false
      const settle = (r: ApnsResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(r)
      }
      const timer = setTimeout(() => {
        req.close()
        settle({ token: deviceToken, ok: false, status: 0, reason: "timeout" })
      }, timeoutMs)

      let status = 0
      const chunks: Buffer[] = []

      req.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0)
      })
      req.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      req.on("end", () => {
        if (status === 200) return settle({ token: deviceToken, ok: true, status })
        let reason: string | undefined
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: string }
            reason = parsed.reason
          } catch { /* non-JSON body */ }
        }
        settle({ token: deviceToken, ok: false, status, reason })
      })
      req.on("error", (err) => {
        settle({ token: deviceToken, ok: false, status: 0, reason: err.message })
      })

      req.end(bodyBytes)
    })
    return { result, session }
  } catch (err) {
    return {
      result: { token: deviceToken, ok: false, status: 0, reason: err instanceof Error ? err.message : "send-failed" },
      session,
    }
  }
}

/** Direct HTTP/2 APNs send with one automatic retry after stale-session eviction or JWT refresh. */
export async function sendApnsDirect(
  deviceToken: string,
  env: ApnsEnv,
  payload: ApnsPayload,
  deps: DirectApnsDeps = {},
): Promise<ApnsResult> {
  const level = resolveInterruptionLevel(payload)
  const interruptive = level !== "passive"
  const bodyBytes = Buffer.from(JSON.stringify(buildApnsBody(payload)))

  const first = await sendDirectOnce(deviceToken, env, payload, bodyBytes, interruptive, deps)
  if (first.result.ok) return first.result

  if (first.result.status === 0 && first.session) {
    // Idle APNs HTTP/2 connections can close silently or return GOAWAY; reconnect once.
    dropSession(env, first.session)
    const retry = await sendDirectOnce(deviceToken, env, payload, bodyBytes, interruptive, deps)
    if (!retry.result.ok && retry.result.status === 0 && retry.session) {
      dropSession(env, retry.session)
    }
    return retry.result
  }

  if (isRetryableJwtError(first.result)) {
    ;(deps.invalidateJwt ?? invalidateApnsJwt)()
    const retry = await sendDirectOnce(deviceToken, env, payload, bodyBytes, interruptive, deps)
    return retry.result
  }

  return first.result
}

export async function sendApns(deviceToken: string, env: ApnsEnv, payload: ApnsPayload): Promise<ApnsResult> {
  if (brokerConfigured()) return sendViaBroker(deviceToken, env, payload)
  if (!apnsConfigured()) return { token: deviceToken, ok: false, status: 0, reason: "not-configured" }
  return sendApnsDirect(deviceToken, env, payload)
}

// Broker path — POST {deviceToken, env, payload} to BROKER_URL with a Bearer
// token. Broker holds the .p8 server-side and dispatches to APNs on our
// behalf. Used by beta testers who don't have their own Apple Dev account.
async function sendViaBroker(
  deviceToken: string,
  env: ApnsEnv,
  payload: ApnsPayload,
): Promise<ApnsResult> {
  const url = brokerUrl()
  const token = brokerToken()
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 12_000)
    const res = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceToken, env, payload }),
    })
    clearTimeout(timer)
    let parsed: { ok?: boolean; status?: number; reason?: string } = {}
    try { parsed = await res.json() as typeof parsed } catch { /* non-JSON */ }
    if (!res.ok) {
      return {
        token: deviceToken,
        ok: false,
        status: res.status,
        reason: parsed.reason ?? `broker-${res.status}`,
      }
    }
    return {
      token: deviceToken,
      ok: parsed.ok === true,
      status: parsed.status ?? 200,
      reason: parsed.reason,
    }
  } catch (err) {
    const reason = err instanceof Error
      ? (err.name === "AbortError" ? "broker-timeout" : err.message)
      : "broker-send-failed"
    return { token: deviceToken, ok: false, status: 0, reason }
  }
}

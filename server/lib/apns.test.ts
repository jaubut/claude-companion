import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import net from "node:net"
import type http2 from "node:http2"
import {
  APNS_CONNECT_OPTIONS,
  buildApnsBody,
  closeApnsSessions,
  disableAutoSelectFamily,
  getSession,
  resolveInterruptionLevel,
  sendApnsDirect,
} from "./apns"

test("happy-eyeballs is off process-wide after boot (Bun 1.3.11 node:net crash)", () => {
  const before = net.getDefaultAutoSelectFamily()
  try {
    expect(disableAutoSelectFamily()).toBe(true)
    expect(net.getDefaultAutoSelectFamily()).toBe(false)
  } finally {
    net.setDefaultAutoSelectFamily(before)
  }
})

// A dial that fails the way a dead network does: 'error' on the session.
class FakeSession extends EventEmitter {
  closed = false
  destroyed = false
  handler?: (headers: Record<string, string>, req: FakeStream) => void
  constructor(handler?: (headers: Record<string, string>, req: FakeStream) => void) {
    super()
    this.handler = handler
  }
  close() { this.closed = true; this.emit("close") }
  request(headers: Record<string, string>) {
    const req = new FakeStream()
    queueMicrotask(() => this.handler?.(headers, req))
    return req as unknown as http2.ClientHttp2Stream
  }
}

class FakeStream extends EventEmitter {
  closed = false
  body = ""
  close() { this.closed = true }
  end(chunk?: Buffer | string) {
    if (chunk) this.body += chunk.toString()
  }
}

test("APNs connect passes autoSelectFamily:false and survives session 'error' and 'goaway'", () => {
  closeApnsSessions()
  const seen: Array<{ authority: string; options: unknown }> = []
  const fake = new FakeSession()
  const connect = (authority: string, options: http2.SecureClientSessionOptions) => {
    seen.push({ authority, options })
    return fake as unknown as http2.ClientHttp2Session
  }
  const s = getSession("sandbox", connect)
  expect(s as unknown).toBe(fake)
  expect(seen[0]?.authority).toBe("https://api.sandbox.push.apple.com")
  expect(seen[0]?.options).toMatchObject({ autoSelectFamily: false })
  expect(APNS_CONNECT_OPTIONS.autoSelectFamily).toBe(false)

  // An unhandled http2 session 'error' would throw here; a listener must exist.
  expect(fake.listenerCount("error")).toBeGreaterThan(0)
  expect(() => fake.emit("error", new Error("connect ETIMEDOUT"))).not.toThrow()

  // The broken session is dropped: the next send dials fresh.
  const fake2 = new FakeSession()
  const s2 = getSession("sandbox", () => fake2 as unknown as http2.ClientHttp2Session)
  expect(s2 as unknown).toBe(fake2)

  // A GOAWAY from Apple drops and closes the idle session so the next push reconnects cleanly.
  expect(fake2.listenerCount("goaway")).toBeGreaterThan(0)
  fake2.emit("goaway")
  expect(fake2.closed).toBe(true)

  const fake3 = new FakeSession()
  const s3 = getSession("sandbox", () => fake3 as unknown as http2.ClientHttp2Session)
  expect(s3 as unknown).toBe(fake3)
  closeApnsSessions()
})

test("resolveInterruptionLevel & buildApnsBody set sound for active/time-sensitive and omit sound for passive", () => {
  expect(resolveInterruptionLevel({ category: "approval" })).toBe("time-sensitive")
  expect(resolveInterruptionLevel({ category: "question" })).toBe("time-sensitive")
  expect(resolveInterruptionLevel({ category: "secret_request" })).toBe("time-sensitive")
  expect(resolveInterruptionLevel({ category: "brain_reply" })).toBe("active")
  expect(resolveInterruptionLevel({ category: "a2ui" })).toBe("active")
  expect(resolveInterruptionLevel({ category: "dispatch_task" })).toBe("active")
  expect(resolveInterruptionLevel({ category: "body_alert" })).toBe("active")
  expect(resolveInterruptionLevel({ category: "waiting_input" })).toBe("passive")
  expect(resolveInterruptionLevel({ category: "briefing" })).toBe("passive")
  expect(resolveInterruptionLevel({ category: "briefing", interruptionLevel: "active" })).toBe("active")

  const activeBody = buildApnsBody({ title: "Brain", body: "Done", category: "brain_reply" })
  expect((activeBody.aps as Record<string, unknown>).sound).toBe("default")
  expect((activeBody.aps as Record<string, unknown>)["interruption-level"]).toBe("active")

  const passiveBody = buildApnsBody({ title: "Wait", body: "Idle", category: "waiting_input" })
  expect("sound" in (passiveBody.aps as Record<string, unknown>)).toBe(false)
  expect((passiveBody.aps as Record<string, unknown>)["interruption-level"]).toBe("passive")
})

test("sendApnsDirect retries once on a fresh HTTP/2 session when the cached session errors", async () => {
  closeApnsSessions()
  let dials = 0
  const stale = new FakeSession((_headers, req) => {
    req.emit("error", new Error("ERR_HTTP2_GOAWAY_SESSION"))
  })
  const fresh = new FakeSession((headers, req) => {
    expect(headers["apns-priority"]).toBe("10")
    expect(headers["apns-topic"]).toBe("TechLabStudio.claude-companion")
    req.emit("response", { ":status": 200 })
    req.emit("end")
  })
  const connect = () => {
    dials++
    return (dials === 1 ? stale : fresh) as unknown as http2.ClientHttp2Session
  }

  const res = await sendApnsDirect("aa".repeat(32), "production", {
    title: "Brain",
    body: "Reply ready",
    category: "brain_reply",
  }, {
    connect,
    getJwt: async () => "jwt-1",
    topic: () => "TechLabStudio.claude-companion",
  })

  expect(res).toEqual({ token: "aa".repeat(32), ok: true, status: 200 })
  expect(dials).toBe(2)
  expect(stale.closed).toBe(true)
  closeApnsSessions()
})

test("sendApnsDirect refreshes cached JWT and retries once on 403 ExpiredProviderToken", async () => {
  closeApnsSessions()
  let jwtCalls = 0
  let invalidated = 0
  const seenAuth: string[] = []
  const session = new FakeSession((headers, req) => {
    seenAuth.push(headers.authorization ?? "")
    if (seenAuth.length === 1) {
      req.emit("response", { ":status": 403 })
      req.emit("data", Buffer.from(JSON.stringify({ reason: "ExpiredProviderToken" })))
      req.emit("end")
      return
    }
    req.emit("response", { ":status": 200 })
    req.emit("end")
  })

  const res = await sendApnsDirect("bb".repeat(32), "production", {
    title: "PR ready",
    body: "Tap to merge",
    category: "a2ui",
  }, {
    connect: () => session as unknown as http2.ClientHttp2Session,
    getJwt: async () => `jwt-${++jwtCalls}`,
    invalidateJwt: () => { invalidated++ },
    topic: () => "TechLabStudio.claude-companion",
  })

  expect(res).toEqual({ token: "bb".repeat(32), ok: true, status: 200 })
  expect(invalidated).toBe(1)
  expect(seenAuth).toEqual(["bearer jwt-1", "bearer jwt-2"])
  closeApnsSessions()
})

import { describe, expect, test } from "bun:test"
import { maskDeviceToken, pushToAll, type PushDeps } from "./push"
import type { ApnsPayload } from "./apns"

const SAMPLE_PAYLOAD: ApnsPayload = {
  title: "Brain",
  body: "Wedding recap v8 is ready",
  category: "brain_reply",
  interruptionLevel: "active",
}

describe("pushToAll structured diagnostics and pruning", () => {
  test("maskDeviceToken never exposes the raw token", () => {
    const raw = "0123456789abcdef".repeat(4)
    const masked = maskDeviceToken(raw)
    expect(masked).toBe("012345…cdef")
    expect(masked).not.toContain("89abcdef0123")
    expect(maskDeviceToken("short")).toBe("<redacted>")
  })

  test("logs clear skip reason when APNs is unconfigured or no tokens exist", async () => {
    const logs: string[] = []
    const baseDeps: PushDeps = {
      apnsConfigured: () => false,
      listTokens: () => [],
      removeToken: () => {},
      sendApns: async () => ({ token: "", ok: true, status: 200 }),
      log: (m) => logs.push(m),
    }
    const r1 = await pushToAll(SAMPLE_PAYLOAD, baseDeps)
    expect(r1).toEqual({ sent: 0, pruned: 0, total: 0, failed: 0 })
    expect(logs[0]).toContain("reason=not_configured")

    logs.length = 0
    const r2 = await pushToAll(SAMPLE_PAYLOAD, { ...baseDeps, apnsConfigured: () => true })
    expect(r2).toEqual({ sent: 0, pruned: 0, total: 0, failed: 0 })
    expect(logs[0]).toContain("reason=no_tokens")
  })

  test("prunes BadDeviceToken/410, keeps non-prune errors, and logs masked failures without raw tokens", async () => {
    const goodToken = "111111222222333333444444555555666666777777888888999999000000aaaa"
    const staleToken = "bbbbbb222222333333444444555555666666777777888888999999000000cccc"
    const topicToken = "dddddd222222333333444444555555666666777777888888999999000000eeee"
    const removed: string[] = []
    const logs: string[] = []

    const res = await pushToAll(SAMPLE_PAYLOAD, {
      apnsConfigured: () => true,
      listTokens: () => [
        { token: goodToken, environment: "production", deviceName: "iPhone" },
        { token: staleToken, environment: "production", deviceName: "OldiPhone" },
        { token: topicToken, environment: "sandbox", deviceName: "iPad" },
      ],
      removeToken: (t) => removed.push(t),
      sendApns: async (token) => {
        if (token === goodToken) return { token, ok: true, status: 200 }
        if (token === staleToken) return { token, ok: false, status: 410, reason: "Unregistered" }
        return { token, ok: false, status: 400, reason: "DeviceTokenNotForTopic" }
      },
      log: (m) => logs.push(m),
    })

    expect(res).toEqual({ sent: 1, pruned: 1, total: 3, failed: 2 })
    expect(removed).toEqual([staleToken])
    const joined = logs.join("\n")
    expect(joined).toContain("reason=Unregistered pruned=true")
    expect(joined).toContain("reason=DeviceTokenNotForTopic")
    expect(joined).toContain("sent=1/3 pruned=1 failed=2")
    expect(joined).not.toContain(goodToken)
    expect(joined).not.toContain(staleToken)
    expect(joined).not.toContain(topicToken)
  })
})

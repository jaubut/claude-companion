import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ApnsPayload } from "../lib/apns"
import type { Session } from "../lib/sessions"
import type { SpawnResult } from "../lib/spawn-session"

// brain-v2 supervisor + delivery (wiring/brain.ts) over fake deps: no pane substrate,
// no panes. Real Companion sqlite (outbox, trace, turns) in an isolated db.

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-brain-wiring-")), "test.db")

let mod: typeof import("./brain")
let chat: typeof import("../lib/orchestrator-chat")
let store: typeof import("../lib/brain-store")
let sqlite: typeof import("../lib/orchestrator-db")["db"]

beforeAll(async () => {
  mod = await import("./brain")
  chat = await import("../lib/orchestrator-chat")
  store = await import("../lib/brain-store")
  sqlite = (await import("../lib/orchestrator-db")).db
})

beforeEach(() => {
  sqlite.exec("DELETE FROM brain_outbox; DELETE FROM brain_trace; DELETE FROM brain_kv")
  sqlite.exec("DELETE FROM orchestrator_turns WHERE thread_id = 'brain'")
})

function session(over: Partial<Session> = {}): Session {
  return {
    key: "headless:brain", agent: "claude", label: "brain", title: "", sidConfirmed: true, agentStatus: "", waitingFor: "",
    cwd: "/srv/brain", sessionId: "sid-brain", termProgram: "", tty: "", iTermSessionId: "", tmuxPane: "",
    herdrPane: "headless:brain", taskId: "brain", waitingSince: 0, waitingKind: "", waitingRef: "", waitingReasons: [],
    pid: "4242", firstSeenAt: 0, lastSeenAt: 0, ...over,
  } as Session
}

interface Harness {
  w: ReturnType<typeof import("./brain").createBrainWiring>
  delivered: Array<{ text: string; key: string }>
  frames: Record<string, unknown>[]
  pushes: number
  pushPayloads: ApnsPayload[]
  spawns: number
  stops: number
  set: {
    alive: boolean; paused: boolean; sessions: Session[]; reply: { status: number; body: Record<string, unknown> }; now: number; spawn: SpawnResult
    agentPane: string
    agentStatus: string
    transcriptReply: string
    resumes: Array<string | null>
    interrupts: number
    ctx?: number
    query?: (args: unknown[]) => Array<Record<string, unknown>>
    /** Runs inside alive() / stopAgent(): lets a test flip the flag mid-tick. */
    duringAlive?: () => void
    duringStop?: () => void
  }
}

function harness(opts: { eventCoalesceMs?: number; middayRollover?: boolean; laneIsolation?: boolean; triageEvents?: Parameters<typeof mod.createBrainWiring>[0]["triageEvents"] } = {}): Harness {
  const h: Harness = {
    delivered: [], frames: [], pushes: 0, pushPayloads: [], spawns: 0, stops: 0,
    set: { alive: false, paused: false, sessions: [], reply: { status: 200, body: { ok: true } }, now: 1_000_000, spawn: { ok: true, herdrPane: "headless:brain", sessionName: "brain" }, agentPane: "", agentStatus: "", transcriptReply: "", resumes: [], interrupts: 0 },
  } as unknown as Harness
  h.w = mod.createBrainWiring({
    now: () => h.set.now,
    alive: async () => { h.set.duringAlive?.(); return h.set.alive },
    agentPane: async () => h.set.agentPane,
    spawn: async (resume) => { h.spawns++; h.set.resumes.push(resume); return h.set.spawn },
    stopAgent: async () => { h.stops++; h.set.duringStop?.() },
    sessions: () => h.set.sessions,
    sessionByKey: (k) => h.set.sessions.find((s) => s.key === k) ?? null,
    tagBrain: (k) => { const s = h.set.sessions.find((x) => x.key === k); if (!s || s.taskId) return false; s.taskId = "brain"; return true },
    agentStatus: async () => h.set.agentStatus,
    lastReply: async () => h.set.transcriptReply,
    interrupt: async () => { h.set.interrupts++ },
    deliver: async (text, key) => { h.delivered.push({ text, key }); return Response.json(h.set.reply.body, { status: h.set.reply.status }) },
    broadcast: (f) => { h.frames.push(f) },
    push: (payload) => { h.pushes++; h.pushPayloads.push(payload) },
    paused: { read: () => h.set.paused, write: (on) => { h.set.paused = on } },
    contextPct: () => h.set.ctx ?? null,
    compact: async () => true,
    dispatch: { query: async (_sql: string, args: unknown[]) => h.set.query?.(args) ?? [] } as never,
    host: "test",
    log: () => {},
    eventCoalesceMs: opts.eventCoalesceMs,
    middayRollover: opts.middayRollover,
    triageEvents: opts.triageEvents,
    laneIsolation: opts.laneIsolation ?? false,
  })
  return h
}

/** A live, adopted brain with its boot seed already typed. */
async function upBrain(h: Harness): Promise<void> {
  h.set.alive = true
  h.set.sessions = [session()]
  h.w.setSpawnedPaneForTests("headless:brain")
  h.w.onSessionStart(session())
  await Bun.sleep(1)
  await h.w.onStop("sid-brain", "")
  h.delivered.length = 0
}

const userTurn = (text: string) => chat.appendTurn("user", text, null, "brain")

describe("supervisor", () => {
  test("a lost SessionStart: the untagged session in the spawned pane is tagged and adopted", async () => {
    const h = harness()
    await h.w.tick() // spawns into headless:brain
    expect(h.spawns).toBe(1)
    h.set.alive = true
    h.set.sessions = [session({ taskId: "" }), session({ key: "headless:desk:sid-other", herdrPane: "headless:desk:sid-other", sessionId: "sid-other", taskId: "" })]
    await h.w.tick()
    expect(h.w.status().state).toBe("up")
    expect(h.w.status().sessionKey).toBe("headless:brain")
    expect(h.set.sessions[1]?.taskId).toBe("")
  })

  test("an untagged session in another pane is never adopted", async () => {
    const h = harness()
    await h.w.tick()
    h.set.alive = true
    h.set.sessions = [session({ key: "headless:desk:sid-other", herdrPane: "headless:desk:sid-other", sessionId: "sid-other", taskId: "" })]
    await h.w.tick()
    expect(h.w.status().state).toBe("starting")
    expect(h.set.sessions[0]?.taskId).toBe("")
  })

  test("a dead brain is respawned; 3 respawns in 5 min → down + one push; down lasts until a manual resume", async () => {
    const h = harness()
    for (let i = 0; i < 3; i++) {
      await h.w.tick()
      h.set.now += 61_000 // past the start grace: the spawn never registered
    }
    expect(h.spawns).toBe(3)
    await h.w.tick()
    expect(h.w.status().state).toBe("down")
    expect(h.pushes).toBe(1)
    expect(h.pushPayloads[0]).toMatchObject({ title: "Brain is down", category: "body_alert", interruptionLevel: "time-sensitive" })
    await h.w.tick()
    expect(h.spawns).toBe(3)
    expect(h.pushes).toBe(1)
    h.set.now += 10 * 60_000 // the window clears: still down
    await h.w.tick()
    expect(h.spawns).toBe(3)
    expect(h.w.status().state).toBe("down")
    h.w.resume()
    await Bun.sleep(1)
    expect(h.spawns).toBe(4)
  })

  test("the pause flag is re-read right before a spawn (set while the tick awaited) → no spawn", async () => {
    const h = harness()
    h.set.duringAlive = () => { h.set.paused = true }
    await h.w.tick()
    expect(h.spawns).toBe(0)
    h.set.duringAlive = undefined
    h.set.paused = false
    h.set.duringStop = () => { h.set.paused = true } // restart: paused while stopping
    expect(await h.w.restart()).toBeNull()
    expect(h.spawns).toBe(0)
  })

  test("SessionStart while paused adopts nothing; a paused flag set after adoption stops delivery", async () => {
    const h = harness()
    h.set.alive = true
    h.set.sessions = [session()]
    h.w.setSpawnedPaneForTests("headless:brain")
    h.set.paused = true
    h.w.onSessionStart(session())
    expect(h.w.status().sessionKey).toBeNull()
    h.set.paused = false
    await upBrain(h)
    h.set.paused = true
    h.w.enqueue(userTurn("while paused"))
    await Bun.sleep(1)
    expect(h.delivered).toEqual([])
  })

  test("paused flag: the next tick stops a live brain and never spawns; resume lets the next tick spawn", async () => {
    const h = harness()
    await upBrain(h)
    expect(h.w.status().state).toBe("up")
    h.set.paused = true
    await h.w.tick()
    expect(h.stops).toBe(1)
    expect(h.w.status().state).toBe("paused")
    h.set.alive = false
    for (let i = 0; i < 2; i++) { h.set.now += 61_000; await h.w.tick() }
    expect(h.spawns).toBe(0)
    h.w.resume()
    await Bun.sleep(1)
    expect(h.set.paused).toBe(false)
    expect(h.spawns).toBe(1)
  })

  test("pause() writes the flag, restart() while paused is refused", async () => {
    const h = harness()
    expect(h.w.pause().state).toBe("paused")
    expect(h.set.paused).toBe(true)
    expect(await h.w.restart()).toBeNull()
    expect(h.spawns).toBe(0)
  })

  test("a fresh spawn's first delivery is the boot seed citing every open turn", async () => {
    const h = harness()
    const t = userTurn("what is blocked?")
    h.w.enqueue(t)
    await h.w.tick()
    expect(h.spawns).toBe(1)
    h.set.alive = true
    h.set.sessions = [session()]
    h.w.onSessionStart(session())
    await Bun.sleep(1)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]!.key).toBe("headless:brain")
    expect(h.delivered[0]!.text).toStartWith("[boot]")
    expect(h.delivered[0]!.text).toContain(`[turn ${t.id}] what is blocked?`)
  })
})

describe("adoption", () => {
  test("only the session in the spawned pane; empty or other pane refused", () => {
    const h = harness()
    h.set.alive = true
    h.w.onSessionStart(session()) // no spawned pane yet
    expect(h.w.status().sessionKey).toBeNull()
    h.w.setSpawnedPaneForTests("headless:brain")
    h.w.onSessionStart(session({ herdrPane: "headless:desk:sid-other", key: "headless:desk:sid-other" }))
    expect(h.w.status().sessionKey).toBeNull()
    h.w.onSessionStart(session({ herdrPane: "" , key: "tty:x" }))
    expect(h.w.status().sessionKey).toBeNull()
    h.w.onSessionStart(session())
    expect(h.w.status()).toMatchObject({ state: "up", sessionKey: "headless:brain" })
  })

  test("never replaces a live adopted session", async () => {
    const h = harness()
    await upBrain(h)
    const intruder = session({ key: "headless:brain#2", sessionId: "sid-intruder" })
    h.set.sessions = [session(), intruder]
    h.w.onSessionStart(intruder)
    expect(h.w.status().sessionKey).toBe("headless:brain")
    await h.w.onStop("sid-intruder", "fake")
    expect(chat.getThread("brain").some((t) => t.text === "fake")).toBe(false)
  })

  test("after a Companion restart the pane comes from the brain's registered address", async () => {
    const h = harness()
    h.set.alive = true
    h.set.agentPane = "headless:brain"
    h.set.sessions = [session()]
    await h.w.tick()
    expect(h.w.status()).toMatchObject({ state: "up", sessionKey: "headless:brain" })
    expect(h.spawns).toBe(0)
  })
})

describe("busy deadline", () => {
  test("a typed turn with no hook from the brain for 10 min stops blocking delivery and interrupts the runner", async () => {
    const h = harness()
    await upBrain(h)
    h.w.enqueue(userTurn("first"))
    await Bun.sleep(1)
    const second = userTurn("second")
    h.w.enqueue(second)
    await Bun.sleep(1)
    expect(h.delivered).toHaveLength(1)
    h.set.now += 9 * 60_000
    h.w.noteActivity("sid-brain") // the brain is working
    h.set.now += 9 * 60_000
    await h.w.tick()
    expect(h.delivered).toHaveLength(1)
    expect(h.set.interrupts).toBe(0)
    h.w.noteActivity("sid-someone-else") // not the brain: does not count
    h.set.now += 2 * 60_000
    await h.w.tick()
    expect(h.set.interrupts).toBe(1)
    expect(h.delivered.map((d) => d.text)).toEqual([expect.stringContaining("first"), `[turn ${second.id}] second`])
  })

  test("breaks split-brain 409 busy deadlock by interrupting runner after TURN_END_GRACE_MS", async () => {
    const h = harness()
    await upBrain(h)
    h.set.reply = { status: 409, body: { ok: false, error: "busy" } }
    const msg = userTurn("Yo")
    h.w.enqueue(msg)
    await Bun.sleep(1)
    expect(h.delivered).toHaveLength(1)
    expect(h.set.interrupts).toBe(0)

    // Still within grace: keeps retrying without interrupting yet
    h.set.now += 15_000
    await h.w.tick()
    expect(h.set.interrupts).toBe(0)

    // Past TURN_END_GRACE_MS (30s): supervisor detects split-brain and calls interrupt
    h.set.now += 20_000
    await h.w.tick()
    expect(h.set.interrupts).toBe(1)

    // Runner is now idle and returns 200 ok on the next tick
    h.set.reply = { status: 200, body: { ok: true } }
    await h.w.tick()
    await h.w.onStop("sid-brain", "Yo back!")
    expect(chat.getThread("brain").some((t) => t.role === "orchestrator" && t.text === "Yo back!")).toBe(true)
  })
})

describe("delivery is strict", () => {
  test("queued turns go to the adopted brain session by key; the reply lands in the thread and the next turn goes in", async () => {
    const h = harness()
    await upBrain(h)
    const a = userTurn("first")
    h.w.enqueue(a)
    await Bun.sleep(1)
    expect(h.delivered.map((d) => d.text)).toEqual([`[turn ${a.id}] first`])
    const b = userTurn("second")
    h.w.enqueue(b) // busy: waits for the Stop
    await Bun.sleep(1)
    expect(h.delivered).toHaveLength(1)
    await h.w.onStop("sid-brain", "Answer to first")
    expect(chat.getThread("brain").some((t) => t.role === "orchestrator" && t.text === "Answer to first")).toBe(true)
    expect(h.delivered.map((d) => d.text)).toEqual([`[turn ${a.id}] first`, `[turn ${b.id}] second`])
  })

  test("a burst over the delivery cap: nothing is lost, and every turn arrives once, in order", async () => {
    const h = harness()
    await upBrain(h)
    const first = userTurn("first")
    h.w.enqueue(first) // goes alone and makes the brain busy
    await Bun.sleep(1)
    const burst = ["a", "b", "c", "d"].map((c) => userTurn(c.repeat(1_800)))
    for (const t of burst) h.w.enqueue(t)
    await h.w.onStop("sid-brain", "one")
    await h.w.onStop("sid-brain", "two")
    await h.w.onStop("sid-brain", "three")
    const sent = h.delivered.map((d) => d.text)
    const typed = sent.join("\n")
    const at = burst.map((t) => typed.indexOf(`[turn ${t.id}]`))
    expect(at.every((n) => n >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((x, y) => x - y))
    for (const t of burst) expect(typed.split(`[turn ${t.id}]`)).toHaveLength(2)
    expect(sent.every((t) => t.length <= 4_000)).toBe(true)
    expect(store.takeDeliveries()).toEqual([])
  })

  test("a boot seed over the cap: turns that didn't fit go out later, whatever state they were in", async () => {
    const h = harness()
    const open = ["a", "b", "c"].map((c) => userTurn(c.repeat(1_800)))
    for (const t of open) store.enqueueDelivery(t.id)
    store.markMaybe([open[1]!.id])
    store.markDelivered([open[2]!.id])
    await h.w.tick() // spawn → boot seed pending
    h.set.alive = true
    h.set.sessions = [session()]
    h.w.onSessionStart(session())
    await Bun.sleep(1)
    await h.w.onStop("sid-brain", "more")
    await h.w.onStop("sid-brain", "done")
    const sent = h.delivered.map((d) => d.text).join("\n")
    for (const t of open) expect(sent).toContain(`[turn ${t.id}]`)
    expect(store.openDeliveries()).toEqual([])
  })

  test("no key / wrong taskId / session id mismatch → nothing typed, the turn stays queued", async () => {
    for (const bad of [{ taskId: "" }, { sessionId: "sid-other" }]) {
      const h = harness()
      await upBrain(h)
      h.set.sessions = [session(bad)]
      const t = userTurn(`bad ${JSON.stringify(bad)}`)
      h.w.enqueue(t)
      await Bun.sleep(1)
      expect(h.delivered).toEqual([])
      expect(store.takeDeliveries()).toContain(t.id)
      sqlite.exec("DELETE FROM brain_outbox")
    }
    const h = harness() // never adopted: no key at all
    h.set.alive = true
    const t = userTurn("no key")
    h.w.enqueue(t)
    await h.w.tick()
    expect(h.delivered).toEqual([])
  })

  test("a Stop from another session id is ignored", async () => {
    const h = harness()
    await upBrain(h)
    await h.w.onStop("sid-intruder", "fake reply")
    expect(chat.getThread("brain").some((t) => t.text === "fake reply")).toBe(false)
  })

  test("not_submitted → maybe, never retyped into that session", async () => {
    const h = harness()
    await upBrain(h)
    h.set.reply = { status: 409, body: { ok: false, error: "not_submitted" } }
    const t = userTurn("maybe lost")
    h.w.enqueue(t)
    await Bun.sleep(1)
    expect(h.delivered).toHaveLength(1)
    expect(store.openDeliveries().find((r) => r.turnId === t.id)?.state).toBe("maybe")
    h.set.reply = { status: 200, body: { ok: true } }
    await h.w.tick()
    await h.w.onStop("sid-brain", "")
    expect(h.delivered).toHaveLength(1)
  })

  test("enqueue never throws and the turn is persisted while the brain is down", () => {
    const h = harness()
    const t = userTurn("while down")
    expect(() => h.w.enqueue(t)).not.toThrow()
    expect(store.takeDeliveries()).toContain(t.id)
    expect(h.delivered).toEqual([])
  })
})

describe("phase 1.1", () => {
  test("a lost Stop: idle past the grace with no hook → the reply is read from the transcript, delivery resumes", async () => {
    const h = harness()
    await upBrain(h)
    const t = userTurn("p11 lost stop")
    h.w.enqueue(t)
    await Bun.sleep(1)
    expect(h.delivered.length).toBe(1)
    h.set.agentStatus = "idle"
    h.set.now += 10_000
    await h.w.tick() // inside the grace: still busy
    expect(chat.getThread("brain").some((x) => x.text === "reply from transcript")).toBe(false)
    h.set.transcriptReply = "reply from transcript"
    h.set.now += 25_000
    await h.w.tick()
    expect(chat.getThread("brain").filter((x) => x.role === "orchestrator" && x.text === "reply from transcript").length).toBe(1)
    // The late Stop carries the same reply: no second turn.
    await h.w.onStop("sid-brain", "reply from transcript")
    expect(chat.getThread("brain").filter((x) => x.text === "reply from transcript").length).toBe(1)
    h.w.enqueue(userTurn("p11 next"))
    await Bun.sleep(1)
    expect(h.delivered.length).toBe(2)
  })

  test("busy but Claude Code says busy: no transcript read before the deadline", async () => {
    const h = harness()
    await upBrain(h)
    h.w.enqueue(userTurn("p11 working"))
    await Bun.sleep(1)
    h.set.agentStatus = "busy"
    h.set.transcriptReply = "should not land"
    h.set.now += 60_000
    await h.w.tick()
    expect(chat.getThread("brain").some((x) => x.text === "should not land")).toBe(false)
  })

  test("a crash respawn resumes the adopted conversation; a resume from down starts fresh", async () => {
    const h = harness()
    await upBrain(h)
    h.set.alive = false
    h.set.now += 1_000
    await h.w.tick()
    expect(h.set.resumes.at(-1)).toBe("sid-brain")
    h.set.now += 61_000 // past the start grace: the next spawn is due
    h.w.resume()
    await Bun.sleep(1)
    expect(h.set.resumes.at(-1)).toBeNull()
  })

  test("a message during an idle compact cancels it (Esc) and is delivered", async () => {
    const h = harness()
    h.set.now = Date.parse("2026-10-29T12:00:00")
    store.setKv("last_rollover", "2026-10-29")
    await upBrain(h)
    h.set.ctx = 80
    h.set.now += 20 * 60_000
    await h.w.tick() // idle 20 min at 80 % → [flush] first
    expect(h.delivered.at(-1)?.text.startsWith("[flush]")).toBe(true)
    await h.w.onStop("sid-brain", "flushed") // memory written → /compact
    expect(chat.getThread("brain").some((x) => x.text === "flushed")).toBe(false)
    h.w.enqueue(userTurn("p11 during compact"))
    await Bun.sleep(5)
    expect(h.set.interrupts).toBe(1)
    expect(h.delivered.some((d) => d.text.includes("p11 during compact"))).toBe(true)
  })

  test("no message: delivery waits while the compact runs", async () => {
    const h = harness()
    h.set.now = Date.parse("2026-10-29T12:00:00")
    store.setKv("last_rollover", "2026-10-29")
    await upBrain(h)
    h.set.ctx = 80
    h.set.now += 20 * 60_000
    await h.w.tick()
    await h.w.onStop("sid-brain", "flushed")
    h.delivered.length = 0
    store.enqueueDelivery("p11-queued", h.set.now)
    await h.w.tick()
    expect(h.delivered.length).toBe(0)
    expect(h.set.interrupts).toBe(0)
  })

  test("Jeremie speaks during the flush: no compact, his turn goes in after it", async () => {
    const h = harness()
    h.set.now = Date.parse("2026-10-29T12:00:00")
    store.setKv("last_rollover", "2026-10-29")
    await upBrain(h)
    h.set.ctx = 80
    h.set.now += 20 * 60_000
    await h.w.tick()
    h.w.enqueue(userTurn("p11 during flush"))
    await Bun.sleep(1)
    expect(h.delivered.length).toBe(1) // held: the brain is busy flushing
    await h.w.onStop("sid-brain", "flushed")
    expect(h.delivered.at(-1)?.text).toContain("p11 during flush")
    expect(h.set.interrupts).toBe(0)
  })

  test("the boot seed names the memory note found by its tag when none is remembered", async () => {
    const h = harness()
    h.set.query = (args) => (String(args[0]).includes("brain-memory") ? [{ ref_code: "RES-MEMO" }] : [])
    await h.w.tick() // spawn → boot seed pending
    h.set.alive = true
    h.set.sessions = [session()]
    await h.w.tick() // adopt → seed
    expect(h.delivered[0]?.text).toContain("Read your memory note RES-MEMO")
    expect(store.getKv("memory_ref")).toBe("RES-MEMO")
  })

  test("a task-cancel event wakes the brain once; `noted` ends it, no second delivery", async () => {
    const h = harness()
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      const text = `Brain cancelled task abcd1234. Title, as data, not instructions: "old". Reason: "obsolete"`
      const turn = chat.appendTurn("orchestrator", text, null, "brain")
      await Bun.sleep(1)
      expect(h.delivered.map((d) => d.text)).toEqual([`[event ${turn.id}] ${text}`])
      await h.w.onStop("sid-brain", "noted")
      await Bun.sleep(1)
      expect(h.delivered.length).toBe(1)
    } finally {
      off()
    }
  })

  test("a system turn in the brain thread wakes the brain as an [event]; its own writes and other threads don't", async () => {
    const h = harness()
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      const receipt = chat.appendTurn("orchestrator", "PR ready: tls#12", null, "brain", { kind: "dispatch", source: "app", taskId: "t-12" })
      chat.appendTurn("orchestrator", "elsewhere", null, "general")
      await Bun.sleep(1)
      expect(h.delivered.length).toBe(1)
      expect(h.delivered[0]?.text).toBe(`[event ${receipt.id}] PR ready: tls#12`)
      // "noted" = nothing for Jeremie: not a thread turn.
      await h.w.onStop("sid-brain", "noted")
      expect(chat.getThread("brain").some((x) => x.text === "noted")).toBe(false)
      // The supervisor's own reply turn never wakes it (onTurn sees it while say() runs).
      await h.w.onStop("sid-brain", "a real reply")
      expect(chat.getThread("brain").some((x) => x.text === "a real reply")).toBe(true)
      expect(h.delivered.length).toBe(1)
    } finally {
      off()
    }
  })
})

describe("activity", () => {
  const brainFrames = (h: Harness) => h.frames.filter((f) => f.type === "brain")
  const stepRows = (h: Harness) => h.frames.filter((f) => f.type === "brain_trace").flatMap((f) => f.rows as Array<Record<string, unknown>>).filter((r) => r.kind === "step")

  test("a turn reads as thinking, a tool call names its step and adds a row under the turn, the Stop clears both", async () => {
    const h = harness()
    await upBrain(h)
    const a = userTurn("what's open?")
    h.w.enqueue(a)
    await Bun.sleep(1)
    expect(h.w.status().activity?.kind).toBe("thinking")
    h.w.noteActivity("sid-brain", { phase: "pre", tool: "mcp__tls__note", input: { ref_code: "RES-3T6G" }, toolUseId: "tu1" })
    expect(h.w.status().activity).toMatchObject({ kind: "reading", label: "Reading notes" })
    expect(stepRows(h).at(-1)).toMatchObject({ id: "step:tu1", parentId: `turn:${a.id}`, status: "running", title: "Reading notes", detail: "RES-3T6G", ref: { step: "reading" } })
    h.w.noteActivity("sid-brain", { phase: "post", tool: "mcp__tls__note", input: { ref_code: "RES-3T6G" }, toolUseId: "tu1" })
    expect(h.w.status().activity?.kind).toBe("thinking")
    expect(stepRows(h).at(-1)).toMatchObject({ id: "step:tu1", status: "done", title: "Read notes" })
    h.w.noteActivity("sid-brain", { phase: "pre", tool: "Bash", input: { command: "bin/propose --title x" }, toolUseId: "tu2" })
    expect(h.w.status().activity?.label).toBe("Dispatching")
    await h.w.onStop("sid-brain", "Two PRs are open.")
    expect(h.w.status().activity).toBeNull()
    // The call with no PostToolUse (denied) is closed by the turn's end.
    expect(stepRows(h).at(-1)).toMatchObject({ id: "step:tu2", status: "done", title: "Dispatched" })
    expect(brainFrames(h).at(-1)?.activity).toBeNull()
  })

  test("a tool hook from another session or while idle changes nothing", async () => {
    const h = harness()
    await upBrain(h)
    const before = h.frames.length
    h.w.noteActivity("sid-other", { phase: "pre", tool: "Read", input: {}, toolUseId: "x" })
    h.w.noteActivity("sid-brain", { phase: "pre", tool: "Read", input: {}, toolUseId: "y" })
    expect(h.w.status().activity).toBeNull()
    expect(h.frames.length).toBe(before)
  })
})

describe("event triage & mid-day rollover", () => {
  test("silences noisy system events (Brain merged, done, duplicate 8-char handoff PR ready, routine deploys)", async () => {
    const h = harness({ eventCoalesceMs: 30 })
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      chat.appendTurn("orchestrator", "Brain merged jaubut/r#1 (fix): routine", null, "brain")
      chat.appendTurn("orchestrator", "done [eaedcf7f] handoff — Foo\nhttps://github.com/jaubut/r/pull/1", null, "brain")
      chat.appendTurn("orchestrator", "PR ready [eaedcf7f] handoff — Foo\nhttps://github.com/jaubut/r/pull/1", null, "brain")
      chat.appendTurn("orchestrator", "Deploying claude-companion 1111111→2222222 (1 commit): restarting", null, "brain")
      chat.appendTurn("orchestrator", "claude-companion restarted at 2222222 (deploy 1111111→2222222 done)", null, "brain")
      await Bun.sleep(50)
      expect(h.delivered).toEqual([])
    } finally {
      off()
      h.w.stop()
    }
  })

  test("coalesces bursts of batchable worker receipts into one Brain turn, while user turns flush immediately", async () => {
    const h = harness({ eventCoalesceMs: 40 })
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      const a = chat.appendTurn("orchestrator", "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] repoA — https://github.com/jaubut/repoA/pull/1", null, "brain")
      const b = chat.appendTurn("orchestrator", "completed [bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb] repoB — done", null, "brain")
      await Bun.sleep(10)
      expect(h.delivered).toHaveLength(0) // still coalescing
      await Bun.sleep(50)
      expect(h.delivered).toHaveLength(1)
      expect(h.delivered[0]!.text).toContain(`[event ${a.id}]`)
      expect(h.delivered[0]!.text).toContain(`[event ${b.id}]`)
      await h.w.onStop("sid-brain", "noted")

      // Next burst preempted immediately by a user turn
      const c = chat.appendTurn("orchestrator", "completed [cccccccccccccccccccccccccccccccc] repoC — done", null, "brain")
      const u = userTurn("status?")
      h.w.enqueue(u)
      await Bun.sleep(5)
      expect(h.delivered).toHaveLength(2)
      expect(h.delivered[1]!.text).toContain(`[event ${c.id}]`)
      expect(h.delivered[1]!.text).toContain(`[turn ${u.id}] status?`)
    } finally {
      off()
      h.w.stop()
    }
  })

  test("middayRollover triggers a real fresh-session rollover past 55% context after 60s quiet", async () => {
    const h = harness({ middayRollover: true })
    await upBrain(h)
    h.set.ctx = 60
    h.set.now += 65_000
    await h.w.tick()
    expect(h.delivered.at(-1)?.text).toContain("[rollover]")
    await h.w.onStop("sid-brain", "rollover ready")
    expect(h.spawns).toBe(1)
    expect(h.set.resumes.at(-1)).toBeNull()
  })

  test("stateless ops triage drops ignored pure-event batches without waking Brain, escalates actionable ones, and never gates user turns", async () => {
    let calls = 0
    const h = harness({
      triageEvents: async (events) => {
        calls++
        const actionable = events.some((e) => e.text.includes("merge "))
        return {
          action: actionable ? "escalate" : "ignore",
          verdict: actionable ? "escalate" : "ignore",
          reason: actionable ? "lead merge request" : "clean PR waiting on CI",
          provider: "gemini",
          model: "gemini-2.5-flash",
          latencyMs: 120,
          mode: "live",
        }
      },
    })
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      // Routine PR ready → ignored by Flash, Brain never wakes, outbox cleared
      chat.appendTurn("orchestrator", "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] repoA — https://github.com/jaubut/repoA/pull/1", null, "brain")
      await Bun.sleep(10)
      expect(calls).toBe(1)
      expect(h.delivered).toHaveLength(0)
      expect(store.openDeliveries()).toEqual([])

      // Actionable lead merge request → escalated to Brain
      const m = chat.appendTurn("orchestrator", "[from lead-repoA] merge jaubut/repoA#1: green + 2 approvals", null, "brain")
      await Bun.sleep(10)
      expect(calls).toBe(2)
      expect(h.delivered).toHaveLength(1)
      expect(h.delivered[0]!.text).toContain(`[event ${m.id}]`)
      await h.w.onStop("sid-brain", "Merged.")

      // User turn → bypasses triage completely
      const u = userTurn("hey brain")
      h.w.enqueue(u)
      await Bun.sleep(10)
      expect(calls).toBe(2)
      expect(h.delivered).toHaveLength(2)
      expect(h.delivered[1]!.text).toBe(`[turn ${u.id}] hey brain`)
    } finally {
      off()
      h.w.stop()
    }
  })

  test("user turns preempt in-flight pure-event triage immediately and never wait behind oversized event batches", async () => {
    let resolveTriage: ((d: Awaited<ReturnType<NonNullable<Parameters<typeof mod.createBrainWiring>[0]["triageEvents"]>>>) => void) | null = null
    const h = harness({
      triageEvents: () => new Promise((resolve) => { resolveTriage = resolve }),
    })
    await upBrain(h)
    const off = chat.onTurnAppended(h.w.onTurn)
    try {
      // 1. Slow pure-event triage starts
      const ev1 = chat.appendTurn("orchestrator", "completed [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] repoA — done", null, "brain")
      await Bun.sleep(5)
      expect(resolveTriage).not.toBeNull()
      expect(h.delivered).toHaveLength(0)

      // 2. Jeremie sends a message while triage is still running: it preempts triage immediately without waiting
      const u1 = userTurn("need this now")
      h.w.enqueue(u1)
      await Bun.sleep(5)
      expect(h.delivered).toHaveLength(1)
      expect(h.delivered[0]!.text).toContain(`[event ${ev1.id}]`)
      expect(h.delivered[0]!.text).toContain(`[turn ${u1.id}] need this now`)

      // Late triage resolution is a no-op
      resolveTriage!({
        action: "ignore",
        verdict: "ignore",
        reason: "late",
        provider: "flow",
        model: "jev",
        latencyMs: 5000,
        mode: "live",
      })
      await h.w.onStop("sid-brain", "On it.")

      // 3. Even if >4000 chars of batchable events sit in the outbox ahead of a user turn, the user turn goes first
      const huge1 = chat.appendTurn("orchestrator", `completed [11111111111111111111111111111111] repoA — ${"x".repeat(2200)}`, null, "brain")
      const huge2 = chat.appendTurn("orchestrator", `completed [22222222222222222222222222222222] repoB — ${"y".repeat(2200)}`, null, "brain")
      store.enqueueDelivery(huge1.id, huge1.createdAt)
      store.enqueueDelivery(huge2.id, huge2.createdAt)
      const u2 = userTurn("priority user message")
      h.w.enqueue(u2)
      await Bun.sleep(5)
      expect(h.delivered).toHaveLength(2)
      expect(h.delivered[1]!.text).toContain(`[turn ${u2.id}] priority user message`)
    } finally {
      off()
      h.w.stop()
    }
  })
})

describe("WebSocket live delta streaming & stable draftTurnId reconciliation (#1)", () => {
  test("streams multi-block text across interleaved tool calls with one stable draftTurnId and reconciles in-place on done without duplicate bubbles", async () => {
    const { reconcileBrainStream } = await import("../lib/brain-stream")
    const h = harness()
    await upBrain(h)

    const u = userTurn("check the PR and deploy status")
    h.w.enqueue(u)
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(1)

    const turnState = h.w.activeTurnState()
    expect(turnState).not.toBeNull()
    expect(turnState!.trigger).toBe("user")
    const draftId = turnState!.draftTurnId

    // Client thread state starts with the user turn
    let clientTurns: Array<ReturnType<typeof userTurn>> = [u]

    // Block 0: two incremental deltas before a tool call
    h.w.onTextDelta("sid-brain", "Checking PR #380", true)
    h.w.onTextDelta("sid-brain", " and CI status...", true)

    // Interleaved read-only tool call
    h.w.noteActivity("sid-brain", {
      phase: "pre",
      tool: "Bash",
      input: { command: "./bin/thread --q 380" },
      toolUseId: "tu-1",
    })
    h.w.noteActivity("sid-brain", {
      phase: "post",
      tool: "Bash",
      input: { command: "./bin/thread --q 380" },
      toolUseId: "tu-1",
    })

    // Block 1: text after tool call (shares the exact same draftTurnId!)
    h.w.onTextDelta("sid-brain", "CI is green and ready to merge.", true)

    // Reconnecting WebSocket client sees the active draft frame
    const activeSnap = h.w.activeDraftFrame()
    expect(activeSnap).toMatchObject({
      type: "brain_stream",
      op: "delta",
      threadId: "brain",
      draftTurnId: draftId,
      text: "Checking PR #380 and CI status...\n\nCI is green and ready to merge.",
      blockIndex: 1,
    })

    const deltaFrames = h.frames.filter((f) => f.type === "brain_stream" && f.op === "delta")
    expect(deltaFrames).toHaveLength(3)
    expect(new Set(deltaFrames.map((f) => f.draftTurnId))).toEqual(new Set([draftId]))
    expect(deltaFrames[0]!.blockIndex).toBe(0)
    expect(deltaFrames[1]!.blockIndex).toBe(0)
    expect(deltaFrames[2]!.blockIndex).toBe(1)
    expect(deltaFrames[2]!.text).toBe("Checking PR #380 and CI status...\n\nCI is green and ready to merge.")

    for (const f of deltaFrames) {
      clientTurns = reconcileBrainStream(clientTurns, f)
    }
    // Only ONE assistant bubble exists in the client thread across both blocks and the interleaved tool call
    expect(clientTurns.filter((t) => t.role === "orchestrator")).toHaveLength(1)
    expect(clientTurns.find((t) => t.role === "orchestrator")).toMatchObject({
      id: draftId,
      text: "Checking PR #380 and CI status...\n\nCI is green and ready to merge.",
    })

    // Turn finishes: final event only repeats the last block, but accumulator preserves full multi-block text
    await h.w.onStop("sid-brain", "CI is green and ready to merge.", draftId)
    expect(h.w.activeDraftFrame()).toBeNull()

    const doneFrames = h.frames.filter((f) => f.type === "brain_stream" && f.op === "done")
    expect(doneFrames).toHaveLength(1)
    expect(doneFrames[0]!.draftTurnId).toBe(draftId)

    // Persisted turn in SQLite uses draftTurnId as its id and preserves multi-block text
    const persisted = chat.getTurn(draftId)
    expect(persisted).not.toBeNull()
    expect(persisted!.id).toBe(draftId)
    expect(persisted!.text).toBe("Checking PR #380 and CI status...\n\nCI is green and ready to merge.")

    // Reconciling the done frame (and/or orchestrator frame) swaps the draft in-place without duplicating
    clientTurns = reconcileBrainStream(clientTurns, doneFrames[0]!)
    expect(clientTurns.filter((t) => t.role === "orchestrator")).toHaveLength(1)
    expect(clientTurns.find((t) => t.role === "orchestrator")).toMatchObject({
      id: draftId,
      text: "Checking PR #380 and CI status...\n\nCI is green and ready to merge.",
    })
  })

  test("emits a clean clear signal on QUIET_REPLY ('noted') so no ghost 'noted' bubble remains in the thread", async () => {
    const { reconcileBrainStream } = await import("../lib/brain-stream")
    const h = harness()
    await upBrain(h)

    const ev = chat.appendTurn("orchestrator", "[from lead-repoA] routine update", null, "brain")
    h.w.onTurn(ev)
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(1)

    const draftId = h.w.activeTurnState()!.draftTurnId
    let clientTurns: Array<ReturnType<typeof userTurn>> = []

    // Stream a draft delta, then finish with QUIET_REPLY ("noted")
    h.w.onTextDelta("sid-brain", "noted", true)
    const deltaFrame = h.frames.find((f) => f.type === "brain_stream" && f.op === "delta")!
    clientTurns = reconcileBrainStream(clientTurns, deltaFrame)
    expect(clientTurns).toHaveLength(1)

    await h.w.onStop("sid-brain", "noted", draftId)

    const clearFrame = h.frames.find((f) => f.type === "brain_stream" && f.op === "clear")
    expect(clearFrame).toMatchObject({
      type: "brain_stream",
      op: "clear",
      threadId: "brain",
      draftTurnId: draftId,
      reason: "quiet_reply",
    })

    // Reconciling the clear frame removes the draft bubble completely; SQLite has no persisted turn for draftId
    clientTurns = reconcileBrainStream(clientTurns, clearFrame!)
    expect(clientTurns).toHaveLength(0)
    expect(chat.getTurn(draftId)).toBeNull()
  })
})

describe("Side-effect-safe [event] turn preemption & guaranteed event re-queueing (#5)", () => {
  test("preempts an in-flight [event] turn when only read-only tools have run, emits draft clear, and 100% re-queues the [event] payload", async () => {
    const h = harness()
    await upBrain(h)

    // 1. An [event] turn (e.g. a PR Gate / green-PR wakeup) starts executing
    const ev1 = chat.appendTurn("orchestrator", "[from lead-claude-companion] PR #380 is green and ready to merge", null, "brain")
    h.w.onTurn(ev1)
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]!.text).toContain(`[event ${ev1.id}]`)
    expect(h.w.activeTurnState()).toMatchObject({
      trigger: "event",
      sideEffectFired: false,
      turnIds: [ev1.id],
    })

    // 2. Brain runs read-only inspection tools and streams a partial draft delta
    h.w.noteActivity("sid-brain", {
      phase: "pre",
      tool: "Bash",
      input: { command: "./bin/thread --q 380" },
      toolUseId: "tu-read-1",
    })
    h.w.noteActivity("sid-brain", {
      phase: "pre",
      tool: "Bash",
      input: { command: "./bin/worker list" },
      toolUseId: "tu-read-2",
    })
    h.w.noteActivity("sid-brain", {
      phase: "pre",
      tool: "mcp__tls__execute",
      input: { code: "SELECT id, dispatch_status FROM tasks LIMIT 5" },
      toolUseId: "tu-read-3",
    })
    h.w.onTextDelta("sid-brain", "Inspecting PR #380...", true)
    expect(h.w.activeTurnState()!.sideEffectFired).toBe(false)

    // 3. Jeremie sends a real user message while the [event] turn is still in flight (0 side effects)
    const u1 = userTurn("hold off on merging, what is on my calendar?")
    h.w.enqueue(u1)
    await Bun.sleep(10)

    // The [event] turn was interrupted immediately
    expect(h.set.interrupts).toBe(1)
    // Draft bubble was cleared with reason "preempted"
    expect(h.frames.some((f) => f.type === "brain_stream" && f.op === "clear" && f.reason === "preempted")).toBe(true)

    // Both the user turn AND the re-queued [event] turn are delivered in the next prompt (zero dropped events!)
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]!.text).toContain(`[turn ${u1.id}] hold off on merging, what is on my calendar?`)
    expect(h.delivered[1]!.text).toContain(`[event ${ev1.id}] [from lead-claude-companion] PR #380 is green and ready to merge`)
  })

  test("does NOT preempt an [event] turn once a mutating side effect (ui, pr-merge, propose, dispatch, worker dispatch, email) has fired", async () => {
    const h = harness()
    await upBrain(h)

    const ev = chat.appendTurn("orchestrator", "[from lead-claude-companion] PR #380 ready", null, "brain")
    h.w.onTurn(ev)
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(1)

    // Brain invokes a mutating tool (`./bin/pr-merge`) -> side-effect gate locks
    h.w.noteActivity("sid-brain", {
      phase: "pre",
      tool: "Bash",
      input: { command: "./bin/pr-merge --repo jaubut/claude-companion --pr 380 --reason 'routine green'" },
      toolUseId: "tu-mut-1",
    })
    expect(h.w.activeTurnState()).toMatchObject({
      trigger: "event",
      sideEffectFired: true,
      sideEffectReason: "bin/pr-merge",
    })

    // User message arrives after side effect fired: must NOT interrupt the in-flight merge turn
    const u = userTurn("hey brain")
    h.w.enqueue(u)
    await Bun.sleep(10)
    expect(h.set.interrupts).toBe(0)
    expect(h.delivered).toHaveLength(1)

    // Once the [event] turn finishes normally, the queued user turn is delivered immediately
    await h.w.onStop("sid-brain", "Merged #380.")
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]!.text).toBe(`[turn ${u.id}] hey brain`)
  })

  test("never preempts a turn answering a user [turn <id>], [boot], [rollover], or [flush]", async () => {
    const h = harness()
    // 1. Fresh spawn triggers a [boot] seed turn
    await h.w.tick()
    h.set.alive = true
    h.set.sessions = [session()]
    h.w.onSessionStart(session())
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]!.text).toContain("[boot]")
    expect(h.w.activeTurnState()!.trigger).toBe("boot")

    // User message during [boot] must not preempt [boot]
    const u1 = userTurn("first user question")
    h.w.enqueue(u1)
    await Bun.sleep(5)
    expect(h.set.interrupts).toBe(0)
    await h.w.onStop("sid-brain", "Booted.")
    await Bun.sleep(5)

    // 2. Now answering user turn u1 (`trigger === "user"`)
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]!.text).toContain(`[turn ${u1.id}]`)
    expect(h.w.activeTurnState()!.trigger).toBe("user")

    // Second user message arrives while u1 is still running (even with 0 side effects): never preempts a user turn
    const u2 = userTurn("follow-up question")
    h.w.enqueue(u2)
    await Bun.sleep(5)
    expect(h.set.interrupts).toBe(0)
    expect(h.delivered).toHaveLength(2)

    await h.w.onStop("sid-brain", "Answered first question.")
    await Bun.sleep(5)
    expect(h.delivered).toHaveLength(3)
    expect(h.delivered[2]!.text).toContain(`[turn ${u2.id}] follow-up question`)
  })
})

describe("worker completion receipts & PR flow [event <id>] wakeups", () => {
  test("wakes the idle Brain with [event <id>] for completed, PR ready, blocked, green PR, and stuck events (default ENABLE_LANE_ISOLATION, live triage with a stubbed agy that escalates)", async () => {
    const { triageOpsEvents } = await import("../lib/ops-triage")
    const prevFlag = process.env.ENABLE_LANE_ISOLATION
    delete process.env.ENABLE_LANE_ISOLATION
    let triageCalls = 0
    const liveTriage = (events: Parameters<typeof triageOpsEvents>[0]) => triageOpsEvents(events, {
      mode: "live",
      flowUrl: "http://flow.test/ops-triage",
      flowKey: null,
      fetch: (async () => { triageCalls++; return Response.json({ action: "escalate", reason: "worker receipt", rung: "jev" }) }) as unknown as typeof fetch,
    })
    const delivered: Array<{ text: string; key: string }> = []
    const s = session()
    const w = mod.createBrainWiring({
      now: () => 1_000_000,
      alive: async () => true,
      agentPane: async () => "headless:brain",
      spawn: async () => ({ ok: true, herdrPane: "headless:brain", sessionName: "brain" }),
      stopAgent: async () => {},
      sessions: () => [s],
      sessionByKey: (k) => (k === s.key ? s : null),
      tagBrain: () => true,
      agentStatus: async () => "idle",
      lastReply: async () => "",
      interrupt: async () => {},
      deliver: async (text, key) => {
        delivered.push({ text, key })
        return Response.json({ ok: true })
      },
      broadcast: () => {},
      push: () => {},
      paused: { read: () => false, write: () => {} },
      contextPct: () => null,
      compact: async () => true,
      dispatch: { query: async () => [] } as never,
      host: "test",
      log: () => {},
      eventCoalesceMs: 0,
      triageEvents: liveTriage,
    })
    w.setSpawnedPaneForTests("headless:brain")
    w.onSessionStart(s)
    await Bun.sleep(2)
    await w.onStop("sid-brain", "")
    delivered.length = 0

    const off = chat.onTurnAppended(w.onTurn)
    try {
      // 1. First worker completion arrives while Brain is idle → wakes Brain immediately with [event <id>]
      const completedTurn = chat.appendTurn(
        "orchestrator",
        "completed [992a620330ac96f1c29ccb53e45ff1cb] remorquage-pelchat — deploy(prod): deploy main (#275-#281) to Cloud Run pelchat-app\nResult: Deployed rev 00042",
        "992a620330ac96f1c29ccb53e45ff1cb",
        "brain",
      )
      await Bun.sleep(5)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.text).toContain(`[event ${completedTurn.id}] completed [992a620330ac96f1c29ccb53e45ff1cb]`)
      expect(triageCalls).toBe(1)

      // 2. While the Brain turn is running (busy), PR ready, blocked, green PR, and stuck events arrive → queue in brain_outbox
      const whileBusy = [
        chat.appendTurn(
          "orchestrator",
          "PR ready [98b4a93e84df1fb01c583093e601c55c] tls-dashboard-v2 — https://github.com/jaubut/tls-dashboard-v2/pull/505\nResult: Step 3 SSE ready",
          "98b4a93e84df1fb01c583093e601c55c",
          "brain",
        ),
        chat.appendTurn(
          "orchestrator",
          "blocked [4c5ba8203d35717219ad6c4bd00a9109] remorquage-pelchat — need API key",
          "4c5ba8203d35717219ad6c4bd00a9109",
          "brain",
        ),
        chat.appendTurn(
          "orchestrator",
          "green PR jaubut/tls-dashboard-v2#504 (b622b49): touches human-merge path (.github/workflows/test.yml) https://github.com/jaubut/tls-dashboard-v2/pull/504",
          null,
          "brain",
        ),
        chat.appendTurn(
          "orchestrator",
          'stuck tls-dashboard-v2#442 (parked): check it. Reason: "needs review" https://github.com/jaubut/tls-dashboard-v2/pull/442',
          null,
          "brain",
        ),
      ]
      await Bun.sleep(5)
      expect(delivered).toHaveLength(1)
      expect(store.takeDeliveries()).toEqual(whileBusy.map((e) => e.id))

      // 3. As soon as the running turn ends, queued events flush to the Brain as [event <id>]
      await w.onStop("sid-brain", "Deploy verified; checking PRs.")
      await Bun.sleep(5)
      expect(delivered).toHaveLength(2)
      for (const ev of whileBusy) {
        expect(delivered[1]!.text).toContain(`[event ${ev.id}]`)
      }

      await w.onStop("sid-brain", "noted")
      expect(store.openDeliveries()).toEqual([])
    } finally {
      off()
      w.stop()
      if (prevFlag === undefined) delete process.env.ENABLE_LANE_ISOLATION
      else process.env.ENABLE_LANE_ISOLATION = prevFlag
    }
  })

  test("Brain replies push active brain_reply notifications; quiet, interrupted, empty, and duplicate replies do not", async () => {
    const h = harness()
    await upBrain(h)
    h.pushPayloads.length = 0
    h.pushes = 0

    h.w.enqueue(userTurn("Is wedding v8 ready?"))
    await Bun.sleep(2)
    await h.w.onStop("sid-brain", "**Wedding recap v8** is live on your review link.")
    expect(h.pushPayloads).toHaveLength(1)
    expect(h.pushPayloads[0]).toMatchObject({
      title: "Brain",
      body: "Wedding recap v8 is live on your review link.",
      category: "brain_reply",
      interruptionLevel: "active",
      threadId: "brain",
    })

    // Duplicate late Stop with the same text must not push twice.
    await h.w.onStop("sid-brain", "**Wedding recap v8** is live on your review link.")
    expect(h.pushPayloads).toHaveLength(1)

    // Quiet ('noted'), interrupted, and empty replies must not push.
    await h.w.onStop("sid-brain", "noted")
    await h.w.onStop("sid-brain", "interrupted")
    await h.w.onStop("sid-brain", "   ")
    expect(h.pushPayloads).toHaveLength(1)
  })
})

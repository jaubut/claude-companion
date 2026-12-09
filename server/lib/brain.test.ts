import { describe, expect, test } from "bun:test"
import {
  brainToolStep,
  MIDDAY_ROLLOVER_TURNS,
  RESTART_WINDOW_MS, START_GRACE_MS,
  bootSeed, brainEnabled, deliveryText, fitDelivery, DELIVERY_MAX, idleCompactDue, isBrainHook, isBrainInternalEvent, isSupervisedTask,
  leadSlug, middayRolloverDue, rolloverDue, superviseStep,
} from "./brain"

// brain-v2 policy (lib/brain.ts): pure, so every rule is pinned here. The
// brain's tool limits are not here: it is a normal session (brain/CLAUDE.md,
// brain/.claude/settings.json, auto-judge → phone; SUPER skipped — hooks-brain.test.ts).

test("isBrainHook / isSupervisedTask", () => {
  expect(isBrainHook("brain")).toBe(true)
  expect(isBrainHook("")).toBe(false)
  expect(isBrainHook(undefined)).toBe(false)
  expect(isBrainHook("lead-x")).toBe(false)
  expect(isSupervisedTask("lead-tls")).toBe(true)
  expect(isSupervisedTask("brain")).toBe(true)
  expect(isSupervisedTask("0123abcd")).toBe(false)
  expect(brainEnabled({ COMPANION_BRAIN: "1" })).toBe(true)
  expect(brainEnabled({})).toBe(false)
})

describe("superviseStep", () => {
  const base = { paused: false, alive: false, state: "starting" as const, spawnedAt: 0, restarts: [] as number[], now: 10_000_000 }
  test("dead → spawn, recorded as a restart", () => {
    expect(superviseStep(base)).toEqual({ state: "starting", action: "spawn", restarts: [base.now] })
  })
  test("a spawn inside its start grace is waited on", () => {
    expect(superviseStep({ ...base, spawnedAt: base.now - START_GRACE_MS + 1 }).action).toBe("none")
  })
  test("3 restarts inside the window → down; restarts outside it age out", () => {
    const three = [base.now - 1000, base.now - 2000, base.now - 3000]
    expect(superviseStep({ ...base, restarts: three })).toMatchObject({ state: "down", action: "none" })
    const old = three.map((t) => t - RESTART_WINDOW_MS)
    expect(superviseStep({ ...base, restarts: old })).toMatchObject({ action: "spawn", restarts: [base.now] })
  })
  test("paused wins: stop a live agent, never spawn a dead one", () => {
    expect(superviseStep({ ...base, paused: true, alive: true })).toMatchObject({ state: "paused", action: "stop" })
    expect(superviseStep({ ...base, paused: true })).toMatchObject({ state: "paused", action: "none" })
  })
  test("down is sticky: no respawn even after the window clears (a manual resume / restart resets state)", () => {
    expect(superviseStep({ ...base, state: "down" })).toMatchObject({ state: "down", action: "none" })
    expect(superviseStep({ ...base, state: "down", restarts: [base.now - 2 * RESTART_WINDOW_MS] })).toMatchObject({ state: "down", action: "none" })
    expect(superviseStep({ ...base, state: "starting" }).action).toBe("spawn")
  })
  test("alive → up", () => {
    expect(superviseStep({ ...base, alive: true, state: "up" })).toMatchObject({ state: "up", action: "none" })
  })
})

test("idleCompactDue: only idle ≥ 15 min AND context > 60 %", () => {
  const now = 100_000_000
  expect(idleCompactDue({ lastTurnAt: now - 16 * 60_000, contextPct: 61, now, busy: false })).toBe(true)
  expect(idleCompactDue({ lastTurnAt: now - 14 * 60_000, contextPct: 90, now, busy: false })).toBe(false)
  expect(idleCompactDue({ lastTurnAt: now - 16 * 60_000, contextPct: 60, now, busy: false })).toBe(false)
  expect(idleCompactDue({ lastTurnAt: now - 16 * 60_000, contextPct: null, now, busy: false })).toBe(false)
  expect(idleCompactDue({ lastTurnAt: now - 16 * 60_000, contextPct: 90, now, busy: true })).toBe(false)
})

test("middayRolloverDue: rolls over at 18 turns, or past 55% idle 60s, or immediately past 75%", () => {
  const now = 100_000_000
  expect(MIDDAY_ROLLOVER_TURNS).toBe(18)
  expect(middayRolloverDue({ lastTurnAt: now, contextPct: 20, turnsSinceReset: 17, now, busy: false })).toBe(false)
  expect(middayRolloverDue({ lastTurnAt: now, contextPct: 20, turnsSinceReset: 18, now, busy: false })).toBe(true)
  expect(middayRolloverDue({ lastTurnAt: now, contextPct: 20, turnsSinceReset: 18, now, busy: true })).toBe(false)
  expect(middayRolloverDue({ lastTurnAt: now - 61_000, contextPct: 55, turnsSinceReset: 3, now, busy: false })).toBe(true)
  expect(middayRolloverDue({ lastTurnAt: now - 10_000, contextPct: 75, turnsSinceReset: 2, now, busy: false })).toBe(true)
  expect(isBrainInternalEvent({
    threadId: "brain",
    role: "orchestrator",
    text: "green PR jaubut/claude-companion#380 (1a2b3c4): touches human-merge path (brain/CLAUDE.md) https://github.com/jaubut/claude-companion/pull/380",
  })).toBe(true)
})

test("deliveryText / bootSeed / rolloverDue", () => {
  const turns = [{ id: "t1", text: "dispatch  the\nfix", createdAt: 1, card: { kind: "voice" } }, { id: "t2", text: "and?", createdAt: 2 }]
  expect(deliveryText(turns)).toBe("[turn t1] (voice) dispatch the fix\n[turn t2] and?")
  expect(bootSeed({ memoryRef: "RES-AAAA", open: turns })).toContain("Read your memory note RES-AAAA first.")
  expect(bootSeed({ memoryRef: "RES-AAAA", open: turns })).toContain("./bin/ui email --to <addr>")
  expect(bootSeed({ memoryRef: "RES-AAAA", open: turns })).toContain("./bin/ui pr --repo <owner/name> --pr <n>")
  expect(bootSeed({ memoryRef: "RES-AAAA", open: turns })).toContain("never justifies posting `./bin/ui pr`")
  expect(bootSeed({ memoryRef: "RES-AAAA", open: turns })).toContain("every reviewer verdict on head is `APPROVE`")
  expect(bootSeed({ memoryRef: null, open: [] })).toContain("No open turns.")
  const four = new Date(2026, 9, 28, 4, 5)
  expect(rolloverDue(four, null)).toBe(true)
  expect(rolloverDue(four, four.toISOString().slice(0, 10))).toBe(false)
  expect(rolloverDue(new Date(2026, 9, 28, 5, 0), null)).toBe(false)
})

describe("brainToolStep", () => {
  test("names the brain's tools in present and past tense", () => {
    expect(brainToolStep("Bash", { command: "./bin/thread 'shepherd'" })).toMatchObject({ kind: "searching", running: "Searching the thread", done: "Searched the thread" })
    expect(brainToolStep("Bash", { command: "bin/lead tls" })).toMatchObject({ kind: "dispatching", running: "Filing a lead" })
    expect(brainToolStep("Bash", { command: "ls" })).toMatchObject({ kind: "working", done: "Ran a command", detail: null })
    expect(brainToolStep("mcp__tls__note_update", { ref_code: "RES-1" })).toMatchObject({ kind: "writing", running: "Writing a note", detail: "RES-1" })
    expect(brainToolStep("mcp__tls__query", { sql: "SELECT 1" })).toMatchObject({ kind: "reading", running: "Reading notes" })
    expect(brainToolStep("mcp__tls__search", { query: "roadmap" })).toMatchObject({ kind: "reading", running: "Reading notes", detail: "roadmap" })
    expect(brainToolStep("mcp__tls__execute", { query: "SELECT 1" })).toMatchObject({ kind: "writing", running: "Running SQL" })
    expect(brainToolStep("mcp__tls__send_email", {})).toMatchObject({ kind: "writing", running: "Sending an email" })
    expect(brainToolStep("mcp__turso__note_update", { ref_code: "RES-1" })).toMatchObject({ kind: "writing", running: "Writing a note", detail: "RES-1" })
    expect(brainToolStep("mcp__turso__query", { sql: "SELECT 1" })).toMatchObject({ kind: "reading", running: "Reading notes" })
    expect(brainToolStep("mcp__claude_ai_Gmail__create_draft", {})).toMatchObject({ kind: "writing", running: "Drafting an email" })
    expect(brainToolStep("mcp__claude_ai_Gmail__get_draft", {})).toMatchObject({ kind: "reading", running: "Reading mail" })
    expect(brainToolStep("mcp__claude_ai_Gmail__send_message", {})).toMatchObject({ running: "Sending an email" })
    expect(brainToolStep("WebSearch", { query: "pane states" })).toMatchObject({ kind: "searching", detail: "pane states" })
    expect(brainToolStep("mcp__claude_ai_Google_Calendar__list_events", {})).toMatchObject({ kind: "working", running: "Using list events", done: "Used list events" })
  })
})

test("fitDelivery: only turns that fit go out, the rest stay queued, and one huge turn still moves", () => {
  const turn = (id: string, n: number) => ({ id, role: "orchestrator", text: "x".repeat(n), createdAt: 0 })
  const fit = fitDelivery([turn("a", 2_000), turn("b", 1_900), turn("c", 500)])
  expect(fit.map((t) => t.id)).toEqual(["a", "b"])
  expect(deliveryText(fit).length).toBeLessThanOrEqual(DELIVERY_MAX)
  expect(fitDelivery([turn("a", 9_000), turn("b", 10)]).map((t) => t.id)).toEqual(["a"])
  expect(fitDelivery([])).toEqual([])
})

test("leadSlug: any bare jaubut repo name, nothing path-like", () => {
  expect(leadSlug("tls-dashboard-v2")).toBe("jaubut/tls-dashboard-v2")
  expect(leadSlug("claude-companion")).toBe("jaubut/claude-companion")
  for (const bad of ["../x", "a/b", "", "..", "-x", "a..b"]) expect(leadSlug(bad)).toBeNull()
})

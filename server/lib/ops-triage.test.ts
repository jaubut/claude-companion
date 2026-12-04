import { beforeEach, describe, expect, test } from "bun:test"
import { OPS_TRIAGE_AGY_SETTINGS, heuristicTriage, parseTriageVerdict, resetOpsTriageCircuit, triageOpsEvents } from "./ops-triage"

describe("parseTriageVerdict", () => {
  test("parses strict JSON and strips markdown code fences", () => {
    expect(parseTriageVerdict('{"action":"ignore","reason":"PR waiting on CI"}')).toEqual({
      action: "ignore",
      reason: "PR waiting on CI",
    })
    expect(parseTriageVerdict('```json\n{"action":"escalate","reason":"lead asks to merge"}\n```')).toEqual({
      action: "escalate",
      reason: "lead asks to merge",
    })
  })

  test("rejects malformed or invalid actions", () => {
    expect(parseTriageVerdict("not json")).toBeNull()
    expect(parseTriageVerdict('{"action":"delete","reason":"bad"}')).toBeNull()
    expect(parseTriageVerdict("[]")).toBeNull()
    expect(parseTriageVerdict(JSON.stringify({
      conversation_id: "c1",
      status: "SUCCESS",
      structured_output: { action: "ignore", reason: "PR waiting on CI" },
      response: "{\"action\":\"ignore\",\"reason\":\"PR waiting on CI\"}\n",
    }))).toEqual({ action: "ignore", reason: "PR waiting on CI" })
  })
})

describe("heuristicTriage", () => {
  test("escalates on any action pattern, ignores only all-routine batches, escalates when unsure", () => {
    expect(heuristicTriage([{ id: "e1", text: "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] repo — https://github.com/x/y/pull/1" }]).action).toBe("escalate")
    expect(heuristicTriage([{ id: "e1", text: "worker blocked: merge conflict" }]).action).toBe("escalate")
    expect(heuristicTriage([{ id: "e1", text: "informational: poll recovered" }]).action).toBe("ignore")
    expect(heuristicTriage([{ id: "e1", text: "routine ack" }, { id: "e2", text: "heartbeat status ok" }]).action).toBe("ignore")
    expect(heuristicTriage([{ id: "e1", text: "something entirely unclassifiable happened" }]).action).toBe("escalate")
    // urgent wins over routine inside one batch
    expect(heuristicTriage([{ id: "e1", text: "routine ack" }, { id: "e2", text: "stuck r#1 needs inspection" }]).action).toBe("escalate")
  })
})

describe("triageOpsEvents", () => {
  beforeEach(() => resetOpsTriageCircuit())

  test("defaults to agy subscription CLI (gemini-4-carbon-low) with zero API keys and no --effort flag", async () => {
    let seenArgs: string[] = []
    const res = await triageOpsEvents(
      [{ id: "e1", text: "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] tls-dashboard-v2 — https://github.com/jaubut/tls-dashboard-v2/pull/455" }],
      {
        mode: "live",
        runAgy: async (_cmd, args) => {
          seenArgs = args
          return { ok: true, text: '{"action":"ignore","reason":"clean PR waiting on CI"}' }
        },
      },
    )
    expect(seenArgs).toContain("gemini-4-carbon-low")
    expect(seenArgs).toContain("--mode")
    expect(seenArgs).toContain("plan")
    // agy rejects --effort for effort-tiered names and retired the gemini-3.x flash family
    // (the 2026-12-01 outage): the flag is never passed.
    expect(seenArgs).not.toContain("--effort")
    expect(seenArgs).toContain("--disable-slash-commands")
    expect(seenArgs).toContain("--settings")
    expect(seenArgs).toContain(OPS_TRIAGE_AGY_SETTINGS)
    const parsedSettings = JSON.parse(OPS_TRIAGE_AGY_SETTINGS) as { permissions: { deny: string[] } }
    expect(parsedSettings.permissions.deny).toEqual(expect.arrayContaining(["mcp(*)", "command(*)", "read_file(*)", "write_file(*)", "schedule"]))
    expect(res).toMatchObject({
      action: "ignore",
      verdict: "ignore",
      provider: "agy",
      model: "gemini-4-carbon-low",
      reason: "clean PR waiting on CI",
    })
  })

  test("an explicit model override is honored and still gets no --effort flag", async () => {
    let seenArgs: string[] = []
    await triageOpsEvents(
      [{ id: "e1", text: "PR ready [x]" }],
      {
        mode: "live",
        model: "gemini-4-neon-low",
        runAgy: async (_cmd, args) => { seenArgs = args; return { ok: true, text: '{"action":"ignore","reason":"ok"}' } },
      },
    )
    expect(seenArgs).toContain("gemini-4-neon-low")
    expect(seenArgs).not.toContain("--effort")
  })

  test("agy failure falls back to the HTTP provider when a key exists", async () => {
    const mockFetch = (async () => Response.json({
      choices: [{ message: { content: '{"action":"ignore","reason":"openrouter says routine"}' } }],
    })) as unknown as typeof fetch
    const res = await triageOpsEvents(
      [{ id: "e1", text: "routine ack" }],
      {
        mode: "live",
        runAgy: async () => ({ ok: false, error: "agy_exit_1: Individual quota reached" }),
        geminiKey: null,
        openrouterKey: "or-test",
        fetch: mockFetch,
      },
    )
    expect(res).toMatchObject({ action: "ignore", verdict: "ignore", provider: "openrouter", reason: "openrouter says routine" })
  })

  test("total provider outage lands on the heuristic: urgent escalates, routine ignores", async () => {
    const noKeys = { geminiKey: null, openrouterKey: null } as const
    const down = async () => ({ ok: false as const, error: "agy_timeout" })
    const urgent = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", runAgy: down, ...noKeys })
    expect(urgent).toMatchObject({ action: "escalate", verdict: "escalate", provider: "heuristic" })
    expect(urgent.error).toContain("agy:agy_timeout")
    const routine = await triageOpsEvents([{ id: "e1", text: "informational: poll recovered" }], { mode: "live", runAgy: down, ...noKeys })
    expect(routine).toMatchObject({ action: "ignore", verdict: "ignore", provider: "heuristic" })
  })

  test("circuit breaker opens after 3 consecutive agy errors, skips agy, then half-open probes after cooldown", async () => {
    let agyCalls = 0
    const down = async () => { agyCalls++; return { ok: false as const, error: "agy_exit_1: quota" } }
    const noKeys = { geminiKey: null, openrouterKey: null } as const
    let nowMs = 1_000_000
    const now = () => nowMs
    for (let i = 0; i < 3; i++) {
      await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", runAgy: down, now, ...noKeys })
    }
    expect(agyCalls).toBe(3)
    const open = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", runAgy: down, now, ...noKeys })
    expect(agyCalls).toBe(3) // circuit open: agy never invoked
    expect(open.error).toContain("agy:circuit_open")
    expect(open.provider).toBe("heuristic")
    nowMs += 16 * 60_000 // past the 15 min cooldown
    await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", runAgy: down, now, ...noKeys })
    expect(agyCalls).toBe(4) // half-open probe went through
    const up = async () => { agyCalls++; return { ok: true as const, text: '{"action":"ignore","reason":"back"}' } }
    const recovered = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", runAgy: up, now, ...noKeys })
    expect(recovered).toMatchObject({ action: "ignore", provider: "agy" })
  })

  test("shadow mode records ignore verdict while still escalating to Brain", async () => {
    const res = await triageOpsEvents(
      [{ id: "e3", text: "completed [bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb] repo — all tests pass" }],
      { mode: "shadow", runAgy: async () => ({ ok: true, text: '{"action":"ignore","reason":"routine completion"}' }) },
    )
    expect(res.verdict).toBe("ignore")
    expect(res.action).toBe("escalate")
  })

  test("optional http provider uses GEMINI_API_KEY or OPENROUTER_API_KEY and lands on the heuristic on error", async () => {
    let seenUrl = ""
    const mockFetch = (async (url: string | URL) => {
      seenUrl = String(url)
      return Response.json({
        candidates: [{ content: { parts: [{ text: '{"action":"ignore","reason":"clean PR"}' }] } }],
      })
    }) as unknown as typeof fetch

    const res = await triageOpsEvents(
      [{ id: "e1", text: "PR ready [x]" }],
      { mode: "live", provider: "http", geminiKey: "gem-test", openrouterKey: null, fetch: mockFetch },
    )
    // gemini-2.5-flash was retired from the catalogs (404, 2026-12-04)
    expect(seenUrl).toContain("generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent")
    expect(res).toMatchObject({ action: "ignore", provider: "gemini" })

    let seenModel = ""
    const orFetch = (async (_url: string | URL, init?: RequestInit) => {
      seenModel = JSON.parse(String(init?.body)).model
      return Response.json({ choices: [{ message: { content: '{"action":"ignore","reason":"clean PR"}' } }] })
    }) as unknown as typeof fetch
    const viaOr = await triageOpsEvents(
      [{ id: "e1", text: "PR ready [x]" }],
      { mode: "live", provider: "http", geminiKey: null, openrouterKey: "or-test", fetch: orFetch },
    )
    expect(seenModel).toBe("google/gemini-3.5-flash-lite")
    expect(viaOr).toMatchObject({ action: "ignore", provider: "openrouter" })

    const noKey = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], {
      mode: "live", provider: "http", geminiKey: null, openrouterKey: null,
    })
    expect(noKey).toMatchObject({ action: "escalate", provider: "heuristic", error: "http:no_api_key" })
  })

  test("off mode skips execution completely", async () => {
    let called = 0
    const res = await triageOpsEvents([{ id: "e1", text: "completed [x]" }], {
      mode: "off",
      runAgy: async () => { called++; return { ok: true, text: "{}" } },
    })
    expect(called).toBe(0)
    expect(res.action).toBe("escalate")
  })
})

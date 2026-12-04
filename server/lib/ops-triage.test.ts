import { describe, expect, test } from "bun:test"
import { heuristicTriage, parseTriageVerdict, triageOpsEvents } from "./ops-triage"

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
  test("defaults to the ops-triage weft flow and returns its verdict with the rung as model", async () => {
    let seenUrl = ""
    let seenAuth = ""
    let seenBody = ""
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      seenUrl = String(url)
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "")
      seenBody = String(init?.body ?? "")
      return Response.json({ action: "ignore", reason: "jev p=0.04", rung: "jev", probability: 0.04 })
    }) as unknown as typeof fetch
    const res = await triageOpsEvents(
      [{ id: "e1", text: "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] tls-dashboard-v2 — https://github.com/jaubut/tls-dashboard-v2/pull/455", cardKind: "receipt" }],
      { mode: "live", flowUrl: "http://flow.test/ops-triage", flowKey: "fk-test", fetch: mockFetch, geminiKey: null, openrouterKey: null },
    )
    expect(seenUrl).toBe("http://flow.test/ops-triage")
    expect(seenAuth).toBe("Bearer fk-test")
    const sent = JSON.parse(seenBody) as { events: Array<{ id: string; card: string | null; text: string }> }
    expect(sent.events).toEqual([{ id: "e1", card: "receipt", text: "PR ready [aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] tls-dashboard-v2 — https://github.com/jaubut/tls-dashboard-v2/pull/455" }])
    expect(res).toMatchObject({
      action: "ignore",
      verdict: "ignore",
      provider: "flow",
      model: "jev",
      reason: "jev p=0.04",
    })
  })

  test("flow failure falls back to the HTTP provider when a key exists", async () => {
    const mockFetch = (async (url: string | URL) => {
      if (String(url).includes("flow.test")) return new Response("boom", { status: 500 })
      return Response.json({
        choices: [{ message: { content: '{"action":"ignore","reason":"openrouter says routine"}' } }],
      })
    }) as unknown as typeof fetch
    const res = await triageOpsEvents(
      [{ id: "e1", text: "routine ack" }],
      {
        mode: "live",
        flowUrl: "http://flow.test/ops-triage",
        flowKey: null,
        geminiKey: null,
        openrouterKey: "or-test",
        fetch: mockFetch,
      },
    )
    expect(res).toMatchObject({ action: "ignore", verdict: "ignore", provider: "openrouter", reason: "openrouter says routine" })
  })

  test("total provider outage lands on the heuristic: urgent escalates, routine ignores", async () => {
    const noKeys = { geminiKey: null, openrouterKey: null } as const
    const down = (async () => { throw new Error("conn refused") }) as unknown as typeof fetch
    const flowOpts = { flowUrl: "http://flow.test/ops-triage", flowKey: null, fetch: down, ...noKeys }
    const urgent = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], { mode: "live", ...flowOpts })
    expect(urgent).toMatchObject({ action: "escalate", verdict: "escalate", provider: "heuristic" })
    expect(urgent.error).toContain("flow:Error")
    const routine = await triageOpsEvents([{ id: "e1", text: "informational: poll recovered" }], { mode: "live", ...flowOpts })
    expect(routine).toMatchObject({ action: "ignore", verdict: "ignore", provider: "heuristic" })
  })

  test("a malformed flow answer falls through instead of being trusted", async () => {
    const mockFetch = (async () => Response.json({ action: "delete", reason: "forged" })) as unknown as typeof fetch
    const res = await triageOpsEvents([{ id: "e1", text: "stuck r#1" }], {
      mode: "live", flowUrl: "http://flow.test/ops-triage", flowKey: null, fetch: mockFetch, geminiKey: null, openrouterKey: null,
    })
    expect(res).toMatchObject({ action: "escalate", provider: "heuristic" })
    expect(res.error).toContain("flow_parse_error")
  })

  test("flowUrl null disables the flow rung completely", async () => {
    let called = 0
    const mockFetch = (async () => { called++; return Response.json({}) }) as unknown as typeof fetch
    const res = await triageOpsEvents([{ id: "e1", text: "informational: poll recovered" }], {
      mode: "live", flowUrl: null, fetch: mockFetch, geminiKey: null, openrouterKey: null,
    })
    expect(called).toBe(0)
    expect(res).toMatchObject({ action: "ignore", provider: "heuristic" })
  })

  test("shadow mode records ignore verdict while still escalating to Brain", async () => {
    const mockFetch = (async () => Response.json({ action: "ignore", reason: "routine completion", rung: "jev" })) as unknown as typeof fetch
    const res = await triageOpsEvents(
      [{ id: "e3", text: "completed [bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb] repo — all tests pass" }],
      { mode: "shadow", flowUrl: "http://flow.test/ops-triage", flowKey: null, fetch: mockFetch },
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
    const mockFetch = (async () => { called++; return Response.json({}) }) as unknown as typeof fetch
    const res = await triageOpsEvents([{ id: "e1", text: "completed [x]" }], {
      mode: "off",
      fetch: mockFetch,
    })
    expect(called).toBe(0)
    expect(res.action).toBe("escalate")
  })
})

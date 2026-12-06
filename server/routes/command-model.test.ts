import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getAuthToken } from "../lib/auth"
import { type Session, recordSession } from "../lib/sessions"

// /api/command/list, /api/command/suggest and /api/model/open|set for a desk
// row, through the real server (auth gate, route chain). The command list is
// fed by a canned init line (a desk turn's system/init), never a pane.

const dir = mkdtempSync(join(tmpdir(), "command-model-"))
process.env.COMPANION_DB_PATH ??= join(dir, "test.db")
process.env.COMPANION_AUTH_TOKEN ??= "command-model-token-0123456789abcdef"
const TOKEN = getAuthToken()
let server: { port: number; stop(force?: boolean): void }
let row: Session
let deskRunner: typeof import("../wiring/desk-deliver").deskRunner

const INIT_LINE = JSON.stringify({
  type: "system", subtype: "init", session_id: "cm-sid", slash_commands: ["clear", "compact", "model", "review", "caveman:caveman"],
  skills: ["review", "caveman:caveman"], claude_code_version: "2.1.327",
})

beforeAll(async () => {
  const { createCompanionServer } = await import("../companion-server")
  server = createCompanionServer(0) as unknown as { port: number; stop(force?: boolean): void }
  ;({ deskRunner } = await import("../wiring/desk-deliver"))
  deskRunner.override({ stateFile: join(dir, "desk.json") })
  const { commandCatalog } = await import("../lib/command-catalog")
  commandCatalog.useFile(join(dir, "commands.json"))
  commandCatalog.noteLine(dir, INIT_LINE)
  row = recordSession({ cwd: dir, agent: "claude", sessionId: "cm-sid", herdrPane: "headless:desk:cm-sid", model: "claude-opus-5-5[1m]" }, { sessionIdConfirmed: true })!
})
afterAll(() => server.stop(true))

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

test("command list: the init-derived catalog, every entry with a kind, warm in < 50 ms", async () => {
  const t0 = performance.now()
  const r = await post("/api/command/list", { key: row.key })
  expect(performance.now() - t0).toBeLessThan(50)
  expect(r.status).toBe(200)
  expect(r.body).toMatchObject({ ok: true, key: row.key, cached: true })
  const commands = r.body.commands as Array<{ name: string; kind: string }>
  expect(commands.map((c) => c.name)).toEqual(["/clear", "/compact", "/model", "/review", "/caveman:caveman"])
  expect(commands.find((c) => c.name === "/review")?.kind).toBe("custom")
  expect(commands.find((c) => c.name === "/compact")?.kind).toBe("default")
})

test("suggest: filtered from the catalog, source list; unknown key 410; bad prefix 400", async () => {
  expect(await post("/api/command/suggest", { key: row.key, prefix: "c" })).toEqual({ status: 200, body: {
    ok: true, key: row.key, prefix: "c", source: "list",
    commands: [{ name: "/clear", description: "" }, { name: "/compact", description: "" }, { name: "/caveman:caveman", description: "" }],
  } })
  expect((await post("/api/command/suggest", { key: "claude:sid:nope", prefix: "c" })).status).toBe(410)
  expect((await post("/api/command/suggest", { key: row.key, prefix: "a b;" })).status).toBe(200)
  expect((await post("/api/command/suggest", { key: row.key, prefix: "$x" })).status).toBe(400)
})

test("model open/set: one claude-only list (no auto), index round-trips, current on the base id, no agent flip", async () => {
  const open = await post("/api/model/open", { key: row.key })
  expect(open.status).toBe(200)
  const choices = open.body.choices as Array<{ index: number; text: string; current: boolean }>
  expect(choices.some((c) => c.text.startsWith("Auto"))).toBe(false)
  expect(choices.some((c) => c.text.startsWith("GPT"))).toBe(false)
  expect(choices.find((c) => c.current)?.text).toStartWith("Opus 5.5")
  const sonnet = choices.find((c) => c.text.startsWith("Sonnet 5.5"))!
  const set = await post("/api/model/set", { key: row.key, index: sonnet.index, scope: "session" })
  expect(set).toEqual({ status: 200, body: { ok: true, key: row.key, scope: "session", chosen: { index: sonnet.index, text: sonnet.text, current: true } } })
  expect(deskRunner.modelFor("cm-sid")).toBe("claude-sonnet-5-5")
  const again = await post("/api/model/open", { key: row.key })
  expect((again.body.choices as typeof choices).find((c) => c.current)?.index).toBe(sonnet.index)
  expect((await post("/api/model/set", { key: row.key, index: 99 })).status).toBe(400)
  const { getSessionByKey, removeSessionByKey } = await import("../lib/sessions")
  expect(getSessionByKey(row.key)?.agent).toBe("claude")

  const gemRow = recordSession({ cwd: dir, agent: "gemini", sessionId: "gm-sid", taskId: "gm-task", herdrPane: "headless:worker:gm-task", model: "" }, { sessionIdConfirmed: true })!
  const gemOpen = await post("/api/model/open", { key: gemRow.key })
  expect(gemOpen.status).toBe(200)
  const gemChoices = gemOpen.body.choices as Array<{ index: number; text: string; current: boolean }>
  expect(gemChoices.find((c) => c.current)?.text).toStartWith("Gemini 4 Carbon (High)")
  removeSessionByKey(gemRow.key)

  const { getBrainModel, setBrainModel } = await import("../wiring/brain")
  const previousBrainModel = getBrainModel()
  const brainRow = recordSession({ cwd: dir, agent: "claude", sessionId: "brain-sid", taskId: "brain", herdrPane: "headless:brain", model: "claude-opus-5-5" }, { sessionIdConfirmed: true })!
  const brainOpen = await post("/api/model/open", { key: brainRow.key })
  const brainChoices = brainOpen.body.choices as Array<{ index: number; text: string; current: boolean }>
  expect(brainChoices.map((c) => c.text)).toEqual([
    "Opus 5.5 · Most capable for complex work",
    "Gemini 4 Neon (XHigh) · Highest-quality Brain reasoning",
    "K3.1 Pro · Highest-quality Kimi Brain",
  ])
  const kimi = brainChoices.find((c) => c.text.startsWith("K3.1 Pro ·"))!
  expect(kimi).toBeDefined()
  const brainSet = await post("/api/model/set", { key: brainRow.key, index: kimi.index, scope: "session" })
  expect(brainSet.body).toMatchObject({ ok: true, chosen: { index: kimi.index, text: kimi.text, current: true } })
  expect(getBrainModel()).toBe("kimi-code/k3.1-pro")
  const brainAgain = await post("/api/model/open", { key: brainRow.key })
  expect((brainAgain.body.choices as typeof brainChoices).find((c) => c.current)?.index).toBe(kimi.index)
  setBrainModel(previousBrainModel)
  removeSessionByKey(brainRow.key)
})

test("worker model open/set: the full stable four-family catalog round-trips every entry without auto", async () => {
  const expected = [
    { text: "Opus 5.5 · Most capable for complex work", id: "claude-opus-5-5", family: "claude" },
    { text: "Sonnet 5.5 · Best for everyday tasks", id: "claude-sonnet-5-5", family: "claude" },
    { text: "Fable 5.1 · Fast & expressive", id: "claude-fable-5-1", family: "claude" },
    { text: "Haiku 4.5 · Fastest for quick answers", id: "claude-haiku-4-5", family: "claude" },
    { text: "Sonnet 5 · Previous generation Sonnet", id: "claude-sonnet-5", family: "claude" },
    { text: "Opus 5 · Previous generation Opus", id: "claude-opus-5", family: "claude" },
    { text: "GPT-5.4 (Codex) · OpenAI flagship coding agent", id: "gpt-5.4", family: "codex" },
    { text: "o3 (Codex) · Deep reasoning model", id: "o3", family: "codex" },
    { text: "Orchestrator (Carbon) · Multi-agent /boost engine", id: "gemini-pro-orchestrator", family: "gemini" },
    { text: "Orchestrator (Argon) · Fast multi-agent /boost engine", id: "gemini-pro-orchestrator-argon", family: "gemini" },
    { text: "Gemini 4 Neon (XHigh) · Highest-quality Brain reasoning", id: "gemini-4-neon-xhigh", family: "gemini" },
    { text: "Gemini 4 Hydrogen (High) · Deepest reasoning", id: "gemini-4-hydrogen-high", family: "gemini" },
    { text: "Gemini 4 Argon (Low) · Fast low-effort reasoning", id: "Gemini 4 Argon (Low)", family: "gemini" },
    { text: "Gemini 4 Argon (Medium) · Balanced reasoning", id: "Gemini 4 Argon (Medium)", family: "gemini" },
    { text: "Gemini 4 Argon (High) · Deep reasoning", id: "Gemini 4 Argon (High)", family: "gemini" },
    { text: "Gemini 4 Carbon (Low) · Fast low-effort Brain default", id: "Gemini 4 Carbon (Low)", family: "gemini" },
    { text: "Gemini 4 Carbon (Medium) · Balanced frontier multimodal", id: "Gemini 4 Carbon (Medium)", family: "gemini" },
    { text: "Gemini 4 Carbon (High) · Frontier multimodal", id: "Gemini 4 Carbon (High)", family: "gemini" },
    { text: "Gemini 3.8 Flash (High) · High-speed agentic", id: "Gemini 3.8 Flash (High)", family: "gemini" },
    { text: "Gemini 3.1 Pro · Google flagship multimodal agent", id: "gemini-3.1-pro-preview", family: "gemini" },
    { text: "Kimi for Coding · Kimi subscription default", id: "kimi-code/kimi-for-coding", family: "kimi" },
    { text: "Kimi for Coding Highspeed · Faster Kimi turns", id: "kimi-code/kimi-for-coding-highspeed", family: "kimi" },
    { text: "K3.1 Pro · Highest-quality Kimi Brain", id: "kimi-code/k3.1-pro", family: "kimi" },
    { text: "K3.1 Pro Highspeed · Kimi pro model", id: "kimi-code/k3.1-pro-highspeed", family: "kimi" },
    { text: "K3 256k · Long-context Kimi", id: "kimi-code/k3-256k", family: "kimi" },
  ]
  const { getSessionByKey, removeSessionByKey } = await import("../lib/sessions")
  let row = recordSession({ cwd: dir, agent: "gemini", sessionId: "worker-picker-sid", taskId: "worker-picker-task", herdrPane: "headless:worker:worker-picker-task", model: "" }, { sessionIdConfirmed: true })!
  const keys = new Set([row.key])
  try {
    const first = await post("/api/model/open", { key: row.key })
    expect(first.status).toBe(200)
    const firstChoices = first.body.choices as Array<{ index: number; text: string; current: boolean }>
    expect(firstChoices.map((c) => c.text)).toEqual(expected.map((m) => m.text))
    expect(firstChoices.map((c) => c.index)).toEqual(expected.map((_, index) => index))
    expect(firstChoices.some((c) => c.text.startsWith("Auto"))).toBe(false)
    expect(firstChoices.find((c) => c.current)?.text).toBe("Gemini 4 Carbon (High) · Frontier multimodal")

    for (const [index, picked] of expected.entries()) {
      const set = await post("/api/model/set", { key: row.key, index, scope: "session" })
      expect(set.status).toBe(200)
      expect(set.body).toMatchObject({ ok: true, scope: "session", chosen: { index, text: picked.text, current: true } })
      const key = set.body.key as string
      keys.add(key)
      expect(getSessionByKey(key)).toMatchObject({ agent: picked.family, model: picked.id, taskId: "worker-picker-task" })
      const again = await post("/api/model/open", { key })
      expect(again.status).toBe(200)
      const choices = again.body.choices as Array<{ index: number; text: string; current: boolean }>
      expect(choices.map((c) => c.text)).toEqual(expected.map((m) => m.text))
      expect(choices.filter((c) => c.current)).toEqual([{ index, text: picked.text, current: true }])
      row = getSessionByKey(key)!
    }
  } finally {
    for (const key of keys) removeSessionByKey(key)
  }
})

test("worker model aliases select their canonical current row", async () => {
  const aliases = [
    { agent: "claude", model: "opus", current: "Opus 5.5 · Most capable for complex work" },
    { agent: "codex", model: "codex", current: "GPT-5.4 (Codex) · OpenAI flagship coding agent" },
    { agent: "gemini", model: "orchestrator (carbon)", current: "Orchestrator (Carbon) · Multi-agent /boost engine" },
    { agent: "kimi", model: "k3.1", current: "K3.1 Pro · Highest-quality Kimi Brain" },
  ] as const
  const { removeSessionByKey } = await import("../lib/sessions")
  for (const [index, alias] of aliases.entries()) {
    const row = recordSession({ cwd: dir, agent: alias.agent, sessionId: `worker-alias-${index}`, taskId: `worker-alias-${index}`, herdrPane: `headless:worker:worker-alias-${index}`, model: alias.model }, { sessionIdConfirmed: true })!
    expect(row.key).toBe(`${alias.agent}:sid:worker-alias-${index}`)
    try {
      const open = await post("/api/model/open", { key: row.key })
      const choices = open.body.choices as Array<{ text: string; current: boolean }>
      expect(choices.find((c) => c.current)?.text).toBe(alias.current)
      expect(choices.filter((c) => c.current)).toHaveLength(1)
    } finally {
      removeSessionByKey(row.key)
    }
  }
})

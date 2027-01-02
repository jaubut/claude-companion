import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAIN_AGENT } from "../lib/brain"
import { getHookSecret } from "../lib/agent-sandbox"
import { getKv, setKv } from "../lib/brain-store"
import { listSessions, recordSession } from "../lib/sessions"
import {
  DEFAULT_GEMINI_BRAIN_MODEL,
  DEFAULT_GEMINI_WORKER_MODEL,
  agyBrainSettings,
  buildHeadlessGeminiArgs,
  buildPersistentGeminiArgs,
  formatGeminiStreamInput,
  normalizeAgyCliModelFlag,
} from "../lib/worker-invocation"
import type { SpawnWorkerOpts } from "../lib/worker-supervisor"
import {
  AGY_BOOT_PREFIX,
  BRAIN_DIR,
  BRAIN_RUNTIME_ALLOWED_TOOLS,
  HEADLESS_BRAIN_PANE,
  type SpawnedPersistentWorkerHandle,
  brainFamilyForModel,
  buildBrainClaudeArgs,
  createHeadlessBrainRunner,
  getBrainModel,
  isBrainModelPinned,
  resolveBrainEffortDefault,
  resolveBrainSessionModel,
  writeBrainKimiMcpConfig,
  writeBrainMcpConfig,
} from "./brain-headless"

// The brain's --mcp-config (canvas-board-sync A1): only `board`, loopback, 0600, no token.

describe("writeBrainMcpConfig", () => {
  test("only board → loopback /api/mcp/board with the headersHelper; mode 0600; no token in the file", () => {
    process.env.COMPANION_AUTH_TOKEN = process.env.COMPANION_AUTH_TOKEN || "brain-mcp-test-token-0123456789"
    const dir = mkdtempSync(join(tmpdir(), "cc-brain-mcp-"))
    const path = writeBrainMcpConfig(dir, 4999)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const raw = readFileSync(path, "utf8")
    const cfg = JSON.parse(raw) as { mcpServers: Record<string, { type: string; url: string; headersHelper: string }> }
    expect(Object.keys(cfg.mcpServers)).toEqual(["board"])
    expect(cfg.mcpServers.board!.type).toBe("http")
    expect(cfg.mcpServers.board!.url).toBe("http://127.0.0.1:4999/api/mcp/board")
    expect(cfg.mcpServers.board!.headersHelper).toMatch(/scripts\/board-mcp-headers\.sh$/)
    expect(raw).not.toContain(process.env.COMPANION_AUTH_TOKEN!)
    expect(raw.toLowerCase()).not.toContain("bearer")
  })
})

describe("writeBrainKimiMcpConfig", () => {
  test("writes secret-free board and TLS project MCP config", () => {
    const brainDir = mkdtempSync(join(tmpdir(), "cc-kimi-brain-"))
    const home = mkdtempSync(join(tmpdir(), "cc-kimi-home-"))
    const path = writeBrainKimiMcpConfig(brainDir, home, 4999)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const raw = readFileSync(path, "utf8")
    const cfg = JSON.parse(raw) as { mcpServers: Record<string, Record<string, unknown>> }
    expect(cfg.mcpServers.board).toEqual({
      url: "http://127.0.0.1:4999/api/mcp/board",
      bearerTokenEnvVar: "COMPANION_AUTH_TOKEN",
    })
    expect(cfg.mcpServers.tls).toEqual({
      command: join(home, ".bun", "bin", "bun"),
      args: [join(home, ".agents", "mcp-tls", "index.ts")],
    })
    expect(raw).not.toContain(process.env.COMPANION_AUTH_TOKEN ?? "token-not-set")
  })
})

describe("headless brain fresh spawn", () => {
  test("spawn(null) purges stale brain sessions so tick() cannot re-adopt an old session_id", async () => {
    recordSession({
      cwd: BRAIN_DIR,
      agent: "claude",
      sessionId: "stale-7-day-session-id",
      label: "brain",
      title: "Brain",
      taskId: BRAIN_AGENT,
      herdrPane: HEADLESS_BRAIN_PANE,
      herdrAgent: BRAIN_AGENT,
      agentStatus: "idle",
      pid: "99999",
    }, { sessionIdConfirmed: true })
    expect(listSessions().some((s) => s.sessionId === "stale-7-day-session-id")).toBe(true)

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
    })
    const res = await runner.spawn(null)
    expect(res.ok).toBe(true)
    const brainSessions = listSessions().filter((s) => s.taskId === BRAIN_AGENT)
    expect(brainSessions).toHaveLength(1)
    expect(brainSessions[0]!.sessionId).not.toBe("stale-7-day-session-id")
  })
})

describe("brain family and Gemini 4 / Helium resolution", () => {
  test("classifies Gemini 4, Gemini Helium, Orchestrator (Carbon/Neon), and legacy Claude models as gemini; Kimi as kimi", () => {
    expect(brainFamilyForModel("gemini-4-carbon-high")).toBe("gemini")
    expect(brainFamilyForModel("Gemini 4 Carbon (High)")).toBe("gemini")
    expect(brainFamilyForModel("Gemini 4 Argon (Medium)")).toBe("gemini")
    expect(brainFamilyForModel("gemini-helium-xhigh")).toBe("gemini")
    expect(brainFamilyForModel("gemini-helium-high")).toBe("gemini")
    expect(brainFamilyForModel("gemini-helium-medium")).toBe("gemini")
    expect(brainFamilyForModel("gemini-helium-low")).toBe("gemini")
    expect(brainFamilyForModel("Gemini Helium (XHigh)")).toBe("gemini")
    expect(brainFamilyForModel("Gemini Helium")).toBe("gemini")
    expect(brainFamilyForModel("gemini-pro-orchestrator")).toBe("gemini")
    expect(brainFamilyForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(brainFamilyForModel("Orchestrator (Neon)")).toBe("gemini")
    expect(brainFamilyForModel("orchestrator")).toBe("gemini")
    // Retired Claude models always fall back to gemini so Brain never spawns claude
    expect(brainFamilyForModel("claude-opus-5-5")).toBe("gemini")
    expect(brainFamilyForModel("claude-sonnet-5-5")).toBe("gemini")
    expect(brainFamilyForModel("auto")).toBe("gemini")
    expect(brainFamilyForModel("kimi-for-coding")).toBe("kimi")
    expect(brainFamilyForModel("kimi-code/kimi-for-coding")).toBe("kimi")
    expect(brainFamilyForModel("k3.1-pro-highspeed")).toBe("kimi")
  })

  test("resolves default model from picker, env overrides, and auto-migrates legacy Claude KV values to gemini-4-carbon-low", () => {
    expect(DEFAULT_GEMINI_WORKER_MODEL).toBe("gemini-4-carbon-high")
    expect(DEFAULT_GEMINI_BRAIN_MODEL).toBe("gemini-4-carbon-low")
    expect(resolveBrainEffortDefault({})).toBe("low")
    expect(resolveBrainEffortDefault({ COMPANION_BRAIN_EFFORT_DEFAULT: "medium" })).toBe("medium")
    expect(resolveBrainEffortDefault({ COMPANION_BRAIN_EFFORT_DEFAULT: "high" })).toBe("high")

    expect(resolveBrainSessionModel("Gemini 4 Carbon (High)", {})).toBe("Gemini 4 Carbon (High)")
    expect(resolveBrainSessionModel("gemini-4-carbon-low", {})).toBe("gemini-4-carbon-low")
    expect(resolveBrainSessionModel("gemini-4-argon-low", {})).toBe("gemini-4-argon-low")
    expect(resolveBrainSessionModel("gemini-4-argon", {})).toBe("gemini-4-argon-low")
    expect(resolveBrainSessionModel("gemini-4-carbon", {})).toBe("gemini-4-carbon-low")
    expect(resolveBrainSessionModel("gemini-helium", {})).toBe("gemini-helium-low")
    expect(resolveBrainSessionModel("Gemini Helium", { COMPANION_BRAIN_EFFORT_DEFAULT: "high" })).toBe("gemini-helium-high")
    expect(resolveBrainSessionModel("gemini-helium-xhigh", {})).toBe("gemini-helium-xhigh")
    expect(resolveBrainSessionModel("gemini-4-helium-xhigh", {})).toBe("gemini-helium-xhigh")
    expect(resolveBrainSessionModel("gemini-pro-orchestrator-neon", {})).toBe("gemini-pro-orchestrator-neon")
    expect(resolveBrainSessionModel("gemini-4-argon", { COMPANION_BRAIN_EFFORT_DEFAULT: "medium" })).toBe("gemini-4-argon-medium")
    expect(resolveBrainSessionModel("auto", { COMPANION_BRAIN_DEFAULT_MODEL: "gemini-4-carbon-medium" })).toBe("gemini-4-carbon-medium")
    expect(resolveBrainSessionModel("auto", { COMPANION_BRAIN_FAMILY: "gemini" })).toBe("gemini-4-carbon-low")
    expect(resolveBrainSessionModel("auto", { COMPANION_BRAIN_FAMILY: "gemini", COMPANION_BRAIN_EFFORT_DEFAULT: "medium" })).toBe("gemini-4-carbon-medium")
    // Legacy Claude defaults/env values never resolve to Claude — always default to Gemini
    expect(resolveBrainSessionModel("auto", { COMPANION_BRAIN_EFFORT_DEFAULT: "high" })).toBe("gemini-4-carbon-high")
    expect(resolveBrainSessionModel("auto", { COMPANION_BRAIN_FAMILY: "claude", COMPANION_BRAIN_EFFORT_DEFAULT: "low" })).toBe("gemini-4-carbon-low")
    expect(resolveBrainSessionModel("auto", {})).toBe("gemini-4-carbon-low")
    for (const legacy of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-fable-5-1", "opus", "sonnet", "haiku", "fable", ""]) {
      expect(resolveBrainSessionModel(legacy, {})).toBe("gemini-4-carbon-low")
    }

    // Legacy KV Claude & Argon values migrate cleanly to Gemini
    setKv("brain_model_explicit_argon", "")
    setKv("brain_model_explicit_effort", "")
    for (const legacy of ["claude-opus-5-5", "auto", "sonnet", "opus", "haiku", "fable", ""]) {
      setKv("brain_model", legacy)
      expect(getBrainModel({})).toBe("gemini-4-carbon-low")
    }
    setKv("brain_model", "gemini-4-argon-high")
    expect(getBrainModel({})).toBe("gemini-4-carbon-low")
    setKv("brain_model", "gemini-4-argon-low")
    expect(getBrainModel({})).toBe("gemini-4-carbon-low")
    setKv("brain_model", "Gemini 4 Argon (Medium)")
    expect(getBrainModel({})).toBe("Gemini 4 Carbon (Medium)")
    setKv("brain_model", "Orchestrator (Argon)")
    expect(getBrainModel({})).toBe("gemini-pro-orchestrator")
    setKv("brain_model", "Gemini 4 Carbon (High)")
    expect(getBrainModel({})).toBe("gemini-4-carbon-low")
    setKv("brain_model_explicit_effort", "1")
    expect(getBrainModel({})).toBe("Gemini 4 Carbon (High)")

    // Explicit user pin after migration preserves Argon & Helium, and setting "auto" clears explicit pin
    const pinRunner = createHeadlessBrainRunner({ noteActivity: () => {}, onStop: async () => {} })
    pinRunner.setModel("Gemini 4 Argon (High)")
    expect(getBrainModel({})).toBe("Gemini 4 Argon (High)")
    expect(isBrainModelPinned()).toBe(true)
    pinRunner.setModel("gemini-helium-xhigh")
    expect(getBrainModel({})).toBe("gemini-helium-xhigh")
    expect(isBrainModelPinned()).toBe(true)
    pinRunner.setModel("Gemini 4 Carbon (Low)")
    expect(getBrainModel({})).toBe("Gemini 4 Carbon (Low)")
    expect(isBrainModelPinned()).toBe(true)
    pinRunner.setModel("auto")
    expect(getBrainModel({})).toBe("gemini-4-carbon-low")
    expect(isBrainModelPinned()).toBe(false)

    setKv("brain_model_explicit_pin", "")
    setKv("brain_model_explicit_argon", "")
    setKv("brain_model_explicit_effort", "")
    setKv("brain_model", "auto")
  })

  test("normalizes Gemini 4, Gemini Helium (no -4- prefix), and Orchestrator (Neon) CLI model flags cleanly", () => {
    expect(normalizeAgyCliModelFlag("gemini-helium-xhigh")).toBe("gemini-helium-xhigh")
    expect(normalizeAgyCliModelFlag("gemini-helium-high")).toBe("gemini-helium-high")
    expect(normalizeAgyCliModelFlag("gemini-helium-medium")).toBe("gemini-helium-medium")
    expect(normalizeAgyCliModelFlag("gemini-helium-low")).toBe("gemini-helium-low")
    expect(normalizeAgyCliModelFlag("Gemini Helium (XHigh)")).toBe("gemini-helium-xhigh")
    expect(normalizeAgyCliModelFlag("Gemini Helium (High)")).toBe("gemini-helium-high")
    expect(normalizeAgyCliModelFlag("Gemini Helium (Medium)")).toBe("gemini-helium-medium")
    expect(normalizeAgyCliModelFlag("Gemini Helium (Low)")).toBe("gemini-helium-low")
    expect(normalizeAgyCliModelFlag("gemini-4-helium-xhigh")).toBe("gemini-helium-xhigh")
    expect(normalizeAgyCliModelFlag("gemini-4-helium-low")).toBe("gemini-helium-low")
    expect(normalizeAgyCliModelFlag("gemini-helium")).toBe("gemini-helium-high")
    expect(normalizeAgyCliModelFlag("Gemini Helium")).toBe("gemini-helium-high")
    expect(normalizeAgyCliModelFlag("helium")).toBe("gemini-helium-high")
    expect(normalizeAgyCliModelFlag("gemini-pro-orchestrator-neon")).toBe("gemini-pro-orchestrator-neon")
    expect(normalizeAgyCliModelFlag("Orchestrator (Neon)")).toBe("gemini-pro-orchestrator-neon")
    expect(normalizeAgyCliModelFlag("gemini-4-argon-low")).toBe("gemini-4-argon-low")
    expect(normalizeAgyCliModelFlag("Gemini 4 Argon (Low)")).toBe("gemini-4-argon-low")
    expect(normalizeAgyCliModelFlag("gemini-4-argon-medium")).toBe("gemini-4-argon-medium")
    expect(normalizeAgyCliModelFlag("Gemini 4 Argon (Medium)")).toBe("gemini-4-argon-medium")
    expect(normalizeAgyCliModelFlag("gemini-4-argon-high")).toBe("gemini-4-argon-high")
    expect(normalizeAgyCliModelFlag("gemini-4-argon")).toBe("gemini-4-argon-high")
    expect(normalizeAgyCliModelFlag("Gemini 4 Argon")).toBe("gemini-4-argon-high")
    expect(normalizeAgyCliModelFlag("gemini-4-carbon-low")).toBe("gemini-4-carbon-low")
    expect(normalizeAgyCliModelFlag("Gemini 4 Carbon (Low)")).toBe("gemini-4-carbon-low")
    expect(normalizeAgyCliModelFlag("gemini-4-carbon-medium")).toBe("gemini-4-carbon-medium")
    expect(normalizeAgyCliModelFlag("Gemini 4 Carbon (Medium)")).toBe("gemini-4-carbon-medium")
    expect(normalizeAgyCliModelFlag("gemini-4-carbon-high")).toBe("gemini-4-carbon-high")
    expect(normalizeAgyCliModelFlag("gemini-4-carbon")).toBe("gemini-4-carbon-high")
    expect(normalizeAgyCliModelFlag("Gemini 4 Carbon")).toBe("gemini-4-carbon-high")
  })

  test("agyBrainSettings hard-denies direct email sends, secret reads, and mutating commands while preserving tls, board, and google MCP servers", () => {
    const raw = agyBrainSettings("/home/testuser")
    const parsed = JSON.parse(raw) as { disableSlashCommands?: boolean; permissions?: { deny?: string[] } }
    expect(parsed.disableSlashCommands).toBe(true)
    const deny = parsed.permissions?.deny ?? []
    expect(deny).toContain("schedule")
    expect(deny).toContain("command(sleep*)")
    expect(deny).toContain("mcp__tls__send_email")
    expect(deny).toContain("mcp__claude_ai_Gmail__send_message")
    expect(deny).toContain("mcp__claude_ai_Gmail__reply")
    for (const mut of ["git commit*", "git push*", "git merge*", "gh pr merge*", "systemctl*", "wrangler deploy*", "gcloud run deploy*"]) {
      expect(deny).toContain(`command(${mut})`)
      expect(deny).toContain(`run_command(${mut})`)
    }
    for (const secretRoot of [
      "/home/testuser/.claude-companion",
      "/home/testuser/.config/tls-agent",
      "/home/testuser/.config/gh",
      "/home/testuser/.ssh",
      "/home/testuser/.aws",
      "/home/testuser/.gnupg",
      "/home/testuser/.claude/.credentials.json",
      "/home/testuser/.codex",
      "/proc",
      "**/.env",
      "**/.env.*",
      "**/.env*",
    ]) {
      expect(deny).toContain(`read_file(${secretRoot})`)
    }
    expect(deny).toContain("read_file(/home/testuser/.agents/skills)")
    expect(deny).toContain("read_file(/home/testuser/.agents)")
    expect(deny).toContain("write_file(/home/testuser)")
    expect(deny).toContain("edit_file(/home/testuser)")
    // Must NOT deny mcp(*) so tls, board, and google MCP servers stay enabled for the Brain
    expect(deny).not.toContain("mcp(*)")
    // Must keep ./bin/* and read-only git/gh commands unblocked
    expect(deny.some((r) => r.includes("./bin/") || r.includes("git status") || r.includes("gh pr view"))).toBe(false)

    // brain/.claude/settings.json hard-denies direct Gmail sends and removes dead pr-unpark entries
    const claudeSettings = JSON.parse(readFileSync(join(BRAIN_DIR, ".claude", "settings.json"), "utf8")) as {
      permissions: { allow: string[]; deny: string[] }
    }
    expect(claudeSettings.permissions.deny).toEqual(expect.arrayContaining([
      "mcp__claude_ai_Gmail__send_message",
      "mcp__claude_ai_Gmail__reply",
      "mcp__tls__send_email",
    ]))
    expect(claudeSettings.permissions.allow).not.toContain("mcp__claude_ai_Gmail__send_message")
    expect(claudeSettings.permissions.allow).not.toContain("mcp__claude_ai_Gmail__reply")
    expect(claudeSettings.permissions.allow).not.toContain("Bash(./bin/pr-unpark:*)")
    expect(claudeSettings.permissions.allow).not.toContain("Bash(bin/pr-unpark:*)")

    const headlessArgs = buildHeadlessGeminiArgs({
      prompt: "hi",
      sessionId: "c1",
      resume: true,
      mode: "auto",
      model: "gemini-4-argon-low",
      settings: raw,
    })
    expect(headlessArgs.slice(-2)).toEqual(["--settings", raw])

    const persistentArgs = buildPersistentGeminiArgs({
      sessionId: "c1",
      resume: true,
      mode: "auto",
      model: "gemini-4-argon-low",
      settings: raw,
    })
    expect(persistentArgs.slice(-2)).toEqual(["--settings", raw])
  })

  test("buildBrainClaudeArgs injects runtime --allowedTools for bin/ui, bin/dispatch, and bin/load-skill before -- prompt", () => {
    expect(BRAIN_RUNTIME_ALLOWED_TOOLS).toEqual([
      "Bash(bin/ui:*)",
      "Bash(./bin/ui:*)",
      "Bash(bin/dispatch:*)",
      "Bash(./bin/dispatch:*)",
      "Bash(bin/load-skill:*)",
      "Bash(./bin/load-skill:*)",
    ])
    const args = buildBrainClaudeArgs({
      prompt: "render card",
      sessionId: "sid-123",
      resume: false,
      mode: "auto",
      model: "claude-opus-5-5",
    })
    expect(args.slice(0, 7)).toEqual([
      "--allowedTools",
      "Bash(bin/ui:*)",
      "Bash(./bin/ui:*)",
      "Bash(bin/dispatch:*)",
      "Bash(./bin/dispatch:*)",
      "Bash(bin/load-skill:*)",
      "Bash(./bin/load-skill:*)",
    ])
    expect(args.slice(-2)).toEqual(["--", "render card"])
    expect(AGY_BOOT_PREFIX).toContain("./bin/ui email --to <addr>")
    expect(AGY_BOOT_PREFIX).toContain("./bin/ui pr --repo <owner/name> --pr <n>")
    expect(AGY_BOOT_PREFIX).toContain("never justifies posting `./bin/ui pr`")
    expect(AGY_BOOT_PREFIX).toContain("every reviewer verdict on head is `APPROVE`")
    expect(AGY_BOOT_PREFIX).toContain("NEVER call `schedule` or `sleep`")
    expect(AGY_BOOT_PREFIX).toContain("Delegate repo file grepping/archaeology to headless builders (`bin/worker dispatch`)")
  })

  test("buildPersistentGeminiArgs and formatGeminiStreamInput build stream-json persistent daemon args and NDJSON user event lines", () => {
    expect(buildPersistentGeminiArgs({ mode: "auto", model: "Gemini 4 Argon (High)" })).toEqual([
      "--print=",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-4-argon-high",
      "--dangerously-skip-permissions",
    ])
    expect(buildPersistentGeminiArgs({ sessionId: "agy-conv-123", resume: true, mode: "plan", model: "gemini-4-argon-high" })).toEqual([
      "--print=",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--conversation",
      "agy-conv-123",
      "--model",
      "gemini-4-argon-high",
      "--mode",
      "plan",
    ])
    expect(JSON.parse(formatGeminiStreamInput("hello brain"))).toEqual({
      event: "user",
      message: { content: "hello brain" },
    })
  })
})

describe("Kimi Brain", () => {
  test("launches with the read-only agent, streams replies, and resumes the Kimi session without changing the Companion session id", async () => {
    setKv("brain_model", "kimi-code/kimi-for-coding")
    setKv("kimi_conversation_id", "")
    const spawns: SpawnWorkerOpts[] = []
    const stops: Array<{ sid: string; reply: string }> = []
    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async (sid, reply) => { stops.push({ sid, reply }) },
      spawnWorker: (opts) => {
        spawns.push(opts)
        const turn = spawns.length
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({ role: "assistant", content: `kimi answer ${turn}` }))
          opts.onStdoutLine(JSON.stringify({ role: "meta", type: "session.resume_hint", session_id: "kimi-cli-session-1" }))
          opts.onExit(0, null)
        })
        return { pid: 6161, kill() {} }
      },
      log: () => {},
    })

    try {
      await runner.spawn(null)
      const sid = runner.syncSession()!.sessionId
      expect((await runner.deliver("first kimi turn")).status).toBe(200)
      await Bun.sleep(5)
      expect(spawns).toHaveLength(1)
      const launched = [spawns[0]!.cmd, ...spawns[0]!.args]
      expect(launched.some((t) => /(?:^|\/)kimi$/.test(t))).toBe(true)
      expect(spawns[0]!.args).toContain("--agent-file")
      expect(spawns[0]!.args).toContain(join(BRAIN_DIR, "kimi-agent.md"))
      expect(spawns[0]!.args).not.toContain("-S")
      expect(spawns[0]!.env.KIMI_CODE_TRUST_WORKSPACE).toBe("1")
      expect(spawns[0]!.env.MCP_TLS_DISABLE_SEND_EMAIL).toBe("1")
      expect(spawns[0]!.env.COMPANION_HOOK_SECRET).toMatch(/^[0-9a-f]{64}$/)
      expect(getHookSecret(BRAIN_AGENT, sid)).toBe(spawns[0]!.env.COMPANION_HOOK_SECRET!)
      expect(getKv("kimi_conversation_id")).toBe("kimi-cli-session-1")
      expect(stops).toEqual([{ sid, reply: "kimi answer 1" }])

      expect((await runner.deliver("second kimi turn")).status).toBe(200)
      await Bun.sleep(5)
      expect(spawns[1]!.args).toContain("-S")
      expect(spawns[1]!.args).toContain("kimi-cli-session-1")
      expect(spawns[1]!.args).not.toContain("--agent-file")
      expect(stops[1]).toEqual({ sid, reply: "kimi answer 2" })

      await runner.stopAgent()
      expect(getHookSecret(BRAIN_AGENT, sid)).toBeNull()
      await runner.spawn(sid)
      expect((await runner.deliver("after companion restart")).status).toBe(200)
      await Bun.sleep(5)
      expect(spawns[2]!.args).toContain("-S")
      expect(spawns[2]!.args).toContain("kimi-cli-session-1")
      expect(stops[2]).toEqual({ sid, reply: "kimi answer 3" })

      const profile = readFileSync(join(BRAIN_DIR, "kimi-agent.md"), "utf8")
      expect(profile).toContain("${base_prompt}")
      expect(profile).toContain("subagents: []")
      expect(profile).toContain("  - mcp__tls__search")
      expect(profile).toContain("  - mcp__tls__execute")
      expect(profile).not.toContain("mcp__tls__*")
      expect(profile).not.toContain("mcp__tls__send_email")
      expect(profile).toContain("  - mcp__board__*")
      expect(profile).not.toContain("  - Write\n")
      expect(profile).not.toContain("  - Edit\n")
    } finally {
      await runner.stopAgent()
      setKv("brain_model", "auto")
      setKv("kimi_conversation_id", "")
    }
  })
})

describe("warm persistent Antigravity Brain session & CLI fallback", () => {
  test("keeps one warm persistent agy daemon alive across turns instead of cold-booting per turn", async () => {
    setKv("brain_model", "gemini-4-carbon-high")
    setKv("agy_conversation_id", "")
    const persistentSpawns: Array<{ opts: SpawnWorkerOpts; lines: string[]; killed: boolean }> = []
    const oneShotSpawns: SpawnWorkerOpts[] = []
    const stops: Array<{ sid: string; reply: string }> = []
    const activities: Array<{ sid: string; tool?: string }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: (sid, call) => { activities.push({ sid, tool: call?.tool }) },
      onStop: async (sid, reply) => { stops.push({ sid, reply }) },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        const rec = { opts, lines: [] as string[], killed: false }
        persistentSpawns.push(rec)
        // Warm daemon emits init immediately upon startup
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({ event: "init", conversation_id: "agy-warm-conv-1" }))
        })
        return {
          pid: 7171,
          writeLine(line: string) {
            rec.lines.push(line.trim())
            return true
          },
          closeInput() {},
          kill() { rec.killed = true },
        }
      },
      spawnWorker: (opts) => {
        oneShotSpawns.push(opts)
        return { pid: 8181, kill() {} }
      },
      log: () => {},
    })

    await runner.spawn(null)
    await Bun.sleep(5)

    // Turn 1: spawns the warm persistent daemon once and sends AGY_BOOT_PREFIX + prompt over stdin
    const r1 = await runner.deliver("first question")
    expect(r1.status).toBe(200)
    expect(await runner.agentStatus()).toBe("busy")
    expect(persistentSpawns).toHaveLength(1)
    expect(oneShotSpawns).toHaveLength(0)
    expect(persistentSpawns[0]!.opts.args).toContain("--input-format")
    expect(persistentSpawns[0]!.opts.args).toContain("stream-json")
    expect(persistentSpawns[0]!.opts.args).toContain("--settings")
    expect(persistentSpawns[0]!.opts.args).toContain(agyBrainSettings())
    expect(persistentSpawns[0]!.opts.env.MCP_TLS_DISABLE_SEND_EMAIL).toBe("1")
    expect(persistentSpawns[0]!.opts.env.COMPANION_HOOK_SECRET).toMatch(/^[0-9a-f]{64}$/)
    expect(persistentSpawns[0]!.lines).toHaveLength(1)
    const turn1Msg = JSON.parse(persistentSpawns[0]!.lines[0]!) as { event: string; message: { content: string } }
    expect(turn1Msg.event).toBe("user")
    expect(turn1Msg.message.content).toStartWith(AGY_BOOT_PREFIX)
    expect(turn1Msg.message.content).toEndWith("first question")

    await Bun.sleep(5)
    expect(getKv("agy_conversation_id")).toBe("agy-warm-conv-1")

    // Emit tool step and turn result on the warm daemon WITHOUT exiting
    persistentSpawns[0]!.opts.onStdoutLine(JSON.stringify({
      event: "step_update",
      conversation_id: "agy-warm-conv-1",
      step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "bin/thread" } } },
    }))
    persistentSpawns[0]!.opts.onStdoutLine(JSON.stringify({
      event: "result",
      result: { conversation_id: "agy-warm-conv-1", status: "SUCCESS", response: "first answer" },
    }))
    await Bun.sleep(5)
    expect(await runner.agentStatus()).toBe("idle")
    expect(stops).toEqual([{ sid: expect.any(String), reply: "first answer" }])
    expect(activities.some((a) => a.tool === "run_command")).toBe(true)

    // Turn 2: reuses the exact same warm persistent daemon (persistentSpawns still 1!) without AGY_BOOT_PREFIX
    const r2 = await runner.deliver("second question")
    expect(r2.status).toBe(200)
    expect(persistentSpawns).toHaveLength(1)
    expect(oneShotSpawns).toHaveLength(0)
    expect(persistentSpawns[0]!.lines).toHaveLength(2)
    const turn2Msg = JSON.parse(persistentSpawns[0]!.lines[1]!) as { event: string; message: { content: string } }
    expect(turn2Msg.message.content).toBe("second question")

    persistentSpawns[0]!.opts.onStdoutLine(JSON.stringify({
      event: "result",
      result: { conversation_id: "agy-warm-conv-1", status: "SUCCESS", response: "second answer" },
    }))
    await Bun.sleep(5)
    expect(stops).toHaveLength(2)
    expect(stops[1]!.reply).toBe("second answer")

    await runner.stopAgent()
    expect(persistentSpawns[0]!.killed).toBe(true)
    setKv("brain_model", "auto")
  })

  test("honors COMPANION_BRAIN_SANDBOX=0 kill-switch and missing bwrap fallback for headless Brain", async () => {
    setKv("brain_model", "gemini-4-carbon-high")
    setKv("agy_conversation_id", "")
    const disabledSpawns: SpawnWorkerOpts[] = []
    const fallbackSpawns: SpawnWorkerOpts[] = []

    const disabledRunner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
      env: { COMPANION_BRAIN_SANDBOX: "0" },
      which: () => "/usr/bin/bwrap",
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        disabledSpawns.push(opts)
        return { pid: 7373, writeLine: () => true, closeInput() {}, kill() {} }
      },
      log: () => {},
    })
    await disabledRunner.spawn(null)
    await disabledRunner.deliver("check kill switch")
    expect(disabledSpawns).toHaveLength(1)
    expect(disabledSpawns[0]!.cmd).not.toContain("bwrap")
    expect(disabledSpawns[0]!.cmd).not.toContain("sandbox-exec")
    await disabledRunner.stopAgent()

    const fallbackRunner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
      env: {},
      which: () => null,
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        fallbackSpawns.push(opts)
        return { pid: 7474, writeLine: () => true, closeInput() {}, kill() {} }
      },
      log: () => {},
    })
    await fallbackRunner.spawn(null)
    await fallbackRunner.deliver("check fallback")
    expect(fallbackSpawns).toHaveLength(1)
    expect(fallbackSpawns[0]!.cmd).not.toContain("bwrap")
    expect(fallbackSpawns[0]!.cmd).not.toContain("sandbox-exec")
    await fallbackRunner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("seamlessly falls back to one-shot agy --print --conversation when the warm daemon crashes mid-turn", async () => {
    setKv("brain_model", "gemini-4-carbon-high")
    setKv("agy_conversation_id", "agy-saved-conv-99")
    const persistentSpawns: SpawnWorkerOpts[] = []
    const oneShotSpawns: SpawnWorkerOpts[] = []
    const stops: Array<{ sid: string; reply: string }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async (sid, reply) => { stops.push({ sid, reply }) },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        persistentSpawns.push(opts)
        return {
          pid: 7272,
          writeLine() { return true },
          closeInput() {},
          kill() {},
        }
      },
      spawnWorker: (opts) => {
        oneShotSpawns.push(opts)
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({
            event: "result",
            result: { conversation_id: "agy-saved-conv-99", status: "SUCCESS", response: "recovered via fallback" },
          }))
          opts.onExit(0, null)
        })
        return { pid: 8282, kill() {} }
      },
      log: () => {},
    })

    await runner.spawn("resumed-brain-sid")
    const res = await runner.deliver("urgent question")
    expect(res.status).toBe(200)
    expect(persistentSpawns).toHaveLength(1)
    expect(persistentSpawns[0]!.args).toContain("--conversation")
    expect(persistentSpawns[0]!.args).toContain("agy-saved-conv-99")

    // Simulate warm daemon crashing mid-turn before emitting result
    persistentSpawns[0]!.onExit(1, null)
    await Bun.sleep(10)

    // Seamlessly fell back to one-shot agy --print with --conversation agy-saved-conv-99
    expect(oneShotSpawns).toHaveLength(1)
    expect(oneShotSpawns[0]!.args).toContain("--print=urgent question")
    expect(oneShotSpawns[0]!.args).toContain("--conversation")
    expect(oneShotSpawns[0]!.args).toContain("agy-saved-conv-99")
    expect(oneShotSpawns[0]!.args).toContain("--settings")
    expect(oneShotSpawns[0]!.args).toContain(agyBrainSettings())
    expect(stops).toEqual([{ sid: "resumed-brain-sid", reply: "recovered via fallback" }])
    expect(await runner.agentStatus()).toBe("idle")

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("streams live text deltas from agy step_update events and transcript PLANNER_RESPONSE steps with a stable draftTurnId across tool calls and fallback", async () => {
    const savedHome = process.env.HOME
    const tempHome = mkdtempSync(join(tmpdir(), "cc-agy-stream-home-"))
    process.env.HOME = tempHome
    try {
      setKv("brain_model", "gemini-4-carbon-low")
      setKv("agy_conversation_id", "")
      const convId = "agy-stream-conv-42"
      const transcriptDir = join(tempHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs")
      mkdirSync(transcriptDir, { recursive: true })
      writeFileSync(
        join(transcriptDir, "transcript.jsonl"),
        [
          JSON.stringify({ step_index: 1, type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", planner_response: { modified_response: "First block before tool." } }),
          JSON.stringify({ step_index: 3, type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", planner_response: { response: "Second block after tool." } }),
        ].join("\n") + "\n",
      )

      const deltas: Array<{ sid: string; draftTurnId: string; delta: string; text: string; blockIndex: number }> = []
      const stops: Array<{ sid: string; reply: string; draftTurnId?: string }> = []
      let persistentOpts: SpawnWorkerOpts | null = null

      const runner = createHeadlessBrainRunner({
        noteActivity: () => {},
        onTextDelta: (sid, ev) => { deltas.push({ sid, ...ev }) },
        onStop: async (sid, reply, draftTurnId) => { stops.push({ sid, reply, draftTurnId }) },
        spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
          persistentOpts = opts
          return {
            pid: 9191,
            writeLine() { return true },
            closeInput() {},
            kill() {},
          }
        },
        log: () => {},
      })

      await runner.spawn("stream-brain-sid")
      await runner.deliver("stream two blocks")

      // Step 1: agent_response step_update resolved from transcript.jsonl
      persistentOpts!.onStdoutLine(JSON.stringify({
        event: "step_update",
        conversation_id: convId,
        step_update: { step_index: 1, step_type: "agent_response", state: "DONE" },
      }))
      // Step 2: tool step_update in between
      persistentOpts!.onStdoutLine(JSON.stringify({
        event: "step_update",
        conversation_id: convId,
        step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "bin/thread --q test" } } },
      }))
      // Step 3: second agent_response step_update after the tool call
      persistentOpts!.onStdoutLine(JSON.stringify({
        event: "step_update",
        conversation_id: convId,
        step_update: { step_index: 3, step_type: "agent_response", state: "DONE" },
      }))
      // Result event completes the turn
      persistentOpts!.onStdoutLine(JSON.stringify({
        event: "result",
        result: { conversation_id: convId, status: "SUCCESS", response: "Second block after tool." },
      }))
      await Bun.sleep(5)

      expect(deltas).toHaveLength(2)
      const draftTurnId = deltas[0]!.draftTurnId
      expect(draftTurnId).toBeTruthy()
      expect(deltas[1]!.draftTurnId).toBe(draftTurnId)
      expect(deltas[0]!.blockIndex).toBe(0)
      expect(deltas[0]!.text).toBe("First block before tool.")
      expect(deltas[1]!.blockIndex).toBe(1)
      expect(deltas[1]!.text).toBe("First block before tool.\n\nSecond block after tool.")

      expect(stops).toEqual([{
        sid: expect.any(String),
        reply: "First block before tool.\n\nSecond block after tool.",
        draftTurnId,
      }])

      await runner.stopAgent()
      setKv("brain_model", "auto")
    } finally {
      if (savedHome === undefined) delete process.env.HOME
      else process.env.HOME = savedHome
    }
  })

  test("keeps prewarmed gemini-4-carbon-low daemon alive across Tier 1 and Tier 2 turns, escalates on Tier 3, and steps back down after Tier 3", async () => {
    setKv("brain_model", "auto")
    setKv("brain_model_explicit_effort", "")
    setKv("agy_conversation_id", "")
    const spawns: Array<{ model: string; opts: SpawnWorkerOpts; killed: boolean }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
      prewarm: true,
      env: {
        COMPANION_BRAIN_FAMILY: "gemini",
        ENABLE_DYNAMIC_SKILLS: "true",
        ENABLE_ADAPTIVE_ROUTING: "true",
      },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        const mIdx = opts.args.indexOf("--model")
        const model = mIdx >= 0 ? (opts.args[mIdx + 1] ?? "") : ""
        const rec = { model, opts, killed: false }
        spawns.push(rec)
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({ event: "init", conversation_id: "agy-tier-conv-1" }))
        })
        return {
          pid: 9300 + spawns.length,
          writeLine() {
            queueMicrotask(() => {
              opts.onStdoutLine(JSON.stringify({
                event: "result",
                result: { conversation_id: "agy-tier-conv-1", status: "SUCCESS", response: "ok" },
              }))
            })
            return true
          },
          closeInput() {},
          kill() { rec.killed = true },
        }
      },
      log: () => {},
    })

    await runner.spawn(null)
    await Bun.sleep(5)
    expect(spawns.map((s) => s.model)).toEqual(["gemini-4-carbon-low"])

    // Turn 1 (Tier 1): reuses prewarmed gemini-4-carbon-low
    await runner.deliver("hey, status?")
    await Bun.sleep(10)
    expect(spawns).toHaveLength(1)

    // Turn 2 (Tier 2 PR review): reuses warm gemini-4-carbon-low (zero cold-respawn penalty)
    await runner.deliver("Review PR #381 and diagnose why the failing CI check occurred.")
    await Bun.sleep(10)
    expect(spawns).toHaveLength(1)

    // Turn 3 (Tier 3 deep audit): escalates warm daemon to gemini-4-hydrogen-high
    await runner.deliver("Run a cross-repo security audit and race condition root-cause analysis across all services.")
    await Bun.sleep(10)
    expect(spawns.map((s) => s.model)).toEqual(["gemini-4-carbon-low", "gemini-4-hydrogen-high"])

    // Turn 4 (Tier 1 follow-up): steps back down to gemini-4-carbon-low so Brain never stays stuck on hydrogen-high
    await runner.deliver("got it, thanks")
    await Bun.sleep(10)
    expect(spawns.map((s) => s.model)).toEqual(["gemini-4-carbon-low", "gemini-4-hydrogen-high", "gemini-4-carbon-low"])

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("preserves queued [event <id>] lines in mixed outbox deliveries and purges phantom headless:agy:<id> duplicate Brain sessions", async () => {
    const { workerOwnsConvo } = await import("../lib/worker-session")
    setKv("brain_model", "Gemini 4 Carbon (High)")
    setKv("agy_conversation_id", "")
    const writtenLines: string[] = []

    // Seed a phantom headless:agy:<conv> session in BRAIN_DIR like pollAgyOnce creates
    recordSession({
      cwd: BRAIN_DIR,
      agent: "gemini",
      sessionId: "c3209b57-4711-47a8-97af-1aaea8e51cd2",
      herdrPane: "headless:agy:c3209b57-4711-47a8-97af-1aaea8e51cd2",
      title: "Antigravity Session",
      label: "Antigravity Session",
      agentStatus: "idle",
      pid: "9999",
    }, { sessionIdConfirmed: true })

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
      prewarm: true,
      env: {
        ENABLE_DYNAMIC_SKILLS: "true",
        ENABLE_CONTEXT_PRUNING: "true",
      },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({ event: "init", conversation_id: "c3209b57-4711-47a8-97af-1aaea8e51cd2" }))
        })
        return {
          pid: 9400,
          writeLine(line) {
            writtenLines.push(line)
            return true
          },
          closeInput() {},
          kill() {},
        }
      },
      log: () => {},
    })

    await runner.spawn(null)
    await Bun.sleep(5)

    // Phantom headless:agy:* session in BRAIN_DIR was purged and workerOwnsConvo claims BRAIN_DIR for headless:brain
    expect(listSessions().filter((s) => s.cwd === BRAIN_DIR && s.herdrPane?.startsWith("headless:agy:"))).toEqual([])
    expect(workerOwnsConvo("c3209b57-4711-47a8-97af-1aaea8e51cd2", BRAIN_DIR, listSessions())).toBe(true)

    // Deliver a mixed [event] + [turn] batch (e.g. after [event] preemption): [event] must NOT be stripped
    const res = await runner.deliver(
      "[event ev-1] PR ready [98b4a93e84df1fb01c583093e601c55c] tls-dashboard-v2 — https://github.com/jaubut/tls-dashboard-v2/pull/505\n[turn u-1] Any news?",
    )
    expect(res.status).toBe(200)
    expect(writtenLines).toHaveLength(1)
    expect(writtenLines[0]).toContain("[event ev-1] PR ready [98b4a93e84df1fb01c583093e601c55c]")
    expect(writtenLines[0]).toContain("[turn u-1] Any news?")

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("ignores retiring warm agy onExit/onStdoutLine on model switch, preserving active turn and watchdog", async () => {
    setKv("brain_model", "auto")
    setKv("brain_model_explicit_effort", "")
    setKv("agy_conversation_id", "")
    const spawns: Array<{ model: string; opts: SpawnWorkerOpts; killed: boolean }> = []
    const oneShotSpawns: SpawnWorkerOpts[] = []
    const stops: Array<{ sid: string; reply: string }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async (sid, reply) => { stops.push({ sid, reply }) },
      prewarm: true,
      turnWatchdogMs: 40,
      killGraceMs: 15,
      env: { COMPANION_BRAIN_FAMILY: "gemini", ENABLE_ADAPTIVE_ROUTING: "true" },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        const mIdx = opts.args.indexOf("--model")
        const rec = { model: mIdx >= 0 ? (opts.args[mIdx + 1] ?? "") : "", opts, killed: false }
        spawns.push(rec)
        queueMicrotask(() => opts.onStdoutLine(JSON.stringify({ event: "init", conversation_id: "agy-race-conv" })))
        return {
          pid: 9500 + spawns.length,
          writeLine: () => true,
          closeInput: () => {},
          kill: () => { rec.killed = true },
        }
      },
      spawnWorker: (opts) => {
        oneShotSpawns.push(opts)
        return { pid: 9600, kill: () => {} }
      },
      log: () => {},
    })

    await runner.spawn(null)
    await Bun.sleep(5)
    expect(spawns.map((s) => s.model)).toEqual(["gemini-4-carbon-low"])

    // Escalate to Tier 3 (gemini-4-hydrogen-high) and finish Turn 1
    await runner.deliver("Run a cross-repo security audit across all services.")
    expect(spawns).toHaveLength(2)
    spawns[0]!.opts.onExit(0, null)
    spawns[1]!.opts.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: "agy-race-conv", status: "SUCCESS", response: "audit done" } }))
    await Bun.sleep(5)
    expect(stops).toHaveLength(1)

    // Step back down to Tier 1 (gemini-4-carbon-low): retiring daemon (#1, carbon/hydrogen-high) exits and emits error mid-Turn-2
    await runner.deliver("status?")
    expect(spawns).toHaveLength(3)
    expect(spawns[1]!.killed).toBe(true)
    spawns[1]!.opts.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: "agy-race-conv", status: "ERROR", error: { message: "stale error" } } }))
    spawns[1]!.opts.onExit(0, null)
    await Bun.sleep(5)
    expect(oneShotSpawns).toHaveLength(0)

    // Active Turn 2 completes normally
    spawns[2]!.opts.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: "agy-race-conv", status: "SUCCESS", response: "tier1 answer" } }))
    await Bun.sleep(5)
    expect(stops.map((s) => s.reply)).toEqual(["audit done", "tier1 answer"])

    // Turn 3 escalates again; retiring Turn 2 daemon exits mid-Turn-3, which must NOT clear Turn 3's watchdog
    await runner.deliver("Run a cross-repo security audit and deadlock proof.")
    expect(spawns).toHaveLength(4)
    spawns[2]!.opts.onExit(0, null)
    await Bun.sleep(70)
    expect(oneShotSpawns).toHaveLength(0)
    expect(stops).toHaveLength(3)
    expect(await runner.agentStatus()).toBe("idle")

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("waits for retiring warm agy exit before spawning replacement on the same conversation", async () => {
    setKv("brain_model", "auto")
    setKv("brain_model_explicit_effort", "")
    setKv("agy_conversation_id", "")
    const spawns: Array<{ model: string; opts: SpawnWorkerOpts; exited: boolean }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async () => {},
      prewarm: true,
      retireWaitMs: 120,
      killGraceMs: 0,
      env: { COMPANION_BRAIN_FAMILY: "gemini", ENABLE_ADAPTIVE_ROUTING: "true" },
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        const mIdx = opts.args.indexOf("--model")
        const rec = { model: mIdx >= 0 ? (opts.args[mIdx + 1] ?? "") : "", opts, exited: false }
        spawns.push(rec)
        return {
          pid: 9700 + spawns.length,
          writeLine: () => true,
          closeInput: () => {},
          kill: () => {
            setTimeout(() => { rec.exited = true; opts.onExit(0, null) }, 25)
          },
        }
      },
      log: () => {},
    })

    await runner.spawn(null)
    expect(spawns).toHaveLength(1)

    const p = runner.deliver("Run a cross-repo security audit.")
    await Bun.sleep(5)
    // Still waiting on retiring daemon #0 to exit
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.exited).toBe(false)

    const res = await p
    expect(res.status).toBe(200)
    expect(spawns).toHaveLength(2)
    expect(spawns[0]!.exited).toBe(true)

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })

  test("aborts hung one-shot fallback via watchdog with SIGKILL escalation and allows next delivery", async () => {
    setKv("brain_model", "gemini-4-carbon-high")
    setKv("agy_conversation_id", "agy-hang-conv")
    const persistentSpawns: SpawnWorkerOpts[] = []
    const oneShotSigs: NodeJS.Signals[] = []
    let oneShotCount = 0
    const stops: Array<{ sid: string; reply: string }> = []

    const runner = createHeadlessBrainRunner({
      noteActivity: () => {},
      onStop: async (sid, reply) => { stops.push({ sid, reply }) },
      turnWatchdogMs: 30,
      killGraceMs: 20,
      spawnPersistentWorker: (opts): SpawnedPersistentWorkerHandle => {
        persistentSpawns.push(opts)
        return { pid: 9800 + persistentSpawns.length, writeLine: () => true, closeInput: () => {}, kill: () => {} }
      },
      spawnWorker: (opts) => {
        oneShotCount++
        const idx = oneShotCount
        if (idx === 2) {
          queueMicrotask(() => {
            opts.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: "agy-hang-conv", status: "SUCCESS", response: "recovered after watchdog" } }))
            opts.onExit(0, null)
          })
        }
        return {
          pid: 9900 + idx,
          kill: (sig) => { if (idx === 1) oneShotSigs.push(sig) },
        }
      },
      log: () => {},
    })

    await runner.spawn("hang-brain-sid")
    expect((await runner.deliver("first")).status).toBe(200)
    // Crash warm daemon to trigger hung one-shot fallback (#1)
    persistentSpawns[0]!.onExit(1, null)
    await Bun.sleep(75)

    expect(oneShotSigs).toEqual(["SIGTERM", "SIGKILL"])
    expect(stops).toEqual([{ sid: "hang-brain-sid", reply: "" }])
    expect(await runner.agentStatus()).toBe("idle")

    // Next delivery succeeds (200, not 409 busy); crash warm #2 to verify one-shot #2 runs cleanly
    const res2 = await runner.deliver("second")
    expect(res2.status).toBe(200)
    persistentSpawns[1]!.onExit(1, null)
    await Bun.sleep(15)
    expect(stops).toEqual([
      { sid: "hang-brain-sid", reply: "" },
      { sid: "hang-brain-sid", reply: "recovered after watchdog" },
    ])

    await runner.stopAgent()
    setKv("brain_model", "auto")
  })
})

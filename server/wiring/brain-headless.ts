import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { classifyPromptRoute, shouldSwitchWarmAgyModel } from "../lib/adaptive-routing"
import { buildBrainChildEnv, createSessionHookSecret, wrapBrainSandboxCommand } from "../lib/agent-sandbox"
import { getAuthToken } from "../lib/auth"
import { BRAIN_AGENT } from "../lib/brain"
import {
  type BrainEffortTier, type BrainFamily, brainFamilyForModel,
  getBrainModel, isBrainModelPinned, isLegacyClaudeBrainModel, resolveBrainEffortDefault, resolveBrainSessionModel,
} from "../lib/brain-model"
import { getKv, setKv } from "../lib/brain-store"
import {
  BrainTurnAccumulator, DEFAULT_BRAIN_KILL_GRACE_MS, DEFAULT_BRAIN_RETIRE_WAIT_MS,
  type SpawnedPersistentWorkerHandle, createExitSignal, createTurnWatchdog,
  defaultSpawnPersistentWorker, extractStreamToolCall, readAgyStepText,
  terminateWorkerHandle, waitWithCap,
} from "../lib/brain-stream"
import { type PreparedBrainTurn, type TurnMetricsTracker, prepareBrainTurn, startBrainTurnMetrics } from "../lib/brain-turn-harness"
import { commandCatalog } from "../lib/command-catalog"
import { getFeatureFlags } from "../lib/feature-flags"
import { extractLastAssistantMessage } from "../lib/last-assistant"
import { companionLog } from "../lib/log"
import type { TelemetrySink } from "../lib/orchestrator-telemetry"
import { transcriptPath } from "../lib/session-titles"
import { type Session, listSessions, recordSession, removeSessionByKey, setSessionModel } from "../lib/sessions"
import type { DynamicSkillRegistry } from "../lib/skill-retrieval"
import { type SpawnResult, ensureFolderTrusted } from "../lib/spawn-session"
import { type StreamJsonEvent, agyBin, agyBrainSettings, buildHeadlessGeminiArgs, buildHeadlessKimiArgs, buildPersistentGeminiArgs, formatGeminiStreamInput, kimiBin } from "../lib/worker-invocation"
import { purgePhantomBrainAgySessions } from "../lib/worker-session"
import { type SpawnWorkerOpts, type SpawnedWorkerHandle, buildHeadlessClaudeArgs, defaultSpawnWorker, parseStreamJsonLine } from "../lib/worker-supervisor"

export {
  type BrainEffortTier, type BrainFamily, type SpawnedPersistentWorkerHandle,
  brainFamilyForModel, defaultSpawnPersistentWorker, getBrainModel, isBrainModelPinned,
  resolveBrainEffortDefault, resolveBrainSessionModel,
}

/** The brain's cwd: its CLAUDE.md + .claude/settings.json (repo `brain/`, or COMPANION_BRAIN_DIR). */
export const BRAIN_DIR = process.env.COMPANION_BRAIN_DIR?.trim() || join(import.meta.dir, "..", "..", "brain")
export const HEADLESS_BRAIN_PANE = "headless:brain"
/** Runtime-injected --allowedTools for headless Brain CLI tools added without touching human-merge brain/.claude/settings.json. */
export const BRAIN_RUNTIME_ALLOWED_TOOLS = [
  "Bash(bin/ui:*)", "Bash(./bin/ui:*)",
  "Bash(bin/dispatch:*)", "Bash(./bin/dispatch:*)",
  "Bash(bin/load-skill:*)", "Bash(./bin/load-skill:*)",
] as const

export function buildBrainClaudeArgs(opts: { prompt: string; sessionId: string; resume: boolean; mode: string; model?: string; mcpConfig?: string }): string[] {
  return ["--allowedTools", ...BRAIN_RUNTIME_ALLOWED_TOOLS, ...buildHeadlessClaudeArgs(opts)]
}

/** The brain's --mcp-config (canvas-board-sync A1): only `board`, on loopback, mode 0600, no token inside. */
export function writeBrainMcpConfig(dir = join(homedir(), ".claude-companion"), port = Number(process.env.COMPANION_PORT) || 4245): string {
  const path = join(dir, "brain-mcp.json")
  const headersHelper = join(import.meta.dir, "..", "..", "scripts", "board-mcp-headers.sh")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, JSON.stringify({ mcpServers: { board: { type: "http", url: `http://127.0.0.1:${port}/api/mcp/board`, headersHelper } } }, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

/** Kimi reads project MCP config from .kimi-code/mcp.json; credentials stay in the child environment. */
export function writeBrainKimiMcpConfig(brainDir = BRAIN_DIR, home = homedir(), port = Number(process.env.COMPANION_PORT) || 4245): string {
  const path = join(brainDir, ".kimi-code", "mcp.json")
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    mcpServers: {
      board: { url: `http://127.0.0.1:${port}/api/mcp/board`, bearerTokenEnvVar: "COMPANION_AUTH_TOKEN" },
      tls: { command: join(home, ".bun", "bin", "bun"), args: [join(home, ".agents", "mcp-tls", "index.ts")] },
    },
  }, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

export const AGY_BOOT_PREFIX =
  "[System: Follow your loaded ./AGENTS.md and ./CLAUDE.md instructions strictly (already in context — do not re-read them with read_file). You are the read-only Brain: never edit or write files; use ./bin/* CLI tools and MCP servers. " +
  "A2UI v1.0 card rules: (1) Non-dictated outbound emails MUST be proposed with `./bin/ui email --to <addr> [--cc <csv>] [--account personal|hello] --subject \"<subj>\" --body \"<body>\" --why \"<why>\"` (tapping Send Email on the card sends directly via gmail.py with the toggled Cc list; use --dry-run only for demos). " +
  "(2) For PRs needing Jeremie's merge approval (prod-schema, human-merge-path, pr:needs-human, or review-quota holds), even an `[event] green PR ...` wake never justifies posting `./bin/ui pr` or calling the PR ready/\"clean to merge\" on green CI alone. First verify the latest automated reviewer verdicts (`pr:flow-round` + PR comments) on the current head SHA. If any reviewer posted `VERDICT: CHANGES` on head and pr-shepherd is not already fixing it (e.g. parked on `pr:needs-human`), verify and drive the fix loop until CI is green and all reviewers approve; if review rounds are still running, wait. Only once CI is green, GitHub reports `MERGEABLE`/`CLEAN`, and every reviewer verdict on head is `APPROVE`, post `./bin/ui pr --repo <owner/name> --pr <n> [--deploy-repo <name>] --reason \"<why>\"` for Jeremie's 1-tap Merge/Refresh card. If stuck past review/fix rounds or awaiting a human decision, surface only that blocker/question without framing the PR as ready to merge. " +
  "(3) NEVER call `schedule` or `sleep` (CI and worker completions wake you automatically via `[event]`). " +
  "(4) Delegate repo file grepping/archaeology to headless builders (`bin/worker dispatch`) — inspect only what is required to understand Jeremie's intent (e.g. Canvas screenshot) so Brain turns finish in 1 tool pass.]\n\n"

export interface BrainDeltaEvent {
  draftTurnId: string
  delta: string
  text: string
  blockIndex: number
}

export function createHeadlessBrainRunner(hooks: {
  noteActivity(sid: string, call?: { phase: "pre" | "post"; tool: string; input: Record<string, unknown>; toolUseId: string; thoughtSignature?: string }): void
  onTextDelta?(sid: string, ev: BrainDeltaEvent): void
  onStop(sid: string, reply: string, draftTurnId?: string): Promise<void>
  spawnWorker?: (opts: SpawnWorkerOpts) => SpawnedWorkerHandle
  spawnPersistentWorker?: (opts: SpawnWorkerOpts) => SpawnedPersistentWorkerHandle
  prewarm?: boolean
  killGraceMs?: number
  retireWaitMs?: number
  turnWatchdogMs?: number
  log?: (msg: string) => void
  telemetrySink?: TelemetrySink
  skillRegistry?: DynamicSkillRegistry
  env?: Record<string, string | undefined>
  which?: (bin: string) => string | null
  now?: () => number
}) {
  const spawnOneShot = hooks.spawnWorker ?? defaultSpawnWorker
  const spawnPersistent = hooks.spawnPersistentWorker ?? defaultSpawnPersistentWorker
  const log = hooks.log ?? companionLog
  const killGraceMs = hooks.killGraceMs ?? DEFAULT_BRAIN_KILL_GRACE_MS
  const retireWaitMs = hooks.retireWaitMs ?? (hooks.spawnPersistentWorker || hooks.spawnWorker ? 0 : DEFAULT_BRAIN_RETIRE_WAIT_MS)
  const resolveMaxTurnMs = (prepared: PreparedBrainTurn): number => {
    if (typeof hooks.turnWatchdogMs === "number") return hooks.turnWatchdogMs
    const env = hooks.env ?? process.env
    const base = Number(env.COMPANION_BRAIN_TURN_MAX_MS ?? process.env.COMPANION_BRAIN_TURN_MAX_MS ?? 300_000)
    return base > 0 && prepared.timeoutMs ? Math.max(base, prepared.timeoutMs) : base
  }
  interface WarmAgyEntry { handle: SpawnedPersistentWorkerHandle; model: string; retired: boolean; exitPromise: Promise<void>; markExited: () => void; cancelKill: (() => void) | null }
  interface OneShotState { acc: BrainTurnAccumulator; cancelled: boolean; exitPromise: Promise<void>; markExited: () => void; cancelKill: (() => void) | null }
  let currentSessionId = "", agyConversationId = "", kimiConversationId = "", agyBootPrefixSent = false
  const hookSecrets = createSessionHookSecret(BRAIN_AGENT)
  let sessionModel: string | null = null
  let sessionStarted = false, brainAlive = false, delivering = false, turnInFlight = false
  let activeHandle: SpawnedWorkerHandle | null = null, activeOneShot: OneShotState | null = null
  let activePid: number | null = null, interruptGen = 0, lastTurnReply = "", mcpConfig = ""
  const sessionInjectedSkills = new Set<string>()
  let warmAgy: WarmAgyEntry | null = null, retiringAgyExit: Promise<void> | null = null
  let activeWarmTurn: { prompt: string; turnModel: string; prepared: PreparedBrainTurn; metrics: TurnMetricsTracker; acc: BrainTurnAccumulator; settled: boolean; cancelReason: "interrupt" | "stop" | null } | null = null

  function emitTurnText(acc: BrainTurnAccumulator, rawText: string, isDelta = false): void {
    const pushed = acc.pushText(rawText, isDelta)
    lastTurnReply = acc.currentText()
    sessionStarted = true
    if (pushed) hooks.onTextDelta?.(currentSessionId, { draftTurnId: acc.draftTurnId, delta: pushed.delta, text: pushed.text, blockIndex: pushed.blockIndex })
  }

  function ingestStreamEvent(line: string, ev: StreamJsonEvent, family: BrainFamily, acc: BrainTurnAccumulator): void {
    const chunk = ev.textDelta ?? ev.assistantText ?? (
      family === "gemini" && ev.stepType === "agent_response" && typeof ev.stepIndex === "number"
        ? readAgyStepText(agyConversationId, ev.stepIndex)
        : null
    )
    if (chunk) emitTurnText(acc, chunk, !!ev.textDelta)
    if (ev.resultText && !ev.isError) {
      lastTurnReply = acc.finalReply(ev.resultText)
      sessionStarted = true
    }
    if (ev.step) {
      acc.noteTool()
      hooks.noteActivity(currentSessionId, extractStreamToolCall(line))
    }
  }

  function purgeStaleBrainSessions(): void {
    purgePhantomBrainAgySessions(BRAIN_DIR, currentSessionId, agyConversationId)
    for (const s of listSessions()) {
      if (s.taskId === BRAIN_AGENT || s.herdrPane === HEADLESS_BRAIN_PANE) removeSessionByKey(s.key)
    }
  }

  function effectivePid(): number {
    if (activePid && activePid > 1) return activePid
    if (warmAgy && warmAgy.handle.pid > 1) return warmAgy.handle.pid
    return process.pid
  }

  const isBusy = (): boolean => turnInFlight || activeHandle !== null || delivering

  function syncSession(activeTurnModel?: string): Session | null {
    if (!brainAlive || !currentSessionId) return null
    const model = activeTurnModel || sessionModel || resolveBrainSessionModel(getBrainModel(hooks.env), hooks.env)
    const family = brainFamilyForModel(model)
    const s = recordSession({
      cwd: BRAIN_DIR,
      agent: family,
      sessionId: currentSessionId,
      label: "brain",
      title: "Brain",
      taskId: BRAIN_AGENT,
      herdrPane: HEADLESS_BRAIN_PANE,
      herdrAgent: BRAIN_AGENT,
      agentStatus: isBusy() ? "busy" : "idle",
      pid: String(effectivePid()),
      model,
    }, { sessionIdConfirmed: true })
    if (s) setSessionModel(s.key, model)
    return s
  }

  const warmWatchdog = createTurnWatchdog()
  const oneShotWatchdog = createTurnWatchdog()

  function stopWarmAgy(reason: "interrupt" | "stop" = "stop", keepTurnInFlight = false): void {
    warmWatchdog.clear()
    if (activeWarmTurn && !activeWarmTurn.settled) {
      activeWarmTurn.cancelReason = reason
      activeWarmTurn.settled = true
    }
    activeWarmTurn = null
    if (!activeHandle && !keepTurnInFlight) turnInFlight = false
    const w = warmAgy; warmAgy = null
    if (!activeHandle) activePid = null
    if (w) {
      w.retired = true
      retiringAgyExit = w.exitPromise
      w.cancelKill = terminateWorkerHandle(w.handle, killGraceMs)
    }
  }

  function terminateOneShot(): void {
    oneShotWatchdog.clear()
    const oneShot = activeOneShot
    if (oneShot) { oneShot.cancelled = true; activeOneShot = null }
    const h = activeHandle
    activeHandle = null; activePid = null; turnInFlight = false; delivering = false
    if (h) {
      if (oneShot) { retiringAgyExit = oneShot.exitPromise; oneShot.cancelKill = terminateWorkerHandle(h, killGraceMs) }
      else terminateWorkerHandle(h, killGraceMs)
    }
  }

  function newMetrics(sid: string, turnModel: string, prepared: PreparedBrainTurn): TurnMetricsTracker {
    return startBrainTurnMetrics({
      sessionId: sid, routeTier: prepared.routeTier, modelId: turnModel, thinkingLevel: prepared.thinkingLevel,
      injectedSkillCount: prepared.injectedSkillCount, estimatedPromptTokens: prepared.estimatedPromptTokens, now: hooks.now,
    })
  }

  function startOneShotTurn(prompt: string, turnModel: string, family: BrainFamily, prepared: PreparedBrainTurn, acc = new BrainTurnAccumulator()): Response {
    let tempPromptDir: string | null = null
    const cleanupPromptDir = (): void => {
      if (!tempPromptDir) return
      const dir = tempPromptDir; tempPromptDir = null
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
    const rawCmd = family === "kimi" ? kimiBin() : agyBin()
    const rawArgs = family === "kimi"
      ? buildHeadlessKimiArgs({ prompt, sessionId: kimiConversationId, resume: !!kimiConversationId, mode: "auto", model: turnModel, agentFile: join(BRAIN_DIR, "kimi-agent.md"), onTempDir: (d) => { tempPromptDir = d } })
      : buildHeadlessGeminiArgs({ prompt, sessionId: agyConversationId, resume: !!agyConversationId, mode: "auto", model: turnModel, settings: agyBrainSettings(), onTempDir: (d) => { tempPromptDir = d } })
    const { cmd, args } = wrapBrainSandboxCommand(rawCmd, rawArgs, { brainDir: BRAIN_DIR, env: hooks.env ?? process.env, which: hooks.which })
    acc.resetBlocks()
    lastTurnReply = ""
    turnInFlight = true
    const { exitPromise, markExited } = createExitSignal()
    const oneShotState: OneShotState = { acc, cancelled: false, exitPromise, markExited, cancelKill: null }
    activeOneShot = oneShotState
    const metrics = newMetrics(currentSessionId, turnModel, prepared)
    let settled = false, resultReply = ""
    try {
      const env = buildBrainChildEnv({ taskId: BRAIN_AGENT, family, hookSecret: hookSecrets.current(), authToken: family === "kimi" ? getAuthToken() : undefined })
      const handle = spawnOneShot({
        cmd,
        args,
        cwd: BRAIN_DIR,
        env,
        onStdoutLine(line) {
          commandCatalog.noteLine(BRAIN_DIR, line)
          if (settled || oneShotState.cancelled) return
          metrics.noteStreamLine(line)
          const ev = parseStreamJsonLine(line)
          if (!ev) return
          if (ev.sessionId) {
            if (family === "gemini") { agyConversationId = ev.sessionId; setKv("agy_conversation_id", ev.sessionId) }
            else if (family === "kimi") { kimiConversationId = ev.sessionId; setKv("kimi_conversation_id", ev.sessionId) }
            else currentSessionId = ev.sessionId
            purgePhantomBrainAgySessions(BRAIN_DIR, currentSessionId, agyConversationId)
            sessionStarted = true
          }
          if (ev.resultText) resultReply = ev.resultText
          ingestStreamEvent(line, ev, family, acc)
        },
        onStderrLine() {
          if (!settled && !oneShotState.cancelled) hooks.noteActivity(currentSessionId)
        },
        onExit(code, sig) {
          oneShotWatchdog.clear()
          oneShotState.cancelKill?.(); oneShotState.cancelKill = null
          oneShotState.markExited()
          if (retiringAgyExit === oneShotState.exitPromise) retiringAgyExit = null
          cleanupPromptDir()
          if (settled) return
          settled = true; delivering = false; turnInFlight = false; activeHandle = null
          if (activeOneShot === oneShotState) activeOneShot = null
          activePid = null
          if (oneShotState.cancelled) { syncSession(); return }
          if (code === 0 && !sig) sessionStarted = true
          syncSession()
          const sid = currentSessionId, captured = acc.finalReply(resultReply || lastTurnReply)
          void metrics.finish({ isError: code !== 0 || !!sig, telemetrySink: hooks.telemetrySink }).catch(() => undefined)
          void (captured ? Promise.resolve(captured) : extractLastAssistantMessage(transcriptPath(BRAIN_DIR, sid)).catch(() => ""))
            .then((reply) => hooks.onStop(sid, reply, acc.draftTurnId))
        },
      })
      delivering = false
      if (!settled) {
        activeHandle = handle
        activePid = handle.pid > 1 ? handle.pid : null
        syncSession(turnModel)
        const maxTurnMs = resolveMaxTurnMs(prepared), sid = currentSessionId
        oneShotWatchdog.arm(maxTurnMs, () => {
          if (settled || oneShotState.cancelled) return
          log(`[brain] one-shot ${family} turn exceeded ${maxTurnMs}ms watchdog — aborting stuck turn`)
          settled = true; oneShotState.cancelled = true; delivering = false; turnInFlight = false
          if (activeHandle === handle) activeHandle = null
          if (activeOneShot === oneShotState) activeOneShot = null
          activePid = null
          retiringAgyExit = oneShotState.exitPromise
          oneShotState.cancelKill = terminateWorkerHandle(handle, killGraceMs)
          cleanupPromptDir(); syncSession()
          void metrics.finish({ isError: true, telemetrySink: hooks.telemetrySink }).catch(() => undefined)
          void hooks.onStop(sid, acc.finalReply(resultReply || lastTurnReply) || "", acc.draftTurnId)
        })
      }
      return Response.json({ ok: true })
    } catch (err) {
      oneShotWatchdog.clear()
      oneShotState.markExited()
      cleanupPromptDir()
      settled = true; delivering = false; turnInFlight = false; activeHandle = null
      if (activeOneShot === oneShotState) activeOneShot = null
      activePid = null
      syncSession()
      return Response.json({ ok: false, error: (err as Error)?.message ?? String(err) }, { status: 500 })
    }
  }

  async function ensureWarmAgy(turnModel: string): Promise<SpawnedPersistentWorkerHandle | null> {
    if (warmAgy && warmAgy.model === turnModel && !warmAgy.retired) return warmAgy.handle
    if (warmAgy) stopWarmAgy("stop")
    await waitWithCap(retiringAgyExit, retireWaitMs)
    if (!brainAlive) return null
    if (warmAgy && warmAgy.model === turnModel && !warmAgy.retired) return warmAgy.handle
    if (warmAgy) stopWarmAgy("stop")
    const rawArgs = buildPersistentGeminiArgs({ sessionId: agyConversationId, resume: !!agyConversationId, mode: "auto", model: turnModel, settings: agyBrainSettings() })
    const { cmd, args } = wrapBrainSandboxCommand(agyBin(), rawArgs, { brainDir: BRAIN_DIR, env: hooks.env ?? process.env, which: hooks.which })
    try {
      const { exitPromise, markExited } = createExitSignal()
      const entry: WarmAgyEntry = {
        handle: null as unknown as SpawnedPersistentWorkerHandle,
        model: turnModel, retired: false, exitPromise, markExited, cancelKill: null,
      }
      const handle = spawnPersistent({
        cmd,
        args,
        cwd: BRAIN_DIR,
        env: buildBrainChildEnv({ taskId: BRAIN_AGENT, family: "gemini", hookSecret: hookSecrets.current() }),
        onStdoutLine(line) {
          commandCatalog.noteLine(BRAIN_DIR, line)
          if (entry.retired || (warmAgy && warmAgy !== entry)) return
          const ev = parseStreamJsonLine(line)
          if (!ev) return
          if (ev.sessionId) {
            agyConversationId = ev.sessionId
            purgePhantomBrainAgySessions(BRAIN_DIR, currentSessionId, agyConversationId)
            setKv("agy_conversation_id", ev.sessionId)
          }
          const turn = activeWarmTurn
          if (!turn || turn.settled) return
          turn.metrics.noteStreamLine(line)
          if (ev.sessionId) sessionStarted = true
          ingestStreamEvent(line, ev, "gemini", turn.acc)
          if (ev.done) {
            warmWatchdog.clear()
            turn.settled = true
            activeWarmTurn = null
            if (ev.isError && !lastTurnReply) {
              log(`[brain] warm agy turn error (${ev.resultText || "unknown"}), falling back to agy --print`)
              const turnSid = currentSessionId, myGen = interruptGen
              stopWarmAgy("stop", true)
              if (retireWaitMs > 0) {
                void waitWithCap(retiringAgyExit, retireWaitMs).then(() => {
                  if (!brainAlive || currentSessionId !== turnSid || interruptGen !== myGen) {
                    delivering = false; turnInFlight = false; syncSession(); return
                  }
                  startOneShotTurn(turn.prompt, turn.turnModel, "gemini", turn.prepared, turn.acc)
                })
              } else {
                startOneShotTurn(turn.prompt, turn.turnModel, "gemini", turn.prepared, turn.acc)
              }
              return
            }
            delivering = false; turnInFlight = false; sessionStarted = true
            syncSession(turn.turnModel)
            const sid = currentSessionId, captured = turn.acc.finalReply((!ev.isError ? ev.resultText : undefined) || lastTurnReply)
            void turn.metrics.finish({ isError: !!ev.isError, telemetrySink: hooks.telemetrySink }).catch(() => undefined)
            void (captured ? Promise.resolve(captured) : extractLastAssistantMessage(transcriptPath(BRAIN_DIR, sid)).catch(() => ""))
              .then((reply) => hooks.onStop(sid, reply, turn.acc.draftTurnId))
          }
        },
        onStderrLine() {
          if (entry.retired || (warmAgy && warmAgy !== entry)) return
          if (activeWarmTurn && !activeWarmTurn.settled) hooks.noteActivity(currentSessionId)
        },
        onExit(code, sig) {
          entry.cancelKill?.(); entry.cancelKill = null
          entry.markExited()
          if (retiringAgyExit === entry.exitPromise) retiringAgyExit = null
          if (entry.retired || warmAgy !== entry) return
          warmWatchdog.clear()
          warmAgy = null
          if (!activeHandle) activePid = null
          const turn = activeWarmTurn
          if (!turn || turn.settled) { syncSession(); return }
          turn.settled = true
          activeWarmTurn = null
          if (turn.cancelReason || !brainAlive) {
            delivering = false; turnInFlight = false; syncSession(); return
          }
          log(`[brain] warm agy exited mid-turn (code=${code ?? "null"} sig=${sig ?? "none"}), falling back to agy --print`)
          startOneShotTurn(turn.prompt, turn.turnModel, "gemini", turn.prepared, turn.acc)
        },
      })
      entry.handle = handle
      warmAgy = entry
      if (!activeHandle) activePid = handle.pid > 1 ? handle.pid : null
      syncSession(turnModel)
      return handle
    } catch (err) {
      log(`[brain] failed to start warm agy daemon (${(err as Error)?.message ?? String(err)}), will use agy --print fallback`)
      warmAgy = null
      return null
    }
  }

  return {
    syncSession,
    setModel(model: string): void {
      const m = model.trim()
      if (!m) return
      const prevModel = sessionModel
      const prevFamily = sessionModel ? brainFamilyForModel(sessionModel) : null
      const isAutoOrLegacy = isLegacyClaudeBrainModel(m)
      const nextModel = resolveBrainSessionModel(m, hooks.env)
      const nextFamily = brainFamilyForModel(nextModel)
      setKv("brain_model", isAutoOrLegacy ? "auto" : nextModel)
      setKv("brain_model_explicit_pin", isAutoOrLegacy ? "" : "1")
      setKv("brain_model_explicit_effort", !isAutoOrLegacy && /(?:-x?high|\(x?high\))$/i.test(nextModel) ? "1" : "")
      setKv("brain_model_explicit_argon", !isAutoOrLegacy && /argon/i.test(nextModel) ? "1" : "")
      sessionModel = nextModel
      if (prevModel && prevModel !== nextModel && !isBusy()) stopWarmAgy("stop")
      if (prevFamily && prevFamily !== nextFamily) {
        stopWarmAgy("stop")
        agyConversationId = ""; kimiConversationId = ""; agyBootPrefixSent = false
        sessionInjectedSkills.clear()
        setKv("agy_conversation_id", "")
        setKv("kimi_conversation_id", "")
        sessionStarted = false
      }
      syncSession(sessionModel)
    },
    async alive(): Promise<boolean> {
      if (brainAlive && currentSessionId) { syncSession(); return true }
      return false
    },
    async agentPane(): Promise<string> {
      return brainAlive ? HEADLESS_BRAIN_PANE : ""
    },
    async spawn(resume: string | null): Promise<SpawnResult> {
      interruptGen++
      stopWarmAgy("stop")
      hookSecrets.release()
      ensureFolderTrusted(BRAIN_DIR)
      mcpConfig = writeBrainMcpConfig()
      sessionModel = resolveBrainSessionModel(getBrainModel(hooks.env), hooks.env)
      const family = brainFamilyForModel(sessionModel)
      const savedAgyConv = resume ? (getKv("agy_conversation_id") || "").trim() : ""
      const savedKimiConv = resume ? (getKv("kimi_conversation_id") || "").trim() : ""
      const hasResumeTranscript = family === "kimi" ? !!savedKimiConv : !!savedAgyConv
      sessionInjectedSkills.clear()
      if (!hasResumeTranscript) {
        purgeStaleBrainSessions()
        agyConversationId = ""; kimiConversationId = ""; agyBootPrefixSent = false
        setKv("agy_conversation_id", "")
        setKv("kimi_conversation_id", "")
      } else if (family === "gemini") {
        agyConversationId = savedAgyConv
        agyBootPrefixSent = true
      } else if (family === "kimi") {
        kimiConversationId = savedKimiConv
      }
      if (family === "kimi") writeBrainKimiMcpConfig()
      currentSessionId = hasResumeTranscript && resume ? resume : randomUUID()
      hookSecrets.rotate(currentSessionId)
      sessionStarted = hasResumeTranscript
      brainAlive = true
      lastTurnReply = ""
      if (family === "gemini" && (hooks.prewarm ?? process.env.NODE_ENV !== "test")) {
        const explicitPin = isBrainModelPinned() || getKv("brain_model_explicit_effort") === "1" || getKv("brain_model_explicit_argon") === "1"
        const prewarmModel = getFeatureFlags(hooks.env).ENABLE_ADAPTIVE_ROUTING && !explicitPin
          ? classifyPromptRoute("", { env: hooks.env }).cliModelFlag
          : sessionModel
        await ensureWarmAgy(prewarmModel)
      }
      syncSession(sessionModel)
      return { ok: true, herdrPane: HEADLESS_BRAIN_PANE, sessionName: BRAIN_AGENT }
    },
    async stopAgent(): Promise<void> {
      brainAlive = false; interruptGen++
      stopWarmAgy("stop"); terminateOneShot()
      hookSecrets.release()
    },
    async interrupt(): Promise<void> {
      interruptGen++
      stopWarmAgy("interrupt"); terminateOneShot()
      syncSession()
    },
    agentStatus(): Promise<string> {
      return Promise.resolve(isBusy() ? "busy" : "idle")
    },
    async lastReply(s: Session): Promise<string> {
      if (lastTurnReply) return lastTurnReply
      return extractLastAssistantMessage(transcriptPath(s.cwd, s.sessionId))
    },
    async deliver(text: string): Promise<Response> {
      if (!brainAlive || !currentSessionId) return Response.json({ ok: false, error: "brain_not_running" }, { status: 503 })
      if (isBusy()) return Response.json({ ok: false, error: "busy" }, { status: 409 })
      delivering = true
      const turnSid = currentSessionId
      const turnModel = sessionModel ?? resolveBrainSessionModel(getBrainModel(hooks.env), hooks.env)
      sessionModel = turnModel
      const family = brainFamilyForModel(turnModel)
      if (!brainAlive || currentSessionId !== turnSid) {
        delivering = false
        return Response.json({ ok: false, error: "brain_not_running" }, { status: 503 })
      }
      const bootSent = family === "gemini" ? agyBootPrefixSent : sessionStarted
      const prepared = prepareBrainTurn({
        userText: text,
        family,
        bootPrefixSent: bootSent,
        legacyAgyBootPrefix: AGY_BOOT_PREFIX,
        brainDir: BRAIN_DIR,
        sessionId: turnSid,
        alreadyInjectedSkillIds: sessionInjectedSkills,
        registry: hooks.skillRegistry,
        env: hooks.env,
      })
      for (const sid of prepared.newlyInjectedSkillIds) sessionInjectedSkills.add(sid)
      const explicitPin = isBrainModelPinned() || getKv("brain_model_explicit_effort") === "1" || getKv("brain_model_explicit_argon") === "1"
      const routedModel = family === "gemini" && prepared.routedModelId && !explicitPin ? prepared.routedModelId : turnModel
      const effectiveModel = family === "gemini" && warmAgy && !explicitPin
        && !shouldSwitchWarmAgyModel(warmAgy.model, routedModel, prepared.routeTier, hooks.env)
        ? warmAgy.model
        : routedModel
      if (family === "gemini") {
        const prompt = prepared.promptToSend, myGen = interruptGen
        const acc = new BrainTurnAccumulator()
        const warmHandle = await ensureWarmAgy(effectiveModel)
        if (!brainAlive || currentSessionId !== turnSid || interruptGen !== myGen) {
          delivering = false
          return Response.json({ ok: false, error: brainAlive ? "interrupted" : "brain_not_running" }, { status: brainAlive ? 409 : 503 })
        }
        agyBootPrefixSent = true
        lastTurnReply = ""
        if (warmHandle) {
          turnInFlight = true
          activeWarmTurn = {
            prompt, turnModel: effectiveModel, prepared,
            metrics: newMetrics(turnSid, effectiveModel, prepared),
            acc, settled: false, cancelReason: null,
          }
          if (warmHandle.writeLine(formatGeminiStreamInput(prompt))) {
            const maxTurnMs = resolveMaxTurnMs(prepared)
            const watchedTurn = activeWarmTurn
            warmWatchdog.arm(maxTurnMs, () => {
              if (!activeWarmTurn || activeWarmTurn !== watchedTurn || activeWarmTurn.settled) return
              log(`[brain] warm agy turn exceeded ${maxTurnMs}ms watchdog — aborting stuck turn`)
              const captured = watchedTurn.acc.finalReply(lastTurnReply)
              void watchedTurn.metrics.finish({ isError: true, telemetrySink: hooks.telemetrySink }).catch(() => undefined)
              stopWarmAgy("interrupt")
              turnInFlight = false; delivering = false; syncSession()
              void hooks.onStop(turnSid, captured || "", watchedTurn.acc.draftTurnId)
            })
            delivering = false
            activePid = warmHandle.pid > 1 ? warmHandle.pid : null
            syncSession(effectiveModel)
            return Response.json({ ok: true })
          }
          log("[brain] warm agy stdin write failed, falling back to agy --print")
          stopWarmAgy("stop")
        }
        return startOneShotTurn(prompt, effectiveModel, "gemini", prepared, acc)
      }
      return startOneShotTurn(prepared.promptToSend, effectiveModel, family, prepared)
    },
  }
}

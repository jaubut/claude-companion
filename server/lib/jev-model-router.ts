import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isBrainModelPinned } from "./brain-model"
import { type JevOpts, type JevOutcome, type JevQuestion, systemOne } from "./jev"
import { DEFAULT_GEMINI_BRAIN_MODEL, type WorkerFamily, resolveWorkerFamily } from "./worker-invocation"

export interface KimiSkipOptions {
  kimiSkipped?: boolean
  env?: Record<string, string | undefined>
  homeDir?: string
}

function isTruthySkipFlag(raw: string | undefined): boolean {
  const norm = raw?.trim().toLowerCase()
  return norm === "1" || norm === "true" || norm === "yes"
}

function isKimiModel(model: string | null | undefined): boolean {
  const norm = model?.trim().toLowerCase() ?? ""
  if (!norm) return false
  return norm === "kimi" || resolveWorkerFamily({ model: norm }) === "kimi"
}

/** Dynamically checks whether Kimi routing is skipped via env vars or `~/.agents/state/kimi-skip` / `~/.claude/state/kimi-skip`. */
export function isKimiSkipped(
  env: Record<string, string | undefined> = process.env,
  homeDir?: string,
): boolean {
  if (isTruthySkipFlag(env.SKIP_KIMI) || isTruthySkipFlag(env.COMPANION_SKIP_KIMI)) {
    return true
  }
  const resolvedHome =
    homeDir !== undefined
      ? homeDir
      : env !== process.env && env.HOME
        ? env.HOME
        : process.env.NODE_ENV === "test"
          ? null
          : homedir()
  if (!resolvedHome) return false
  return (
    existsSync(join(resolvedHome, ".agents", "state", "kimi-skip")) ||
    existsSync(join(resolvedHome, ".claude", "state", "kimi-skip"))
  )
}

function resolveKimiSkipped(opts?: KimiSkipOptions): boolean {
  if (opts?.kimiSkipped !== undefined) return opts.kimiSkipped
  if (opts?.env !== undefined || opts?.homeDir !== undefined) {
    return isKimiSkipped(opts.env, opts.homeDir)
  }
  if (process.env.NODE_ENV === "test") return false
  return isKimiSkipped()
}

type WorkerTier = "low" | "standard" | "high"

const TIER_MODELS: Record<WorkerTier, Record<WorkerFamily, string>> = {
  low: { gemini: "gemini-4-hydrogen-low", kimi: "kimi-code/kimi-for-coding", claude: "claude-sonnet-5-5", codex: "" },
  standard: { gemini: "gemini-4-carbon-high", kimi: "kimi-code/k3.1-pro-highspeed", claude: "claude-sonnet-5-5", codex: "" },
  high: { gemini: "gemini-4-neon-high", kimi: "kimi-code/k3.1-pro", claude: "claude-opus-5-5", codex: "" },
}

// Jev (TypeSafe System One) task-based model router for Companion orchestration:
// - Judgments from Jev (atomic Choice + Noul questions on task state)
// - Decisions in code (deterministic truth table mapping judgments -> model id)
// - Never throws and never blocks dispatch on network/key failure (falls back in <= 1.2s).

export const JEV_ROUTER_TIMEOUT_MS = 1_200

export type WorkerScope = "single_spot" | "focused_feature" | "cross_module"

export interface WorkerModelInput {
  repo: string
  title: string
  prompt: string
  turnCount?: number
  explicitModel?: string | null
  existingModel?: string | null
  family?: WorkerFamily
  allowFamilyChange?: boolean
  /** The reason the task's previous turn was routed with: a security or money task keeps the high tier on its follow-ups. */
  priorReason?: string | null
}

/** Turn-1 reasons whose follow-up turns never drop below the high tier. */
const HIGH_TIER_FLOOR_REASONS = new Set(["security_or_auth", "money_or_data_integrity"])

export interface WorkerModelDecision {
  model: string
  family: WorkerFamily
  reason:
    | "explicit"
    | "retry_escalation"
    | "security_or_auth"
    | "money_or_data_integrity"
    | "spec_explicit"
    | "followup_default"
    | "cross_module"
    | "focused_feature"
    | "single_spot"
    | "fallback"
  source: "jev" | "code"
  jevMs: number
  judgments?: {
    scope: WorkerScope | null
    scopeProb: number
    securityOrAuth: number | null
    moneyOrData: number | null
    specExplicit: number | null
  }
}

function workerDecision(
  input: WorkerModelInput,
  tier: WorkerTier,
  reason: WorkerModelDecision["reason"],
  source: WorkerModelDecision["source"],
  jevMs: number,
  preferredFamily: WorkerFamily = "gemini",
  judgments?: WorkerModelDecision["judgments"],
  kimiSkipped = false,
): WorkerModelDecision {
  const rawFamily = input.allowFamilyChange === false ? (input.family ?? preferredFamily) : preferredFamily
  const family: WorkerFamily = kimiSkipped && rawFamily === "kimi" ? "gemini" : rawFamily
  return { model: TIER_MODELS[tier][family], family, reason, source, jevMs, ...(judgments ? { judgments } : {}) }
}

export const WORKER_SCOPE_CRITERIA: Record<WorkerScope, string> = {
  single_spot:
    "Edits one file or a few lines where the exact change is already spelled out: updating text, copy, a label, a CSS style, " +
    "a constant, a config value, or a small isolated helper.",
  focused_feature:
    "Implements or fixes one feature, API route, UI component, or test file within a single module where the target files and " +
    "expected behavior are clear.",
  cross_module:
    "Changes three or more files across different modules or packages, redesigns an architecture or concurrency/state machine, " +
    "debugs an unlocalized root cause, or coordinates client and server contracts.",
}

export const WORKER_QUESTIONS: Record<string, JevQuestion> = {
  scope: {
    type: "choice",
    instructions: "How broad is the coding task described in `brief` for repository `repo`?",
    criteria: { ...WORKER_SCOPE_CRITERIA },
  },
  security_or_auth: {
    type: "noul",
    instructions:
      "Does the coding task in `brief` modify authentication, authorization, permissions, process sandboxing, secret handling, or cryptographic verification?",
    criteria: {
      true: "The task changes login, bearer tokens, permission checks, sandbox rules, secret storage, or security gates.",
      false: "The task is regular UI, business logic, orchestration wiring, or tests that do not alter security or permissions.",
    },
  },
  money_or_data_integrity: {
    type: "noul",
    instructions:
      "Does the coding task in `brief` modify billing, payments, invoices, tax calculations, accounting ledgers, or destructive database schema migrations?",
    criteria: {
      true: "The task touches Stripe, invoices, pricing, tax math, ledger rows, or alters/drops database tables.",
      false: "The task does not compute money or run destructive schema migrations.",
    },
  },
  spec_explicit: {
    type: "noul",
    instructions:
      "Does `brief` already collapse architectural ambiguity by naming exact target file paths, the concrete behavior or interfaces to implement, and verification steps?",
    criteria: {
      true: "The brief lists the exact files to change, the concrete behavior or interfaces to build, and how to verify it, so a worker only has to execute.",
      false: "The brief asks for open-ended root-cause investigation, architecture design from scratch, or fuzzy cross-package exploration.",
    },
  },
}

export function workerRouterState(input: WorkerModelInput): Record<string, unknown> {
  return {
    repo: input.repo,
    title: input.title.slice(0, 240),
    brief: input.prompt.slice(0, 3_000),
  }
}

const isWorkerScope = (s: string): s is WorkerScope =>
  s === "single_spot" || s === "focused_feature" || s === "cross_module"

/** Turn count at which repeated worker retries enter the high tier. */
export const WORKER_RETRY_ESCALATION_TURN = 4
/** A sufficiently explicit cross-module brief stays below the high tier. */
export const SPEC_EXPLICIT_MIN = 0.7
/** Confidence required before cross-module scope alone enters the high tier. */
export const CROSS_MODULE_HIGH_MIN_PROB = 0.75

/** Deterministic truth table mapping Jev's judgments to a builder family and tier. */
export function pickWorkerModelFromOutcome(
  out: JevOutcome,
  input: WorkerModelInput,
  opts: KimiSkipOptions = {},
): WorkerModelDecision {
  const explicit = input.explicitModel?.trim()
  if (explicit && explicit.toLowerCase() !== "auto") {
    return {
      model: explicit,
      family: resolveWorkerFamily({ model: explicit }) ?? input.family ?? "gemini",
      reason: "explicit",
      source: "code",
      jevMs: 0,
    }
  }
  const kimiSkipped = resolveKimiSkipped(opts)
  const turnCount = input.turnCount ?? 1
  if (turnCount >= WORKER_RETRY_ESCALATION_TURN) {
    return workerDecision(input, "high", "retry_escalation", "code", out.latencyMs, "gemini", undefined, kimiSkipped)
  }
  if (!out.ok) {
    return workerDecision(input, "standard", "fallback", "code", out.latencyMs, "gemini", undefined, kimiSkipped)
  }

  const scopeAns = out.answers.scope
  const secAns = out.answers.security_or_auth
  const moneyAns = out.answers.money_or_data_integrity

  const scope: WorkerScope | null =
    scopeAns?.type === "choice" && isWorkerScope(scopeAns.choice) ? scopeAns.choice : null
  const scopeProb =
    scope && scopeAns?.type === "choice"
      ? (scopeAns.probabilities[scope] ?? scopeAns.confidence)
      : 0
  const securityOrAuth = secAns?.type === "noul" ? secAns.noul : null
  const moneyOrData = moneyAns?.type === "noul" ? moneyAns.noul : null
  const specAns = out.answers.spec_explicit
  const specExplicit = specAns?.type === "noul" ? specAns.noul : null

  const judgments = { scope, scopeProb, securityOrAuth, moneyOrData, specExplicit }

  if (securityOrAuth !== null && securityOrAuth >= 0.65) {
    return workerDecision(input, "high", "security_or_auth", "jev", out.latencyMs, "gemini", judgments, kimiSkipped)
  }
  if (moneyOrData !== null && moneyOrData >= 0.65) {
    return workerDecision(input, "high", "money_or_data_integrity", "jev", out.latencyMs, "gemini", judgments, kimiSkipped)
  }
  if (scope === "cross_module" && scopeProb >= CROSS_MODULE_HIGH_MIN_PROB) {
    if (specExplicit !== null && specExplicit >= SPEC_EXPLICIT_MIN) {
      return workerDecision(input, "standard", "spec_explicit", "jev", out.latencyMs, "kimi", judgments, kimiSkipped)
    }
    return workerDecision(input, "high", "cross_module", "jev", out.latencyMs, "gemini", judgments, kimiSkipped)
  }
  if (scope === "single_spot") {
    return workerDecision(input, "low", "single_spot", "jev", out.latencyMs, "gemini", judgments, kimiSkipped)
  }
  if (scope === "focused_feature") {
    return workerDecision(input, "standard", "focused_feature", "jev", out.latencyMs, "kimi", judgments, kimiSkipped)
  }
  return workerDecision(input, "standard", "fallback", "code", out.latencyMs, "gemini", judgments, kimiSkipped)
}

export async function decideWorkerModel(
  input: WorkerModelInput,
  opts: { jev?: JevOpts; enabled?: boolean } & KimiSkipOptions = {},
): Promise<WorkerModelDecision> {
  const explicit = input.explicitModel?.trim()
  if (explicit && explicit.toLowerCase() !== "auto") {
    return {
      model: explicit,
      family: resolveWorkerFamily({ model: explicit }) ?? input.family ?? "gemini",
      reason: "explicit",
      source: "code",
      jevMs: 0,
    }
  }
  const kimiSkipped = resolveKimiSkipped(opts)
  const turnCount = input.turnCount ?? 1
  if (turnCount >= WORKER_RETRY_ESCALATION_TURN) {
    return workerDecision(input, "high", "retry_escalation", "code", 0, "gemini", undefined, kimiSkipped)
  }
  if (turnCount >= 2 && input.priorReason && HIGH_TIER_FLOOR_REASONS.has(input.priorReason)) {
    return workerDecision(
      input,
      "high",
      input.priorReason as "security_or_auth" | "money_or_data_integrity",
      "code",
      0,
      "gemini",
      undefined,
      kimiSkipped,
    )
  }
  const enabled = opts.enabled ?? (process.env.NODE_ENV !== "test" && process.env.COMPANION_JEV_MODEL_ROUTER?.trim() !== "0")
  if (!enabled) {
    return workerDecision(input, "standard", turnCount >= 2 ? "followup_default" : "fallback", "code", 0, "gemini", undefined, kimiSkipped)
  }
  const out = await systemOne(workerRouterState(input), WORKER_QUESTIONS, {
    timeoutMs: JEV_ROUTER_TIMEOUT_MS,
    ...opts.jev,
  })
  return pickWorkerModelFromOutcome(out, input, { kimiSkipped })
}

// ── Brain per-turn model router ──────────────────────────────────────────────

export interface BrainTurnModelDecision {
  model: string
  reason: "pinned_custom" | "control_turn" | "routine_turn" | "planning_turn" | "fallback"
  source: "jev" | "code"
  jevMs: number
}

export const BRAIN_TURN_QUESTIONS: Record<string, JevQuestion> = {
  needs_deep_planning: {
    type: "noul",
    instructions:
      "Does `message` ask the orchestrator Brain to scope new coding work, write a technical brief for a repo lead, investigate a bug, or weigh an architectural, product, or security decision?",
    criteria: {
      true: "The message asks for new work to be planned or briefed, reports a blocker or merge refusal that needs judgment, or asks a design/strategy question.",
      false: "The message is a routine merge request from a lead (`merge owner/repo#123`), a short confirmation (`yes`, `go`, `thanks`), a simple status check, or a compaction control turn.",
    },
  },
  is_routine_merge_or_ack: {
    type: "noul",
    instructions:
      "Is `message` a routine PR merge request (`merge owner/repo#123: ...`), a short confirmation (`yes`, `approve`, `do it`, `noted`), or a simple queue status check?",
    criteria: {
      true: "The message only asks to run `pr-merge` on an approved green PR, confirms a previous question in a few words, or asks what is currently running.",
      false: "The message introduces a new task, asks for a plan or brief, reports a conflict or failure, or asks a multi-part question.",
    },
  },
}

const CONTROL_TURN_RE = /^\[(flush|rollover)\]/i

export function pickBrainTurnModelFromOutcome(
  out: JevOutcome,
  configuredModel: string,
  opts: KimiSkipOptions = {},
): BrainTurnModelDecision {
  const kimiSkipped = resolveKimiSkipped(opts)
  if (!out.ok) {
    const fallbackModel = kimiSkipped && isKimiModel(configuredModel) ? DEFAULT_GEMINI_BRAIN_MODEL : configuredModel
    return { model: fallbackModel, reason: "fallback", source: "code", jevMs: out.latencyMs }
  }
  const deep = out.answers.needs_deep_planning?.type === "noul" ? out.answers.needs_deep_planning.noul : null
  const routine = out.answers.is_routine_merge_or_ack?.type === "noul" ? out.answers.is_routine_merge_or_ack.noul : null

  if (routine !== null && routine >= 0.7 && (deep === null || deep < 0.35)) {
    return { model: DEFAULT_GEMINI_BRAIN_MODEL, reason: "routine_turn", source: "jev", jevMs: out.latencyMs }
  }
  return { model: "gemini-4-neon-xhigh", reason: "planning_turn", source: "jev", jevMs: out.latencyMs }
}

export async function decideBrainTurnModel(
  text: string,
  configuredModel: string,
  opts: { jev?: JevOpts; enabled?: boolean; pinned?: boolean } & KimiSkipOptions = {},
): Promise<BrainTurnModelDecision> {
  const trimmed = text.trim()
  // Fast-path: [flush] and [rollover] compaction turns use the fast low-effort Gemini model.
  if (CONTROL_TURN_RE.test(trimmed)) {
    return { model: DEFAULT_GEMINI_BRAIN_MODEL, reason: "control_turn", source: "code", jevMs: 0 }
  }
  const kimiSkipped = resolveKimiSkipped(opts)
  const norm = configuredModel.trim().toLowerCase()
  const isLegacyClaude = /^(?:claude(?:[- ]|$)|(?:opus|sonnet|haiku|fable)(?:\b|$))/.test(norm)
  const explicitAuto = !norm || norm === "auto" || isLegacyClaude
  const pinned = opts.pinned !== undefined ? opts.pinned : (!explicitAuto && isBrainModelPinned())
  const skipUnpinnedKimi = kimiSkipped && !pinned && isKimiModel(configuredModel)
  // Honor explicit user pins (via opts.pinned / KV brain_model_explicit_pin, or flagship pins like gemini-4-neon-xhigh / gemini-helium-xhigh / kimi-code/k3.1-pro)
  // and never downgrade them via Jev or when Jev is disabled.
  if (!skipUnpinnedKimi && (pinned || (opts.pinned !== false && !explicitAuto && norm !== DEFAULT_GEMINI_BRAIN_MODEL))) {
    const pinnedModel = explicitAuto ? DEFAULT_GEMINI_BRAIN_MODEL : configuredModel.trim()
    return { model: pinnedModel, reason: "pinned_custom", source: "code", jevMs: 0 }
  }
  const enabled = opts.enabled ?? (process.env.NODE_ENV !== "test" && process.env.COMPANION_JEV_MODEL_ROUTER?.trim() !== "0")
  if (!enabled) {
    return { model: DEFAULT_GEMINI_BRAIN_MODEL, reason: "fallback", source: "code", jevMs: 0 }
  }
  const out = await systemOne({ message: trimmed.slice(0, 2_000) }, BRAIN_TURN_QUESTIONS, {
    timeoutMs: JEV_ROUTER_TIMEOUT_MS,
    ...opts.jev,
  })
  return pickBrainTurnModelFromOutcome(out, DEFAULT_GEMINI_BRAIN_MODEL, { kimiSkipped })
}

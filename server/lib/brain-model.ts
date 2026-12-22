import { getKv } from "./brain-store"
import { DEFAULT_GEMINI_BRAIN_MODEL } from "./worker-invocation"

export type BrainEffortTier = "low" | "medium" | "high"
export type BrainFamily = "gemini" | "kimi"

export function resolveBrainEffortDefault(env: Record<string, string | undefined> = process.env): BrainEffortTier {
  const raw = env.COMPANION_BRAIN_EFFORT_DEFAULT?.trim().toLowerCase()
  return raw === "medium" || raw === "high" || raw === "low" ? raw : "low"
}

export function isLegacyClaudeBrainModel(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return !lower || lower === "auto" || /^(?:claude(?:[- ]|$)|(?:opus|sonnet|haiku|fable)(?:\b|$))/.test(lower)
}

function defaultGeminiBrainModel(effort: BrainEffortTier): string {
  return effort === "low" ? DEFAULT_GEMINI_BRAIN_MODEL : `gemini-4-carbon-${effort}`
}

function mapBareGeminiBrainModel(raw: string, effort: BrainEffortTier): string {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (lower === "gemini-4-argon" || lower === "gemini 4 argon") return `gemini-4-argon-${effort}`
  if (lower === "gemini-4-carbon" || lower === "gemini 4 carbon" || lower === "gemini carbon") return `gemini-4-carbon-${effort}`
  if (lower === "gemini-4-neon" || lower === "gemini 4 neon" || lower === "gemini neon") return `gemini-4-neon-${effort}`
  if (lower === "gemini-4-hydrogen" || lower === "gemini 4 hydrogen" || lower === "gemini hydrogen") return `gemini-4-hydrogen-${effort}`
  if (lower === "gemini-helium" || lower === "gemini helium" || lower === "gemini-4-helium" || lower === "gemini 4 helium" || lower === "helium") {
    return `gemini-helium-${effort}`
  }
  const helium4 = /^gemini-4-helium-(x?high|medium|low)$/.exec(lower)
  if (helium4) return `gemini-helium-${helium4[1]}`
  return trimmed
}

function migrateLegacyArgonBrainModel(raw: string): string {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (lower === "gemini-pro-orchestrator-argon" || lower === "orchestrator (argon)") {
    return "gemini-pro-orchestrator"
  }
  if (/^gemini 4 argon\b/i.test(trimmed)) {
    return trimmed.replace(/^gemini 4 argon/i, "Gemini 4 Carbon")
  }
  if (/^gemini-4-argon\b/i.test(trimmed)) {
    return trimmed.replace(/^gemini-4-argon/i, "gemini-4-carbon")
  }
  return trimmed
}

export function getBrainModel(env: Record<string, string | undefined> = process.env): string {
  const effort = resolveBrainEffortDefault(env)
  const rawStored = (getKv("brain_model") || "").trim()
  if (!rawStored || isLegacyClaudeBrainModel(rawStored)) return defaultGeminiBrainModel(effort)
  const stored = getKv("brain_model_explicit_argon") === "1" ? rawStored : migrateLegacyArgonBrainModel(rawStored)
  if (effort !== "high" && getKv("brain_model_explicit_effort") !== "1") {
    const lower = stored.toLowerCase()
    if (lower === "gemini-4-argon-high" || lower === "gemini 4 argon (high)") return `gemini-4-argon-${effort}`
    if (lower === "gemini-4-carbon-high" || lower === "gemini 4 carbon (high)") return `gemini-4-carbon-${effort}`
  }
  return mapBareGeminiBrainModel(stored, effort)
}

export function isBrainModelPinned(): boolean {
  const raw = (getKv("brain_model") || "").trim()
  if (!raw || isLegacyClaudeBrainModel(raw)) return false
  return getKv("brain_model_explicit_pin") === "1"
}

export function brainFamilyForModel(model: string): BrainFamily {
  const m = model.trim().toLowerCase()
  if (/^(kimi[-/. ]|k[23][-.])/.test(m)) return "kimi"
  return "gemini"
}

export function resolveBrainSessionModel(configured: string, env: Record<string, string | undefined> = process.env): string {
  const effort = resolveBrainEffortDefault(env)
  const norm = mapBareGeminiBrainModel(configured, effort)
  if (norm && !isLegacyClaudeBrainModel(norm)) return norm
  const envModel = env.COMPANION_BRAIN_DEFAULT_MODEL?.trim()
  if (envModel && !isLegacyClaudeBrainModel(envModel)) return mapBareGeminiBrainModel(envModel, effort)
  return defaultGeminiBrainModel(effort)
}

import { getKv } from "./brain-store"
import { DEFAULT_GEMINI_BRAIN_MODEL } from "./worker-invocation"

export type BrainEffortTier = "low" | "medium" | "high"
export type BrainFamily = "claude" | "gemini" | "kimi"

export function resolveBrainEffortDefault(env: Record<string, string | undefined> = process.env): BrainEffortTier {
  const raw = env.COMPANION_BRAIN_EFFORT_DEFAULT?.trim().toLowerCase()
  return raw === "medium" || raw === "high" || raw === "low" ? raw : "low"
}

function mapBareGeminiBrainModel(raw: string, effort: BrainEffortTier): string {
  const lower = raw.trim().toLowerCase()
  if (lower === "gemini-4-argon" || lower === "gemini 4 argon") return `gemini-4-argon-${effort}`
  if (lower === "gemini-4-carbon" || lower === "gemini 4 carbon") return `gemini-4-carbon-${effort}`
  return raw.trim()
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
  const rawStored = (getKv("brain_model") || "").trim()
  if (!rawStored) return "auto"
  const stored = getKv("brain_model_explicit_argon") === "1" ? rawStored : migrateLegacyArgonBrainModel(rawStored)
  const effort = resolveBrainEffortDefault(env)
  if (effort !== "high" && getKv("brain_model_explicit_effort") !== "1") {
    const lower = stored.toLowerCase()
    if (lower === "gemini-4-argon-high" || lower === "gemini 4 argon (high)") return `gemini-4-argon-${effort}`
    if (lower === "gemini-4-carbon-high" || lower === "gemini 4 carbon (high)") return `gemini-4-carbon-${effort}`
  }
  return mapBareGeminiBrainModel(stored, effort)
}

export function brainFamilyForModel(model: string): BrainFamily {
  const m = model.trim().toLowerCase()
  if (m.startsWith("gemini") || m.startsWith("orchestrator")) return "gemini"
  return /^(kimi[-/. ]|k[23][-.])/.test(m) ? "kimi" : "claude"
}

export function resolveBrainSessionModel(configured: string, env: Record<string, string | undefined> = process.env): string {
  const effort = resolveBrainEffortDefault(env)
  const norm = mapBareGeminiBrainModel(configured, effort)
  if (norm && norm.toLowerCase() !== "auto") return norm
  const envModel = env.COMPANION_BRAIN_DEFAULT_MODEL?.trim()
  if (envModel) return mapBareGeminiBrainModel(envModel, effort)
  if (env.COMPANION_BRAIN_FAMILY?.trim().toLowerCase() === "gemini") {
    return effort === "low" ? DEFAULT_GEMINI_BRAIN_MODEL : `gemini-4-carbon-${effort}`
  }
  return "claude-opus-5-5"
}

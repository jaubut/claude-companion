import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { rulesDir, skillsDir as resolveSkillsDir } from "./agents-home"
import { type SkillCategory, type SkillManifest, estimateTokens, isSkillCategory } from "./skill-types"

const SKILL_ID_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/

function normalizeLf(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

function flatText(v: unknown): string {
  return String(v ?? "").split(/\s+/).filter(Boolean).join(" ")
}

function stripYamlQuotes(s: string, stripInlineComment = false): string {
  const trimmed = s.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim()
  }
  return (stripInlineComment ? trimmed.replace(/[ \t]+#.*$/, "") : trimmed).trim()
}

function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "{") depth++
    else if (ch === "}" && depth > 0) depth--
    else if (ch === "," && depth === 0) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

function extractFallbackListOrScalar(yamlBlock: string, key: string): string[] | string | undefined {
  const lines = yamlBlock.split("\n")
  const headerRe = new RegExp(`^${key}:[ \\t]*(.*)$`)
  for (let i = 0; i < lines.length; i++) {
    const m = headerRe.exec(lines[i] ?? "")
    if (!m) continue
    const rest = stripYamlQuotes(m[1] ?? "", true)
    if (rest) {
      if (rest.startsWith("[") && rest.endsWith("]")) {
        return splitTopLevelCommas(rest.slice(1, -1))
          .map((item) => stripYamlQuotes(item, true))
          .filter(Boolean)
      }
      return rest
    }
    const items: string[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? ""
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (/^[A-Za-z0-9_.-]+:/.test(line)) break
      const itemMatch = /^[ \t]*-[ \t]*(.+)$/.exec(line)
      if (itemMatch?.[1]) {
        const cleaned = stripYamlQuotes(itemMatch[1], true)
        if (cleaned) items.push(cleaned)
      }
    }
    return items
  }
  return undefined
}

export function parseSkillFrontmatter(rawText: string): { meta: Record<string, unknown>; body: string; yamlFallback?: boolean } {
  const normalized = normalizeLf(rawText)
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(normalized)
  if (!m) return { meta: {}, body: normalized }
  const yamlBlock = m[1] ?? ""
  const body = m[2] ?? ""
  try {
    const parsed = Bun.YAML.parse(yamlBlock) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { meta: parsed as Record<string, unknown>, body }
    }
  } catch {
    /* Fallback to conservative key/list extraction when frontmatter has unquoted `*` globs or colons */
  }
  const meta: Record<string, unknown> = {}
  const stripCommentKeys = new Set(["category", "alwaysInclude", "disable-model-invocation", "alwaysApply", "trigger"])
  for (const key of ["name", "description", "when_to_use", "category", "alwaysInclude", "disable-model-invocation", "alwaysApply", "trigger"]) {
    const lineMatch = new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(yamlBlock)
    if (lineMatch?.[1]) {
      const val = stripYamlQuotes(lineMatch[1], stripCommentKeys.has(key))
      if (val) meta[key] = val
    }
  }
  for (const listKey of ["paths", "globs", "triggers"]) {
    const extracted = extractFallbackListOrScalar(yamlBlock, listKey)
    if (extracted !== undefined) meta[listKey] = extracted
  }
  return { meta, body, yamlFallback: true }
}

export function extractSkillTriggers(id: string, description: string, explicitTriggers?: unknown): string[] {
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const t = raw.trim()
    if (t.length >= 2 && t.length <= 80) seen.add(t)
  }

  add(`/${id}`)
  if (id.includes("-") && id.length >= 6) {
    add(id.replace(/-/g, " "))
  }

  if (Array.isArray(explicitTriggers)) {
    for (const item of explicitTriggers) {
      if (typeof item === "string") add(item)
    }
  }

  for (const match of description.matchAll(/["\u201c]([^"\u201d]{3,60})["\u201d]/g)) {
    if (match[1]) add(match[1])
  }

  return [...seen]
}

export function inferSkillCategory(id: string, description: string, rawCategory?: unknown): SkillCategory {
  if (isSkillCategory(rawCategory)) return rawCategory
  const hay = `${id} ${description}`.toLowerCase()
  if (/\b(git|commit|branch|rebase|merge|pr-flow|pull request|worktree)\b/.test(hay)) return "git"
  if (/\b(sql|turso|libsql|postgres|database|migration|schema|sqlite|convex)\b/.test(hay)) return "db"
  if (/\b(deploy|railway|vercel|cloudflare|tailscale|systemd|zettlab|canary|monitor|triage|cron|ops|security|cso|vault)\b/.test(hay)) return "ops"
  if (/\b(architect|architecture|spec|design-system|roadmap|plan|diagram|graphify)\b/.test(hay)) return "architecture"
  if (/\b(code|build|typescript|react|astro|nuxt|swift|swiftui|ios|test|qa|review|refactor|frontend|ui|component)\b/.test(hay)) return "code"
  return "general"
}

export interface LoadSkillsOptions {
  pinnedIds?: ReadonlySet<string>
  includeCommandsDir?: boolean
}

export function defaultSkillsDir(env: Record<string, string | undefined> = process.env, home = env.HOME?.trim() || homedir()): string {
  const explicit = env.COMPANION_SKILLS_DIR?.trim()
  if (explicit) return explicit
  const primary = resolveSkillsDir(env, home)
  if (existsSync(primary) || env.AGENTS_HOME?.trim()) return primary
  const claudeSkills = join(home, ".claude", "skills")
  if (existsSync(claudeSkills)) return claudeSkills
  const workspaceConfigSkills = join(home, "jaubut", "claude-config", "skills")
  if (existsSync(workspaceConfigSkills)) return workspaceConfigSkills
  return primary
}

export function defaultRulesDir(env: Record<string, string | undefined> = process.env, home = env.HOME?.trim() || homedir()): string {
  const explicit = env.COMPANION_RULES_DIR?.trim()
  if (explicit) return explicit
  const primary = rulesDir(env, home)
  if (existsSync(primary) || env.AGENTS_HOME?.trim()) return primary
  const claudeRules = join(home, ".claude", "rules")
  if (existsSync(claudeRules)) return claudeRules
  return primary
}

function buildManifestFromFile(
  id: string,
  filePath: string,
  pinnedIds: ReadonlySet<string>,
): SkillManifest | null {
  if (!SKILL_ID_SAFE_RE.test(id)) return null
  let raw: string
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  const normalized = normalizeLf(raw).trim()
  if (!normalized) return null

  const { meta, body } = parseSkillFrontmatter(normalized)
  const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : id
  let description = flatText(meta.description)
  if (meta.when_to_use) description = `${description} ${flatText(meta.when_to_use)}`.trim()
  if (!description) description = flatText(body).slice(0, 240) || name

  const alwaysInclude = pinnedIds.has(id) || meta.alwaysInclude === true || String(meta.alwaysInclude) === "true"
  const manualOnly = meta["disable-model-invocation"] === true || String(meta["disable-model-invocation"]) === "true"
  const triggers = extractSkillTriggers(id, description, meta.triggers)
  const category = inferSkillCategory(id, description, meta.category)

  return {
    id,
    name,
    description,
    triggers,
    category,
    alwaysInclude,
    estimatedTokens: estimateTokens(normalized),
    content: normalized,
    ...(manualOnly ? { manualOnly: true } : {}),
  }
}

function collectSkillsFromDir(skillsDir: string, pinnedIds: ReadonlySet<string>, byId: Map<string, SkillManifest>): void {
  if (!existsSync(skillsDir)) return
  let entries: string[] = []
  try {
    entries = readdirSync(skillsDir).sort()
  } catch {
    return
  }

  for (const entry of entries) {
    if (entry.startsWith(".") || entry.startsWith("_") || entry === "synced" || entry === "INDEX.md") continue
    if (byId.has(entry)) continue
    const dirPath = join(skillsDir, entry)
    let isDir = false
    try {
      isDir = statSync(dirPath).isDirectory()
    } catch {
      try {
        if (lstatSync(dirPath).isSymbolicLink()) continue
      } catch { /* ignore unreadable entry */ }
      continue
    }
    if (!isDir) continue

    const skillFile = join(dirPath, "SKILL.md")
    if (!existsSync(skillFile)) continue
    const manifest = buildManifestFromFile(entry, skillFile, pinnedIds)
    if (manifest) byId.set(manifest.id, manifest)
  }
}

function collectCommandsFromDir(commandsDir: string, pinnedIds: ReadonlySet<string>, byId: Map<string, SkillManifest>): void {
  if (!existsSync(commandsDir)) return
  let cmdFiles: string[] = []
  try {
    cmdFiles = readdirSync(commandsDir).sort()
  } catch {
    return
  }
  for (const file of cmdFiles) {
    if (!file.endsWith(".md")) continue
    const id = file.slice(0, -3)
    if (byId.has(id)) continue
    const filePath = join(commandsDir, file)
    try {
      if (!statSync(filePath).isFile()) continue
    } catch {
      continue
    }
    const manifest = buildManifestFromFile(id, filePath, pinnedIds)
    if (manifest) byId.set(manifest.id, manifest)
  }
}

function preCutoverHomeForSubdir(dir: string, leaf: string): string | null {
  if (basename(dir) !== leaf) return null
  const parent = dirname(dir)
  if (basename(parent) !== ".agents") return null
  const home = dirname(parent)
  return existsSync(join(home, ".agents", ".git")) || existsSync(join(home, ".agents", "tools")) ? null : home
}

/**
 * Deterministically load `SkillManifest[]` from a skills directory (`<skillsDir>/<id>/SKILL.md`,
 * following real directories and symlinks cleanly) and optional sibling `commands/*.md`, sorted by `id`.
 * Pre-cutover (`~/.agents/skills` symlinks without `~/.agents/.git`), un-symlinked skills in `~/.claude` fall back cleanly.
 */
export function loadSkillManifests(skillsDir = defaultSkillsDir(), opts: LoadSkillsOptions = {}): SkillManifest[] {
  const pinnedIds = opts.pinnedIds ?? new Set<string>()
  const byId = new Map<string, SkillManifest>()

  collectSkillsFromDir(skillsDir, pinnedIds, byId)
  if (opts.includeCommandsDir !== false) {
    collectCommandsFromDir(join(dirname(skillsDir), "commands"), pinnedIds, byId)
  }

  const fallbackHome = preCutoverHomeForSubdir(skillsDir, "skills")
  if (fallbackHome) {
    collectSkillsFromDir(join(fallbackHome, ".claude", "skills"), pinnedIds, byId)
    if (opts.includeCommandsDir !== false) {
      collectCommandsFromDir(join(fallbackHome, ".claude", "commands"), pinnedIds, byId)
    }
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export interface RuleDocument {
  id: string
  name: string
  paths: string[]
  alwaysOn: boolean
  content: string
  body: string
}

function normalizeGlobList(val: unknown): string[] {
  if (typeof val === "string") {
    return splitTopLevelCommas(val)
      .map((s) => stripYamlQuotes(s))
      .filter(Boolean)
  }
  if (Array.isArray(val)) {
    return val.flatMap((item) => (typeof item === "string" ? normalizeGlobList(item) : []))
  }
  return []
}

function hasNonEmptyScopeValue(val: unknown): boolean {
  if (val === undefined || val === null || val === "") return false
  if (Array.isArray(val)) return val.length > 0
  return true
}

export function parseRuleDocument(id: string, rawText: string): RuleDocument | null {
  if (!SKILL_ID_SAFE_RE.test(id)) return null
  const normalized = normalizeLf(rawText).trim()
  if (!normalized) return null

  const rawFmMatch = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(normalized)
  const rawYamlBlock = rawFmMatch?.[1] ?? ""
  const { meta, body, yamlFallback } = parseSkillFrontmatter(normalized)
  const paths = [...new Set([...normalizeGlobList(meta.paths), ...normalizeGlobList(meta.globs)])]

  let alwaysOn = paths.length === 0 && !hasNonEmptyScopeValue(meta.paths) && !hasNonEmptyScopeValue(meta.globs)
  if (meta.alwaysApply === false || String(meta.alwaysApply ?? "").trim().toLowerCase() === "false") {
    alwaysOn = false
  }
  if (meta.trigger !== undefined && meta.trigger !== null && String(meta.trigger).trim() !== "") {
    if (String(meta.trigger).trim().toLowerCase() !== "always_on") {
      alwaysOn = false
    }
  }
  if (yamlFallback && rawYamlBlock) {
    if (/^(?:paths|globs):/m.test(rawYamlBlock) || /^alwaysApply:[ \t]*false\b/im.test(rawYamlBlock)) {
      alwaysOn = false
    }
    const trigMatch = /^trigger:[ \t]*([^\s#]+)/m.exec(rawYamlBlock)
    if (trigMatch?.[1] && stripYamlQuotes(trigMatch[1]).toLowerCase() !== "always_on") {
      alwaysOn = false
    }
  }

  const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : id
  return {
    id,
    name,
    paths,
    alwaysOn,
    content: normalized,
    body: body.trim(),
  }
}

function collectRulesFromDir(dir: string, byId: Map<string, RuleDocument>): void {
  if (!existsSync(dir)) return
  let files: string[] = []
  try {
    files = readdirSync(dir).sort()
  } catch {
    return
  }
  for (const file of files) {
    if (!file.endsWith(".md") || file.startsWith(".") || file.startsWith("_")) continue
    const id = file.slice(0, -3)
    if (!SKILL_ID_SAFE_RE.test(id) || byId.has(id)) continue
    const filePath = join(dir, file)
    try {
      if (!statSync(filePath).isFile()) continue
    } catch {
      continue
    }
    let raw = ""
    try {
      raw = readFileSync(filePath, "utf8")
    } catch {
      continue
    }
    const doc = parseRuleDocument(id, raw)
    if (doc) byId.set(id, doc)
  }
}

/** Load rule `.md` files from `~/.agents/rules` (resolving real files and symlinks), with `~/.claude/rules` fallback. */
export function loadRuleDocuments(dir = defaultRulesDir()): RuleDocument[] {
  const byId = new Map<string, RuleDocument>()
  collectRulesFromDir(dir, byId)
  const fallbackHome = preCutoverHomeForSubdir(dir, "rules")
  if (fallbackHome) {
    collectRulesFromDir(join(fallbackHome, ".claude", "rules"), byId)
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

import type { SkillDirectoryEntry, SkillManifest, SkillSelectionResult } from "./skill-types"

const COMPACT_DESC_MAX = 150

export function compactSkillDescription(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim()
  if (!oneLine) return ""
  const firstSentence = oneLine.split(/(?<=[.!?])\s+(?=(?:Use|Invoke|Triggers?|Don't|Never|Requires)\b)/)[0] ?? oneLine
  return firstSentence.length > COMPACT_DESC_MAX
    ? `${firstSentence.slice(0, COMPACT_DESC_MAX - 1).trimEnd()}…`
    : firstSentence
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hasExplicitSlashInvocation(input: string, skillId: string): boolean {
  const slashCommand = new RegExp(
    `(?:^|[\\s(\\[{"'])/${escapeRegExp(skillId)}(?=$|[^a-z0-9_-])`,
    "i",
  )
  return slashCommand.test(input)
}

/**
 * Two-stage Dynamic Skill Registry:
 * - Stage 1: Explicit, word-bounded `/skill-id` invocations plus pinned skills.
 * - Stage 2: Compact directory of un-injected skills exposed via the `load_skill` meta-tool.
 */
export class DynamicSkillRegistry {
  public static readonly MAX_DYNAMIC_SKILLS = 5

  private readonly skills: Map<string, SkillManifest> = new Map()

  constructor(manifests: SkillManifest[]) {
    const sorted = [...manifests].sort((a, b) => a.id.localeCompare(b.id))
    for (const skill of sorted) this.skills.set(skill.id, skill)
  }

  public getSkill(rawId: string): SkillManifest | undefined {
    const normalized = rawId.trim().replace(/^\/+/, "")
    return this.skills.get(normalized) ?? this.skills.get(normalized.toLowerCase())
  }

  public getAllSkills(): SkillManifest[] {
    return Array.from(this.skills.values())
  }

  public getPinnedCount(): number {
    let n = 0
    for (const s of this.skills.values()) if (s.alwaysInclude) n++
    return n
  }

  /** Total skill tokens if the entire catalogue were statically injected on every turn. */
  public getBaselineTotalTokens(): number {
    let sum = 0
    for (const s of this.skills.values()) sum += s.estimatedTokens
    return sum
  }

  public getPinnedSkillSelection(): SkillSelectionResult {
    return this.buildSelection([])
  }

  public selectSkillsForTurn(
    currentInput: string,
    _historySummary: string[] = [],
  ): SkillSelectionResult {
    const dynamicSkills = this.getAllSkills()
      .filter((skill) => !skill.alwaysInclude && hasExplicitSlashInvocation(currentInput, skill.id))
      .slice(0, DynamicSkillRegistry.MAX_DYNAMIC_SKILLS)
    return this.buildSelection(dynamicSkills)
  }

  private buildSelection(dynamicSkills: SkillManifest[]): SkillSelectionResult {
    const allSkills = Array.from(this.skills.values())
    const pinnedSkills = allSkills.filter((s) => s.alwaysInclude)
    const candidatePool = allSkills.filter((s) => !s.alwaysInclude)
    const activeSkills = [...pinnedSkills, ...dynamicSkills]
    const selectedIds = new Set(dynamicSkills.map((s) => s.id))

    const availableDirectory: SkillDirectoryEntry[] = candidatePool
      .filter((s) => !selectedIds.has(s.id) && !s.manualOnly)
      .map((s) => ({
        id: s.id,
        name: s.name,
        description: compactSkillDescription(s.description),
      }))

    const totalInjectedTokens = activeSkills.reduce((sum, s) => sum + s.estimatedTokens, 0)

    return {
      activeSkills,
      pinnedSkills,
      dynamicSkills,
      availableDirectory,
      totalInjectedTokens,
    }
  }
}

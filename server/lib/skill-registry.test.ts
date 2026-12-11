import { describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { BRAIN_DIR, createHeadlessBrainRunner, type SpawnedPersistentWorkerHandle } from "../wiring/brain-headless"
import type { SpawnWorkerOpts } from "./worker-supervisor"
import { loadSkillManifests } from "./skill-loader"
import { prepareBrainTurn } from "./brain-turn-harness"
import {
  STATIC_LOAD_SKILL_INSTRUCTIONS,
  buildBaselineStaticSystemPrompt,
  buildDynamicSystemPrompt,
  loadStaticBrainRules,
} from "./skill-prompt"
import { DynamicSkillRegistry } from "./skill-retrieval"
import { executeLoadSkill, loadSkillToolDefinition } from "./skill-tools"
import { type SkillCategory, type SkillManifest, SkillManifestSchema, estimateTokens } from "./skill-types"
import { Database } from "bun:sqlite"
import { readTurnMetrics } from "./orchestrator-telemetry"

const DOMAIN_TOPICS: ReadonlyArray<{ category: SkillCategory; slug: string; keyword: string; phrase: string }> = [
  { category: "git", slug: "git", keyword: "worktree", phrase: "manage git worktree" },
  { category: "db", slug: "db", keyword: "migration", phrase: "validate database schema" },
  { category: "ops", slug: "ops", keyword: "tailscale", phrase: "diagnose tailscale serve" },
  { category: "code", slug: "code", keyword: "swiftui", phrase: "audit swiftui view" },
  { category: "architecture", slug: "arch", keyword: "archmap", phrase: "regenerate architecture map" },
  { category: "general", slug: "gen", keyword: "invoice", phrase: "prepare client invoice" },
]

function buildSynthetic78SkillCatalogue(coreCount = 2): SkillManifest[] {
  const manifests: SkillManifest[] = []
  for (let i = 0; i < 78; i++) {
    const topic = DOMAIN_TOPICS[i % DOMAIN_TOPICS.length]!
    const isCore = i < coreCount
    const id = isCore ? `core-protocol-${i + 1}` : `${topic.slug}-specialist-${i + 1}`
    const name = isCore ? `Core Protocol ${i + 1}` : `${topic.slug.toUpperCase()} Specialist ${i + 1}`
    const description = isCore
      ? `Core orchestrator safety and routing protocol ${i + 1}. Always pinned.`
      : `Specialized workflow ${i + 1} for ${topic.keyword} tasks. Triggers on "${topic.phrase} ${i + 1}".`
    // Realistic ~2,400-token (~9.6 KB) SKILL.md body matching real claude-config average (~2,800 tokens/skill)
    const detailedBody = Array.from(
      { length: 90 },
      (_, lineIdx) =>
        `Step ${lineIdx + 1} (${id}): Execute deterministic ${topic.keyword} verification gate, inspect structured outputs, and report actionable findings without mutating unrelated state.`,
    ).join("\n")
    const content = `---\nname: ${id}\ndescription: "${description.replace(/"/g, '\\"')}"\n---\n\n# ${name}\n\n${detailedBody}`
    manifests.push(
      SkillManifestSchema.parse({
        id,
        name,
        description,
        triggers: isCore ? [] : [`${topic.phrase} ${i + 1}`, `/${id}`],
        category: topic.category,
        alwaysInclude: isCore,
        estimatedTokens: estimateTokens(content),
        content,
      }),
    )
  }
  return manifests
}

function makeSkill(id: string, opts: { alwaysInclude?: boolean; manualOnly?: boolean } = {}): SkillManifest {
  return SkillManifestSchema.parse({
    id,
    name: id,
    description: `Workflow for ${id}, status, deploys, frontend reviews, and calendar planning.`,
    triggers: [`/${id}`, "status", "morning brief", "design audit"],
    category: "general",
    alwaysInclude: opts.alwaysInclude === true,
    manualOnly: opts.manualOnly === true,
    estimatedTokens: 100,
    content: `# ${id}\nExplicit workflow instructions.`,
  })
}

function prepareSkillTurn(userText: string, registry: DynamicSkillRegistry, opts: {
  family?: "claude" | "gemini" | "kimi"
  bootPrefixSent?: boolean
  alreadyInjectedSkillIds?: ReadonlySet<string>
  dynamicSkills?: boolean
} = {}) {
  return prepareBrainTurn({
    userText,
    family: opts.family ?? "claude",
    bootPrefixSent: opts.bootPrefixSent ?? true,
    legacyAgyBootPrefix: "[System]\n",
    brainDir: BRAIN_DIR,
    registry,
    alreadyInjectedSkillIds: opts.alreadyInjectedSkillIds,
    env: {
      ENABLE_DYNAMIC_SKILLS: opts.dynamicSkills === false ? "false" : "true",
      ENABLE_CONTEXT_PRUNING: "false",
      ENABLE_ADAPTIVE_ROUTING: "false",
    },
  })
}

describe("Phase 1: DynamicSkillRegistry, Prefix-Invariant Prompt & >= 60% Token Reduction", () => {
  test("enforces injected_skill_count <= 5 + coreCount across conversational, broad, and multi-trigger turns", () => {
    const coreCount = 2
    const manifests = buildSynthetic78SkillCatalogue(coreCount)
    const registry = new DynamicSkillRegistry(manifests)
    const staticRules = loadStaticBrainRules(BRAIN_DIR)

    const diversePrompts = [
      "Good morning! Anything urgent waiting on me?",
      "Check status on PR #380",
      // Broad query intentionally hitting every domain keyword so >30 candidate skills score > 0
      "We need worktree migration tailscale swiftui archmap invoice review across all specialists",
      "Please diagnose tailscale serve 4 and validate database schema 14 right now",
      "/code-specialist-10 and /ops-specialist-9",
      "",
    ]

    for (const input of diversePrompts) {
      const built = buildDynamicSystemPrompt({
        staticRules,
        registry,
        currentInput: input,
        historySummary: ["Previous turn discussed swiftui and tailscale"],
      })
      expect(built.pinnedSkillCount).toBe(coreCount)
      expect(built.dynamicSkillCount).toBeLessThanOrEqual(DynamicSkillRegistry.MAX_DYNAMIC_SKILLS)
      expect(built.injectedSkillCount).toBeLessThanOrEqual(5 + coreCount)
      expect(built.selection.activeSkills.length).toBe(built.injectedSkillCount)
      // Unselected candidate skills must appear in the compact availableDirectory
      expect(built.selection.availableDirectory.length).toBe(78 - coreCount - built.dynamicSkillCount)
    }
  })

  test("achieves >= 60% reduction in baseline system prompt tokens on synthetic 78-skill catalogue", () => {
    const coreCount = 2
    const manifests = buildSynthetic78SkillCatalogue(coreCount)
    const registry = new DynamicSkillRegistry(manifests)
    const staticRules = loadStaticBrainRules(BRAIN_DIR)

    const baseline = buildBaselineStaticSystemPrompt({
      staticRules,
      skills: manifests,
    })

    // Test both a standard conversational turn AND a worst-case 5-dynamic-skill technical turn
    const conversational = buildDynamicSystemPrompt({
      staticRules,
      registry,
      currentInput: "Hey, what PRs are open right now?",
    })
    const heavyTechnical = buildDynamicSystemPrompt({
      staticRules,
      registry,
      currentInput: "/git-specialist-7 /db-specialist-8 /ops-specialist-9 /code-specialist-10 /arch-specialist-11 /gen-specialist-12",
    })

    expect(heavyTechnical.dynamicSkillCount).toBe(5)
    expect(heavyTechnical.injectedSkillCount).toBe(5 + coreCount)

    const convReduction = (baseline.totalPromptTokens - conversational.totalPromptTokens) / baseline.totalPromptTokens
    const heavyReduction = (baseline.totalPromptTokens - heavyTechnical.totalPromptTokens) / baseline.totalPromptTokens

    expect(convReduction).toBeGreaterThanOrEqual(0.6)
    expect(heavyReduction).toBeGreaterThanOrEqual(0.6)
  })

  test("preserves byte-for-byte prefix invariance (>= 4,096 tokens) across multi-turn sessions for Gemini 4 implicit caching", () => {
    const manifests = buildSynthetic78SkillCatalogue(2)
    const registry = new DynamicSkillRegistry(manifests)
    const staticRules = loadStaticBrainRules(BRAIN_DIR)

    const turn1 = buildDynamicSystemPrompt({
      staticRules,
      registry,
      currentInput: "/git-specialist-7 on Zettlab",
    })
    const turn2 = buildDynamicSystemPrompt({
      staticRules,
      registry,
      currentInput: "/gen-specialist-12 for Chantal",
      historySummary: ["Turn 1 checked git worktree 7"],
    })
    const turn3 = buildDynamicSystemPrompt({
      staticRules,
      registry,
      currentInput: "/code-specialist-10 on iOS Companion",
      historySummary: ["Turn 1 checked git", "Turn 2 prepared invoice"],
    })

    // 1. Exceeds Gemini 4's >= 4,096 token threshold right inside the invariant static prefix
    expect(turn1.staticPrefixTokens).toBeGreaterThanOrEqual(4096)

    // 2. Dynamic skills changed completely across the 3 turns...
    expect(turn1.selection.dynamicSkills.map((s) => s.id)).not.toEqual(turn2.selection.dynamicSkills.map((s) => s.id))
    expect(turn2.selection.dynamicSkills.map((s) => s.id)).not.toEqual(turn3.selection.dynamicSkills.map((s) => s.id))

    // 3. ...yet the cached prefix header (Static Behavioral Rules + Core Pinned Skills) is 100% byte-for-byte identical!
    expect(Buffer.compare(Buffer.from(turn1.staticPrefix, "utf8"), Buffer.from(turn2.staticPrefix, "utf8"))).toBe(0)
    expect(Buffer.compare(Buffer.from(turn2.staticPrefix, "utf8"), Buffer.from(turn3.staticPrefix, "utf8"))).toBe(0)

    const prefixLen = turn1.staticPrefix.length
    expect(turn1.fullPrompt.slice(0, prefixLen)).toBe(turn2.fullPrompt.slice(0, prefixLen))
    expect(turn2.fullPrompt.slice(0, prefixLen)).toBe(turn3.fullPrompt.slice(0, prefixLen))

    // 4. Compact directory and dynamic skills sit strictly in the suffix after staticPrefix
    expect(turn1.fullPrompt.indexOf("## Available Skill Directory")).toBeGreaterThan(prefixLen)
    expect(turn1.fullPrompt.indexOf("## Active Turn Skills")).toBeGreaterThan(
      turn1.fullPrompt.indexOf("## Available Skill Directory"),
    )
  })

  test("loadSkillManifests loads SKILL.md files from disk and real claude-config catalogue (when present) with >= 60% savings", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "cc-skills-loader-"))
    try {
      const s1Dir = join(tmpRoot, "skills", "cso")
      const s2Dir = join(tmpRoot, "skills", "sqld-migrate")
      const cmdDir = join(tmpRoot, "commands")
      mkdirSync(s1Dir, { recursive: true })
      mkdirSync(s2Dir, { recursive: true })
      mkdirSync(cmdDir, { recursive: true })

      writeFileSync(
        join(s1Dir, "SKILL.md"),
        `---\nname: cso\ndescription: Chief Security Officer audit. Triggers on "/cso", "security audit", "threat model".\n---\n\n# CSO Skill\nRun full OWASP + STRIDE security review.`,
      )
      writeFileSync(
        join(s2Dir, "SKILL.md"),
        `---\nname: sqld-migrate\ndescription: Run parameterized libSQL schema migrations safely.\ndisable-model-invocation: true\n---\n\n# Sqld Migrate\nCheck schema first.`,
      )
      writeFileSync(
        join(cmdDir, "git-commit.md"),
        `---\ndescription: Create a conventional commit without staging secrets.\n---\n\nReview git diff and commit.`,
      )

      const loaded = loadSkillManifests(join(tmpRoot, "skills"), { pinnedIds: new Set(["cso"]) })
      expect(loaded.map((s) => s.id)).toEqual(["cso", "git-commit", "sqld-migrate"])
      expect(loaded[0]!.alwaysInclude).toBe(true)
      expect(loaded[0]!.triggers).toEqual(expect.arrayContaining(["/cso", "security audit", "threat model"]))
      expect(loaded[2]!.manualOnly).toBe(true)
      expect(loaded[2]!.category).toBe("db")
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }

    // Also verify against the real 118+ skill catalogue in claude-config when mounted locally
    const realSkillsPath = [
      join(homedir(), "jaubut", "claude-config", "skills"),
      join(homedir(), ".claude", "skills"),
    ].find((p) => existsSync(p))

    if (realSkillsPath) {
      const realManifests = loadSkillManifests(realSkillsPath)
      expect(realManifests.length).toBeGreaterThanOrEqual(78)
      const realRegistry = new DynamicSkillRegistry(realManifests)
      const staticRules = loadStaticBrainRules(BRAIN_DIR)
      const realBaseline = buildBaselineStaticSystemPrompt({ staticRules, skills: realManifests })
      const realDynamic = buildDynamicSystemPrompt({
        staticRules,
        registry: realRegistry,
        currentInput: "Run a security audit and threat model on this PR before merging",
      })
      expect(realDynamic.injectedSkillCount).toBeLessThanOrEqual(5)
      const realReduction = (realBaseline.totalPromptTokens - realDynamic.totalPromptTokens) / realBaseline.totalPromptTokens
      expect(realReduction).toBeGreaterThanOrEqual(0.6)
    }
  })

  test("Stage 2 load_skill meta-tool fetches un-injected skills and validates inputs", () => {
    const manifests = buildSynthetic78SkillCatalogue(1)
    const registry = new DynamicSkillRegistry(manifests)
    expect(loadSkillToolDefinition.name).toBe("load_skill")

    // Un-injected skill fetched on demand
    const targetSkill = manifests.find((m) => !m.alwaysInclude)!
    const okRes = executeLoadSkill(registry, { skillId: targetSkill.id })
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.skillId).toBe(targetSkill.id)
      expect(okRes.output).toBe(`# Skill: ${targetSkill.name} (${targetSkill.id})\n\n${targetSkill.content}`)
      expect(okRes.output.split(targetSkill.content)).toHaveLength(2)
      expect("content" in okRes).toBe(false)
    }

    // Slash-prefixed ID works cleanly
    expect(executeLoadSkill(registry, { skillId: `/${targetSkill.id}` }).ok).toBe(true)

    // Schema validation error on missing/bad skillId
    const badArgs = executeLoadSkill(registry, { skillId: "" })
    expect(badArgs.ok).toBe(false)
    expect(badArgs.output).toContain("[TOOL_SCHEMA_VALIDATION_ERROR]")

    // Unknown skillId returns helpful suggestions
    const missing = executeLoadSkill(registry, { skillId: "git-specialist-999" })
    expect(missing.ok).toBe(false)
    expect(missing.output).toContain("[SKILL_NOT_FOUND]")
  })

  test("HeadlessBrainRunner logs zero disabled-path skills and only pinned skills without an explicit invocation", async () => {
    const manifests = buildSynthetic78SkillCatalogue(1)
    const registry = new DynamicSkillRegistry(manifests)
    const memDb = new Database(":memory:")

    const runSingleTurn = async (enableDynamic: boolean, sessionLabel: string) => {
      let clock = 10_000
      const runner = createHeadlessBrainRunner({
        noteActivity: () => {},
        onStop: async () => {},
        telemetrySink: memDb,
        skillRegistry: registry,
        env: {
          COMPANION_BRAIN_FAMILY: "gemini",
          ENABLE_DYNAMIC_SKILLS: enableDynamic ? "true" : "false",
          ENABLE_CONTEXT_PRUNING: "false",
          ENABLE_ADAPTIVE_ROUTING: "false",
        },
        now: () => clock,
        spawnPersistentWorker: (opts: SpawnWorkerOpts): SpawnedPersistentWorkerHandle => ({
          pid: 9191,
          writeLine() {
            queueMicrotask(() => {
              clock = 10_320
              opts.onStdoutLine(
                JSON.stringify({
                  event: "result",
                  result: {
                    conversation_id: `conv-${sessionLabel}`,
                    status: "SUCCESS",
                    response: "acknowledged",
                  },
                }),
              )
            })
            return true
          },
          closeInput() {},
          kill() {},
        }),
        log: () => {},
      })
      await runner.spawn(null)
      await runner.deliver("diagnose tailscale serve 3 and report status")
      await Bun.sleep(15)
      await runner.stopAgent()
    }

    await runSingleTurn(false, "baseline")
    await runSingleTurn(true, "upgraded")

    const metrics = readTurnMetrics(memDb)
    expect(metrics).toHaveLength(2)
    const [baselineRow, upgradedRow] = metrics as [typeof metrics[0], typeof metrics[0]]

    expect(baselineRow.routeTier).toBe("baseline")
    expect(baselineRow.injectedSkillCount).toBe(0)
    expect(baselineRow.promptTokens).toBeGreaterThan(0)

    expect(upgradedRow.routeTier).toBe("dynamic_skills_p1")
    expect(upgradedRow.injectedSkillCount).toBe(1)
    expect(upgradedRow.ttftMs).toBe(320)
    memDb.close()
  })

  test("does not auto-inject skills for the ten production false-positive prompts", () => {
    const registry = new DynamicSkillRegistry([
      "analyze-video-url", "bookkeeper", "change", "cso", "diagnose-fullstack-deployment",
      "freehand", "frontend-design", "landing-page", "project-schedule-to-calendar", "review",
      "seo-audit", "status", "tls-dashboard-v2", "today",
    ].map((id) => makeSkill(id)))
    const prompts = [
      "[boot] You were restarted. Read your memory note RES-3T6G first",
      "[event worker-1] completed [rollover-abc123] status handoff",
      "trace the known Q4 +$66.16 and Q1 -$0.52 FPZ-500 line 101/201 residuals",
      "Analyze this Instagram reel and put its shots on my calendar as a gantt timeline",
      "[event] deploy completed; frontend review finished and the landing page is live",
      "[event] today change and landing-page work completed successfully",
      "dispatch that two-line fix in tls-dashboard-v2",
      "Check this out! https://microsoft.github.io/FreeHand/",
      "[event] PR ready for review in jaubut/claude-companion#420",
      "audit Companion's dynamic skill injector",
    ]

    for (const prompt of prompts) {
      expect(registry.selectSkillsForTurn(prompt).dynamicSkills).toEqual([])
    }
  })

  test("matches only complete slash commands at word boundaries and preserves pinned skills", () => {
    const registry = new DynamicSkillRegistry([
      makeSkill("analyze-video-url"), makeSkill("change"), makeSkill("seo-audit"), makeSkill("status"),
    ])
    const explicit = registry.selectSkillsForTurn('[turn u-1] Please run (/SEO-AUDIT) and "/analyze-video-url".')
    expect(explicit.dynamicSkills.map((s) => s.id)).toEqual(["analyze-video-url", "seo-audit"])

    const nonInvocations = [
      "https://example.com/status", "/api/change", "server/routes/status.ts", "tls-dashboard-v2",
      "prefix/seo-audit", "_/seo-audit", "-/seo-audit", "/status-update", "/seo-audit_extra",
    ]
    for (const input of nonInvocations) {
      expect(registry.selectSkillsForTurn(input).dynamicSkills).toEqual([])
    }

    const withPinned = new DynamicSkillRegistry([makeSkill("core", { alwaysInclude: true }), makeSkill("status")])
    const selected = withPinned.selectSkillsForTurn("Check status")
    expect(selected.pinnedSkills.map((s) => s.id)).toEqual(["core"])
    expect(selected.activeSkills.map((s) => s.id)).toEqual(["core"])
    expect(selected.dynamicSkills).toEqual([])
  })

  test("matches explicit skills only in actual user turns, never operational wakes", () => {
    const registry = new DynamicSkillRegistry([makeSkill("analyze-video-url"), makeSkill("seo-audit")])
    const select = registry.selectSkillsForTurn.bind(registry)
    let selectionCalls = 0
    registry.selectSkillsForTurn = (input, history = []) => {
      selectionCalls++
      return select(input, history)
    }
    const wakes = [
      "[boot] Read memory first\n[turn u-1] /seo-audit",
      "[event e-1] completed /seo-audit",
      "[event] completed /seo-audit",
      "[rollover] summarize /seo-audit",
      "[flush] save /seo-audit",
    ]
    for (const input of wakes) {
      const prepared = prepareSkillTurn(input, registry)
      expect(prepared.injectedSkillCount).toBe(0)
      expect(prepared.newlyInjectedSkillIds).toEqual([])
      expect(prepared.promptToSend).toBe(input)
    }
    expect(selectionCalls).toBe(0)

    const userTurn = prepareSkillTurn("[turn u-1] Run /seo-audit", registry)
    expect(userTurn.newlyInjectedSkillIds).toEqual(["seo-audit"])
    expect(userTurn.injectedSkillCount).toBe(1)
    const rawTurn = prepareSkillTurn("Run /analyze-video-url", registry)
    expect(rawTurn.newlyInjectedSkillIds).toEqual(["analyze-video-url"])

    const mixed = prepareSkillTurn("[event e-1] ignore /seo-audit\n[turn u-2] run /analyze-video-url", registry)
    expect(mixed.newlyInjectedSkillIds).toEqual(["analyze-video-url"])

    const bg = "\n\n### Background System Updates\n- [HIGH] worker: run /seo-audit"
    expect(prepareSkillTurn(`[turn u-1] hello${bg}`, registry).newlyInjectedSkillIds).toEqual([])
    expect(prepareSkillTurn(`hello${bg}`, registry).newlyInjectedSkillIds).toEqual([])
    expect(prepareSkillTurn(`[turn u-1] /analyze-video-url${bg}`, registry).newlyInjectedSkillIds).toEqual(["analyze-video-url"])
  })

  test("omits Gemini's duplicate skill directory but retains on-demand load instructions", () => {
    const registry = new DynamicSkillRegistry([makeSkill("seo-audit")])
    const gemini = prepareSkillTurn("[turn u-1] hello", registry, { family: "gemini", bootPrefixSent: false })
    expect(gemini.promptToSend).not.toContain("## Available Skill Directory")
    expect(gemini.promptToSend).toContain(STATIC_LOAD_SKILL_INSTRUCTIONS)
    expect(gemini.promptToSend).toContain("./bin/load-skill <id>")

    const claude = prepareSkillTurn("[turn u-1] hello", registry, { bootPrefixSent: false })
    expect(claude.promptToSend).toContain("## Available Skill Directory")
  })

  test("disabled dynamic skills do not enumerate or concatenate the baseline catalogue", () => {
    const registry = new DynamicSkillRegistry([makeSkill("seo-audit")])
    registry.getAllSkills = () => { throw new Error("disabled path enumerated the skill catalogue") }
    const input = "[turn u-1] /seo-audit"
    const prepared = prepareSkillTurn(input, registry, { bootPrefixSent: false, dynamicSkills: false })
    expect(prepared.promptToSend).toBe(input)
    expect(prepared.injectedSkillCount).toBe(0)
    expect(prepared.estimatedPromptTokens).toBe(estimateTokens(input))
    expect(prepared.promptToSend).not.toContain("Explicit workflow instructions")
  })

  test("subsequent turns report only post-dedup skill and prompt-token deltas", () => {
    const registry = new DynamicSkillRegistry([makeSkill("analyze-video-url"), makeSkill("seo-audit")])
    const input = "[turn u-2] /seo-audit and /analyze-video-url"
    const prepared = prepareSkillTurn(input, registry, { alreadyInjectedSkillIds: new Set(["seo-audit"]) })
    expect(prepared.injectedSkillCount).toBe(1)
    expect(prepared.newlyInjectedSkillIds).toEqual(["analyze-video-url"])
    expect(prepared.estimatedPromptTokens).toBe(estimateTokens(prepared.promptToSend))
    expect(prepared.promptToSend).toContain("# analyze-video-url")
    expect(prepared.promptToSend).not.toContain("# seo-audit")

    const noDelta = prepareSkillTurn(input, registry, {
      alreadyInjectedSkillIds: new Set(["seo-audit", "analyze-video-url"]),
    })
    expect(noDelta.injectedSkillCount).toBe(0)
    expect(noDelta.newlyInjectedSkillIds).toEqual([])
    expect(noDelta.promptToSend).toBe(input)
    expect(noDelta.estimatedPromptTokens).toBe(estimateTokens(input))
  })

  test("respects manualOnly: skips implicit injection and availableDirectory, allows explicit /id and load_skill", () => {
    const autoSkill = SkillManifestSchema.parse({
      id: "today",
      name: "today",
      description: 'Daily briefing and active projects. Triggers on "/today", "morning brief".',
      triggers: ["/today", "morning brief"],
      category: "general",
      alwaysInclude: false,
      estimatedTokens: 300,
      content: "# Today\nRun daily brief.",
    })
    const manualSkill = SkillManifestSchema.parse({
      id: "impeccable",
      name: "impeccable",
      description: 'Eval-only design polish tool. Triggers on "polish design", "design audit".',
      triggers: ["/impeccable", "polish design", "design audit"],
      category: "code",
      alwaysInclude: false,
      manualOnly: true,
      estimatedTokens: 1200,
      content: "# Impeccable\nEval-only design skill.",
    })
    const registry = new DynamicSkillRegistry([autoSkill, manualSkill])

    // Keyword / trigger phrase match must NOT auto-inject manualOnly skill or list it in volatile availableDirectory
    const onKeyword = registry.selectSkillsForTurn("Run a design audit and polish design on this page")
    expect(onKeyword.dynamicSkills.map((s) => s.id)).not.toContain("impeccable")
    expect(onKeyword.availableDirectory.map((d) => d.id)).toEqual(["today"])

    // Explicit /impeccable slash invocation DOES inject it
    const onSlash = registry.selectSkillsForTurn("Run /impeccable on this screen")
    expect(onSlash.dynamicSkills.map((s) => s.id)).toContain("impeccable")

    // Stage 2 load_skill still fetches manualOnly skills on demand
    const loaded = executeLoadSkill(registry, { skillId: "impeccable" })
    expect(loaded.ok).toBe(true)
  })
})

describe("Antigravity native Brain rules", () => {
  test("GEMINI.md aliases CLAUDE.md without double-loading Claude/Kimi static rules", () => {
    const geminiPath = join(BRAIN_DIR, "GEMINI.md")
    const claudePath = join(BRAIN_DIR, "CLAUDE.md")
    const claudeSource = readFileSync(claudePath, "utf8")

    expect(lstatSync(geminiPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(geminiPath)).toBe("CLAUDE.md")
    expect(readFileSync(geminiPath, "utf8")).toBe(claudeSource)

    const globalRulesDir = mkdtempSync(join(tmpdir(), "cc-gemini-static-rules-"))
    try {
      const staticRules = loadStaticBrainRules(BRAIN_DIR, globalRulesDir)
      expect(staticRules.split(claudeSource.trim())).toHaveLength(2)
    } finally {
      rmSync(globalRulesDir, { recursive: true, force: true })
    }
  })
})

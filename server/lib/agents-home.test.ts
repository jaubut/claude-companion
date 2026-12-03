import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-agents-home-db-")), "test.db")

import { computeReviewState } from "./a2ui-pr-state"
import {
  CLAUDE_REVIEW_NORMAL_FLAG,
  CLAUDE_REVIEW_PAUSED_FLAG,
  KIMI_REVIEW_PAUSED_FLAG,
  agentProfilesDir,
  configRepoCheckoutDir,
  formatHomePath,
  hasStateFlag,
  resolveAgentsHome,
  resolveLegacyStateReadPath,
  resolveStatePath,
  resolveToolPath,
  resolveWritableStatePath,
  rulesDir,
  skillsDir,
  stateDir,
  toolsDir,
} from "./agents-home"
import { agyBrainStatePath, readAgyBrainState } from "./agy-feed"
import { localizeCwd } from "./body-fix"
import { getSharedSkillRegistry, resetSharedSkillRegistryForTests, runBrainLoadSkill } from "./brain-turn-harness"
import { deskStateFile } from "./desk-runner"
import { agentAllowlist } from "./dispatch-tasks"
import { repoMapCandidates } from "./live-repo"
import { listRecentSessions } from "./recent-sessions"
import { defaultRulesDir, defaultSkillsDir, loadRuleDocuments, loadSkillManifests, parseSkillFrontmatter } from "./skill-loader"
import { loadStaticBrainRules, resetStaticBrainRulesCacheForTests } from "./skill-prompt"
import { DynamicSkillRegistry } from "./skill-retrieval"
import { executeLoadSkill } from "./skill-tools"
import { pmAssignPath } from "./tasks-agent-rules"
import { deliveredReceiptsFile, loadTaskRecords, workerReceiptFile, workerStateFile } from "./worker-task-store"
import { memoryDirs } from "../wiring/resolver"

function withTempHome(fn: (home: string) => void | Promise<void>): Promise<void> | void {
  const home = mkdtempSync(join(tmpdir(), "cc-agents-home-"))
  const finish = () => {
    resetSharedSkillRegistryForTests()
    resetStaticBrainRulesCacheForTests()
    rmSync(home, { recursive: true, force: true })
  }
  try {
    const out = fn(home)
    if (out instanceof Promise) return out.finally(finish)
    finish()
  } catch (err) {
    finish()
    throw err
  }
}

describe("agents-home shared resolver & consumers", () => {
  test("(a) post-cutover: ~/.agents with .git present and NO ~/.claude on disk at all", async () => {
    await withTempHome(async (home) => {
      const agents = join(home, ".agents")
      mkdirSync(join(agents, ".git"), { recursive: true })
      mkdirSync(join(agents, "skills", "cso"), { recursive: true })
      mkdirSync(join(agents, "commands"), { recursive: true })
      mkdirSync(join(agents, "rules"), { recursive: true })
      mkdirSync(join(agents, "tools"), { recursive: true })
      mkdirSync(join(agents, "state"), { recursive: true })
      mkdirSync(join(agents, "agents"), { recursive: true })
      mkdirSync(join(agents, "memory"), { recursive: true })

      // Real skill + symlinked skill inside ~/.agents/skills + dangling symlink (must not throw)
      writeFileSync(
        join(agents, "skills", "cso", "SKILL.md"),
        `---\nname: cso\ndescription: Chief Security Officer OWASP audit. Triggers on "/cso", "security audit".\n---\n\n# CSO\nAudit repo.`,
      )
      const externalSkillTarget = join(home, "external-skill-src", "canary")
      mkdirSync(externalSkillTarget, { recursive: true })
      writeFileSync(
        join(externalSkillTarget, "SKILL.md"),
        `---\nname: canary\ndescription: Post-deploy health monitor. Triggers on "/canary", "watch deploy".\n---\n\n# Canary\nMonitor prod.`,
      )
      symlinkSync(externalSkillTarget, join(agents, "skills", "canary"))
      symlinkSync(join(home, "missing-skill-target"), join(agents, "skills", "dangling-skill"))
      writeFileSync(join(agents, "commands", "deploy-check.md"), `---\ndescription: Quick deploy check.\n---\n\nCheck deploy.`)

      // Global always-on rule + path-scoped rule + symlinked rule inside ~/.agents/rules
      writeFileSync(join(agents, "rules", "global-safety.md"), `# Global Safety\nNever force-push main.`)
      writeFileSync(
        join(agents, "rules", "frontend.md"),
        `---\npaths:\n  - "**/*.tsx"\n---\n\n# Frontend\nUse Astro.`,
      )
      const extRule = join(home, "ext-rule.md")
      writeFileSync(extRule, `# Linked Rule\nAlways parameterize SQL.`)
      symlinkSync(extRule, join(agents, "rules", "sql-safety.md"))

      // Tools, state flags, and agent profiles under ~/.agents only
      writeFileSync(join(agents, "tools", "gmail.py"), "# gmail\n")
      writeFileSync(join(agents, "tools", "pm-assign.py"), 'ROUTES = [(r"deploy", "ops")]\n')
      writeFileSync(join(agents, "tools", "repo-map.ts"), "export const REPO_MAP = []\n")
      writeFileSync(join(agents, "state", "claude-review-normal"), "")
      writeFileSync(join(agents, "agents", "builder.md"), "---\nname: builder\n---\n")

      expect(existsSync(join(home, ".claude"))).toBe(false)

      const env = { HOME: home }
      expect(resolveAgentsHome(env, home)).toBe(agents)
      expect(configRepoCheckoutDir(env, home)).toBe(agents)
      expect(skillsDir(env, home)).toBe(join(agents, "skills"))
      expect(rulesDir(env, home)).toBe(join(agents, "rules"))
      expect(toolsDir(env, home)).toBe(join(agents, "tools"))
      expect(stateDir(env, home)).toBe(join(agents, "state"))
      expect(agentProfilesDir(env, home)).toBe(join(agents, "agents"))
      expect(formatHomePath(agents, home)).toBe("~/.agents")

      // Tool & state helpers resolve cleanly under ~/.agents
      expect(resolveToolPath("gmail.py", env, home)).toBe(join(agents, "tools", "gmail.py"))
      expect(pmAssignPath(env)).toBe(join(agents, "tools", "pm-assign.py"))
      expect(repoMapCandidates(env)).toEqual([
        join(agents, "tools", "repo-map.ts"),
        join(agents, "tools", "dispatch-run.ts"),
      ])
      expect(resolveStatePath(CLAUDE_REVIEW_NORMAL_FLAG, env, home)).toBe(join(agents, "state", "claude-review-normal"))
      expect(resolveStatePath(CLAUDE_REVIEW_PAUSED_FLAG, env, home)).toBe(join(agents, "state", "claude-review-paused"))
      expect(resolveStatePath(KIMI_REVIEW_PAUSED_FLAG, env, home)).toBe(join(agents, "state", "kimi-review-paused"))
      expect(hasStateFlag(CLAUDE_REVIEW_NORMAL_FLAG, env, home)).toBe(true)
      expect(hasStateFlag(KIMI_REVIEW_PAUSED_FLAG, env, home)).toBe(false)
      writeFileSync(join(agents, "state", "kimi-review-paused"), "")
      expect(hasStateFlag(KIMI_REVIEW_PAUSED_FLAG, env, home)).toBe(true)
      rmSync(join(agents, "state", "kimi-review-paused"))
      expect(workerStateFile(home, env)).toBe(join(agents, "state", "companion-worker-tasks.json"))
      expect(workerReceiptFile(home, env)).toBe(join(agents, "state", "companion-worker-receipts.json"))
      expect(deliveredReceiptsFile(home, env)).toBe(join(agents, "state", "companion-worker-receipts-delivered.json"))
      expect(deskStateFile(home, env)).toBe(join(agents, "state", "companion-desk-turns.json"))
      expect(agyBrainStatePath(home)).toBe(join(agents, "state", "agy-brain.json"))
      expect(agentAllowlist(agentProfilesDir(env, home))).toEqual(new Set(["claude", "builder"]))
      expect(localizeCwd("~/.claude", home)).toBe(agents)
      expect(memoryDirs(home, env)).toEqual([join(agents, "memory")])

      // Skill loader + DynamicSkillRegistry + Stage 2 load_skill resolve real + symlinked skills cleanly
      expect(defaultSkillsDir(env, home)).toBe(join(agents, "skills"))
      const manifests = loadSkillManifests(defaultSkillsDir(env, home))
      expect(manifests.map((m) => m.id)).toEqual(["canary", "cso", "deploy-check"])
      const registry = getSharedSkillRegistry(defaultSkillsDir(env, home))
      const turnSel = registry.selectSkillsForTurn("Please run /canary to watch deploy")
      expect(turnSel.dynamicSkills.map((s) => s.id)).toContain("canary")
      const loadedSkill = runBrainLoadSkill({ skillId: "cso" }, registry)
      expect(loadedSkill.ok).toBe(true)
      if (loadedSkill.ok) expect(loadedSkill.content).toContain("# CSO")

      // Rules loader + static Brain rules load global + symlinked rules without path-scoped bloat
      expect(defaultRulesDir(env, home)).toBe(join(agents, "rules"))
      const rules = loadRuleDocuments(defaultRulesDir(env, home))
      expect(rules.map((r) => ({ id: r.id, alwaysOn: r.alwaysOn }))).toEqual([
        { id: "frontend", alwaysOn: false },
        { id: "global-safety", alwaysOn: true },
        { id: "sql-safety", alwaysOn: true },
      ])
      const brainDir = join(home, "brain")
      mkdirSync(brainDir, { recursive: true })
      writeFileSync(join(brainDir, "AGENTS.md"), "# Brain Agents")
      const staticBrain = loadStaticBrainRules(brainDir, defaultRulesDir(env, home))
      expect(staticBrain).toContain("# Brain Agents")
      expect(staticBrain).toContain("Never force-push main.")
      expect(staticBrain).toContain("Always parameterize SQL.")
      expect(staticBrain).not.toContain("Use Astro.")

      // Review state honors ~/.agents/state/claude-review-normal with no ~/.claude on disk
      const savedHome = process.env.HOME
      process.env.HOME = home
      try {
        const verdict = computeReviewState(
          [
            { author: { login: "jaubut" }, body: "<!-- review-tier: normal -->" },
            { author: { login: "jaubut" }, body: "🤖 **Auto-review**\nVERDICT: APPROVE\n<!-- reviewed-sha: abc1234 -->" },
          ],
          "abc1234",
          "",
          "jaubut",
          [{ path: "server/lib/foo.ts" }],
        )
        expect(verdict).toBe("approved")
      } finally {
        if (savedHome === undefined) delete process.env.HOME
        else process.env.HOME = savedHome
      }

      // Legacy Claude transcript scanner does not crash when ~/.claude does not exist at all
      expect(await listRecentSessions({ projectsDir: join(home, ".claude", "projects") })).toEqual([])
      expect(readAgyBrainState(home).sessionId).toBe("")
      expect(existsSync(join(home, ".claude"))).toBe(false)
    })
  })

  test("(b) pre-cutover fallback: ~/.agents only has skill symlinks while ~/.claude has .git", () => {
    withTempHome((home) => {
      const agents = join(home, ".agents")
      const claude = join(home, ".claude")
      mkdirSync(join(agents, "skills"), { recursive: true })
      mkdirSync(join(claude, ".git"), { recursive: true })
      mkdirSync(join(claude, "skills", "today"), { recursive: true })
      mkdirSync(join(claude, "skills", "unsymlinked-skill"), { recursive: true })
      mkdirSync(join(claude, "commands"), { recursive: true })
      mkdirSync(join(claude, "rules"), { recursive: true })
      mkdirSync(join(claude, "tools"), { recursive: true })
      mkdirSync(join(claude, "state"), { recursive: true })

      writeFileSync(
        join(claude, "skills", "today", "SKILL.md"),
        `---\nname: today\ndescription: Daily briefing. Triggers on "/today".\n---\n\n# Today\nRun briefing.`,
      )
      writeFileSync(
        join(claude, "skills", "unsymlinked-skill", "SKILL.md"),
        `---\nname: unsymlinked-skill\ndescription: New skill in claude-config before symlink sync.\n---\n\n# Unsymlinked`,
      )
      writeFileSync(join(claude, "commands", "quick-cmd.md"), `---\ndescription: Legacy command.\n---\n\nRun quick cmd.`)
      // Relative symlink from ~/.agents/skills/today -> ../../.claude/skills/today (matches Zettlab pre-cutover layout)
      symlinkSync("../../.claude/skills/today", join(agents, "skills", "today"))

      writeFileSync(join(claude, "rules", "legacy-rule.md"), `# Legacy Rule\nStay strict.`)
      writeFileSync(join(claude, "tools", "gmail.py"), "# legacy gmail\n")
      writeFileSync(join(claude, "state", "claude-review-paused"), "")
      writeFileSync(join(claude, "state", "kimi-review-paused"), "")

      const env = { HOME: home }
      // Root, config checkout, tools, rules, and state fall back to ~/.claude while cutover hasn't run
      expect(resolveAgentsHome(env, home)).toBe(claude)
      expect(configRepoCheckoutDir(env, home)).toBe(claude)
      expect(toolsDir(env, home)).toBe(join(claude, "tools"))
      expect(stateDir(env, home)).toBe(join(claude, "state"))
      expect(rulesDir(env, home)).toBe(join(claude, "rules"))
      expect(formatHomePath(claude, home)).toBe("~/.claude")
      expect(resolveToolPath("gmail.py", env, home)).toBe(join(claude, "tools", "gmail.py"))
      expect(resolveStatePath("claude-review-paused", env, home)).toBe(join(claude, "state", "claude-review-paused"))
      expect(resolveStatePath("kimi-review-paused", env, home)).toBe(join(claude, "state", "kimi-review-paused"))
      expect(hasStateFlag("kimi-review-paused", env, home)).toBe(true)

      // ~/.agents/state takes precedence over ~/.claude/state if both exist
      mkdirSync(join(agents, "state"), { recursive: true })
      writeFileSync(join(agents, "state", "claude-review-paused"), "agents")
      writeFileSync(join(agents, "state", "kimi-review-paused"), "agents")
      expect(resolveStatePath("claude-review-paused", env, home)).toBe(join(agents, "state", "claude-review-paused"))
      expect(resolveStatePath("kimi-review-paused", env, home)).toBe(join(agents, "state", "kimi-review-paused"))

      // Skills already resolve from ~/.agents/skills (following symlinks) and backfill un-symlinked ~/.claude skills
      expect(skillsDir(env, home)).toBe(join(agents, "skills"))
      expect(defaultSkillsDir(env, home)).toBe(join(agents, "skills"))
      const manifests = loadSkillManifests(defaultSkillsDir(env, home))
      expect(manifests.map((m) => m.id)).toEqual(["quick-cmd", "today", "unsymlinked-skill"])
      const reg = new DynamicSkillRegistry(manifests)
      expect(executeLoadSkill(reg, { skillId: "today" }).ok).toBe(true)

      // Rules load from fallback ~/.claude/rules pre-cutover
      const rules = loadRuleDocuments(defaultRulesDir(env, home))
      expect(rules.map((r) => r.id)).toEqual(["legacy-rule"])

      // One-way legacy state read fallback when cutover creates ~/.agents/.git before first state write
      const legacyWorkerTasks = join(claude, "state", "companion-worker-tasks.json")
      writeFileSync(
        legacyWorkerTasks,
        JSON.stringify([
          {
            taskId: "c4ef2fda99b1391b8130bd3aecdc64d4",
            repo: "claude-companion",
            repoDir: join(home, "claude-companion"),
            worktree: join(home, "wt"),
            sessionId: "sid-cutover",
            title: "t",
            builder: "b",
            family: "gemini",
            model: "gemini-3.1-pro",
            branch: "dispatch/c4ef2fda99b1391b8130bd3aecdc64d4",
            status: "running",
            turnCount: 1,
            step: "Running",
            pct: 50,
            result: "",
            prUrl: null,
            error: null,
            startedAt: 1,
            updatedAt: 1,
            completedAt: null,
          },
        ]),
      )
      mkdirSync(join(agents, ".git"), { recursive: true })
      const postCutoverStateFile = resolveWritableStatePath("companion-worker-tasks.json", env, home)
      expect(postCutoverStateFile).toBe(join(agents, "state", "companion-worker-tasks.json"))
      expect(resolveLegacyStateReadPath(postCutoverStateFile)).toBe(legacyWorkerTasks)
      expect(loadTaskRecords(postCutoverStateFile)).toHaveLength(1)
    })
  })

  test("(c) AGENTS_HOME env override pins all directories and never leaks to ~/.claude", () => {
    withTempHome((home) => {
      const custom = join(home, "custom-agents-root")
      const claude = join(home, ".claude")
      mkdirSync(join(custom, "skills", "custom-only"), { recursive: true })
      mkdirSync(join(custom, "rules"), { recursive: true })
      mkdirSync(join(custom, "tools"), { recursive: true })
      mkdirSync(join(custom, "state"), { recursive: true })
      writeFileSync(join(custom, "skills", "custom-only", "SKILL.md"), `---\nname: custom-only\ndescription: Custom env skill.\n---\n\n# Custom`)
      writeFileSync(join(custom, "rules", "custom-rule.md"), `# Custom Rule\nPinned by AGENTS_HOME.`)

      // Even if ~/.claude exists with conflicting files, AGENTS_HOME strictly isolates resolution
      mkdirSync(join(claude, ".git"), { recursive: true })
      mkdirSync(join(claude, "skills", "legacy-only"), { recursive: true })
      mkdirSync(join(claude, "state"), { recursive: true })
      mkdirSync(join(claude, "tools"), { recursive: true })
      writeFileSync(join(claude, "skills", "legacy-only", "SKILL.md"), `---\nname: legacy-only\ndescription: Legacy.\n---\n\n# Legacy`)
      writeFileSync(join(claude, "state", "claude-review-paused"), "legacy")
      writeFileSync(join(claude, "state", "kimi-review-paused"), "legacy")
      writeFileSync(join(claude, "tools", "gmail.py"), "# legacy\n")

      const env = { HOME: home, AGENTS_HOME: `  ${custom}  ` }
      expect(resolveAgentsHome(env, home)).toBe(custom)
      expect(configRepoCheckoutDir(env, home)).toBe(custom)
      expect(skillsDir(env, home)).toBe(join(custom, "skills"))
      expect(rulesDir(env, home)).toBe(join(custom, "rules"))
      expect(toolsDir(env, home)).toBe(join(custom, "tools"))
      expect(stateDir(env, home)).toBe(join(custom, "state"))
      expect(agentProfilesDir(env, home)).toBe(join(custom, "agents"))
      expect(resolveStatePath("claude-review-paused", env, home)).toBe(join(custom, "state", "claude-review-paused"))
      expect(resolveStatePath("kimi-review-paused", env, home)).toBe(join(custom, "state", "kimi-review-paused"))
      expect(hasStateFlag("kimi-review-paused", env, home)).toBe(false)
      expect(resolveToolPath("gmail.py", env, home)).toBe(join(custom, "tools", "gmail.py"))

      const skills = loadSkillManifests(defaultSkillsDir(env, home))
      expect(skills.map((s) => s.id)).toEqual(["custom-only"])
      const rules = loadRuleDocuments(defaultRulesDir(env, home))
      expect(rules.map((r) => r.id)).toEqual(["custom-rule"])
    })
  })

  test("(d) scoped rule frontmatter: scalar paths, unquoted * YAML fallback, globs, alwaysApply: false, and trigger modes stay alwaysOn: false", () => {
    withTempHome((home) => {
      const rules = join(home, ".agents", "rules")
      mkdirSync(join(home, ".agents", ".git"), { recursive: true })
      mkdirSync(rules, { recursive: true })

      // 1) Scalar paths (string, including brace expansion)
      writeFileSync(
        join(rules, "scalar-paths.md"),
        `---\npaths: "src/**/*.{ts,tsx}"\n---\n\n# Scalar Paths\nScoped to TS/TSX.`,
      )
      // 2) Unquoted wildcard globs where Bun.YAML.parse throws on leading `*` alias
      const unquotedRaw = `---\npaths:\n  - **/*.tsx\n  - **/*.jsx\n---\n\n# Unquoted Globs\nReact only.`
      expect(parseSkillFrontmatter(unquotedRaw).yamlFallback).toBe(true)
      writeFileSync(join(rules, "unquoted-wildcard.md"), unquotedRaw)
      // 3) Antigravity `globs` (comma-separated string & unquoted bracket array)
      writeFileSync(
        join(rules, "agy-globs-str.md"),
        `---\nglobs: "**/*.astro, **/*.svelte"\n---\n\n# Astro & Svelte\nWeb components only.`,
      )
      writeFileSync(
        join(rules, "agy-globs-arr.md"),
        `---\nglobs: [**/*.vue, "styles/**/*.css"]\n---\n\n# Vue & CSS\nScoped array.`,
      )
      // 4) `alwaysApply: false` (including fallback with unquoted colon in description)
      writeFileSync(
        join(rules, "always-apply-false.md"),
        `---\ndescription: Manual check: only when requested\nalwaysApply: false\n---\n\n# Not Always Applied\nOpt-in rule.`,
      )
      // 5) `trigger: glob | manual | model_decision`
      writeFileSync(join(rules, "trigger-glob.md"), `---\ntrigger: glob\n---\n\n# Trigger Glob\nScoped by glob trigger.`)
      writeFileSync(join(rules, "trigger-manual.md"), `---\ntrigger: manual\n---\n\n# Trigger Manual\nManual invocation only.`)
      writeFileSync(
        join(rules, "trigger-model.md"),
        `---\ndescription: Reason: model decides\ntrigger: model_decision\n---\n\n# Trigger Model Decision\nModel-selected only.`,
      )
      // 6) Positive controls: `trigger: always_on` (even with empty `globs:`) and `alwaysApply: true`
      writeFileSync(
        join(rules, "trigger-always-on.md"),
        `---\ntrigger: always_on\nglobs:\n---\n\n# Explicit Always On\nInject on every Brain turn.`,
      )

      const docs = loadRuleDocuments(rules)
      const byId = Object.fromEntries(docs.map((d) => [d.id, d]))

      expect(byId["scalar-paths"]).toMatchObject({ alwaysOn: false, paths: ["src/**/*.{ts,tsx}"] })
      expect(byId["unquoted-wildcard"]).toMatchObject({ alwaysOn: false, paths: ["**/*.tsx", "**/*.jsx"] })
      expect(byId["agy-globs-str"]).toMatchObject({ alwaysOn: false, paths: ["**/*.astro", "**/*.svelte"] })
      expect(byId["agy-globs-arr"]).toMatchObject({ alwaysOn: false, paths: ["**/*.vue", "styles/**/*.css"] })
      expect(byId["always-apply-false"]).toMatchObject({ alwaysOn: false, paths: [] })
      expect(byId["trigger-glob"]).toMatchObject({ alwaysOn: false, paths: [] })
      expect(byId["trigger-manual"]).toMatchObject({ alwaysOn: false, paths: [] })
      expect(byId["trigger-model"]).toMatchObject({ alwaysOn: false, paths: [] })
      expect(byId["trigger-always-on"]).toMatchObject({ alwaysOn: true, paths: [] })

      // Verify loadStaticBrainRules injects ONLY trigger-always-on and none of the scoped rules
      const brainDir = join(home, "brain")
      mkdirSync(brainDir, { recursive: true })
      writeFileSync(join(brainDir, "AGENTS.md"), "# Core Brain")
      const staticBrain = loadStaticBrainRules(brainDir, rules)
      expect(staticBrain).toContain("Inject on every Brain turn.")
      for (const excluded of [
        "Scoped to TS/TSX.",
        "React only.",
        "Web components only.",
        "Scoped array.",
        "Opt-in rule.",
        "Scoped by glob trigger.",
        "Manual invocation only.",
        "Model-selected only.",
      ]) {
        expect(staticBrain).not.toContain(excluded)
      }
    })
  })
})

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"

// Shared resolver for the ~/.claude → ~/.agents cutover.
// Companion's own runtime/auth/db root (~/.claude-companion) and Claude CLI's
// own transcript/session roots (~/.claude/projects, ~/.claude/sessions) stay
// separate; skills, rules, tools, state flags, agent profiles and the
// claude-config checkout resolve here so ~/.claude can be retired cleanly.

export type AgentsEnv = Record<string, string | undefined>

function defaultHome(env: AgentsEnv): string {
  return env.HOME?.trim() || homedir()
}

function hasCutoverRoot(home: string): boolean {
  const agents = join(home, ".agents")
  return existsSync(join(agents, ".git")) || existsSync(join(agents, "tools"))
}

/**
 * Keep synthetic `home` arguments in tests isolated from an ambient `process.env.AGENTS_HOME`
 * unless the caller explicitly passed an `env` map or is targeting the real host home.
 */
export function envForHome(home: string, env?: AgentsEnv): AgentsEnv {
  if (env !== undefined) return env
  if (home === homedir() || home === (process.env.HOME?.trim() || homedir())) return process.env
  return { HOME: home }
}

/**
 * Primary config/tools/state home:
 *   1) `env.AGENTS_HOME` when set,
 *   2) `<home>/.agents` once `.agents/.git` or `.agents/tools` exists,
 *   3) `<home>/.claude` fallback while the host has not yet cut over.
 */
export function resolveAgentsHome(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return explicit
  if (hasCutoverRoot(home)) return join(home, ".agents")
  return join(home, ".claude")
}

/**
 * Git checkout directory for `claude-config` auto-deploy and `bin/deploy --repo claude-config`:
 * prefers `<home>/.agents` when `<home>/.agents/.git` exists (or `AGENTS_HOME`), else `<home>/.claude`.
 */
export function configRepoCheckoutDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return explicit
  const agents = join(home, ".agents")
  if (existsSync(join(agents, ".git"))) return agents
  return join(home, ".claude")
}

/**
 * Skills directory: `AGENTS_HOME/skills`, else `<home>/.agents/skills` when it (or the cutover root)
 * already exists, else `<home>/.claude/skills`.
 */
export function skillsDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return join(explicit, "skills")
  const agentsSkills = join(home, ".agents", "skills")
  if (existsSync(agentsSkills) || hasCutoverRoot(home)) return agentsSkills
  return join(home, ".claude", "skills")
}

/**
 * Rules directory: `AGENTS_HOME/rules`, else `<home>/.agents/rules` when it (or the cutover root)
 * exists, else `<home>/.claude/rules`.
 */
export function rulesDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return join(explicit, "rules")
  const agentsRules = join(home, ".agents", "rules")
  if (existsSync(agentsRules) || hasCutoverRoot(home)) return agentsRules
  return join(home, ".claude", "rules")
}

/** Tools directory (`<agentsHome>/tools`). */
export function toolsDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  return join(resolveAgentsHome(env, home), "tools")
}

/** State directory (`<agentsHome>/state`). */
export function stateDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  return join(resolveAgentsHome(env, home), "state")
}

/** Agent profile definitions directory (`<agentsHome>/agents` with `~/.claude/agents` fallback). */
export function agentProfilesDir(env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return join(explicit, "agents")
  const agentsSub = join(home, ".agents", "agents")
  if (existsSync(agentsSub) || hasCutoverRoot(home)) return agentsSub
  return join(home, ".claude", "agents")
}

/**
 * Resolve a tool file (`gmail.py`, `herdr-client.ts`, `pm-assign.py`, `tls-secrets.py`, etc.):
 * checks `~/.agents/tools/<relPath>` first, then `~/.claude/tools/<relPath>` fallback unless `AGENTS_HOME` pins one root.
 */
export function resolveToolPath(relPath: string, env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return join(explicit, "tools", relPath)
  const agentsCandidate = join(home, ".agents", "tools", relPath)
  if (existsSync(agentsCandidate)) return agentsCandidate
  const claudeCandidate = join(home, ".claude", "tools", relPath)
  if (existsSync(claudeCandidate)) return claudeCandidate
  return join(toolsDir(env, home), relPath)
}

export const KIMI_REVIEW_PAUSED_FLAG = "kimi-review-paused"
export const KIMI_REVIEW_NORMAL_FLAG = "kimi-review-normal"
export const CLAUDE_REVIEW_PAUSED_FLAG = "claude-review-paused"
export const CLAUDE_REVIEW_NORMAL_FLAG = "claude-review-normal"

/**
 * Resolve a state flag or state file for reading (`kimi-review-paused`, `kimi-review-normal`, `claude-review-paused`, `claude-review-normal`, etc.):
 * checks `~/.agents/state/<relPath>` first, then `~/.claude/state/<relPath>` fallback unless `AGENTS_HOME` pins one root.
 */
export function resolveStatePath(relPath: string, env: AgentsEnv = process.env, home: string = defaultHome(env)): string {
  const explicit = env.AGENTS_HOME?.trim()
  if (explicit) return join(explicit, "state", relPath)
  const agentsCandidate = join(home, ".agents", "state", relPath)
  if (existsSync(agentsCandidate)) return agentsCandidate
  const claudeCandidate = join(home, ".claude", "state", relPath)
  if (existsSync(claudeCandidate)) return claudeCandidate
  return join(stateDir(env, home), relPath)
}

/** True when a state flag (`kimi-review-paused`, `claude-review-paused`, `claude-review-normal`, etc.) exists on disk. */
export function hasStateFlag(relPath: string, env: AgentsEnv = process.env, home: string = defaultHome(env)): boolean {
  return existsSync(resolveStatePath(relPath, env, home))
}

/** Writable state file path under the active `stateDir` (`~/.agents/state/...` post-cutover, `~/.claude/state/...` pre-cutover). */
export function resolveWritableStatePath(relPath: string, env?: AgentsEnv, home?: string): string {
  const resolvedHome = home ?? defaultHome(env ?? process.env)
  return join(stateDir(envForHome(resolvedHome, env), resolvedHome), relPath)
}

/** When a newly cut-over `~/.agents/state/<file>` has not been written yet, allow one-way read fallback from `~/.claude/state/<file>`. */
export function resolveLegacyStateReadPath(primaryPath: string): string {
  if (existsSync(primaryPath)) return primaryPath
  const agentsSegment = `${sep}.agents${sep}state${sep}`
  if (primaryPath.includes(agentsSegment)) {
    const legacy = primaryPath.replace(agentsSegment, `${sep}.claude${sep}state${sep}`)
    if (existsSync(legacy)) return legacy
  }
  return primaryPath
}

/** Render `<home>/.agents` → `~/.agents`, `<home>/.claude` → `~/.claude`, or the full path when outside `home`. */
export function formatHomePath(targetPath: string, home: string = homedir()): string {
  if (targetPath === home) return "~"
  if (targetPath.startsWith(`${home}${sep}`)) return `~/${targetPath.slice(home.length + 1)}`
  return targetPath
}

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { configRepoCheckoutDir, envForHome } from "../lib/agents-home"
import { BRAIN_AGENT, BRAIN_THREAD, LEAD_PREFIX, brainEnabled, isRoutineLeadAck, leadSlug } from "../lib/brain"
import { isLegacyClaudeBrainModel } from "../lib/brain-model"
import { type ShFn, githubName, isDir, realSh, repoEntriesSafe } from "../lib/live-repo"
import { appendTurn } from "../lib/orchestrator-chat"
import { ensureFolderTrusted, folderTrusted, spawnInTmuxDetached } from "../lib/spawn-session"
import { spawnServerFlags, tmuxArgv } from "../lib/tmux-pane"
import { realDetachedDeps } from "../lib/tmux-spawn-confirm"
import { defaultResolveRepoDir } from "../lib/worker-worktree"

// Repo leads (docs/brain-api.md § Repo leads): one persistent `lead-<repo>` tmux
// session per repo, one pane, following brain/LEAD.md. The server only starts it.

export const DEFAULT_LEAD_MODEL = "gemini-4-carbon-high"

/** Launch args for a Gemini (`agy`) repo lead: read-only file denies live in `.claude/settings.local.json`, passed via `--settings`. */
export const leadArgs = (_name: string): string[] => ["--model", DEFAULT_LEAD_MODEL, "--mode", "auto", "--remote-control", "--settings", ".claude/settings.local.json"]

/** A lead works in its own clone: the sandbox limits its Bash to this tree, so the live checkout and brain/ stay out of reach. */
export const leadDir = (repo: string, home = process.env.HOME || homedir()): string => join(home, "leads", repo)

/** A checkout this host can lead from: the lead's own clone, one the worker supervisor resolves (incl. the dispatch-repos cache), or a REPO_MAP checkout of that GitHub name (what the first spawn clones from). */
export const leadCheckout = (repo: string, home = process.env.HOME || homedir(), entries = repoEntriesSafe()): boolean =>
  isDir(leadDir(repo, home)) || defaultResolveRepoDir(repo, home) !== null || entries.some((e) => githubName(e)?.toLowerCase() === repo.toLowerCase() && isDir(e.path))

const settingsFile = (dir: string): string => join(dir, ".claude", "settings.local.json")

interface LeadSettings {
  model: string
  disableSlashCommands?: boolean
  permissions: { allow: string[]; deny: string[] }
  sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; failIfUnavailable: boolean; excludedCommands: string[]; filesystem: { denyWrite: string[]; denyRead: string[] } }
}

const NO_FILE_TOOLS = [
  "Edit", "Write", "MultiEdit", "NotebookEdit", "EnterPlanMode", "ExitPlanMode",
  "write_file(*)", "edit_file(*)", "mcp(*)", "schedule", "schedule(*)", "swarm(*)",
]

const AGY_LEAD_COMMAND_DENY = [
  "command(*handoff-claim*)",
  "command(*auth.token*)",
  "command(*tls-agent*)",
  "command(*.env*)",
  "command(*credentials*)",
  "command(*.ssh/*)",
  "command(git push*)",
  "command(git commit*)",
  "command(gh pr merge*)",
  "command(rm *)",
  "command(mv *)",
  "command(chmod *)",
  "command(chown *)",
]

/**
 * Project settings for a Gemini (`agy`) repo lead, passed via `--settings .claude/settings.local.json`.
 * Combines `agy`-native deny rules (`read_file(...)`, `write_file(*)`, `edit_file(*)`, `command(...)`)
 * with OS-level sandboxing (`leadSandboxPrefix`) so an auto-approved lead cannot read `handoff-claim.keys`
 * or mutate files outside its allowed runtime dirs.
 */
export function leadSettings(excluded: string[], dir: string): LeadSettings {
  const home = dirname(dirname(dir))
  // A lead that could read the handoff claim keys could mint a claim for any task id (lib/handoff-claim.ts).
  const claimKeys = join(home, ".claude-companion", "handoff-claim.keys")
  const commands = excluded.flatMap((c) => [`command(${c})`, `Bash(${c})`, `Bash(${c.replace(/ \*$/, ":*")})`])
  const allow = [
    "command(~/claude-companion/brain/bin/worker *)",
    "command(~/claude-companion/brain/bin/sessions *)",
    "command(~/claude-companion/brain/bin/pr-update-branch *)",
    `command(${join(home, "claude-companion/brain/bin/worker")} *)`,
    `command(${join(home, "claude-companion/brain/bin/sessions")} *)`,
    `command(${join(home, "claude-companion/brain/bin/pr-update-branch")} *)`,
    "Bash(~/claude-companion/brain/bin/worker:*)",
    "Bash(~/claude-companion/brain/bin/sessions:*)",
    "Bash(~/claude-companion/brain/bin/pr-update-branch:*)",
    `Bash(${join(home, "claude-companion/brain/bin/worker")}:*)`,
    `Bash(${join(home, "claude-companion/brain/bin/sessions")}:*)`,
    `Bash(${join(home, "claude-companion/brain/bin/pr-update-branch")}:*)`,
  ]
  const excludedBins = [
    "~/claude-companion/brain/bin/worker *",
    "~/claude-companion/brain/bin/sessions *",
    "~/claude-companion/brain/bin/pr-update-branch *",
    `${join(home, "claude-companion/brain/bin/worker")} *`,
    `${join(home, "claude-companion/brain/bin/sessions")} *`,
    `${join(home, "claude-companion/brain/bin/pr-update-branch")} *`,
  ]
  const secretPaths = [
    claimKeys,
    join(home, ".claude-companion", "auth.token"),
    join(home, ".claude-companion", ".env"),
    join(home, ".claude-companion", ".env.*"),
    join(home, ".claude-companion", "*.db*"),
    join(home, ".claude-companion", "*.secret"),
    join(home, ".claude-companion", "*.keys"),
    join(home, ".claude-companion", "*credentials*"),
    join(home, ".config", "tls-agent"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".claude", ".credentials.json"),
    join(home, ".codex"),
    "**/.env",
    "**/.env.*",
    "/proc",
  ]
  const readTools = ["read_file", "view_file", "grep_search", "search_file_content", "glob", "find_by_name", "list_dir"]
  const agySecretReads = secretPaths.flatMap((p) => readTools.map((t) => `${t}(${p})`))
  return {
    model: DEFAULT_LEAD_MODEL,
    disableSlashCommands: true,
    permissions: {
      allow,
      deny: [...new Set([...NO_FILE_TOOLS, ...AGY_LEAD_COMMAND_DENY, ...commands, ...agySecretReads, `Read(${claimKeys})`])],
    },
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      excludedCommands: excludedBins,
      filesystem: { denyWrite: [join(dir, ".claude"), join(dir, ".git")], denyRead: [claimKeys] },
    },
  }
}

/**
 * OS-level sandbox wrapper for a Gemini (`agy`) repo lead.
 * - Linux (`bwrap`): mounts `/` read-only (blocking writes to `.claude`, `.git`, `brain/`, and outside `~/leads/<repo>`),
 *   exposes writable binds only for `~/.gemini` + `/tmp` + `$XDG_RUNTIME_DIR`, masks `~/.claude-companion` secrets
 *   via `--tmpfs` (explicitly re-binding `~/.claude-companion/brain/bin` read-only if present while keeping
 *   `~/claude-companion/brain/bin` executable), and masks host secret dirs/files.
 * - macOS (`sandbox-exec`): seatbelt profile denying reads of `~/.claude-companion` secrets (`handoff-claim.keys`, etc.),
 *   explicitly allowing `brain/bin` reads/execs, and allowing writes to `/tmp`, `/private/tmp`, `/private/var/folders`,
 *   `env.TMPDIR`, `/dev`, and `~/.gemini`.
 */
export function leadSandboxPrefix(
  home = homedir(),
  opts: {
    platform?: string
    env?: Record<string, string | undefined>
    exists?: (p: string) => boolean
  } = {},
): string[] {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const companionDir = join(home, ".claude-companion")
  const companionBrainBin = join(companionDir, "brain", "bin")
  const repoBrainBin = join(home, "claude-companion", "brain", "bin")
  const claimKeys = join(companionDir, "handoff-claim.keys")

  if (platform === "darwin") {
    const q = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    const writeAllows = [...new Set([
      "/tmp",
      "/private/tmp",
      "/private/var/folders",
      "/dev",
      join(home, ".gemini"),
      env.TMPDIR ?? "",
    ].filter(Boolean))].map((d) => `(subpath "${q(d)}")`)
    const profile = [
      "(version 1)",
      "(allow default)",
      `(deny file-read* (subpath "${q(companionDir)}") (literal "${q(claimKeys)}"))`,
      `(allow file-read* (subpath "${q(companionBrainBin)}") (subpath "${q(repoBrainBin)}"))`,
      `(deny file-write* (subpath "/"))`,
      `(allow file-write* ${writeAllows.join(" ")})`,
    ].join("\n")
    return ["sandbox-exec", "-p", profile]
  }

  const prefix: string[] = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  const writableDirs = [...new Set([join(home, ".gemini"), "/tmp", env.TMPDIR ?? "", env.XDG_RUNTIME_DIR ?? ""].filter(Boolean))]
  for (const d of writableDirs) {
    if (exists(d)) prefix.push("--bind", d, d)
  }

  // Mask ~/.claude-companion via --tmpfs when the dir exists (hides handoff-claim.keys, auth.token, .env, *.db, *.secret),
  // then explicitly re-bind ~/.claude-companion/brain/bin read-only if present (~/claude-companion/brain/bin is already on --ro-bind / /).
  if (exists(companionDir)) {
    prefix.push("--tmpfs", companionDir)
    if (exists(companionBrainBin)) {
      prefix.push("--ro-bind", companionBrainBin, companionBrainBin)
    }
  } else if (exists(claimKeys)) {
    prefix.push("--ro-bind", "/dev/null", claimKeys)
  }

  for (const d of [join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".config", "tls-agent"), join(home, ".codex")]) {
    if (exists(d)) prefix.push("--tmpfs", d)
  }
  const claudeCreds = join(home, ".claude", ".credentials.json")
  if (exists(claudeCreds)) prefix.push("--ro-bind", "/dev/null", claudeCreds)

  prefix.push("--")
  return prefix
}

/** The user's `sandbox.excludedCommands`. Thrown on an unreadable file: a lead without the full deny list doesn't start. */
function excludedCommands(home: string): string[] {
  const candidates = [...new Set([join(configRepoCheckoutDir(envForHome(home), home), "settings.json"), join(home, ".claude", "settings.json")])]
  let lastErr: unknown = new Error("missing settings.json")
  for (const file of candidates) {
    try {
      const s = JSON.parse(readFileSync(file, "utf8")) as { sandbox?: { excludedCommands?: string[] } }
      return s.sandbox?.excludedCommands ?? []
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`user settings unreadable: ${(lastErr as Error)?.message ?? lastErr}`)
}

/**
 * Running with settings the server wrote: a missing or tampered file doesn't count.
 * When a previous server version wrote valid sandbox + deny settings and `leadSettings` evolved
 * (e.g., model or allowlist updates), refresh `settings.local.json` in place so live leads keep their context.
 * Thrown when the user settings can't be read: that proves nothing either way, so the caller stops nothing and starts nothing.
 */
export function leadIsolated(repo: string, home = homedir(), excluded: (home: string) => string[] = excludedCommands): boolean {
  const dir = leadDir(repo, home)
  const expected = leadSettings(excluded(home), dir)
  const want = JSON.stringify(expected, null, 2)
  try {
    const raw = readFileSync(settingsFile(dir), "utf8")
    if (raw === want) return true
    const cur = JSON.parse(raw) as Partial<LeadSettings>
    const sb = cur.sandbox
    const deny = cur.permissions?.deny
    const dw = sb?.filesystem?.denyWrite
    if (
      typeof cur.model !== "string" ||
      isLegacyClaudeBrainModel(cur.model) ||
      sb?.enabled !== true ||
      sb.allowUnsandboxedCommands !== false ||
      sb.failIfUnavailable !== true ||
      !Array.isArray(dw) ||
      !expected.sandbox.filesystem.denyWrite.every((p) => dw.includes(p)) ||
      !Array.isArray(deny) ||
      // Every security deny (including write_file(*), edit_file(*), and agy-native read_file/command secret denies)
      // must already be enforced: a legacy Claude lead must fail isolation so ensure() kills and respawns it on agy.
      !expected.permissions.deny.every((d) => deny.includes(d))
    ) {
      return false
    }
    writeFileSync(settingsFile(dir), want)
    return true
  } catch {
    return false
  }
}

const CLONE_MS = 120_000

/** A fresh shallow clone each spawn: the server never runs git in a tree a lead could write, and a tampered tree doesn't survive. */
export async function prepareLeadDir(repo: string, home: string, sh: ShFn, trust: (dir: string) => boolean, excluded: (home: string) => string[] = excludedCommands): Promise<{ ok: true; dir: string } | { ok: false; error: string }> {
  const slug = leadSlug(repo)
  if (!slug) return { ok: false, error: `no lead for ${repo}` }
  const dir = leadDir(repo, home)
  try {
    const settings = leadSettings(excluded(home), dir)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dirname(dir), { recursive: true })
    const clone = await sh("git", ["clone", "-q", "--depth", "1", `https://github.com/${slug}.git`, dir], { cwd: home, timeoutMs: CLONE_MS })
    if (!clone.ok) return { ok: false, error: `lead clone failed: ${clone.err.trim().slice(0, 160)}` }
    mkdirSync(join(dir, ".claude"), { recursive: true })
    writeFileSync(settingsFile(dir), JSON.stringify(settings, null, 2))
  } catch (err) {
    return { ok: false, error: `lead setup failed: ${(err as Error)?.message ?? err}`.slice(0, 200) }
  }
  return trust(dir) ? { ok: true, dir } : { ok: false, error: "lead setup failed: clone not trusted, it would stall at the trust dialog" }
}

export interface BrainLead {
  ensure(repo: string, name: string): Promise<{ ok: boolean; name: string; state: string; error?: string }>
}

const runtimeLeadStarting = new Set<string>()

export const brainLead: BrainLead = {
  async ensure(repo: string, name: string): Promise<{ ok: boolean; name: string; state: string; error?: string }> {
    if (runtimeLeadStarting.has(repo)) return { ok: true, name, state: "starting" }
    runtimeLeadStarting.add(repo)
    try {
      const has = await realDetachedDeps.run([...tmuxArgv(), ...spawnServerFlags(), "has-session", "-t", `=${name}`], 3_000)
      const live = has.code === 0
      if (live && leadIsolated(repo)) return { ok: true, name, state: "running" }
      if (live) {
        await realDetachedDeps.run([...tmuxArgv(), ...spawnServerFlags(), "kill-session", "-t", `=${name}`], 3_000)
      }
      const out = await prepareLeadDir(repo, homedir(), realSh, (dir) => { ensureFolderTrusted(dir); return folderTrusted(dir) })
      if (!out.ok) return { ok: false, name, state: "down", error: out.error }
      const sandboxPrefix = leadSandboxPrefix(homedir())
      const spawned = await spawnInTmuxDetached(out.dir, "gemini", { COMPANION_TASK_ID: name }, realDetachedDeps, {
        name,
        args: leadArgs(name),
        sandboxPrefix,
      })
      return spawned.ok ? { ok: true, name, state: "started" } : { ok: false, name, state: "down", error: spawned.error }
    } catch (err) {
      return { ok: false, name, state: "down", error: (err as Error)?.message ?? String(err) }
    } finally {
      runtimeLeadStarting.delete(repo)
    }
  },
}

// ── Brain ↔ Agent Relay (bridges headless brain's ephemeral sockets without noisy UI turns or ACK ping-pong) ──

/**
 * Enqueue an internal `[event]` turn from an agent (`lead-<repo>` or peer session) into the brain thread.
 * Routine ACKs (`ack ...`, `noted`, `on it`) are dropped so they don't burn a 230k-token Brain turn,
 * and `orchEmit` is not called so raw `[from ...]` lines never appear as Brain chat bubbles on the phone.
 */
export function relayToBrainThread(sender: string, message: string, _sessionId?: string): boolean {
  const clean = message.trim()
  if (!clean || isRoutineLeadAck(clean)) return false
  const from = sender.trim() || "agent"
  appendTurn("orchestrator", `[from ${from}] ${clean}`, null, BRAIN_THREAD)
  return true
}

/**
 * Intercept `SendMessage` tool calls from non-brain sessions aimed at `brain`, `brain-*` (auto-suffixed headless
 * `claude -p` names like `brain-eb`), or a dead `uds:/run/user/.../cc-socks/<pid>.sock` from a finished headless brain turn.
 */
export function maybeRelaySendMessageToBrain(opts: {
  tool: string
  input: Record<string, unknown>
  senderTaskId?: string | null
  senderLabel?: string | null
  sessionId?: string
  enabled?: boolean
}): boolean {
  if ((opts.enabled ?? brainEnabled()) !== true) return false
  if (opts.tool !== "SendMessage") return false
  const senderTask = (opts.senderTaskId ?? "").trim()
  if (senderTask === BRAIN_AGENT) return false
  const to = (typeof opts.input.to === "string" ? opts.input.to : typeof opts.input.recipient === "string" ? opts.input.recipient : "").trim()
  const msg = (typeof opts.input.message === "string" ? opts.input.message : typeof opts.input.content === "string" ? opts.input.content : "").trim()
  if (!to || !msg) return false
  const isBrainName = to === BRAIN_AGENT || to.startsWith(`${BRAIN_AGENT}-`)
  const isDeadUds = to.startsWith("uds:") && (senderTask.startsWith(LEAD_PREFIX) || !existsSync(to.slice(4)))
  if (!isBrainName && !isDeadUds) return false
  const sender = senderTask || (opts.senderLabel ?? "").trim() || "agent"
  return relayToBrainThread(sender, msg, opts.sessionId)
}

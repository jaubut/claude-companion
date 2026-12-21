import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseCliResult } from "./cli-json"
import { resolveClaudeBin } from "./receipt-sonnet"
import { agyBin, agyWorkerSettings, buildHeadlessGeminiArgs, parseStreamJsonLine } from "./worker-invocation"

// One hardened, read-only headless runner (shared by the Body investigator,
// resolver, and the front door's quick_look). Defaults to Gemini (`agy`) with
// translated agy-native permissions + Linux bwrap read-only OS sandbox; keeps
// the legacy `claude -p` path only when an explicit legacy Claude model is set.

export interface ReadonlySpec {
  model: string
  /** --setting-sources value. Default "project,local" (the empty investigate cwd has neither); "" = no settings file at all. */
  settingSources?: string
  system: string
  /** --tools value, e.g. "Read,Grep,Glob,Bash". */
  tools: string
  /** Extra readable roots; [] = the cwd only. */
  addDirs: string[]
  allowed: readonly string[]
  disallowed: readonly string[]
}

export const SECRET_PATHS: readonly string[] = ["~/.config/tls-agent/**", "~/.claude-companion/auth.token", "~/.claude-companion/handoff-claim.keys", "~/.claude-companion/.env", "**/.env",
  "**/.env.*", "~/.ssh/**", "~/.claude/.credentials.json", "~/.aws/**", "~/.config/gh/**", "~/.netrc", "**/*.pem", "**/*.p8", "**/*.p12", "/proc/**"]

/** Denied in every read-only run: writes, secret reads (Read or Bash), flags that turn a read into a write. */
export const BASE_DISALLOWED: readonly string[] = [
  "Edit", "Write", "NotebookEdit",
  ...SECRET_PATHS.map((p) => `Read(${p})`),
  "Bash(*tls-agent*)", "Bash(*.env*)", "Bash(*auth.token*)", "Bash(*handoff-claim*)", "Bash(*credentials*)", "Bash(*.ssh/*)", "Bash(*environ*)", "Bash(*secrets*)",
  "Bash(curl * -X*)", "Bash(curl * --request*)", "Bash(curl * -d*)", "Bash(curl * --data*)", "Bash(curl * -F*)", "Bash(curl * --form*)",
  "Bash(curl * -T*)", "Bash(curl * --upload*)", "Bash(curl * -o*)", "Bash(curl * -O*)", "Bash(curl * --output*)",
  "Bash(git *--output*)",
]

const AGY_MUTATING_DENY: readonly string[] = [
  "write_file(*)",
  "edit_file(*)",
  "mcp(*)",
  "invoke_subagent(*)",
  "define_subagent(*)",
  "manage_subagents(*)",
  "run_workflow(*)",
  "swarm(*)",
  "schedule(*)",
  "schedule",
  "ask_question(*)",
  "search_web(*)",
]

const AGY_MUTATING_COMMAND_DENY: readonly string[] = [
  "command(rm *)",
  "command(mv *)",
  "command(cp *)",
  "command(chmod *)",
  "command(chown *)",
  "command(tee *)",
  "command(dd *)",
  "command(git commit*)",
  "command(git push*)",
  "command(git reset*)",
  "command(git checkout*)",
]

function expandHomePath(p: string, home: string): string {
  return p.startsWith("~/") ? join(home, p.slice(2)) : p
}

function dedup(items: readonly string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

/** Translate a Claude-style ReadonlySpec into strict `agy`-native permission settings JSON. */
export function buildAgyReadonlySettings(
  spec: ReadonlySpec,
  opts: { home?: string; cwd?: string } = {},
): string {
  const home = opts.home ?? (process.env.HOME || homedir())
  const tools = new Set(spec.tools.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))
  const allowBash = tools.has("bash")
  const allowRead = tools.has("read") || tools.has("grep") || tools.has("glob")

  let workerDeny: string[] = []
  try {
    workerDeny = (JSON.parse(agyWorkerSettings(home)) as { permissions?: { deny?: string[] } }).permissions?.deny ?? []
  } catch {
    workerDeny = ["mcp(*)"]
  }
  const secretReads = [
    ...workerDeny,
    "read_file(.env)",
    "read_file(.env.*)",
    "read_file(**/.env)",
    "read_file(**/.env.*)",
    `read_file(${join(home, ".claude-companion", "*")})`,
    `read_file(${join(home, ".ssh", "*")})`,
    `read_file(${join(home, ".config", "*")})`,
    `read_file(${join(home, ".netrc")})`,
    "read_file(**/*.pem)",
    "read_file(**/*.key)",
    "read_file(**/*.p8)",
    "read_file(**/*.p12)",
    "read_file(**/*credentials*)",
    ...(opts.cwd ? [`read_file(${join(opts.cwd, ".env")})`, `read_file(${join(opts.cwd, ".env.*")})`] : []),
  ]

  const allow: string[] = []
  const deny: string[] = [...AGY_MUTATING_DENY, ...secretReads]

  if (!allowRead) deny.push("read_file(*)")
  if (!allowBash) {
    deny.push("run_command(*)", "command(*)")
  } else {
    deny.push(...AGY_MUTATING_COMMAND_DENY)
    for (const rule of spec.allowed) {
      const m = /^Bash\((.+)\)$/.exec(rule)
      if (m) allow.push(`command(${m[1]!})`)
    }
  }

  for (const rule of spec.disallowed) {
    const readMatch = /^Read\((.+)\)$/.exec(rule)
    if (readMatch) {
      const target = readMatch[1]!
      deny.push(`read_file(${expandHomePath(target, home)})`)
      if (target.startsWith("~/")) deny.push(`read_file(${target})`)
      continue
    }
    const bashMatch = /^Bash\((.+)\)$/.exec(rule)
    if (bashMatch) deny.push(`command(${bashMatch[1]!})`)
  }

  const permissions = allow.length > 0
    ? { allow: dedup(allow), deny: dedup(deny) }
    : { deny: dedup(deny) }
  return JSON.stringify({ disableSlashCommands: true, disableAllHooks: true, permissions })
}

/** Build the `agy` CLI argv for a read-only run. Never forwards Claude's `--add-dir` roots (`spec.addDirs`). */
export function buildAgyReadonlyArgs(
  bin: string,
  prompt: string,
  spec: ReadonlySpec,
  opts: { home?: string; cwd?: string; onTempDir?: (dir: string) => void } = {},
): string[] {
  const settings = buildAgyReadonlySettings(spec, opts)
  const args = buildHeadlessGeminiArgs({
    prompt: `[System: ${spec.system}]\n\n${prompt}`,
    sessionId: "",
    resume: false,
    mode: "plan",
    model: spec.model,
    settings,
    onTempDir: opts.onTempDir,
  })
  return [bin, "--disable-slash-commands", ...args]
}

/** Wrap a read-only `agy` argv in a Linux `bwrap` OS sandbox (root FS read-only, secret dirs/files masked). */
export function wrapAgyReadonlySandbox(
  argv: string[],
  opts: {
    home?: string
    cwd?: string
    env?: Record<string, string | undefined>
    platform?: string
    bwrapBin?: string | null
    exists?: (p: string) => boolean
    readdir?: (p: string) => string[]
  } = {},
): string[] {
  const platform = opts.platform ?? process.platform
  if (platform !== "linux") return argv
  const bwrap = opts.bwrapBin !== undefined ? opts.bwrapBin : Bun.which("bwrap")
  if (!bwrap) return argv

  const home = opts.home ?? (process.env.HOME || homedir())
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const listDir = opts.readdir ?? ((p: string) => { try { return readdirSync(p) } catch { return [] } })

  const prefix: string[] = [bwrap, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  const writableDirs = dedup([
    join(home, ".gemini"),
    "/tmp",
    env.TMPDIR ?? "",
    env.XDG_RUNTIME_DIR ?? "",
  ])
  for (const dir of writableDirs) {
    if (exists(dir)) prefix.push("--bind", dir, dir)
  }

  const maskedDirs = [
    join(home, ".claude-companion"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config", "tls-agent"),
    join(home, ".config", "gh"),
    join(home, ".codex"),
  ]
  for (const dir of maskedDirs) {
    if (exists(dir)) prefix.push("--tmpfs", dir)
  }

  const maskedFiles = [
    join(home, ".claude", ".credentials.json"),
    join(home, ".netrc"),
  ]
  if (opts.cwd && exists(opts.cwd)) {
    for (const entry of listDir(opts.cwd)) {
      if (entry === ".env" || entry.startsWith(".env.")) maskedFiles.push(join(opts.cwd, entry))
    }
  }
  for (const file of dedup(maskedFiles)) {
    if (exists(file)) prefix.push("--ro-bind", "/dev/null", file)
  }

  return [...prefix, "--", ...argv]
}

export function readonlyArgs(bin: string, spec: ReadonlySpec): string[] {
  return [
    bin, "-p", "--model", spec.model, "--output-format", "json",
    "--setting-sources", spec.settingSources ?? "project,local",
    "--settings", JSON.stringify({ disableAllHooks: true }),
    "--strict-mcp-config",
    "--permission-mode", "dontAsk",
    "--no-session-persistence",
    "--append-system-prompt", spec.system,
    "--tools", spec.tools,
    ...(spec.addDirs.length ? ["--add-dir", ...spec.addDirs] : []),
    "--allowedTools", ...spec.allowed,
    "--disallowedTools", ...spec.disallowed,
  ]
}

const ENV_KEEP = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DOCKER_HOST"]

/** Allowlisted child env: no notes DB / Companion / broker tokens ever reach the child. */
export function readonlyEnv(env: Record<string, string | undefined> = process.env, home: string = process.env.HOME || homedir()): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of ENV_KEEP) if (env[k]) out[k] = env[k]!
  for (const [k, v] of Object.entries(env)) if (v && /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR)$/.test(k)) out[k] = v
  out.HOME ??= home
  out.PATH = [join(home, ".local/bin"), join(home, ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":")
  out.TERM = "dumb"
  return out
}

/** The one empty, stable cwd (the CLI leaves an empty ~/.claude/projects/<cwd>/memory per distinct cwd). */
export function readonlyCwd(home: string = process.env.HOME || homedir()): string {
  return join(home, ".claude-companion", "investigate")
}

export type ReadonlyRun = { ok: true; text: string } | { ok: false; error: string }

function timeoutText(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `timed out after ${ms / 60_000} min` : `timed out after ${Math.round(ms / 1000)} s`
}

function isLegacyClaudeModel(model: string): boolean {
  return /^(?:claude(?:[- ]|$)|(?:opus|sonnet|haiku|fable)(?:\b|$))/i.test(model.trim())
}

function parseAgyReadonlyResult(out: string): string | null {
  let resultText = ""
  let assistantText = ""
  for (const line of out.split("\n")) {
    const ev = parseStreamJsonLine(line)
    if (!ev) continue
    if (ev.resultText && !ev.isError) resultText = ev.resultText
    if (ev.assistantText) assistantText += ev.textDelta ? ev.assistantText : (assistantText ? `\n${ev.assistantText}` : ev.assistantText)
  }
  const captured = (resultText || assistantText).trim()
  return captured || parseCliResult(out)
}

/** Spawn a read-only headless run (Gemini `agy` by default; `claude -p` only for explicit legacy Claude model overrides). Never throws. */
export async function runReadonlyClaude(prompt: string, spec: ReadonlySpec, opts: { timeoutMs: number; cwd?: string }): Promise<ReadonlyRun> {
  const useClaude = isLegacyClaudeModel(spec.model)
  const bin = useClaude ? resolveClaudeBin() : agyBin()
  if (!bin) return { ok: false, error: useClaude ? "claude binary not found" : "agy binary not found" }
  let tempDir: string | null = null
  let proc: ReturnType<typeof Bun.spawn>
  try {
    const cwd = opts.cwd ?? readonlyCwd()
    mkdirSync(cwd, { recursive: true })
    const env = { ...readonlyEnv(), DISPATCH_HEADLESS: "1" }
    if (useClaude) {
      proc = Bun.spawn(readonlyArgs(bin, spec), { cwd, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" })
    } else {
      const agyArgv = buildAgyReadonlyArgs(bin, prompt, spec, {
        cwd,
        onTempDir: (d) => { tempDir = d },
      })
      const sandboxedArgv = wrapAgyReadonlySandbox(agyArgv, { cwd, env })
      proc = Bun.spawn(sandboxedArgv, { cwd, env, stdout: "pipe", stderr: "pipe" })
    }
  } catch {
    if (tempDir) try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best-effort */ }
    return { ok: false, error: "spawn failed" }
  }
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; try { proc.kill() } catch { /* gone */ } }, opts.timeoutMs)
  try {
    const [out] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()])
    const code = await proc.exited
    if (timedOut) return { ok: false, error: timeoutText(opts.timeoutMs) }
    if (code !== 0) return { ok: false, error: `${useClaude ? "claude" : "agy"} exited ${code}` }
    const text = useClaude ? parseCliResult(out) : parseAgyReadonlyResult(out)
    return text === null ? { ok: false, error: `no result in ${useClaude ? "claude" : "agy"} output` } : { ok: true, text }
  } catch {
    return { ok: false, error: `${useClaude ? "claude" : "agy"} run crashed` }
  } finally {
    clearTimeout(timer)
    if (tempDir) try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
}

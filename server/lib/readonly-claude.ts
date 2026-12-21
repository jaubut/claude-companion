import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseCliResult } from "./cli-json"
import { resolveClaudeBin } from "./receipt-sonnet"
import { agyBin, agyWorkerSettings, buildPersistentGeminiArgs, formatGeminiStreamInput, parseStreamJsonLine } from "./worker-invocation"

// One hardened, read-only headless runner (shared by the Body investigator,
// resolver, and the front door's quick_look). Defaults to Gemini (`agy`) with
// translated agy-native permissions + OS sandbox (`bwrap` on Linux,
// `sandbox-exec` on macOS) and stdin prompt delivery; keeps the legacy
// `claude -p` path only when an explicit legacy Claude model is set.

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

const AGY_READ_TOOLS = [
  "read_file",
  "view_file",
  "grep_search",
  "search_file_content",
  "glob",
  "find_by_name",
  "list_dir",
] as const

const AGY_MUTATING_DENY: readonly string[] = [
  "write_file(*)",
  "edit_file(*)",
  "mcp(*)",
  "call_mcp_tool(*)",
  "list_resources(*)",
  "read_resource(*)",
  "read_url_content(*)",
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
  "run_command(rm *)",
  "command(mv *)",
  "run_command(mv *)",
  "command(cp *)",
  "run_command(cp *)",
  "command(chmod *)",
  "run_command(chmod *)",
  "command(chown *)",
  "run_command(chown *)",
  "command(tee *)",
  "run_command(tee *)",
  "command(dd *)",
  "run_command(dd *)",
  "command(git commit*)",
  "run_command(git commit*)",
  "command(git push*)",
  "run_command(git push*)",
  "command(git reset*)",
  "run_command(git reset*)",
  "command(git checkout*)",
  "run_command(git checkout*)",
]

function expandHomePath(p: string, home: string): string {
  return p.startsWith("~/") ? join(home, p.slice(2)) : p
}

function dedup(items: readonly string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

/** Normalize Claude `Bash(cmd:*)` colon wildcards to agy `cmd *` patterns. */
function normalizeClaudeBashPattern(pattern: string): string {
  return pattern.replace(/:(\*)$/, " $1")
}

function readAliasRules(pathPattern: string): string[] {
  return AGY_READ_TOOLS.map((tool) => `${tool}(${pathPattern})`)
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
  const workerReadPaths = workerDeny
    .map((rule) => /^read_file\((.+)\)$/.exec(rule)?.[1] ?? null)
    .filter((p): p is string => !!p)

  const secretPathPatterns = dedup([
    ...workerReadPaths,
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
    join(home, ".claude-companion", "*"),
    join(home, ".ssh", "*"),
    join(home, ".config", "*"),
    join(home, ".netrc"),
    "**/*.pem",
    "**/*.key",
    "**/*.p8",
    "**/*.p12",
    "**/*credentials*",
    ...(opts.cwd ? [join(opts.cwd, ".env"), join(opts.cwd, ".env.*")] : []),
  ])

  const allow: string[] = []
  const deny: string[] = [
    ...AGY_MUTATING_DENY,
    ...workerDeny,
    ...secretPathPatterns.flatMap(readAliasRules),
  ]

  if (!allowRead) {
    deny.push(...AGY_READ_TOOLS.map((tool) => `${tool}(*)`))
  }
  if (!allowBash) {
    deny.push("run_command(*)", "command(*)")
  } else {
    deny.push(...AGY_MUTATING_COMMAND_DENY)
    for (const rule of spec.allowed) {
      const m = /^Bash\((.+)\)$/.exec(rule)
      if (m) {
        const norm = normalizeClaudeBashPattern(m[1]!)
        allow.push(`command(${norm})`, `run_command(${norm})`)
      }
    }
  }

  for (const rule of spec.disallowed) {
    const readMatch = /^Read\((.+)\)$/.exec(rule)
    if (readMatch) {
      const target = readMatch[1]!
      deny.push(...readAliasRules(expandHomePath(target, home)))
      if (target.startsWith("~/")) deny.push(...readAliasRules(target))
      continue
    }
    const bashMatch = /^Bash\((.+)\)$/.exec(rule)
    if (bashMatch) {
      const norm = normalizeClaudeBashPattern(bashMatch[1]!)
      deny.push(`command(${norm})`, `run_command(${norm})`)
    }
  }

  const permissions = allow.length > 0
    ? { allow: dedup(allow), deny: dedup(deny) }
    : { deny: dedup(deny) }
  return JSON.stringify({ disableSlashCommands: true, disableAllHooks: true, permissions })
}

/** Format the prompt + system instruction as an `agy --input-format stream-json` stdin payload. */
export function formatAgyReadonlyStdin(prompt: string, spec: Pick<ReadonlySpec, "system">): string {
  return formatGeminiStreamInput(`[System: ${spec.system}]\n\n${prompt}`)
}

/** Build the `agy` CLI argv for a read-only run using stdin prompt delivery (`--print= --input-format stream-json`). Never forwards Claude's `--add-dir` roots (`spec.addDirs`). */
export function buildAgyReadonlyArgs(
  bin: string,
  _prompt: string,
  spec: ReadonlySpec,
  opts: { home?: string; cwd?: string } = {},
): string[] {
  const settings = buildAgyReadonlySettings(spec, opts)
  const args = buildPersistentGeminiArgs({
    mode: "plan",
    model: spec.model,
    settings,
  })
  return [bin, "--disable-slash-commands", ...args]
}

/** Wrap a read-only `agy` argv in an OS sandbox (`bwrap` on Linux, `sandbox-exec` on macOS): root FS read-only, secret dirs/files masked, valid `--chdir`. */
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
  const home = opts.home ?? (process.env.HOME || homedir())
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const listDir = opts.readdir ?? ((p: string) => { try { return readdirSync(p) } catch { return [] } })

  const maskedDirs = [
    join(home, ".claude-companion"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config", "tls-agent"),
    join(home, ".config", "gh"),
    join(home, ".codex"),
  ]
  const maskedFiles = [
    join(home, ".claude", ".credentials.json"),
    join(home, ".netrc"),
  ]
  if (opts.cwd && exists(opts.cwd)) {
    for (const entry of listDir(opts.cwd)) {
      if (entry === ".env" || entry.startsWith(".env.")) maskedFiles.push(join(opts.cwd, entry))
    }
  }

  if (platform === "darwin") {
    const q = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    const readDenies = [
      ...maskedDirs.map((d) => `(subpath "${q(d)}")`),
      ...dedup(maskedFiles).map((f) => `(literal "${q(f)}")`),
      ...(opts.cwd ? [`(literal "${q(join(opts.cwd, ".env"))}")`, `(regex #"^${q(opts.cwd)}/\\.env\\..*$")`] : []),
    ]
    const writeAllows = dedup([
      "/tmp",
      "/private/tmp",
      "/private/var/folders",
      "/dev",
      join(home, ".gemini"),
      env.TMPDIR ?? "",
    ]).map((d) => `(subpath "${q(d)}")`)
    const profile = [
      "(version 1)",
      "(allow default)",
      `(deny file-read* ${readDenies.join(" ")})`,
      `(deny file-write* (subpath "/"))`,
      `(allow file-write* ${writeAllows.join(" ")})`,
    ].join("\n")
    return ["sandbox-exec", "-p", profile, ...argv]
  }

  if (platform !== "linux") return argv
  const bwrap = opts.bwrapBin !== undefined ? opts.bwrapBin : Bun.which("bwrap")
  if (!bwrap) return argv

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

  for (const dir of maskedDirs) {
    if (exists(dir)) prefix.push("--tmpfs", dir)
  }

  for (const file of dedup(maskedFiles)) {
    if (exists(file)) prefix.push("--ro-bind", "/dev/null", file)
  }

  // Ensure cwd is always present inside the mount namespace (never wiped by --tmpfs over ~/.claude-companion)
  if (opts.cwd) {
    const companionDir = join(home, ".claude-companion")
    if (opts.cwd === companionDir || opts.cwd.startsWith(`${companionDir}/`)) {
      prefix.push("--dir", opts.cwd)
    }
    prefix.push("--chdir", opts.cwd)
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

/** The legacy default cwd path (for Claude-mode compat; Gemini runs allocate an isolated empty temp cwd outside ~/.claude-companion). */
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
  let emptyCwd: string | null = null
  let proc: ReturnType<typeof Bun.spawn>
  try {
    const env = { ...readonlyEnv(), DISPATCH_HEADLESS: "1" }
    if (useClaude) {
      const cwd = opts.cwd ?? readonlyCwd()
      mkdirSync(cwd, { recursive: true })
      proc = Bun.spawn(readonlyArgs(bin, spec), { cwd, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" })
    } else {
      // Allocate an isolated empty temp cwd outside ~/.claude-companion when no repo cwd is given
      // (or when caller passed the legacy ~/.claude-companion/investigate default) so --tmpfs ~/.claude-companion never wipes cwd.
      const defaultLegacy = readonlyCwd()
      const useTempCwd = !opts.cwd || opts.cwd === defaultLegacy || opts.cwd.startsWith(`${join(process.env.HOME || homedir(), ".claude-companion")}/`)
      const cwd = useTempCwd ? (emptyCwd = mkdtempSync(join(tmpdir(), "companion-readonly-"))) : opts.cwd!
      if (emptyCwd) chmodSync(emptyCwd, 0o700)
      else mkdirSync(cwd, { recursive: true })
      const agyArgv = buildAgyReadonlyArgs(bin, prompt, spec, { cwd })
      const sandboxedArgv = wrapAgyReadonlySandbox(agyArgv, { cwd, env })
      proc = Bun.spawn(sandboxedArgv, {
        cwd,
        env,
        stdin: new Blob([formatAgyReadonlyStdin(prompt, spec)]),
        stdout: "pipe",
        stderr: "pipe",
      })
    }
  } catch {
    if (emptyCwd) try { rmSync(emptyCwd, { recursive: true, force: true }) } catch { /* best-effort */ }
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
    if (emptyCwd) try { rmSync(emptyCwd, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
}

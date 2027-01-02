import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  STEP_LABEL_MAX,
  type PlanProgress,
  type StreamJsonEvent,
  type WorkerProgress,
  applyProgressEvent,
  clipLabel,
  commandLabel,
  parseStreamJsonLine,
  planProgress,
  progressOf,
} from "./worker-stream.hot"

export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const REPO_NAME_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/
export const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
export const ALLOWED_MODES = new Set(["acceptEdits", "auto", "default", "dontAsk", "plan"])
export type WorkerFamily = "claude" | "codex" | "gemini" | "kimi"
export const ALLOWED_FAMILIES = new Set<WorkerFamily>(["claude", "codex", "gemini", "kimi"])

/** Footer on every worker brief: a turn ends on finished work, and a background-notification turn restates the report. */
export const WORKER_TURN_RULE = "Turn rule: end your turn only when the work you report is done. Never end a turn saying you are waiting on " +
  "background work (a background shell, a long render or run): wait for it in this turn, or stop it and report what you have. " +
  "If you are woken again after your report (a background-task notification, a resume), your reply must restate your full final " +
  "report (links, choices, QA) updated with what changed, never a short note in its place."

/** Footer on every worker brief: the worker ships its own code. No runner commits for a bin/worker task (a88c7bd9 left it all staged). */
export const WORKER_SHIP_RULE = "Ship rule: if this brief changes files in the repo, you commit them yourself on your current branch " +
  "(dispatch/<task id>), push it, open ONE pull request with gh pr create (never to main directly, never merge it) and put the PR link " +
  "in your final report. Nobody commits, pushes or opens the PR after you: a rule or skill saying \"the runner commits the diff and opens " +
  "the PR\" (headless DISPATCH_HEADLESS jobs) does not apply to this worker. Never end with staged or uncommitted changes. " +
  "If the brief changes no files, open no PR and say so."
/** Footer on every worker brief: the phone's progress bar is the worker's own plan (TodoWrite / write_todos / Codex plan). */
export const WORKER_PLAN_RULE = "Plan rule: before your first change, write your plan as a todo list of your 5 to 10 main steps (TodoWrite, " +
  "write_todos or your plan tool), and update it as you go: one step in progress at a time, each marked completed as soon as it is done. " +
  "Jeremie's phone shows that list as this task's progress bar."
export const WORKER_FOOTER = `${WORKER_PLAN_RULE}\n\n${WORKER_SHIP_RULE}\n\n${WORKER_TURN_RULE}`
/** The footer for a task on an existing PR's head (the conflict resolver): it updates that PR, never opens one. */
export function workerFooter(targetBranch?: string | null): string {
  if (!targetBranch) return WORKER_FOOTER
  const ship = "Ship rule: this task updates an existing pull request. Commit on your current branch and push it only with " +
    `\`git push origin HEAD:refs/heads/${targetBranch}\` (never force, never another branch). Never open a pull request, never merge one. ` +
    "Never end with staged or uncommitted changes: commit and push, or abort and report what blocks."
  return `${WORKER_PLAN_RULE}\n\n${ship}\n\n${WORKER_TURN_RULE}`
}
/** After a turn's `result` event, a worker still alive this long is idle on background work: it gets SIGTERM, the turn stays completed. */
export const DEFAULT_REAP_GRACE_MS = 10_000

export type WorkerTaskStatus = "running" | "completed" | "failed" | "interrupted"
/** A worker card's drawer status follows its task: only a running task reads as working. */
export function workerAgentStatus(status: WorkerTaskStatus): "busy" | "idle" {
  return status === "running" ? "busy" : "idle"
}

export {
  STEP_LABEL_MAX,
  type PlanProgress,
  type StreamJsonEvent,
  type WorkerProgress,
  applyProgressEvent,
  clipLabel,
  commandLabel,
  parseStreamJsonLine,
  planProgress,
  progressOf,
}

/** Headless agent env without DB credentials or Companion/broker tokens; CLAUDE_NO_AGENT_ENV=1 disables the launch shim. */
export function scrubAgentEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (/^COMPANION_(AUTH_|PEER_|TOKEN)|^COMPANION_.*(TOKEN|SECRET|KEY)|^(TURSO|TLS_SQLD|LIBSQL|PHASE)_|^(DATABASE_URL|BROKER_TOKEN|GITHUB_WEBHOOK_SECRET|OP_SERVICE_ACCOUNT_TOKEN)$/i.test(key)) delete env[key]
  }
  env.CLAUDE_NO_AGENT_ENV = "1"
  return env
}

/** Parse shlex-quoted `export NAME=value` lines from `tls-agent-env`. */
export function parseAgentEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const m = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
    if (!m) continue
    const raw = m[2]!
    if (/^'.*'$/s.test(raw) && raw.length >= 2) out[m[1]!] = raw.slice(1, -1).replaceAll(`'"'"'`, "'")
    else if (/^[\w@%+=:,./-]*$/.test(raw)) out[m[1]!] = raw
  }
  return out
}

function writableDirectory(dir: string): boolean {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); accessSync(dir, constants.W_OK); return true } catch { return false }
}

export interface WorkerEnvOptions {
  onTempDir?(dir: string): void
  tankDir?: string
  fallbackTmpDir?: string
}

function createWorkerRunTmpDir(env: NodeJS.ProcessEnv, opts: WorkerEnvOptions): string {
  const fallback = join(opts.fallbackTmpDir ?? tmpdir(), "companion-workers")
  const tank = opts.tankDir ?? "/tank"
  const configured = env.COMPANION_WORKER_TMPDIR?.trim()
  const preferred = (configured ? resolve(configured) : null) || (existsSync(tank) ? join(tank, "tmp", "companion-workers") : null)
  for (const root of new Set(preferred ? [preferred, fallback] : [fallback])) {
    if (!writableDirectory(root)) continue
    try {
      const dir = mkdtempSync(join(root, "run-"))
      chmodSync(dir, 0o700)
      return dir
    } catch { /* try the fallback */ }
  }
  throw new Error("no writable worker temporary directory")
}

/** Scrubbed worker env plus dispatch identity and per-run disk defaults (`secrets` merged before the scrub). */
export function buildWorkerEnv(
  baseEnv: NodeJS.ProcessEnv, taskId: string, builder: string, secrets: Record<string, string> = {}, opts: WorkerEnvOptions = {},
): NodeJS.ProcessEnv {
  const env = scrubAgentEnv({ ...baseEnv, ...secrets })
  env.DISPATCH_TASK_ID = taskId; env.DISPATCH_WORKER = "1"; env.DISPATCH_HEADLESS = "1"; env.COMPANION_TASK_ID = builder
  env.COMPANION_HEADLESS = "1"; env.COMPANION_ORIGIN = "worker"
  env.CLOUDSDK_CORE_DISABLE_PROMPTS = "1"
  env.CLAUDE_CODE_ENABLE_TASKS = "0"
  delete env.INVOCATION_ID
  const runTmpDir = createWorkerRunTmpDir(env, opts)
  env.TMPDIR = runTmpDir; env.TEMP = runTmpDir; env.TMP = runTmpDir
  opts.onTempDir?.(runTmpDir)
  if (!env.CARGO_TARGET_DIR) {
    const configured = env.COMPANION_CARGO_TARGET_DIR?.trim()
    const tankTarget = join(opts.tankDir ?? "/tank", "cache", "cargo-target")
    if (configured) env.CARGO_TARGET_DIR = configured
    else if (existsSync(opts.tankDir ?? "/tank") && writableDirectory(tankTarget)) env.CARGO_TARGET_DIR = tankTarget
  }
  // No RUSTC_WRAPPER default: Cargo works whether or not sccache is installed.
  return env
}

/** Read Claude agent secrets from `tls-agent-env` without TLS_AGENT_PATHS / TLS_AGENT_SCRIPTS. */
export function defaultLoadAgentSecrets(home = homedir()): Promise<Record<string, string>> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.TLS_AGENT_PATHS; delete env.TLS_AGENT_SCRIPTS
  return new Promise((resolve) => {
    execFile(join(home, ".local", "bin", "tls-agent-env"), [], { env, timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[worker] tls-agent-env failed (${(err as NodeJS.ErrnoException).code ?? "error"}): Claude worker starts without agent secrets`); resolve({}); return }
      resolve(parseAgentEnv(String(stdout)))
    })
  })
}

/** Resolve the target agent family (`claude` | `codex` | `gemini` | `kimi`) from explicit `family`, `agent`, or `model`. */
export function resolveWorkerFamily(opts: { family?: string; agent?: string; model?: string }): WorkerFamily | null {
  const rawFamily = opts.family?.trim().toLowerCase()
  if (rawFamily) return ALLOWED_FAMILIES.has(rawFamily as WorkerFamily) ? (rawFamily as WorkerFamily) : null
  const rawAgent = opts.agent?.trim().toLowerCase()
  if (rawAgent === "claude") return "claude"
  if (rawAgent === "codex") return "codex"
  if (rawAgent === "gemini") return "gemini"
  if (rawAgent === "kimi") return "kimi"
  const rawModel = opts.model?.trim().toLowerCase() ?? ""
  if (/^(claude-|opus|sonnet|haiku|fable)/.test(rawModel)) return "claude"
  if (/^(gpt-|o1\b|o3\b|o4\b|codex)/.test(rawModel)) return "codex"
  if (/^(gemini[- ]|helium\b|orchestrator)/.test(rawModel)) return "gemini"
  if (/^(kimi[-/. ]|k[23][-.])/.test(rawModel)) return "kimi"
  return "gemini"
}

/** False when `model` names another family's model (a `claude-*` id handed to codex/agy or a codex id handed to agy). */
export function modelFitsFamily(model: string, family: WorkerFamily): boolean {
  const m = model.trim().toLowerCase()
  const implied = /^(claude-|opus|sonnet|haiku|fable)/.test(m) ? "claude"
    : /^(gpt-|o1\b|o3\b|o4\b|codex)/.test(m) ? "codex"
    : /^(gemini|helium\b|orchestrator)/.test(m) ? "gemini"
    : /^(kimi[-/. ]|k[23][-.])/.test(m) ? "kimi" : null
  return implied === null || implied === family
}

/** Build the headless `claude -p` argv with `--` before positional prompt so `-...` prompts are never parsed as flags. */
export function buildHeadlessClaudeArgs(opts: { prompt: string; sessionId: string; resume: boolean; mode: string; agent?: string; model?: string; mcpConfig?: string }): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", opts.mode, ...(opts.resume ? ["--resume", opts.sessionId] : ["--session-id", opts.sessionId])]
  if (opts.agent && !ALLOWED_FAMILIES.has(opts.agent as WorkerFamily)) args.push("--agent", opts.agent)
  if (opts.model) args.push("--model", opts.model)
  if (opts.mcpConfig) args.push("--mcp-config", opts.mcpConfig)
  args.push("--", opts.prompt)
  return args
}

/** Build the headless `codex exec --json` argv for fresh or resumed turns. */
export function buildHeadlessCodexArgs(opts: { prompt: string; sessionId: string; resume: boolean; mode: string; model?: string }): string[] {
  if (opts.resume) {
    const args = ["exec", "resume", "--json", "--skip-git-repo-check"]
    if (opts.mode === "auto" || opts.mode === "dontAsk") args.push("--dangerously-bypass-approvals-and-sandbox")
    if (opts.model) args.push("-m", opts.model)
    args.push("--", opts.sessionId, opts.prompt)
    return args
  }
  const args = ["exec", "--json", "--skip-git-repo-check"]
  if (opts.mode === "plan") args.push("--sandbox", "read-only")
  else if (opts.mode === "auto" || opts.mode === "dontAsk") args.push("--dangerously-bypass-approvals-and-sandbox")
  else args.push("--approve-for-me")
  if (opts.model) args.push("-m", opts.model)
  args.push("--", opts.prompt)
  return args
}

export function normalizeAgyCliModelFlag(raw: string): string {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (/^gemini-(?:4-(?:hydrogen|neon|carbon|argon)-(?:x?high|medium|low)|helium-(?:x?high|medium|low)|3\.8-flash-(?:high|medium|low)|pro-orchestrator(?:-argon|-neon)?)$/.test(lower)) return lower
  const helium4 = /^gemini-4-helium-(x?high|medium|low)$/.exec(lower)
  if (helium4) return `gemini-helium-${helium4[1]}`
  const map: Record<string, string> = {
    "orchestrator (carbon)": "gemini-pro-orchestrator", "orchestrator": "gemini-pro-orchestrator",
    "orchestrator (argon)": "gemini-pro-orchestrator-argon",
    "orchestrator (neon)": "gemini-pro-orchestrator-neon", "orchestrator-neon": "gemini-pro-orchestrator-neon",
    "gemini helium (xhigh)": "gemini-helium-xhigh", "gemini helium (high)": "gemini-helium-high",
    "gemini helium (medium)": "gemini-helium-medium", "gemini helium (low)": "gemini-helium-low",
    "gemini 4 helium (xhigh)": "gemini-helium-xhigh", "gemini 4 helium (high)": "gemini-helium-high",
    "gemini 4 helium (medium)": "gemini-helium-medium", "gemini 4 helium (low)": "gemini-helium-low",
    "gemini helium": "gemini-helium-high", "gemini-helium": "gemini-helium-high",
    "gemini 4 helium": "gemini-helium-high", "gemini-4-helium": "gemini-helium-high",
    "helium": "gemini-helium-high", "helium xhigh": "gemini-helium-xhigh", "helium high": "gemini-helium-high",
    "helium medium": "gemini-helium-medium", "helium low": "gemini-helium-low",
    "gemini 4 hydrogen (high)": "gemini-4-hydrogen-high", "gemini 4 hydrogen (xhigh)": "gemini-4-hydrogen-xhigh",
    "gemini 4 hydrogen (medium)": "gemini-4-hydrogen-medium", "gemini 4 hydrogen (low)": "gemini-4-hydrogen-low",
    "gemini hydrogen (high)": "gemini-4-hydrogen-high", "gemini hydrogen (xhigh)": "gemini-4-hydrogen-xhigh",
    "gemini hydrogen (medium)": "gemini-4-hydrogen-medium", "gemini hydrogen (low)": "gemini-4-hydrogen-low",
    "gemini 4 neon (xhigh)": "gemini-4-neon-xhigh", "gemini 4 neon (high)": "gemini-4-neon-high",
    "gemini 4 neon (medium)": "gemini-4-neon-medium", "gemini 4 neon (low)": "gemini-4-neon-low",
    "gemini neon (xhigh)": "gemini-4-neon-xhigh", "gemini neon (high)": "gemini-4-neon-high",
    "gemini neon (medium)": "gemini-4-neon-medium", "gemini neon (low)": "gemini-4-neon-low",
    "gemini 4 neon": "gemini-4-neon-high", "gemini-4-neon": "gemini-4-neon-high",
    "gemini 4 carbon (xhigh)": "gemini-4-carbon-xhigh",
    "gemini 4 carbon (high)": "gemini-4-carbon-high", "gemini 4 carbon (medium)": "gemini-4-carbon-medium",
    "gemini 4 carbon (low)": "gemini-4-carbon-low", "gemini 4 carbon": "gemini-4-carbon-high", "gemini-4-carbon": "gemini-4-carbon-high",
    "gemini carbon (high)": "gemini-4-carbon-high", "gemini carbon (medium)": "gemini-4-carbon-medium",
    "gemini carbon (low)": "gemini-4-carbon-low", "gemini carbon": "gemini-4-carbon-high",
    "gemini 4 argon (xhigh)": "gemini-4-argon-xhigh",
    "gemini 4 argon (high)": "gemini-4-argon-high", "gemini 4 argon (medium)": "gemini-4-argon-medium",
    "gemini 4 argon (low)": "gemini-4-argon-low", "gemini 4 argon": "gemini-4-argon-high", "gemini-4-argon": "gemini-4-argon-high",
    "gemini 3.8 flash (high)": "gemini-3.8-flash-high", "gemini 3.8 flash (medium)": "gemini-3.8-flash-medium", "gemini 3.8 flash (low)": "gemini-3.8-flash-low",
  }
  return map[lower] ?? trimmed
}

/** Antigravity CLI. Absolute path first: the server's launchd/systemd PATH has no ~/.local/bin. */
export function agyBin(home = homedir()): string {
  const bin = join(home, ".local/bin/agy")
  return existsSync(bin) ? bin : "agy"
}

/** Kimi Code CLI. Absolute path first: the server's launchd/systemd PATH has no ~/.kimi-code/bin. */
export function kimiBin(home = homedir()): string {
  const bin = join(home, ".kimi-code", "bin", "kimi")
  return existsSync(bin) ? bin : "kimi"
}

export const DEFAULT_GEMINI_WORKER_MODEL = "gemini-4-carbon-high"
export const DEFAULT_GEMINI_BRAIN_MODEL = "gemini-4-carbon-low"
/** Below Linux MAX_ARG_STRLEN (131,072 bytes): prompts larger than this go via a 0600 temp file + --add-dir. */
export const GEMINI_INLINE_PROMPT_MAX = 90_000

function agySecretReadRoots(home: string): string[] {
  return [
    join(home, ".claude-companion"),
    join(home, ".config", "tls-agent"),
    join(home, ".config", "gh"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".claude", ".credentials.json"),
    join(home, ".codex"),
    "/proc",
  ]
}

/** Hardened `--settings` JSON for headless `agy` workers: deny unscrubbed user MCPs and host secret roots. */
export function agyWorkerSettings(home = homedir()): string {
  const secretRoots = agySecretReadRoots(home).map((p) => `read_file(${p})`)
  return JSON.stringify({ permissions: { deny: ["mcp(*)", ...secretRoots] } })
}

const AGY_BRAIN_DIRECT_EMAIL_DENY = [
  "mcp__tls__send_email",
  "mcp__claude_ai_Gmail__send_message",
  "mcp__claude_ai_Gmail__reply",
] as const

const AGY_BRAIN_MUTATING_COMMANDS = [
  "sleep*",
  "git commit*",
  "git push*",
  "git merge*",
  "gh pr merge*",
  "systemctl*",
  "wrangler deploy*",
  "gcloud run deploy*",
] as const

/** Hardened `--settings` JSON for the Antigravity Brain: excludes global `~/.agents/skills`, preserves `tls`, `board` & `google` MCPs while denying direct email send tools, secret reads, and mutating shell/git/deploy commands. */
export function agyBrainSettings(home = homedir()): string {
  const secretReads = [
    ...agySecretReadRoots(home),
    "**/.env",
    "**/.env.*",
    "**/.env*",
  ].map((p) => `read_file(${p})`)
  const mutatingCommands = AGY_BRAIN_MUTATING_COMMANDS.flatMap((c) => [`command(${c})`, `run_command(${c})`])
  const deny = [
    "schedule",
    ...AGY_BRAIN_DIRECT_EMAIL_DENY,
    ...mutatingCommands,
    `read_file(${join(home, ".agents", "skills")})`, `read_file(${join(home, ".agents")})`,
    ...secretReads,
    `write_file(${home})`, `edit_file(${home})`,
  ]
  return JSON.stringify({ disableSlashCommands: true, permissions: { deny } })
}

/** Build the headless `agy -p --output-format stream-json` argv; agy mints the conversation id, so resume only. */
export function buildHeadlessGeminiArgs(opts: {
  prompt: string; sessionId: string; resume: boolean; mode: string; model?: string
  settings?: string; promptDir?: string; onTempDir?: (dir: string) => void
}): string[] {
  let printPrompt = opts.prompt
  let addDir: string | null = null
  if (Buffer.byteLength(opts.prompt, "utf8") > GEMINI_INLINE_PROMPT_MAX) {
    const dir = opts.promptDir ?? mkdtempSync(join(tmpdir(), "cc-agy-prompt-"))
    if (opts.promptDir) mkdirSync(dir, { recursive: true, mode: 0o700 })
    else opts.onTempDir?.(dir)
    chmodSync(dir, 0o700)
    const promptFile = join(dir, "prompt.txt")
    writeFileSync(promptFile, opts.prompt, { mode: 0o600 })
    chmodSync(promptFile, 0o600)
    addDir = dir
    printPrompt = `Read the full task brief from ${promptFile} using read_file and follow it strictly.`
  }
  const args = [`--print=${printPrompt}`, "--output-format", "stream-json"]
  if (addDir) args.push("--add-dir", addDir)
  if (opts.resume) args.push("--conversation", opts.sessionId)
  if (opts.model?.trim()) args.push("--model", normalizeAgyCliModelFlag(opts.model))
  if (opts.mode === "plan") args.push("--mode", "plan")
  else if (opts.mode === "acceptEdits") args.push("--mode", "accept-edits")
  else args.push("--dangerously-skip-permissions")
  if (opts.settings?.trim()) args.push("--settings", opts.settings.trim())
  return args
}

/** Build the persistent `agy --print= --input-format stream-json --output-format stream-json` daemon argv. */
export function buildPersistentGeminiArgs(opts: { sessionId?: string; resume?: boolean; mode: string; model?: string; settings?: string }): string[] {
  const args = ["--print=", "--input-format", "stream-json", "--output-format", "stream-json"]
  if (opts.resume && opts.sessionId?.trim()) args.push("--conversation", opts.sessionId.trim())
  if (opts.model?.trim()) args.push("--model", normalizeAgyCliModelFlag(opts.model))
  if (opts.mode === "plan") args.push("--mode", "plan")
  else if (opts.mode === "acceptEdits") args.push("--mode", "accept-edits")
  else args.push("--dangerously-skip-permissions")
  if (opts.settings?.trim()) args.push("--settings", opts.settings.trim())
  return args
}

/** Encode a user turn prompt as a single NDJSON line for `agy --input-format stream-json` stdin. */
export function formatGeminiStreamInput(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`
}

/** Build the headless `kimi -p --output-format stream-json` argv; kimi mints the session id (its closing
 *  `session.resume_hint` meta row), so resume only (`-S <id>`), never a caller-chosen id. `-p` runs tools
 *  autonomously (no --yolo/--auto: both refuse to combine with -p); plan mode is `--plan`. Prompts past the
 *  inline limit go via a 0600 temp file + --add-dir, same as agy. No `--settings` equivalent exists: the
 *  secret-root deny list agy/claude workers get does not apply here. */
export function buildHeadlessKimiArgs(opts: {
  prompt: string; sessionId: string; resume: boolean; mode: string; model?: string
  agentFile?: string; promptDir?: string; onTempDir?: (dir: string) => void
}): string[] {
  let printPrompt = opts.prompt
  let addDir: string | null = null
  if (Buffer.byteLength(opts.prompt, "utf8") > GEMINI_INLINE_PROMPT_MAX) {
    const dir = opts.promptDir ?? mkdtempSync(join(tmpdir(), "cc-kimi-prompt-"))
    if (opts.promptDir) mkdirSync(dir, { recursive: true, mode: 0o700 })
    else opts.onTempDir?.(dir)
    chmodSync(dir, 0o700)
    const promptFile = join(dir, "prompt.txt")
    writeFileSync(promptFile, opts.prompt, { mode: 0o600 })
    chmodSync(promptFile, 0o600)
    addDir = dir
    printPrompt = `Read the full task brief from ${promptFile} using the Read tool and follow it strictly.`
  }
  const args: string[] = []
  if (opts.resume) args.push("-S", opts.sessionId)
  else if (opts.agentFile?.trim()) args.push("--agent-file", opts.agentFile.trim())
  if (opts.model?.trim()) args.push("-m", opts.model.trim())
  if (opts.mode === "plan") args.push("--plan")
  if (addDir) args.push("--add-dir", addDir)
  args.push("--output-format", "stream-json", "-p", printPrompt)
  return args
}

/** Hosts a Claude worker's sandboxed Bash may reach on top of ~/.claude/settings.json: GCP (Cloud Run, Artifact Registry, Gmail API), Cloudflare Workers, Resend, Brevo. */
export const WORKER_SANDBOX_HOSTS: readonly string[] = ["*.googleapis.com", "*.pkg.dev", "*.run.app", "*.workers.dev", "api.resend.com", "api.brevo.com"]

// ─── Worker read-only TLS DB MCP (Zettlab hosts) ───
// Every headless worker on Zettlab gets a worker-scoped `tls` MCP server (worker-db-mcp.ts):
// note/search/query, SELECT-only, with the DB token read by the server itself from
// ~/.config/tls-agent (never in the worker env, the generated configs, logs, or prompts).
// Mac workers are untouched: their user-level claude config already provides the tls MCP.

export type WorkerDbMcpRole = "zettlab" | "mac" | ""

/** Host role for DB-MCP wiring: COMPANION_HOST_ROLE, else the supervisor's host name. Unknown stays "" (no injection). */
export function workerDbMcpRole(opts: { host?: string; env?: NodeJS.ProcessEnv }): WorkerDbMcpRole {
  const envRole = ((opts.env ?? process.env).COMPANION_HOST_ROLE ?? "").trim().toLowerCase()
  if (envRole === "zettlab" || envRole === "mac") return envRole
  const h = (opts.host ?? "").trim().toLowerCase()
  if (/\bzettlab\b/.test(h)) return "zettlab"
  if (/\bmac(book)?\b/.test(h)) return "mac"
  return ""
}

export const WORKER_DB_MCP_SERVER = "tls"

/** The read-only TLS DB MCP server command: this repo's worker-db-mcp.ts under the running bun. */
export function workerDbMcpCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [join(import.meta.dir, "worker-db-mcp.ts")] }
}

/** Claude: a `--mcp-config` file (no secrets inside) so `--strict-mcp-config` leaves the read-only tls server as the worker's only MCP. */
export function writeClaudeWorkerMcpConfig(home: string): string {
  const dir = join(home, ".claude-companion", "worker-mcp")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, "tls.json")
  const temp = join(dir, `.tls.${process.pid}.${randomUUID()}.tmp`)
  const c = workerDbMcpCommand()
  try {
    writeFileSync(temp, `${JSON.stringify({ mcpServers: { [WORKER_DB_MCP_SERVER]: { command: c.command, args: c.args } } }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    chmodSync(temp, 0o600)
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
  return path
}

/** Kimi: project-level `.kimi-code/mcp.json` in the task worktree (each worktree reads its own; no secrets inside). */
export function writeKimiWorkerMcpConfig(worktree: string): string {
  const dir = join(worktree, ".kimi-code")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "mcp.json")
  const c = workerDbMcpCommand()
  writeFileSync(path, `${JSON.stringify({ mcpServers: { [WORKER_DB_MCP_SERVER]: { command: c.command, args: c.args, deferred: false } } }, null, 2)}\n`)
  return path
}

/** Git-exclude `.kimi-code/` (worktree-aware: resolves `.git` file + `commondir`) so the worker's ship rule never sweeps the MCP config into a PR. */
export function excludeKimiWorkerMcpFromGit(worktree: string): boolean {
  try {
    const dotGit = join(worktree, ".git")
    let gitDir = dotGit
    if (statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))
      if (!m) return false
      gitDir = resolve(worktree, m[1]!.trim())
    }
    let commonDir = gitDir
    const commondirFile = join(gitDir, "commondir")
    if (existsSync(commondirFile)) commonDir = resolve(gitDir, readFileSync(commondirFile, "utf8").trim())
    const infoDir = join(commonDir, "info")
    mkdirSync(infoDir, { recursive: true })
    const exclude = join(infoDir, "exclude")
    const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
    if (cur.split("\n").some((l) => l.trim() === ".kimi-code/" || l.trim() === ".kimi-code")) return true
    writeFileSync(exclude, `${cur}${cur !== "" && !cur.endsWith("\n") ? "\n" : ""}.kimi-code/\n`)
    return true
  } catch {
    return false
  }
}

/** Codex: `-c` TOML overrides replace the user-level `tls` server with the read-only one for this exec only (user config.toml untouched). */
export function codexWorkerDbMcpArgs(): string[] {
  const c = workerDbMcpCommand()
  return [
    "-c", `mcp_servers.${WORKER_DB_MCP_SERVER}.command=${JSON.stringify(c.command)}`,
    "-c", `mcp_servers.${WORKER_DB_MCP_SERVER}.args=${JSON.stringify(c.args)}`,
  ]
}

export interface WorkerDbMcpContext {
  role: WorkerDbMcpRole
  home: string
  worktree: string
}

/** Build the command + argv for any supported headless agent family (`claude`, `codex`, `gemini` → agy, `kimi`). */
export function buildHeadlessWorkerInvocation(opts: { family: WorkerFamily; prompt: string; sessionId: string; resume: boolean; mode: string; agent?: string; model?: string; home?: string; dbMcp?: WorkerDbMcpContext }): { cmd: string; args: string[]; env?: Record<string, string>; cleanup?: () => void } {
  // Read-only TLS DB MCP: Zettlab workers only. agy (gemini) has no session-scoped MCP config
  // (--settings rejects mcpServers, XDG/project files are ignored), so its mcp(*) deny stays.
  const dbMcp = opts.dbMcp?.role === "zettlab" && opts.family !== "gemini" ? opts.dbMcp : null
  if (opts.family === "codex") {
    const args = [...(dbMcp ? codexWorkerDbMcpArgs() : []), ...buildHeadlessCodexArgs(opts)]
    return { cmd: "codex", args }
  }
  if (opts.family === "gemini") {
    let tempDir: string | null = null
    const args = [...buildHeadlessGeminiArgs({ ...opts, onTempDir: (d) => { tempDir = d } }), "--settings", agyWorkerSettings(opts.home)]
    return {
      cmd: agyBin(),
      args,
      ...(tempDir ? { cleanup: () => { try { rmSync(tempDir!, { recursive: true, force: true }) } catch { /* best-effort */ } } } : {}),
    }
  }
  if (opts.family === "kimi") {
    let tempDir: string | null = null
    const args = buildHeadlessKimiArgs({ ...opts, onTempDir: (d) => { tempDir = d } })
    // Project-level .kimi-code/mcp.json stays disabled in untrusted headless workspaces: trust this process.
    const env = dbMcp ? { KIMI_CODE_TRUST_WORKSPACE: "1" } : undefined
    if (dbMcp) {
      writeKimiWorkerMcpConfig(dbMcp.worktree)
      excludeKimiWorkerMcpFromGit(dbMcp.worktree)
    }
    return {
      cmd: kimiBin(opts.home),
      args,
      ...(env ? { env } : {}),
      ...(tempDir ? { cleanup: () => { try { rmSync(tempDir!, { recursive: true, force: true }) } catch { /* best-effort */ } } } : {}),
    }
  }
  // Worker-only sandbox network additions (lists merge with the user settings): the production jobs Codex already does.
  const sandboxSettings = JSON.stringify({ sandbox: { network: { allowedDomains: WORKER_SANDBOX_HOSTS } } })
  if (dbMcp) {
    const mcpConfig = writeClaudeWorkerMcpConfig(dbMcp.home)
    return { cmd: "claude", args: ["--settings", sandboxSettings, "--mcp-config", mcpConfig, "--strict-mcp-config", ...buildHeadlessClaudeArgs(opts)] }
  }
  return { cmd: "claude", args: ["--settings", sandboxSettings, ...buildHeadlessClaudeArgs(opts)] }
}

import { mkdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseCliResult } from "./cli-json"
import { resolveClaudeBin } from "./receipt-sonnet"
import { agyBin, agyWorkerSettings, buildHeadlessGeminiArgs, parseStreamJsonLine } from "./worker-invocation"

// One hardened, read-only headless `claude -p` (shared by the Body investigator
// and the front door's quick_look). Read-only by construction, verified on
// claude 2.1.289 (STATE.md, body-auto-investigate):
//   --setting-sources project,local    user settings (auto mode, broad allows, hooks) never load;
//                                      the investigator's cwd is ~/.claude-companion/investigate
//                                      (empty, ours), so no project settings or .mcp.json either.
//                                      quick_look runs IN a repo with "" = no settings file at all,
//                                      so the repo's own .claude/settings*.json allows never apply
//   --settings {"disableAllHooks":true} --strict-mcp-config --no-session-persistence
//   --permission-mode dontAsk          anything not allowlisted is denied, never prompted
//   --tools <list> --add-dir <dirs>    the only tools, the only readable roots
//   --allowedTools / --disallowedTools the caller's allowlist + the shared deny list
// The prompt goes on stdin; the env is allowlisted (no notes DB / Companion tokens).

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
    if (useClaude) {
      proc = Bun.spawn(readonlyArgs(bin, spec), { cwd, env: { ...readonlyEnv(), DISPATCH_HEADLESS: "1" }, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" })
    } else {
      const workerDeny = (JSON.parse(agyWorkerSettings()) as { permissions?: { deny?: string[] } }).permissions?.deny ?? []
      const settings = JSON.stringify({
        disableSlashCommands: true,
        permissions: { deny: [...workerDeny, "write_file(*)", "edit_file(*)"] },
      })
      const args = buildHeadlessGeminiArgs({
        prompt: `[System: ${spec.system}]\n\n${prompt}`,
        sessionId: "",
        resume: false,
        mode: "plan",
        model: spec.model,
        settings,
        onTempDir: (d) => { tempDir = d },
      })
      for (const dir of spec.addDirs) args.push("--add-dir", dir)
      proc = Bun.spawn([bin, ...args], { cwd, env: { ...readonlyEnv(), DISPATCH_HEADLESS: "1" }, stdout: "pipe", stderr: "pipe" })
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

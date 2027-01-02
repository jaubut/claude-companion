import { randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"

// Shared OS-sandbox builder (`bwrap` on Linux, `sandbox-exec` on macOS) and
// per-session ephemeral hook-secret registry for supervised Brain and lead-<repo>
// sessions. Keeps loopback networking intact so `brain/bin/*` can authenticate
// to Companion HTTP using `X-Companion-Hook-Secret` without ever needing a
// spoofable `X-Companion-Sandbox: 1` PID bypass.

// ── Per-session ephemeral hook-secret registry ──

const HOOK_SECRET_BYTES = 32
const HOOK_SECRET_HEX_RE = /^[0-9a-f]{64}$/
const sessionSecrets = new Map<string, string>()
const taskSecrets = new Map<string, string>()
let persistedStoreLoadedFor: string | null = null
let persistedStoreOverride: string | null | undefined = undefined

const sessionSecretKey = (taskId: string, sessionId: string): string => `${taskId}\0${sessionId}`

/**
 * Default 0600 persistence path for detached `lead-<repo>` hook secrets under `~/.claude-companion/`
 * (which is `--tmpfs`-masked inside agent sandboxes). Returns `null` under tests/workers unless an
 * explicit override or `COMPANION_LEAD_HOOK_SECRETS_FILE` is set so tests never touch host state.
 */
export function leadHookSecretsFile(
  env: Record<string, string | undefined> = process.env,
  home = env.HOME || homedir(),
): string | null {
  if (persistedStoreOverride !== undefined) return persistedStoreOverride
  const explicit = env.COMPANION_LEAD_HOOK_SECRETS_FILE?.trim()
  if (explicit) return explicit
  if (env.NODE_ENV === "test" || env.DISPATCH_WORKER === "1") return null
  return join(home, ".claude-companion", "lead-hook-secrets.json")
}

/** Override the lead hook-secret store path (pass `null` to disable disk persistence, `undefined` to restore default). */
export function setLeadHookSecretsStore(path: string | null | undefined): void {
  persistedStoreOverride = path
  persistedStoreLoadedFor = null
}

function readPersistedTaskSecrets(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && HOOK_SECRET_HEX_RE.test(v.trim())) {
        out[k.trim()] = v.trim()
      }
    }
    return out
  } catch {
    return {}
  }
}

function ensurePersistedTaskSecretsLoaded(filePath = leadHookSecretsFile()): void {
  if (!filePath || persistedStoreLoadedFor === filePath) return
  persistedStoreLoadedFor = filePath
  const persisted = readPersistedTaskSecrets(filePath)
  for (const [taskId, secret] of Object.entries(persisted)) {
    if (!taskSecrets.has(taskId)) taskSecrets.set(taskId, secret)
  }
}

function writePersistedTaskSecrets(filePath = leadHookSecretsFile()): void {
  if (!filePath) return
  persistedStoreLoadedFor = filePath
  if (taskSecrets.size === 0) {
    try { rmSync(filePath, { force: true }) } catch { /* best-effort */ }
    return
  }
  let tmp = ""
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
    const payload: Record<string, string> = {}
    for (const [k, v] of taskSecrets) payload[k] = v
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
    chmodSync(filePath, 0o600)
  } catch {
    if (tmp) try { rmSync(tmp, { force: true }) } catch { /* best-effort */ }
  }
}

/** Reload persisted task-level (`lead-*`) hook secrets from disk (used on server startup and restart tests). */
export function reloadPersistedHookSecrets(filePath = leadHookSecretsFile()): Record<string, string> {
  taskSecrets.clear()
  persistedStoreLoadedFor = filePath
  if (!filePath) return {}
  const persisted = readPersistedTaskSecrets(filePath)
  for (const [taskId, secret] of Object.entries(persisted)) {
    taskSecrets.set(taskId, secret)
  }
  return persisted
}

/** Generate a fresh 32-byte (64-char hex) ephemeral hook secret. */
export function generateHookSecret(): string {
  return randomBytes(HOOK_SECRET_BYTES).toString("hex")
}

/**
 * Register an active caller's ephemeral hook secret.
 * - When `sessionId` is provided (headless Brain), the secret is scoped to `(taskId, sessionId)` in memory.
 * - When omitted (tmux `lead-<repo>`, whose sessionId is learned asynchronously and survives Companion restarts),
 *   it is scoped to `taskId` and persisted to the 0600 `~/.claude-companion/lead-hook-secrets.json` store.
 */
export function registerHookSecret(taskId: string, secret: string, sessionId?: string): void {
  const cleanTask = taskId.trim()
  const cleanSecret = secret.trim()
  if (!cleanTask || !cleanSecret) return
  if (sessionId?.trim()) {
    sessionSecrets.set(sessionSecretKey(cleanTask, sessionId.trim()), cleanSecret)
  } else {
    ensurePersistedTaskSecretsLoaded()
    taskSecrets.set(cleanTask, cleanSecret)
    writePersistedTaskSecrets()
  }
}

/** Look up the registered hook secret for an active caller, checking `(taskId, sessionId)` before `taskId`. */
export function getHookSecret(taskId: string, sessionId?: string): string | null {
  const cleanTask = taskId.trim()
  if (!cleanTask) return null
  if (sessionId?.trim()) {
    const exact = sessionSecrets.get(sessionSecretKey(cleanTask, sessionId.trim()))
    if (exact) return exact
  }
  ensurePersistedTaskSecretsLoaded()
  return taskSecrets.get(cleanTask) ?? null
}

/** Clear a registered hook secret (compare-and-delete when `opts.secret` is supplied). */
export function clearHookSecret(taskId: string, opts: { sessionId?: string; secret?: string } = {}): void {
  const cleanTask = taskId.trim()
  if (!cleanTask) return
  if (opts.sessionId?.trim()) {
    const key = sessionSecretKey(cleanTask, opts.sessionId.trim())
    if (!opts.secret || sessionSecrets.get(key) === opts.secret) sessionSecrets.delete(key)
    return
  }
  ensurePersistedTaskSecretsLoaded()
  if (!opts.secret || taskSecrets.get(cleanTask) === opts.secret) {
    if (taskSecrets.delete(cleanTask)) writePersistedTaskSecrets()
  }
}

/** Constant-time verification of a caller-supplied `X-Companion-Hook-Secret` header. */
export function verifyHookSecret(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (typeof provided !== "string" || typeof expected !== "string") return false
  const a = Buffer.from(provided.trim(), "utf8")
  const b = Buffer.from(expected.trim(), "utf8")
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Per-runner lifecycle holder for a supervised session's ephemeral hook secret. */
export function createSessionHookSecret(taskId: string) {
  let secret = ""
  let sessionId = ""
  return {
    current: (): string => secret,
    rotate(nextSessionId: string): string {
      if (secret && sessionId) clearHookSecret(taskId, { sessionId, secret })
      sessionId = nextSessionId
      secret = generateHookSecret()
      registerHookSecret(taskId, secret, sessionId)
      return secret
    },
    release(): void {
      if (secret && sessionId) clearHookSecret(taskId, { sessionId, secret })
      secret = ""
      sessionId = ""
    },
  }
}

/** Build the hardened child environment for a headless Brain spawn (`agy` or `kimi`). */
export function buildBrainChildEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv
  taskId: string
  family: "gemini" | "kimi" | string
  hookSecret?: string
  authToken?: string
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(opts.baseEnv ?? process.env),
    COMPANION_TASK_ID: opts.taskId,
    DISPATCH_HEADLESS: "1",
    COMPANION_BOARD_CALLER: "brain",
    MCP_TLS_DISABLE_SEND_EMAIL: "1",
  }
  if (opts.hookSecret) env.COMPANION_HOOK_SECRET = opts.hookSecret
  else delete env.COMPANION_HOOK_SECRET
  if (opts.family === "kimi") {
    if (opts.authToken) env.COMPANION_AUTH_TOKEN = opts.authToken
    env.KIMI_CODE_TRUST_WORKSPACE = "1"
  }
  return env
}

// ── Shared OS-level sandbox wrapper (`bwrap` on Linux, `sandbox-exec` on macOS) ──

export interface AgentSandboxPrefixOptions {
  platform?: string
  env?: Record<string, string | undefined>
  exists?: (p: string) => boolean
  /** Resolve symlinks on mount targets (default: fs.realpathSync with fallback to input path). */
  realpath?: (p: string) => string
  /** Override the bwrap binary name/path on Linux (default `"bwrap"`). */
  bwrapBin?: string
  /** Override the sandbox-exec binary name/path on macOS (default `"sandbox-exec"`). */
  sandboxExecBin?: string
  /** Additional host directories to bind-mount read-write. */
  extraWritableDirs?: string[]
  /** Directories explicitly re-pinned read-only AFTER all writable binds (e.g. `BRAIN_DIR` when under `/tmp`). */
  readOnlyDirs?: string[]
  /** Re-bind `~/.claude-companion/brain/bin` read-only after masking `~/.claude-companion` (used by leads). */
  rebindCompanionBrainBin?: boolean
}

function defaultRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

function dedup(items: readonly string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

function escapeSeatbelt(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

/**
 * Build an OS-level sandbox prefix for a supervised agent (`agy` / `kimi`):
 * - Linux (`bwrap`): mounts `/` read-only (keeping `~/claude-companion/brain` and repo checkouts read-only),
 *   exposes minimal writable state/temp binds, masks secret dirs via `--tmpfs` (`~/.claude-companion`, `~/.ssh`,
 *   `~/.aws`, `~/.gnupg`, `~/.config/tls-agent`, `~/.codex`) and `/dev/null` over `~/.claude/.credentials.json`,
 *   and preserves loopback networking (no `--unshare-net`) so `brain/bin/*` and local MCP servers work.
 * - macOS (`sandbox-exec`): seatbelt profile denying secret reads and writes outside runtime/temp dirs.
 */
export function buildAgentSandboxPrefix(
  home = homedir(),
  opts: AgentSandboxPrefixOptions = {},
): string[] {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const resolveTarget = opts.realpath ?? defaultRealpath
  const companionDir = join(home, ".claude-companion")
  const companionBrainBin = join(companionDir, "brain", "bin")
  const repoBrainBin = join(home, "claude-companion", "brain", "bin")
  const claimKeys = join(companionDir, "handoff-claim.keys")
  const secretDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config", "tls-agent"),
    join(home, ".codex"),
  ]
  const claudeCreds = join(home, ".claude", ".credentials.json")
  const extraWritable = opts.extraWritableDirs ?? []
  const readOnlyDirs = dedup(opts.readOnlyDirs ?? [])

  if (platform === "darwin") {
    const q = escapeSeatbelt
    const realCreds = resolveTarget(claudeCreds)
    const readDenies = dedup([
      `(subpath "${q(companionDir)}")`,
      `(literal "${q(claimKeys)}")`,
      ...secretDirs.map((d) => `(subpath "${q(d)}")`),
      `(literal "${q(claudeCreds)}")`,
      ...(realCreds !== claudeCreds ? [`(literal "${q(realCreds)}")`] : []),
    ])
    const writeAllows = dedup([
      "/tmp",
      "/private/tmp",
      "/private/var/folders",
      "/dev",
      join(home, ".gemini"),
      env.TMPDIR ?? "",
      ...extraWritable,
    ]).map((d) => `(subpath "${q(d)}")`)
    const writeDeniesAfterAllow = dedup(
      readOnlyDirs.flatMap((d) => {
        const real = resolveTarget(d)
        return real !== d ? [d, real] : [d]
      }),
    ).map((d) => `(deny file-write* (subpath "${q(d)}"))`)
    const profile = [
      "(version 1)",
      "(allow default)",
      `(deny file-read* ${readDenies.join(" ")})`,
      `(allow file-read* (subpath "${q(companionBrainBin)}") (subpath "${q(repoBrainBin)}"))`,
      `(deny file-write* (subpath "/"))`,
      `(allow file-write* ${writeAllows.join(" ")})`,
      ...writeDeniesAfterAllow,
    ].join("\n")
    return [opts.sandboxExecBin ?? "sandbox-exec", "-p", profile]
  }

  const prefix: string[] = [opts.bwrapBin ?? "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent"]
  // bwrap fails with ENOENT if a mount target traverses a symlink (e.g. ~/.claude -> ~/.agents),
  // so canonicalize existing host paths before emitting --bind / --tmpfs / --ro-bind flags.
  const writableDirs = dedup([
    join(home, ".gemini"),
    "/tmp",
    env.TMPDIR ?? "",
    env.XDG_RUNTIME_DIR ?? "",
    ...extraWritable,
  ].filter(Boolean).filter((d) => exists(d)).map((d) => resolveTarget(d)))
  for (const d of writableDirs) {
    prefix.push("--bind", d, d)
  }

  // Mask ~/.claude-companion via --tmpfs when the dir exists (hides handoff-claim.keys, auth.token, .env, *.db, *.secret).
  if (exists(companionDir)) {
    const realCompanionDir = resolveTarget(companionDir)
    prefix.push("--tmpfs", realCompanionDir)
    if (opts.rebindCompanionBrainBin && exists(companionBrainBin)) {
      const realBrainBin = resolveTarget(companionBrainBin)
      prefix.push("--ro-bind", realBrainBin, realBrainBin)
    }
  } else if (exists(claimKeys)) {
    prefix.push("--ro-bind", "/dev/null", resolveTarget(claimKeys))
  }

  for (const d of dedup(secretDirs.filter((p) => exists(p)).map((p) => resolveTarget(p)))) {
    prefix.push("--tmpfs", d)
  }
  if (exists(claudeCreds)) prefix.push("--ro-bind", "/dev/null", resolveTarget(claudeCreds))

  // Re-bind explicit read-only dirs AFTER all writable binds so checkouts under /tmp or $TMPDIR stay EROFS.
  for (const d of dedup(readOnlyDirs.filter((p) => exists(p)).map((p) => resolveTarget(p)))) {
    prefix.push("--ro-bind", d, d)
  }

  prefix.push("--")
  return prefix
}

/**
 * OS-level sandbox wrapper for a Gemini (`agy`) repo lead.
 * Preserves `~/.claude-companion/brain/bin` read-only re-bind if present while masking secrets.
 */
export function leadSandboxPrefix(
  home = homedir(),
  opts: {
    platform?: string
    env?: Record<string, string | undefined>
    exists?: (p: string) => boolean
  } = {},
): string[] {
  return buildAgentSandboxPrefix(home, { ...opts, rebindCompanionBrainBin: true })
}

export interface BrainSandboxWrapOptions {
  home?: string
  /** Brain directory (`BRAIN_DIR`) explicitly re-pinned read-only after all writable binds (even under `/tmp`). */
  brainDir?: string
  platform?: string
  env?: Record<string, string | undefined>
  exists?: (p: string) => boolean
  realpath?: (p: string) => string
  which?: (bin: string) => string | null
  extraWritableDirs?: string[]
}

/**
 * Build the sandbox prefix for headless Brain (`agy` / `kimi`).
 * Keeps `brainDir` (`~/claude-companion/brain` or worktree `brain/`) strictly read-only even under `/tmp`,
 * leaves `~/.claude-companion` completely empty via `--tmpfs`, masks host secret roots without masking
 * `~/.config/google-mcp` / `~/.config/gmail-cli` / `~/.config/mail-watcher`, and binds rw only the minimal
 * runtime state/temp dirs needed by `agy` and `kimi`.
 */
export function brainSandboxPrefix(
  home = homedir(),
  opts: Omit<BrainSandboxWrapOptions, "home" | "which"> & { bwrapBin?: string; sandboxExecBin?: string } = {},
): string[] {
  const runtimeTmp = tmpdir()
  const readOnlyDirs = dedup([
    opts.brainDir ?? "",
    join(home, "claude-companion", "brain"),
  ])
  return buildAgentSandboxPrefix(home, {
    platform: opts.platform,
    env: opts.env,
    exists: opts.exists,
    realpath: opts.realpath,
    bwrapBin: opts.bwrapBin,
    sandboxExecBin: opts.sandboxExecBin,
    rebindCompanionBrainBin: false,
    readOnlyDirs,
    extraWritableDirs: [
      join(home, ".kimi"),
      join(home, ".kimi-code"),
      runtimeTmp,
      ...(opts.extraWritableDirs ?? []),
    ],
  })
}

/**
 * Wrap a headless Brain command (`agy` / `kimi`) in the OS sandbox (`bwrap` on Linux, `sandbox-exec` on macOS).
 * Honors kill-switch `COMPANION_BRAIN_SANDBOX=0` and falls back cleanly if `bwrap` / `sandbox-exec` is absent.
 */
export function wrapBrainSandboxCommand(
  cmd: string,
  args: string[],
  opts: BrainSandboxWrapOptions = {},
): { cmd: string; args: string[]; sandboxed: boolean } {
  const env = opts.env ?? process.env
  if (env.COMPANION_BRAIN_SANDBOX?.trim() === "0") {
    return { cmd, args, sandboxed: false }
  }
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? (env.HOME || homedir())
  const which = opts.which ?? ((bin: string) => Bun.which(bin))

  if (platform === "linux") {
    const bwrapBin = which("bwrap")
    if (!bwrapBin) return { cmd, args, sandboxed: false }
    const prefix = brainSandboxPrefix(home, { ...opts, platform, env, bwrapBin })
    return { cmd: prefix[0]!, args: [...prefix.slice(1), cmd, ...args], sandboxed: true }
  }
  if (platform === "darwin") {
    const sandboxExecBin = which("sandbox-exec")
    if (!sandboxExecBin) return { cmd, args, sandboxed: false }
    const prefix = brainSandboxPrefix(home, { ...opts, platform, env, sandboxExecBin })
    return { cmd: prefix[0]!, args: [...prefix.slice(1), cmd, ...args], sandboxed: true }
  }
  return { cmd, args, sandboxed: false }
}

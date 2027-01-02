import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  brainSandboxPrefix,
  clearHookSecret,
  generateHookSecret,
  getHookSecret,
  leadHookSecretsFile,
  leadSandboxPrefix,
  registerHookSecret,
  reloadPersistedHookSecrets,
  setLeadHookSecretsStore,
  verifyHookSecret,
  wrapBrainSandboxCommand,
} from "./agent-sandbox"
import { agyBin, scrubAgentEnv } from "./worker-invocation"

describe("ephemeral hook-secret registry", () => {
  test("generateHookSecret produces unique 32-byte hex tokens", () => {
    const a = generateHookSecret()
    const b = generateHookSecret()
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(b).toMatch(/^[0-9a-f]{64}$/)
    expect(a).not.toBe(b)
  })

  test("registers, resolves, and clears session-scoped and task-scoped secrets safely", () => {
    const taskId = `lead-test-${Date.now()}`
    const s1 = generateHookSecret()
    const s2 = generateHookSecret()
    registerHookSecret(taskId, s1)
    expect(getHookSecret(taskId)).toBe(s1)
    expect(getHookSecret(taskId, "sid-a")).toBe(s1)

    // Session-scoped secret takes precedence for that sessionId
    registerHookSecret(taskId, s2, "sid-a")
    expect(getHookSecret(taskId, "sid-a")).toBe(s2)
    expect(getHookSecret(taskId, "sid-b")).toBe(s1)

    // Compare-and-delete refuses mismatched secret
    clearHookSecret(taskId, { sessionId: "sid-a", secret: "wrong" })
    expect(getHookSecret(taskId, "sid-a")).toBe(s2)
    clearHookSecret(taskId, { sessionId: "sid-a", secret: s2 })
    expect(getHookSecret(taskId, "sid-a")).toBe(s1)

    clearHookSecret(taskId, { secret: s1 })
    expect(getHookSecret(taskId)).toBeNull()
  })

  test("verifyHookSecret uses constant-time comparison and rejects empty or mismatched values", () => {
    const secret = generateHookSecret()
    expect(verifyHookSecret(secret, secret)).toBe(true)
    expect(verifyHookSecret(`  ${secret}  `, secret)).toBe(true)
    expect(verifyHookSecret(secret.slice(0, -1) + (secret.endsWith("0") ? "1" : "0"), secret)).toBe(false)
    expect(verifyHookSecret("short", secret)).toBe(false)
    expect(verifyHookSecret("", secret)).toBe(false)
    expect(verifyHookSecret(null, secret)).toBe(false)
    expect(verifyHookSecret(secret, null)).toBe(false)
  })

  test("scrubAgentEnv strips COMPANION_HOOK_SECRET so workers never inherit it", () => {
    const scrubbed = scrubAgentEnv({
      PATH: "/usr/bin",
      COMPANION_HOOK_SECRET: generateHookSecret(),
      COMPANION_AUTH_TOKEN: "secret-auth-token",
      SAFE_VAR: "keep",
    })
    expect(scrubbed.COMPANION_HOOK_SECRET).toBeUndefined()
    expect(scrubbed.COMPANION_AUTH_TOKEN).toBeUndefined()
    expect(scrubbed.SAFE_VAR).toBe("keep")
  })

  test("persists lead hook secrets to 0600 file across Companion restarts and cleans up on clear", () => {
    expect(leadHookSecretsFile({}, "/h")).toBe("/h/.claude-companion/lead-hook-secrets.json")
    expect(leadHookSecretsFile({ NODE_ENV: "test" }, "/h")).toBeNull()
    expect(leadHookSecretsFile({ DISPATCH_WORKER: "1" }, "/h")).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), "cc-lead-secrets-"))
    const storeFile = join(dir, "lead-hook-secrets.json")
    const leadTask = "lead-claude-companion"
    const leadSecret = generateHookSecret()
    const brainSecret = generateHookSecret()
    setLeadHookSecretsStore(storeFile)
    try {
      registerHookSecret(leadTask, leadSecret)
      // Session-scoped Brain secrets remain memory-only and are never written to the lead file
      registerHookSecret("brain", brainSecret, "sid-mem-only")

      expect(existsSync(storeFile)).toBe(true)
      expect(statSync(storeFile).mode & 0o777).toBe(0o600)
      const persistedRaw = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, string>
      expect(persistedRaw[leadTask]).toBe(leadSecret)
      expect(persistedRaw.brain).toBeUndefined()

      // Simulate Companion restart: clear in-memory cache (disable store briefly to prove memory is empty),
      // then re-point at storeFile and verify getHookSecret() lazily reloads from disk.
      setLeadHookSecretsStore(null)
      reloadPersistedHookSecrets(null)
      expect(getHookSecret(leadTask)).toBeNull()
      setLeadHookSecretsStore(storeFile)
      expect(getHookSecret(leadTask)).toBe(leadSecret)
      expect(verifyHookSecret(leadSecret, getHookSecret(leadTask))).toBe(true)

      // Clearing the lead removes it from both memory and the persisted file
      clearHookSecret(leadTask)
      expect(getHookSecret(leadTask)).toBeNull()
      expect(existsSync(storeFile)).toBe(false)
      expect(reloadPersistedHookSecrets(storeFile)).toEqual({})
    } finally {
      clearHookSecret("brain", { sessionId: "sid-mem-only", secret: brainSecret })
      setLeadHookSecretsStore(undefined)
      reloadPersistedHookSecrets(null)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("shared OS sandbox builder for Brain and leads", () => {
  test("brainSandboxPrefix mounts / read-only, masks secret dirs without unshare-net, preserves google-mcp config, and leaves ~/.claude-companion empty", () => {
    const home = "/h"
    const present = new Set([
      "/h/.gemini",
      "/h/.kimi",
      "/h/.kimi-code",
      "/tmp",
      "/run/user/1000",
      "/h/.claude-companion",
      "/h/.claude-companion/brain/bin",
      "/h/.ssh",
      "/h/.aws",
      "/h/.gnupg",
      "/h/.config/tls-agent",
      "/h/.codex",
      "/h/.claude/.credentials.json",
    ])
    const prefix = brainSandboxPrefix(home, {
      platform: "linux",
      env: { TMPDIR: "/tmp", XDG_RUNTIME_DIR: "/run/user/1000" },
      exists: (p) => present.has(p),
      bwrapBin: "/usr/bin/bwrap",
    })
    const joined = prefix.join(" ")
    expect(prefix.slice(0, 9)).toEqual(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent"])
    expect(joined).toContain("--bind /h/.gemini /h/.gemini")
    expect(joined).toContain("--bind /h/.kimi /h/.kimi")
    expect(joined).toContain("--bind /h/.kimi-code /h/.kimi-code")
    expect(joined).toContain("--bind /tmp /tmp")
    expect(joined).toContain("--bind /run/user/1000 /run/user/1000")
    expect(joined).toContain("--tmpfs /h/.claude-companion")
    expect(joined).not.toContain("--ro-bind /h/.claude-companion/brain/bin")
    expect(joined).toContain("--tmpfs /h/.ssh")
    expect(joined).toContain("--tmpfs /h/.aws")
    expect(joined).toContain("--tmpfs /h/.gnupg")
    expect(joined).toContain("--tmpfs /h/.config/tls-agent")
    expect(joined).toContain("--tmpfs /h/.codex")
    expect(joined).toContain("--ro-bind /dev/null /h/.claude/.credentials.json")
    // Loopback networking stays intact; google MCP config dirs remain readable
    expect(joined).not.toContain("--unshare-net")
    expect(joined).not.toContain("--tmpfs /h/.config/google-mcp")
    expect(joined).not.toContain("--tmpfs /h/.config/gmail-cli")
    expect(joined).not.toContain("--tmpfs /h/.config/mail-watcher")
    expect(joined).not.toContain("--bind /h/claude-companion/brain")
    expect(prefix.at(-1)).toBe("--")

    // leadSandboxPrefix includes --die-with-parent and re-binds ~/.claude-companion/brain/bin read-only
    const lead = leadSandboxPrefix(home, {
      platform: "linux",
      env: { TMPDIR: "/tmp" },
      exists: (p) => present.has(p),
    })
    expect(lead).toContain("--die-with-parent")
    expect(lead.join(" ")).toContain("--ro-bind /h/.claude-companion/brain/bin /h/.claude-companion/brain/bin")
  })

  test("re-pins brainDir read-only AFTER /tmp and $TMPDIR writable binds on both Linux and macOS", () => {
    const tmpBrain = "/tmp/pr-shepherd-42/wt/brain"
    const linux = brainSandboxPrefix("/h", {
      platform: "linux",
      brainDir: tmpBrain,
      env: { TMPDIR: "/tmp" },
      exists: (p) => p === "/tmp" || p === "/h/.gemini" || p === tmpBrain,
      bwrapBin: "/usr/bin/bwrap",
    })
    const linuxJoined = linux.join(" ")
    const tmpBindIdx = linuxJoined.indexOf("--bind /tmp /tmp")
    const brainRoIdx = linuxJoined.indexOf(`--ro-bind ${tmpBrain} ${tmpBrain}`)
    expect(tmpBindIdx).toBeGreaterThan(-1)
    expect(brainRoIdx).toBeGreaterThan(tmpBindIdx)

    const mac = brainSandboxPrefix("/Users/j", {
      platform: "darwin",
      brainDir: tmpBrain,
      env: { TMPDIR: "/private/tmp" },
      realpath: (p) => (p === tmpBrain ? "/private/tmp/pr-shepherd-42/wt/brain" : p),
    })
    const profile = mac[2]!
    const allowWriteIdx = profile.indexOf("(allow file-write*")
    const denyBrainIdx = profile.indexOf(`(deny file-write* (subpath "${tmpBrain}"))`)
    const denyRealBrainIdx = profile.indexOf('(deny file-write* (subpath "/private/tmp/pr-shepherd-42/wt/brain"))')
    expect(allowWriteIdx).toBeGreaterThan(-1)
    expect(denyBrainIdx).toBeGreaterThan(allowWriteIdx)
    expect(denyRealBrainIdx).toBeGreaterThan(allowWriteIdx)
  })

  test("wrapBrainSandboxCommand honors COMPANION_BRAIN_SANDBOX=0 kill-switch and falls back cleanly when bwrap is missing", () => {
    const disabled = wrapBrainSandboxCommand("/usr/local/bin/agy", ["--version"], {
      platform: "linux",
      env: { COMPANION_BRAIN_SANDBOX: "0" },
      which: () => "/usr/bin/bwrap",
    })
    expect(disabled).toEqual({ cmd: "/usr/local/bin/agy", args: ["--version"], sandboxed: false })

    const missingBwrap = wrapBrainSandboxCommand("/usr/local/bin/agy", ["--version"], {
      platform: "linux",
      env: {},
      which: () => null,
    })
    expect(missingBwrap).toEqual({ cmd: "/usr/local/bin/agy", args: ["--version"], sandboxed: false })

    const active = wrapBrainSandboxCommand("/usr/local/bin/agy", ["--version"], {
      home: "/h",
      platform: "linux",
      env: {},
      exists: (p) => p === "/tmp" || p === "/h/.gemini",
      which: (b) => (b === "bwrap" ? "/usr/bin/bwrap" : null),
    })
    expect(active.sandboxed).toBe(true)
    expect(active.cmd).toBe("/usr/bin/bwrap")
    expect(active.args.slice(-3)).toEqual(["--", "/usr/local/bin/agy", "--version"])

    // Canonicalizes symlinked credential paths (e.g. ~/.claude -> ~/.agents) so bwrap never fails with ENOENT
    const symlinked = brainSandboxPrefix("/h", {
      platform: "linux",
      env: {},
      exists: (p) => p === "/h/.claude/.credentials.json",
      realpath: (p) => (p === "/h/.claude/.credentials.json" ? "/h/.agents/.credentials.json" : p),
      bwrapBin: "/usr/bin/bwrap",
    })
    expect(symlinked.join(" ")).toContain("--ro-bind /dev/null /h/.agents/.credentials.json")
  })

  test.skipIf(process.platform !== "linux" || !Bun.which("bwrap"))(
    "empirical Linux bwrap smoke test: agy --version runs, brain dir is EROFS, and ~/.claude-companion is empty",
    async () => {
      const brainDir = join(import.meta.dir, "..", "..", "brain")
      const home = homedir()

      // 1. Writing inside brain/ fails with Read-only file system (EROFS)
      const writeProbe = wrapBrainSandboxCommand("/bin/sh", [
        "-c",
        `touch "${join(brainDir, ".sandbox-ro-probe")}" 2>&1; echo "EXIT=$?"`,
      ], { brainDir })
      expect(writeProbe.sandboxed).toBe(true)
      expect(writeProbe.args).toContain("--die-with-parent")
      const writeProc = Bun.spawn([writeProbe.cmd, ...writeProbe.args], { stdout: "pipe", stderr: "pipe" })
      const writeOut = await new Response(writeProc.stdout).text()
      await writeProc.exited
      expect(writeOut).toMatch(/Read-only file system/i)
      expect(writeOut).not.toContain("EXIT=0")

      // 1b. Even when brainDir lives directly under /tmp (which is bind-mounted rw), brainDir stays strictly EROFS
      const tmpRoot = mkdtempSync(join("/tmp", "cc-bwrap-tmp-brain-"))
      const tmpBrainDir = join(tmpRoot, "brain")
      mkdirSync(tmpBrainDir, { recursive: true })
      try {
        const tmpProbe = wrapBrainSandboxCommand("/bin/sh", [
          "-c",
          `touch "${join(tmpRoot, "ok.txt")}" && echo "TMP_OK"; touch "${join(tmpBrainDir, "nope.txt")}" 2>&1; echo "BRAIN_EXIT=$?"`,
        ], { brainDir: tmpBrainDir })
        const tmpProc = Bun.spawn([tmpProbe.cmd, ...tmpProbe.args], { stdout: "pipe", stderr: "pipe" })
        const tmpOut = await new Response(tmpProc.stdout).text()
        await tmpProc.exited
        expect(tmpOut).toContain("TMP_OK")
        expect(tmpOut).toMatch(/Read-only file system/i)
        expect(tmpOut).not.toContain("BRAIN_EXIT=0")
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true })
      }

      // 2. ~/.claude-companion is masked to an empty tmpfs inside the sandbox
      const companionDir = join(home, ".claude-companion")
      if (existsSync(companionDir)) {
        const lsProbe = wrapBrainSandboxCommand("/bin/sh", ["-c", `ls -A "${companionDir}"`])
        const lsProc = Bun.spawn([lsProbe.cmd, ...lsProbe.args], { stdout: "pipe", stderr: "pipe" })
        const [lsOut, lsCode] = await Promise.all([new Response(lsProc.stdout).text(), lsProc.exited])
        expect(lsCode).toBe(0)
        expect(lsOut.trim()).toBe("")
      } else {
        // Synthetic home with a sentinel file inside ~/.claude-companion to prove masking even on clean CI hosts
        const fakeHome = mkdtempSync(join(tmpdir(), "cc-bwrap-home-"))
        try {
          mkdirSync(join(fakeHome, ".claude-companion"), { recursive: true })
          writeFileSync(join(fakeHome, ".claude-companion", "dummy.txt"), "masked")
          const lsProbe = wrapBrainSandboxCommand("/bin/sh", ["-c", `ls -A "${join(fakeHome, ".claude-companion")}"`], { home: fakeHome })
          const lsProc = Bun.spawn([lsProbe.cmd, ...lsProbe.args], { stdout: "pipe", stderr: "pipe" })
          const [lsOut, lsCode] = await Promise.all([new Response(lsProc.stdout).text(), lsProc.exited])
          expect(lsCode).toBe(0)
          expect(lsOut.trim()).toBe("")
        } finally {
          rmSync(fakeHome, { recursive: true, force: true })
        }
      }

      // 3. agy --version executes cleanly inside the generated bwrap args when agy is installed
      const agy = agyBin(home)
      if (existsSync(agy) || Bun.which(agy)) {
        const agyProbe = wrapBrainSandboxCommand(agy, ["--version"])
        const agyProc = Bun.spawn([agyProbe.cmd, ...agyProbe.args], { stdout: "pipe", stderr: "pipe" })
        const [agyOut, agyErr, agyCode] = await Promise.all([
          new Response(agyProc.stdout).text(),
          new Response(agyProc.stderr).text(),
          agyProc.exited,
        ])
        expect(agyCode).toBe(0)
        expect(`${agyOut}${agyErr}`.trim().length).toBeGreaterThan(0)
      }
    },
  )
})

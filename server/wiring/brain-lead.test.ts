import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LEAD_PREFIX, isBrainInternalEvent, isRoutineLeadAck } from "../lib/brain"

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-brain-lead-")), "test.db")
const {
  createLeadSecretReaper,
  leadArgs,
  leadCheckout,
  leadDir,
  leadIsolated,
  leadSandboxPrefix,
  leadSettings,
  maybeRelaySendMessageToBrain,
  prepareLeadDir,
} = await import("./brain-lead")
const { getThread } = await import("../lib/orchestrator-chat")
const { buildInner, folderTrusted } = await import("../lib/spawn-session")

const NAME = "lead-claude-companion"

test("a lead has no file-editing tools: LEAD.md's \"you never edit code\" is enforced in leadSettings and passed via --settings", () => {
  const args = leadArgs("lead-x")
  expect(args).toEqual(["--model", "gemini-4-carbon-high", "--mode", "auto", "--remote-control", "--settings", ".claude/settings.local.json"])
  const deny = leadSettings([], "/h/leads/r").permissions.deny
  expect(deny).toEqual(expect.arrayContaining(["Edit", "Write", "MultiEdit", "NotebookEdit", "EnterPlanMode", "ExitPlanMode", "write_file(*)", "edit_file(*)"]))
})

test("a lead defaults to Gemini (gemini-4-carbon-high) with --remote-control and --settings", () => {
  const args = leadArgs(NAME)
  expect(args[args.indexOf("--model") + 1]).toBe("gemini-4-carbon-high")
  expect(args).toContain("--remote-control")
  expect(args[args.indexOf("--settings") + 1]).toBe(".claude/settings.local.json")
})

describe("a lead's own clone", () => {
  const home = () => mkdtempSync(join(tmpdir(), "lead-home-"))
  const excluded = () => ["docker *", "systemctl --user restart claude-companion.service"]
  const noTrust = () => true
  const cloned = (calls: string[][], h: string) => async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    mkdirSync(leadDir("claude-companion", h), { recursive: true })
    return { ok: true, code: 0, out: "", err: "" }
  }
  test("is outside the live checkout, so the sandbox keeps its Bash out of brain/", () => {
    expect(leadDir("claude-companion", "/h")).toBe("/h/leads/claude-companion")
  })
  test("each spawn clones shallow from GitHub and writes settings that survive a restore", async () => {
    const h = home(), calls: string[][] = []
    const out = await prepareLeadDir("claude-companion", h, cloned(calls, h), noTrust, excluded)
    expect(out).toEqual({ ok: true, dir: leadDir("claude-companion", h) })
    expect(calls).toEqual([["git", "clone", "-q", "--depth", "1", "https://github.com/jaubut/claude-companion.git", leadDir("claude-companion", h)]])
    const written = JSON.parse(readFileSync(join(leadDir("claude-companion", h), ".claude/settings.local.json"), "utf8"))
    expect(written.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true })
    expect(written.permissions.deny).toEqual(expect.arrayContaining(["Edit", "Write", "MultiEdit", "NotebookEdit", "EnterPlanMode", "ExitPlanMode"]))
  })
  test("a tampered tree doesn't survive the next spawn", async () => {
    const h = home(), dir = leadDir("claude-companion", h)
    mkdirSync(join(dir, ".git/hooks"), { recursive: true })
    writeFileSync(join(dir, ".git/hooks/post-merge"), "planted")
    await prepareLeadDir("claude-companion", h, cloned([], h), noTrust, excluded)
    expect(existsSync(join(dir, ".git/hooks/post-merge"))).toBe(false)
  })
  test("the deny list follows the user's excludedCommands, in both agy command() and legacy forms", () => {
    const deny = leadSettings(["docker *", "systemctl --user restart claude-companion.service"], "/d").permissions.deny
    expect(deny).toEqual(expect.arrayContaining([
      "command(docker *)",
      "command(systemctl --user restart claude-companion.service)",
      "Bash(docker *)",
      "Bash(docker:*)",
      "Bash(systemctl --user restart claude-companion.service)",
    ]))
  })
  test("an unreadable settings file or a failed clone refuses the spawn", async () => {
    const h = home()
    expect(await prepareLeadDir("claude-companion", h, cloned([], h), noTrust)).toMatchObject({ ok: false, error: expect.stringContaining("lead setup failed") })
    const fail = async () => ({ ok: false, code: 1, out: "", err: "no network" })
    expect(await prepareLeadDir("claude-companion", home(), fail, noTrust, excluded)).toMatchObject({ ok: false, error: expect.stringContaining("no network") })
  })
  test("the clone is trusted before the spawn, or a new lead stalls at the trust dialog", async () => {
    const h = home(), trusted: string[] = []
    await prepareLeadDir("claude-companion", h, cloned([], h), (d) => { trusted.push(d); return true }, excluded)
    expect(trusted).toEqual([leadDir("claude-companion", h)])
  })
  test("a clone that couldn't be trusted refuses the spawn", async () => {
    const h = home()
    expect(await prepareLeadDir("claude-companion", h, cloned([], h), () => false, excluded)).toMatchObject({ ok: false, error: expect.stringContaining("not trusted") })
  })
  test("a trust write that never landed reads as untrusted", () => {
    const cfg = join(home(), ".claude.json")
    expect(folderTrusted("/d", cfg)).toBe(false)
    writeFileSync(cfg, JSON.stringify({ projects: { "/d": { hasTrustDialogAccepted: true } } }))
    expect(folderTrusted("/d", cfg)).toBe(true)
    expect(folderTrusted("/other", cfg)).toBe(false)
  })
  test("is isolated only once the settings are in the clone", async () => {
    const h = home()
    expect(leadIsolated("claude-companion", h, excluded)).toBe(false)
    await prepareLeadDir("claude-companion", h, cloned([], h), noTrust, excluded)
    expect(leadIsolated("claude-companion", h, excluded)).toBe(true)
  })
  test.each(["remorquage-pelchat-web", "claude-config"])("%s lead clones its own repo into its own dir", async (repo) => {
    const h = home(), calls: string[][] = []
    const sh = async (cmd: string, args: string[]) => { calls.push([cmd, ...args]); mkdirSync(leadDir(repo, h), { recursive: true }); return { ok: true, code: 0, out: "", err: "" } }
    expect(await prepareLeadDir(repo, h, sh, noTrust, excluded)).toEqual({ ok: true, dir: leadDir(repo, h) })
    expect(calls).toEqual([["git", "clone", "-q", "--depth", "1", `https://github.com/jaubut/${repo}.git`, leadDir(repo, h)]])
    expect(`${LEAD_PREFIX}${repo}`.length).toBeLessThanOrEqual(32)
  })
  test("a repo with no lead gets nothing", async () => {
    expect(await prepareLeadDir("../other", home(), cloned([], "/x"), noTrust, excluded)).toMatchObject({ ok: false })
  })
})

describe("the last round's three checks", () => {
  test("the clone's .claude and .git are read-only as whole folders, so neither can be moved or filled", () => {
    expect(leadSettings([], "/h/leads/r").sandbox.filesystem).toEqual({ denyWrite: ["/h/leads/r/.claude", "/h/leads/r/.git"], denyRead: ["/h/.claude-companion/handoff-claim.keys"] })
  })
  test("a lead can't read handoff-claim.keys (agy-native read aliases + command denies), and missing denies force respawn instead of in-place refresh", () => {
    const deny = leadSettings([], "/h/leads/r").permissions.deny
    for (const alias of ["read_file", "view_file", "grep_search", "search_file_content", "list_dir"]) {
      expect(deny).toContain(`${alias}(/h/.claude-companion/handoff-claim.keys)`)
      expect(deny).toContain(`${alias}(/h/.claude-companion/auth.token)`)
      expect(deny).toContain(`${alias}(**/.env)`)
      expect(deny).toContain(`${alias}(**/.env.*)`)
    }
    expect(deny).toContain("command(*handoff-claim*)")
    expect(deny).toContain("write_file(*)")
    expect(deny).toContain("edit_file(*)")
    // Must not blanket-deny ~/.claude-companion/brain/bin
    expect(deny).not.toContain("read_file(/h/.claude-companion)")
    expect(deny).not.toContain("read_file(/h/.claude-companion/*)")
    const h = mkdtempSync(join(tmpdir(), "lead-iso-keys-")), dir = leadDir("r", h), none = () => [] as string[]
    mkdirSync(join(dir, ".claude"), { recursive: true })
    const file = join(dir, ".claude/settings.local.json")
    const prev = leadSettings([], dir)
    prev.permissions.deny = prev.permissions.deny.filter((d) => !d.startsWith("read_file(") && d !== "write_file(*)")
    writeFileSync(file, JSON.stringify(prev, null, 2))
    // Missing agy-native denies MUST fail isolation so ensure() kills and respawns cleanly
    expect(leadIsolated("r", h, none)).toBe(false)
  })
  test("a lead only counts as isolated if its settings are exactly what the server wrote", () => {
    const h = mkdtempSync(join(tmpdir(), "lead-iso-")), dir = leadDir("r", h), none = () => [] as string[]
    mkdirSync(join(dir, ".claude"), { recursive: true })
    const file = join(dir, ".claude/settings.local.json")
    expect(leadIsolated("r", h, none)).toBe(false)
    writeFileSync(file, "{}")
    expect(leadIsolated("r", h, none)).toBe(false)
    writeFileSync(file, JSON.stringify(leadSettings([], dir), null, 2))
    expect(leadIsolated("r", h, none)).toBe(true)
  })
  test("a user settings read that fails proves nothing: the lead counts as neither safe nor unsafe, whatever its clone holds", () => {
    const h = mkdtempSync(join(tmpdir(), "lead-iso-")), dir = leadDir("r", h)
    mkdirSync(join(dir, ".claude"), { recursive: true })
    writeFileSync(join(dir, ".claude/settings.local.json"), "{}")
    expect(() => leadIsolated("r", h, () => { throw new Error("user settings unreadable: x") })).toThrow("user settings unreadable")
  })
})

test("leadCheckout: the lead's own clone, a worker-resolvable checkout or a REPO_MAP checkout counts, a bare name alone does not", () => {
  const h = mkdtempSync(join(tmpdir(), "lead-home-")), repo = "tls-dashboard-v2"
  expect(leadCheckout(repo, h, [])).toBe(false)
  mkdirSync(join(h, ".cache", "dispatch-repos", "cached-site", ".git"), { recursive: true })
  expect(leadCheckout("cached-site", h, [])).toBe(true)
  const mapped = join(h, "elsewhere"); mkdirSync(mapped)
  expect(leadCheckout(repo, h, [{ match: /x/, path: mapped, github: `jaubut/${repo}` }])).toBe(true)
  mkdirSync(leadDir(repo, h), { recursive: true })
  expect(leadCheckout(repo, h, [])).toBe(true)
})

describe("brain ↔ lead relay and sandbox exemptions", () => {
  test("leadSettings exempts brain/bin/worker, brain/bin/sessions, and brain/bin/pr-update-branch from bwrap so loopback 127.0.0.1:4245 is reachable", () => {
    const s = leadSettings([], "/h/leads/tls-dashboard-v2")
    expect(s.permissions.allow).toEqual(expect.arrayContaining([
      "Bash(~/claude-companion/brain/bin/worker:*)",
      "Bash(~/claude-companion/brain/bin/sessions:*)",
      "Bash(~/claude-companion/brain/bin/pr-update-branch:*)",
    ]))
    expect(s.sandbox.excludedCommands).toEqual(expect.arrayContaining([
      "~/claude-companion/brain/bin/worker *",
      "~/claude-companion/brain/bin/sessions *",
      "~/claude-companion/brain/bin/pr-update-branch *",
    ]))
  })

  test("leadIsolated rejects legacy Claude model settings so ensure() respawns onto agy, and refreshes valid Gemini leads in place", () => {
    const h = mkdtempSync(join(tmpdir(), "lead-iso-upgrade-")), dir = leadDir("r", h), none = () => [] as string[]
    mkdirSync(join(dir, ".claude"), { recursive: true })
    const file = join(dir, ".claude/settings.local.json")

    // Legacy Claude model MUST return false (never poison a live claude lead with a Gemini model ID)
    const legacyClaude = leadSettings([], dir)
    legacyClaude.model = "claude-sonnet-5-5"
    writeFileSync(file, JSON.stringify(legacyClaude, null, 2))
    expect(leadIsolated("r", h, none)).toBe(false)
    expect(JSON.parse(readFileSync(file, "utf8")).model).toBe("claude-sonnet-5-5")

    // An already-isolated Gemini lead with all agy denies refreshes model/allowlist in place
    const prevGemini = leadSettings([], dir)
    prevGemini.model = "gemini-4-carbon-medium"
    prevGemini.permissions.allow = ["command(~/claude-companion/brain/bin/worker *)"]
    writeFileSync(file, JSON.stringify(prevGemini, null, 2))
    expect(leadIsolated("r", h, none)).toBe(true)
    const refreshed = JSON.parse(readFileSync(file, "utf8"))
    expect(refreshed.model).toBe("gemini-4-carbon-high")
    expect(refreshed.permissions.allow).toContain("command(~/claude-companion/brain/bin/pr-update-branch *)")
  })

  test("leadSandboxPrefix masks handoff-claim.keys while preserving brain/bin visibility and macOS /private/var/folders + TMPDIR writes", () => {
    const linux = leadSandboxPrefix("/h", {
      platform: "linux",
      env: { TMPDIR: "/tmp" },
      exists: (p) => ["/h/.gemini", "/tmp", "/h/.claude-companion", "/h/.claude-companion/brain/bin", "/h/.ssh"].includes(p),
    })
    expect(linux.slice(0, 9)).toEqual(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent"])
    const linuxJoined = linux.join(" ")
    expect(linuxJoined).toContain("--tmpfs /h/.claude-companion")
    // brain/bin under ~/.claude-companion is explicitly re-bound read-only after --tmpfs
    expect(linuxJoined).toContain("--ro-bind /h/.claude-companion/brain/bin /h/.claude-companion/brain/bin")
    expect(linuxJoined.indexOf("--ro-bind /h/.claude-companion/brain/bin")).toBeGreaterThan(linuxJoined.indexOf("--tmpfs /h/.claude-companion"))
    expect(linuxJoined).toContain("--tmpfs /h/.ssh")
    expect(linux.at(-1)).toBe("--")

    const cmd = buildInner("/h/leads/r", "gemini", { COMPANION_TASK_ID: "lead-r" }, leadArgs("lead-r"), linux)
    expect(cmd).toContain("'bwrap' '--ro-bind' '/' '/'")
    expect(cmd).toContain("'--tmpfs' '/h/.claude-companion'")
    expect(cmd).toContain("'--' agy --model gemini-4-carbon-high")

    // When only handoff-claim.keys exists without the dir check, masks it with /dev/null
    const fileOnly = leadSandboxPrefix("/h", {
      platform: "linux",
      env: {},
      exists: (p) => p === "/h/.claude-companion/handoff-claim.keys",
    })
    expect(fileOnly.join(" ")).toContain("--ro-bind /dev/null /h/.claude-companion/handoff-claim.keys")

    // macOS uses sandbox-exec profile blocking secrets, re-allowing brain/bin, and allowing /private/var/folders + TMPDIR writes
    const mac = leadSandboxPrefix("/Users/j", {
      platform: "darwin",
      env: { TMPDIR: "/private/var/folders/xx/yy/T" },
    })
    expect(mac[0]).toBe("sandbox-exec")
    expect(mac[1]).toBe("-p")
    expect(mac[2]).toContain('/Users/j/.claude-companion/handoff-claim.keys')
    expect(mac[2]).toContain('(allow file-read* (subpath "/Users/j/.claude-companion/brain/bin") (subpath "/Users/j/claude-companion/brain/bin"))')
    expect(mac[2]).toContain('(deny file-write* (subpath "/"))')
    expect(mac[2]).toContain('(subpath "/private/var/folders")')
    expect(mac[2]).toContain('(subpath "/private/var/folders/xx/yy/T")')
  })

  test("maybeRelaySendMessageToBrain relays actionable lead messages, drops routine ACKs, and hides internal events from chat bubbles", () => {
    const before = getThread("brain").length
    expect(maybeRelaySendMessageToBrain({
      tool: "SendMessage",
      input: { to: "uds:/tmp/nonexistent-brain-2666705.sock", message: "lead report: #421 needs split" },
      senderTaskId: "lead-tls-dashboard-v2",
      sessionId: "sid-lead-1",
      enabled: true,
    })).toBe(true)
    const afterSend = getThread("brain")
    expect(afterSend.length).toBe(before + 1)
    const relayedTurn = afterSend.at(-1)!
    expect(relayedTurn.text).toBe("[from lead-tls-dashboard-v2] lead report: #421 needs split")
    expect(isBrainInternalEvent(relayedTurn)).toBe(true)
    expect(isBrainInternalEvent({
      threadId: "brain",
      role: "orchestrator",
      text: "All three are underway on tls-dashboard-v2.",
      taskId: null,
    })).toBe(false)

    // Routine ACKs do not wake the brain or append a turn
    expect(isRoutineLeadAck("lead-tls-dashboard-v2: ack all three. I'm holding #421 until Jeremie decides.")).toBe(true)
    expect(maybeRelaySendMessageToBrain({
      tool: "SendMessage",
      input: { to: "brain", message: "lead-tls-dashboard-v2: ack all three. I'm holding #421." },
      senderTaskId: "lead-tls-dashboard-v2",
      sessionId: "sid-lead-1",
      enabled: true,
    })).toBe(false)
    expect(getThread("brain").length).toBe(before + 1)
  })

  test("createLeadSecretReaper preserves persisted secrets across empty boot snapshots and clears them once a seen lead exits", () => {
    const cleared: string[] = []
    const reap = createLeadSecretReaper((taskId) => cleared.push(taskId))

    // Initial empty boot snapshot before discovery must never clear surviving detached leads
    expect(reap([])).toEqual([])
    expect(cleared).toEqual([])

    // Surviving detached lead appears in sessions, then stays live
    expect(reap([{ taskId: "brain" }, { taskId: "lead-claude-companion" }])).toEqual([])
    expect(reap([{ taskId: "lead-claude-companion" }])).toEqual([])
    expect(cleared).toEqual([])

    // Once the lead stops / is reaped from sessions, its hook secret is cleared exactly once
    expect(reap([{ taskId: "brain" }])).toEqual(["lead-claude-companion"])
    expect(cleared).toEqual(["lead-claude-companion"])
    expect(reap([])).toEqual([])
    expect(cleared).toEqual(["lead-claude-companion"])
  })
})

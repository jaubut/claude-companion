import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BASE_DISALLOWED,
  type ReadonlySpec,
  buildAgyReadonlyArgs,
  buildAgyReadonlySettings,
  wrapAgyReadonlySandbox,
} from "./readonly-claude"

function makeSpec(over: Partial<ReadonlySpec> = {}): ReadonlySpec {
  return {
    model: "gemini-4-carbon-high",
    system: "Read-only inspector.",
    tools: "Read,Grep,Glob,Bash",
    addDirs: ["/", "/tmp/mem"],
    allowed: ["Read", "Grep", "Glob", "Bash(git status *)", "Bash(gh pr view *)"],
    disallowed: [...BASE_DISALLOWED, "Bash(npm * install*)"],
    ...over,
  }
}

describe("agy read-only permission translation & sandboxing", () => {
  test("translates spec.tools, spec.allowed, spec.disallowed, mutating denies, and secret denies into agy-native rules", () => {
    const raw = buildAgyReadonlySettings(makeSpec(), { home: "/h/u", cwd: "/repo/app" })
    const cfg = JSON.parse(raw) as {
      disableSlashCommands?: boolean
      disableAllHooks?: boolean
      permissions: { allow?: string[]; deny: string[] }
    }
    expect(cfg.disableSlashCommands).toBe(true)
    expect(cfg.disableAllHooks).toBe(true)
    expect(cfg.permissions.allow).toEqual(["command(git status *)", "command(gh pr view *)"])

    const deny = cfg.permissions.deny
    for (const rule of [
      "write_file(*)",
      "edit_file(*)",
      "mcp(*)",
      "invoke_subagent(*)",
      "define_subagent(*)",
      "run_workflow(*)",
      "swarm(*)",
      "schedule(*)",
      "read_file(.env)",
      "read_file(.env.*)",
      "read_file(**/.env)",
      "read_file(**/.env.*)",
      "read_file(/repo/app/.env)",
      "read_file(/repo/app/.env.*)",
      "read_file(/h/u/.claude-companion/*)",
      "read_file(/h/u/.ssh/*)",
      "read_file(/h/u/.config/*)",
      "read_file(**/*.pem)",
      "read_file(**/*.key)",
      "read_file(**/*credentials*)",
      "command(*tls-agent*)",
      "command(*.env*)",
      "command(*handoff-claim*)",
      "command(npm * install*)",
      "command(git push*)",
      "command(rm *)",
    ]) {
      expect(deny).toContain(rule)
    }
  })

  test("denies run_command(*) and command(*) completely when Bash is absent from spec.tools", () => {
    const raw = buildAgyReadonlySettings(makeSpec({ tools: "Read,Grep,Glob", allowed: ["Read"] }), { home: "/h/u" })
    const cfg = JSON.parse(raw) as { permissions: { allow?: string[]; deny: string[] } }
    expect(cfg.permissions.allow).toBeUndefined()
    expect(cfg.permissions.deny).toContain("run_command(*)")
    expect(cfg.permissions.deny).toContain("command(*)")
  })

  test("buildAgyReadonlyArgs never forwards Claude's --add-dir roots to agy", () => {
    const args = buildAgyReadonlyArgs("/usr/bin/agy", "Inspect PR #1", makeSpec({ addDirs: ["/", "/h/u/memory"] }), { home: "/h/u", cwd: "/repo/app" })
    expect(args[0]).toBe("/usr/bin/agy")
    expect(args).toContain("--disable-slash-commands")
    expect(args).toContain("--mode")
    expect(args[args.indexOf("--mode") + 1]).toBe("plan")
    expect(args).toContain("--settings")
    expect(args).not.toContain("--add-dir")
  })

  test("wrapAgyReadonlySandbox mounts root read-only and masks secret dirs and repo .env files via bwrap", () => {
    const root = mkdtempSync(join(tmpdir(), "ro-sandbox-"))
    const home = join(root, "home")
    const cwd = join(root, "repo")
    try {
      mkdirSync(join(home, ".claude-companion"), { recursive: true })
      mkdirSync(join(home, ".ssh"), { recursive: true })
      mkdirSync(join(home, ".gemini"), { recursive: true })
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(cwd, ".env"), "SECRET=1\n")
      writeFileSync(join(cwd, ".env.local"), "SECRET=2\n")

      const wrapped = wrapAgyReadonlySandbox(["/usr/bin/agy", "--print=hi"], {
        home,
        cwd,
        env: { TMPDIR: "/tmp" },
        platform: "linux",
        bwrapBin: "/usr/bin/bwrap",
      })
      expect(wrapped.slice(0, 8)).toEqual(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
      expect(wrapped).toContain("--tmpfs")
      expect(wrapped[wrapped.indexOf("--tmpfs") + 1]).toBe(join(home, ".claude-companion"))
      const joined = wrapped.join(" ")
      expect(joined).toContain(`--tmpfs ${join(home, ".ssh")}`)
      expect(joined).toContain(`--ro-bind /dev/null ${join(cwd, ".env")}`)
      expect(joined).toContain(`--ro-bind /dev/null ${join(cwd, ".env.local")}`)
      expect(joined).toContain(`--bind ${join(home, ".gemini")} ${join(home, ".gemini")}`)
      expect(wrapped.slice(-3)).toEqual(["--", "/usr/bin/agy", "--print=hi"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

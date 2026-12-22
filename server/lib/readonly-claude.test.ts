import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BASE_DISALLOWED,
  type ReadonlySpec,
  buildAgyReadonlyArgs,
  buildAgyReadonlySettings,
  formatAgyReadonlyStdin,
  wrapAgyReadonlySandbox,
} from "./readonly-claude"
import { GEMINI_INLINE_PROMPT_MAX } from "./worker-invocation"

function makeSpec(over: Partial<ReadonlySpec> = {}): ReadonlySpec {
  return {
    model: "gemini-4-carbon-high",
    system: "Read-only inspector.",
    tools: "Read,Grep,Glob,Bash",
    addDirs: ["/", "/tmp/mem"],
    allowed: ["Read", "Grep", "Glob", "Bash(git status *)", "Bash(gh pr view:*)"],
    disallowed: [...BASE_DISALLOWED, "Bash(npm * install*)", "Bash(docker:*)"],
    ...over,
  }
}

describe("agy read-only permission translation & sandboxing", () => {
  test("translates spec.tools, spec.allowed/disallowed (incl. colon wildcards), MCP denies, and secret denies across all agy read-tool aliases", () => {
    const raw = buildAgyReadonlySettings(makeSpec(), { home: "/h/u", cwd: "/repo/app" })
    const cfg = JSON.parse(raw) as {
      disableSlashCommands?: boolean
      disableAllHooks?: boolean
      permissions: { allow?: string[]; deny: string[] }
    }
    expect(cfg.disableSlashCommands).toBe(true)
    expect(cfg.disableAllHooks).toBe(true)
    // Colon wildcard Bash(gh pr view:*) normalized to command(gh pr view *) and run_command(gh pr view *)
    expect(cfg.permissions.allow).toEqual([
      "command(git status *)",
      "run_command(git status *)",
      "command(gh pr view *)",
      "run_command(gh pr view *)",
    ])

    const deny = cfg.permissions.deny
    for (const rule of [
      "write_file(*)",
      "edit_file(*)",
      "mcp(*)",
      "call_mcp_tool(*)",
      "list_resources(*)",
      "read_resource(*)",
      "read_url_content(*)",
      "invoke_subagent(*)",
      "define_subagent(*)",
      "run_workflow(*)",
      "swarm(*)",
      "schedule(*)",
      "command(*tls-agent*)",
      "run_command(*tls-agent*)",
      "command(*.env*)",
      "command(*handoff-claim*)",
      "command(npm * install*)",
      "command(docker *)",
      "run_command(docker *)",
      "command(git push*)",
      "command(rm *)",
    ]) {
      expect(deny).toContain(rule)
    }

    // Secret reads covered across EVERY agy read-tool alias
    for (const alias of ["read_file", "view_file", "grep_search", "search_file_content", "glob", "find_by_name", "list_dir"]) {
      expect(deny).toContain(`${alias}(.env)`)
      expect(deny).toContain(`${alias}(.env.*)`)
      expect(deny).toContain(`${alias}(**/.env)`)
      expect(deny).toContain(`${alias}(/repo/app/.env)`)
      expect(deny).toContain(`${alias}(/h/u/.claude-companion/*)`)
      expect(deny).toContain(`${alias}(/h/u/.ssh/*)`)
      expect(deny).toContain(`${alias}(**/*.pem)`)
      expect(deny).toContain(`${alias}(**/*.key)`)
      expect(deny).toContain(`${alias}(**/*credentials*)`)
    }
  })

  test("denies run_command(*), command(*), and all read aliases when Bash/Read are absent, and delivers >90 KB prompts over stdin without read_file", () => {
    const spec = makeSpec({ tools: "", allowed: [] })
    const raw = buildAgyReadonlySettings(spec, { home: "/h/u" })
    const cfg = JSON.parse(raw) as { permissions: { allow?: string[]; deny: string[] } }
    expect(cfg.permissions.allow).toBeUndefined()
    expect(cfg.permissions.deny).toContain("run_command(*)")
    expect(cfg.permissions.deny).toContain("command(*)")
    for (const alias of ["read_file", "view_file", "grep_search", "search_file_content", "glob", "find_by_name", "list_dir"]) {
      expect(cfg.permissions.deny).toContain(`${alias}(*)`)
    }

    const hugePrompt = "z".repeat(GEMINI_INLINE_PROMPT_MAX + 5_000)
    const args = buildAgyReadonlyArgs("/usr/bin/agy", hugePrompt, spec, { home: "/h/u" })
    expect(args).toContain("--print=")
    expect(args).toContain("--input-format")
    expect(args[args.indexOf("--input-format") + 1]).toBe("stream-json")
    expect(args).not.toContain("--add-dir")

    const stdinLine = formatAgyReadonlyStdin(hugePrompt, spec)
    const parsed = JSON.parse(stdinLine) as { event: string; message: { content: string } }
    expect(parsed.event).toBe("user")
    expect(parsed.message.content).toContain("Read-only inspector.")
    expect(parsed.message.content.length).toBeGreaterThan(GEMINI_INLINE_PROMPT_MAX)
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

  test("wrapAgyReadonlySandbox mounts root read-only, masks secrets, ensures valid --chdir (even if cwd under ~/.claude-companion), and supports darwin sandbox-exec", () => {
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

      const wrapped = wrapAgyReadonlySandbox(["/usr/bin/agy", "--print="], {
        home,
        cwd,
        env: { TMPDIR: "/tmp" },
        platform: "linux",
        bwrapBin: "/usr/bin/bwrap",
      })
      expect(wrapped.slice(0, 8)).toEqual(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
      const joined = wrapped.join(" ")
      expect(joined).toContain(`--tmpfs ${join(home, ".claude-companion")}`)
      expect(joined).toContain(`--tmpfs ${join(home, ".ssh")}`)
      expect(joined).toContain(`--ro-bind /dev/null ${join(cwd, ".env")}`)
      expect(joined).toContain(`--ro-bind /dev/null ${join(cwd, ".env.local")}`)
      expect(joined).toContain(`--bind ${join(home, ".gemini")} ${join(home, ".gemini")}`)
      expect(joined).toContain(`--chdir ${cwd}`)
      expect(wrapped.slice(-3)).toEqual(["--", "/usr/bin/agy", "--print="])

      // If caller passes a cwd inside ~/.claude-companion, --dir recreates it after --tmpfs before --chdir
      const legacyCwd = join(home, ".claude-companion", "investigate")
      const legacyWrapped = wrapAgyReadonlySandbox(["/usr/bin/agy", "--print="], {
        home,
        cwd: legacyCwd,
        env: { TMPDIR: "/tmp" },
        platform: "linux",
        bwrapBin: "/usr/bin/bwrap",
      })
      const tmpfsIdx = legacyWrapped.indexOf("--tmpfs")
      const dirIdx = legacyWrapped.indexOf("--dir")
      const chdirIdx = legacyWrapped.indexOf("--chdir")
      expect(dirIdx).toBeGreaterThan(tmpfsIdx)
      expect(legacyWrapped[dirIdx + 1]).toBe(legacyCwd)
      expect(chdirIdx).toBeGreaterThan(dirIdx)
      expect(legacyWrapped[chdirIdx + 1]).toBe(legacyCwd)

      // macOS darwin fallback uses sandbox-exec allowing /private/var/folders + TMPDIR and denying secrets & cwd/.env*
      const mac = wrapAgyReadonlySandbox(["/usr/bin/agy", "--print="], {
        home,
        cwd,
        env: { TMPDIR: "/private/var/folders/ab/cd/T" },
        platform: "darwin",
      })
      expect(mac[0]).toBe("sandbox-exec")
      expect(mac[1]).toBe("-p")
      expect(mac[2]).toContain(`(subpath "${join(home, ".claude-companion")}")`)
      expect(mac[2]).toContain(`(literal "${join(cwd, ".env")}")`)
      expect(mac[2]).toContain('(subpath "/private/var/folders")')
      expect(mac[2]).toContain('(subpath "/private/var/folders/ab/cd/T")')
      expect(mac.slice(-2)).toEqual(["/usr/bin/agy", "--print="])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

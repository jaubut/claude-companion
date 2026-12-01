import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { localizeCwd } from "./body-fix"

const none = () => false
const only = (...paths: string[]) => (p: string) => paths.includes(p)

describe("localizeCwd", () => {
  test("expands ~ and ~/ against this host's home", () => {
    expect(localizeCwd("~", "/Users/jeremieaubut", none)).toBe("/Users/jeremieaubut")
    expect(localizeCwd("~/.claude", "/Users/jeremieaubut", none)).toBe("/Users/jeremieaubut/.claude")
  })

  test("re-roots the other host's home when the path doesn't exist here", () => {
    expect(localizeCwd("/home/aubut/.claude", "/Users/jeremieaubut", none)).toBe("/Users/jeremieaubut/.claude")
    expect(localizeCwd("/Users/jeremieaubut/tls-dashboard-v2", "/home/aubut", none)).toBe("/home/aubut/tls-dashboard-v2")
    expect(localizeCwd("/home/aubut", "/Users/jeremieaubut", none)).toBe("/Users/jeremieaubut")
  })

  test("keeps a path that exists on this host", () => {
    expect(localizeCwd("/home/aubut/.claude", "/Users/x", only("/home/aubut/.claude"))).toBe("/home/aubut/.claude")
  })

  test("default home honours process.env.HOME", () => {
    const saved = process.env.HOME
    process.env.HOME = "/tmp/cc-fake-home"
    try {
      expect(localizeCwd("~/.claude")).toBe("/tmp/cc-fake-home/.claude")
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
    }
  })

  test("leaves non-home paths alone", () => {
    expect(localizeCwd("/opt/app", "/Users/jeremieaubut", none)).toBe("/opt/app")
  })

  test("post-cutover: rewrites ~/.claude to ~/.agents even when non-git ~/.claude/projects runtime dir exists on disk", () => {
    const home = mkdtempSync(join(tmpdir(), "cc-localize-cutover-"))
    try {
      mkdirSync(join(home, ".agents", ".git"), { recursive: true })
      mkdirSync(join(home, ".agents", "tools"), { recursive: true })
      writeFileSync(join(home, ".agents", "tools", "pr-shepherd.ts"), "// shepherd\n")
      mkdirSync(join(home, ".claude", "projects", "-home-aubut"), { recursive: true })
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true })

      expect(localizeCwd("~/.claude", home)).toBe(join(home, ".agents"))
      expect(localizeCwd("/Users/jeremieaubut/.claude", home)).toBe(join(home, ".agents"))
      expect(localizeCwd(join(home, ".claude"), home)).toBe(join(home, ".agents"))
      expect(localizeCwd("~/.claude/tools/pr-shepherd.ts", home)).toBe(join(home, ".agents", "tools", "pr-shepherd.ts"))
      // Genuine Claude CLI transcript/session directories stay under ~/.claude
      expect(localizeCwd("~/.claude/projects/-home-aubut", home)).toBe(join(home, ".claude", "projects", "-home-aubut"))
      expect(localizeCwd("~/.claude/sessions", home)).toBe(join(home, ".claude", "sessions"))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

import { test, expect, spyOn } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  closeShellSession, createShellStore, descends, linkClaude, parseProcTable, getShellSession, listShellSessions, parseShellList,
  readShellSessions, shellWire, spawnShellSession, startShellPoll, store, wireSessions, type ShellDeps, type ShellSession,
} from "./shell-sessions"
import { resolveSpawnCwd } from "./spawn-session"
import type { DetachedDeps } from "./tmux-spawn-confirm"

// Phone-spawned terminal sessions: a login shell in a detached tmux session
// tagged `@companion_shell`, tmux itself as the record.

test("parseShellList keeps only tagged sessions, oldest first, times in ms", () => {
  const out = parseShellList([
    "cc-repo\t\t%3\t/x/repo\t1700000100",
    "sh-b\t1\t%9\t/x/b\t1700000200",
    "sh-a\t1\t%7\t/x/a\t1700000050",
    "",
  ].join("\n"), "/tmp/tmux-501/cc")
  expect(out.map((s) => s.key)).toEqual(["shell:sh-a", "shell:sh-b"])
  expect(out[0]).toEqual({ key: "shell:sh-a", name: "sh-a", cwd: "/x/a", herdrPane: "", tmuxPane: "%7", tmuxSocket: "/tmp/tmux-501/cc", createdAt: 1700000050000, panePid: 0, claudeKey: "" })
})

test("parseShellList: tmux's own socket_path wins over the fallback", () => {
  const out = parseShellList("sh-a\t1\t%7\t/x\t1\t/private/tmp/tmux-501/default\nsh-b\t1\t%8\t/y\t2\t\n", "/fallback")
  expect(out.map((s) => s.tmuxSocket)).toEqual(["/private/tmp/tmux-501/default", "/fallback"])
})

const A: ShellSession = { key: "shell:sh-a", name: "sh-a", cwd: "/x/a", herdrPane: "", tmuxPane: "%7", tmuxSocket: "", createdAt: 1, panePid: 0, claudeKey: "" }

test("store emits on a real change only: added, cd'd, removed", () => {
  const s = createShellStore()
  let emits = 0
  s.on(() => { emits++ })
  expect(s.replace([A])).toBe(true)
  expect(s.replace([{ ...A }])).toBe(false)
  expect(s.replace([{ ...A, cwd: "/x/a/sub" }])).toBe(true)
  expect(s.get("shell:sh-a")?.cwd).toBe("/x/a/sub")
  expect(s.replace([])).toBe(true)
  expect(s.get("shell:sh-a")).toBeUndefined()
  expect(emits).toBe(3)
})

test("wire record: agent shell with its pane, the fields the phone decodes", () => {
  expect(shellWire(A)).toMatchObject({ key: "shell:sh-a", agent: "shell", label: "sh-a", cwd: "/x/a", tmuxPane: "%7", tmuxSocket: "", herdrPane: "", sessionId: "", firstSeenAt: 1 })
})

test("wireSessions: no shells → the agent list itself; shells → appended after agents, never an ended row", () => {
  store.replace([])
  const agents = [{ key: "a", agent: "claude" }]
  expect(wireSessions(agents)).toBe(agents)
  store.replace([A])
  const rows = wireSessions(agents)
  expect(rows.map((s) => (s as { key: string }).key)).toEqual(["a", "shell:sh-a"])
  expect(rows.every((s) => (s as { agent?: string }).agent !== "ended")).toBe(true)
  store.replace([])
})

// ── A fake tmux server: new-session / set-option / has-session / list-sessions / send-keys / kill-session ──

interface FakeSess { name: string; pane: string; cwd: string; created: number; socket: string; pid: number; tagged: boolean }

function fakeTmux(opts: { dieAtOnce?: boolean; tagFails?: boolean; sendKeysFails?: boolean; noTmux?: boolean; listCode?: number } = {}) {
  const sessions = new Map<string, FakeSess>()
  const calls: string[][] = []
  let seq = 6
  const which = () => (opts.noTmux ? null : "/usr/bin/tmux")
  const target = (argv: string[]) => argv[argv.indexOf("-t") + 1] ?? ""
  const run: DetachedDeps["run"] = async (argv) => {
    calls.push(argv)
    if (argv.includes("new-session")) {
      const name = argv[argv.indexOf("-s") + 1]!
      if (!opts.dieAtOnce) {
        sessions.set(name, { name, pane: `%${++seq}`, cwd: argv[argv.indexOf("-c") + 1]!, created: 1700000000 + seq, socket: "/tmp/tmux-501/cc", pid: 100 + seq, tagged: false })
      }
      return { code: 0, stdout: "", stderr: "" }
    }
    if (argv.includes("set-option")) {
      const name = target(argv).replace(/^=/, "")
      if (argv.includes("@companion_shell")) {
        if (opts.tagFails) return { code: 1, stdout: "", stderr: "refused" }
        const s = sessions.get(name)
        if (s) s.tagged = true
      }
      return { code: 0, stdout: "", stderr: "" }
    }
    if (argv.includes("has-session")) return { code: sessions.has(target(argv).replace(/^=/, "")) ? 0 : 1, stdout: "", stderr: "" }
    if (argv.includes("display-message")) return { code: 0, stdout: "0", stderr: "" }
    if (argv.includes("capture-pane")) return { code: 0, stdout: "", stderr: "" }
    if (argv.includes("send-keys")) return opts.sendKeysFails ? { code: 1, stdout: "", stderr: "nope" } : { code: 0, stdout: "", stderr: "" }
    if (argv.includes("kill-session")) { sessions.delete(target(argv).replace(/^=/, "")); return { code: 0, stdout: "", stderr: "" } }
    if (argv.includes("list-sessions")) {
      if (opts.listCode !== undefined) return { code: opts.listCode, stdout: "", stderr: opts.listCode === -1 ? "timed out" : "no server running" }
      const rows = [...sessions.values()].map((s) => [s.name, s.tagged ? "1" : "", s.pane, s.cwd, String(s.created), s.socket, String(s.pid)].join("\t"))
      return { code: 0, stdout: rows.join("\n") + (rows.length ? "\n" : ""), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const deps: ShellDeps = { run, which, sleep: async () => {} }
  return { sessions, calls, deps }
}

test("spawn shell: no tmux on the host → tmux_not_found, nothing created", async () => {
  store.replace([])
  const f = fakeTmux({ noTmux: true })
  expect(await spawnShellSession("/x/repo", f.deps)).toEqual({ ok: false, error: "tmux_not_found: a terminal session needs tmux on this host" })
  expect(f.calls).toEqual([])
})

test("spawn shell: happy path → detached sh-<dir>, sized, tagged, listed, in the store", async () => {
  store.replace([])
  const f = fakeTmux()
  const r = await spawnShellSession("/x/repo", f.deps)
  expect(r.ok).toBe(true)
  if (!r.ok) return
  expect(r.session).toMatchObject({ key: "shell:sh-repo", name: "sh-repo", herdrPane: "", tmuxPane: "%7", tmuxSocket: "/tmp/tmux-501/cc", cwd: "/x/repo", panePid: 107 })
  const create = f.calls.find((c) => c.includes("new-session"))!
  expect(create).toContain("-d")
  expect(create[create.indexOf("-x") + 1]).toBe("220")
  expect(create[create.indexOf("-y") + 1]).toBe("60")
  expect(create[create.indexOf("-c") + 1]).toBe("/x/repo")
  expect(f.calls.some((c) => c.includes("set-option") && c.includes("@companion_shell"))).toBe(true)
  expect(getShellSession("shell:sh-repo")?.tmuxPane).toBe("%7")
  expect(listShellSessions().length).toBe(1)
  store.replace([])
})

test("spawn shell: a double tap gets two names, and a shell seen in the last 24 h keeps its name taken", async () => {
  store.replace([])
  const f = fakeTmux()
  const [a, b] = await Promise.all([spawnShellSession("/x/double", f.deps), spawnShellSession("/x/double", f.deps)])
  expect([a, b].map((r) => (r.ok ? r.session.name : r.error))).toEqual(["sh-double", "sh-double-2"])
  // Both exit and the poll sees the empty list; the names stay taken for 24 h.
  f.sessions.clear()
  store.replace([])
  expect(await spawnShellSession("/x/double", f.deps)).toMatchObject({ ok: true, session: { name: "sh-double-3" } })
  store.replace([])
})

test("spawn shell with resume: `claude --resume <id>` is typed, then Enter", async () => {
  store.replace([])
  const f = fakeTmux()
  const id = "51794d7b-cf0f-4f63-9eaf-7b06cab5047e"
  expect((await spawnShellSession("/x/repo", f.deps, id)).ok).toBe(true)
  const sends = f.calls.filter((c) => c.includes("send-keys"))
  expect(sends[0]!.slice(-2)).toEqual(["-l", `claude --resume ${id}`])
  expect(sends[1]!.at(-1)).toBe("Enter")
  store.replace([])
})

test("spawn shell: the tag write fails → the untracked session is killed, no record", async () => {
  store.replace([])
  const f = fakeTmux({ tagFails: true })
  expect(await spawnShellSession("/x/repo", f.deps)).toEqual({ ok: false, error: "tmux set-option: refused" })
  expect(f.calls.some((c) => c.includes("kill-session"))).toBe(true)
  expect(f.sessions.size).toBe(0)
  expect(listShellSessions()).toEqual([])
})

test("spawn shell: the shell died at once → session_exited, no record", async () => {
  store.replace([])
  const f = fakeTmux({ dieAtOnce: true })
  expect(await spawnShellSession("/x/repo", f.deps)).toEqual({ ok: false, error: "session_exited" })
  expect(listShellSessions()).toEqual([])
})

test("spawn shell: a resume tmux refuses keeps the shell, and the error says it is open", async () => {
  store.replace([])
  const f = fakeTmux({ sendKeysFails: true })
  const id = "51794d7b-cf0f-4f63-9eaf-7b06cab5047e"
  const r = await spawnShellSession("/x/kept", f.deps, id)
  expect(r).toMatchObject({ ok: false, error: "The terminal is open, but claude --resume didn't start: nope", session: { name: "sh-kept" } })
  expect(listShellSessions().map((s) => s.name)).toEqual(["sh-kept"])
  store.replace([])
})

test("tmux list: no answer keeps the rows, a server that isn't running has none, no tmux at all has none", async () => {
  store.replace(parseShellList("sh-repo\t1\t%1\t/x\t1\t/s\t1\n", "/s"))
  expect((await readShellSessions(fakeTmux({ listCode: -1 }).deps)).map((s) => s.name)).toEqual(["sh-repo"])
  expect(await readShellSessions(fakeTmux({ listCode: 1 }).deps)).toEqual([])
  expect(await readShellSessions(fakeTmux({ noTmux: true }).deps)).toEqual([])
  store.replace([])
})

test("exit: the row drops on the next poll, with no error", async () => {
  store.replace([])
  const f = fakeTmux()
  await spawnShellSession("/x/alone", f.deps)
  await spawnShellSession("/x/beside", f.deps)
  const stop = startShellPoll(() => [], f.deps, 5)
  await Bun.sleep(15)
  expect(listShellSessions().length).toBe(2)
  f.sessions.delete("sh-alone") // `exit` in its pane: the session goes with it
  await Bun.sleep(20)
  stop()
  expect(listShellSessions().map((s) => s.name)).toEqual(["sh-beside"])
  store.replace([])
})

// ── Close (POST /api/shell/close) ──

const CLOSE_LIST = "sh-a\t1\t%7\t/x\t1700000000\t/tmp/tmux-501/default\t70\nsh-b\t1\t%8\t/y\t1700000001\t/tmp/tmux-501/default\t80\n"

// list-sessions shows sh-a and sh-b until a kill of that `=name` lands (unless `unkillable`).
function fakeCloseTmux(opts: { unkillable?: boolean; killCode?: number } = {}) {
  const which = () => "/usr/bin/tmux"
  const calls: string[][] = []
  const killed = new Set<string>()
  const run: DetachedDeps["run"] = async (argv) => {
    calls.push(argv)
    if (argv.includes("kill-session")) {
      if (!opts.unkillable) killed.add(argv.at(-1)!.slice(1))
      return { code: opts.killCode ?? 0, stdout: "", stderr: "" }
    }
    if (argv.includes("list-sessions")) {
      return { code: 0, stdout: CLOSE_LIST.split("\n").filter((l) => !killed.has(l.split("\t")[0]!)).join("\n"), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  return { run, calls, which, sleep: async () => {} }
}

test("close shell: detaches first, kills the exact name, drops the row, broadcasts once", async () => {
  store.replace(parseShellList(CLOSE_LIST, ""))
  const f = fakeCloseTmux()
  const order: string[] = []
  const seen: string[][] = []
  const off = store.on((l) => seen.push(l.map((s) => s.name)))
  const r = await closeShellSession("sh-a", [], (key) => { order.push(`detach ${key}`); order.push(`kills so far ${f.calls.length}`) }, f)
  off()
  expect(r).toEqual({ ok: true, gone: false })
  expect(order).toEqual(["detach shell:sh-a", "kills so far 0"])
  expect(f.calls[0]!.slice(-3)).toEqual(["kill-session", "-t", "=sh-a"])
  expect(listShellSessions().map((s) => s.name)).toEqual(["sh-b"])
  expect(seen).toEqual([["sh-b"]])
  // A retry after the row left: ok, gone.
  expect(await closeShellSession("sh-a", [], () => undefined, fakeCloseTmux())).toEqual({ ok: true, gone: true })
})

test("close shell: not in the list → unknown_shell, nothing run", async () => {
  store.replace(parseShellList(CLOSE_LIST, ""))
  const f = fakeCloseTmux()
  expect(await closeShellSession("dispatch-x", [], () => undefined, f)).toEqual({ ok: false, error: "unknown_shell" })
  expect(f.calls).toEqual([])
})

test("close shell: a Claude in the shell (linked or on its pane) → claude_running, nothing run", async () => {
  const f = fakeCloseTmux()
  store.replace(parseShellList(CLOSE_LIST, "").map((s) => (s.name === "sh-a" ? { ...s, claudeKey: "claude:1" } : s)))
  expect(await closeShellSession("sh-a", [], () => undefined, f)).toEqual({ ok: false, error: "claude_running" })
  const agent = { key: "claude:2", pid: "", tmuxPane: "%8", tmuxSocket: "/tmp/tmux-501/default" }
  expect(await closeShellSession("sh-b", [agent], () => undefined, f)).toEqual({ ok: false, error: "claude_running" })
  expect(await closeShellSession("sh-b", [{ ...agent, tmuxSocket: "/other" }], () => undefined, f)).toMatchObject({ ok: true })
  expect(f.calls.filter((c) => c.includes("kill-session")).map((c) => c.at(-1))).toEqual(["=sh-b"])
})

test("close shell: the session survives the kill → kill_failed, row kept", async () => {
  store.replace(parseShellList(CLOSE_LIST, ""))
  expect(await closeShellSession("sh-a", [], () => undefined, fakeCloseTmux({ unkillable: true }))).toEqual({ ok: false, error: "kill_failed" })
  expect(listShellSessions().map((s) => s.name)).toEqual(["sh-a", "sh-b"])
})

test("close shell: kill-session fails because it already exited → ok, gone", async () => {
  store.replace(parseShellList(CLOSE_LIST, ""))
  expect(await closeShellSession("sh-a", [], () => undefined, fakeCloseTmux({ killCode: 1 }))).toEqual({ ok: true, gone: true })
  store.replace([])
})

// ── 24 h names, the poll race ──

test("seen names: free again after 24 h", async () => {
  store.replace([])
  const f = fakeTmux()
  const now = Date.now()
  const clock = spyOn(Date, "now").mockReturnValue(now)
  try {
    await spawnShellSession("/x/c-day", f.deps)
    f.sessions.clear()
    store.replace([])
    clock.mockReturnValue(now + 24 * 3_600_000 + 1)
    expect(await spawnShellSession("/x/c-day", f.deps)).toMatchObject({ ok: true, session: { name: "sh-c-day" } })
  } finally { clock.mockRestore(); store.replace([]) }
})

test("poll: a read from before a spawn or a Close never writes over it", async () => {
  store.replace([])
  const f = fakeTmux()
  let release = () => {}
  const held: ShellDeps = {
    ...f.deps,
    run: async (argv) => {
      if (argv.includes("list-sessions")) await new Promise<void>((r) => { release = r })
      return f.deps.run(argv)
    },
  }
  let stop = startShellPoll(() => [], held, 60_000) // its list-sessions hangs
  expect((await spawnShellSession("/x/c-race", f.deps)).ok).toBe(true)
  release()
  await Bun.sleep(5)
  stop()
  expect(listShellSessions().map((s) => s.name)).toContain("sh-c-race")
  store.replace(parseShellList(CLOSE_LIST, ""))
  stop = startShellPoll(() => [], held, 60_000) // reads sh-a and sh-b, held
  expect(await closeShellSession("sh-a", [], () => undefined, fakeCloseTmux())).toEqual({ ok: true, gone: false })
  release()
  await Bun.sleep(5)
  stop()
  expect(listShellSessions().map((s) => s.name)).not.toContain("sh-a")
  store.replace([])
})

test("resolveSpawnCwd: required, absolute, existing, a directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "shell-cwd-"))
  const file = join(dir, "f.txt")
  writeFileSync(file, "x")
  expect(resolveSpawnCwd("  ")).toEqual({ error: "cwd required" })
  expect(resolveSpawnCwd("repo")).toEqual({ error: "cwd must be absolute" })
  expect(resolveSpawnCwd(join(dir, "nope"))).toEqual({ error: `cwd does not exist: ${join(dir, "nope")}` })
  expect(resolveSpawnCwd(file)).toEqual({ error: `cwd is not a directory: ${file}` })
  expect(resolveSpawnCwd(dir)).toEqual({ dir })
})

// ── Which Claude runs inside a shell (process ancestry, Moshi-style) ──

// launchd(1) → tmux server(500) → zsh pane(600) → claude(700) → node child(701);
// an unrelated claude(900) under another shell(800).
const TABLE = parseProcTable(["  1     0", "500 1", "600 500", "700 600", "701 700", "800 500", "900 800", "junk"].join("\n"))
const SHELL: ShellSession = { ...A, tmuxPane: "%4", tmuxSocket: "/tmp/tmux-501/default", panePid: 600 }

test("parseProcTable / descends: walks parents, bounded, self counts", () => {
  expect(TABLE.get(700)).toBe(600)
  expect(descends(701, 600, TABLE)).toBe(true)
  expect(descends(600, 600, TABLE)).toBe(true)
  expect(descends(900, 600, TABLE)).toBe(false)
  expect(descends(12345, 600, TABLE)).toBe(false)
  const loop = parseProcTable("10 11\n11 10")
  expect(descends(10, 600, loop)).toBe(false)
})

test("linkClaude: same pane AND a pid under the shell → linked", () => {
  const [s] = linkClaude([SHELL], [{ key: "claude:x", pid: "700", tmuxPane: "%4", tmuxSocket: "/tmp/tmux-501/default" }], TABLE)
  expect(s!.claudeKey).toBe("claude:x")
})

test("linkClaude: same pane but the pid is not under the shell (stale record, reused pane id) → not linked", () => {
  const [s] = linkClaude([SHELL], [{ key: "claude:y", pid: "900", tmuxPane: "%4", tmuxSocket: "/tmp/tmux-501/default" }], TABLE)
  expect(s!.claudeKey).toBe("")
})

test("linkClaude: a pid under the shell on another tmux server or pane → not linked (pane is the fast path)", () => {
  const agents = [
    { key: "claude:a", pid: "700", tmuxPane: "%4", tmuxSocket: "/tmp/tmux-501/cc" },
    { key: "claude:b", pid: "700", tmuxPane: "%5", tmuxSocket: "/tmp/tmux-501/default" },
  ]
  expect(linkClaude([SHELL], agents, TABLE)[0]!.claudeKey).toBe("")
})

test("linkClaude: no pid, or no process table → the pane match decides", () => {
  const agent = { key: "claude:x", pid: "", tmuxPane: "%4", tmuxSocket: "/tmp/tmux-501/default" }
  expect(linkClaude([SHELL], [agent], TABLE)[0]!.claudeKey).toBe("claude:x")
  expect(linkClaude([SHELL], [{ ...agent, pid: "900" }], null)[0]!.claudeKey).toBe("claude:x")
})

test("store: a link appearing or going is a change (re-sent to phones)", () => {
  const s = createShellStore()
  s.replace([SHELL])
  expect(s.replace([{ ...SHELL, claudeKey: "claude:x" }])).toBe(true)
  expect(s.replace([{ ...SHELL, claudeKey: "claude:x" }])).toBe(false)
})

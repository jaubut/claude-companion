// Plain terminal sessions spawned from the phone: a login shell in a detached
// tmux session, no agent. Jeremie asked for Moshi-style terminals in the app
// (2026-10-25): open a shell on a host, type `claude` himself, see the
// `--resume` line after /exit.
//
// A shell has no hooks, so nothing tells lib/sessions.ts it exists. tmux is
// the record instead: the session carries the user option `@companion_shell`
// and every field the phone shows (pane, cwd, created) is read back from tmux.
// So a server restart loses nothing, `exit` in the shell ends the record by
// itself, and no store can drift from what is actually running.
//
// Always tmux: the phone's terminal view attaches the pane with
// `tmux attach-session` under a PTY (lib/terminal-bridge.ts). (The pre-#268
// design, restored when the herdr layer was retired.)
//
// Shells never enter the sessions Map: inject, triage, canvas status and the
// waiting rollup only ever see agents. They are appended to the session list
// on the wire (wireSessions), `agent: "shell"`, so the phone's drawer and
// rail, host stamping and liveness work unchanged. If Jeremie runs `claude`
// in one, its hooks register a normal Claude session on the same pane.

import { userInfo } from "node:os"
import { DETACHED_COLS, DETACHED_ROWS, uniqueTmuxSessionName } from "./spawn-session"
import { spawnNewSessionFlags, spawnServerFlags, spawnSocketPath, tmuxArgv } from "./tmux-pane"
import { type DetachedDeps, createConfirmed, realDetachedDeps } from "./tmux-spawn-confirm"

export const SHELL_OPTION = "@companion_shell"
export const SHELL_KEY_PREFIX = "shell:"

export type ShellDeps = DetachedDeps
export const realShellDeps: ShellDeps = realDetachedDeps

export interface ShellSession {
  key: string // "shell:<tmux session name>"
  name: string // tmux session name, e.g. "sh-claude-companion"
  cwd: string // the pane's current directory, live
  herdrPane: string // always "": the field stays for wire compat (tmux shells never had one)
  tmuxPane: string
  tmuxSocket: string // "" = the default tmux server
  createdAt: number // ms epoch
  panePid: number // the pane's process: the login shell
  // The Claude session running inside this shell, "" for none (linkClaude).
  claudeKey: string
}

// What the phone gets in the session list: the Session fields it decodes,
// agent "shell". `label` is what the row shows under the glyph.
export function shellWire(s: ShellSession): Record<string, unknown> {
  return {
    key: s.key,
    agent: "shell",
    label: s.name,
    title: "",
    cwd: s.cwd,
    sessionId: "",
    tty: "",
    herdrPane: s.herdrPane,
    tmuxPane: s.tmuxPane,
    tmuxSocket: s.tmuxSocket,
    panePid: s.panePid,
    claudeKey: s.claudeKey,
    firstSeenAt: s.createdAt,
    lastSeenAt: s.createdAt,
    agentStatus: "",
    waitingFor: "",
    model: "",
  }
}

// The login shell to start: $SHELL, else the account's shell (launchd and
// systemd units often run without $SHELL), else /bin/sh. Absolute paths only;
// it is an argv entry, never parsed by a shell.
export function loginShell(env: Record<string, string | undefined> = process.env, account = () => userInfo().shell): string {
  const candidates = [env.SHELL, (() => { try { return account() ?? "" } catch { return "" } })()]
  for (const c of candidates) {
    const s = (c ?? "").trim()
    if (/^\/[A-Za-z0-9_./-]+$/.test(s)) return s
  }
  return "/bin/sh"
}

// new-session for a shell: sized like an agent spawn, started in `cwd` by tmux
// (`-c`, no `cd` command line), the shell exec'd straight from argv.
export function shellNewSessionArgv(
  name: string,
  cwd: string,
  shell: string,
  serverEnv: Record<string, string | undefined> = process.env,
): string[] {
  return [
    ...tmuxArgv(), ...spawnNewSessionFlags(serverEnv),
    "new-session", "-d",
    "-x", String(DETACHED_COLS), "-y", String(DETACHED_ROWS),
    "-s", name, "-c", cwd,
    "--", shell, "-l",
  ]
}

// `session` on a failure: the shell exists and works, only what was asked of it
// failed (a resume tmux refused).
export type SpawnShellResult =
  | { ok: true; session: ShellSession }
  | { ok: false; error: string; session?: ShellSession }

// One spawn at a time: the name comes from a read of what exists, so a double
// tap must see the first shell.
let spawnTurn: Promise<unknown> = Promise.resolve()

// `cwd` must already be resolved (spawn-session.ts resolveSpawnCwd).
// `resume`: a Claude session id (recent-sessions.ts SESSION_ID_RE, checked by
// the caller) typed into the new shell as `claude --resume <id>` — typed, so
// the shell stays when claude exits, exactly as if Jeremie had typed it.
export function spawnShellSession(cwd: string, deps: ShellDeps = realShellDeps, resume?: string): Promise<SpawnShellResult> {
  const turn = spawnTurn.then(() => spawnShell(cwd, deps, resume))
  spawnTurn = turn.catch(() => undefined)
  return turn
}

async function spawnShell(cwd: string, deps: ShellDeps, resume?: string): Promise<SpawnShellResult> {
  if (!deps.which("tmux")) return { ok: false, error: "tmux_not_found: a terminal session needs tmux on this host" }
  // A closed name too, and any shell name listed in the last 24 h, exited or
  // not: Close takes only a name, so a late or retried Close finds no row.
  const taken = new Set([...closedNames, ...store.recent(), ...(await readShellSessions(deps)).map((s) => s.name)])
  const name = await uniqueTmuxSessionName(cwd, "shell", async (n) => taken.has(n))
  const error = await createConfirmed(name, shellNewSessionArgv(name, cwd, loginShell()), deps)
  if (error) return { ok: false, error }
  // `-t name`, not `=name`: tmux 3.6 refuses the exact-match prefix here.
  // An untagged shell would run untracked, so it is killed instead.
  const tmux = (...args: string[]) => deps.run([...tmuxArgv(), ...spawnServerFlags(), ...args])
  const tag = await tmux("set-option", "-t", name, SHELL_OPTION, "1")
  if (tag.code !== 0) {
    await tmux("kill-session", "-t", `=${name}`)
    return { ok: false, error: `tmux set-option: ${tag.stderr.trim() || tag.code}` }
  }
  const sessions = await readShellSessions(deps)
  const session = sessions.find((s) => s.name === name)
  if (!session) {
    await tmux("kill-session", "-t", `=${name}`)
    return { ok: false, error: "session_exited" }
  }
  replaceKeepingLinks(sessions)
  if (resume) {
    const typed = await tmux("send-keys", "-t", session.tmuxPane, "-l", `claude --resume ${resume}`)
    const entered = typed.code === 0 ? await tmux("send-keys", "-t", session.tmuxPane, "Enter") : typed
    if (entered.code !== 0) {
      return { ok: false, error: `The terminal is open, but claude --resume didn't start: ${entered.stderr.trim() || entered.code}`, session }
    }
  }
  return { ok: true, session }
}

// Bumped by every store write but the poll's, so a poll that read before a
// spawn or a close can't write back what it read: a closed row, or a list
// missing the new shell.
let storeGen = 0

// A fresh read into the store. Links stand until the next poll re-checks them.
export function replaceKeepingLinks(sessions: ShellSession[]): void {
  storeGen++
  const linked = new Map(store.list().map((s) => [s.key, s.claudeKey]))
  store.replace(sessions.map((s) => ({ ...s, claudeKey: linked.get(s.key) ?? "" })))
}

export type CloseShellResult =
  | { ok: true; gone: boolean }
  | { ok: false; error: "unknown_shell" | "claude_running" | "kill_failed" }

// Closed through closeShellSession, so a retry answers gone:true instead of
// unknown_shell. ponytail: last 50 only, a later retry gets 404.
const closedNames: string[] = []

// Close a row of the shell list (POST /api/shell/close). Only a name in the
// list can be closed, and the list holds only `@companion_shell` sessions:
// a Claude session's pane, a dispatch-* worker or the brain are never in it.
// A shell with a Claude running inside (linked, or on its pane right now) is
// refused too. `detach` runs before the kill so open terminal sockets end
// cleanly rather than on tmux's "[exited]".
export async function closeShellSession(
  name: string,
  agents: AgentRef[],
  detach: (key: string) => void,
  deps: Pick<ShellDeps, "run" | "which"> = realShellDeps,
): Promise<CloseShellResult> {
  const shell = store.list().find((s) => s.name === name)
  if (!shell) return closedNames.includes(name) ? { ok: true, gone: true } : { ok: false, error: "unknown_shell" }
  if (shell.claudeKey || agents.some((a) => inShellPane(a, shell))) return { ok: false, error: "claude_running" }
  detach(shell.key)
  const kill = await deps.run([...tmuxArgv(), ...spawnServerFlags(), "kill-session", "-t", `=${name}`])
  const after = await readShellSessions(deps)
  replaceKeepingLinks(after)
  if (after.some((s) => s.name === name)) return { ok: false, error: "kill_failed" }
  closedNames.push(name)
  if (closedNames.length > 50) closedNames.shift()
  // kill-session failing on a name that is no longer listed: it exited first.
  return { ok: true, gone: kill.code !== 0 }
}

// socket_path: the server's real socket, the same string a hook reports from
// $TMUX — so the phone can tell a Claude session running in this shell.
const LIST_FORMAT = ["#{session_name}", `#{${SHELL_OPTION}}`, "#{pane_id}", "#{pane_current_path}", "#{session_created}", "#{socket_path}", "#{pane_pid}"].join("\t")

// Every tagged shell on the spawn server. No tmux or no server running → [].
// ponytail: a tmux that answers code 1 for a real fault reads as no server too.
export async function readShellSessions(deps: Pick<ShellDeps, "run" | "which"> = realShellDeps): Promise<ShellSession[]> {
  if (!deps.which("tmux")) return []
  const r = await deps.run([...tmuxArgv(), ...spawnServerFlags(), "list-sessions", "-F", LIST_FORMAT])
  // -1: tmux never answered, which is not "no shells". Names stay taken, rows stay.
  if (r.code === -1) return store.list()
  if (r.code !== 0) return []
  return parseShellList(r.stdout, spawnSocketPath())
}

// `fallbackSocket` only when tmux printed no socket_path.
export function parseShellList(stdout: string, fallbackSocket: string): ShellSession[] {
  const out: ShellSession[] = []
  for (const line of stdout.split("\n")) {
    const [name, tag, pane, cwd, created, socketPath, panePid] = line.split("\t")
    const socket = socketPath?.startsWith("/") ? socketPath : fallbackSocket
    if (tag !== "1" || !name || !pane) continue
    out.push({
      key: `${SHELL_KEY_PREFIX}${name}`,
      name,
      cwd: cwd ?? "",
      herdrPane: "",
      tmuxPane: pane,
      tmuxSocket: socket,
      createdAt: Number(created) * 1000 || 0,
      panePid: Number(panePid) || 0,
      claudeKey: "",
    })
  }
  return out.sort((a, b) => a.createdAt - b.createdAt)
}

// ── The live list ────────────────────────────────────────────────────────

type Listener = (shells: ShellSession[]) => void

function sameList(a: ShellSession[], b: ShellSession[]): boolean {
  return a.length === b.length && a.every((s, i) => {
    const o = b[i]!
    return s.key === o.key && s.cwd === o.cwd && s.tmuxPane === o.tmuxPane && s.tmuxSocket === o.tmuxSocket
      && s.claudeKey === o.claudeKey && s.panePid === o.panePid
  })
}

// How long a listed name stays taken after it was last seen.
const SEEN_NAME_MS = 24 * 3_600_000

export function createShellStore() {
  let shells: ShellSession[] = []
  const listeners = new Set<Listener>()
  // name → last seen. ponytail: in memory, last 2000 names; a restart forgets them.
  const seen = new Map<string, number>()
  return {
    list: (): ShellSession[] => shells,
    get: (key: string): ShellSession | undefined => shells.find((s) => s.key === key),
    // Every name listed in the last 24 h, exited or not.
    recent(): string[] {
      const since = Date.now() - SEEN_NAME_MS
      for (const [name, at] of seen) if (at <= since) seen.delete(name)
      return [...seen.keys()]
    },
    // Emits only on a real change (a shell came, went, or cd'd).
    replace(next: ShellSession[]): boolean {
      for (const s of next) {
        seen.delete(s.name)
        seen.set(s.name, Date.now())
      }
      while (seen.size > 2000) seen.delete(seen.keys().next().value!)
      if (sameList(shells, next)) return false
      shells = next
      for (const fn of listeners) {
        try { fn(shells) } catch { /* ignore */ }
      }
      return true
    },
    on(fn: Listener): () => void {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

export const store = createShellStore()

export const listShellSessions = (): ShellSession[] => store.list()
export const getShellSession = (key: string): ShellSession | undefined => store.get(key)
export const onShellSessions = (fn: Listener): (() => void) => store.on(fn)

// The session list as every client reads it: agents first (lib/sessions.ts
// order), then shells. No shells → the agent list itself, unchanged.
export function wireSessions<T>(agents: T[]): (T | Record<string, unknown>)[] {
  const shells = store.list()
  return shells.length ? [...agents, ...shells.map(shellWire)] : agents
}

// ── Which Claude runs inside a shell ─────────────────────────────────────
//
// Moshi ties a session to its pane by process ancestry, not by a reported
// string, and so does this. Fast path: a Claude session on the same tmux
// server and pane as the shell. When that session's pid and the process
// table are both known, the pid must also descend from the shell's pane
// process (#{pane_pid}); a pane id reused after the shell died, or a stale
// hook record, then fails the check. No pid or no table → the pane match
// alone decides.

export type ProcTable = Map<number, number> // pid → ppid

export interface AgentRef { key: string; pid: string; tmuxPane: string; tmuxSocket?: string }

export function inShellPane(a: AgentRef, s: ShellSession): boolean {
  return a.tmuxPane === s.tmuxPane && (a.tmuxSocket ?? "") === s.tmuxSocket
}

export function parseProcTable(stdout: string): ProcTable {
  const t: ProcTable = new Map()
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (m) t.set(Number(m[1]), Number(m[2]))
  }
  return t
}

export async function readProcTable(run: DetachedDeps["run"] = realDetachedDeps.run): Promise<ProcTable | null> {
  const r = await run(["ps", "-A", "-o", "pid=,ppid="], 2_000)
  return r.code === 0 ? parseProcTable(r.stdout) : null
}

// Is `pid` `ancestor` or one of its descendants? Bounded walk (pid 1 is the root).
export function descends(pid: number, ancestor: number, table: ProcTable): boolean {
  let p = pid
  for (let i = 0; i < 64 && p > 1; i++) {
    if (p === ancestor) return true
    const parent = table.get(p)
    if (parent === undefined || parent === p) return false
    p = parent
  }
  return false
}

export function linkClaude(shells: ShellSession[], agents: AgentRef[], table: ProcTable | null): ShellSession[] {
  return shells.map((s) => {
    const match = agents.find((a) => {
      if (!inShellPane(a, s)) return false
      const pid = Number(a.pid)
      if (!pid || !table || !s.panePid) return true
      return descends(pid, s.panePid, table)
    })
    return { ...s, claudeKey: match?.key ?? "" }
  })
}

// One tmux read every few seconds, so an `exit` (or a cd) reaches the phone,
// and a `claude` started in a shell gets linked to it. A host with no shells
// pays one cheap list-sessions per tick, and `ps` runs only when some agent
// sits in a shell's pane.
export const SHELL_POLL_MS = 3_000

export function startShellPoll(
  agents: () => AgentRef[],
  deps: ShellDeps = realShellDeps,
  everyMs = SHELL_POLL_MS,
): () => void {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const gen = storeGen
      const shells = await readShellSessions(deps)
      const list = agents()
      const inPane = list.some((a) => shells.some((s) => inShellPane(a, s)))
      const linked = linkClaude(shells, list, inPane ? await readProcTable(deps.run) : null)
      if (gen === storeGen) store.replace(linked)
    } finally { busy = false }
  }
  void tick()
  const timer = setInterval(() => void tick(), everyMs)
  return () => clearInterval(timer)
}

import type { Session } from "./sessions"

// Process-liveness helpers for a registered agent session. Type-only import of
// `Session` (erased at runtime) so this stays free of a cycle with the registry
// that calls it.

export function isAgentPidAlive(pid: string, agent: Session["agent"]): boolean {
  if (!pid) return false
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 1) return false
  // `kill -0` only tells us a process with that pid exists. After pid reuse it
  // could be anything, so verify the command name still matches the agent.
  try {
    const res = Bun.spawnSync(["ps", "-p", String(n), "-o", "comm="])
    if (!res.success) return false
    const comm = new TextDecoder().decode(res.stdout).trim()
    const base = comm.split("/").pop() ?? comm
    if (agent === "codex") return base === "codex"
    if (agent === "gemini") return base === "gemini" || base === "agy" || base === "node"
    if (agent === "kimi") return base === "kimi"
    return base === "claude"
  } catch {
    return false
  }
}

/** True when `ancestor` is `pid` itself or one of its parents (bounded ppid walk). The brain guards need
 *  this because a headless brain turn is spawned through `systemd-run --scope`: the registered session pid
 *  is the wrapper, while the pid the turn's `bin/*` call discovers for itself is the agent process beneath
 *  it — a descendant of the registered one. */
export function pidInAncestry(pid: string, ancestor: string): boolean {
  if (!pid || !ancestor) return false
  let cur = pid
  for (let i = 0; i < 32; i++) {
    if (cur === ancestor) return true
    let ppid = ""
    try {
      const res = Bun.spawnSync(["ps", "-p", cur, "-o", "ppid="])
      if (!res.success) return false
      ppid = new TextDecoder().decode(res.stdout).trim()
    } catch {
      return false
    }
    if (!ppid || ppid === "0") return false
    cur = ppid
  }
  return false
}

// `ps -o lstart=` for a pid → epoch ms, 0 if unknown.
export async function processStartMs(pid: string): Promise<number> {
  try {
    const p = Bun.spawn(["ps", "-p", pid, "-o", "lstart="], { stdout: "pipe", stderr: "ignore" })
    const raw = (await new Response(p.stdout).text()).trim()
    if ((await p.exited) !== 0) return 0
    const start = Date.parse(raw)
    return Number.isFinite(start) ? start : 0
  } catch {
    return 0
  }
}

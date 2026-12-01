import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { toolsDir as resolveToolsDir } from "./agents-home"

export interface ShResult { ok: boolean; code: number; out: string; err: string }
export type ShFn = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }) => Promise<ShResult>

/** The real shell: Bun.spawn with a timeout; never throws. */
export const realSh: ShFn = async (cmd, args, opts) => {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([cmd, ...args], { cwd: opts.cwd, env: opts.env ?? (process.env as Record<string, string>), stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  } catch (err) {
    return { ok: false, code: -1, out: "", err: (err as Error)?.message ?? "spawn failed" }
  }
  const timer = setTimeout(() => { try { proc.kill() } catch { /* gone */ } }, opts.timeoutMs)
  try {
    const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()])
    const code = await proc.exited
    return { ok: code === 0, code, out, err }
  } finally {
    clearTimeout(timer)
  }
}

// The project → repo table (REPO_MAP), read as text, read-only, from
// claude-config's tools: `repo-map.ts` (claude-config #21 moved it there:
// `{ name, match: /re/flags, path: `${home}/dir`, project }`), or, on an older
// checkout, `dispatch-run.ts` (`{ match, path: `${HOME}/dir` }`). Neither is
// imported (dispatch-run runs on import; repo-map.ts lives outside this repo).
// First entry whose match hits AND whose directory exists on this host wins —
// dispatch-run's own rule. Used by the resolver's checkout lookup (read-only
// evidence) and the brain's project catalog. Also home of the shell seam
// (ShFn / realSh) those lookups run git through.
//
// `requires: ["xcode"]` (claude-config, 2026-10-05) marks the iOS/macOS apps:
// code for them runs only on a host with macOS + xcodebuild (the Mac). Here,
// an Xcode repo on a host without Xcode counts as "no local checkout", even
// when a clone exists on this host.

export interface RepoEntry { match: RegExp; path: string; name?: string; project?: string; requires?: string[]; /** GitHub "owner/name" (claude-config `github`). */ github?: string }

export const toolsDir = (env: Record<string, string | undefined> = process.env): string => resolveToolsDir(env)

/**
 * Where REPO_MAP is read from, in order. `COMPANION_REPO_MAP` pins one file;
 * `COMPANION_DISPATCH_RUN` (older override, tests) pins the legacy file;
 * else repo-map.ts, then dispatch-run.ts (from `~/.agents/tools` first, `~/.claude/tools` fallback).
 */
export function repoMapCandidates(env: Record<string, string | undefined> = process.env): string[] {
  if (env.COMPANION_REPO_MAP) return [env.COMPANION_REPO_MAP]
  if (env.COMPANION_DISPATCH_RUN) return [env.COMPANION_DISPATCH_RUN]
  const primary = toolsDir(env)
  const legacy = join(env.HOME || homedir(), ".claude", "tools")
  const dirs = !env.AGENTS_HOME?.trim() && primary !== legacy && existsSync(legacy) ? [primary, legacy] : [primary]
  return dirs.flatMap((d) => [join(d, "repo-map.ts"), join(d, "dispatch-run.ts")])
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/** The file REPO_MAP comes from + its text: the first candidate with ≥ 1 entry, else the first readable one. */
export function locateRepoMap(files: string[] = repoMapCandidates()): { file: string; source: string } | null {
  let fallback: { file: string; source: string } | null = null
  for (const file of files) {
    const source = readText(file)
    if (source === null) continue
    if (parseRepoMap(source, "/").length) return { file, source }
    fallback ??= { file, source }
  }
  return fallback
}

/** REPO_MAP source text (repo-map.ts, else dispatch-run.ts), or null when unreadable. */
export function readRepoMapSource(file?: string): string | null {
  return file ? readText(file) : locateRepoMap()?.source ?? null
}

// One entry per object literal: optional `name: "…"`, `match: /re/flags`,
// `path: `${HOME|home}/dir``, optional `project: "…"`, then any further simple
// fields (`requires: ["xcode"]`, `platform: "darwin"`, `verify: JS_VERIFY`,
// future ones: a string, a flat array, a boolean, a number or a bare constant
// name) — trailing comma allowed. Unknown fields are ignored, never a reason
// to drop the entry.
const ENTRY = new RegExp(
  String.raw`\{\s*(?:name:\s*"([^"\n]*)"\s*,\s*)?match:\s*\/((?:\\.|[^/\\\n])+)\/([a-z]*)\s*,\s*` +
    String.raw`path:\s*` + "`" + String.raw`\$\{(?:HOME|home)\}\/([^` + "`" + String.raw`$]+)` + "`" +
    String.raw`\s*(?:,\s*project:\s*"([^"\n]*)"\s*)?` +
    String.raw`((?:,\s*[A-Za-z_]\w*:\s*(?:\[[^\]\n]*\]|"[^"\n]*"|-?\d+(?:\.\d+)?|[A-Za-z_][\w.]*)\s*)*)` +
    String.raw`,?\s*\}`,
  "g",
)

/** Capabilities from the extra fields: `requires: ["xcode", …]`; `platform: "darwin"` reads as xcode. */
export function parseRequires(extra: string): string[] {
  const out = new Set<string>()
  const list = /requires:\s*\[([^\]\n]*)\]/.exec(extra)?.[1] ?? ""
  for (const m of list.matchAll(/["'`]([A-Za-z0-9_-]+)["'`]/g)) out.add(m[1]!.toLowerCase())
  if (/platform:\s*"darwin"/i.test(extra)) out.add("xcode")
  return [...out]
}

/** REPO_MAP entries parsed from repo-map.ts or dispatch-run.ts source; [] when none parse. */
export function parseRepoMap(source: string, home: string = process.env.HOME || homedir()): RepoEntry[] {
  const out: RepoEntry[] = []
  for (const m of source.matchAll(ENTRY)) {
    try {
      const e: RepoEntry = { match: new RegExp(m[2]!, m[3]!.replace(/[gy]/g, "")), path: join(home, m[4]!) }
      if (m[1]) e.name = m[1]
      const project = m[5] ?? /project:\s*"([^"\n]*)"/.exec(m[6] ?? "")?.[1]
      if (project) e.project = project
      const github = /github:\s*"([^"\n]*)"/.exec(m[6] ?? "")?.[1]
      if (github) e.github = github
      const requires = parseRequires(m[6] ?? "")
      if (requires.length) e.requires = requires
      out.push(e)
    } catch { /* an entry this parser cannot read is skipped */ }
  }
  return out
}

// ── host capability (repo-map `requires`) ──────────────────────────────────

export interface HostProbe { platform: string; hasBin: (bin: string) => boolean }

let probe: HostProbe | null = null

/** This host: platform + PATH lookups (cached per process). */
export function realHost(): HostProbe {
  if (probe) return probe
  const seen = new Map<string, boolean>()
  const onPath = (bin: string): boolean =>
    /^[\w.-]+$/.test(bin) && spawnSync("/bin/sh", ["-c", `command -v ${bin}`], { stdio: "ignore", timeout: 5000 }).status === 0
  probe = {
    platform: process.platform,
    hasBin: (bin) => {
      if (!seen.has(bin)) seen.set(bin, onPath(bin))
      return seen.get(bin)!
    },
  }
  return probe
}

/** Test seam: pin the host probe (null = the real host again). */
export function setHostProbe(p: HostProbe | null): void {
  probe = p
}

/** xcode = macOS with xcodebuild on PATH. Unknown capability → not met. */
export function hostHas(cap: string, host: HostProbe = realHost()): boolean {
  if (cap === "xcode") return host.platform === "darwin" && host.hasBin("xcodebuild")
  return false
}

/** Can this host run code for the entry (build / fix)? No `requires` → yes. */
export function hostCan(entry: Pick<RepoEntry, "requires"> | null | undefined, host: HostProbe = realHost()): boolean {
  return (entry?.requires ?? []).every((c) => hostHas(c, host))
}

const norm = (p: string): string => p.replace(/\/+$/, "")

/** The map entries for a local path (exact path, trailing slash tolerant). */
function entriesAt(path: string, entries: RepoEntry[]): RepoEntry[] {
  return entries.filter((e) => norm(e.path) === norm(path))
}

/** A mapped path this host may not run code in (an Xcode repo on a host without Xcode). */
export function pathBlockedHere(path: string | null | undefined, entries: RepoEntry[], host: HostProbe = realHost()): boolean {
  return !!path && entriesAt(path, entries).some((e) => !hostCan(e, host))
}

/**
 * The resolver's fix-run checkout: `repo` when this host may run code in it,
 * else null — "no local checkout here", so seams.fix forwards to the Mac peer.
 */
export function fixRepoHere(repo: string | null, host: HostProbe = realHost(), source: string | null = readRepoMapSource()): string | null {
  if (!repo) return null
  if (source && pathBlockedHere(repo, parseRepoMap(source), host)) return null
  return repo
}

export interface RepoMapCheck { file: string | null; entries: number; local: number }

/** Startup self-check: where REPO_MAP was read and how many entries parsed (0 = every repo lookup fails). */
export function checkRepoMap(files: string[] = repoMapCandidates()): RepoMapCheck {
  const found = locateRepoMap(files)
  if (!found) return { file: null, entries: 0, local: 0 }
  const entries = parseRepoMap(found.source)
  return { file: found.file, entries: entries.length, local: new Set(entries.map((e) => e.path).filter(isDir)).size }
}

/** The log line for checkRepoMap; `warn` = loud (0 entries). */
export function repoMapCheckLine(c: RepoMapCheck, files: string[] = repoMapCandidates()): { warn: boolean; text: string } {
  if (!c.file) return { warn: true, text: `[repo-map] WARNING: no REPO_MAP file readable (tried ${files.join(", ")}) — no project resolves to a local checkout (resolver fix runs, catalog)` }
  if (!c.entries) return { warn: true, text: `[repo-map] WARNING: 0 REPO_MAP entries parsed from ${c.file} — the format changed? Every local-checkout lookup will fail (resolver fix runs, catalog)` }
  return { warn: false, text: `[repo-map] ${c.entries} REPO_MAP entries from ${c.file} (${c.local} checked out here)` }
}

export function isDir(p: string | null | undefined): p is string {
  if (!p) return false
  try {
    return existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The local repo for a project note (id + title), or null when unmapped here. */
export function repoForNote(noteId: string, title: string | null, file?: string): string | null {
  const source = readRepoMapSource(file)
  if (source === null) return null
  const hay = `${noteId} ${title ?? ""}`
  for (const { match, path } of parseRepoMap(source)) if (match.test(hay) && isDir(path)) return path
  return null
}

/**
 * A local checkout of `owner/repo`: the note's REPO_MAP entry first, then any
 * mapped path whose origin matches. Entries this host may not run code for
 * (Xcode repos without Xcode) are not candidates: the caller forwards to the peer.
 */
export async function localRepoFor(slug: string, hay: string, sh: ShFn, host: HostProbe = realHost()): Promise<string | null> {
  const source = readRepoMapSource()
  if (!source) return null
  const entries = parseRepoMap(source)
  const ordered = [...entries.filter((e) => e.match.test(hay)), ...entries.filter((e) => !e.match.test(hay))]
  const seen = new Set<string>()
  for (const e of ordered) {
    if (seen.has(e.path) || !isDir(e.path) || pathBlockedHere(e.path, entries, host)) continue
    seen.add(e.path)
    const r = await sh("git", ["-C", e.path, "remote", "get-url", "origin"], { cwd: e.path, timeoutMs: 10_000 })
    if (r.ok && r.out.trim().toLowerCase().replace(/\.git$/, "").endsWith(slug.toLowerCase())) return e.path
  }
  return null
}

// ── which repo a triage card's work lands in (docs/orchestrator-triage-api.md#repo) ──

/** The repo name a card shows: the GitHub name ("TLSTUDIO") when the entry has one, else the map name. */
export function githubName(entry: Pick<RepoEntry, "github" | "name">): string | null {
  const gh = entry.github?.trim()
  if (gh) return gh.slice(gh.lastIndexOf("/") + 1) || null
  return entry.name ?? null
}

export interface RepoNameInput { text: string; noteHay?: string | null; cwd?: string | null }

const DEP_MARKER = /\[autodev:deps:([^:\]\s]+):/
const REPO_MARKER = /^\[repo:([A-Za-z0-9._-]+)\]/
const escRe = (n: string): string => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * The repo a task / proposal targets, by dispatch-run's order (minus `repo_path`):
 * `[autodev:deps:<name>:…]` / `[repo:<name>]` marker → the proposal's cwd → the note
 * (`"<noteId> <noteTitle>"`, any host) → the ONE map name the text names (token-bounded).
 * An unknown marker name falls through. Pure: no file or directory read.
 */
export function repoNameFor(input: RepoNameInput, entries: RepoEntry[]): string | null {
  const byName = (n: string | undefined) => (n ? entries.find((e) => e.name === n) : undefined)
  // A [repo:] marker may carry the GitHub name (the route action writes it), any case.
  const byMarker = (n: string | undefined) =>
    byName(n) ?? (n ? entries.find((e) => e.github?.split("/")[1]?.toLowerCase() === n.toLowerCase()) : undefined)
  const text = String(input.text ?? "")
  const marked = byName(DEP_MARKER.exec(text)?.[1]) ?? byMarker(REPO_MARKER.exec(text.trim())?.[1])
  if (marked) return githubName(marked)
  if (input.cwd?.trim()) {
    const at = entriesAt(input.cwd, entries)[0]
    if (at) return githubName(at)
  }
  const hay = input.noteHay?.trim()
  const viaNote = hay ? entries.find((e) => e.match.test(hay)) : undefined
  if (viaNote) return githubName(viaNote)
  const names = [...new Set(entries.map((e) => e.name).filter((n): n is string => !!n))]
    .filter((n) => new RegExp(`(^|[^\\w-])${escRe(n)}($|[^\\w-])`, "i").test(text))
  return names.length === 1 ? githubName(byName(names[0])!) : null
}

/** REPO_MAP entries for a triage pass; [] when unreadable or unparsable (never throws). */
export function repoEntriesSafe(read: () => string | null = () => readRepoMapSource()): RepoEntry[] {
  try {
    const source = read()
    return source ? parseRepoMap(source) : []
  } catch {
    return []
  }
}

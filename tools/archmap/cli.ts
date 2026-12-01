#!/usr/bin/env bun
// archmap — generate (or check / lint) a repo's architecture map.
//   bun run ~/.claude/tools/archmap/cli.ts <repo> [--check] [--lint [--baseline <json>]] [--quiet]
//   bun run ~/.claude/tools/archmap/cli.ts --fleet <out.json> [--fleet-from <roster.json>]
// Reads <repo>/archmap.json, writes <repo>/architecture.md + architecture.json
// (+ architecture.refs.json, the referenced siblings' snapshot, when refs are configured),
// and FEATUREMAP.md + featuremap.json when a `featuremap` target is configured (nav map,
// see adapters/featuremap.ts; feature → routes → API → files index, see features.ts).
// --check: exit 1 if the committed map is stale (JSON differs, timestamp aside) or FEATUREMAP.md /
//          featuremap.json is (or is a generated one whose target was removed — a regenerate deletes it).
// --lint:  exit 1 on import-rule violations, a vendored copy that differs from its `mirrors[]` dir, or a FIELD_GUIDE.md over 100 lines / a symlink;
//          file cap findings (line counts, growth vs the baseline map) only warn (see lint.ts).
//          Both may be combined; neither writes files.
// --fleet: aggregate every roster repo's COMMITTED map by external package into
//          <out.json> (see fleet.ts). Needs no repo argument; scans nothing.
// Unknown flags exit 2 — a typo must not fall through to a full regenerate.
import { readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"
import type { ArchMap, RefSnapshots, RepoConfig, Target } from "./types"
import { scanBunServer } from "./adapters/bun-server"
import { scanHonoServer } from "./adapters/hono-server"
import { scanReactClient } from "./adapters/react-client"
import { scanSwiftUI } from "./adapters/swiftui"
import { scanNuxt } from "./adapters/nuxt"
import { scanAstro } from "./adapters/astro"
import { resolveRoot } from "./adapters/shared"
import { refRegressions, renderMarkdown, type RefTarget } from "./render"
import { lint, formatIssues, mirrorDrift, fieldGuideLint } from "./lint"
import { scanShellHooks } from "./adapters/shell-hooks"
import { scanFeatureMap, renderFeatureMap, stripGenerated, isGeneratedFeatureMap } from "./adapters/featuremap"
import { buildFeatureIndex, renderFeatureIndex, stripFeatureIndex, isGeneratedFeatureIndex } from "./features"
import { findLockfiles, resolvePackages } from "./packages"
import { aggregateFleet, loadRoster, writeFleet } from "./fleet"

const FLAGS_WITH_VALUE = new Set(["--baseline", "--fleet", "--fleet-from"])
const FLAGS = new Set([...FLAGS_WITH_VALUE, "--check", "--lint", "--quiet", "--allow-unresolved"])
const args = process.argv.slice(2)
const flagValue = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const positional: string[] = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]!
  if (a.startsWith("--")) {
    if (!FLAGS.has(a)) { console.error(`archmap: unknown flag ${a}`); process.exit(2) }
    if (FLAGS_WITH_VALUE.has(a)) { if (args[i + 1] === undefined || args[i + 1]!.startsWith("--")) { console.error(`archmap: ${a} needs a value`); process.exit(2) } i++ }
    continue
  }
  positional.push(a)
}
const quiet = args.includes("--quiet")

// --fleet runs before any repo resolution: it reads committed maps, not this cwd.
const fleetOut = flagValue("--fleet")
if (fleetOut) {
  const roster = loadRoster(flagValue("--fleet-from") ?? "~/.claude/archmap-fleet.json")
  const fleet = aggregateFleet(roster)
  writeFleet(fleet, fleetOut)
  if (!quiet) {
    const top = Object.entries(fleet.packages).slice(0, 8).map(([k, v]) => `${k}(${v.fanIn})`).join(" ")
    console.log(`archmap: fleet ${fleet.repos.length} repos, ${Object.keys(fleet.packages).length} packages → ${fleetOut}\n  top: ${top}`)
    if (fleet.skipped.length) console.log(`  skipped (no committed map here): ${fleet.skipped.join(", ")}`)
  }
  process.exit(0)
}

const repo = resolve(positional[0] ?? ".")
const check = args.includes("--check")
const doLint = args.includes("--lint")
const cfgPath = join(repo, "archmap.json")
if (!existsSync(cfgPath)) {
  console.error(`archmap: no archmap.json in ${repo}`)
  process.exit(2)
}
const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as RepoConfig
// On a case-insensitive volume `architecture.md` and a hand-written
// `ARCHITECTURE.md` are the same file — never overwrite someone's design doc.
for (const name of ["architecture.md", "architecture.json"]) {
  const clash = readdirSync(repo).find((e) => e !== name && e.toLowerCase() === name)
  if (clash) {
    console.error(`archmap: ${clash} exists and would be overwritten by ${name} on a case-insensitive filesystem — rename it (e.g. docs/${clash.replace(/\.md$/, "-DESIGN.md")}) first`)
    process.exit(2)
  }
}
const t0 = performance.now()
// featuremap targets are nav maps, not code: they never enter architecture.json.
const featureCfgs = cfg.targets.filter((t) => t.adapter === "featuremap")
const targets: Target[] = cfg.targets.filter((t) => t.adapter !== "featuremap").map((t) => {
  switch (t.adapter) {
    case "bun-server": return scanBunServer(t, repo)
    case "hono-server": return scanHonoServer(t, repo)
    case "react-client": return scanReactClient(t, repo)
    case "swiftui": return scanSwiftUI(t, repo)
    case "nuxt": return scanNuxt(t, repo)
    case "astro": return scanAstro(t, repo)
    case "shell-hooks": return scanShellHooks(t, repo)
    default: throw new Error(`archmap: unknown adapter ${String(t.adapter)}`)
  }
}).map((t) => ({ ...t, packages: resolvePackages(t.modules, findLockfiles(repo, resolveRoot(repo, t.root), t.adapter === "swiftui")) }))
const map: ArchMap = { generatedAt: new Date().toISOString().slice(0, 10), repo: cfg.repo, intent: cfg.intent ?? "", targets, refs: cfg.refs ?? [] }
const jsonPath = join(repo, "architecture.json")
const mdPath = join(repo, "architecture.md")
const strip = (m: ArchMap) => JSON.stringify({ ...m, generatedAt: "" }, null, 2)
const featureMaps = featureCfgs.map((t) => scanFeatureMap(t, repo, cfg.proofs))
const featurePath = join(repo, "FEATUREMAP.md")
const featureIdx = featureMaps.length ? buildFeatureIndex(map, featureCfgs.map((c, i) => ({ cfg: c, fm: featureMaps[i]! })), repo, cfg.proofs) : null
const featureMd = featureIdx ? `${renderFeatureMap(cfg.repo, featureMaps, map.generatedAt)}\n\n${renderFeatureIndex(featureIdx)}\n` : ""
const featureJsonPath = join(repo, "featuremap.json")
const featureJson = featureIdx ? JSON.stringify(featureIdx, null, 2) + "\n" : ""
// A generated FEATUREMAP.md / featuremap.json left behind after its target was removed would rot unchecked.
const orphanFeatureMap = !featureMd && existsSync(featurePath) && isGeneratedFeatureMap(readFileSync(featurePath, "utf-8"))
const orphanFeatureJson = !featureJson && existsSync(featureJsonPath) && isGeneratedFeatureIndex(readFileSync(featureJsonPath, "utf-8"))

let failed = false
if (check) {
  const prev = existsSync(jsonPath) ? readFileSync(jsonPath, "utf-8") : ""
  let prevStripped = ""
  try { prevStripped = strip(JSON.parse(prev) as ArchMap) } catch { /* missing/invalid → stale */ }
  if (prevStripped !== strip(map)) {
    console.error("archmap: architecture.json is stale — regenerate and commit")
    failed = true
  } else if (!quiet) console.log("archmap: up to date")
  if (featureMd && stripGenerated(existsSync(featurePath) ? readFileSync(featurePath, "utf-8") : "") !== stripGenerated(featureMd)) {
    console.error("archmap: FEATUREMAP.md is stale — regenerate and commit")
    failed = true
  }
  if (featureJson && stripFeatureIndex(existsSync(featureJsonPath) ? readFileSync(featureJsonPath, "utf-8") : "") !== stripFeatureIndex(featureJson)) {
    console.error("archmap: featuremap.json is stale — regenerate and commit")
    failed = true
  }
  if (orphanFeatureMap || orphanFeatureJson) {
    console.error(`archmap: ${orphanFeatureMap ? "FEATUREMAP.md" : "featuremap.json"} exists but archmap.json has no featuremap target — regenerate (deletes it) or restore the target`)
    failed = true
  }
}
if (doLint) {
  // baseline = --baseline <path> (CI: the base branch's architecture.json),
  // else the COMMITTED map, so a local run ratchets against what is checked in.
  //
  // Read it out of git, not off disk. The usual order of operations is
  // regenerate -> lint, which leaves architecture.json on disk already
  // describing the change being linted; using that as the baseline compares
  // the change against itself, so a file this change just pushed OVER the cap
  // reads as "legacy" and its warning hides the growth. Falls back to the working tree when there is no git, no
  // commit yet, or the map is untracked.
  const basePathFlag = flagValue("--baseline")
  let baselineText: string | null = null
  if (basePathFlag) {
    try { baselineText = readFileSync(basePathFlag, "utf-8") } catch { /* handled below */ }
  } else {
    try {
      baselineText = execFileSync("git", ["-C", repo, "show", "HEAD:architecture.json"],
                                  { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      try { baselineText = readFileSync(jsonPath, "utf-8") } catch { /* handled below */ }
    }
  }
  let baseline: ArchMap | null = null
  try { baseline = baselineText ? (JSON.parse(baselineText) as ArchMap) : null } catch { /* no baseline → over-cap modules warn without growth */ }
  // ponytail: missing selectors warn, never block; ratchet them like caps if they keep growing.
  const noSelector = featureMaps.flatMap((fm) => {
    const n = [...fm.shell, ...fm.pages].filter((f) => !f.selector).length
    return n ? [{ target: fm.target, module: "FEATUREMAP.md", rule: "featuremap selector", detail: `${n} features without a data-testid/aria-label selector`, blocking: false }] : []
  })
  const issues = [...lint(map, cfg, baseline), ...mirrorDrift(cfg, repo), ...fieldGuideLint(repo), ...noSelector]
  const blocking = issues.filter((i) => i.blocking)
  if (issues.length) console[blocking.length ? "error" : "log"](`archmap: ${blocking.length} blocking, ${issues.length - blocking.length} warnings\n${formatIssues(issues)}`)
  else if (!quiet) console.log("archmap: lint clean")
  if (blocking.length) failed = true
}
if (check || doLint) process.exit(failed ? 1 : 0)

// Referenced maps join the rendered contracts only; the JSON keeps the pointer.
// Each resolved ref is snapshotted into architecture.refs.json; a host without
// the sibling renders from the committed snapshot, so the output is host-independent.
const refsPath = join(repo, "architecture.refs.json")
let cachedRefs: RefSnapshots = {}
try { cachedRefs = JSON.parse(readFileSync(refsPath, "utf-8")) as RefSnapshots } catch { /* none committed yet */ }
const snapshots: RefSnapshots = {}
const refs: RefTarget[] = []
const unresolved: string[] = []
for (const r of map.refs) {
  const p = join(resolveRoot(repo, r.repo), "architecture.json")
  let snap = cachedRefs[r.name]?.repo === r.repo ? cachedRefs[r.name] : undefined
  if (existsSync(p)) {
    const sub = JSON.parse(readFileSync(p, "utf-8")) as ArchMap
    snap = {
      repo: r.repo, generatedAt: sub.generatedAt,
      targets: sub.targets.map((t) => ({ name: t.name, adapter: t.adapter, root: t.root, modules: t.modules.map(({ path, emits, consumes, endpoints, apiCalls }) => ({ path, emits, consumes, endpoints, apiCalls })) })),
    }
  }
  if (!snap) { unresolved.push(`${r.name} (${r.repo})`); continue }
  snapshots[r.name] = snap
  for (const t of snap.targets) refs.push({
    ...t, cap: 0, fanIn: {}, ref: r.name, repo: r.repo, generatedAt: snap.generatedAt,
    modules: t.modules.map((m) => ({ lines: 0, kind: "", exports: [], state: [], imports: [], listeners: [], sheets: 0, ...m })),
  })
}
// A ref the committed map had joined but this host cannot see (the sibling
// repo is not checked out here) must not silently drop that sibling's
// consumers: refuse to write unless told otherwise.
const regressions = refRegressions(existsSync(mdPath) ? readFileSync(mdPath, "utf-8") : "", unresolved)
if (regressions.length && !args.includes("--allow-unresolved")) {
  console.error(`archmap: refusing to write — ${regressions.join(", ")} joined the committed map but cannot be resolved on this host. Regenerate where the sibling repo is checked out, or pass --allow-unresolved.`)
  process.exit(2)
}
if (featureMd && existsSync(featurePath) && !isGeneratedFeatureMap(readFileSync(featurePath, "utf-8"))) {
  console.error("archmap: refusing to write — FEATUREMAP.md exists and was not generated by archmap. Move it aside or drop the featuremap target.")
  process.exit(2)
}
if (featureJson && existsSync(featureJsonPath) && !isGeneratedFeatureIndex(readFileSync(featureJsonPath, "utf-8"))) {
  console.error("archmap: refusing to write — featuremap.json exists and was not generated by archmap. Move it aside or drop the featuremap target.")
  process.exit(2)
}
writeFileSync(jsonPath, JSON.stringify(map, null, 2) + "\n")
writeFileSync(mdPath, renderMarkdown(map, refs, unresolved) + "\n")
if (map.refs.length) writeFileSync(refsPath, JSON.stringify(snapshots, null, 2) + "\n")
else if (existsSync(refsPath)) unlinkSync(refsPath)
if (featureMd) writeFileSync(featurePath, featureMd)
else if (orphanFeatureMap) unlinkSync(featurePath)
if (featureJson) writeFileSync(featureJsonPath, featureJson)
else if (orphanFeatureJson) unlinkSync(featureJsonPath)
const over = targets.flatMap((t) => t.modules.filter((m) => m.lines > t.cap).map((m) => `${t.name}/${m.path} (${m.lines} > ${t.cap})`))
if (!quiet) {
  console.log(`archmap: ${targets.map((t) => `${t.name}=${t.modules.length}`).join(" ")} modules → architecture.md (${Math.round(performance.now() - t0)}ms)`)
  for (const fm of featureMaps) console.log(`archmap: ${fm.target} ${fm.pages.length} routes, ${fm.shell.length} shell features, ${fm.unrouted.length} unrouted pages → FEATUREMAP.md`)
  if (featureIdx) console.log(`archmap: ${featureIdx.features.length} features (${featureIdx.features.filter((f) => !f.ui.length).length} API-only) → featuremap.json`)
  if (over.length) console.log(`archmap: over cap → ${over.join(", ")}`)
  if (unresolved.length) console.log(`archmap: unresolved refs → ${unresolved.join(", ")}`)
}

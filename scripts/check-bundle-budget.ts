#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, normalize, relative, resolve } from "node:path"

// Startup JS+CSS bundle-budget gate (`client/bundle-budget.json`).
// Measures initial entry <script> + <link rel="modulepreload"> JS and <link rel="stylesheet"> CSS
// referenced by `<dist>/index.html` (raw + gzipped KB) plus total `<dist>/assets` size, failing CI
// with a diff table whenever startup JS+CSS bloats past budget.

export interface BundleBudget {
  maxStartupJsGzipKb: number
  maxStartupCssGzipKb: number
  maxStartupTotalGzipKb: number
  maxStartupTotalRawKb?: number
  maxAssetsTotalRawKb: number
}

export interface AssetMeasure {
  path: string
  kind: "js" | "css"
  rawBytes: number
  gzipBytes: number
}

export interface BundleMeasurement {
  startupJs: AssetMeasure[]
  startupCss: AssetMeasure[]
  startupJsRawKb: number
  startupJsGzipKb: number
  startupCssRawKb: number
  startupCssGzipKb: number
  startupTotalRawKb: number
  startupTotalGzipKb: number
  assetsFileCount: number
  assetsTotalRawKb: number
  assetsTotalGzipKb: number
}

export interface BudgetRow {
  metric: string
  actualKb: number
  budgetKb: number
  deltaKb: number
  deltaPct: number
  ok: boolean
}

export interface BudgetEvaluation {
  ok: boolean
  rows: BudgetRow[]
  measurement: BundleMeasurement
}

const KB = 1024
const toKb = (bytes: number): number => Math.round((bytes / KB) * 100) / 100

const TAG_RE = /<(script|link)\b([^>]*)>/gi
const ATTR_RE = /\b([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g

function attrsOf(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of raw.matchAll(ATTR_RE)) {
    out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? ""
  }
  return out
}

function normalizeAssetHref(href: string): string | null {
  const clean = href.trim().replace(/[?#].*$/, "")
  if (!clean || /^(?:https?:|data:|blob:|\/\/)/i.test(clean)) return null
  return clean.replace(/^\.?\//, "")
}

/** Extract deduplicated initial startup JS (`script[src]` + `link[rel=modulepreload]`) and CSS (`link[rel=stylesheet]`) paths from `index.html`. */
export function parseEntryAssets(indexHtml: string): { js: string[]; css: string[] } {
  const js = new Set<string>()
  const css = new Set<string>()
  for (const m of indexHtml.matchAll(TAG_RE)) {
    const tag = m[1]!.toLowerCase()
    const attrs = attrsOf(m[2]!)
    if (tag === "script" && attrs.src) {
      const p = normalizeAssetHref(attrs.src)
      if (p) js.add(p)
    } else if (tag === "link" && attrs.href) {
      const relAttr = (attrs.rel ?? "").toLowerCase().split(/\s+/)
      const p = normalizeAssetHref(attrs.href)
      if (!p) continue
      if (relAttr.includes("stylesheet") || p.endsWith(".css")) css.add(p)
      else if (relAttr.includes("modulepreload") || (relAttr.includes("preload") && attrs.as === "script")) js.add(p)
    }
  }
  return { js: [...js], css: [...css] }
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkFiles(full))
    else if (st.isFile()) out.push(full)
  }
  return out.sort()
}

function measureFile(distDir: string, relPath: string, kind: "js" | "css"): AssetMeasure {
  const full = resolve(distDir, normalize(relPath))
  const relCheck = relative(resolve(distDir), full)
  if (relCheck.startsWith("..") || !existsSync(full)) {
    throw new Error(`Startup ${kind.toUpperCase()} asset referenced by index.html not found in dist: ${relPath}`)
  }
  const bytes = new Uint8Array(readFileSync(full))
  const gz = Bun.gzipSync(bytes)
  return { path: relPath, kind, rawBytes: bytes.byteLength, gzipBytes: gz.byteLength }
}

export function measureBundle(distDir: string): BundleMeasurement {
  const indexFile = join(distDir, "index.html")
  if (!existsSync(indexFile)) {
    throw new Error(`Bundle entry HTML missing: ${indexFile}`)
  }
  const html = readFileSync(indexFile, "utf-8")
  const entry = parseEntryAssets(html)
  const startupJs = entry.js.map((p) => measureFile(distDir, p, "js"))
  const startupCss = entry.css.map((p) => measureFile(distDir, p, "css"))

  const jsRaw = startupJs.reduce((n, a) => n + a.rawBytes, 0)
  const jsGzip = startupJs.reduce((n, a) => n + a.gzipBytes, 0)
  const cssRaw = startupCss.reduce((n, a) => n + a.rawBytes, 0)
  const cssGzip = startupCss.reduce((n, a) => n + a.gzipBytes, 0)

  const assetFiles = walkFiles(join(distDir, "assets"))
  let assetsRaw = 0
  let assetsGzip = 0
  for (const f of assetFiles) {
    const b = new Uint8Array(readFileSync(f))
    assetsRaw += b.byteLength
    assetsGzip += Bun.gzipSync(b).byteLength
  }

  return {
    startupJs,
    startupCss,
    startupJsRawKb: toKb(jsRaw),
    startupJsGzipKb: toKb(jsGzip),
    startupCssRawKb: toKb(cssRaw),
    startupCssGzipKb: toKb(cssGzip),
    startupTotalRawKb: toKb(jsRaw + cssRaw),
    startupTotalGzipKb: toKb(jsGzip + cssGzip),
    assetsFileCount: assetFiles.length,
    assetsTotalRawKb: toKb(assetsRaw),
    assetsTotalGzipKb: toKb(assetsGzip),
  }
}

export function parseBudgetConfig(rawJson: string, label = "bundle-budget.json"): BundleBudget {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error(`${label}: invalid JSON`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}: root must be a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  const pos = (key: string, required: boolean): number | undefined => {
    const v = obj[key]
    if (v === undefined) {
      if (required) throw new Error(`${label}: missing required numeric field "${key}"`)
      return undefined
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      throw new Error(`${label}: "${key}" must be a positive finite number`)
    }
    return v
  }
  const maxStartupTotalRawKb = pos("maxStartupTotalRawKb", false)
  return {
    maxStartupJsGzipKb: pos("maxStartupJsGzipKb", true)!,
    maxStartupCssGzipKb: pos("maxStartupCssGzipKb", true)!,
    maxStartupTotalGzipKb: pos("maxStartupTotalGzipKb", true)!,
    ...(maxStartupTotalRawKb !== undefined ? { maxStartupTotalRawKb } : {}),
    maxAssetsTotalRawKb: pos("maxAssetsTotalRawKb", true)!,
  }
}

function makeRow(metric: string, actualKb: number, budgetKb: number): BudgetRow {
  const deltaKb = Math.round((actualKb - budgetKb) * 100) / 100
  const deltaPct = Math.round(((actualKb - budgetKb) / budgetKb) * 1000) / 10
  return { metric, actualKb, budgetKb, deltaKb, deltaPct, ok: actualKb <= budgetKb }
}

export function evaluateBudget(measurement: BundleMeasurement, budget: BundleBudget): BudgetEvaluation {
  const rows: BudgetRow[] = [
    makeRow("Startup JS (gzip)", measurement.startupJsGzipKb, budget.maxStartupJsGzipKb),
    makeRow("Startup CSS (gzip)", measurement.startupCssGzipKb, budget.maxStartupCssGzipKb),
    makeRow("Startup JS+CSS (gzip)", measurement.startupTotalGzipKb, budget.maxStartupTotalGzipKb),
  ]
  if (budget.maxStartupTotalRawKb !== undefined) {
    rows.push(makeRow("Startup JS+CSS (raw)", measurement.startupTotalRawKb, budget.maxStartupTotalRawKb))
  }
  rows.push(makeRow("Total dist/assets (raw)", measurement.assetsTotalRawKb, budget.maxAssetsTotalRawKb))
  return { ok: rows.every((r) => r.ok), rows, measurement }
}

const fmtSigned = (n: number, suffix: string): string => `${n > 0 ? "+" : ""}${n.toFixed(2)}${suffix}`
const fmtPct = (n: number): string => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`

export function formatBudgetReport(ev: BudgetEvaluation): string {
  const lines: string[] = [
    "| Metric | Actual | Budget | Delta | Status |",
    "|---|---:|---:|---:|---|",
  ]
  for (const r of ev.rows) {
    const status = r.ok ? "PASS" : `OVER (${fmtPct(r.deltaPct)})`
    lines.push(`| ${r.metric} | ${r.actualKb.toFixed(2)} KB | ${r.budgetKb.toFixed(2)} KB | ${fmtSigned(r.deltaKb, " KB")} (${fmtPct(r.deltaPct)}) | ${status} |`)
  }
  if (!ev.ok) {
    const chunks = [...ev.measurement.startupJs, ...ev.measurement.startupCss].sort((a, b) => b.gzipBytes - a.gzipBytes)
    if (chunks.length) {
      lines.push("", "Startup entry chunks (largest gzip first):")
      for (const c of chunks) {
        lines.push(`  - ${c.path} (${c.kind.toUpperCase()}): ${toKb(c.gzipBytes).toFixed(2)} KB gzip / ${toKb(c.rawBytes).toFixed(2)} KB raw`)
      }
    }
    lines.push("", "Fix: lazy-load heavy routes/editors (`React.lazy(() => import(...))`) and avoid barrel imports in the startup entry graph.")
  }
  return lines.join("\n")
}

export interface RunBudgetOpts {
  repoRoot?: string
  distDir?: string
  budgetFile?: string
  requireDist?: boolean
}

export function runBundleBudgetCheck(opts: RunBudgetOpts = {}): { ok: boolean; skipped: boolean; output: string } {
  const root = resolve(opts.repoRoot ?? ".")
  const budgetFile = resolve(root, opts.budgetFile ?? "client/bundle-budget.json")
  if (!existsSync(budgetFile)) {
    return { ok: false, skipped: false, output: `bundle-budget: missing config at ${budgetFile}` }
  }
  let budget: BundleBudget
  try {
    budget = parseBudgetConfig(readFileSync(budgetFile, "utf-8"), relative(root, budgetFile) || budgetFile)
  } catch (err) {
    return { ok: false, skipped: false, output: `bundle-budget: ${(err as Error).message}` }
  }

  const distDir = resolve(root, opts.distDir ?? join(dirname(budgetFile), "dist"))
  const clientDir = dirname(budgetFile)
  const hasClientSource = existsSync(join(clientDir, "package.json")) || existsSync(join(clientDir, "index.html"))

  if (!existsSync(join(distDir, "index.html"))) {
    if (opts.requireDist || hasClientSource) {
      return {
        ok: false,
        skipped: false,
        output: `bundle-budget: ${relative(root, join(distDir, "index.html"))} not found — build the client before running check-bundle-budget`,
      }
    }
    return {
      ok: true,
      skipped: true,
      output: `bundle-budget: ${relative(root, budgetFile)} valid (no web client build in tree; gate armed for client/dist/index.html)`,
    }
  }

  try {
    const measurement = measureBundle(distDir)
    const evaluation = evaluateBudget(measurement, budget)
    return { ok: evaluation.ok, skipped: false, output: formatBudgetReport(evaluation) }
  } catch (err) {
    return { ok: false, skipped: false, output: `bundle-budget: ${(err as Error).message}` }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const res = runBundleBudgetCheck({
    distDir: flag("--dist"),
    budgetFile: flag("--budget"),
    requireDist: argv.includes("--require-dist"),
  })
  console[res.ok ? "log" : "error"](res.output)
  process.exit(res.ok ? 0 : 1)
}

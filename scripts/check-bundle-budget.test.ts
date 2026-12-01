import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  evaluateBudget,
  formatBudgetReport,
  measureBundle,
  parseBudgetConfig,
  parseEntryAssets,
  runBundleBudgetCheck,
} from "./check-bundle-budget"

let root = ""
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cc-bundle-budget-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeFiles(files: Record<string, string | Uint8Array>): void {
  for (const [p, content] of Object.entries(files)) {
    const full = join(root, p)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
}

/** Deterministic incompressible buffer so gzipped size is predictable for bloat tests. */
function pseudoRandomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len)
  let x = 0x12345678
  for (let i = 0; i < len; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    out[i] = x & 0xff
  }
  return out
}

describe("check-bundle-budget", () => {
  test("parses startup JS (script + modulepreload, deduplicated) and CSS from Vite index.html", () => {
    const html = `<!doctype html>
<html>
  <head>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/vendor-xyz.js">
    <link rel="modulepreload" href="/assets/index-abc.js">
    <link rel="stylesheet" crossorigin href="/assets/index-def.css?v=1">
    <script src="https://cdn.example.com/analytics.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`
    expect(parseEntryAssets(html)).toEqual({
      js: ["assets/index-abc.js", "assets/vendor-xyz.js"],
      css: ["assets/index-def.css"],
    })
  })

  test("passes a lean startup bundle within budget and fails +285% startup bloat with a clear diff table", () => {
    const budget = parseBudgetConfig(JSON.stringify({
      maxStartupJsGzipKb: 100,
      maxStartupCssGzipKb: 25,
      maxStartupTotalGzipKb: 115,
      maxStartupTotalRawKb: 350,
      maxAssetsTotalRawKb: 900,
    }))

    writeFiles({
      "client/bundle-budget.json": JSON.stringify(budget),
      "client/package.json": JSON.stringify({ name: "client", private: true }),
      "client/dist/index.html": `<script type="module" src="/assets/entry.js"></script><link rel="stylesheet" href="/assets/entry.css">`,
      "client/dist/assets/entry.js": "export const app = () => 'hello companion';\n".repeat(400),
      "client/dist/assets/entry.css": "body { margin: 0; font-family: sans-serif; }\n".repeat(100),
      "client/dist/assets/lazy-route.js": "export const lazy = 1;\n".repeat(500),
    })

    const passRes = runBundleBudgetCheck({ repoRoot: root })
    expect(passRes.ok).toBe(true)
    expect(passRes.skipped).toBe(false)
    expect(passRes.output).toContain("| Startup JS+CSS (gzip) |")
    expect(passRes.output).toContain("| PASS |")

    // Simulate +285% startup bloat (~440 KB incompressible payload in startup entry.js)
    writeFiles({
      "client/dist/assets/entry.js": pseudoRandomBytes(440 * 1024),
    })
    const m = measureBundle(join(root, "client/dist"))
    const ev = evaluateBudget(m, budget)
    expect(ev.ok).toBe(false)
    const report = formatBudgetReport(ev)
    expect(report).toContain("OVER (+")
    expect(report).toContain("assets/entry.js (JS):")
    expect(report).toContain("React.lazy")

    const failRes = runBundleBudgetCheck({ repoRoot: root })
    expect(failRes.ok).toBe(false)
  })

  test("fails when client source exists without dist, and validates budget cleanly when no web client is in tree", () => {
    writeFiles({
      "client/bundle-budget.json": JSON.stringify({
        maxStartupJsGzipKb: 120,
        maxStartupCssGzipKb: 30,
        maxStartupTotalGzipKb: 140,
        maxAssetsTotalRawKb: 1200,
      }),
    })
    const noClient = runBundleBudgetCheck({ repoRoot: root })
    expect(noClient.ok).toBe(true)
    expect(noClient.skipped).toBe(true)

    const forced = runBundleBudgetCheck({ repoRoot: root, requireDist: true })
    expect(forced.ok).toBe(false)

    writeFiles({ "client/index.html": "<!doctype html><html></html>" })
    const unbuilt = runBundleBudgetCheck({ repoRoot: root })
    expect(unbuilt.ok).toBe(false)
    expect(unbuilt.output).toContain("build the client before running check-bundle-budget")
  })
})

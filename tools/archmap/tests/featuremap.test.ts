import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { scanFeatureMap, renderFeatureMap } from "../adapters/featuremap"
import { buildFeatureIndex, renderFeatureIndex, type FeatureIndex } from "../features"

const cli = join(import.meta.dir, "..", "cli.ts")

let root = ""
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "archmap-fm-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeRepo(files: Record<string, string>): void {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), body)
  }
}

describe("featuremap Column 3 (What proves it works)", () => {
  test("auto-derives proofs from React router AST (selectors, API endpoints, interactive landmarks) and applies archmap.json overrides", () => {
    writeRepo({
      "client/src/router.tsx": `
import { createBrowserRouter } from "react-router-dom"
import { AppShell } from "./components/layout/app-shell"
import InvoicesPage from "./pages/invoices"
import SettingsPage from "./pages/settings"

export const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      { path: "/invoices", element: <InvoicesPage /> },
      { path: "/settings", element: <SettingsPage /> },
    ],
  },
])
`,
      "client/src/components/layout/app-shell.tsx": `
import { AppSidebar } from "./app-sidebar"
export function AppShell() { return <div><AppSidebar /></div> }
`,
      "client/src/components/layout/app-sidebar.tsx": `
const financeItems = [
  { path: "/invoices", label: "Invoices" },
  { path: "/settings", label: "Settings" },
]
export function AppSidebar() {
  return <nav aria-label="Primary navigation">{financeItems.length}</nav>
}
`,
      "client/src/components/invoices/invoice-table.tsx": `
export function InvoiceTable() {
  return <table data-testid="invoice-rows"><tbody></tbody></table>
}
`,
      "client/src/pages/invoices.tsx": `
import { InvoiceTable } from "../components/invoices/invoice-table"
export default function InvoicesPage() {
  void fetch("/api/invoices")
  return <main data-testid="page-invoices"><form><button type="submit">New</button></form><InvoiceTable /></main>
}
`,
      "client/src/pages/settings.tsx": `
export default function SettingsPage() {
  void fetch("/api/settings")
  return <section data-testid="page-settings">Settings</section>
}
`,
      "server/routes/invoices.ts": `
export function handleInvoices(req: Request, url: URL) {
  if (url.pathname === "/api/invoices" && req.method === "GET") return Response.json([])
  return null
}
`,
      "archmap.json": JSON.stringify({
        repo: "demo-app",
        targets: [
          { name: "server", adapter: "bun-server", root: "server" },
          { name: "client", adapter: "react-client", root: "client/src" },
          { name: "web", adapter: "featuremap", root: "client/src" },
        ],
        proofs: {
          "/settings": "GET /api/settings returns 200 and [data-testid=\"page-settings\"] saves preferences",
        },
      }),
    })

    const res = Bun.spawnSync(["bun", "run", cli, root, "--quiet"])
    expect(res.exitCode).toBe(0)

    const md = readFileSync(join(root, "FEATUREMAP.md"), "utf-8")
    expect(md).toContain("| Feature / Route | How to reach | What proves it works | Shortcut | Selector | Source |")
    expect(md).toContain('[data-testid="page-invoices"] renders · fetches /api/invoices · landmarks [data-testid="invoice-rows"], <form>, <table>')
    expect(md).toContain('GET /api/settings returns 200 and [data-testid="page-settings"] saves preferences')

    const idx = JSON.parse(readFileSync(join(root, "featuremap.json"), "utf-8")) as FeatureIndex
    const inv = idx.features.find((f) => f.id === "invoice")
    expect(inv?.proof).toContain("fetches /api/invoices")
    expect(inv?.ui[0]?.proof).toContain('[data-testid="page-invoices"] renders')

    const set = idx.features.find((f) => f.id === "setting")
    expect(set?.proof).toBe('GET /api/settings returns 200 and [data-testid="page-settings"] saves preferences')

    const check = Bun.spawnSync(["bun", "run", cli, root, "--check", "--lint", "--quiet"])
    expect(check.exitCode).toBe(0)
  })

  test("supports declarative surface proofs when no browser router exists and still rejects empty non-router targets", () => {
    writeRepo({ "server/index.ts": "export const ok = true\n" })
    expect(() => scanFeatureMap({ name: "companion", adapter: "featuremap", root: "server" }, root)).toThrow(/found no router/)

    const fm = scanFeatureMap(
      { name: "companion", adapter: "featuremap", root: "server" },
      root,
      {
        brain: {
          name: "Feed / Brain thread",
          route: "/ws · /api/brain/*",
          reach: ["iOS Brain tab"],
          selector: "threadId:brain",
          source: ["server/index.ts"],
          proof: "GET /ws emits init + brain snapshot",
        },
      },
    )
    expect(fm.pages).toHaveLength(1)
    expect(fm.pages[0]?.proof).toBe("GET /ws emits init + brain snapshot")

    const md = renderFeatureMap("companion", [fm], "2026-12-01")
    expect(md).toContain("**Feed / Brain thread** · `/ws · /api/brain/*`")
    expect(md).toContain("GET /ws emits init + brain snapshot")

    const idx = buildFeatureIndex(
      { generatedAt: "2026-12-01", repo: "companion", intent: "", targets: [], refs: [] },
      [{ cfg: { name: "companion", adapter: "featuremap", root: "server" }, fm }],
      root,
    )
    expect(renderFeatureIndex(idx)).toContain("**What proves it works:** GET /ws emits init + brain snapshot")
  })
})

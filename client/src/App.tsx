import { useCallback, useRef, useState } from "react"
import { applyA2UIMessagesPreservingUi } from "../../packages/protocol/src/a2ui"
import { A2UISurface } from "./components/a2ui/A2UISurface"
import {
  INVOICE_ROWS,
  createInvoiceSurface,
  createPrGateSurface,
  createTaxComparisonSurface,
  deriveInvoiceModel,
} from "./demo/surfaces"
import { useA2UISurface, useStreamReplay } from "./hooks/useA2UISurface"

function readInitialTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "light"
  const q = new URLSearchParams(window.location.search).get("theme")
  if (q === "dark" || q === "light") {
    document.documentElement.dataset.theme = q
    return q
  }
  const prefersDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
  const resolved = prefersDark ? "dark" : "light"
  document.documentElement.dataset.theme = resolved
  return resolved
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme)
  const [committed, setCommitted] = useState(false)
  const [streamStep, setStreamStep] = useState(5)
  const committedRef = useRef(committed)
  committedRef.current = committed

  const invoice = useA2UISurface(createInvoiceSurface())
  const tax = useA2UISurface(createTaxComparisonSurface())
  const pr = useA2UISurface(createPrGateSurface())

  const onStreamTick = useCallback(
    (step: number) => {
      setStreamStep(step)
      const rowCap = step <= 1 ? 3 : step === 2 ? 9 : 99
      invoice.updateSurface((prev) => {
        const ui = (prev.dataModel.ui ?? {}) as Record<string, unknown>
        const sel = Array.isArray(ui.selectedIds) ? ui.selectedIds.map(String) : []
        const tab = String(ui.activeTab ?? "summary")
        const derived = deriveInvoiceModel(sel, tab, committedRef.current, rowCap)
        return (
          applyA2UIMessagesPreservingUi(prev, [
            {
              version: "1.0",
              updateDataModel: {
                surfaceId: prev.surfaceId,
                path: "/batch",
                value: derived.batch,
              },
            },
          ]) ?? prev
        )
      })
    },
    [invoice.updateSurface],
  )

  const recomputeInvoice = useCallback(
    (nextSel: string[], nextTab: string, nextCommitted: boolean, rowCap = 99) => {
      const derived = deriveInvoiceModel(nextSel, nextTab, nextCommitted, rowCap)
      invoice.applyServerMessages([
        {
          version: "1.0",
          updateDataModel: {
            surfaceId: invoice.surface.surfaceId,
            path: "/batch",
            value: derived.batch,
          },
        },
      ])
    },
    [invoice],
  )

  const handleInvoiceUi = useCallback(
    (path: string, value: unknown) => {
      invoice.setUiPointer(path, value)
      const ui = (invoice.surface.dataModel.ui ?? {}) as Record<string, unknown>
      const nextSel =
        path === "/ui/selectedIds" && Array.isArray(value)
          ? value.map(String)
          : Array.isArray(ui.selectedIds)
            ? ui.selectedIds.map(String)
            : []
      const nextTab = path === "/ui/activeTab" && typeof value === "string" ? value : String(ui.activeTab ?? "summary")
      if (path === "/ui/selectedIds" || path === "/ui/activeTab") {
        const nextCommitted = path === "/ui/selectedIds" ? false : committed
        if (path === "/ui/selectedIds") setCommitted(false)
        recomputeInvoice(nextSel, nextTab, nextCommitted)
      }
    },
    [committed, invoice, recomputeInvoice],
  )

  const handleInvoiceAction = useCallback(
    (action: { name: string }) => {
      const ui = (invoice.surface.dataModel.ui ?? {}) as Record<string, unknown>
      const activeTab = String(ui.activeTab ?? "summary")
      if (action.name === "invoice.reset") {
        const defaults = INVOICE_ROWS.filter((r) => r.defaultChecked).map((r) => r.id)
        setCommitted(false)
        invoice.setUiPointer("/ui/selectedIds", defaults)
        recomputeInvoice(defaults, activeTab, false)
      } else if (action.name === "invoice.backfill") {
        const sel = Array.isArray(ui.selectedIds) ? ui.selectedIds.map(String) : []
        setCommitted(true)
        recomputeInvoice(sel, activeTab, true)
      }
    },
    [invoice, recomputeInvoice],
  )

  const handlePrAction = useCallback(
    (action: { name: string }) => {
      if (action.name === "pr.merge") {
        pr.applyServerMessages([
          { version: "1.0", updateDataModel: { surfaceId: pr.surface.surfaceId, path: "/pr/state", value: "merged" } },
          { version: "1.0", updateDataModel: { surfaceId: pr.surface.surfaceId, path: "/pr/merged", value: true } },
          { version: "1.0", updateDataModel: { surfaceId: pr.surface.surfaceId, path: "/pr/mergeLabel", value: "Merged" } },
          { version: "1.0", updateDataModel: { surfaceId: pr.surface.surfaceId, path: "/pr/pinNote", value: "Merged @ 6e0d751 via pr.merge" } },
        ])
      } else if (action.name === "pr.refresh") {
        pr.applyServerMessages([
          { version: "1.0", updateDataModel: { surfaceId: pr.surface.surfaceId, path: "/pr/pinNote", value: "Hydrated live · CI green · 6e0d751" } },
        ])
      }
    },
    [pr],
  )

  const { streaming, replay } = useStreamReplay(onStreamTick)

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark"
    setTheme(next)
    if (typeof document !== "undefined") document.documentElement.dataset.theme = next
  }

  return (
    <>
      <header className="oai-topbar">
        <div className="oai-topbar-in">
          <div className="oai-brand">
            <span>Companion</span>
            <span className="oai-badge">A2UI v2</span>
          </div>
          <div className="oai-top-actions">
            <button type="button" className="oai-btn" onClick={replay}>
              <span className={`oai-stream-dot${streaming ? " oai-stream-dot--live" : ""}`} />
              <span>{streaming ? "Streaming…" : "Replay Stream"}</span>
            </button>
            <button type="button" className="oai-btn" onClick={toggleTheme}>
              {theme === "dark" ? "Light" : "Dark"}
            </button>
          </div>
        </div>
      </header>

      <main className="oai-thread">
        <div className="oai-user-bubble">
          Backfill the 19 pending invoices, compare FY26 vs FY27 Québec DPE/SBD, and show PR #429.
        </div>

        {streamStep >= 1 ? (
          <section className="oai-turn">
            <p className="oai-text--body">
              Matched <strong>18 billable invoices</strong> across two cost centers ($4,284.51) and excluded 1
              smoke-test draft ($114.98) by default.
            </p>
            <A2UISurface
              surface={invoice.surface}
              onUiChange={handleInvoiceUi}
              onAction={handleInvoiceAction}
            />
          </section>
        ) : null}

        {streamStep >= 4 ? (
          <section className="oai-turn">
            <p className="oai-text--body">
              For <strong>FY27</strong>, keeping paid remunerated hours above 5,500 h preserves the{" "}
              <strong>12.2%</strong> combined small-business rate. Dropping below 5,000 h adds 3.2 pts (+$6,400 on
              $200k).
            </p>
            <A2UISurface surface={tax.surface} onUiChange={tax.setUiPointer} />
          </section>
        ) : null}

        {streamStep >= 5 ? (
          <section className="oai-turn">
            <A2UISurface surface={pr.surface} onUiChange={pr.setUiPointer} onAction={handlePrAction} />
          </section>
        ) : null}
      </main>
    </>
  )
}

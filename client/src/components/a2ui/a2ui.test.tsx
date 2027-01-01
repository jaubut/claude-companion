import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import {
  A2UI_COMPANION_CATALOG_2_0,
  type A2UISurfaceState,
  applyA2UIMessagesPreservingUi,
} from "../../../../packages/protocol/src/a2ui"
import { A2UISurface } from "./A2UISurface"
import { createInvoiceSurface, createPrGateSurface, createTaxComparisonSurface, deriveInvoiceModel } from "../../demo/surfaces"

describe("A2UISurface React renderer (Exact OpenAI Intelligent UI)", () => {
  test("renders Invoice Backfill Phase 1 primitives (Tabs, Callout, Grid, Metric, Disclosure, DataTable)", () => {
    const surface = createInvoiceSurface()
    const html = renderToStaticMarkup(<A2UISurface surface={surface} onUiChange={() => {}} />)

    expect(html).toContain("Invoice Backfill Batch")
    expect(html).toContain("Loi 25 boundary")
    expect(html).toContain("oai-tabs")
    expect(html).toContain("oai-callout")
    expect(html).toContain("oai-grid--cols-3")
    expect(html).toContain("$1,945.00")
    expect(html).toContain("$2,339.51")
    expect(html).toContain("oai-table")
    expect(html).toContain("INV-1201")
    expect(html).toContain("Backfill 18 invoices · $4,284.51")
  })

  test("renders FY26 vs FY27 2-column comparison Grid directly on thread canvas without nested outer card", () => {
    const surface = createTaxComparisonSurface()
    const html = renderToStaticMarkup(<A2UISurface surface={surface} onUiChange={() => {}} />)

    expect(html).toContain("FY26 vs. FY27 Québec DPE / SBD")
    expect(html).toContain("oai-grid--cols-2")
    expect(html).toContain("oai-metric--tile")
    expect(html).toContain("12.2%")
    expect(html).toContain("$21,960")
    expect(html).toContain("$24,400")
    expect(html).not.toContain("oai-card")
  })

  test("renders PrGateCard with @each findings inside Disclosure when /ui/prFindingsOpen is true", () => {
    const surface = createPrGateSurface()
    const closedHtml = renderToStaticMarkup(<A2UISurface surface={surface} onUiChange={() => {}} />)
    expect(closedHtml).toContain("Reviewer findings (pr-review-ledger)")
    expect(closedHtml).not.toContain("Strict catalog allowlist verified")

    const openSurface = {
      ...surface,
      dataModel: { ...surface.dataModel, ui: { prFindingsOpen: true } },
    }
    const openHtml = renderToStaticMarkup(<A2UISurface surface={openSurface} onUiChange={() => {}} />)
    expect(openHtml).toContain("Strict catalog allowlist verified")
    expect(openHtml).toContain("SwiftUI parity spec documented")

    // Streaming server update preserves /ui/prFindingsOpen === true
    const afterPatch = applyA2UIMessagesPreservingUi(openSurface, [
      { version: "1.0", updateDataModel: { surfaceId: openSurface.surfaceId, path: "/pr/pinNote", value: "Live hydrated" } },
    ])!
    const patchedHtml = renderToStaticMarkup(<A2UISurface surface={afterPatch} onUiChange={() => {}} />)
    expect(patchedHtml).toContain("Live hydrated")
    expect(patchedHtml).toContain("Strict catalog allowlist verified")
  })

  test("honors @when conditional rendering", () => {
    const surface = createInvoiceSurface()
    surface.components = surface.components.map((c) =>
      c.id === "loi25" ? { ...c, "@when": { path: "/ui/activeTab", eq: "clinic" } } : c,
    )
    const hiddenHtml = renderToStaticMarkup(<A2UISurface surface={surface} onUiChange={() => {}} />)
    expect(hiddenHtml).not.toContain("Loi 25 boundary")

    const shownSurface = {
      ...surface,
      dataModel: { ...surface.dataModel, ui: { ...(surface.dataModel.ui as Record<string, unknown>), activeTab: "clinic" } },
    }
    const shownHtml = renderToStaticMarkup(<A2UISurface surface={shownSurface} onUiChange={() => {}} />)
    expect(shownHtml).toContain("Loi 25 boundary")
  })

  test("defensively renders cyclic graphs, malformed ChoicePicker.options, and null DataTable.rows without crashing", () => {
    const hostileSurface: A2UISurfaceState = {
      surfaceId: "hostile-rt",
      catalogId: A2UI_COMPANION_CATALOG_2_0,
      components: [
        { id: "a", component: "Column", children: ["b", "cp", "dt"] },
        { id: "b", component: "Column", children: ["a"] },
        { id: "cp", component: "ChoicePicker", label: "Bad", options: {} as unknown as [] },
        {
          id: "dt",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: [null, "bad", { id: "INV-OK" }] as unknown as Record<string, unknown>[],
        },
      ],
      dataModel: {},
    }
    const html = renderToStaticMarkup(<A2UISurface surface={hostileSurface} onUiChange={() => {}} />)
    expect(html).toContain("INV-OK")
    expect(html).toContain("oai-table")
  })

  test("mid-replay user selection/tab changes survive subsequent progressive stream ticks", () => {
    // Simulates App.tsx functional update during Replay Stream ticks (step 1 -> user toggles row & tab -> step 2..5)
    let state = createInvoiceSurface()
    const applyTick = (prev: A2UISurfaceState, rowCap: number): A2UISurfaceState => {
      const ui = (prev.dataModel.ui ?? {}) as Record<string, unknown>
      const sel = Array.isArray(ui.selectedIds) ? ui.selectedIds.map(String) : []
      const tab = String(ui.activeTab ?? "summary")
      const derived = deriveInvoiceModel(sel, tab, false, rowCap)
      return applyA2UIMessagesPreservingUi(prev, [
        { version: "1.0", updateDataModel: { surfaceId: prev.surfaceId, path: "/batch", value: derived.batch } },
      ])!
    }

    state = applyTick(state, 3)
    // User unchecks INV-1201 and switches to "clinic" tab mid-stream!
    const ui = state.dataModel.ui as Record<string, unknown>
    const nextSel = (ui.selectedIds as string[]).filter((id) => id !== "INV-1201")
    state = { ...state, dataModel: { ...state.dataModel, ui: { ...ui, selectedIds: nextSel, activeTab: "clinic" } } }

    // Subsequent stream ticks arrive (rowCap 9, then 99) -> user selection & tab MUST stay intact and totals reflect 17 invoices ($4,164.51)
    state = applyTick(state, 9)
    state = applyTick(state, 99)
    const finalUi = state.dataModel.ui as Record<string, unknown>
    const finalBatch = state.dataModel.batch as Record<string, unknown>
    expect(finalUi.activeTab).toBe("clinic")
    expect((finalUi.selectedIds as string[]).includes("INV-1201")).toBe(false)
    expect(finalBatch.ctaLabel).toBe("Backfill 17 invoices · $4,164.51")
  })
})

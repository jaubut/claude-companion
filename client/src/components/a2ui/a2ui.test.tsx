import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { applyA2UIMessagesPreservingUi } from "../../../../packages/protocol/src/a2ui"
import { A2UISurface } from "./A2UISurface"
import { createInvoiceSurface, createPrGateSurface, createTaxComparisonSurface } from "../../demo/surfaces"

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
})

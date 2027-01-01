import { A2UI_COMPANION_CATALOG_2_0, type A2UISurfaceState } from "../../../packages/protocol/src/a2ui"

export interface InvoiceRow {
  id: string
  group: "clinic" | "shoot" | "draft"
  description: string
  center: string
  amount: number
  amountFormatted: string
  defaultChecked: boolean
}

export const INVOICE_ROWS: InvoiceRow[] = [
  ...Array.from({ length: 12 }, (_, i) => ({
    id: `INV-12${String(i + 1).padStart(2, "0")}`,
    group: "clinic" as const,
    description: `Dec ${String(i + 2).padStart(2, "0")} · Clinic portrait`,
    center: "Chantal",
    amount: 120,
    amountFormatted: "$120.00",
    defaultChecked: true,
  })),
  ...Array.from({ length: 4 }, (_, i) => ({
    id: `INV-12${13 + i}`,
    group: "clinic" as const,
    description: `Dec ${18 + i} · Clinic follow-up reel`,
    center: "Chantal",
    amount: 126.25,
    amountFormatted: "$126.25",
    defaultChecked: true,
  })),
  {
    id: "INV-0914",
    group: "shoot",
    description: "Sep 14 · Half-day shoot & edit",
    center: "Jeremie",
    amount: 1195,
    amountFormatted: "$1,195.00",
    defaultChecked: true,
  },
  {
    id: "INV-0928",
    group: "shoot",
    description: "Sep 28 · Full-day production + tax",
    center: "Jeremie",
    amount: 1144.51,
    amountFormatted: "$1,144.51",
    defaultChecked: true,
  },
  {
    id: "INV-TEST",
    group: "draft",
    description: "Sep 30 · Smoke test draft (TPS/TVQ)",
    center: "Draft",
    amount: 114.98,
    amountFormatted: "$114.98",
    defaultChecked: false,
  },
]

export const fmtUsd = (n: number): string =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function deriveInvoiceModel(
  selectedIds: readonly string[],
  activeTab: string,
  committed: boolean,
  streamRowCap = 99,
) {
  const sel = new Set(selectedIds)
  const visible = (activeTab === "summary" ? INVOICE_ROWS : INVOICE_ROWS.filter((r) => r.group === activeTab)).slice(
    0,
    streamRowCap,
  )
  const by = (g: InvoiceRow["group"]) => INVOICE_ROWS.filter((r) => r.group === g && sel.has(r.id))
  const sum = (arr: InvoiceRow[]) => arr.reduce((t, r) => t + r.amount, 0)
  const clinic = by("clinic")
  const shoot = by("shoot")
  const draft = by("draft")
  const all = INVOICE_ROWS.filter((r) => sel.has(r.id))
  const total = sum(all)
  const visSelected = visible.filter((r) => sel.has(r.id)).length
  return {
    batch: {
      status: committed ? "Committed" : "Ready to backfill",
      statusTone: committed ? "positive" : "accent",
      clinicTotal: fmtUsd(sum(clinic)),
      clinicSub: `${clinic.length} of 16 selected`,
      shootTotal: fmtUsd(sum(shoot)),
      shootSub: `${shoot.length} of 2 selected`,
      draftTotal: fmtUsd(sum(draft)),
      draftSub: `${draft.length} of 1 ($114.98)`,
      disclosureLabel: `Inspect line items · ${visible.length} rows (${visSelected} selected)`,
      ctaLabel: `${committed ? "Backfilled" : "Backfill"} ${all.length} invoices · ${fmtUsd(total)}`,
      ctaDisabled: all.length === 0 || committed,
      footerNote: committed ? "Batch queued · actionKey recorded" : "Local /ui/* state survives streaming",
      rows: visible,
    },
  }
}

export function createInvoiceSurface(): A2UISurfaceState {
  const defaultIds = INVOICE_ROWS.filter((r) => r.defaultChecked).map((r) => r.id)
  return {
    surfaceId: "invoice-backfill-01",
    catalogId: A2UI_COMPANION_CATALOG_2_0,
    components: [
      { id: "root", component: "Card", children: ["col"] },
      {
        id: "col",
        component: "Column",
        children: ["head_row", "tabs", "loi25", "summary_grid", "disc_rows", "actions_row"],
      },
      { id: "head_row", component: "Row", children: ["title_col", "status_badge"] },
      { id: "title_col", component: "Column", children: ["title", "subtitle"] },
      { id: "title", component: "Text", text: "Invoice Backfill Batch", variant: "title" },
      { id: "subtitle", component: "Text", text: "TLS Billing → QBO / Vault sync · 19 candidates", variant: "caption" },
      { id: "status_badge", component: "Badge", text: { "@path": "/batch/status" }, tone: "accent" },
      {
        id: "tabs",
        component: "Tabs",
        activePath: "/ui/activeTab",
        defaultTab: "summary",
        tabs: [
          { id: "summary", label: "Summary" },
          { id: "clinic", label: "Dec Clinic", count: 16 },
          { id: "shoot", label: "Sep Shoot", count: 2 },
        ],
      },
      {
        id: "loi25",
        component: "Callout",
        tone: "accent",
        icon: "info",
        title: "Loi 25 boundary",
        text: "Client names stay inside the Québec TLS vault. Only invoice IDs, cost centers, and CAD totals sync.",
      },
      {
        id: "summary_grid",
        component: "Grid",
        columns: 3,
        gap: "sm",
        children: ["m_clinic", "m_shoot", "m_draft"],
      },
      {
        id: "m_clinic",
        component: "Metric",
        variant: "inline",
        label: "Dec Clinic → Chantal",
        value: { "@path": "/batch/clinicTotal" },
        sublabel: { "@path": "/batch/clinicSub" },
      },
      {
        id: "m_shoot",
        component: "Metric",
        variant: "inline",
        label: "Sep Shoot → Jeremie",
        value: { "@path": "/batch/shootTotal" },
        sublabel: { "@path": "/batch/shootSub" },
      },
      {
        id: "m_draft",
        component: "Metric",
        variant: "inline",
        label: "Test Draft · Excluded",
        value: { "@path": "/batch/draftTotal" },
        sublabel: { "@path": "/batch/draftSub" },
      },
      {
        id: "disc_rows",
        component: "Disclosure",
        label: { "@path": "/batch/disclosureLabel" },
        defaultOpen: true,
        openPath: "/ui/rowsOpen",
        children: ["inv_table"],
      },
      {
        id: "inv_table",
        component: "DataTable",
        rowKey: "id",
        selectable: true,
        sortable: true,
        selectionPath: "/ui/selectedIds",
        sortPath: "/ui/sort",
        density: "compact",
        columns: [
          { key: "id", label: "Invoice", mono: true },
          { key: "description", label: "Description" },
          { key: "center", label: "Center" },
          { key: "amountFormatted", label: "Total", align: "right", tabular: true },
        ],
        rows: { "@path": "/batch/rows" },
      },
      { id: "actions_row", component: "Row", children: ["footer_note", "btn_row"] },
      { id: "footer_note", component: "Text", text: { "@path": "/batch/footerNote" }, variant: "caption", tone: "positive" },
      { id: "btn_row", component: "Row", children: ["reset_btn", "commit_btn"] },
      { id: "reset_btn", component: "Button", label: "Reset", variant: "secondary", action: { name: "invoice.reset" } },
      {
        id: "commit_btn",
        component: "Button",
        label: { "@path": "/batch/ctaLabel" },
        variant: "primary",
        disabled: { "@path": "/batch/ctaDisabled" },
        action: { name: "invoice.backfill", context: { selectedIds: { "@path": "/ui/selectedIds" } } },
      },
    ],
    dataModel: {
      ...deriveInvoiceModel(defaultIds, "summary", false),
      ui: { activeTab: "summary", rowsOpen: true, selectedIds: defaultIds },
    },
  }
}

export function createTaxComparisonSurface(): A2UISurfaceState {
  return {
    surfaceId: "qc-dpe-sbd-comparison",
    catalogId: A2UI_COMPANION_CATALOG_2_0,
    components: [
      { id: "root", component: "Column", children: ["heading", "grid"] },
      { id: "heading", component: "Text", text: "FY26 vs. FY27 Québec DPE / SBD", variant: "subtitle" },
      { id: "grid", component: "Grid", columns: 2, gap: "md", children: ["fy26", "fy27"] },
      {
        id: "fy26",
        component: "Metric",
        variant: "tile",
        label: "FY26 · Actual",
        value: "12.2%",
        delta: "5,640 h",
        tone: "positive",
        sublabel: "3.2% QC DPE + 9.0% Fed SBD",
        rows: [
          { label: "SBD limit", value: "$500,000" },
          { label: "Taxable income", value: "$180,000" },
          { label: "Combined tax", value: "$21,960" },
        ],
      },
      {
        id: "fy27",
        component: "Metric",
        variant: "tile",
        label: "FY27 · Projected",
        value: "12.2%",
        delta: "5,500 h target",
        tone: "accent",
        sublabel: "15.4% risk if < 5,000 paid hrs",
        rows: [
          { label: "SBD limit", value: "$500,000" },
          { label: "Taxable income", value: "$200,000" },
          { label: "Combined tax", value: "$24,400" },
        ],
      },
    ],
    dataModel: {},
  }
}

export function createPrGateSurface(): A2UISurfaceState {
  return {
    surfaceId: "pr-jaubut-claude-companion-429",
    catalogId: A2UI_COMPANION_CATALOG_2_0,
    components: [
      { id: "root", component: "Card", children: ["col"] },
      { id: "col", component: "Column", children: ["head", "badges", "findings_disc", "actions"] },
      { id: "head", component: "Row", children: ["head_text", "state_badge"] },
      { id: "head_text", component: "Column", children: ["pr_title", "pr_meta"] },
      { id: "pr_title", component: "Text", text: "feat(a2ui): Phase 1 catalog & local /ui/* state", variant: "title" },
      { id: "pr_meta", component: "Text", text: "jaubut/claude-companion#429 · sha 6e0d751", variant: "mono" },
      { id: "state_badge", component: "Badge", text: { "@path": "/pr/state" }, tone: "positive" },
      { id: "badges", component: "Row", children: ["ci_b", "rev_b", "cnt_b"] },
      { id: "ci_b", component: "Badge", text: "CI: green", tone: "positive" },
      { id: "rev_b", component: "Badge", text: "Review: approved", tone: "positive" },
      { id: "cnt_b", component: "Badge", text: "3 findings", tone: "neutral" },
      {
        id: "findings_disc",
        component: "Disclosure",
        label: "Reviewer findings (pr-review-ledger)",
        defaultOpen: false,
        openPath: "/ui/prFindingsOpen",
        children: ["findings_col"],
      },
      {
        id: "findings_col",
        component: "Column",
        "@each": { path: "/pr/findings", as: "finding", keyField: "id" },
        children: ["finding_text"],
      },
      { id: "finding_text", component: "Text", text: { "@path": "/finding/summary" }, variant: "caption" },
      { id: "actions", component: "Row", children: ["pin_note", "pr_btns"] },
      { id: "pin_note", component: "Text", text: { "@path": "/pr/pinNote" }, variant: "caption" },
      { id: "pr_btns", component: "Row", children: ["refresh_btn", "merge_btn"] },
      { id: "refresh_btn", component: "Button", label: "Refresh", variant: "secondary", action: { name: "pr.refresh" } },
      {
        id: "merge_btn",
        component: "Button",
        label: { "@path": "/pr/mergeLabel" },
        variant: "primary",
        disabled: { "@path": "/pr/merged" },
        action: { name: "pr.merge" },
      },
    ],
    dataModel: {
      pr: {
        state: "open",
        merged: false,
        mergeLabel: "Merge PR",
        pinNote: "Pinned to head 6e0d751",
        findings: [
          { id: "f1", summary: "✓ Strict catalog allowlist verified in a2ui-catalog-v2.ts; zero raw HTML or hex props." },
          { id: "f2", summary: "✓ Local /ui/* tabs, disclosures, and checkboxes survive updateDataModel streams." },
          { id: "f3", summary: "• SwiftUI parity spec documented in design.md for follow-up in claude-companion-ios." },
        ],
      },
      ui: { prFindingsOpen: false },
    },
  }
}

import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  A2UI_BASIC_CATALOG_ID,
  validateA2UIComponent,
  validateA2UIMessage,
  validateA2UIMessages,
} from "./a2ui"
import {
  A2UI_COMPANION_CATALOG_2_0,
  A2UI_V2_PHASE1_COMPONENTS,
  applyA2UIMessagesPreservingUi,
  evaluateWhen,
  mergeServerDataModelPreservingUi,
  resolveEachItems,
  validateEachDirective,
  validateWhenExpr,
} from "./a2ui-catalog-v2"
import { compileJsxToA2UI } from "./a2ui-jsx-compiler"
import { executeA2UIMacro } from "./a2ui-macros"

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-a2ui-v2-")), "test.db")

let sqlite: typeof import("./orchestrator-db")["db"]

beforeAll(async () => {
  sqlite = (await import("./orchestrator-db")).db
})

beforeEach(() => {
  sqlite.exec("DELETE FROM orchestrator_turns WHERE id <> 't1'")
})

describe("companion_catalog_2_0 schema & strict zero-prop validation", () => {
  test("contracts/a2ui/surface.v2.json validates cleanly under companion_catalog_2_0", () => {
    const raw = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "..", "contracts", "a2ui", "surface.v2.json"), "utf8"),
    ) as unknown
    const res = validateA2UIMessage(raw)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.surfaceId).toBe("invoice-backfill-v2-01")
    }
  })

  test("basic_catalog_1_0 stays strictly backward compatible and rejects v2-only primitives", () => {
    for (const comp of A2UI_V2_PHASE1_COMPONENTS) {
      const res = validateA2UIComponent({ id: `n_${comp}`, component: comp }, A2UI_BASIC_CATALOG_ID)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toContain("unregistered_component")
    }
  })

  test("accepts all 6 Phase 1 primitives with semantic tokens and rejects raw CSS/hex/event props", () => {
    const valid = [
      { id: "g1", component: "Grid", columns: 2, gap: "md", children: ["m1", "m2"] },
      { id: "m1", component: "Metric", label: "FY26", value: "12.2%", tone: "positive", variant: "tile", rows: [{ label: "Tax", value: "$21,960" }] },
      { id: "c1", component: "Callout", title: "Loi 25", text: "Vault scoped", tone: "accent", icon: "info" },
      { id: "d1", component: "Disclosure", label: "Findings", openPath: "/ui/findingsOpen", defaultOpen: false, children: ["t1"] },
      {
        id: "dt1",
        component: "DataTable",
        columns: [{ key: "id", label: "ID", mono: true }, { key: "total", label: "Total", align: "right" }],
        rows: { "@path": "/rows" },
        selectionPath: "/ui/selected",
        sortPath: "/ui/sort",
        density: "compact",
      },
      { id: "tb1", component: "Tabs", tabs: [{ id: "summary", label: "Summary", count: 18 }], activePath: "/ui/tab" },
    ]
    for (const item of valid) {
      expect(validateA2UIComponent(item, A2UI_COMPANION_CATALOG_2_0).ok).toBe(true)
    }

    // Disallowed styling / escape hatches
    expect(validateA2UIComponent({ id: "x", component: "Metric", label: "A", value: "1", style: { color: "red" } }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "disallowed_prop:style" })
    expect(validateA2UIComponent({ id: "x", component: "Metric", label: "A", value: "1", className: "bg-red-500" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "disallowed_prop:className" })
    expect(validateA2UIComponent({ id: "x", component: "Button", label: "Go", onClick: "alert(1)" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "disallowed_prop:onClick" })
    expect(validateA2UIComponent({ id: "x", component: "Metric", label: "A", value: "1", tone: "#ff00aa" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "raw_color_not_allowed" })
    expect(validateA2UIComponent({ id: "x", component: "Callout", text: "Hi", tone: "rgb(255,0,0)" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "raw_color_not_allowed" })
    expect(validateA2UIComponent({ id: "x", component: "Tabs", tabs: [{ id: "a", label: "A" }], activePath: "/server/tab" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "tabs_active_path_must_be_ui" })
    expect(validateA2UIComponent({ id: "x", component: "Disclosure", label: "More", openPath: "/batch/open" }, A2UI_COMPANION_CATALOG_2_0)).toEqual({ ok: false, error: "disclosure_open_path_must_be_ui" })
  })
})

describe("Declarative @when and @each directives (zero eval)", () => {
  test("evaluates @when predicates accurately and rejects excessive nesting", () => {
    const model = { ui: { tab: "clinic", count: 16 }, flags: { ready: true, draft: false } }
    expect(evaluateWhen({ "@path": "/flags/ready" }, model)).toBe(true)
    expect(evaluateWhen({ "@path": "/flags/draft" }, model)).toBe(false)
    expect(evaluateWhen({ path: "/ui/tab", eq: "clinic" }, model)).toBe(true)
    expect(evaluateWhen({ path: "/ui/tab", in: ["summary", "shoot"] }, model)).toBe(false)
    expect(evaluateWhen({ all: [{ path: "/ui/count", gte: 10 }, { not: { path: "/flags/draft", eq: true } }] }, model)).toBe(true)
    expect(evaluateWhen({ any: [{ path: "/ui/count", lt: 5 }, { path: "/ui/tab", eq: "clinic" }] }, model)).toBe(true)

    let deep: Record<string, unknown> = { path: "/flags/ready", eq: true }
    for (let i = 0; i < 8; i++) deep = { not: deep }
    expect(validateWhenExpr(deep)).toEqual({ ok: false, error: "when_depth_exceeded" })
  })

  test("resolves @each array items with stable keyField and blocks prototype aliases", () => {
    expect(validateEachDirective({ path: "/items", as: "__proto__" })).toEqual({ ok: false, error: "invalid_each_alias" })
    const valid = validateEachDirective({ path: "/pr/findings", as: "finding", keyField: "id" })
    expect(valid.ok).toBe(true)
    if (!valid.ok) return
    const items = resolveEachItems(valid.each, {
      pr: { findings: [{ id: "f1", summary: "ok" }, { id: "f2", summary: "note" }] },
    })
    expect(items.map((x) => x.key)).toEqual(["f1", "f2"])
    expect((items[0]!.scopedModel.finding as { summary: string }).summary).toBe("ok")
  })
})

describe("/ui/* local client state preservation across progressive streams", () => {
  test("preserves user tab, disclosure, and checkbox selections across incoming server patches", () => {
    const initial = applyA2UIMessagesPreservingUi(null, [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "inv-stream",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "root", component: "Card", children: ["t1"] }, { id: "t1", component: "Text", text: "Loading" }],
          dataModel: {
            batch: { total: "$1,945.00", rows: [{ id: "INV-1201" }] },
            ui: { activeTab: "summary", rowsOpen: false, selectedIds: ["INV-1201"] },
          },
        },
      },
    ])!

    // User switches tab to "clinic", opens disclosure, and unchecks INV-1201 locally
    const userMutated = {
      ...initial,
      dataModel: {
        ...initial.dataModel,
        ui: { activeTab: "clinic", rowsOpen: true, selectedIds: [] },
      },
    }

    // Server streams new rows, new total, a default /ui/activeTab="summary", AND an updated component
    const afterStream = applyA2UIMessagesPreservingUi(userMutated, [
      {
        version: "1.0",
        updateDataModel: { surfaceId: "inv-stream", path: "/batch/total", value: "$4,284.51" },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId: "inv-stream", path: "/ui/activeTab", value: "summary" },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId: "inv-stream", path: "/ui/newDefault", value: "seeded" },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "inv-stream",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "t1", component: "Text", text: "Streamed 19 rows" }],
        },
      },
    ])!

    expect((afterStream.dataModel.batch as Record<string, unknown>).total).toBe("$4,284.51")
    // User's local /ui/* mutations survived the stream!
    expect(afterStream.dataModel.ui).toEqual({
      activeTab: "clinic",
      rowsOpen: true,
      selectedIds: [],
      newDefault: "seeded",
    })
    expect(afterStream.components.find((c) => c.id === "t1")?.text).toBe("Streamed 19 rows")

    // Explicit forceResetUi resets /ui/* cleanly
    const reset = mergeServerDataModelPreservingUi(
      afterStream.dataModel,
      "/ui/activeTab",
      "summary",
      { forceResetUi: true },
    )
    expect((reset.ui as Record<string, unknown>).activeTab).toBe("summary")
  })
})

describe("Safe static JSX -> typed A2UI v2 compiler", () => {
  test("compiles valid OpenAI Intelligent UI Phase 1 JSX with bind(), when, and each", () => {
    const jsx = `
      <Card id="root">
        <Column>
          <Row>
            <Text variant="title">FY26 vs FY27 Québec DPE / SBD</Text>
            <Badge tone="positive">DPE Preserved</Badge>
          </Row>
          <Tabs
            activePath="/ui/tab"
            defaultTab="summary"
            tabs={[{ id: "summary", label: "Summary" }, { id: "clinic", label: "Dec Clinic", count: 16 }]}
          />
          <Callout tone="accent" icon="info" title="Loi 25">
            Client identities remain in the Québec TLS vault.
          </Callout>
          <Grid columns={2} gap="md" when={{ path: "/ui/tab", eq: "summary" }}>
            <Metric label="FY26 · Actual" value="12.2%" delta="5,640 h" tone="positive" variant="tile" />
            <Metric label="FY27 · Projected" value={bind("/tax/fy27Rate")} delta="5,500 h" tone="accent" variant="tile" />
          </Grid>
          <Disclosure label="Inspect rows" openPath="/ui/open" defaultOpen>
            <DataTable
              columns={[{ key: "id", label: "Invoice", mono: true }, { key: "total", label: "Total", align: "right" }]}
              rows={bind("/rows")}
              selectable
              selectionPath="/ui/selected"
            />
          </Disclosure>
          <Button variant="primary" action={{ name: "invoice.backfill", context: { selected: bind("/ui/selected") } }}>
            Backfill 18 invoices
          </Button>
        </Column>
      </Card>
    `
    const res = compileJsxToA2UI(jsx, {
      surfaceId: "compiled-inv-01",
      dataModel: { tax: { fy27Rate: "12.2%" }, rows: [], ui: { tab: "summary", open: true, selected: [] } },
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.catalogId).toBe(A2UI_COMPANION_CATALOG_2_0)
    expect(res.components[0]?.id).toBe("root")
    expect(res.components.some((c) => c.component === "Grid" && Boolean(c["@when"]))).toBe(true)
    expect(res.components.some((c) => c.component === "DataTable" && c.selectable === true)).toBe(true)
    expect(validateA2UIMessage(res.messages[0]).ok).toBe(true)
  })

  test("rejects disallowed HTML tags, raw style/className/hex, JS event handlers, and unsafe expressions", () => {
    const cases: Array<[string, string]> = [
      [`<div>hello</div>`, "disallowed_tag"],
      [`<script>alert(1)</script>`, "disallowed_tag"],
      [`<Card style={{ color: "red" }}><Text>x</Text></Card>`, "disallowed_prop"],
      [`<Card className="p-4"><Text>x</Text></Card>`, "disallowed_prop"],
      [`<Button onClick="alert(1)">Go</Button>`, "disallowed_prop"],
      [`<Badge tone="#ff00aa">Hot</Badge>`, "raw_color_not_allowed"],
      [`<Text text={eval("1+1")} />`, "unsafe_expression"],
      [`<Button action={{ name: "go" }} disabled={window.x}>Go</Button>`, "unsafe_expression"],
      [`<Metric label="A" value="1" unknownProp="x" />`, "unknown_prop"],
      [`<Text>Hello <img src="x" onerror="alert(1)" /></Text>`, "disallowed_tag"],
    ]
    for (const [src, expectedCode] of cases) {
      const res = compileJsxToA2UI(src)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.diagnostics.some((d) => d.code === expectedCode)).toBe(true)
      }
    }
  })

  test("macro: jsx persists compiled v2 surface and still enforces pr-* and outbound-* readonly guards", async () => {
    const emitted: unknown[] = []
    const okOut = await executeA2UIMacro(
      {
        macro: "jsx",
        surfaceId: "jsx-status-01",
        text: "FY26 vs FY27 summary",
        jsx: `<Grid columns={2}><Metric label="FY26" value="12.2%" variant="tile" /><Metric label="FY27" value="12.2%" variant="tile" /></Grid>`,
      },
      { engine: { emitTurn: (t: unknown) => emitted.push(t) } },
    )
    expect(okOut.status).toBe(200)
    expect(okOut.body.catalogId).toBe(A2UI_COMPANION_CATALOG_2_0)
    expect(emitted).toHaveLength(1)

    // Readonly pr-* surface and reserved pr.merge action remain blocked!
    const forgedSurface = await executeA2UIMacro({
      macro: "jsx",
      surfaceId: "pr-jaubut-claude-companion-999",
      jsx: `<Card><Text>Forged</Text></Card>`,
    })
    expect(forgedSurface.status).toBe(403)
    expect(forgedSurface.body.error).toBe("pr_surface_readonly")

    const forgedAction = await executeA2UIMacro({
      macro: "jsx",
      surfaceId: "safe-id",
      jsx: `<Button action={{ name: "pr.merge" }}>Merge</Button>`,
    })
    expect(forgedAction.status).toBe(403)
    expect(forgedAction.body.error).toBe("pr_surface_readonly")
  })
})

describe("PR #429 Round 1 review regression guards (P1 #1-#4)", () => {
  test("P1-1: rejects arbitrary catalogId such as 'evil' in compiler and macro: jsx", async () => {
    const compiled = compileJsxToA2UI(`<Text>Hello</Text>`, { catalogId: "evil" })
    expect(compiled.ok).toBe(false)
    if (!compiled.ok) expect(compiled.diagnostics[0]?.code).toBe("unsupported_catalog")

    const macroRes = await executeA2UIMacro({
      macro: "jsx",
      surfaceId: "evil-cat-01",
      catalogId: "evil",
      jsx: `<Text>Hello</Text>`,
    })
    expect(macroRes.status).toBe(400)
    expect(macroRes.body.error).toBe("unsupported_catalog:evil")
  })

  test("P1-2: enforces catalog consistency across createSurface + updateComponents batches and standalone v2 updates", async () => {
    // Mixed v1 -> v2 batch rejected
    const v1ToV2 = validateA2UIMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "mix-1",
          catalogId: A2UI_BASIC_CATALOG_ID,
          components: [{ id: "root", component: "Text", text: "v1" }],
          dataModel: {},
        },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "mix-1",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "m1", component: "Metric", label: "A", value: "1" }],
        },
      },
    ])
    expect(v1ToV2).toEqual({ ok: false, error: "catalog_id_mismatch" })

    // Mixed v2 -> v1 batch rejected
    const v2ToV1 = validateA2UIMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "mix-2",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "root", component: "Metric", label: "A", value: "1" }],
          dataModel: {},
        },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "mix-2",
          catalogId: A2UI_BASIC_CATALOG_ID,
          components: [{ id: "t1", component: "Text", text: "v1" }],
        },
      },
    ])
    expect(v2ToV1).toEqual({ ok: false, error: "catalog_id_mismatch" })

    // [createSurface(v2), updateComponents(no catalogId)] MUST validate against v2 (rejecting style/raw hex/bad @when!)
    const v2NoCatBypass = validateA2UIMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "v2-strict",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "root", component: "Text", text: "ok" }],
          dataModel: {},
        },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "v2-strict",
          components: [{ id: "root", component: "Text", text: "bypass", style: { color: "red" } }],
        },
      },
    ])
    expect(v2NoCatBypass).toEqual({ ok: false, error: "disallowed_prop:style" })

    // [createSurface(v2), updateComponents(no catalogId)] accepts valid v2 Metric
    const v2ValidPatch = validateA2UIMessages([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "v2-valid",
          catalogId: A2UI_COMPANION_CATALOG_2_0,
          components: [{ id: "root", component: "Column", children: ["m1"] }, { id: "m1", component: "Metric", label: "A", value: "1" }],
          dataModel: {},
        },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "v2-valid",
          components: [{ id: "m1", component: "Metric", label: "A", value: "2", tone: "positive" }],
        },
      },
    ])
    expect(v2ValidPatch.ok).toBe(true)

    // Standalone macro:custom updateComponents (no catalogId) resolves existing persisted v2 surface catalogId
    const created = await executeA2UIMacro(
      {
        macro: "custom",
        json: {
          version: "1.0",
          createSurface: {
            surfaceId: "standalone-v2",
            catalogId: A2UI_COMPANION_CATALOG_2_0,
            components: [{ id: "root", component: "Metric", label: "FY26", value: "12.2%" }],
            dataModel: {},
          },
        },
      },
      { engine: { emitTurn: () => {} } },
    )
    expect(created.status).toBe(200)

    const standaloneOk = await executeA2UIMacro(
      {
        macro: "custom",
        json: {
          version: "1.0",
          updateComponents: {
            surfaceId: "standalone-v2",
            components: [{ id: "root", component: "Metric", label: "FY27", value: "12.2%", tone: "accent" }],
          },
        },
      },
      { engine: { broadcast: () => {} } },
    )
    expect(standaloneOk.status).toBe(200)

    const standaloneBad = await executeA2UIMacro(
      {
        macro: "custom",
        json: {
          version: "1.0",
          updateComponents: {
            surfaceId: "standalone-v2",
            components: [{ id: "root", component: "Metric", label: "FY27", value: "12.2%", style: { color: "red" } }],
          },
        },
      },
      { engine: { broadcast: () => {} } },
    )
    expect(standaloneBad.status).toBe(400)
    expect(standaloneBad.body.error).toBe("disallowed_prop:style")
  })

  test("P1-3: rejects malformed ChoicePicker.options, non-object DataTable.rows, and root/invalid input @path bindings", () => {
    expect(
      validateA2UIComponent({ id: "cp1", component: "ChoicePicker", options: {} }, A2UI_COMPANION_CATALOG_2_0),
    ).toEqual({ ok: false, error: "invalid_component_options" })

    expect(
      validateA2UIComponent(
        { id: "dt1", component: "DataTable", columns: [{ key: "id", label: "ID" }], rows: [null] },
        A2UI_COMPANION_CATALOG_2_0,
      ),
    ).toEqual({ ok: false, error: "invalid_datatable_rows" })

    // Root pointer "" or malformed pointer rejected on interactive inputs
    expect(
      validateA2UIComponent({ id: "cb1", component: "CheckBox", label: "Ok", checked: { "@path": "" } }, A2UI_COMPANION_CATALOG_2_0),
    ).toEqual({ ok: false, error: "invalid_input_pointer" })
    expect(
      validateA2UIComponent({ id: "tf1", component: "TextField", label: "Note", value: { "@path": "bad-pointer" } }, A2UI_COMPANION_CATALOG_2_0),
    ).toEqual({ ok: false, error: "invalid_input_pointer" })
    expect(
      validateA2UIComponent({ id: "cp2", component: "ChoicePicker", value: { "@path": "" } }, A2UI_BASIC_CATALOG_ID),
    ).toEqual({ ok: false, error: "invalid_input_pointer" })
  })

  test("P1-4: multi-root JSX with explicit id='root' allocates unique wrapper ID and rejects cyclic/duplicate graphs", async () => {
    const multi = compileJsxToA2UI(`<>
      <Card id="root"><Text>First</Text></Card>
      <Card id="second"><Text>Second</Text></Card>
    </>`)
    expect(multi.ok).toBe(true)
    if (multi.ok) {
      const ids = multi.components.map((c) => c.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(multi.components[0]?.id).not.toBe("root")
      expect(multi.components[0]?.children).toEqual(["root", "second"])
    }

    // Cyclic graph rejected by validateA2UIMessage
    const cyclic = validateA2UIMessage({
      version: "1.0",
      createSurface: {
        surfaceId: "cycle-01",
        catalogId: A2UI_COMPANION_CATALOG_2_0,
        components: [
          { id: "a", component: "Column", children: ["b"] },
          { id: "b", component: "Column", children: ["a"] },
        ],
        dataModel: {},
      },
    })
    expect(cyclic.ok).toBe(false)
    if (!cyclic.ok) expect(cyclic.error).toContain("component_graph_cycle")

    // Duplicate IDs rejected
    const dup = validateA2UIMessage({
      version: "1.0",
      createSurface: {
        surfaceId: "dup-01",
        catalogId: A2UI_COMPANION_CATALOG_2_0,
        components: [
          { id: "x", component: "Text", text: "1" },
          { id: "x", component: "Text", text: "2" },
        ],
        dataModel: {},
      },
    })
    expect(dup).toEqual({ ok: false, error: "duplicate_component_id:x" })

    // Folded createSurface + updateComponents introducing cycle rejected by macro: custom
    const foldedCycle = await executeA2UIMacro({
      macro: "custom",
      json: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "fold-cycle",
            catalogId: A2UI_COMPANION_CATALOG_2_0,
            components: [
              { id: "a", component: "Column", children: ["b"] },
              { id: "b", component: "Text", text: "leaf" },
            ],
            dataModel: {},
          },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "fold-cycle",
            components: [{ id: "b", component: "Column", children: ["a"] }],
          },
        },
      ],
    })
    expect(foldedCycle.status).toBe(400)
    expect(String(foldedCycle.body.error)).toContain("component_graph_cycle")
  })
})

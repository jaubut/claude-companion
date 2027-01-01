import {
  type A2UIComponent,
  type A2UIMessage,
  type A2UIPathBinding,
  containsHtmlOrScript,
  getJsonPointer,
  isPathBinding,
  isValidJsonPointer,
  setJsonPointer,
} from "./a2ui"

// Companion A2UI v2 Phase 1 catalog (`companion_catalog_2_0`), zero-prop semantic
// token validator, declarative `@when`/`@each` directives (zero eval), and `/ui/*`
// client-local state preservation across progressive server streams.

export const A2UI_COMPANION_CATALOG_2_0 = "companion_catalog_2_0" as const

export const A2UI_V2_PHASE1_COMPONENTS = [
  "Grid",
  "Metric",
  "Callout",
  "Disclosure",
  "DataTable",
  "Tabs",
] as const

export type A2UIV2ComponentType = (typeof A2UI_V2_PHASE1_COMPONENTS)[number]

const V1_COMPONENTS = [
  "Column",
  "Row",
  "Card",
  "Text",
  "Button",
  "CheckBox",
  "ChoicePicker",
  "Badge",
  "Divider",
  "TextField",
] as const

const V2_ACTION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

export const A2UI_CATALOG_2_0_COMPONENTS = [
  ...V1_COMPONENTS,
  ...A2UI_V2_PHASE1_COMPONENTS,
] as const

export type A2UICatalog2ComponentType = (typeof A2UI_CATALOG_2_0_COMPONENTS)[number]

export const A2UI_TONES = ["neutral", "accent", "positive", "warning", "danger"] as const
export type A2UITone = (typeof A2UI_TONES)[number]

export const A2UI_DENSITIES = ["compact", "comfortable"] as const
export type A2UIDensity = (typeof A2UI_DENSITIES)[number]

export const A2UI_CALLOUT_ICONS = ["info", "check", "warn", "alert", "lock"] as const
export type A2UICalloutIcon = (typeof A2UI_CALLOUT_ICONS)[number]

export const A2UI_METRIC_VARIANTS = ["inline", "tile"] as const
export type A2UIMetricVariant = (typeof A2UI_METRIC_VARIANTS)[number]

export const A2UI_BUTTON_VARIANTS = ["primary", "secondary", "ghost", "danger"] as const
export const A2UI_TEXT_VARIANTS = ["title", "subtitle", "body", "caption", "mono"] as const

const ALLOWED_V2 = new Set<string>(A2UI_CATALOG_2_0_COMPONENTS)
const TONE_SET = new Set<string>(A2UI_TONES)
const DENSITY_SET = new Set<string>(A2UI_DENSITIES)
const ICON_SET = new Set<string>(A2UI_CALLOUT_ICONS)
const METRIC_VARIANT_SET = new Set<string>(A2UI_METRIC_VARIANTS)
const BUTTON_VARIANT_SET = new Set<string>(A2UI_BUTTON_VARIANTS)
const TEXT_VARIANT_SET = new Set<string>(A2UI_TEXT_VARIANTS)
const DANGEROUS_IDENT = new Set(["__proto__", "constructor", "prototype"])

export const DISALLOWED_STYLE_PROPS = new Set([
  "style",
  "className",
  "class",
  "sx",
  "css",
  "color",
  "background",
  "backgroundColor",
  "padding",
  "margin",
  "fontSize",
  "border",
  "borderColor",
  "dangerouslySetInnerHTML",
  "innerHTML",
  "outerHTML",
])

const RAW_COLOR_RE = /#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgb|rgba|hsl|hsla|oklch)\s*\(/i
const EVENT_HANDLER_PROP_RE = /^on[A-Z][A-Za-z0-9]*$|^on(?:click|change|input|submit|focus|blur|keydown|keyup|mouseover|error|load)$/
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/

export type A2UIPrimitive = string | number | boolean | null

export interface A2UIWhenPredicate {
  path: string
  eq?: A2UIPrimitive
  neq?: A2UIPrimitive
  in?: A2UIPrimitive[]
  gt?: number
  gte?: number
  lt?: number
  lte?: number
  truthy?: boolean
  falsy?: boolean
}

export type A2UIWhenExpr =
  | A2UIPathBinding
  | A2UIWhenPredicate
  | { not: A2UIWhenExpr }
  | { all: A2UIWhenExpr[] }
  | { any: A2UIWhenExpr[] }

export interface A2UIEachDirective {
  path: string
  as: string
  keyField?: string
}

export interface A2UIMetricRow {
  label: string
  value: string | number | A2UIPathBinding
}

export interface A2UIDataTableColumn {
  key: string
  label: string
  align?: "left" | "right"
  mono?: boolean
  tabular?: boolean
}

export interface A2UITabSpec {
  id: string
  label: string
  count?: number | A2UIPathBinding
  panelId?: string
}

export interface A2UISurfaceState {
  surfaceId: string
  catalogId: string
  components: A2UIComponent[]
  dataModel: Record<string, unknown>
}

export function isUiPointer(path: string): boolean {
  return path === "/ui" || (path.startsWith("/ui/") && isValidJsonPointer(path))
}

export function containsRawColorValue(val: unknown): boolean {
  if (typeof val === "string") return RAW_COLOR_RE.test(val)
  return false
}

export function isStringOrBinding(v: unknown): boolean {
  return typeof v === "string" || (isPathBinding(v) && isValidJsonPointer(v["@path"]))
}

export function isScalarOrBinding(v: unknown): boolean {
  return typeof v === "string" || typeof v === "number" || (isPathBinding(v) && isValidJsonPointer(v["@path"]))
}

function isPrimitive(v: unknown): v is A2UIPrimitive {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
}

/** Validate a declarative `@when` AST expression (bounded depth, zero eval). */
export function validateWhenExpr(raw: unknown, depth = 0): { ok: true; expr: A2UIWhenExpr } | { ok: false; error: string } {
  if (depth > 6) return { ok: false, error: "when_depth_exceeded" }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid_when_expr" }
  if (isPathBinding(raw)) {
    return isValidJsonPointer(raw["@path"]) ? { ok: true, expr: raw } : { ok: false, error: "invalid_when_pointer" }
  }
  const obj = raw as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 0) return { ok: false, error: "empty_when_expr" }

  if ("not" in obj) {
    if (keys.length !== 1) return { ok: false, error: "invalid_when_not" }
    const inner = validateWhenExpr(obj.not, depth + 1)
    return inner.ok ? { ok: true, expr: { not: inner.expr } } : inner
  }
  if ("all" in obj || "any" in obj) {
    const op = "all" in obj ? "all" : "any"
    if (keys.length !== 1 || !Array.isArray(obj[op]) || obj[op].length === 0 || obj[op].length > 16) {
      return { ok: false, error: `invalid_when_${op}` }
    }
    const items: A2UIWhenExpr[] = []
    for (const item of obj[op]) {
      const v = validateWhenExpr(item, depth + 1)
      if (!v.ok) return v
      items.push(v.expr)
    }
    return { ok: true, expr: op === "all" ? { all: items } : { any: items } }
  }

  if (typeof obj.path !== "string" || !isValidJsonPointer(obj.path)) {
    return { ok: false, error: "invalid_when_path" }
  }
  const allowedPredKeys = new Set(["path", "eq", "neq", "in", "gt", "gte", "lt", "lte", "truthy", "falsy"])
  for (const k of keys) {
    if (!allowedPredKeys.has(k)) return { ok: false, error: `invalid_when_operator:${k}` }
  }
  if ("eq" in obj && !isPrimitive(obj.eq)) return { ok: false, error: "invalid_when_eq" }
  if ("neq" in obj && !isPrimitive(obj.neq)) return { ok: false, error: "invalid_when_neq" }
  if ("in" in obj && (!Array.isArray(obj.in) || !obj.in.every(isPrimitive))) return { ok: false, error: "invalid_when_in" }
  for (const numKey of ["gt", "gte", "lt", "lte"] as const) {
    if (numKey in obj && (typeof obj[numKey] !== "number" || !Number.isFinite(obj[numKey]))) {
      return { ok: false, error: `invalid_when_${numKey}` }
    }
  }
  if ("truthy" in obj && typeof obj.truthy !== "boolean") return { ok: false, error: "invalid_when_truthy" }
  if ("falsy" in obj && typeof obj.falsy !== "boolean") return { ok: false, error: "invalid_when_falsy" }
  return { ok: true, expr: obj as unknown as A2UIWhenPredicate }
}

/** Pure declarative evaluation of `@when` against a surface dataModel. */
export function evaluateWhen(expr: A2UIWhenExpr, dataModel: Record<string, unknown>, depth = 0): boolean {
  if (depth > 8) return false
  if (isPathBinding(expr)) return Boolean(getJsonPointer(dataModel, expr["@path"]))
  if ("not" in expr) return !evaluateWhen(expr.not, dataModel, depth + 1)
  if ("all" in expr) return expr.all.every((e) => evaluateWhen(e, dataModel, depth + 1))
  if ("any" in expr) return expr.any.some((e) => evaluateWhen(e, dataModel, depth + 1))

  const val = getJsonPointer(dataModel, expr.path)
  if ("eq" in expr && val !== expr.eq) return false
  if ("neq" in expr && val === expr.neq) return false
  if ("in" in expr && !(expr.in ?? []).includes(val as A2UIPrimitive)) return false
  if ("gt" in expr && !(typeof val === "number" && val > expr.gt!)) return false
  if ("gte" in expr && !(typeof val === "number" && val >= expr.gte!)) return false
  if ("lt" in expr && !(typeof val === "number" && val < expr.lt!)) return false
  if ("lte" in expr && !(typeof val === "number" && val <= expr.lte!)) return false
  if ("truthy" in expr && Boolean(val) !== expr.truthy) return false
  if ("falsy" in expr && (!val) !== expr.falsy) return false
  if (Object.keys(expr).length === 1) return Boolean(val)
  return true
}

/** Validate a declarative `@each` directive (`{ path, as, keyField? }`). */
export function validateEachDirective(raw: unknown): { ok: true; each: A2UIEachDirective } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid_each_directive" }
  const obj = raw as Record<string, unknown>
  if (typeof obj.path !== "string" || !isValidJsonPointer(obj.path)) return { ok: false, error: "invalid_each_path" }
  if (typeof obj.as !== "string" || !IDENT_RE.test(obj.as) || DANGEROUS_IDENT.has(obj.as)) {
    return { ok: false, error: "invalid_each_alias" }
  }
  if (obj.keyField !== undefined && (typeof obj.keyField !== "string" || !IDENT_RE.test(obj.keyField) || DANGEROUS_IDENT.has(obj.keyField))) {
    return { ok: false, error: "invalid_each_key_field" }
  }
  return {
    ok: true,
    each: {
      path: obj.path,
      as: obj.as,
      ...(typeof obj.keyField === "string" ? { keyField: obj.keyField } : {}),
    },
  }
}

/** Resolve `@each` array entries into stable keyed iteration scopes. */
export function resolveEachItems(
  each: A2UIEachDirective,
  dataModel: Record<string, unknown>,
): Array<{ key: string; index: number; item: unknown; scopedModel: Record<string, unknown> }> {
  const arr = getJsonPointer(dataModel, each.path)
  if (!Array.isArray(arr)) return []
  return arr.map((item, index) => {
    const rawKey = each.keyField && item && typeof item === "object" && !Array.isArray(item)
      ? (item as Record<string, unknown>)[each.keyField]
      : undefined
    const key = typeof rawKey === "string" || typeof rawKey === "number" ? String(rawKey) : String(index)
    return {
      key,
      index,
      item,
      scopedModel: { ...dataModel, [each.as]: item, [`${each.as}Index`]: index },
    }
  })
}

/** Validate a single component against `companion_catalog_2_0` (strict zero-prop semantic defaults). */
export function validateA2UIComponentV2(raw: unknown): { ok: true; component: A2UIComponent } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid_component" }
  if (containsHtmlOrScript(raw)) return { ok: false, error: "html_not_allowed" }
  const c = raw as Record<string, unknown>

  for (const key of Object.keys(c)) {
    if (DISALLOWED_STYLE_PROPS.has(key) || EVENT_HANDLER_PROP_RE.test(key)) {
      return { ok: false, error: `disallowed_prop:${key}` }
    }
  }

  const id = typeof c.id === "string" ? c.id.trim() : ""
  if (!id || id.length > 128) return { ok: false, error: "component_id_required" }
  const rawType = typeof c.component === "string" ? c.component.trim() : typeof c.type === "string" ? c.type.trim() : ""
  if (!ALLOWED_V2.has(rawType)) return { ok: false, error: `unregistered_component:${rawType || "missing"}` }

  if (c.tone !== undefined) {
    if (containsRawColorValue(c.tone)) return { ok: false, error: "raw_color_not_allowed" }
    if (typeof c.tone !== "string" || !TONE_SET.has(c.tone)) return { ok: false, error: `invalid_tone:${String(c.tone)}` }
  }
  if (c.variant !== undefined && containsRawColorValue(c.variant)) {
    return { ok: false, error: "raw_color_not_allowed" }
  }
  if (c.density !== undefined && (typeof c.density !== "string" || !DENSITY_SET.has(c.density))) {
    return { ok: false, error: `invalid_density:${String(c.density)}` }
  }
  if (c.children !== undefined) {
    if (!Array.isArray(c.children) || !c.children.every((ch) => typeof ch === "string" && ch.trim().length > 0)) {
      return { ok: false, error: "invalid_component_children" }
    }
  }
  if (c.action !== undefined) {
    if (!c.action || typeof c.action !== "object" || Array.isArray(c.action)) return { ok: false, error: "invalid_component_action" }
    const act = c.action as Record<string, unknown>
    if (typeof act.name !== "string" || !V2_ACTION_NAME_RE.test(act.name)) return { ok: false, error: "invalid_action_name" }
    if (act.context !== undefined && (!act.context || typeof act.context !== "object" || Array.isArray(act.context))) {
      return { ok: false, error: "invalid_action_context" }
    }
  }
  if (c["@when"] !== undefined) {
    const w = validateWhenExpr(c["@when"])
    if (!w.ok) return w
  }
  if (c["@each"] !== undefined) {
    const e = validateEachDirective(c["@each"])
    if (!e.ok) return e
  }

  // Per-component semantic prop validation
  if (rawType === "Button" && c.variant !== undefined && (typeof c.variant !== "string" || !BUTTON_VARIANT_SET.has(c.variant))) {
    return { ok: false, error: `invalid_button_variant:${String(c.variant)}` }
  }
  if (rawType === "Text" && c.variant !== undefined && (typeof c.variant !== "string" || !TEXT_VARIANT_SET.has(c.variant))) {
    return { ok: false, error: `invalid_text_variant:${String(c.variant)}` }
  }
  if (rawType === "Grid") {
    if (c.columns !== undefined && c.columns !== 1 && c.columns !== 2 && c.columns !== 3) {
      return { ok: false, error: "invalid_grid_columns" }
    }
    if (c.gap !== undefined && c.gap !== "sm" && c.gap !== "md") {
      return { ok: false, error: "invalid_grid_gap" }
    }
  } else if (rawType === "Metric") {
    if (!isStringOrBinding(c.label)) return { ok: false, error: "metric_label_required" }
    if (!isScalarOrBinding(c.value)) return { ok: false, error: "metric_value_required" }
    if (c.delta !== undefined && !isStringOrBinding(c.delta)) return { ok: false, error: "invalid_metric_delta" }
    if (c.sublabel !== undefined && !isStringOrBinding(c.sublabel)) return { ok: false, error: "invalid_metric_sublabel" }
    if (c.variant !== undefined && (typeof c.variant !== "string" || !METRIC_VARIANT_SET.has(c.variant))) {
      return { ok: false, error: "invalid_metric_variant" }
    }
    if (c.rows !== undefined) {
      if (!Array.isArray(c.rows) || !c.rows.every((r) => r && typeof r === "object" && typeof (r as Record<string, unknown>).label === "string" && isScalarOrBinding((r as Record<string, unknown>).value))) {
        return { ok: false, error: "invalid_metric_rows" }
      }
    }
  } else if (rawType === "Callout") {
    if (!isStringOrBinding(c.text)) return { ok: false, error: "callout_text_required" }
    if (c.title !== undefined && !isStringOrBinding(c.title)) return { ok: false, error: "invalid_callout_title" }
    if (c.icon !== undefined && (typeof c.icon !== "string" || !ICON_SET.has(c.icon))) {
      return { ok: false, error: "invalid_callout_icon" }
    }
  } else if (rawType === "Disclosure") {
    if (!isStringOrBinding(c.label)) return { ok: false, error: "disclosure_label_required" }
    if (c.openPath !== undefined && (typeof c.openPath !== "string" || !isUiPointer(c.openPath))) {
      return { ok: false, error: "disclosure_open_path_must_be_ui" }
    }
    if (c.defaultOpen !== undefined && typeof c.defaultOpen !== "boolean") {
      return { ok: false, error: "invalid_disclosure_default_open" }
    }
  } else if (rawType === "DataTable") {
    if (!Array.isArray(c.columns) || c.columns.length === 0) return { ok: false, error: "datatable_columns_required" }
    for (const col of c.columns) {
      if (!col || typeof col !== "object" || Array.isArray(col)) return { ok: false, error: "invalid_datatable_column" }
      const colObj = col as Record<string, unknown>
      if (typeof colObj.key !== "string" || !colObj.key.trim() || typeof colObj.label !== "string") {
        return { ok: false, error: "invalid_datatable_column" }
      }
      if (colObj.align !== undefined && colObj.align !== "left" && colObj.align !== "right") {
        return { ok: false, error: "invalid_datatable_align" }
      }
    }
    const rowsOk = Array.isArray(c.rows) || (isPathBinding(c.rows) && isValidJsonPointer(c.rows["@path"]))
    if (!rowsOk) return { ok: false, error: "datatable_rows_required" }
    if (c.selectionPath !== undefined && (typeof c.selectionPath !== "string" || !isUiPointer(c.selectionPath))) {
      return { ok: false, error: "datatable_selection_path_must_be_ui" }
    }
    if (c.sortPath !== undefined && (typeof c.sortPath !== "string" || !isUiPointer(c.sortPath))) {
      return { ok: false, error: "datatable_sort_path_must_be_ui" }
    }
  } else if (rawType === "Tabs") {
    if (!Array.isArray(c.tabs) || c.tabs.length === 0) return { ok: false, error: "tabs_required" }
    for (const tab of c.tabs) {
      if (!tab || typeof tab !== "object" || Array.isArray(tab)) return { ok: false, error: "invalid_tab_item" }
      const t = tab as Record<string, unknown>
      if (typeof t.id !== "string" || !t.id.trim() || typeof t.label !== "string") return { ok: false, error: "invalid_tab_item" }
      if (t.count !== undefined && !isScalarOrBinding(t.count)) return { ok: false, error: "invalid_tab_count" }
    }
    if (c.activePath !== undefined && (typeof c.activePath !== "string" || !isUiPointer(c.activePath))) {
      return { ok: false, error: "tabs_active_path_must_be_ui" }
    }
  }

  const normalized = { ...(c as Record<string, unknown>), id, component: rawType } as unknown as A2UIComponent
  delete (normalized as unknown as Record<string, unknown>).type
  return { ok: true, component: normalized }
}

function seedMissingUiKeys(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(existing)
  for (const [k, v] of Object.entries(incoming)) {
    if (DANGEROUS_IDENT.has(k)) continue
    if (!(k in out) || out[k] === undefined) {
      out[k] = structuredClone(v)
    } else if (
      out[k] && typeof out[k] === "object" && !Array.isArray(out[k]) &&
      v && typeof v === "object" && !Array.isArray(v)
    ) {
      out[k] = seedMissingUiKeys(out[k] as Record<string, unknown>, v as Record<string, unknown>)
    }
  }
  return out
}

/**
 * Merge a server `updateDataModel` patch into a client surface dataModel while preserving
 * existing client-owned `/ui/*` state (tabs, disclosures, row checkboxes, sorts) across
 * progressive streaming updates unless `forceResetUi: true` is explicitly passed.
 */
export function mergeServerDataModelPreservingUi(
  currentModel: Record<string, unknown>,
  patchPath: string,
  patchValue: unknown,
  opts: { forceResetUi?: boolean } = {},
): Record<string, unknown> {
  const forceResetUi = opts.forceResetUi === true
  const existingUi = currentModel.ui && typeof currentModel.ui === "object" && !Array.isArray(currentModel.ui)
    ? structuredClone(currentModel.ui as Record<string, unknown>)
    : null

  if (patchPath === "") {
    if (!patchValue || typeof patchValue !== "object" || Array.isArray(patchValue)) {
      throw new Error("Root updateDataModel requires an object")
    }
    const next = structuredClone(patchValue as Record<string, unknown>)
    if (!forceResetUi && existingUi) {
      const incomingUi = next.ui && typeof next.ui === "object" && !Array.isArray(next.ui)
        ? (next.ui as Record<string, unknown>)
        : {}
      next.ui = seedMissingUiKeys(existingUi, incomingUi)
    }
    return next
  }

  if (isUiPointer(patchPath) && !forceResetUi) {
    if (patchPath === "/ui") {
      if (existingUi && patchValue && typeof patchValue === "object" && !Array.isArray(patchValue)) {
        return { ...structuredClone(currentModel), ui: seedMissingUiKeys(existingUi, patchValue as Record<string, unknown>) }
      }
      return existingUi ? structuredClone(currentModel) : setJsonPointer(currentModel, patchPath, patchValue)
    }
    const currentVal = getJsonPointer(currentModel, patchPath)
    if (currentVal !== undefined) {
      return structuredClone(currentModel)
    }
    return setJsonPointer(currentModel, patchPath, patchValue)
  }

  return setJsonPointer(currentModel, patchPath, patchValue)
}

/**
 * Reconcile a stream of A2UI v1/v2 messages into a live client surface state without
 * wiping out existing client-owned `/ui/*` interactions.
 */
export function applyA2UIMessagesPreservingUi(
  prev: A2UISurfaceState | null,
  messages: readonly A2UIMessage[],
  opts: { forceResetUi?: boolean } = {},
): A2UISurfaceState | null {
  let state = prev ? structuredClone(prev) : null
  for (const msg of messages) {
    if ("createSurface" in msg) {
      const cs = msg.createSurface
      const nextData = state && state.surfaceId === cs.surfaceId
        ? mergeServerDataModelPreservingUi(state.dataModel, "", cs.dataModel, opts)
        : structuredClone(cs.dataModel)
      state = {
        surfaceId: cs.surfaceId,
        catalogId: cs.catalogId,
        components: structuredClone(cs.components),
        dataModel: nextData,
      }
    } else if ("updateDataModel" in msg && state && msg.updateDataModel.surfaceId === state.surfaceId) {
      state = {
        ...state,
        dataModel: mergeServerDataModelPreservingUi(
          state.dataModel,
          msg.updateDataModel.path,
          msg.updateDataModel.value,
          opts,
        ),
      }
    } else if ("updateComponents" in msg && state && msg.updateComponents.surfaceId === state.surfaceId) {
      const nextComps = structuredClone(state.components)
      for (const comp of msg.updateComponents.components) {
        const idx = nextComps.findIndex((c) => c.id === comp.id)
        if (idx >= 0) nextComps[idx] = { ...nextComps[idx]!, ...structuredClone(comp) }
        else nextComps.push(structuredClone(comp))
      }
      state = { ...state, components: nextComps }
    }
  }
  return state
}

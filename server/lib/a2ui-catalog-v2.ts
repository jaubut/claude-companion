import {
  A2UI_BASIC_CATALOG_1_0,
  A2UI_BUTTON_VARIANTS,
  A2UI_CALLOUT_ICONS,
  A2UI_CATALOG_2_0_COMPONENTS,
  A2UI_COMPANION_CATALOG_2_0,
  A2UI_DENSITIES,
  A2UI_METRIC_VARIANTS,
  A2UI_TEXT_VARIANTS,
  A2UI_TONES,
  A2UI_V2_PHASE1_COMPONENTS,
  type A2UICalloutIcon,
  type A2UICatalog2ComponentType,
  type A2UIDataTableColumn,
  type A2UIDensity,
  type A2UIEachDirective,
  type A2UIMetricRow,
  type A2UIMetricVariant,
  type A2UIPrimitive,
  type A2UISurfaceState,
  type A2UITabSpec,
  type A2UITone,
  type A2UIV2ComponentType,
  type A2UIWhenExpr,
  type A2UIWhenPredicate,
  applyA2UIMessagesPreservingUi,
  evaluateWhen,
  isPathBinding,
  isUiPointer,
  isValidPointer,
  mergeServerDataModelPreservingUi,
  resolveEachItems,
} from "../../packages/protocol/src/a2ui"
import { type A2UIComponent, containsHtmlOrScript } from "./a2ui"

// Companion A2UI v2 Phase 1 catalog (`companion_catalog_2_0`) server-side validator,
// zero-prop semantic token checks, and component graph duplicate/cycle validation.
// Pure evaluators and `/ui/*` merge helpers are re-exported from `packages/protocol/src/a2ui.ts`.

export {
  A2UI_BUTTON_VARIANTS,
  A2UI_CALLOUT_ICONS,
  A2UI_CATALOG_2_0_COMPONENTS,
  A2UI_COMPANION_CATALOG_2_0,
  A2UI_DENSITIES,
  A2UI_METRIC_VARIANTS,
  A2UI_TEXT_VARIANTS,
  A2UI_TONES,
  A2UI_V2_PHASE1_COMPONENTS,
  applyA2UIMessagesPreservingUi,
  evaluateWhen,
  isUiPointer,
  mergeServerDataModelPreservingUi,
  resolveEachItems,
}

export type {
  A2UICalloutIcon,
  A2UICatalog2ComponentType,
  A2UIDataTableColumn,
  A2UIDensity,
  A2UIEachDirective,
  A2UIMetricRow,
  A2UIMetricVariant,
  A2UIPrimitive,
  A2UISurfaceState,
  A2UITabSpec,
  A2UITone,
  A2UIV2ComponentType,
  A2UIWhenExpr,
  A2UIWhenPredicate,
}

const V2_ACTION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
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

export function isSupportedCatalogId(catalogId: string): boolean {
  return catalogId === A2UI_BASIC_CATALOG_1_0 || catalogId === A2UI_COMPANION_CATALOG_2_0
}

export function isNonRootPointer(path: string): boolean {
  return path.length > 0 && isValidPointer(path)
}

export function containsRawColorValue(val: unknown): boolean {
  return typeof val === "string" && RAW_COLOR_RE.test(val)
}

export function isStringOrBinding(v: unknown): boolean {
  return typeof v === "string" || (isPathBinding(v) && isValidPointer(v["@path"]))
}

export function isScalarOrBinding(v: unknown): boolean {
  return typeof v === "string" || typeof v === "number" || (isPathBinding(v) && isValidPointer(v["@path"]))
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function isPrimitive(v: unknown): v is A2UIPrimitive {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
}

/** Validate interactive input `{ "@path": ... }` bindings so client `setPointer` can never target root or throw. */
export function validateInputPathBindings(rawType: string, c: Record<string, unknown>): string | null {
  if (rawType === "CheckBox" && isPathBinding(c.checked) && !isNonRootPointer(c.checked["@path"])) {
    return "invalid_input_pointer"
  }
  if ((rawType === "ChoicePicker" || rawType === "TextField") && isPathBinding(c.value) && !isNonRootPointer(c.value["@path"])) {
    return "invalid_input_pointer"
  }
  return null
}

/** Reject duplicate component IDs and cyclic parent -> child references in a component list. */
export function validateComponentGraph(components: readonly A2UIComponent[]): { ok: true } | { ok: false; error: string } {
  const byId = new Map<string, A2UIComponent>()
  for (const comp of components) {
    if (byId.has(comp.id)) return { ok: false, error: `duplicate_component_id:${comp.id}` }
    byId.set(comp.id, comp)
  }
  const color = new Map<string, 1 | 2>()
  const dfs = (id: string): string | null => {
    color.set(id, 1)
    const comp = byId.get(id)
    for (const childId of comp?.children ?? []) {
      const state = color.get(childId)
      if (state === 1) return `component_graph_cycle:${childId}`
      if (!state && byId.has(childId)) {
        const err = dfs(childId)
        if (err) return err
      }
    }
    color.set(id, 2)
    return null
  }
  for (const id of byId.keys()) {
    if (!color.has(id)) {
      const err = dfs(id)
      if (err) return { ok: false, error: err }
    }
  }
  return { ok: true }
}

/** Validate a declarative `@when` AST expression (bounded depth, zero eval). */
export function validateWhenExpr(raw: unknown, depth = 0): { ok: true; expr: A2UIWhenExpr } | { ok: false; error: string } {
  if (depth > 6) return { ok: false, error: "when_depth_exceeded" }
  if (!isPlainRecord(raw)) return { ok: false, error: "invalid_when_expr" }
  if (isPathBinding(raw)) {
    return isValidPointer(raw["@path"]) ? { ok: true, expr: raw } : { ok: false, error: "invalid_when_pointer" }
  }
  const keys = Object.keys(raw)
  if (keys.length === 0) return { ok: false, error: "empty_when_expr" }

  if ("not" in raw) {
    if (keys.length !== 1) return { ok: false, error: "invalid_when_not" }
    const inner = validateWhenExpr(raw.not, depth + 1)
    return inner.ok ? { ok: true, expr: { not: inner.expr } } : inner
  }
  if ("all" in raw || "any" in raw) {
    const op = "all" in raw ? "all" : "any"
    if (keys.length !== 1 || !Array.isArray(raw[op]) || raw[op].length === 0 || raw[op].length > 16) {
      return { ok: false, error: `invalid_when_${op}` }
    }
    const items: A2UIWhenExpr[] = []
    for (const item of raw[op]) {
      const v = validateWhenExpr(item, depth + 1)
      if (!v.ok) return v
      items.push(v.expr)
    }
    return { ok: true, expr: op === "all" ? { all: items } : { any: items } }
  }

  if (typeof raw.path !== "string" || !isValidPointer(raw.path)) return { ok: false, error: "invalid_when_path" }
  const allowedPredKeys = new Set(["path", "eq", "neq", "in", "gt", "gte", "lt", "lte", "truthy", "falsy"])
  for (const k of keys) {
    if (!allowedPredKeys.has(k)) return { ok: false, error: `invalid_when_operator:${k}` }
  }
  if ("eq" in raw && !isPrimitive(raw.eq)) return { ok: false, error: "invalid_when_eq" }
  if ("neq" in raw && !isPrimitive(raw.neq)) return { ok: false, error: "invalid_when_neq" }
  if ("in" in raw && (!Array.isArray(raw.in) || !raw.in.every(isPrimitive))) return { ok: false, error: "invalid_when_in" }
  for (const numKey of ["gt", "gte", "lt", "lte"] as const) {
    if (numKey in raw && (typeof raw[numKey] !== "number" || !Number.isFinite(raw[numKey]))) {
      return { ok: false, error: `invalid_when_${numKey}` }
    }
  }
  if ("truthy" in raw && typeof raw.truthy !== "boolean") return { ok: false, error: "invalid_when_truthy" }
  if ("falsy" in raw && typeof raw.falsy !== "boolean") return { ok: false, error: "invalid_when_falsy" }
  return { ok: true, expr: raw as unknown as A2UIWhenPredicate }
}

/** Validate a declarative `@each` directive (`{ path, as, keyField? }`). */
export function validateEachDirective(raw: unknown): { ok: true; each: A2UIEachDirective } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: "invalid_each_directive" }
  if (typeof raw.path !== "string" || !isValidPointer(raw.path)) return { ok: false, error: "invalid_each_path" }
  if (typeof raw.as !== "string" || !IDENT_RE.test(raw.as) || DANGEROUS_IDENT.has(raw.as)) {
    return { ok: false, error: "invalid_each_alias" }
  }
  if (raw.keyField !== undefined && (typeof raw.keyField !== "string" || !IDENT_RE.test(raw.keyField) || DANGEROUS_IDENT.has(raw.keyField))) {
    return { ok: false, error: "invalid_each_key_field" }
  }
  return {
    ok: true,
    each: {
      path: raw.path,
      as: raw.as,
      ...(typeof raw.keyField === "string" ? { keyField: raw.keyField } : {}),
    },
  }
}

/** Validate a single component against `companion_catalog_2_0` (strict zero-prop semantic defaults). */
export function validateA2UIComponentV2(raw: unknown): { ok: true; component: A2UIComponent } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: "invalid_component" }
  if (containsHtmlOrScript(raw)) return { ok: false, error: "html_not_allowed" }
  const c = raw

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
    if (!isPlainRecord(c.action)) return { ok: false, error: "invalid_component_action" }
    if (typeof c.action.name !== "string" || !V2_ACTION_NAME_RE.test(c.action.name)) return { ok: false, error: "invalid_action_name" }
    if (c.action.context !== undefined && !isPlainRecord(c.action.context)) return { ok: false, error: "invalid_action_context" }
  }
  if (c.options !== undefined) {
    if (!Array.isArray(c.options) || !c.options.every((o) => isPlainRecord(o) && typeof o.value === "string" && typeof o.label === "string")) {
      return { ok: false, error: "invalid_component_options" }
    }
  }
  const inputErr = validateInputPathBindings(rawType, c)
  if (inputErr) return { ok: false, error: inputErr }

  if (c["@when"] !== undefined) {
    const w = validateWhenExpr(c["@when"])
    if (!w.ok) return w
  }
  if (c["@each"] !== undefined) {
    const e = validateEachDirective(c["@each"])
    if (!e.ok) return e
  }

  if (rawType === "Button" && c.variant !== undefined && (typeof c.variant !== "string" || !BUTTON_VARIANT_SET.has(c.variant))) {
    return { ok: false, error: `invalid_button_variant:${String(c.variant)}` }
  }
  if (rawType === "Text" && c.variant !== undefined && (typeof c.variant !== "string" || !TEXT_VARIANT_SET.has(c.variant))) {
    return { ok: false, error: `invalid_text_variant:${String(c.variant)}` }
  }
  if (rawType === "Grid") {
    if (c.columns !== undefined && c.columns !== 1 && c.columns !== 2 && c.columns !== 3) return { ok: false, error: "invalid_grid_columns" }
    if (c.gap !== undefined && c.gap !== "sm" && c.gap !== "md") return { ok: false, error: "invalid_grid_gap" }
  } else if (rawType === "Metric") {
    if (!isStringOrBinding(c.label)) return { ok: false, error: "metric_label_required" }
    if (!isScalarOrBinding(c.value)) return { ok: false, error: "metric_value_required" }
    if (c.delta !== undefined && !isStringOrBinding(c.delta)) return { ok: false, error: "invalid_metric_delta" }
    if (c.sublabel !== undefined && !isStringOrBinding(c.sublabel)) return { ok: false, error: "invalid_metric_sublabel" }
    if (c.variant !== undefined && (typeof c.variant !== "string" || !METRIC_VARIANT_SET.has(c.variant))) return { ok: false, error: "invalid_metric_variant" }
    if (c.rows !== undefined) {
      if (!Array.isArray(c.rows) || !c.rows.every((r) => isPlainRecord(r) && typeof r.label === "string" && isScalarOrBinding(r.value))) {
        return { ok: false, error: "invalid_metric_rows" }
      }
    }
  } else if (rawType === "Callout") {
    if (!isStringOrBinding(c.text)) return { ok: false, error: "callout_text_required" }
    if (c.title !== undefined && !isStringOrBinding(c.title)) return { ok: false, error: "invalid_callout_title" }
    if (c.icon !== undefined && (typeof c.icon !== "string" || !ICON_SET.has(c.icon))) return { ok: false, error: "invalid_callout_icon" }
  } else if (rawType === "Disclosure") {
    if (!isStringOrBinding(c.label)) return { ok: false, error: "disclosure_label_required" }
    if (c.openPath !== undefined && (typeof c.openPath !== "string" || !isUiPointer(c.openPath))) return { ok: false, error: "disclosure_open_path_must_be_ui" }
    if (c.defaultOpen !== undefined && typeof c.defaultOpen !== "boolean") return { ok: false, error: "invalid_disclosure_default_open" }
  } else if (rawType === "DataTable") {
    if (!Array.isArray(c.columns) || c.columns.length === 0) return { ok: false, error: "datatable_columns_required" }
    for (const col of c.columns) {
      if (!isPlainRecord(col) || typeof col.key !== "string" || !col.key.trim() || typeof col.label !== "string") {
        return { ok: false, error: "invalid_datatable_column" }
      }
      if (col.align !== undefined && col.align !== "left" && col.align !== "right") return { ok: false, error: "invalid_datatable_align" }
    }
    if (Array.isArray(c.rows)) {
      if (!c.rows.every(isPlainRecord)) return { ok: false, error: "invalid_datatable_rows" }
    } else if (!(isPathBinding(c.rows) && isValidPointer(c.rows["@path"]))) {
      return { ok: false, error: "datatable_rows_required" }
    }
    if (c.selectionPath !== undefined && (typeof c.selectionPath !== "string" || !isUiPointer(c.selectionPath))) return { ok: false, error: "datatable_selection_path_must_be_ui" }
    if (c.sortPath !== undefined && (typeof c.sortPath !== "string" || !isUiPointer(c.sortPath))) return { ok: false, error: "datatable_sort_path_must_be_ui" }
  } else if (rawType === "Tabs") {
    if (!Array.isArray(c.tabs) || c.tabs.length === 0) return { ok: false, error: "tabs_required" }
    for (const tab of c.tabs) {
      if (!isPlainRecord(tab) || typeof tab.id !== "string" || !tab.id.trim() || typeof tab.label !== "string") return { ok: false, error: "invalid_tab_item" }
      if (tab.count !== undefined && !isScalarOrBinding(tab.count)) return { ok: false, error: "invalid_tab_count" }
    }
    if (c.activePath !== undefined && (typeof c.activePath !== "string" || !isUiPointer(c.activePath))) return { ok: false, error: "tabs_active_path_must_be_ui" }
  }

  const normalized = { ...c, id, component: rawType } as unknown as A2UIComponent
  delete (normalized as unknown as Record<string, unknown>).type
  return { ok: true, component: normalized }
}

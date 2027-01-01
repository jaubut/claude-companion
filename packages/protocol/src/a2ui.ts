// Pure, dependency-free A2UI v1.0 / v2.0 Phase 1 (`companion_catalog_2_0`) protocol types,
// RFC 6901 JSON Pointer helpers, declarative `@when`/`@each` evaluators, and `/ui/*` local-state
// preservation across progressive server streams. Safe for both browser and server runtimes.

export const A2UI_PROTOCOL_VERSION = "1.0" as const
export const A2UI_BASIC_CATALOG_1_0 = "basic_catalog_1_0" as const
export const A2UI_COMPANION_CATALOG_2_0 = "companion_catalog_2_0" as const

export const A2UI_V1_COMPONENTS = [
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

export const A2UI_V2_PHASE1_COMPONENTS = [
  "Grid",
  "Metric",
  "Callout",
  "Disclosure",
  "DataTable",
  "Tabs",
] as const

export const A2UI_CATALOG_2_0_COMPONENTS = [
  ...A2UI_V1_COMPONENTS,
  ...A2UI_V2_PHASE1_COMPONENTS,
] as const

export type A2UIV1ComponentType = (typeof A2UI_V1_COMPONENTS)[number]
export type A2UIV2ComponentType = (typeof A2UI_V2_PHASE1_COMPONENTS)[number]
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

export type A2UIPrimitive = string | number | boolean | null

export interface A2UIPathBinding {
  "@path": string
}

export interface A2UIActionSpec {
  name: string
  context?: Record<string, unknown>
}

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

export interface A2UIWireComponent {
  id: string
  component: A2UICatalog2ComponentType
  children?: string[]
  text?: string | A2UIPathBinding
  label?: string | A2UIPathBinding
  variant?: string
  tone?: string
  value?: unknown
  checked?: boolean | A2UIPathBinding
  options?: Array<{ value: string; label: string }>
  multiple?: boolean
  action?: A2UIActionSpec
  disabled?: boolean | A2UIPathBinding
  placeholder?: string
  [prop: string]: unknown
}

export type A2UIWireMessage =
  | {
      version: "1.0"
      createSurface: {
        surfaceId: string
        catalogId: string
        components: A2UIWireComponent[]
        dataModel: Record<string, unknown>
      }
    }
  | {
      version: "1.0"
      updateDataModel: {
        surfaceId: string
        path: string
        value: unknown
      }
    }
  | {
      version: "1.0"
      updateComponents: {
        surfaceId: string
        catalogId?: string
        components: A2UIWireComponent[]
      }
    }

export interface A2UISurfaceState {
  surfaceId: string
  catalogId: string
  components: A2UIWireComponent[]
  dataModel: Record<string, unknown>
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])

export function parsePointer(path: string): string[] | null {
  if (typeof path !== "string") return null
  if (path === "") return []
  if (!path.startsWith("/")) return null
  const tokens = path.slice(1).split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"))
  if (tokens.some((t) => !t || DANGEROUS_KEYS.has(t))) return null
  return tokens
}

export function isValidPointer(path: string): boolean {
  return parsePointer(path) !== null
}

export function isUiPointer(path: string): boolean {
  return path === "/ui" || (path.startsWith("/ui/") && isValidPointer(path))
}

export function getPointer(root: unknown, path: string): unknown {
  const tokens = parsePointer(path)
  if (!tokens) return undefined
  let cur: unknown = root
  for (const token of tokens) {
    if (!cur || typeof cur !== "object") return undefined
    if (Array.isArray(cur)) {
      const idx = /^\d+$/.test(token) ? Number(token) : -1
      cur = idx >= 0 && idx < cur.length ? cur[idx] : undefined
    } else {
      cur = (cur as Record<string, unknown>)[token]
    }
  }
  return cur
}

export function setPointer(root: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const tokens = parsePointer(path)
  if (!tokens) throw new Error(`Invalid JSON pointer: ${path}`)
  const clone = structuredClone(root)
  if (tokens.length === 0) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Root updateDataModel requires an object")
    return structuredClone(value as Record<string, unknown>)
  }
  let cur: Record<string, unknown> | unknown[] = clone
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i]!
    if (Array.isArray(cur)) {
      const idx = /^\d+$/.test(token) ? Number(token) : -1
      if (idx < 0 || idx >= cur.length || !cur[idx] || typeof cur[idx] !== "object") {
        throw new Error(`Invalid array index in JSON pointer: ${path}`)
      }
      cur = cur[idx] as Record<string, unknown> | unknown[]
    } else {
      const next = cur[token]
      if (!next || typeof next !== "object") cur[token] = {}
      cur = cur[token] as Record<string, unknown> | unknown[]
    }
  }
  const last = tokens[tokens.length - 1]!
  if (Array.isArray(cur)) {
    if (last === "-") cur.push(structuredClone(value))
    else {
      const idx = /^\d+$/.test(last) ? Number(last) : -1
      if (idx < 0 || idx > cur.length) throw new Error(`Invalid array index in JSON pointer: ${path}`)
      cur[idx] = structuredClone(value)
    }
  } else {
    cur[last] = structuredClone(value)
  }
  return clone
}

export function isPathBinding(val: unknown): val is A2UIPathBinding {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false
  const keys = Object.keys(val)
  return keys.length === 1 && keys[0] === "@path" && typeof (val as Record<string, unknown>)["@path"] === "string"
}

export function resolveContextBindings(
  context: Record<string, unknown> | undefined,
  dataModel: Record<string, unknown>,
): Record<string, unknown> {
  if (!context || typeof context !== "object" || Array.isArray(context)) return {}
  const resolved: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(context)) {
    resolved[k] = isPathBinding(v) ? getPointer(dataModel, v["@path"]) : v
  }
  return resolved
}

export function evaluateWhen(expr: A2UIWhenExpr, dataModel: Record<string, unknown>, depth = 0): boolean {
  if (depth > 8) return false
  if (isPathBinding(expr)) return Boolean(getPointer(dataModel, expr["@path"]))
  if ("not" in expr) return !evaluateWhen(expr.not, dataModel, depth + 1)
  if ("all" in expr) return expr.all.every((e) => evaluateWhen(e, dataModel, depth + 1))
  if ("any" in expr) return expr.any.some((e) => evaluateWhen(e, dataModel, depth + 1))

  const val = getPointer(dataModel, expr.path)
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

export function resolveEachItems(
  each: A2UIEachDirective,
  dataModel: Record<string, unknown>,
): Array<{ key: string; index: number; item: unknown; scopedModel: Record<string, unknown> }> {
  const arr = getPointer(dataModel, each.path)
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

function seedMissingUiKeys(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(existing)
  for (const [k, v] of Object.entries(incoming)) {
    if (DANGEROUS_KEYS.has(k)) continue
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
      return existingUi ? structuredClone(currentModel) : setPointer(currentModel, patchPath, patchValue)
    }
    const currentVal = getPointer(currentModel, patchPath)
    if (currentVal !== undefined) return structuredClone(currentModel)
    return setPointer(currentModel, patchPath, patchValue)
  }

  return setPointer(currentModel, patchPath, patchValue)
}

export function applyA2UIMessagesPreservingUi(
  prev: A2UISurfaceState | null,
  messages: readonly A2UIWireMessage[],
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

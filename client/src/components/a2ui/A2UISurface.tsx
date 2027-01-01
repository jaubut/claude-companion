import type { ReactNode } from "react"
import {
  type A2UIActionSpec,
  type A2UIDataTableColumn,
  type A2UIEachDirective,
  type A2UIMetricRow,
  type A2UISurfaceState,
  type A2UITabSpec,
  type A2UIWhenExpr,
  type A2UIWireComponent,
  evaluateWhen,
  getPointer,
  isPathBinding,
  isValidPointer,
  resolveContextBindings,
  resolveEachItems,
} from "../../../../packages/protocol/src/a2ui"

// Pure zero-useEffect React renderer for `basic_catalog_1_0` + `companion_catalog_2_0`.
// Styled 1:1 to OpenAI ChatGPT Intelligent UI tokens (`design.md`).

export interface A2UISurfaceProps {
  surface: A2UISurfaceState
  onUiChange: (path: string, value: unknown) => void
  onAction?: (action: A2UIActionSpec, resolvedContext: Record<string, unknown>) => void
}

function resolveValue(raw: unknown, model: Record<string, unknown>): unknown {
  if (isPathBinding(raw)) return getPointer(model, raw["@path"])
  return raw
}

function resolveText(raw: unknown, model: Record<string, unknown>): string {
  const val = resolveValue(raw, model)
  if (val === undefined || val === null) return ""
  return String(val)
}

function iconChar(icon: unknown): string {
  if (icon === "check") return "✓"
  if (icon === "warn" || icon === "alert") return "!"
  if (icon === "lock") return "•"
  return "i"
}

export function A2UISurface({ surface, onUiChange, onAction }: A2UISurfaceProps) {
  const byId = new Map<string, A2UIWireComponent>()
  for (const c of surface.components) byId.set(c.id, c)
  const root = surface.components[0]
  if (!root) return null

  const triggerAction = (action: A2UIActionSpec | undefined, model: Record<string, unknown>) => {
    if (!action || !onAction) return
    onAction(action, resolveContextBindings(action.context, model))
  }

  const renderNode = (
    id: string,
    model: Record<string, unknown>,
    ancestors: ReadonlySet<string>,
    keyPrefix = "",
  ): ReactNode => {
    if (ancestors.has(id)) return null
    const comp = byId.get(id)
    if (!comp) return null

    if (comp["@when"] && !evaluateWhen(comp["@when"] as A2UIWhenExpr, model)) {
      return null
    }

    const nextAncestors = new Set(ancestors)
    nextAncestors.add(id)

    if (comp["@each"]) {
      const items = resolveEachItems(comp["@each"] as A2UIEachDirective, model)
      return items.map((entry) =>
        renderSingle(comp, entry.scopedModel, nextAncestors, `${keyPrefix}${comp.id}:${entry.key}`),
      )
    }

    return renderSingle(comp, model, nextAncestors, `${keyPrefix}${comp.id}`)
  }

  const renderChildren = (
    ids: string[] | undefined,
    model: Record<string, unknown>,
    ancestors: ReadonlySet<string>,
    keyPrefix: string,
  ): ReactNode => (ids ?? []).map((cid) => renderNode(cid, model, ancestors, keyPrefix))

  const renderSingle = (
    comp: A2UIWireComponent,
    model: Record<string, unknown>,
    ancestors: ReadonlySet<string>,
    reactKey: string,
  ): ReactNode => {
    const kids = renderChildren(comp.children, model, ancestors, `${reactKey}:`)

    switch (comp.component) {
      case "Card":
        return (
          <div key={reactKey} className="oai-card" data-a2ui-id={comp.id}>
            {kids}
          </div>
        )

      case "Column":
        return (
          <div key={reactKey} className="oai-col" data-a2ui-id={comp.id}>
            {kids}
          </div>
        )

      case "Row": {
        const isActions = comp.id.includes("action")
        return (
          <div
            key={reactKey}
            className={`oai-row${isActions ? " oai-actions-row" : ""}`}
            data-a2ui-id={comp.id}
          >
            {kids}
          </div>
        )
      }

      case "Divider":
        return <hr key={reactKey} className="oai-divider" />

      case "Text": {
        const variant = typeof comp.variant === "string" ? comp.variant : "body"
        const tone = typeof comp.tone === "string" && comp.tone !== "neutral" ? ` oai-tone--${comp.tone}` : ""
        return (
          <p key={reactKey} className={`oai-text--${variant}${tone}`}>
            {resolveText(comp.text, model)}
          </p>
        )
      }

      case "Badge": {
        const tone = typeof comp.tone === "string" && comp.tone !== "neutral" ? ` oai-badge--${comp.tone}` : ""
        return (
          <span key={reactKey} className={`oai-badge oai-tnum${tone}`}>
            {resolveText(comp.text, model)}
          </span>
        )
      }

      case "Button": {
        const variant = typeof comp.variant === "string" ? comp.variant : "secondary"
        const disabled = Boolean(resolveValue(comp.disabled, model))
        const cls =
          variant === "primary"
            ? "oai-btn oai-btn--primary oai-tnum"
            : variant === "ghost"
              ? "oai-btn oai-btn--ghost oai-tnum"
              : variant === "danger"
                ? "oai-btn oai-btn--danger oai-tnum"
                : "oai-btn oai-tnum"
        return (
          <button
            key={reactKey}
            type="button"
            className={cls}
            disabled={disabled}
            onClick={() => triggerAction(comp.action, model)}
          >
            {resolveText(comp.label, model)}
          </button>
        )
      }

      case "CheckBox": {
        const checked = Boolean(resolveValue(comp.checked, model))
        const rawPath = isPathBinding(comp.checked) ? comp.checked["@path"] : null
        const path = rawPath && rawPath.length > 0 && isValidPointer(rawPath) ? rawPath : null
        return (
          <label key={reactKey} className="oai-checkbox-row">
            <input
              type="checkbox"
              className="oai-chk"
              checked={checked}
              disabled={Boolean(resolveValue(comp.disabled, model))}
              onChange={(e) => {
                if (path) onUiChange(path, e.target.checked)
              }}
            />
            <span>{resolveText(comp.label, model)}</span>
          </label>
        )
      }

      case "ChoicePicker": {
        const options = Array.isArray(comp.options)
          ? comp.options.filter(
              (o): o is { value: string; label: string } =>
                Boolean(o) && typeof o === "object" && typeof o.value === "string" && typeof o.label === "string",
            )
          : []
        const val = resolveValue(comp.value, model)
        const selected = Array.isArray(val) ? val.map(String) : typeof val === "string" ? [val] : []
        const rawPath = isPathBinding(comp.value) ? comp.value["@path"] : null
        const path = rawPath && rawPath.length > 0 && isValidPointer(rawPath) ? rawPath : null
        return (
          <div key={reactKey} className="oai-row oai-row--start">
            {comp.label ? <span className="oai-text--caption">{resolveText(comp.label, model)}</span> : null}
            {options.map((opt) => {
              const on = selected.includes(opt.value)
              return (
                <button
                  key={opt.value}
                  type="button"
                  className={`oai-btn${on ? " oai-btn--primary" : ""}`}
                  onClick={() => {
                    if (!path) return
                    if (comp.multiple) {
                      const next = on ? selected.filter((v) => v !== opt.value) : [...selected, opt.value]
                      onUiChange(path, next)
                    } else {
                      onUiChange(path, opt.value)
                    }
                  }}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        )
      }

      case "TextField": {
        const rawPath = isPathBinding(comp.value) ? comp.value["@path"] : null
        const path = rawPath && rawPath.length > 0 && isValidPointer(rawPath) ? rawPath : null
        return (
          <label key={reactKey} className="oai-col" style={{ gap: 4 }}>
            {comp.label ? <span className="oai-text--caption">{resolveText(comp.label, model)}</span> : null}
            <input
              type="text"
              className="oai-input"
              placeholder={typeof comp.placeholder === "string" ? comp.placeholder : ""}
              value={resolveText(comp.value, model)}
              disabled={Boolean(resolveValue(comp.disabled, model))}
              onChange={(e) => {
                if (path) onUiChange(path, e.target.value)
              }}
            />
          </label>
        )
      }

      case "Grid": {
        const cols = comp.columns === 1 || comp.columns === 2 || comp.columns === 3 ? comp.columns : 2
        const gapCls = comp.gap === "sm" ? " oai-grid--sm" : ""
        return (
          <div key={reactKey} className={`oai-grid oai-grid--cols-${cols}${gapCls}`} data-a2ui-id={comp.id}>
            {kids}
          </div>
        )
      }

      case "Metric": {
        const variant = comp.variant === "tile" ? "tile" : "inline"
        const tone = typeof comp.tone === "string" ? comp.tone : "neutral"
        const rows = Array.isArray(comp.rows) ? (comp.rows as A2UIMetricRow[]) : []
        const deltaText = comp.delta !== undefined ? resolveText(comp.delta, model) : ""
        const subText = comp.sublabel !== undefined ? resolveText(comp.sublabel, model) : ""
        return (
          <div
            key={reactKey}
            className={`oai-metric oai-metric--${variant} oai-tnum`}
            data-a2ui-id={comp.id}
          >
            <div className="oai-metric-head">
              <span className="oai-metric-lbl">{resolveText(comp.label, model)}</span>
              {deltaText ? (
                <span className={`oai-badge${tone !== "neutral" ? ` oai-badge--${tone}` : ""}`}>
                  {deltaText}
                </span>
              ) : null}
            </div>
            <div className="oai-metric-val">{resolveText(comp.value, model)}</div>
            {subText ? <div className="oai-metric-sub">{subText}</div> : null}
            {rows.length > 0 ? (
              <div className="oai-kv-list">
                {rows.map((row) => (
                  <div key={row.label} className="oai-kv">
                    <span className="oai-kv-k">{row.label}</span>
                    <span className="oai-kv-v">{resolveText(row.value, model)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )
      }

      case "Callout": {
        const tone = typeof comp.tone === "string" ? comp.tone : "accent"
        const title = comp.title !== undefined ? resolveText(comp.title, model) : ""
        return (
          <div key={reactKey} className={`oai-callout oai-callout--${tone}`} data-a2ui-id={comp.id}>
            <span className="oai-callout-ic" aria-hidden="true">{iconChar(comp.icon)}</span>
            <div>
              {title ? <strong className="oai-callout-title">{title}:</strong> : null}
              <span>{resolveText(comp.text, model)}</span>
            </div>
          </div>
        )
      }

      case "Disclosure": {
        const openPath = typeof comp.openPath === "string" ? comp.openPath : `/ui/disc_${comp.id}`
        const current = getPointer(model, openPath)
        const isOpen = typeof current === "boolean" ? current : Boolean(comp.defaultOpen)
        return (
          <div key={reactKey} className="oai-disclosure" data-open={String(isOpen)} data-a2ui-id={comp.id}>
            <button
              type="button"
              className="oai-disclosure-btn"
              aria-expanded={isOpen}
              onClick={() => onUiChange(openPath, !isOpen)}
            >
              <span>{resolveText(comp.label, model)}</span>
              <span className="oai-disclosure-chev" aria-hidden="true">▾</span>
            </button>
            {isOpen ? <div className="oai-disclosure-body">{kids}</div> : null}
          </div>
        )
      }

      case "Tabs": {
        const tabs = Array.isArray(comp.tabs) ? (comp.tabs as A2UITabSpec[]) : []
        const activePath = typeof comp.activePath === "string" ? comp.activePath : `/ui/tabs_${comp.id}`
        const current = getPointer(model, activePath)
        const activeId = typeof current === "string" ? current : (typeof comp.defaultTab === "string" ? comp.defaultTab : tabs[0]?.id ?? "")
        return (
          <div key={reactKey} className="oai-tabs" role="tablist" data-a2ui-id={comp.id}>
            {tabs.map((tab) => {
              const countVal = tab.count !== undefined ? resolveText(tab.count, model) : ""
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  className="oai-tab"
                  aria-selected={tab.id === activeId}
                  onClick={() => onUiChange(activePath, tab.id)}
                >
                  <span>{tab.label}</span>
                  {countVal ? <span className="oai-tab-count oai-tnum">({countVal})</span> : null}
                </button>
              )
            })}
          </div>
        )
      }

      case "DataTable":
        return renderDataTable(comp, model, reactKey, onUiChange)

      default:
        return null
    }
  }

  return <>{renderNode(root.id, surface.dataModel, new Set())}</>
}

function renderDataTable(
  comp: A2UIWireComponent,
  model: Record<string, unknown>,
  reactKey: string,
  onUiChange: (path: string, value: unknown) => void,
): ReactNode {
  const columns = Array.isArray(comp.columns)
    ? (comp.columns as unknown[]).filter(
        (c): c is A2UIDataTableColumn =>
          Boolean(c) && typeof c === "object" && !Array.isArray(c) && typeof (c as Record<string, unknown>).key === "string" && typeof (c as Record<string, unknown>).label === "string",
      )
    : []
  const rawRows = resolveValue(comp.rows, model)
  const baseRows = Array.isArray(rawRows)
    ? rawRows.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object" && !Array.isArray(r))
    : []
  const rowKey = typeof comp.rowKey === "string" ? comp.rowKey : "id"
  const selectable = comp.selectable === true
  const sortable = comp.sortable === true
  const selectionPath = typeof comp.selectionPath === "string" ? comp.selectionPath : `/ui/sel_${comp.id}`
  const sortPath = typeof comp.sortPath === "string" ? comp.sortPath : `/ui/sort_${comp.id}`
  const compact = comp.density === "compact"

  const rawSel = getPointer(model, selectionPath)
  const selectedIds = new Set<string>(Array.isArray(rawSel) ? rawSel.map(String) : [])
  const rawSort = getPointer(model, sortPath) as { key?: string; dir?: "asc" | "desc" } | undefined

  const rows =
    sortable && rawSort?.key
      ? [...baseRows].sort((a, b) => {
          const av = a[rawSort.key!]
          const bv = b[rawSort.key!]
          const cmp =
            typeof av === "number" && typeof bv === "number"
              ? av - bv
              : String(av ?? "").localeCompare(String(bv ?? ""))
          return rawSort.dir === "desc" ? -cmp : cmp
        })
      : baseRows

  if (rows.length === 0) {
    return (
      <p key={reactKey} className="oai-text--caption">
        {typeof comp.emptyText === "string" ? comp.emptyText : "No rows"}
      </p>
    )
  }

  const visibleKeys = rows.map((r, i) => String(r[rowKey] ?? i))
  const selectedVisible = visibleKeys.filter((k) => selectedIds.has(k)).length
  const allChecked = visibleKeys.length > 0 && selectedVisible === visibleKeys.length
  const indeterminate = selectedVisible > 0 && selectedVisible < visibleKeys.length

  const toggleRow = (key: string) => {
    const next = new Set(selectedIds)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    onUiChange(selectionPath, [...next])
  }

  const toggleAllVisible = () => {
    const next = new Set(selectedIds)
    if (allChecked) {
      for (const k of visibleKeys) next.delete(k)
    } else {
      for (const k of visibleKeys) next.add(k)
    }
    onUiChange(selectionPath, [...next])
  }

  const toggleSort = (colKey: string) => {
    if (!sortable) return
    const nextDir: "asc" | "desc" = rawSort?.key === colKey && rawSort.dir === "asc" ? "desc" : "asc"
    onUiChange(sortPath, { key: colKey, dir: nextDir })
  }

  const firstCol = columns[0]
  const secondCol = columns[1]
  const lastCol = columns[columns.length - 1]

  return (
    <div key={reactKey} className="oai-table-scroll" data-a2ui-id={comp.id}>
      <table className={`oai-table oai-table-desktop${compact ? " oai-table--compact" : ""}`}>
        <thead>
          <tr>
            {selectable ? (
              <th className="oai-chk-cell">
                <label className="oai-chk-hit" aria-label="Toggle all visible rows">
                  <input
                    type="checkbox"
                    className="oai-chk"
                    checked={allChecked}
                    ref={(el) => {
                      if (el) el.indeterminate = indeterminate
                    }}
                    onChange={toggleAllVisible}
                  />
                </label>
              </th>
            ) : null}
            {columns.map((col) => (
              <th key={col.key} className={col.align === "right" ? "oai-align-right" : undefined}>
                {sortable ? (
                  <button type="button" className="oai-th-btn" onClick={() => toggleSort(col.key)}>
                    <span>{col.label}</span>
                    {rawSort && rawSort.key === col.key ? <span>{rawSort.dir === "asc" ? "↑" : "↓"}</span> : null}
                  </button>
                ) : (
                  col.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => {
            const key = String(row[rowKey] ?? idx)
            const checked = !selectable || selectedIds.has(key)
            return (
              <tr key={key} className={checked ? undefined : "oai-row-dim"}>
                {selectable ? (
                  <td className="oai-chk-cell">
                    <label className="oai-chk-hit">
                      <input
                        type="checkbox"
                        className="oai-chk"
                        checked={checked}
                        onChange={() => toggleRow(key)}
                      />
                    </label>
                  </td>
                ) : null}
                {columns.map((col) => {
                  const cls = [
                    col.align === "right" ? "oai-align-right" : "",
                    col.mono ? "oai-mono" : "",
                    col.tabular || col.align === "right" ? "oai-tnum" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")
                  return (
                    <td key={col.key} className={cls || undefined}>
                      {String(row[col.key] ?? "")}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>

      <div className="oai-mobile-list">
        {rows.map((row, idx) => {
          const key = String(row[rowKey] ?? idx)
          const checked = !selectable || selectedIds.has(key)
          return (
            <div
              key={key}
              className={`oai-m-row${selectable ? "" : " oai-m-row--plain"}${checked ? "" : " oai-row-dim"}`}
            >
              {selectable ? (
                <label className="oai-chk-hit">
                  <input
                    type="checkbox"
                    className="oai-chk"
                    checked={checked}
                    onChange={() => toggleRow(key)}
                  />
                </label>
              ) : null}
              <div className="oai-m-main">
                <span className={firstCol?.mono ? "oai-mono" : undefined}>
                  {firstCol ? String(row[firstCol.key] ?? "") : key}
                </span>
                {secondCol ? (
                  <span className="oai-m-sub">
                    {String(row[secondCol.key] ?? "")}
                    {columns.length > 3 ? ` · ${String(row[columns[2]!.key] ?? "")}` : ""}
                  </span>
                ) : null}
              </div>
              {lastCol && lastCol !== firstCol ? (
                <span className="oai-m-amt oai-tnum">{String(row[lastCol.key] ?? "")}</span>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

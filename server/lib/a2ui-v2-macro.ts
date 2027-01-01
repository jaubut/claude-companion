import { randomUUID } from "node:crypto"
import { containsHtmlOrScript, createSurfaceTurn } from "./a2ui"
import { compileJsxToA2UI } from "./a2ui-jsx-compiler"
import { checkComponentActionsGuard, checkDataModelGuard, checkSurfaceWriteGuard } from "./a2ui-pr-state"
import type { A2UIRouteDeps, MacroOutcome } from "./a2ui-macros"

// `POST /hooks/brain/ui` `macro: "jsx"` handler: compiles strict JSX into a validated
// `companion_catalog_2_0` surface while preserving `pr-*` / `outbound-*` readonly guards.

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): MacroOutcome => ({
  status,
  body: { ok: false, error, ...extra },
})

export function executeA2UIJsxMacro(
  body: Record<string, unknown>,
  deps: A2UIRouteDeps = {},
): MacroOutcome {
  const jsx = typeof body.jsx === "string" ? body.jsx : ""
  if (!jsx.trim()) return fail(400, "jsx_required")

  const rawSurfaceId = typeof body.surfaceId === "string" && body.surfaceId.trim()
    ? body.surfaceId.trim()
    : `jsx-${randomUUID().slice(0, 8)}`
  const preGuard = checkSurfaceWriteGuard(rawSurfaceId, deps.engine)
  if (preGuard) return fail(403, preGuard)

  let dataModel: Record<string, unknown> = {}
  if (body.dataModel !== undefined) {
    if (typeof body.dataModel === "string") {
      try {
        const parsed = JSON.parse(body.dataModel) as unknown
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(400, "invalid_data_model")
        dataModel = parsed as Record<string, unknown>
      } catch {
        return fail(400, "bad_data_model_json")
      }
    } else if (body.dataModel && typeof body.dataModel === "object" && !Array.isArray(body.dataModel)) {
      dataModel = body.dataModel as Record<string, unknown>
    } else {
      return fail(400, "invalid_data_model")
    }
  }

  const compiled = compileJsxToA2UI(jsx, {
    surfaceId: rawSurfaceId,
    ...(typeof body.catalogId === "string" && body.catalogId.trim() ? { catalogId: body.catalogId.trim() } : {}),
    dataModel,
  })
  if (!compiled.ok) {
    return fail(400, compiled.diagnostics[0]?.code ?? "jsx_compile_error", { diagnostics: compiled.diagnostics })
  }

  const actGuard = checkComponentActionsGuard(compiled.components)
  if (actGuard) return fail(403, actGuard)
  const modelGuard = checkDataModelGuard(compiled.dataModel)
  if (modelGuard) return fail(403, modelGuard)

  const summary = typeof body.text === "string" && body.text.trim()
    ? body.text.trim()
    : `A2UI v2 surface [${compiled.surfaceId}]`
  if (containsHtmlOrScript(summary)) return fail(400, "html_not_allowed")

  const turn = createSurfaceTurn(
    { surfaceId: compiled.surfaceId, text: summary, messages: compiled.messages },
    deps.engine,
  )
  return {
    status: 200,
    body: {
      ok: true,
      macro: "jsx",
      turnId: turn.id,
      surfaceId: compiled.surfaceId,
      catalogId: compiled.catalogId,
      turn,
    },
  }
}

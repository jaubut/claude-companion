import { randomUUID } from "node:crypto"
import {
  type A2UICreateSurfaceMessage,
  type A2UIMessage,
  SURFACE_ID_RE,
  containsHtmlOrScript,
  createSurfaceTurn,
  getSurfaceDataModel,
  setJsonPointer,
  updateSurfaceComponents,
  updateSurfaceData,
  validateA2UIMessage,
  validateA2UIMessages,
} from "./a2ui"
import { isSupportedCatalogId } from "./a2ui-catalog-v2"
import { compileJsxToA2UI } from "./a2ui-jsx-compiler"
import { checkComponentActionsGuard, checkDataModelGuard, checkSurfaceWriteGuard } from "./a2ui-pr-state"
import type { A2UIRouteDeps, MacroOutcome } from "./a2ui-macros"
import { type Turn, findA2UITurn } from "./orchestrator-chat"

// `POST /hooks/brain/ui` `macro: "custom"` & `macro: "jsx"` handlers: enforce catalog
// consistency across message batches, revalidate folded/compiled envelopes, and uphold
// `pr-*` / `outbound-*` readonly guards.

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): MacroOutcome => ({
  status,
  body: { ok: false, error, ...extra },
})

function peekTargetSurfaceId(rawPayload: unknown): string | null {
  const first = Array.isArray(rawPayload) ? rawPayload[0] : rawPayload
  if (!first || typeof first !== "object" || Array.isArray(first)) return null
  const m = first as Record<string, unknown>
  if ("createSurface" in m) return null
  const env = (m.updateComponents ?? m.updateDataModel) as Record<string, unknown> | undefined
  const sid = env && typeof env === "object" && !Array.isArray(env) && typeof env.surfaceId === "string" ? env.surfaceId : ""
  return SURFACE_ID_RE.test(sid) ? sid : null
}

function existingSurfaceCatalog(surfaceId: string, deps: A2UIRouteDeps): string | undefined {
  const existing = (deps.engine?.findTurn ?? findA2UITurn)(surfaceId)
  if (existing?.card?.kind !== "a2ui") return undefined
  const createMsg = (existing.card.messages ?? []).find((m: A2UIMessage): m is A2UICreateSurfaceMessage => "createSurface" in m)
  return createMsg?.createSurface.catalogId
}

export function executeA2UICustomMacro(
  body: Record<string, unknown>,
  deps: A2UIRouteDeps = {},
): MacroOutcome {
  let rawPayload: unknown = body.json ?? body.messages ?? body.message
  if (typeof rawPayload === "string") {
    try {
      rawPayload = JSON.parse(rawPayload) as unknown
    } catch {
      return fail(400, "bad_custom_json")
    }
  }
  if (rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload) && Array.isArray((rawPayload as Record<string, unknown>).messages)) {
    rawPayload = (rawPayload as Record<string, unknown>).messages
  }

  const peekSid = peekTargetSurfaceId(rawPayload)
  const expectedCatalog = peekSid ? existingSurfaceCatalog(peekSid, deps) : undefined
  const validated = validateA2UIMessages(rawPayload, expectedCatalog)
  if (!validated.ok) return fail(400, validated.error)
  const { messages, surfaceId } = validated

  const preGuard = checkSurfaceWriteGuard(surfaceId, deps.engine)
  if (preGuard) return fail(403, preGuard)
  for (const msg of messages) {
    const comps = "createSurface" in msg ? msg.createSurface.components : "updateComponents" in msg ? msg.updateComponents.components : null
    if (comps) {
      const actGuard = checkComponentActionsGuard(comps)
      if (actGuard) return fail(403, actGuard)
    }
  }

  const first = messages[0]!
  if ("createSurface" in first) {
    const summary = typeof body.text === "string" && body.text.trim() ? body.text.trim() : `A2UI surface [${surfaceId}]`
    if (containsHtmlOrScript(summary)) return fail(400, "html_not_allowed")
    const foldedCreate: A2UICreateSurfaceMessage = structuredClone(first)
    const createCatalogId = foldedCreate.createSurface.catalogId
    for (const msg of messages.slice(1)) {
      if ("createSurface" in msg) return fail(400, "duplicate_create_surface")
      if ("updateDataModel" in msg) {
        try {
          foldedCreate.createSurface.dataModel = setJsonPointer(
            foldedCreate.createSurface.dataModel,
            msg.updateDataModel.path,
            msg.updateDataModel.value,
          )
        } catch {
          return fail(400, "invalid_json_pointer_target")
        }
      } else if ("updateComponents" in msg) {
        if (msg.updateComponents.catalogId && msg.updateComponents.catalogId !== createCatalogId) {
          return fail(400, "catalog_id_mismatch")
        }
        for (const comp of msg.updateComponents.components) {
          const idx = foldedCreate.createSurface.components.findIndex((c) => c.id === comp.id)
          if (idx >= 0) foldedCreate.createSurface.components[idx] = comp
          else foldedCreate.createSurface.components.push(comp)
        }
      }
    }
    const rechecked = validateA2UIMessage(foldedCreate, createCatalogId)
    if (!rechecked.ok) return fail(400, rechecked.error)
    const modelGuard = checkDataModelGuard(foldedCreate.createSurface.dataModel)
    if (modelGuard) return fail(403, modelGuard)
    const turn = createSurfaceTurn({ surfaceId, text: summary, messages: [rechecked.message] }, deps.engine)
    return { status: 200, body: { ok: true, macro: "custom", turnId: turn.id, surfaceId, turn } }
  }

  const existing = (deps.engine?.findTurn ?? findA2UITurn)(surfaceId)
  let simModel = existing?.card?.kind === "a2ui" ? getSurfaceDataModel(existing.card) : {}
  for (const msg of messages) {
    if ("updateDataModel" in msg) {
      try {
        simModel = setJsonPointer(simModel, msg.updateDataModel.path, msg.updateDataModel.value)
      } catch {
        return fail(400, "invalid_json_pointer_target")
      }
      const postGuard = checkDataModelGuard(simModel)
      if (postGuard) return fail(403, postGuard)
    }
  }
  let lastTurn: Turn | null = null
  for (const msg of messages) {
    if ("updateDataModel" in msg) {
      const u = updateSurfaceData(surfaceId, msg.updateDataModel.path, msg.updateDataModel.value, deps.engine)
      if (!u.ok) return fail(u.status, u.error)
      lastTurn = u.turn
    } else if ("updateComponents" in msg) {
      const u = updateSurfaceComponents(surfaceId, msg.updateComponents.components, deps.engine)
      if (!u.ok) return fail(u.status, u.error)
      lastTurn = u.turn
    }
  }
  return {
    status: 200,
    body: { ok: true, macro: "custom", turnId: lastTurn?.id ?? null, surfaceId, turn: lastTurn },
  }
}

export function executeA2UIJsxMacro(
  body: Record<string, unknown>,
  deps: A2UIRouteDeps = {},
): MacroOutcome {
  const jsx = typeof body.jsx === "string" ? body.jsx : ""
  if (!jsx.trim()) return fail(400, "jsx_required")

  const rawCatalogId = typeof body.catalogId === "string" && body.catalogId.trim() ? body.catalogId.trim() : undefined
  if (rawCatalogId !== undefined && !isSupportedCatalogId(rawCatalogId)) {
    return fail(400, `unsupported_catalog:${rawCatalogId}`)
  }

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
    ...(rawCatalogId ? { catalogId: rawCatalogId } : {}),
    dataModel,
  })
  if (!compiled.ok) {
    return fail(400, compiled.diagnostics[0]?.code ?? "jsx_compile_error", { diagnostics: compiled.diagnostics })
  }

  const envelopeCheck = validateA2UIMessage(compiled.messages[0], compiled.catalogId)
  if (!envelopeCheck.ok) return fail(400, envelopeCheck.error)

  const actGuard = checkComponentActionsGuard(compiled.components)
  if (actGuard) return fail(403, actGuard)
  const modelGuard = checkDataModelGuard(compiled.dataModel)
  if (modelGuard) return fail(403, modelGuard)

  const summary = typeof body.text === "string" && body.text.trim()
    ? body.text.trim()
    : `A2UI v2 surface [${compiled.surfaceId}]`
  if (containsHtmlOrScript(summary)) return fail(400, "html_not_allowed")

  const turn = createSurfaceTurn(
    { surfaceId: compiled.surfaceId, text: summary, messages: [envelopeCheck.message] },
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

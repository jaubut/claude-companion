import { existsSync } from "node:fs"
import { BOARD_ASSET_MAX_BYTES, BOARD_ASSET_MIMES, sniff } from "../lib/board-assets"
import {
  type CanvasEventLogStore,
  CanvasLaneMismatchError,
  CanvasMutationPayloadSchema,
  type ServerToClientMessage,
  getDefaultCanvasEventLogStore,
} from "../lib/canvas-event-log"
import {
  WS_LANES_PREFIX,
  laneWsClose,
  laneWsMessage,
  laneWsOpen,
  matchLaneWsPath,
  publishToLane,
} from "../lib/canvas-event-snapshot"
import { type CanvasMcpHandler, createCanvasMcpHandler } from "../lib/canvas-mcp"
import { isObject, jsonObject } from "../lib/json-body"

// Event-Sourced Canvas HTTP & WebSocket Sync Routes (Milestones 1–3):
//   POST /api/canvases                     → create/ensure a canvas for canvasId + laneId
//   GET  /api/canvases/:canvasId/sync      → { latestSeq, snapshot?, events }
//   POST /api/canvases/:canvasId/events    → commit mutation via LaneActorQueue + broadcast to lane:<laneId>
//   POST /api/canvases/:canvasId/assets    → store binary asset (multipart "file" or raw bytes)
//   GET  /api/assets/:assetId              → serve binary asset with Content-Type
//   POST /api/mcp/canvas                   → JSON-RPC 2.0 MCP endpoint for the 7 canvas_* tools
//   WS   /ws/lanes/:laneId                 → real-time lane pub/sub, hello/welcome catch-up, commit/ack

export const CANVAS_MCP_PATH = "/api/mcp/canvas"
export const CANVASES_PREFIX = "/api/canvases"
export const ASSETS_PREFIX = "/api/assets/"
const MULTIPART_OVERHEAD = 64 * 1024
export { WS_LANES_PREFIX, matchLaneWsPath, laneWsOpen, laneWsClose, laneWsMessage }

export interface CanvasEventLogRouteDeps {
  store?: CanvasEventLogStore
  mcp?: CanvasMcpHandler
}

function matchCanvasSubpath(pathname: string): { canvasId: string; action: "sync" | "events" | "assets" } | null {
  if (!pathname.startsWith("/api/canvases/")) return null
  const rest = pathname.slice("/api/canvases/".length)
  const parts = rest.split("/")
  if (parts.length !== 2) return null
  const [rawId, action] = parts
  if (!rawId || (action !== "sync" && action !== "events" && action !== "assets")) return null
  try {
    const canvasId = decodeURIComponent(rawId)
    return canvasId ? { canvasId, action } : null
  } catch {
    return null
  }
}

function matchAssetId(pathname: string): string | null {
  if (!pathname.startsWith("/api/assets/")) return null
  const raw = pathname.slice("/api/assets/".length)
  if (!raw || raw.includes("/")) return null
  try {
    return decodeURIComponent(raw) || null
  } catch {
    return null
  }
}

export function createCanvasEventLogRoute(deps: CanvasEventLogRouteDeps = {}) {
  const getStore = (): CanvasEventLogStore => deps.store ?? getDefaultCanvasEventLogStore()
  let mcpHandler: CanvasMcpHandler | null = deps.mcp ?? null
  const getMcp = (): CanvasMcpHandler => {
    if (!mcpHandler) mcpHandler = createCanvasMcpHandler({ store: getStore() })
    return mcpHandler
  }

  return async function handleCanvasEventLogRoute(req: Request, url: URL): Promise<Response | null> {
    // POST /api/mcp/canvas
    if (url.pathname === CANVAS_MCP_PATH) {
      if (req.method !== "POST") {
        return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: { Allow: "POST" } })
      }
      let body: Record<string, unknown> | null = null
      try {
        const parsed = (await req.json()) as unknown
        body = isObject(parsed) ? parsed : null
      } catch {
        body = null
      }
      if (!body) {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 })
      }
      const res = await getMcp().handleRpc(body)
      if (res === null) return new Response(null, { status: 202 })
      return Response.json(res)
    }

    // POST /api/canvases — create or ensure a canvas
    if (url.pathname === "/api/canvases" && req.method === "POST") {
      const body = await jsonObject(req)
      const canvasId = typeof body.canvasId === "string" && body.canvasId.trim() ? body.canvasId.trim() : ""
      if (!canvasId) return Response.json({ ok: false, error: "canvasId is required" }, { status: 400 })
      const laneId = typeof body.laneId === "string" && body.laneId.trim() ? body.laneId.trim() : canvasId
      const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Untitled Canvas"
      const store = getStore()
      const row = store.ensureCanvas(canvasId, laneId, title)
      const doc = store.getMaterializedDocument(canvasId)
      return Response.json({
        ok: true,
        canvasId: row.canvas_id,
        laneId: row.lane_id,
        title: row.title,
        latestSeq: row.latest_seq,
        snapshot: doc,
      })
    }

    // GET /api/assets/:assetId
    if (url.pathname.startsWith("/api/assets/") && req.method === "GET") {
      const assetId = matchAssetId(url.pathname)
      if (!assetId) return Response.json({ error: "Asset not found" }, { status: 404 })
      const store = getStore()
      const asset = store.getAsset(assetId)
      if (!asset || !existsSync(asset.storagePath)) return Response.json({ error: "Asset not found" }, { status: 404 })
      return new Response(Bun.file(asset.storagePath), {
        headers: { "Content-Type": asset.mimeType, "X-Content-Type-Options": "nosniff" },
      })
    }

    if (!url.pathname.startsWith("/api/canvases/")) return null

    // /api/canvases/:canvasId/(sync|events|assets)
    const sub = matchCanvasSubpath(url.pathname)
    if (!sub) return Response.json({ ok: false, error: "not_found" }, { status: 404 })

    const store = getStore()

    if (sub.action === "sync" && req.method === "GET") {
      const afterSeqRaw = Number(url.searchParams.get("afterSeq") ?? "0")
      const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw >= 0 ? Math.floor(afterSeqRaw) : 0
      const autoCreate =
        url.searchParams.get("autoCreate") === "1" ||
        url.searchParams.get("autoCreate") === "true" ||
        url.searchParams.has("laneId")
      const laneId = url.searchParams.get("laneId") ?? undefined
      const syncResult = store.syncCanvas(sub.canvasId, afterSeq, { autoCreate, laneId })
      if (!syncResult) {
        return Response.json({ error: "Canvas not found" }, { status: 404 })
      }
      return Response.json({
        latestSeq: syncResult.latestSeq,
        ...(syncResult.snapshot ? { snapshot: syncResult.snapshot } : {}),
        events: syncResult.events,
      })
    }

    if (sub.action === "events" && req.method === "POST") {
      const body = await jsonObject(req)
      const eventId = typeof body.eventId === "string" && body.eventId.trim() ? body.eventId.trim() : `evt_${crypto.randomUUID()}`
      const existing = store.getCanvasRow(sub.canvasId)
      const laneId = typeof body.laneId === "string" && body.laneId.trim() ? body.laneId.trim() : (existing?.lane_id ?? sub.canvasId)
      const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "api"
      const parsedMutation = CanvasMutationPayloadSchema.safeParse(body.mutation)
      if (!parsedMutation.success) {
        return Response.json({ ok: false, error: parsedMutation.error.message }, { status: 400 })
      }

      try {
        const event = await store.processMutationCommit(sub.canvasId, laneId, eventId, actor, parsedMutation.data)
        publishToLane(event.laneId, { kind: "event", event } satisfies ServerToClientMessage)
        return Response.json({ ok: true, seq: event.seq })
      } catch (err) {
        const status = err instanceof CanvasLaneMismatchError ? 409 : 500
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status })
      }
    }

    if (sub.action === "assets" && req.method === "POST") {
      // Raster images only, sniffed against the declared type (lib/board-assets.ts): never html/svg from our origin.
      if (Number(req.headers.get("content-length") ?? 0) > BOARD_ASSET_MAX_BYTES + MULTIPART_OVERHEAD) {
        return Response.json({ error: "too_large" }, { status: 413 })
      }
      const contentType = req.headers.get("content-type") ?? ""
      let bytes: Uint8Array
      let mimeType: string

      if (contentType.includes("multipart/form-data")) {
        const form = await req.formData()
        const file = form.get("file")
        if (!file || typeof file === "string") {
          return Response.json({ error: "No file uploaded" }, { status: 400 })
        }
        bytes = new Uint8Array(await file.arrayBuffer())
        mimeType = file.type
      } else {
        bytes = new Uint8Array(await req.arrayBuffer())
        mimeType = contentType.split(";")[0] ?? ""
      }
      mimeType = mimeType.trim().toLowerCase()

      if (bytes.byteLength === 0) return Response.json({ error: "No file uploaded" }, { status: 400 })
      if (bytes.byteLength > BOARD_ASSET_MAX_BYTES) return Response.json({ error: "too_large" }, { status: 413 })
      if (!BOARD_ASSET_MIMES[mimeType] || sniff(bytes) !== mimeType) {
        return Response.json({ error: "unsupported_type" }, { status: 415 })
      }

      const saved = await store.saveAsset(sub.canvasId, bytes, mimeType)
      if (!saved) return Response.json({ error: "Canvas not found" }, { status: 404 })
      return Response.json({
        assetId: saved.assetId,
        mimeType: saved.mimeType,
        byteSize: saved.byteSize,
      })
    }

    return Response.json({ ok: false, error: "not_found" }, { status: 404 })
  }
}

export const handleCanvasEventLogRoute = createCanvasEventLogRoute()

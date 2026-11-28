import sharp from "sharp"
import {
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type CanvasRect,
  ClientToServerMessageSchema,
  type ServerToClientMessage,
} from "../../packages/protocol/src/canvas"
import { type CanvasEventLogStore, computeAutoLayouts, getDefaultCanvasEventLogStore } from "./canvas-event-log"

// --- Lane WebSocket Pub/Sub & Client Snapshot Rendezvous ---

export interface LaneSocketLike {
  send(data: string): unknown
}

const laneSubscribers = new Map<string, Set<LaneSocketLike>>()
interface PendingSnapshot {
  laneId: string
  canvasId: string
  resolve: (imageBase64: string) => void
}
const pendingSnapshots = new Map<string, PendingSnapshot>()
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// A retina PNG upload over Tailscale/cellular; past this the headless render answers.
const CLIENT_SNAPSHOT_TIMEOUT_MS = 2000

export function subscribeLaneSocket(laneId: string, ws: LaneSocketLike): void {
  let set = laneSubscribers.get(laneId)
  if (!set) {
    set = new Set()
    laneSubscribers.set(laneId, set)
  }
  set.add(ws)
}

export function unsubscribeLaneSocket(laneId: string, ws: LaneSocketLike): void {
  const set = laneSubscribers.get(laneId)
  if (!set) return
  set.delete(ws)
  if (set.size === 0) laneSubscribers.delete(laneId)
}

export function laneSubscriberCount(laneId: string): number {
  return laneSubscribers.get(laneId)?.size ?? 0
}

export function publishToLane(laneId: string, message: ServerToClientMessage): number {
  const set = laneSubscribers.get(laneId)
  if (!set || set.size === 0) return 0
  const raw = JSON.stringify(message)
  let delivered = 0
  for (const ws of set) {
    try {
      ws.send(raw)
      delivered++
    } catch {
      /* dead socket */
    }
  }
  return delivered
}

/** Only a socket on the request's lane, for the request's canvas, answering with a PNG, resolves it. */
export function resolveClientSnapshot(requestId: string, laneId: string, canvasId: string, imageBase64: string): boolean {
  const pending = pendingSnapshots.get(requestId)
  if (!pending || pending.laneId !== laneId || pending.canvasId !== canvasId) return false
  if (!Buffer.from(imageBase64.slice(0, 12), "base64").subarray(0, 8).equals(PNG_MAGIC)) return false
  pendingSnapshots.delete(requestId)
  pending.resolve(imageBase64)
  return true
}

export function requestClientSnapshot(
  laneId: string,
  canvasId: string,
  opts: { rect?: CanvasRect; scale?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  if (laneSubscriberCount(laneId) === 0) return Promise.resolve(null)
  const requestId = `snap_${crypto.randomUUID()}`
  const timeoutMs = opts.timeoutMs ?? CLIENT_SNAPSHOT_TIMEOUT_MS
  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingSnapshots.delete(requestId)
      resolve(null)
    }, timeoutMs)
    pendingSnapshots.set(requestId, {
      laneId,
      canvasId,
      resolve: (imageBase64) => {
        clearTimeout(timer)
        resolve(imageBase64)
      },
    })
    publishToLane(laneId, {
      kind: "capture_snapshot",
      requestId,
      canvasId,
      ...(opts.rect ? { rect: opts.rect } : {}),
      ...(opts.scale ? { scale: opts.scale } : {}),
    })
  })
}

// --- Headless SVG & PNG Snapshot Engine ---

const XML_INVALID = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
const esc = (s: string): string => s.replace(XML_INVALID, "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const num = (v: number): string => (Math.round(v * 100) / 100).toString()

const NOTE_PALETTE: Record<string, { fill: string; stroke: string; text: string }> = {
  yellow: { fill: "#fef9c3", stroke: "#eab308", text: "#713f12" },
  blue: { fill: "#dbeafe", stroke: "#3b82f6", text: "#1e3a8a" },
  green: { fill: "#dcfce7", stroke: "#22c55e", text: "#14532d" },
  pink: { fill: "#fce7f3", stroke: "#ec4899", text: "#831843" },
  gray: { fill: "#f3f4f6", stroke: "#6b7280", text: "#1f2937" },
}

function worldRectOf(node: CanvasNode, byId: Map<string, CanvasNode>): CanvasRect {
  let x = node.rect.x
  let y = node.rect.y
  let curParentId = node.parentFrameId
  const seen = new Set<string>([node.id])
  while (curParentId && !seen.has(curParentId)) {
    seen.add(curParentId)
    const parent = byId.get(curParentId)
    if (!parent) break
    x += parent.rect.x
    y += parent.rect.y
    curParentId = parent.parentFrameId
  }
  return { x, y, width: node.rect.width, height: node.rect.height }
}

function decodePencilKitStrokePaths(pkdrawingBase64: string, offsetX = 0, offsetY = 0): string {
  if (!pkdrawingBase64) return ""
  let bytes: Buffer
  try {
    bytes = Buffer.from(pkdrawingBase64, "base64")
  } catch {
    return ""
  }
  if (bytes.length === 0) return ""

  const text = bytes.toString("utf8").trim()
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown
      const strokes = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { strokes?: unknown }).strokes)
          ? (parsed as { strokes: unknown[] }).strokes
          : null
      if (strokes) {
        const paths: string[] = []
        for (const st of strokes) {
          const pts = Array.isArray(st)
            ? st
            : st && typeof st === "object" && Array.isArray((st as { points?: unknown }).points)
              ? (st as { points: unknown[] }).points
              : []
          const coords = pts
            .map((p) => {
              if (!p || typeof p !== "object") return null
              const px = (p as { x?: unknown }).x
              const py = (p as { y?: unknown }).y
              return typeof px === "number" && typeof py === "number" ? { x: px + offsetX, y: py + offsetY } : null
            })
            .filter((p): p is { x: number; y: number } => p !== null)
          if (coords.length > 0) {
            const d = coords.map((pt, i) => `${i === 0 ? "M" : "L"}${num(pt.x)} ${num(pt.y)}`).join(" ")
            paths.push(
              `<path d="${d}" fill="none" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`,
            )
          }
        }
        if (paths.length > 0) return paths.join("")
      }
    } catch {
      /* not JSON strokes */
    }
  }
  // ponytail: a binary Apple PKDrawing is opaque here; only the client capture renders its ink.
  return ""
}

function renderNodeSvg(node: CanvasNode, rect: CanvasRect, store?: CanvasEventLogStore): string {
  const { x, y, width: w, height: h } = rect
  const p = node.payload

  switch (p.kind) {
    case "frame":
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="12" fill="#f8fafc" stroke="#94a3b8" stroke-width="2"/><rect width="${num(w)}" height="32" rx="12" fill="#e2e8f0"/><text x="14" y="21" font-family="sans-serif" font-size="13" font-weight="bold" fill="#0f172a">${esc(p.title)}</text></g>`
    case "noteCard": {
      const style = NOTE_PALETTE[p.color] ?? NOTE_PALETTE.yellow!
      const tspans = p.text
        .split("\n")
        .slice(0, 8)
        .map((line, i) => `<tspan x="14" dy="${i === 0 ? 0 : 18}">${esc(line.slice(0, 60))}</tspan>`)
        .join("")
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="8" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.5"/><text x="14" y="26" font-family="sans-serif" font-size="13" fill="${style.text}">${tspans}</text></g>`
    }
    case "diffCard": {
      const oldLines = p.oldContent ? p.oldContent.split("\n").slice(0, 3) : []
      const newLines = p.newContent ? p.newContent.split("\n").slice(0, 3) : []
      let rowY = 44
      const rows: string[] = []
      for (const l of oldLines) {
        rows.push(`<text x="12" y="${num(rowY)}" font-family="monospace" font-size="11" fill="#b91c1c">- ${esc(l.slice(0, 50))}</text>`)
        rowY += 16
      }
      for (const l of newLines) {
        rows.push(`<text x="12" y="${num(rowY)}" font-family="monospace" font-size="11" fill="#15803d">+ ${esc(l.slice(0, 50))}</text>`)
        rowY += 16
      }
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/><rect width="${num(w)}" height="26" rx="8" fill="#f1f5f9"/><text x="12" y="17" font-family="monospace" font-size="12" font-weight="bold" fill="#334155">${esc(p.filename)} (${esc(p.language)})</text>${rows.join("")}</g>`
    }
    case "terminalCard": {
      const status = p.isRunning ? "RUNNING" : p.exitCode !== null ? `EXIT ${p.exitCode}` : "DONE"
      const tspans = p.output
        .split("\n")
        .slice(0, 6)
        .map((line, i) => `<tspan x="12" dy="${i === 0 ? 0 : 15}">${esc(line.slice(0, 55))}</tspan>`)
        .join("")
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="8" fill="#0f172a" stroke="#334155" stroke-width="1.5"/><text x="12" y="20" font-family="monospace" font-size="12" font-weight="bold" fill="#38bdf8">$ ${esc(p.command)} [${status}]</text><text x="12" y="40" font-family="monospace" font-size="11" fill="#e2e8f0">${tspans}</text></g>`
    }
    case "checklistCard": {
      const items = p.items.slice(0, 6).map((item, idx) => {
        const mark = item.completed ? "[x]" : "[ ]"
        const color = item.completed ? "#16a34a" : "#475569"
        return `<text x="14" y="${num(44 + idx * 18)}" font-family="sans-serif" font-size="12" fill="${color}">${mark} ${esc(item.label.slice(0, 50))}</text>`
      })
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/><text x="14" y="22" font-family="sans-serif" font-size="13" font-weight="bold" fill="#0f172a">${esc(p.title)}</text>${items.join("")}</g>`
    }
    case "imageCard": {
      const asset = store?.readAssetBytes(p.assetId)
      const imgEl =
        asset && asset.mimeType.startsWith("image/")
          ? `<image href="data:${esc(asset.mimeType)};base64,${asset.data.toString("base64")}" x="4" y="4" width="${num(Math.max(1, w - 8))}" height="${num(Math.max(1, h - 28))}" preserveAspectRatio="xMidYMid meet"/>`
          : `<rect x="8" y="8" width="${num(Math.max(1, w - 16))}" height="${num(Math.max(1, h - 32))}" rx="4" fill="#f1f5f9" stroke="#cbd5e1"/>`
      const cap = p.caption
        ? `<text x="${num(w / 2)}" y="${num(h - 8)}" font-family="sans-serif" font-size="11" fill="#475569" text-anchor="middle">${esc(p.caption)}</text>`
        : ""
      return `<g transform="translate(${num(x)} ${num(y)})"><rect width="${num(w)}" height="${num(h)}" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>${imgEl}${cap}</g>`
    }
  }
}

function renderEdgeSvg(edge: CanvasEdge, worldRects: Map<string, CanvasRect>): string {
  const src = worldRects.get(edge.sourceNodeId)
  const dst = worldRects.get(edge.targetNodeId)
  if (!src || !dst) return ""

  const sx = src.x + src.width / 2
  const sy = src.y + src.height / 2
  const dx = dst.x + dst.width / 2
  const dy = dst.y + dst.height / 2

  const boxIntercept = (r: CanvasRect, tx: number, ty: number) => {
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const rx = tx - cx
    const ry = ty - cy
    const hw = r.width / 2
    const hh = r.height / 2
    const k = Math.min(rx !== 0 ? hw / Math.abs(rx) : Infinity, ry !== 0 ? hh / Math.abs(ry) : Infinity, 1)
    return { x: cx + rx * k, y: cy + ry * k }
  }

  const p1 = dx === sx && dy === sy ? { x: sx, y: sy } : boxIntercept(src, dx, dy)
  const p2 = dx === sx && dy === sy ? { x: dx, y: dy } : boxIntercept(dst, sx, sy)
  const dash = edge.style === "dashed" ? ' stroke-dasharray="8 5"' : edge.style === "dotted" ? ' stroke-dasharray="2 4"' : ""
  const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x)
  const head = 10
  const wing = (offset: number) => `${num(p2.x - head * Math.cos(angle + offset))},${num(p2.y - head * Math.sin(angle + offset))}`
  const labelEl = edge.label
    ? `<text x="${num((p1.x + p2.x) / 2)}" y="${num((p1.y + p2.y) / 2 - 6)}" font-family="sans-serif" font-size="11" fill="#334155" text-anchor="middle">${esc(edge.label)}</text>`
    : ""

  return `<line x1="${num(p1.x)}" y1="${num(p1.y)}" x2="${num(p2.x)}" y2="${num(p2.y)}" stroke="#475569" stroke-width="2" stroke-linecap="round"${dash}/><polygon points="${num(p2.x)},${num(p2.y)} ${wing(0.45)} ${wing(-0.45)}" fill="#475569"/>${labelEl}`
}

export function renderCanvasSnapshotSvg(
  rawDoc: CanvasDocument,
  opts: { rect?: CanvasRect; scale?: number; store?: CanvasEventLogStore } = {},
): { svg: string; width: number; height: number; viewRect: CanvasRect } {
  const doc = computeAutoLayouts(rawDoc)
  const byId = new Map(doc.nodes.map((n) => [n.id, n]))
  const worldRects = new Map<string, CanvasRect>()
  for (const n of doc.nodes) worldRects.set(n.id, worldRectOf(n, byId))

  const pad = 48
  let viewRect: CanvasRect
  if (opts.rect) {
    viewRect = opts.rect
  } else if (doc.nodes.length > 0) {
    const rects = [...worldRects.values()]
    const minX = Math.min(...rects.map((r) => r.x)) - pad
    const minY = Math.min(...rects.map((r) => r.y)) - pad
    const maxX = Math.max(...rects.map((r) => r.x + r.width)) + pad
    const maxY = Math.max(...rects.map((r) => r.y + r.height)) + pad
    viewRect = { x: minX, y: minY, width: Math.max(200, maxX - minX), height: Math.max(150, maxY - minY) }
  } else {
    viewRect = { x: 0, y: 0, width: 800, height: 600 }
  }

  const scale = Math.min(3, Math.max(0.25, opts.scale ?? 1))
  const width = Math.max(1, Math.min(4096, Math.round(viewRect.width * scale)))
  const height = Math.max(1, Math.min(4096, Math.round(viewRect.height * scale)))

  const sortedNodes = [...doc.nodes].sort((a, b) => {
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex
    return (a.payload.kind === "frame" ? 0 : 1) - (b.payload.kind === "frame" ? 0 : 1)
  })

  const nodesSvg = sortedNodes.map((n) => renderNodeSvg(n, worldRects.get(n.id)!, opts.store)).join("")
  const edgesSvg = doc.edges.map((e) => renderEdgeSvg(e, worldRects)).join("")
  const drawingsSvg = doc.drawings
    .map((layer) => {
      const frameRect = layer.frameId ? worldRects.get(layer.frameId) : undefined
      return decodePencilKitStrokePaths(layer.pkdrawingBase64, frameRect?.x ?? 0, frameRect?.y ?? 0)
    })
    .join("")

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#ffffff"/><g transform="scale(${num(scale)}) translate(${num(-viewRect.x)} ${num(-viewRect.y)})">${nodesSvg}${edgesSvg}${drawingsSvg}</g></svg>`
  return { svg, width, height, viewRect }
}

export async function renderCanvasSnapshotPng(
  doc: CanvasDocument,
  opts: { rect?: CanvasRect; scale?: number; store?: CanvasEventLogStore } = {},
): Promise<{ imageBase64: string; png: Buffer; width: number; height: number; viewRect: CanvasRect }> {
  const { svg, width, height, viewRect } = renderCanvasSnapshotSvg(doc, opts)
  const png = await sharp(Buffer.from(svg)).flatten({ background: "#ffffff" }).png().toBuffer()
  return { imageBase64: png.toString("base64"), png, width, height, viewRect }
}

// --- WebSocket `/ws/lanes/:laneId` Lifecycle Handlers ---

export const WS_LANES_PREFIX = "/ws/lanes/"

export function matchLaneWsPath(pathname: string): string | null {
  if (!pathname.startsWith(WS_LANES_PREFIX)) return null
  const raw = pathname.slice(WS_LANES_PREFIX.length)
  if (!raw || raw.includes("/")) return null
  try {
    return decodeURIComponent(raw) || null
  } catch {
    return null
  }
}

// A socket is bound to the lane in its URL: it hears, reads and writes that lane only.
export function laneWsOpen(ws: LaneSocketLike, laneId: string): void {
  subscribeLaneSocket(laneId, ws)
}

export function laneWsClose(ws: LaneSocketLike, laneId: string): void {
  unsubscribeLaneSocket(laneId, ws)
}

function sendError(ws: LaneSocketLike, code: string, message: string, eventId?: string): void {
  ws.send(JSON.stringify({ kind: "error", code, message, ...(eventId ? { eventId } : {}) } satisfies ServerToClientMessage))
}

/** The lane check for hello/commit: the message's lane and the canvas's stored lane must be the socket's lane. */
function laneRefusal(store: CanvasEventLogStore, socketLane: string, msgLane: string, canvasId: string): string | null {
  if (msgLane && msgLane !== socketLane) return "laneId does not match this socket's lane"
  const row = store.getCanvasRow(canvasId)
  if (row && row.lane_id !== socketLane) return "Canvas belongs to a different lane"
  return null
}

export async function laneWsMessage(
  ws: LaneSocketLike,
  laneId: string,
  raw: string | Buffer | Uint8Array,
  store: CanvasEventLogStore = getDefaultCanvasEventLogStore(),
): Promise<void> {
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    ws.send(
      JSON.stringify({
        kind: "error",
        code: "BAD_REQUEST",
        message: "Malformed JSON message",
      } satisfies ServerToClientMessage),
    )
    return
  }

  const parsed = ClientToServerMessageSchema.safeParse(decoded)
  if (!parsed.success) {
    ws.send(
      JSON.stringify({
        kind: "error",
        code: "BAD_REQUEST",
        message: parsed.error.message,
      } satisfies ServerToClientMessage),
    )
    return
  }

  const msg = parsed.data
  if (msg.kind === "ping") {
    ws.send(JSON.stringify({ kind: "pong" } satisfies ServerToClientMessage))
    return
  }

  if (msg.kind === "snapshot_response") {
    resolveClientSnapshot(msg.requestId, laneId, msg.canvasId, msg.imageBase64)
    return
  }

  if (msg.kind === "hello") {
    const refused = laneRefusal(store, laneId, msg.laneId, msg.canvasId)
    if (refused) return sendError(ws, "LANE_MISMATCH", refused)
    try {
      await store.laneQueue.enqueue(laneId, async () => {
        const sync = store.syncCanvas(msg.canvasId, msg.lastSeenSeq)
        if (!sync) return sendError(ws, "NOT_FOUND", "Canvas does not exist")
        ws.send(
          JSON.stringify({
            kind: "welcome",
            latestSeq: sync.latestSeq,
            ...(sync.snapshot ? { snapshot: sync.snapshot } : {}),
            replayEvents: sync.events,
          } satisfies ServerToClientMessage),
        )
      })
    } catch (err) {
      sendError(ws, "SYNC_FAILED", err instanceof Error ? err.message : String(err))
    }
    return
  }

  if (msg.kind === "commit") {
    const refused = laneRefusal(store, laneId, msg.laneId, msg.canvasId)
    if (refused) return sendError(ws, "LANE_MISMATCH", refused, msg.eventId)
    try {
      const event = await store.processMutationCommit(msg.canvasId, laneId, msg.eventId, msg.actor, msg.mutation)
      ws.send(
        JSON.stringify({
          kind: "ack",
          eventId: msg.eventId,
          seq: event.seq,
        } satisfies ServerToClientMessage),
      )
      publishToLane(event.laneId, { kind: "event", event } satisfies ServerToClientMessage)
    } catch (err) {
      sendError(ws, "COMMIT_FAILED", err instanceof Error ? err.message : String(err), msg.eventId)
    }
  }
}

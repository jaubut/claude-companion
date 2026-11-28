import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { z } from "zod"
import {
  type CanvasDocument,
  type CanvasMutationPayload,
  CanvasMutationPayloadSchema,
  type SequencedCanvasEvent,
} from "../../packages/protocol/src/canvas"
import { companionDbPath } from "./db-path"

export type CanvasMutationInput = CanvasMutationPayload | z.input<typeof CanvasMutationPayloadSchema>

export * from "../../packages/protocol/src/canvas"

export const SNAPSHOT_COMPACTION_INTERVAL = 100

/** A commit naming a lane other than the canvas's stored lane: a canvas lives on exactly one lane. */
export class CanvasLaneMismatchError extends Error {
  constructor(canvasId: string) {
    super(`Canvas ${canvasId} belongs to a different lane`)
  }
}

export const CANVAS_EVENT_LOG_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`

export const CANVAS_EVENT_LOG_DDL = `
CREATE TABLE IF NOT EXISTS canvases (
    canvas_id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL,
    title TEXT NOT NULL,
    latest_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL,
    snapshot_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    canvas_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (canvas_id, event_id),
    FOREIGN KEY (canvas_id) REFERENCES canvases(canvas_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS canvas_assets (
    asset_id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    storage_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (canvas_id) REFERENCES canvases(canvas_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_canvas_events_canvas_seq ON canvas_events(canvas_id, seq);
CREATE INDEX IF NOT EXISTS idx_canvas_events_lane_seq ON canvas_events(lane_id, seq);
CREATE INDEX IF NOT EXISTS idx_canvases_lane ON canvases(lane_id);
`

function parseJson<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    throw new Error(`Invalid JSON payload in canvas event store: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function initCanvasEventLogDb(db: Database): Database {
  db.exec(CANVAS_EVENT_LOG_PRAGMAS)
  db.exec(CANVAS_EVENT_LOG_DDL)
  return db
}

export function createEmptyCanvasDocument(canvasId: string, laneId: string, title = "Untitled Canvas"): CanvasDocument {
  return {
    canvasId,
    laneId,
    title,
    nodes: [],
    edges: [],
    drawings: [],
    viewport: { x: 0, y: 0, zoom: 1.0 },
  }
}

// --- In-Memory Lane Actor Serialization Queue ---

export class LaneActorQueue {
  private static instance: LaneActorQueue | null = null
  private queues: Map<string, Promise<void>> = new Map()

  static getInstance(): LaneActorQueue {
    if (!LaneActorQueue.instance) LaneActorQueue.instance = new LaneActorQueue()
    return LaneActorQueue.instance
  }

  enqueue<T>(laneId: string, task: () => Promise<T> | T): Promise<T> {
    const key = laneId || "default"
    const currentQueue = this.queues.get(key) ?? Promise.resolve()
    const nextTask = currentQueue.then(() => task())
    const tail = nextTask.then(
      () => {},
      () => {},
    )
    this.queues.set(key, tail)
    void tail.then(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key)
      }
    })
    return nextTask
  }
}

// --- Auto-Layout Frame Solver ---

export function computeAutoLayouts(doc: CanvasDocument): CanvasDocument {
  const updated = structuredClone(doc)
  for (let i = 0; i < updated.nodes.length; i++) {
    const frameNode = updated.nodes[i]!
    if (frameNode.payload.kind !== "frame" || !frameNode.payload.layout.autoLayout) continue
    const layout = frameNode.payload.layout
    const frameId = frameNode.id
    const childrenIndices: number[] = []
    for (let j = 0; j < updated.nodes.length; j++) {
      if (updated.nodes[j]!.parentFrameId === frameId) {
        childrenIndices.push(j)
      }
    }

    let currentOffset = layout.padding
    for (const childIdx of childrenIndices) {
      const child = updated.nodes[childIdx]!
      if (layout.direction === "vertical") {
        child.rect.x = layout.padding
        child.rect.y = currentOffset
        currentOffset += child.rect.height + layout.gap
      } else {
        child.rect.x = currentOffset
        child.rect.y = layout.padding
        currentOffset += child.rect.width + layout.gap
      }
    }

    if (layout.direction === "vertical") {
      frameNode.rect.height = Math.max(frameNode.rect.height, currentOffset + layout.padding)
    } else {
      frameNode.rect.width = Math.max(frameNode.rect.width, currentOffset + layout.padding)
    }
  }
  return updated
}

// --- Document State Folding Function ---

export function foldMutation(doc: CanvasDocument, rawMutation: CanvasMutationInput): CanvasDocument {
  const mutation = CanvasMutationPayloadSchema.parse(rawMutation)
  let updated = structuredClone(doc)

  switch (mutation.type) {
    case "canvas.nodes.upserted": {
      for (const node of mutation.nodes) {
        const idx = updated.nodes.findIndex((n) => n.id === node.id)
        if (idx >= 0) updated.nodes[idx] = node
        else updated.nodes.push(node)
      }
      updated = computeAutoLayouts(updated)
      break
    }
    case "canvas.nodes.moved": {
      for (const move of mutation.moves) {
        const node = updated.nodes.find((n) => n.id === move.nodeId)
        if (node) {
          node.rect.x = move.x
          node.rect.y = move.y
          if (move.parentFrameId !== undefined) node.parentFrameId = move.parentFrameId
          if (move.zIndex !== undefined) node.zIndex = move.zIndex
        }
      }
      updated = computeAutoLayouts(updated)
      break
    }
    case "canvas.nodes.deleted": {
      const nodeSet = new Set(mutation.nodeIds)
      if (mutation.cascadeChildren) {
        let added = true
        while (added) {
          added = false
          for (const n of updated.nodes) {
            if (n.parentFrameId && nodeSet.has(n.parentFrameId) && !nodeSet.has(n.id)) {
              nodeSet.add(n.id)
              added = true
            }
          }
        }
      }
      updated.nodes = updated.nodes.filter((n) => !nodeSet.has(n.id))
      const edgeSet = new Set(mutation.edgeIds)
      updated.edges = updated.edges.filter(
        (e) => !edgeSet.has(e.id) && !nodeSet.has(e.sourceNodeId) && !nodeSet.has(e.targetNodeId),
      )
      updated = computeAutoLayouts(updated)
      break
    }
    case "canvas.edges.upserted": {
      for (const edge of mutation.edges) {
        const idx = updated.edges.findIndex((e) => e.id === edge.id)
        if (idx >= 0) updated.edges[idx] = edge
        else updated.edges.push(edge)
      }
      break
    }
    case "canvas.drawing.upserted": {
      const idx = updated.drawings.findIndex((d) => d.id === mutation.layer.id)
      if (idx >= 0) updated.drawings[idx] = mutation.layer
      else updated.drawings.push(mutation.layer)
      break
    }
    case "canvas.viewport.updated": {
      updated.viewport = mutation.viewport
      break
    }
  }
  return updated
}

export interface CanvasRow {
  canvas_id: string
  lane_id: string
  title: string
  latest_seq: number
  snapshot_json: string
  snapshot_seq: number
  created_at: number
  updated_at: number
}

export interface CanvasEventRow {
  seq: number
  canvas_id: string
  lane_id: string
  event_id: string
  actor: string
  type: string
  payload_json: string
  created_at: number
}

export interface CanvasAssetRecord {
  assetId: string
  canvasId: string
  mimeType: string
  byteSize: number
  storagePath: string
  createdAt: number
}

export interface CanvasEventLogStoreOptions {
  db?: Database
  laneQueue?: LaneActorQueue
  assetsDir?: string
  compactionInterval?: number
  onEventCommitted?: (event: SequencedCanvasEvent) => void
}

export function createCanvasEventLogStore(opts: CanvasEventLogStoreOptions = {}) {
  const dbPath = companionDbPath()
  const db = opts.db ?? (() => {
    mkdirSync(dirname(dbPath), { recursive: true })
    return new Database(dbPath)
  })()
  initCanvasEventLogDb(db)

  const laneQueue = opts.laneQueue ?? LaneActorQueue.getInstance()
  const assetsDir = opts.assetsDir ?? join(dirname(dbPath), "canvas-assets")
  const compactionInterval = opts.compactionInterval ?? SNAPSHOT_COMPACTION_INTERVAL
  const listeners = new Set<(event: SequencedCanvasEvent) => void>()
  if (opts.onEventCommitted) listeners.add(opts.onEventCommitted)

  // Write-through cache for hot tail folding within the single-writer queue
  const tailCache = new Map<string, { seq: number; snapshotSeq: number; pendingCount: number; doc: CanvasDocument }>()

  function getCanvasRow(canvasId: string): CanvasRow | null {
    const row = db
      .prepare(
        "SELECT canvas_id, lane_id, title, latest_seq, snapshot_json, snapshot_seq, created_at, updated_at FROM canvases WHERE canvas_id = ?",
      )
      .get(canvasId) as CanvasRow | undefined
    return row ?? null
  }

  function ensureCanvas(canvasId: string, laneId = canvasId, title = "Untitled Canvas"): CanvasRow {
    const existing = getCanvasRow(canvasId)
    if (existing) return existing
    const now = Date.now()
    const initialDoc = createEmptyCanvasDocument(canvasId, laneId, title)
    const snapshotJson = JSON.stringify(initialDoc)
    db.prepare(
      `INSERT OR IGNORE INTO canvases (canvas_id, lane_id, title, latest_seq, snapshot_json, snapshot_seq, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, 0, ?, ?)`,
    ).run(canvasId, laneId, title, snapshotJson, now, now)
    return getCanvasRow(canvasId)!
  }

  function materializeFromDbRow(canvasRow: CanvasRow): { doc: CanvasDocument; pendingCount: number } {
    let currentDoc = parseJson<CanvasDocument>(canvasRow.snapshot_json)
    const pendingEvents = db
      .prepare("SELECT payload_json FROM canvas_events WHERE canvas_id = ? AND seq > ? ORDER BY seq ASC")
      .all(canvasRow.canvas_id, canvasRow.snapshot_seq) as Array<{ payload_json: string }>

    for (const ev of pendingEvents) {
      currentDoc = foldMutation(currentDoc, parseJson<CanvasMutationPayload>(ev.payload_json))
    }
    return { doc: computeAutoLayouts(currentDoc), pendingCount: pendingEvents.length }
  }

  function getMaterializedDocument(
    canvasId: string,
    options: { includeDrawings?: boolean; autoCreate?: boolean; laneId?: string; title?: string } = {},
  ): CanvasDocument | null {
    const row = options.autoCreate
      ? ensureCanvas(canvasId, options.laneId ?? canvasId, options.title ?? "Untitled Canvas")
      : getCanvasRow(canvasId)
    if (!row) return null
    const { doc } = materializeFromDbRow(row)
    if (options.includeDrawings === false) {
      return { ...doc, drawings: [] }
    }
    return doc
  }

  function processMutationCommit(
    canvasId: string,
    laneId: string,
    eventId: string,
    actor: string,
    rawMutation: CanvasMutationInput,
  ): Promise<SequencedCanvasEvent> {
    const mutation = CanvasMutationPayloadSchema.parse(rawMutation)
    // Serialize on the canvas's lane so multi-source commits never race. The stored lane is authoritative.
    const existingCanvas = getCanvasRow(canvasId)
    if (existingCanvas && laneId && laneId !== existingCanvas.lane_id) {
      return Promise.reject(new CanvasLaneMismatchError(canvasId))
    }
    const targetLaneId = existingCanvas?.lane_id ?? (laneId || canvasId)

    return laneQueue.enqueue(targetLaneId, async () => {
      // 1. Idempotency check (event ids are scoped to their canvas)
      const existing = db
        .prepare(
          "SELECT seq, canvas_id, lane_id, event_id, actor, type, payload_json, created_at FROM canvas_events WHERE canvas_id = ? AND event_id = ?",
        )
        .get(canvasId, eventId) as CanvasEventRow | undefined

      if (existing) {
        return {
          seq: existing.seq,
          canvasId: existing.canvas_id,
          laneId: existing.lane_id,
          eventId,
          actor: existing.actor,
          payload: parseJson<CanvasMutationPayload>(existing.payload_json),
          createdAt: existing.created_at,
        }
      }

      // 2. Ensure or fetch current Canvas document state
      const canvasRow = ensureCanvas(canvasId, targetLaneId)
      // A concurrent first commit may have created the canvas on another lane.
      if (canvasRow.lane_id !== targetLaneId) throw new CanvasLaneMismatchError(canvasId)
      const effectiveLaneId = canvasRow.lane_id

      const cached = tailCache.get(canvasId)
      let currentDoc: CanvasDocument
      let currentPendingCount: number
      if (cached && cached.seq === canvasRow.latest_seq && cached.snapshotSeq === canvasRow.snapshot_seq) {
        currentDoc = cached.doc
        currentPendingCount = cached.pendingCount
      } else {
        const materialized = materializeFromDbRow(canvasRow)
        currentDoc = materialized.doc
        currentPendingCount = materialized.pendingCount
      }

      // 3. Fold new mutation
      const newDoc = foldMutation(currentDoc, mutation)
      const now = Date.now()
      const payloadJson = JSON.stringify(mutation)
      const eventsSinceSnapshot = currentPendingCount + 1

      // 4. Atomic write transaction (bun:sqlite rolls back on throw)
      const write = db.transaction((): { seq: number; snapshotSeq: number } => {
        const res = db
          .prepare(
            `INSERT INTO canvas_events (canvas_id, lane_id, event_id, actor, type, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(canvasId, effectiveLaneId, eventId, actor, mutation.type, payloadJson, now)
        const seq = Number(res.lastInsertRowid)

        db.prepare("UPDATE canvases SET latest_seq = ?, updated_at = ? WHERE canvas_id = ?").run(seq, now, canvasId)

        // Rewrite the snapshot every N events of this canvas
        if (eventsSinceSnapshot < compactionInterval) return { seq, snapshotSeq: canvasRow.snapshot_seq }
        db.prepare("UPDATE canvases SET snapshot_json = ?, snapshot_seq = ?, updated_at = ? WHERE canvas_id = ?").run(
          JSON.stringify(newDoc),
          seq,
          now,
          canvasId,
        )
        return { seq, snapshotSeq: seq }
      })
      const { seq, snapshotSeq: newSnapshotSeq } = write()

      tailCache.set(canvasId, {
        seq,
        snapshotSeq: newSnapshotSeq,
        pendingCount: newSnapshotSeq === seq ? 0 : eventsSinceSnapshot,
        doc: newDoc,
      })

      const event: SequencedCanvasEvent = {
        seq,
        canvasId,
        laneId: effectiveLaneId,
        eventId,
        actor,
        payload: mutation,
        createdAt: now,
      }

      for (const listener of listeners) {
        try {
          listener(event)
        } catch {
          /* listener errors must not fail committed event */
        }
      }

      return event
    })
  }

  function syncCanvas(
    canvasId: string,
    afterSeq = 0,
    options: { autoCreate?: boolean; laneId?: string; title?: string } = {},
  ): { latestSeq: number; snapshot?: CanvasDocument; events: SequencedCanvasEvent[] } | null {
    const canvas = options.autoCreate
      ? ensureCanvas(canvasId, options.laneId ?? canvasId, options.title ?? "Untitled Canvas")
      : getCanvasRow(canvasId)
    if (!canvas) return null

    let snapshot: CanvasDocument | undefined
    let querySeq = afterSeq

    if (afterSeq === 0 || afterSeq < canvas.snapshot_seq) {
      snapshot = parseJson<CanvasDocument>(canvas.snapshot_json)
      querySeq = canvas.snapshot_seq
    }

    const eventsRows = db
      .prepare("SELECT seq, canvas_id, lane_id, event_id, actor, type, payload_json, created_at FROM canvas_events WHERE canvas_id = ? AND seq > ? ORDER BY seq ASC")
      .all(canvasId, querySeq) as CanvasEventRow[]

    const events: SequencedCanvasEvent[] = eventsRows.map((r) => ({
      seq: r.seq,
      canvasId: r.canvas_id,
      laneId: r.lane_id,
      eventId: r.event_id,
      actor: r.actor,
      payload: parseJson<CanvasMutationPayload>(r.payload_json),
      createdAt: r.created_at,
    }))

    return { latestSeq: canvas.latest_seq, snapshot, events }
  }

  /** Null when the canvas does not exist: an upload never creates one. The caller validates type and size. */
  async function saveAsset(
    canvasId: string,
    bytes: Uint8Array | Buffer,
    mimeType: string,
    customAssetId?: string,
  ): Promise<CanvasAssetRecord | null> {
    if (!getCanvasRow(canvasId)) return null
    mkdirSync(assetsDir, { recursive: true, mode: 0o700 })
    const assetId = customAssetId ?? `ast_${crypto.randomUUID()}`
    const safeFile = assetId.replace(/[^A-Za-z0-9_.-]/g, "_")
    const storagePath = join(assetsDir, `${safeFile}.bin`)
    const buf = Buffer.from(bytes)
    await Bun.write(storagePath, buf)
    const createdAt = Date.now()
    db.prepare(
      "INSERT OR REPLACE INTO canvas_assets (asset_id, canvas_id, mime_type, byte_size, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(assetId, canvasId, mimeType, buf.byteLength, storagePath, createdAt)
    return { assetId, canvasId, mimeType, byteSize: buf.byteLength, storagePath, createdAt }
  }

  function getAsset(assetId: string): CanvasAssetRecord | null {
    const row = db
      .prepare("SELECT asset_id, canvas_id, mime_type, byte_size, storage_path, created_at FROM canvas_assets WHERE asset_id = ?")
      .get(assetId) as { asset_id: string; canvas_id: string; mime_type: string; byte_size: number; storage_path: string; created_at: number } | undefined
    if (!row) return null
    return { assetId: row.asset_id, canvasId: row.canvas_id, mimeType: row.mime_type, byteSize: row.byte_size, storagePath: row.storage_path, createdAt: row.created_at }
  }

  function readAssetBytes(assetId: string): { mimeType: string; data: Buffer; storagePath: string } | null {
    const asset = getAsset(assetId)
    if (!asset || !existsSync(asset.storagePath)) return null
    return {
      mimeType: asset.mimeType,
      data: readFileSync(asset.storagePath),
      storagePath: asset.storagePath,
    }
  }

  function onCommit(fn: (event: SequencedCanvasEvent) => void): () => void {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  return {
    db,
    laneQueue,
    assetsDir,
    getCanvasRow,
    ensureCanvas,
    getMaterializedDocument,
    processMutationCommit,
    syncCanvas,
    saveAsset,
    getAsset,
    readAssetBytes,
    onCommit,
  }
}

export type CanvasEventLogStore = ReturnType<typeof createCanvasEventLogStore>

let defaultStore: CanvasEventLogStore | null = null

export function getDefaultCanvasEventLogStore(): CanvasEventLogStore {
  if (!defaultStore) {
    defaultStore = createCanvasEventLogStore()
  }
  return defaultStore
}

export function resetDefaultCanvasEventLogStore(store: CanvasEventLogStore | null = null): void {
  defaultStore = store
}

export function processMutationCommit(
  canvasId: string,
  laneId: string,
  eventId: string,
  actor: string,
  mutation: CanvasMutationInput,
  store: CanvasEventLogStore = getDefaultCanvasEventLogStore(),
): Promise<SequencedCanvasEvent> {
  return store.processMutationCommit(canvasId, laneId, eventId, actor, mutation)
}


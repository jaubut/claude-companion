import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { NodeSqliteWrapper, SQLiteSyncStorage, TLSocketRoom } from "@tldraw/sync-core"
import type { TLRecord } from "@tldraw/tlschema"
import { companionDbPath } from "./db-path"
import { companionLog } from "./log"
import { externalizeDataUrls } from "./board-assets"
import { boardSchema } from "./board-schema"
import type { BoardRecord } from "./board-records"

// The Canvas board document (canvas-board-sync): one tldraw sync room, `main`,
// on the brain host. Clients (Mac Canvas, iPad) are replicas over the sync WS;
// agents edit through room.updateStore (lib/board-tools.ts). Every commit lands
// in companion.db (board_documents / board_tombstones / board_metadata), so
// there is no snapshot file and nothing to debounce.

export type BoardRoom = TLSocketRoom<TLRecord, void>

let room: BoardRoom | null = null
let db: Database | null = null
let importChain: Promise<unknown> = Promise.resolve()
const sessionMissingShapes = new Map<string, ReadonlySet<string>>()

/** Currently open board room, or null without opening SQLite (used on socket close / shutdown). */
export function activeBoardRoom(): BoardRoom | null {
  return room && !room.isClosed() ? room : null
}

function evictIncompatibleSessions(r: BoardRoom): void {
  if (sessionMissingShapes.size === 0 || r.isClosed()) return
  const present = presentShapeTypes(boardRecords(r))
  if (present.size === 0) return
  for (const [sessionId, missing] of sessionMissingShapes) {
    for (const shapeType of missing) {
      if (present.has(shapeType)) {
        sessionMissingShapes.delete(sessionId)
        companionLog(`board refused session=${sessionId}: ${BOARD_CLIENT_TOO_OLD} (${shapeType} added)`)
        r.closeSession(sessionId, BOARD_CLIENT_TOO_OLD)
        break
      }
    }
  }
}

/** The room, opened on first use from companion.db (COMPANION_DB_PATH in tests). */
export function boardRoom(): BoardRoom {
  if (room && !room.isClosed()) return room
  const path = companionDbPath()
  mkdirSync(dirname(path), { recursive: true })
  db = new Database(path)
  db.exec("PRAGMA busy_timeout = 5000")
  const storage = new SQLiteSyncStorage<TLRecord>({ sql: new NodeSqliteWrapper(db, { tablePrefix: "board_" }) })
  // Disable TLSyncRoom's 20 s app-level JSON ping timeout (`clientTimeout: Infinity`):
  // WebKit throttles/suspends JS `setInterval` pings in unfocused macOS/iPadOS WKWebViews,
  // which previously killed idle Canvas sessions every ~22 s (`Tried to cancel session that
  // is already awaiting removal`). Dead peers are caught by Bun's RFC 6455 WS ping/pong instead.
  const opened = new TLSocketRoom<TLRecord, void>({
    schema: boardSchema,
    storage,
    clientTimeout: Number.POSITIVE_INFINITY,
    onDataChange: () => evictIncompatibleSessions(opened),
    onCommittedChanges: () => evictIncompatibleSessions(opened),
    onSessionRemoved: (_room, { sessionId }) => { sessionMissingShapes.delete(sessionId) },
    log: { warn: (...a: unknown[]) => companionLog(`board warn ${a.map(String).join(" ")}`), error: (...a: unknown[]) => companionLog(`board error ${a.map(String).join(" ")}`) },
  })
  // StoreSchema.migrateStorage skips `setSchema` when additive v0 shape sequences (`ui-block`,
  // `auto-layout-frame`) have `sequence: []`; keep `board_metadata.schema` in step without bumping clock.
  const latestSchema = boardSchema.serialize()
  storage.transaction((txn) => {
    if (JSON.stringify(txn.getSchema()) !== JSON.stringify(latestSchema)) txn.setSchema(latestSchema)
  })
  room = opened
  return room
}

/** Close the room and its sqlite handle (tests reopen to prove persistence). */
export function closeBoardRoom(): void {
  sessionMissingShapes.clear()
  room?.close()
  db?.close()
  room = null
  db = null
}

export function boardRecords(r: BoardRoom = boardRoom()): BoardRecord[] {
  return r.getCurrentSnapshot().documents.map((d) => d.state as unknown as BoardRecord)
}

export interface PresenceRecord {
  id: string
  userName?: string
  currentPageId?: string
  selectedShapeIds?: string[]
  camera?: { x: number; y: number; z: number }
  screenBounds?: { x: number; y: number; w: number; h: number }
  lastActivityTimestamp?: number | null
}

/**
 * Who is on the board, newest activity first. getPresenceRecords() is @internal
 * in @tldraw/sync-core 5.6.0 (exact pin + board-room.test.ts): this adapter is
 * its only caller, and it fails open to [] if the method goes away.
 */
export function boardPresence(r: BoardRoom = boardRoom()): PresenceRecord[] {
  const fn = (r as unknown as { getPresenceRecords?: () => Record<string, unknown> }).getPresenceRecords
  if (typeof fn !== "function") return []
  try {
    const recs = Object.values(fn.call(r)) as PresenceRecord[]
    return recs.sort((a, b) => (b.lastActivityTimestamp ?? 0) - (a.lastActivityTimestamp ?? 0))
  } catch {
    return []
  }
}

/** Close reason for a client on an older board schema; the Canvas shows it as is. */
export const BOARD_CLIENT_TOO_OLD = "CLIENT_TOO_OLD: Mettre à jour le Canvas"

const SHAPE_SEQ_PREFIX = "com.tldraw.shape."

function presentShapeTypes(records: Iterable<BoardRecord>): Set<string> {
  const types = new Set<string>()
  for (const r of records) {
    if (r.typeName === "shape" && typeof r.type === "string") types.add(r.type)
  }
  return types
}

/** Additive v0 shape types (`ui-block`, `auto-layout-frame`, …) missing from a client's schema. */
export function missingAdditiveShapeTypes(schema: unknown): string[] {
  const ours = boardSchema.serialize().sequences
  const theirs = (schema as { sequences?: unknown } | null)?.sequences
  if (!theirs || typeof theirs !== "object" || Array.isArray(theirs)) return []
  const t = theirs as Record<string, unknown>
  const missing: string[] = []
  for (const [id, v] of Object.entries(ours)) {
    if (v === 0 && id.startsWith(SHAPE_SEQ_PREFIX) && !Object.hasOwn(t, id)) {
      missing.push(id.slice(SHAPE_SEQ_PREFIX.length))
    }
  }
  return missing
}

/**
 * Why a sync client's schema can't join the board, or null.
 * - Unknown sequence or higher version on client → `SERVER_TOO_OLD`.
 * - Lower version or missing core/migrated sequence → `BOARD_CLIENT_TOO_OLD`.
 * - Missing additive v0 shape sequence (`ui-block`, `auto-layout-frame`): allowed while
 *   zero shapes of that type exist on the board so pre-S1 Mac/iPad clients can sync and
 *   flush local notes; refused (and evicted via `evictIncompatibleSessions` if added live)
 *   as soon as the board holds one.
 * - Malformed schema → `null` (left to `TLSocketRoom`).
 */
export function boardSchemaMismatch(schema: unknown, records: Iterable<BoardRecord> = boardRecords()): string | null {
  const ours = boardSchema.serialize().sequences
  const theirs = (schema as { sequences?: unknown } | null)?.sequences
  if (!theirs || typeof theirs !== "object" || Array.isArray(theirs)) return null
  const t = theirs as Record<string, unknown>
  for (const [id, v] of Object.entries(t)) {
    if (typeof v !== "number") return null
    if (!Object.hasOwn(ours, id) || v > ours[id]!) return "SERVER_TOO_OLD"
  }
  let present: Set<string> | null = null
  for (const [id, v] of Object.entries(ours)) {
    if (Object.hasOwn(t, id)) {
      if ((t[id] as number) < v) return BOARD_CLIENT_TOO_OLD
      continue
    }
    if (v === 0 && id.startsWith(SHAPE_SEQ_PREFIX)) {
      present ??= presentShapeTypes(records)
      if (present.has(id.slice(SHAPE_SEQ_PREFIX.length))) return BOARD_CLIENT_TOO_OLD
      continue
    }
    return BOARD_CLIENT_TOO_OLD
  }
  return null
}

/** Validate a connecting session's schema and track any missing additive v0 shape types for live eviction. */
export function registerBoardSessionSchema(sessionId: string, schema: unknown, r: BoardRoom = boardRoom()): string | null {
  const refused = boardSchemaMismatch(schema, boardRecords(r))
  if (refused) {
    sessionMissingShapes.delete(sessionId)
    return refused
  }
  const missing = missingAdditiveShapeTypes(schema)
  if (missing.length > 0) sessionMissingShapes.set(sessionId, new Set(missing))
  else sessionMissingShapes.delete(sessionId)
  return null
}

export type ImportResult = { ok: true; imported: number } | { ok: false; status: number; error: string }

const DOCUMENT_TYPES = new Set(["document", "page", "shape", "binding", "asset"])

/**
 * Load a device's legacy board into an empty room. `getSnapshot(store)`'s
 * `{document:{store,schema}}` or a bare `{store,schema}`. Serialized on one
 * chain with the empty check inside it: when the Mac and the iPad import at
 * once, one wins and the other gets 409 board_not_empty.
 */
export function importBoard(snapshot: unknown, r: BoardRoom = boardRoom()): Promise<ImportResult> {
  const run = importChain.then(() => importNow(snapshot, r))
  importChain = run.catch(() => undefined)
  return run
}

function importNow(snapshot: unknown, r: BoardRoom): ImportResult {
  if (boardRecords(r).some((rec) => rec.typeName === "shape")) return { ok: false, status: 409, error: "board_not_empty" }
  const snap = (snapshot as { document?: unknown }).document ?? snapshot
  const { store, schema } = snap as { store?: unknown; schema?: unknown }
  if (!store || typeof store !== "object" || !schema || typeof schema !== "object") return { ok: false, status: 400, error: "bad_snapshot" }
  // After the empty check, so a refused import writes no asset files.
  externalizeDataUrls(store as Record<string, unknown>)
  const docs: Record<string, BoardRecord> = {}
  for (const [id, rec] of Object.entries(store as Record<string, BoardRecord>)) {
    if (rec && typeof rec === "object" && DOCUMENT_TYPES.has(rec.typeName)) docs[id] = rec
  }
  try {
    // Migrate to our schema, then validate every record before anything is written.
    const migrated = boardSchema.migrateStoreSnapshot({ store: docs, schema } as never)
    if (migrated.type !== "success") return { ok: false, status: 400, error: "bad_snapshot" }
    const records = Object.values(migrated.value) as unknown as BoardRecord[]
    for (const rec of records) boardSchema.types[rec.typeName as TLRecord["typeName"]].validate(rec)
    r.loadSnapshot({ store: migrated.value, schema: boardSchema.serialize() })
    return { ok: true, imported: records.filter((x) => x.typeName === "shape").length }
  } catch (err) {
    companionLog(`board import refused: ${(err as Error)?.message ?? String(err)}`.slice(0, 300))
    return { ok: false, status: 400, error: "bad_snapshot" }
  }
}

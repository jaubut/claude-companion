import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server, ServerWebSocket } from "bun"
import { CANVAS_MCP_TOOLS, createCanvasMcpHandler, executeCanvasMcpTool } from "../lib/canvas-mcp"
import { renderCanvasSnapshotPng } from "../lib/canvas-event-snapshot"
import {
  CanvasDocumentSchema,
  CanvasDrawingLayerSchema,
  CanvasEdgeSchema,
  CanvasLaneMismatchError,
  CanvasLayoutSchema,
  CanvasMutationPayloadSchema,
  CanvasNodePayloadSchema,
  CanvasNodeSchema,
  CanvasRectSchema,
  ChecklistCardPayloadSchema,
  ChecklistItemSchema,
  ClientToServerMessageSchema,
  DiffCardPayloadSchema,
  DrawingUpsertedMutationSchema,
  EdgesUpsertedMutationSchema,
  FramePayloadSchema,
  ImageCardPayloadSchema,
  LaneActorQueue,
  NodesDeletedMutationSchema,
  NodesMovedMutationSchema,
  NodesUpsertedMutationSchema,
  NoteCardPayloadSchema,
  SequencedCanvasEventSchema,
  type ServerToClientMessage,
  ServerToClientMessageSchema,
  TerminalCardPayloadSchema,
  ViewportStateSchema,
  ViewportUpdatedMutationSchema,
  createCanvasEventLogStore,
  foldMutation,
} from "../lib/canvas-event-log"
import {
  createCanvasEventLogRoute,
  laneWsClose,
  laneWsMessage,
  laneWsOpen,
  matchLaneWsPath,
} from "./canvas-event-log"

interface TestWsData {
  laneId: string
}

const tmpRoot = mkdtempSync(join(tmpdir(), "cc-canvas-event-log-test-"))
const dbFilePath = join(tmpRoot, "canvas-event-log.sqlite")
const assetsDir = join(tmpRoot, "assets")

const db = new Database(dbFilePath)
const laneQueue = new LaneActorQueue()
const store = createCanvasEventLogStore({ db, laneQueue, assetsDir })
const mcp = createCanvasMcpHandler({ store })
const route = createCanvasEventLogRoute({ store, mcp })

let server: Server<TestWsData>
let baseUrl: string
let wsBaseUrl: string

beforeAll(async () => {
  // The process's first sharp text render pays libvips + fontconfig init (~1s on a cold CI runner);
  // pay it here so the < 500ms snapshot budget measures the render, not the one-time native init.
  await renderCanvasSnapshotPng({
    canvasId: "warmup",
    laneId: "warmup",
    title: "warmup",
    nodes: [
      {
        id: "warmup-note",
        parentFrameId: null,
        rect: { x: 0, y: 0, width: 120, height: 60 },
        zIndex: 0,
        payload: { kind: "noteCard", text: "warmup", color: "yellow" },
        updatedAt: 0,
      },
    ],
    edges: [],
    drawings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  })
  server = Bun.serve<TestWsData>({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url)
      const laneId = matchLaneWsPath(url.pathname)
      if (laneId) {
        const ok = srv.upgrade(req, { data: { laneId } })
        return ok ? undefined : new Response("Upgrade failed", { status: 500 })
      }
      const res = await route(req, url)
      return res ?? new Response("Not found", { status: 404 })
    },
    websocket: {
      open(ws: ServerWebSocket<TestWsData>) {
        laneWsOpen(ws, ws.data.laneId)
      },
      async message(ws: ServerWebSocket<TestWsData>, raw: string | Buffer) {
        await laneWsMessage(ws, ws.data.laneId, raw, store)
      },
      close(ws: ServerWebSocket<TestWsData>) {
        laneWsClose(ws, ws.data.laneId)
      },
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
  wsBaseUrl = `ws://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  db.close()
  rmSync(tmpRoot, { recursive: true, force: true })
})

describe("Milestone 1: Shared Zod Protocol & SQLite WAL Event Store", () => {
  test("exports and validates all Zod schemas in packages/protocol/src/canvas.ts", () => {
    expect(ViewportStateSchema.parse({ x: 10, y: -20, zoom: 1.5 })).toEqual({ x: 10, y: -20, zoom: 1.5 })
    expect(() => ViewportStateSchema.parse({ x: 0, y: 0, zoom: 0.05 })).toThrow()
    expect(CanvasRectSchema.parse({ x: 0, y: 0, width: 320, height: 240 })).toEqual({
      x: 0,
      y: 0,
      width: 320,
      height: 240,
    })
    expect(CanvasLayoutSchema.parse({})).toEqual({
      autoLayout: false,
      direction: "vertical",
      padding: 16,
      gap: 12,
    })

    const payloads = [
      FramePayloadSchema.parse({ kind: "frame", title: "Main", layout: { autoLayout: true } }),
      NoteCardPayloadSchema.parse({ kind: "noteCard", text: "Hello" }),
      DiffCardPayloadSchema.parse({
        kind: "diffCard",
        filename: "app.ts",
        oldContent: "const a = 1",
        newContent: "const a = 2",
      }),
      TerminalCardPayloadSchema.parse({
        kind: "terminalCard",
        command: "bun test",
        output: "PASS",
        exitCode: 0,
      }),
      ChecklistCardPayloadSchema.parse({
        kind: "checklistCard",
        title: "Plan",
        items: [ChecklistItemSchema.parse({ id: "i1", label: "Step 1", completed: true })],
      }),
      ImageCardPayloadSchema.parse({
        kind: "imageCard",
        assetId: "ast_1",
        caption: "Preview",
      }),
    ]
    for (const p of payloads) {
      expect(CanvasNodePayloadSchema.safeParse(p).success).toBe(true)
    }

    const node = CanvasNodeSchema.parse({
      id: "node-1",
      rect: { x: 0, y: 0, width: 200, height: 100 },
      payload: { kind: "noteCard", text: "Note" },
      updatedAt: 1000,
    })
    const edge = CanvasEdgeSchema.parse({
      id: "edge-1",
      sourceNodeId: "node-1",
      targetNodeId: "node-2",
    })
    const drawing = CanvasDrawingLayerSchema.parse({
      id: "draw-1",
      pkdrawingBase64: Buffer.from("stroke").toString("base64"),
      updatedAt: 1000,
    })
    const doc = CanvasDocumentSchema.parse({
      canvasId: "c1",
      laneId: "l1",
      title: "Doc",
      nodes: [node],
      edges: [edge],
      drawings: [drawing],
      viewport: { x: 0, y: 0, zoom: 1 },
    })
    expect(doc.nodes).toHaveLength(1)

    const mutations = [
      NodesUpsertedMutationSchema.parse({ type: "canvas.nodes.upserted", nodes: [node] }),
      NodesMovedMutationSchema.parse({ type: "canvas.nodes.moved", moves: [{ nodeId: "node-1", x: 50, y: 60 }] }),
      NodesDeletedMutationSchema.parse({ type: "canvas.nodes.deleted", nodeIds: ["node-1"] }),
      EdgesUpsertedMutationSchema.parse({ type: "canvas.edges.upserted", edges: [edge] }),
      DrawingUpsertedMutationSchema.parse({ type: "canvas.drawing.upserted", layer: drawing }),
      ViewportUpdatedMutationSchema.parse({
        type: "canvas.viewport.updated",
        viewport: { x: 1, y: 2, zoom: 1 },
        deviceId: "ipad-1",
      }),
    ]
    for (const m of mutations) {
      expect(CanvasMutationPayloadSchema.safeParse(m).success).toBe(true)
    }

    expect(
      SequencedCanvasEventSchema.safeParse({
        seq: 1,
        canvasId: "c1",
        laneId: "l1",
        eventId: "evt_1",
        actor: "agent",
        payload: mutations[0],
        createdAt: 1000,
      }).success,
    ).toBe(true)

    expect(
      ClientToServerMessageSchema.safeParse({
        kind: "hello",
        laneId: "l1",
        canvasId: "c1",
        lastSeenSeq: 0,
        deviceId: "dev1",
      }).success,
    ).toBe(true)
    expect(ServerToClientMessageSchema.safeParse({ kind: "pong" }).success).toBe(true)
  })

  test("1,000 concurrent writes through LaneActorQueue generate strictly monotonic seq with zero SQLITE_BUSY and compact snapshots every 100 events", async () => {
    const canvasId = "canvas-1000"
    const laneId = "lane-1000"
    store.ensureCanvas(canvasId, laneId, "Concurrency Stress Canvas")

    const totalWrites = 1000
    const writePromises = Array.from({ length: totalWrites }, (_, idx) => {
      const i = idx + 1
      return store.processMutationCommit(canvasId, laneId, `evt_concurrent_${i}`, `worker:${i % 8}`, {
        type: "canvas.nodes.upserted",
        nodes: [
          {
            id: `node_${i % 25}`,
            parentFrameId: null,
            rect: { x: i * 2, y: i * 3, width: 160, height: 90 },
            zIndex: i,
            payload: { kind: "noteCard", text: `Note #${i}`, color: "yellow" },
            updatedAt: Date.now(),
          },
        ],
      })
    })

    const events = await Promise.all(writePromises)
    expect(events).toHaveLength(totalWrites)

    const seqs = events.map((e) => e.seq)
    for (let i = 0; i < totalWrites; i++) {
      expect(seqs[i]).toBe(i + 1)
    }

    const row = store.getCanvasRow(canvasId)!
    expect(row.latest_seq).toBe(totalWrites)
    expect(row.snapshot_seq).toBe(totalWrites) // 1000 is a multiple of 100

    const snapshotDoc = CanvasDocumentSchema.parse(JSON.parse(row.snapshot_json))
    expect(snapshotDoc.nodes).toHaveLength(25)

    // Commit 5 more events (1001..1005) and verify snapshot_seq stays 1000 while latest_seq is 1005
    for (let extra = 1; extra <= 5; extra++) {
      await store.processMutationCommit(
        canvasId,
        laneId,
        `evt_extra_${extra}`,
        "worker:tail",
        {
          type: "canvas.nodes.upserted",
          nodes: [
            {
              id: `extra_node_${extra}`,
              parentFrameId: null,
              rect: { x: 10, y: 10, width: 100, height: 80 },
              zIndex: 1,
              payload: { kind: "noteCard", text: `Extra ${extra}`, color: "blue" },
              updatedAt: Date.now(),
            },
          ],
        },
      )
    }

    const afterExtraRow = store.getCanvasRow(canvasId)!
    expect(afterExtraRow.latest_seq).toBe(1005)
    expect(afterExtraRow.snapshot_seq).toBe(1000)

    // Hydrating from afterSeq = 0 returns the snapshot at 1000 + only the 5 tail events (1001..1005)
    const syncFromZero = store.syncCanvas(canvasId, 0)!
    expect(syncFromZero.latestSeq).toBe(1005)
    expect(syncFromZero.snapshot).toBeDefined()
    expect(syncFromZero.snapshot!.nodes).toHaveLength(25)
    expect(syncFromZero.events.map((e) => e.seq)).toEqual([1001, 1002, 1003, 1004, 1005])

    // Full materialized document has all 25 + 5 = 30 nodes with zero data loss
    const materialized = store.getMaterializedDocument(canvasId)!
    expect(materialized.nodes).toHaveLength(30)
  })

  test("idempotency check prevents duplicate insertion when matching event_id is supplied", async () => {
    const canvasId = "canvas-idempotent"
    const laneId = "lane-idempotent"
    store.ensureCanvas(canvasId, laneId, "Idempotency Test")

    const mutation = {
      type: "canvas.nodes.upserted" as const,
      nodes: [
        {
          id: "idem-node-1",
          parentFrameId: null,
          rect: { x: 10, y: 20, width: 150, height: 100 },
          zIndex: 0,
          payload: { kind: "noteCard" as const, text: "First Write", color: "green" as const },
          updatedAt: 12345,
        },
      ],
    }

    const [first, second, third] = await Promise.all([
      store.processMutationCommit(canvasId, laneId, "evt_dup_check_1", "agent:1", mutation),
      store.processMutationCommit(canvasId, laneId, "evt_dup_check_1", "agent:1", mutation),
      store.processMutationCommit(canvasId, laneId, "evt_dup_check_1", "agent:1", mutation),
    ])

    expect(first.seq).toBe(second.seq)
    expect(second.seq).toBe(third.seq)

    const countRow = db
      .prepare("SELECT COUNT(*) as cnt FROM canvas_events WHERE canvas_id = ?")
      .get(canvasId) as { cnt: number }
    expect(countRow.cnt).toBe(1)
  })

  test("foldMutation applies autoLayout frame solver and cascading child & edge deletion", () => {
    const initialDoc = {
      canvasId: "c-fold",
      laneId: "l-fold",
      title: "Fold Test",
      nodes: [],
      edges: [],
      drawings: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    }

    const withFrameAndChildren = foldMutation(initialDoc, {
      type: "canvas.nodes.upserted",
      nodes: [
        {
          id: "frame-1",
          parentFrameId: null,
          rect: { x: 100, y: 100, width: 400, height: 100 },
          zIndex: 0,
          payload: {
            kind: "frame",
            title: "Auto Frame",
            layout: { autoLayout: true, direction: "vertical", padding: 20, gap: 10 },
          },
          updatedAt: 1,
        },
        {
          id: "child-1",
          parentFrameId: "frame-1",
          rect: { x: 0, y: 0, width: 300, height: 80 },
          zIndex: 1,
          payload: { kind: "noteCard", text: "Header", color: "yellow" },
          updatedAt: 1,
        },
        {
          id: "child-2",
          parentFrameId: "frame-1",
          rect: { x: 0, y: 0, width: 300, height: 120 },
          zIndex: 2,
          payload: { kind: "noteCard", text: "Body", color: "blue" },
          updatedAt: 1,
        },
        {
          id: "outside-1",
          parentFrameId: null,
          rect: { x: 600, y: 100, width: 200, height: 100 },
          zIndex: 1,
          payload: { kind: "noteCard", text: "Sibling", color: "gray" },
          updatedAt: 1,
        },
      ],
    })

    const c1 = withFrameAndChildren.nodes.find((n) => n.id === "child-1")!
    const c2 = withFrameAndChildren.nodes.find((n) => n.id === "child-2")!
    const f1 = withFrameAndChildren.nodes.find((n) => n.id === "frame-1")!

    // Child 1 placed at padding (20, 20); Child 2 placed at (20, 20 + 80 + 10 = 110)
    expect(c1.rect.x).toBe(20)
    expect(c1.rect.y).toBe(20)
    expect(c2.rect.x).toBe(20)
    expect(c2.rect.y).toBe(110)
    // Frame height expands to at least currentOffset (110 + 120 + 10 = 240) + padding (20) = 260
    expect(f1.rect.height).toBe(260)

    const withEdges = foldMutation(withFrameAndChildren, {
      type: "canvas.edges.upserted",
      edges: [
        { id: "e-child-outside", sourceNodeId: "child-2", targetNodeId: "outside-1", style: "solid" },
      ],
    })
    expect(withEdges.edges).toHaveLength(1)

    // Delete frame-1 with cascadeChildren: true -> removes frame-1, child-1, child-2, and e-child-outside
    const afterDelete = foldMutation(withEdges, {
      type: "canvas.nodes.deleted",
      nodeIds: ["frame-1"],
      edgeIds: [],
      cascadeChildren: true,
    })
    expect(afterDelete.nodes.map((n) => n.id)).toEqual(["outside-1"])
    expect(afterDelete.edges).toEqual([])
  })
})

describe("Milestone 2: HTTP & WebSocket /ws/lanes/:laneId Sync Pipeline", () => {
  test("HTTP POST /api/canvases, POST /api/canvases/:id/events, GET /api/canvases/:id/sync, and asset upload/download", async () => {
    const canvasId = "canvas-http-sync"
    const laneId = "lane-http-sync"

    // 404 before creation
    const notFoundRes = await fetch(`${baseUrl}/api/canvases/nonexistent-canvas/sync?afterSeq=0`)
    expect(notFoundRes.status).toBe(404)

    // Create canvas
    const createRes = await fetch(`${baseUrl}/api/canvases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId, laneId, title: "HTTP Sync Canvas" }),
    })
    expect(createRes.status).toBe(200)

    // Commit event via REST
    const commitRes = await fetch(`${baseUrl}/api/canvases/${canvasId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt_http_1",
        laneId,
        actor: "user:ipad",
        mutation: {
          type: "canvas.nodes.upserted",
          nodes: [
            {
              id: "http-node-1",
              rect: { x: 40, y: 50, width: 200, height: 100 },
              payload: { kind: "noteCard", text: "Via REST", color: "pink" },
              updatedAt: Date.now(),
            },
          ],
        },
      }),
    })
    expect(commitRes.status).toBe(200)
    const commitJson = (await commitRes.json()) as { ok: boolean; seq: number }
    expect(commitJson.ok).toBe(true)
    expect(commitJson.seq).toBeGreaterThan(0)

    // Sync from afterSeq=0 -> includes snapshot + events
    const syncRes = await fetch(`${baseUrl}/api/canvases/${canvasId}/sync?afterSeq=0`)
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as {
      latestSeq: number
      snapshot?: { canvasId: string }
      events: Array<{ eventId: string }>
    }
    expect(syncJson.latestSeq).toBe(commitJson.seq)
    expect(syncJson.snapshot?.canvasId).toBe(canvasId)
    expect(syncJson.events.map((e) => e.eventId)).toEqual(["evt_http_1"])

    // Upload binary asset via multipart/form-data
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    )
    const form = new FormData()
    form.append("file", new File([pngBytes], "tiny.png", { type: "image/png" }))
    const assetRes = await fetch(`${baseUrl}/api/canvases/${canvasId}/assets`, {
      method: "POST",
      body: form,
    })
    expect(assetRes.status).toBe(200)
    const assetJson = (await assetRes.json()) as { assetId: string; mimeType: string; byteSize: number }
    expect(assetJson.assetId).toMatch(/^ast_/)
    expect(assetJson.mimeType).toBe("image/png")
    expect(assetJson.byteSize).toBe(pngBytes.byteLength)

    // Fetch binary asset back
    const getAssetRes = await fetch(`${baseUrl}/api/assets/${assetJson.assetId}`)
    expect(getAssetRes.status).toBe(200)
    expect(getAssetRes.headers.get("content-type")).toBe("image/png")
    expect(Buffer.compare(Buffer.from(await getAssetRes.arrayBuffer()), pngBytes)).toBe(0)
  })

  test("a canvas stays on its lane; event ids are per canvas; uploads are raster images on an existing canvas", async () => {
    const canvasId = "canvas-lane-a"
    store.ensureCanvas(canvasId, "lane-a", "Lane A")
    const mutation = { type: "canvas.viewport.updated" as const, viewport: { x: 0, y: 0, zoom: 1 }, deviceId: "d" }

    await expect(store.processMutationCommit(canvasId, "lane-b", "evt_lane_1", "x", mutation)).rejects.toBeInstanceOf(
      CanvasLaneMismatchError,
    )
    const httpRes = await fetch(`${baseUrl}/api/canvases/${canvasId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ laneId: "lane-b", mutation }),
    })
    expect(httpRes.status).toBe(409)

    const ws = new WebSocket(`${wsBaseUrl}/ws/lanes/lane-b`)
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = (e) => reject(e)
    })
    const errors: ServerToClientMessage[] = []
    const twoErrors = new Promise<void>((resolve) => {
      ws.onmessage = (evt) => {
        errors.push(JSON.parse(String(evt.data)) as ServerToClientMessage)
        if (errors.length === 2) resolve()
      }
    })
    ws.send(JSON.stringify({ kind: "hello", laneId: "lane-b", canvasId, lastSeenSeq: 0, deviceId: "d" }))
    ws.send(JSON.stringify({ kind: "commit", eventId: "evt_lane_2", canvasId, laneId: "lane-a", actor: "x", mutation }))
    await twoErrors
    expect(errors.map((m) => (m.kind === "error" ? m.code : m.kind))).toEqual(["LANE_MISMATCH", "LANE_MISMATCH"])
    ws.close()
    expect(store.getCanvasRow(canvasId)!.latest_seq).toBe(0)

    // The same event id on two canvases is two events.
    store.ensureCanvas("canvas-lane-a2", "lane-a", "Lane A2")
    const e1 = await store.processMutationCommit(canvasId, "lane-a", "evt_shared", "x", mutation)
    const e2 = await store.processMutationCommit("canvas-lane-a2", "lane-a", "evt_shared", "x", mutation)
    expect(e2.seq).not.toBe(e1.seq)
    expect(e2.canvasId).toBe("canvas-lane-a2")

    const html = await fetch(`${baseUrl}/api/canvases/${canvasId}/assets`, {
      method: "POST",
      headers: { "Content-Type": "text/html" },
      body: "<script>alert(1)</script>",
    })
    expect(html.status).toBe(415)
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
    const noCanvas = await fetch(`${baseUrl}/api/canvases/no-such-canvas/assets`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: png,
    })
    expect(noCanvas.status).toBe(404)
    expect(store.getCanvasRow("no-such-canvas")).toBeNull()
  })

  test("WebSocket disconnect/reconnect with lastSeenSeq receives missing events in a single welcome frame without missing mid-flight mutations", async () => {
    const canvasId = "canvas-ws-reconnect"
    const laneId = "lane-ws-reconnect"
    store.ensureCanvas(canvasId, laneId, "WS Catch-Up Canvas")

    const connectClient = () => {
      const messages: ServerToClientMessage[] = []
      const waiters: Array<(msg: ServerToClientMessage) => boolean> = []
      const ws = new WebSocket(`${wsBaseUrl}/ws/lanes/${laneId}`)
      const opened = new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = (e) => reject(e)
      })
      ws.onmessage = (evt) => {
        const msg = JSON.parse(String(evt.data)) as ServerToClientMessage
        messages.push(msg)
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!(msg)) waiters.splice(i, 1)
        }
      }
      const waitFor = <K extends ServerToClientMessage["kind"]>(
        kind: K,
        pred?: (m: Extract<ServerToClientMessage, { kind: K }>) => boolean,
      ): Promise<Extract<ServerToClientMessage, { kind: K }>> => {
        const existing = messages.find(
          (m): m is Extract<ServerToClientMessage, { kind: K }> =>
            m.kind === kind && (!pred || pred(m as Extract<ServerToClientMessage, { kind: K }>)),
        )
        if (existing) return Promise.resolve(existing)
        return new Promise((resolve) => {
          waiters.push((m) => {
            if (m.kind === kind && (!pred || pred(m as Extract<ServerToClientMessage, { kind: K }>))) {
              resolve(m as Extract<ServerToClientMessage, { kind: K }>)
              return true
            }
            return false
          })
        })
      }
      return { ws, opened, messages, waitFor }
    }

    // 1. Client 1 connects, sends ping & hello(lastSeenSeq: 0), commits 2 events
    const client1 = connectClient()
    await client1.opened

    client1.ws.send(JSON.stringify({ kind: "ping" }))
    expect((await client1.waitFor("pong")).kind).toBe("pong")

    client1.ws.send(
      JSON.stringify({
        kind: "hello",
        laneId,
        canvasId,
        lastSeenSeq: 0,
        deviceId: "ipad-pro-1",
      }),
    )
    const initialWelcome = await client1.waitFor("welcome")
    expect(initialWelcome.snapshot?.canvasId).toBe(canvasId)
    expect(initialWelcome.replayEvents).toEqual([])

    // Commit 2 events over WS
    for (const n of [1, 2]) {
      client1.ws.send(
        JSON.stringify({
          kind: "commit",
          eventId: `evt_ws_${n}`,
          canvasId,
          laneId,
          actor: "user:ipad-pro-1",
          mutation: {
            type: "canvas.nodes.upserted",
            nodes: [
              {
                id: `ws-node-${n}`,
                rect: { x: n * 100, y: 50, width: 160, height: 90 },
                payload: { kind: "noteCard", text: `WS Note ${n}`, color: "yellow" },
                updatedAt: Date.now(),
              },
            ],
          },
        }),
      )
    }

    const ack2 = await client1.waitFor("ack", (a) => a.eventId === "evt_ws_2")
    const lastSeenSeqBeforeDisconnect = ack2.seq

    // 2. Client 1 disconnects
    client1.ws.close()

    // 3. While disconnected, 3 events are committed (2 complete, 1 mid-flight right as Client 1 reconnects)
    await store.processMutationCommit(canvasId, laneId, "evt_offline_1", "agent:bg", {
      type: "canvas.nodes.upserted",
      nodes: [
        {
          id: "ws-node-3",
          rect: { x: 300, y: 50, width: 160, height: 90 },
          payload: { kind: "noteCard", text: "Offline 1", color: "blue" },
          updatedAt: Date.now(),
        },
      ],
    })
    await store.processMutationCommit(canvasId, laneId, "evt_offline_2", "agent:bg", {
      type: "canvas.nodes.upserted",
      nodes: [
        {
          id: "ws-node-4",
          rect: { x: 400, y: 50, width: 160, height: 90 },
          payload: { kind: "noteCard", text: "Offline 2", color: "green" },
          updatedAt: Date.now(),
        },
      ],
    })

    // Enqueue a mid-flight mutation right before reconnecting client sends hello
    const midFlightPromise = store.processMutationCommit(canvasId, laneId, "evt_midflight_3", "agent:bg", {
      type: "canvas.nodes.upserted",
      nodes: [
        {
          id: "ws-node-5",
          rect: { x: 500, y: 50, width: 160, height: 90 },
          payload: { kind: "noteCard", text: "Mid-flight 3", color: "pink" },
          updatedAt: Date.now(),
        },
      ],
    })

    // 4. Client reconnects supplying lastSeenSeq = lastSeenSeqBeforeDisconnect
    const reconnected = connectClient()
    await reconnected.opened
    reconnected.ws.send(
      JSON.stringify({
        kind: "hello",
        laneId,
        canvasId,
        lastSeenSeq: lastSeenSeqBeforeDisconnect,
        deviceId: "ipad-pro-1",
      }),
    )

    const [midFlightEv, catchupWelcome] = await Promise.all([midFlightPromise, reconnected.waitFor("welcome")])
    expect(catchupWelcome.latestSeq).toBe(midFlightEv.seq)
    expect(catchupWelcome.snapshot).toBeUndefined() // Delta catch-up only since lastSeenSeq >= snapshot_seq
    expect(catchupWelcome.replayEvents.map((e) => e.eventId)).toEqual([
      "evt_offline_1",
      "evt_offline_2",
      "evt_midflight_3",
    ])
    reconnected.ws.close()
  })
})

describe("Milestone 3: 7 MCP canvas.* Tools & Headless Snapshot Engine", () => {
  test("lists all 7 MCP tools and executes full spatial placement + headless snapshot_png in < 500ms", async () => {
    const mcpCall = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/api/mcp/canvas`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as {
        result?: {
          tools?: Array<{ name: string }>
          structuredContent?: Record<string, unknown>
          content?: Array<{ type: string; data?: string; text?: string; mimeType?: string }>
          isError?: boolean
        }
      }
    }

    const listRes = await mcpCall("tools/list")
    expect(listRes.result?.tools?.map((t) => t.name)).toEqual(CANVAS_MCP_TOOLS.map((t) => t.name))
    expect(listRes.result?.tools).toHaveLength(7)

    const canvasId = "canvas-mcp-suite"

    // 1. canvas_upsert_nodes: Outer autoLayout frame + noteCard + diffCard + terminalCard + checklistCard
    const upsertRes = (await executeCanvasMcpTool(
      "canvas_upsert_nodes",
      {
        canvasId,
        nodes: [
          {
            id: "frame-main",
            parentFrameId: null,
            rect: { x: 40, y: 40, width: 420, height: 200 },
            zIndex: 0,
            payload: {
              kind: "frame",
              title: "Architecture Sprint",
              layout: { autoLayout: true, direction: "vertical", padding: 16, gap: 12 },
            },
            updatedAt: Date.now(),
          },
          {
            id: "card-note",
            parentFrameId: "frame-main",
            rect: { x: 0, y: 0, width: 380, height: 70 },
            zIndex: 1,
            payload: { kind: "noteCard", text: "Context Summary: SQLite WAL Event Store", color: "yellow" },
            updatedAt: Date.now(),
          },
          {
            id: "card-diff",
            parentFrameId: "frame-main",
            rect: { x: 0, y: 0, width: 380, height: 110 },
            zIndex: 2,
            payload: {
              kind: "diffCard",
              filename: "server/lib/canvas-event-log.ts",
              oldContent: "const mode = 'DELETE'",
              newContent: "const mode = 'WAL'",
              language: "typescript",
            },
            updatedAt: Date.now(),
          },
          {
            id: "card-term",
            parentFrameId: "frame-main",
            rect: { x: 0, y: 0, width: 380, height: 90 },
            zIndex: 3,
            payload: {
              kind: "terminalCard",
              command: "bun test server/routes/canvas-event-log.test.ts",
              output: "5 pass, 0 fail",
              exitCode: 0,
              isRunning: false,
            },
            updatedAt: Date.now(),
          },
          {
            id: "card-check",
            parentFrameId: null,
            rect: { x: 520, y: 40, width: 320, height: 160 },
            zIndex: 1,
            payload: {
              kind: "checklistCard",
              title: "Milestones",
              items: [
                { id: "m1", label: "M1: SQLite WAL Store", completed: true },
                { id: "m2", label: "M2: WS Sync Pipeline", completed: true },
                { id: "m3", label: "M3: 7 MCP Tools + Snapshot", completed: true },
              ],
            },
            updatedAt: Date.now(),
          },
        ],
      },
      { store },
    )) as { ok: true; seq: number }
    expect(upsertRes.ok).toBe(true)

    // 2. canvas_connect_nodes
    const connectRes = (await executeCanvasMcpTool(
      "canvas_connect_nodes",
      {
        canvasId,
        edges: [
          {
            id: "edge-main-check",
            sourceNodeId: "frame-main",
            targetNodeId: "card-check",
            label: "verifies",
            style: "dashed",
          },
        ],
      },
      { store },
    )) as { ok: true; seq: number }
    expect(connectRes.ok).toBe(true)

    // 3. canvas_move_nodes
    const moveRes = (await executeCanvasMcpTool(
      "canvas_move_nodes",
      {
        canvasId,
        moves: [{ nodeId: "card-check", x: 540, y: 60, zIndex: 5 }],
      },
      { store },
    )) as { ok: true; seq: number }
    expect(moveRes.ok).toBe(true)

    // 4. canvas_set_drawing
    const strokeJson = JSON.stringify({
      strokes: [
        {
          points: [
            { x: 60, y: 60 },
            { x: 180, y: 95 },
            { x: 260, y: 75 },
          ],
        },
      ],
    })
    const drawingRes = (await executeCanvasMcpTool(
      "canvas_set_drawing",
      {
        canvasId,
        layer: {
          id: "drawing-top",
          frameId: null,
          pkdrawingBase64: Buffer.from(strokeJson, "utf8").toString("base64"),
          updatedAt: Date.now(),
        },
      },
      { store },
    )) as { ok: true; seq: number }
    expect(drawingRes.ok).toBe(true)

    // 5. canvas_get_state
    const stateWithDrawings = await executeCanvasMcpTool(
      "canvas_get_state",
      { canvasId, includeDrawings: true },
      { store },
    )
    const parsedState = CanvasDocumentSchema.parse(stateWithDrawings)
    expect(parsedState.nodes).toHaveLength(5)
    expect(parsedState.edges).toHaveLength(1)
    expect(parsedState.drawings).toHaveLength(1)
    const movedChecklist = parsedState.nodes.find((n) => n.id === "card-check")!
    expect(movedChecklist.rect.x).toBe(540)
    expect(movedChecklist.rect.y).toBe(60)

    const stateWithoutDrawings = CanvasDocumentSchema.parse(
      await executeCanvasMcpTool("canvas_get_state", { canvasId, includeDrawings: false }, { store }),
    )
    expect(stateWithoutDrawings.drawings).toHaveLength(0)

    // 6. canvas_snapshot_png (Headless fallback in < 500ms)
    const t0 = performance.now()
    const snapRpc = await mcpCall("tools/call", {
      name: "canvas_snapshot_png",
      arguments: { canvasId, scale: 1 },
    })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(500)

    const imageBase64 = snapRpc.result?.structuredContent?.imageBase64 as string
    expect(typeof imageBase64).toBe("string")
    const pngBuf = Buffer.from(imageBase64, "base64")
    // Verify PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
    expect(pngBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
    expect(pngBuf.byteLength).toBeGreaterThan(200)

    // 7. canvas_delete_elements
    const deleteRes = (await executeCanvasMcpTool(
      "canvas_delete_elements",
      {
        canvasId,
        nodeIds: ["frame-main"],
        cascadeChildren: true,
      },
      { store },
    )) as { ok: true; seq: number }
    expect(deleteRes.ok).toBe(true)

    const afterDeleteState = CanvasDocumentSchema.parse(
      await executeCanvasMcpTool("canvas_get_state", { canvasId }, { store }),
    )
    expect(afterDeleteState.nodes.map((n) => n.id)).toEqual(["card-check"])
    expect(afterDeleteState.edges).toEqual([])
  })

  test("canvas_snapshot_png uses active Apple client capture_snapshot primary route when connected, and falls back to headless otherwise", async () => {
    const canvasId = "canvas-client-snap"
    const laneId = "lane-client-snap"
    store.ensureCanvas(canvasId, laneId, "Client Snapshot Canvas")

    const expectedClientBase64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64")

    const ws = new WebSocket(`${wsBaseUrl}/ws/lanes/${laneId}`)
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = (e) => reject(e)
    })

    ws.onmessage = (evt) => {
      const msg = JSON.parse(String(evt.data)) as ServerToClientMessage
      if (msg.kind === "capture_snapshot") {
        ws.send(
          JSON.stringify({
            kind: "snapshot_response",
            requestId: msg.requestId,
            canvasId: msg.canvasId,
            imageBase64: expectedClientBase64,
          }),
        )
      }
    }

    const snapResult = (await executeCanvasMcpTool(
      "canvas_snapshot_png",
      { canvasId, scale: 2 },
      { store },
    )) as { imageBase64: string }
    expect(snapResult.imageBase64).toBe(expectedClientBase64)

    ws.close()
  })
})

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The board room end to end on real sqlite (canvas-board-sync Verify 1 + 2):
// a scripted sync client (scripts/board-probe.ts) on an ephemeral port, the
// board MCP over HTTP, boardWrite, and a close/reopen on the same db.

const dir = mkdtempSync(join(tmpdir(), "cc-board-room-"))
process.env.COMPANION_DB_PATH = join(dir, "companion.db")
process.env.COMPANION_AUTH_TOKEN ||= "board-test-token-0123456789abcdef"

const { checkBearer, getAuthToken } = await import("./auth")
const { BOARD_CLIENT_TOO_OLD, boardPresence, boardRecords, boardRoom, closeBoardRoom, importBoard } = await import("./board-room")
const { LIVE_FRAME_TYPE, boardSchema, liveFrameProps } = await import("./board-schema")
// @internal in 5.6.0's types, exported at runtime (TLSyncClient sends it in `connect`).
const { ClientWebSocketAdapter, TLSyncClient, getTlsyncProtocolVersion } = await import("@tldraw/sync-core") as unknown as {
  ClientWebSocketAdapter: new (getUri: () => string) => import("@tldraw/sync-core").TLPersistentClientSocket<never, never> & { close(): void }
  TLSyncClient: typeof import("@tldraw/sync-core").TLSyncClient
  getTlsyncProtocolVersion(): number
}
const { boardRead, boardWrite } = await import("./board-tools")
const { createBoardRoute } = await import("../routes/board")
const { boardClose, boardMessage, boardOpen, boardSockets, closeBoardSockets, parseBoardConnectMessage } = await import("../wiring/board")
const { WS_IDLE_TIMEOUT_S, shutdownWebSockets, websocket } = await import("../ws")
const { connectBoardProbe } = await import("../../scripts/board-probe")
type WsData = import("../state").WsData

// The cached token: another test file may have read the env first.
const TOKEN = getAuthToken()
const route = createBoardRoute({ enabled: () => true })
const server = Bun.serve<WsData>({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req, srv) {
    const url = new URL(req.url)
    if (!checkBearer(req)) return new Response("unauthorized", { status: 401 })
    if (url.pathname === "/api/board/sync") {
      const sessionId = url.searchParams.get("sessionId") ?? ""
      return srv.upgrade(req, { data: { id: sessionId, board: { sessionId } } }) ? undefined : new Response("no", { status: 500 })
    }
    return (await route(req, url)) ?? new Response("nf", { status: 404 })
  },
  websocket: { open: boardOpen, message: boardMessage, close: boardClose },
})
const base = `http://127.0.0.1:${server.port}`
afterAll(() => { server.stop(true); closeBoardRoom() })

async function mcp(method: string, params: Record<string, unknown>, caller = "test:mcp"): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/api/mcp/board`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "X-Board-Caller": caller },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(5000),
  })
  return await res.json() as Record<string, unknown>
}
const structured = (r: Record<string, unknown>) => (r.result as { structuredContent: Record<string, unknown> }).structuredContent

describe("board room realtime (probe ↔ MCP / boardWrite)", () => {
  const timings: Record<string, number> = {}
  let probe: Awaited<ReturnType<typeof connectBoardProbe>>
  let a = ""

  test("(a) a probe note is visible to board_read over MCP within 1 s", async () => {
    probe = await connectBoardProbe({ url: base, token: TOKEN, user: "Jeremie · Probe" })
    const t0 = performance.now()
    a = probe.note("probe-A", 100, 100)
    for (;;) {
      const shapes = structured(await mcp("tools/call", { name: "board_read", arguments: {} })).shapes as Array<{ id: string; text?: string }>
      if (shapes.some((s) => s.id === a && s.text === "probe-A")) break
      if (performance.now() - t0 > 1000) throw new Error("probe-A not read within 1 s")
      await Bun.sleep(10)
    }
    timings.a = performance.now() - t0
    expect(timings.a).toBeLessThanOrEqual(1000)
  })

  test("(b) boardWrite note + arrow reaches the probe (shape, arrow, 2 bindings) within 1 s", async () => {
    const t0 = performance.now()
    const out = await boardWrite([{ op: "create", type: "note", id: "shape:brainB", text: "brain-B", x: 400, y: 100 }, { op: "create", type: "arrow", from: a, to: "shape:brainB" }], "zettlab:brain")
    expect(out.ids).toHaveLength(4)
    timings.b = await probe.waitFor((recs) => recs.some((r) => r.id === "shape:brainB" && (r.meta as { by?: string }).by === "zettlab:brain")
      && recs.filter((r) => r.typeName === "binding").length === 2 && recs.some((r) => r.typeName === "shape" && r.type === "arrow"))
    timings.b = performance.now() - t0
    expect(timings.b).toBeLessThanOrEqual(1000)
  })

  test("(c) a live-frame write with html reaches the probe's props.html", async () => {
    const t0 = performance.now()
    await mcp("tools/call", { name: "board_write", arguments: { ops: [{ op: "create", type: "live-frame", id: "shape:frame1", html: "<p>hi</p>", title: "Hi", x: 0, y: 600 }] } })
    await probe.waitFor((recs) => recs.some((r) => r.id === "shape:frame1" && (r.props as { html?: string }).html === "<p>hi</p>"))
    timings.c = performance.now() - t0
    expect(timings.c).toBeLessThanOrEqual(1000)
  })

  test("(d) deleting A removes the bindings to A on the probe (the arrow's other end stays bound)", async () => {
    const t0 = performance.now()
    await boardWrite([{ op: "delete", id: a }], "test")
    const bindings = (recs: Array<{ typeName: string; toId?: unknown }>) => recs.filter((r) => r.typeName === "binding")
    await probe.waitFor((recs) => !recs.some((r) => r.id === a) && bindings(recs).length === 1 && !bindings(recs).some((b) => b.toId === a))
    timings.d = performance.now() - t0
    expect(bindings(boardRecords()).map((b) => b.toId)).toEqual(["shape:brainB"])
    expect(timings.d).toBeLessThanOrEqual(1000)
  })

  test("(e) probe presence selection → read focus returns it and presence[0].selection", async () => {
    const t0 = performance.now()
    probe.presence(["shape:brainB"])
    while (boardPresence().length === 0) {
      if (performance.now() - t0 > 1000) throw new Error("presence not seen within 1 s")
      await Bun.sleep(10)
    }
    timings.e = performance.now() - t0
    const read = boardRead({ focus: true })
    expect(read.shapes.map((s) => s.id)).toEqual(["shape:brainB"])
    expect(read.presence[0]!.selection).toEqual(["shape:brainB"])
    expect(read.presence[0]!.user).toBe("Jeremie · Probe")
    // No x/y: placed 80 px right of the selection (note at x 400, 200 wide).
    const placed = await boardWrite([{ op: "create", type: "note", text: "beside" }], "test")
    const view = boardRead({ ids: [placed.ids[0]!] }).shapes[0]!
    expect(view.x).toBe(680)
    expect(view.y).toBe(100)
    console.log(`board realtime timings (ms): ${Object.entries(timings).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(" ")}`)
    probe.close()
  })

  test("a restart keeps the shapes (same COMPANION_DB_PATH)", async () => {
    const before = boardRecords().filter((r) => r.typeName === "shape").map((r) => r.id).sort()
    expect(before.length).toBeGreaterThan(0)
    closeBoardRoom()
    expect(boardRecords(boardRoom()).filter((r) => r.typeName === "shape").map((r) => r.id).sort()).toEqual(before)
  })

  test("import: refused once the board has shapes; concurrent imports into an empty room → one wins", async () => {
    expect(await importBoard({ store: {}, schema: {} })).toEqual({ ok: false, status: 409, error: "board_not_empty" })
    await boardWrite(boardRecords().filter((r) => r.typeName === "shape" && String(r.parentId).startsWith("page:")).map((r) => ({ op: "delete" as const, id: r.id })), "test")
    const page = { id: "page:p1", typeName: "page", name: "Mine", index: "a1", meta: {} }
    const doc = { id: "document:document", typeName: "document", gridSize: 10, name: "", meta: {} }
    const { buildShape } = await import("./board-records")
    const sticky = buildShape({ type: "note", parentId: "page:p1", index: "a1", x: 1, y: 2, text: "old", by: "mac" })
    const schema = (await import("./board-schema")).boardSchema.serialize()
    const snap = { document: { store: { [page.id]: page, [doc.id]: doc, [sticky.id]: sticky, "camera:x": { id: "camera:x", typeName: "camera" } }, schema } }
    const [r1, r2] = await Promise.all([importBoard(snap), importBoard(snap)])
    expect([r1, r2].filter((r) => r.ok)).toEqual([{ ok: true, imported: 1 }])
    expect([r1, r2].filter((r) => !r.ok)).toEqual([{ ok: false, status: 409, error: "board_not_empty" }])
    expect(boardRead({}).shapes.map((s) => s.text)).toEqual(["old"])
  })
})

describe("board sync schema negotiation, key-order, keepalive & 1012 shutdown", () => {
  const ours = () => boardSchema.serialize()
  const preS1Serialized = () => {
    const s = ours()
    delete s.sequences["com.tldraw.shape.ui-block"]
    delete s.sequences["com.tldraw.shape.auto-layout-frame"]
    return s
  }

  /** A raw sync connect with `schema` → the first server message type, or the close. */
  function connect(schema: unknown, typeLast = false): Promise<{ type?: string; code?: number; reason?: string }> {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/board/sync?token=${TOKEN}&sessionId=s${crypto.randomUUID().slice(0, 8)}`)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer")), 5000)
      ws.onopen = () => {
        const payload = typeLast
          ? `  ${JSON.stringify({ connectRequestId: "c1", schema, protocolVersion: getTlsyncProtocolVersion(), lastServerClock: 0, type: "connect" })}`
          : JSON.stringify({ type: "connect", connectRequestId: "c1", schema, protocolVersion: getTlsyncProtocolVersion(), lastServerClock: 0 })
        ws.send(payload)
      }
      ws.onmessage = (e) => { clearTimeout(timer); ws.onclose = null; ws.close(); resolve({ type: (JSON.parse(String(e.data)) as { type: string }).type }) }
      ws.onclose = (e) => { clearTimeout(timer); resolve({ code: e.code, reason: e.reason }) }
    })
  }

  test("equal schema → connected (regardless of JSON key order or leading whitespace)", async () => {
    expect(parseBoardConnectMessage('  {"connectRequestId":"c1","schema":{"schemaVersion":2},"type":"connect"}')?.schema).toEqual({ schemaVersion: 2 })
    expect(parseBoardConnectMessage('{"type":"push","diff":{}}')).toBeNull()
    expect(await connect(ours(), false)).toEqual({ type: "connect" })
    expect(await connect(ours(), true)).toEqual({ type: "connect" })
  })

  test("pre-S1 client (missing ui-block / auto-layout-frame) syncs, flushes mid-session offline notes on reconnect, and is evicted on first ui-block", async () => {
    expect(await connect(preS1Serialized(), true)).toEqual({ type: "connect" })

    // Real TLSyncClient on a pre-S1 store: connects, loses /api/board/sync, creates sticky notes +
    // red arrow while offline (`speculativeChanges`), then reconnects and flushes them to companion.db.
    const { Store } = await import("@tldraw/store")
    const { atom } = await import("@tldraw/state")
    const { createTLSchema, defaultShapeSchemas } = await import("@tldraw/tlschema")
    const { buildArrowBindings, buildShape } = await import("./board-records")
    const preS1Schema = createTLSchema({ shapes: { ...defaultShapeSchemas, [LIVE_FRAME_TYPE]: { props: liveFrameProps } } })
    const store = new Store({
      schema: preS1Schema as never,
      props: { defaultName: "", assets: { upload: async () => ({ src: "" }), resolve: () => null, remove: async () => {} }, onMount: () => {} },
    })

    const sessionId = `pres1_${crypto.randomUUID().slice(0, 8)}`
    let gateOffline = false
    const sock = new ClientWebSocketAdapter(() => {
      if (gateOffline) throw new Error("simulated wireguard offline")
      return `${base.replace("http", "ws")}/api/board/sync?token=${TOKEN}&sessionId=${sessionId}&storeId=${store.id}`
    })
    let syncError: string | null = null
    const readSyncError = () => syncError
    let client!: InstanceType<typeof TLSyncClient>
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pre-S1 initial sync timeout")), 3000)
      client = new TLSyncClient({
        store: store as never,
        socket: sock,
        presence: atom("p", null),
        presenceMode: atom("pm", "full" as const),
        onLoad: () => { clearTimeout(timer); resolve() },
        onSyncError: (r) => { syncError = r; clearTimeout(timer); reject(new Error(r)) },
      })
    })

    // Drop the sync socket and hold it offline while local notes + red arrow are created.
    gateOffline = true
    ;(sock as unknown as { _closeSocket(): void })._closeSocket()
    expect(sock.connectionStatus).toBe("offline")

    const pageId = (store.allRecords() as Array<{ id: string; typeName: string }>).find((r) => r.typeName === "page")!.id
    const n1 = buildShape({ type: "note", id: "shape:unsynced1", parentId: pageId, index: "a2", x: 50, y: 60, text: "mac-offline-note", by: "mac" })
    const n2 = buildShape({ type: "note", id: "shape:unsynced2", parentId: pageId, index: "a3", x: 320, y: 60, text: "mac-offline-target", by: "mac" })
    const arr = buildShape({ type: "arrow", id: "shape:unsyncedArr", parentId: pageId, index: "a4", x: 0, y: 0, color: "red", by: "mac" })
    const binds = buildArrowBindings(arr.id, n1.id, n2.id)
    store.put([n1, n2, arr, ...binds] as never[])
    expect(boardRead({}).shapes.some((s) => s.id === "shape:unsynced1")).toBe(false)

    // Restore connectivity and kick reconnect: speculativeChanges flush straight to Zettlab without wiping.
    gateOffline = false
    ;(sock as unknown as { restart(): void }).restart()

    const t0 = performance.now()
    while (!boardRead({}).shapes.some((s) => s.id === "shape:unsynced1" && s.text === "mac-offline-note")) {
      if (performance.now() - t0 > 3000) throw new Error("pre-S1 offline note did not flush to server")
      await Bun.sleep(10)
    }
    expect(boardRecords().some((r) => r.id === "shape:unsyncedArr")).toBe(true)
    expect(syncError).toBeNull()

    // Adding a ui-block live evicts the connected pre-S1 client with 4099 BOARD_CLIENT_TOO_OLD
    // and refuses new pre-S1 connects until the ui-block is removed.
    await boardWrite([{ op: "create", type: "ui-block", id: "shape:uib1", props: { slug: "hero-1" } }], "test")
    const t1 = performance.now()
    while (readSyncError() === null) {
      if (performance.now() - t1 > 3000) throw new Error("pre-S1 client was not evicted when ui-block landed")
      await Bun.sleep(10)
    }
    expect(readSyncError()).toBe(BOARD_CLIENT_TOO_OLD)
    client.close()
    sock.close()

    expect(await connect(preS1Serialized())).toEqual({ code: 4099, reason: BOARD_CLIENT_TOO_OLD })
    await boardWrite([{ op: "delete", id: "shape:uib1" }], "test")
    expect(await connect(preS1Serialized())).toEqual({ type: "connect" })
  })

  test("lower sequence version or missing core sequence → 4099 « Mettre à jour le Canvas » (even with type last)", async () => {
    const lower = ours()
    lower.sequences["com.tldraw.shape.note"] = lower.sequences["com.tldraw.shape.note"]! - 1
    expect(await connect(lower, true)).toEqual({ code: 4099, reason: BOARD_CLIENT_TOO_OLD })
    const missingStore = ours()
    delete missingStore.sequences["com.tldraw.store"]
    expect(await connect(missingStore, true)).toEqual({ code: 4099, reason: BOARD_CLIENT_TOO_OLD })
  })

  test("newer → 4099 SERVER_TOO_OLD (regardless of connect key order)", async () => {
    const bumped = ours()
    bumped.sequences["com.tldraw.shape.ui-block"] = bumped.sequences["com.tldraw.shape.ui-block"]! + 1
    expect(await connect(bumped, true)).toEqual({ code: 4099, reason: "SERVER_TOO_OLD" })
    // A sequence the server lacks (a newer client with a new shape type), even with another missing.
    const mixed = ours()
    delete mixed.sequences["com.tldraw.shape.ui-block"]
    mixed.sequences["com.example.shape.future"] = 0
    expect(await connect(mixed, false)).toEqual({ code: 4099, reason: "SERVER_TOO_OLD" })
  })

  test("keepalive config, infinite TLSocketRoom JS-ping timeout & pre-S1 board_metadata.schema upgrade without clock bump", async () => {
    expect(websocket.sendPings).toBe(true)
    expect(websocket.idleTimeout).toBe(WS_IDLE_TIMEOUT_S)
    const internalRoom = (boardRoom() as unknown as { room: { sessionIdleTimeout: number } }).room
    expect(Number.isFinite(internalRoom.sessionIdleTimeout)).toBe(false)

    // Simulate legacy companion.db whose board_metadata.schema predates S1 (missing ui-block / auto-layout-frame).
    const clockBefore = boardRoom().getCurrentDocumentClock()
    closeBoardRoom()
    const { Database } = await import("bun:sqlite")
    const rawDb = new Database(process.env.COMPANION_DB_PATH!)
    rawDb.query("UPDATE board_metadata SET schema = ?").run(JSON.stringify(preS1Serialized()))
    rawDb.close()

    const reopened = boardRoom()
    expect(reopened.getCurrentDocumentClock()).toBe(clockBefore)
    expect(reopened.getCurrentSnapshot().schema).toEqual(ours())
  })

  test("graceful shutdown closes active /api/board/sync sockets with 1012 restart", async () => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/board/sync?token=${TOKEN}&sessionId=s${crypto.randomUUID().slice(0, 8)}`)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("connect timeout")), 3000)
      ws.onopen = () => ws.send(JSON.stringify({ type: "connect", connectRequestId: "c1", schema: ours(), protocolVersion: getTlsyncProtocolVersion(), lastServerClock: 0 }))
      ws.onmessage = () => { clearTimeout(t); resolve() }
      ws.onerror = () => { clearTimeout(t); reject(new Error("ws error")) }
    })
    expect(boardSockets.size).toBeGreaterThanOrEqual(1)
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.onclose = (e) => resolve({ code: e.code, reason: e.reason })
    })
    const summary = shutdownWebSockets(1012, "restart")
    expect(summary.board).toBeGreaterThanOrEqual(1)
    expect(closeBoardSockets(1012, "restart")).toBe(0)
    expect(await closedPromise).toEqual({ code: 1012, reason: "restart" })
  })
})

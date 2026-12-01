import type { ServerWebSocket } from "bun"
import { activeBoardRoom, boardRecords, boardRoom, registerBoardSessionSchema } from "../lib/board-room"
import { companionLog } from "../lib/log"
import { type WsData, describeClient } from "../state"

// The board sync socket (GET /api/board/sync, canvas-board-sync): ws.ts hands
// a socket whose `data.board` is set here, and these hand it to the room.
// Never in `clients`; the tldraw sync protocol is the only traffic.

const CONNECT_HANDSHAKE_TIMEOUT_MS = 15_000

/** Active `/api/board/sync` sockets, closed cleanly with 1012 on server restart. */
export const boardSockets = new Set<ServerWebSocket<WsData>>()
const handshakeTimers = new Map<ServerWebSocket<WsData>, ReturnType<typeof setTimeout>>()

function clearHandshakeTimer(ws: ServerWebSocket<WsData>): void {
  const t = handshakeTimers.get(ws)
  if (!t) return
  clearTimeout(t)
  handshakeTimers.delete(ws)
}

/** Parse a tldraw `connect` frame regardless of JSON key order (`{"connectRequestId":…,"type":"connect"}` vs `{"type":"connect",…}`). */
export function parseBoardConnectMessage(msg: string): { schema?: unknown; normalized: string } | null {
  const trimmed = msg.trimStart()
  if (!trimmed.startsWith("{") || !trimmed.includes('"connect"')) return null
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; schema?: unknown }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.type === "connect"
      ? { schema: parsed.schema, normalized: trimmed }
      : null
  } catch {
    return null
  }
}

export function boardOpen(ws: ServerWebSocket<WsData>): void {
  const sessionId = ws.data.board!.sessionId
  boardSockets.add(ws)
  const room = boardRoom()
  room.handleSocketConnect({ sessionId, socket: ws })
  const timer = setTimeout(() => {
    handshakeTimers.delete(ws)
    activeBoardRoom()?.closeSession(sessionId)
    try { if (ws.readyState === 1) ws.close(1008, "connect timeout") } catch { /* ignore */ }
  }, CONNECT_HANDSHAKE_TIMEOUT_MS)
  timer.unref?.()
  handshakeTimers.set(ws, timer)
  // The connect message carries every record: watch its size (live frames).
  const bytes = JSON.stringify(boardRecords(room)).length
  companionLog(`\x1b[2mboard open ${describeClient("ws", ws.data.client)} records≈${Math.round(bytes / 1024)}KB sessions=${room.getNumActiveSessions()}\x1b[0m`)
}

export function boardMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
  const sessionId = ws.data.board!.sessionId
  const msg = typeof raw === "string" ? raw : raw.toString()
  const connect = parseBoardConnectMessage(msg)
  if (connect) {
    clearHandshakeTimer(ws)
    const room = boardRoom()
    const refused = registerBoardSessionSchema(sessionId, connect.schema, room)
    if (refused) {
      companionLog(`board refused ${describeClient("ws", ws.data.client)}: ${refused}`)
      room.closeSession(sessionId, refused)
      return
    }
    room.handleSocketMessage(sessionId, connect.normalized, ws)
    return
  }
  boardRoom().handleSocketMessage(sessionId, msg, ws)
}

export function boardClose(ws: ServerWebSocket<WsData>): void {
  clearHandshakeTimer(ws)
  boardSockets.delete(ws)
  const room = activeBoardRoom()
  if (!room) return
  const sessionId = ws.data.board!.sessionId
  // When TLSyncRoom itself initiated `cancelSession` (setting state = "awaiting-removal" and
  // calling `ws.close()`), Bun's close callback fires right after; skip the duplicate cancel warn.
  const state = (room as unknown as { room?: { sessions?: Map<string, { state?: string }> } }).room?.sessions?.get(sessionId)?.state
  if (state === "awaiting-removal") return
  room.handleSocketClose(sessionId, ws)
}

/** Close all active `/api/board/sync` sockets cleanly (e.g. `1012` Service Restart). */
export function closeBoardSockets(code = 1012, reason = "restart"): number {
  const count = boardSockets.size
  for (const ws of boardSockets) {
    clearHandshakeTimer(ws)
    try { ws.close(code, reason) } catch { /* ignore */ }
  }
  boardSockets.clear()
  return count
}

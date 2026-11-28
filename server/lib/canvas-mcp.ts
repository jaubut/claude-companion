import {
  type CanvasDocument,
  type CanvasDrawingLayer,
  CanvasDrawingLayerSchema,
  type CanvasEdge,
  CanvasEdgeSchema,
  type CanvasNode,
  CanvasNodeSchema,
  CanvasRectSchema,
  type NodeMove,
  NodeMoveSchema,
} from "../../packages/protocol/src/canvas"
import { type CanvasEventLogStore, getDefaultCanvasEventLogStore } from "./canvas-event-log"
import { publishToLane, renderCanvasSnapshotPng, requestClientSnapshot } from "./canvas-event-snapshot"
import { type JsonRpcResponse, rpcErr, rpcOk, toolResult } from "./worker-mcp"

// --- 7 Deterministic MCP Canvas Tools (Section 6) ---

export const CANVAS_MCP_TOOLS = [
  {
    name: "canvas.get_state",
    description: "Inspect complete canvas snapshot state (nodes, edges, drawings, viewport).",
    inputSchema: {
      type: "object",
      required: ["canvasId"],
      properties: {
        canvasId: { type: "string" },
        includeDrawings: { type: "boolean" },
      },
    },
  },
  {
    name: "canvas.upsert_nodes",
    description: "Create or replace structured card nodes (frame, noteCard, diffCard, terminalCard, checklistCard, imageCard).",
    inputSchema: {
      type: "object",
      required: ["canvasId", "nodes"],
      properties: {
        canvasId: { type: "string" },
        nodes: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "canvas.move_nodes",
    description: "Perform atomic spatial layout shifts for one or more nodes.",
    inputSchema: {
      type: "object",
      required: ["canvasId", "moves"],
      properties: {
        canvasId: { type: "string" },
        moves: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "canvas.delete_elements",
    description: "Remove cards/edges; clean up children when cascadeChildren is true.",
    inputSchema: {
      type: "object",
      required: ["canvasId"],
      properties: {
        canvasId: { type: "string" },
        nodeIds: { type: "array", items: { type: "string" } },
        edgeIds: { type: "array", items: { type: "string" } },
        cascadeChildren: { type: "boolean" },
      },
    },
  },
  {
    name: "canvas.connect_nodes",
    description: "Draw semantic directed edge vectors between canvas nodes.",
    inputSchema: {
      type: "object",
      required: ["canvasId", "edges"],
      properties: {
        canvasId: { type: "string" },
        edges: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "canvas.set_drawing",
    description: "Programmatically inject PencilKit stroke vectors onto a canvas or frame.",
    inputSchema: {
      type: "object",
      required: ["canvasId", "layer"],
      properties: {
        canvasId: { type: "string" },
        layer: { type: "object" },
      },
    },
  },
  {
    name: "canvas.snapshot_png",
    description: "Capture composite render (Node + PencilKit Ink) as a base64-encoded PNG.",
    inputSchema: {
      type: "object",
      required: ["canvasId"],
      properties: {
        canvasId: { type: "string" },
        rect: {
          type: "object",
          required: ["x", "y", "width", "height"],
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
        },
        scale: { type: "number" },
      },
    },
  },
] as const

export async function executeCanvasMcpTool(
  name: string,
  args: Record<string, unknown>,
  opts: { store?: CanvasEventLogStore; actor?: string } = {},
): Promise<CanvasDocument | { ok: true; seq: number } | { imageBase64: string }> {
  const store = opts.store ?? getDefaultCanvasEventLogStore()
  const actor = typeof args.actor === "string" ? args.actor : (opts.actor ?? "agent:mcp")
  const canvasId = typeof args.canvasId === "string" && args.canvasId.trim() ? args.canvasId.trim() : ""
  if (!canvasId) throw new Error("canvasId is required")

  const existingRow = store.getCanvasRow(canvasId)
  const laneId = typeof args.laneId === "string" && args.laneId.trim() ? args.laneId.trim() : (existingRow?.lane_id ?? canvasId)
  const eventId = typeof args.eventId === "string" && args.eventId.trim() ? args.eventId.trim() : `evt_${crypto.randomUUID()}`

  switch (name) {
    case "canvas.get_state": {
      const includeDrawings = args.includeDrawings !== false
      return store.getMaterializedDocument(canvasId, { includeDrawings, autoCreate: true, laneId })!
    }
    case "canvas.upsert_nodes": {
      const nodes = (Array.isArray(args.nodes) ? args.nodes : []).map((n) => CanvasNodeSchema.parse(n))
      const ev = await store.processMutationCommit(canvasId, laneId, eventId, actor, {
        type: "canvas.nodes.upserted",
        nodes,
      })
      publishToLane(ev.laneId, { kind: "event", event: ev })
      return { ok: true, seq: ev.seq }
    }
    case "canvas.move_nodes": {
      const moves = (Array.isArray(args.moves) ? args.moves : []).map((m) => NodeMoveSchema.parse(m))
      const ev = await store.processMutationCommit(canvasId, laneId, eventId, actor, {
        type: "canvas.nodes.moved",
        moves,
      })
      publishToLane(ev.laneId, { kind: "event", event: ev })
      return { ok: true, seq: ev.seq }
    }
    case "canvas.delete_elements": {
      const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds.map(String) : []
      const edgeIds = Array.isArray(args.edgeIds) ? args.edgeIds.map(String) : []
      const cascadeChildren = typeof args.cascadeChildren === "boolean" ? args.cascadeChildren : true
      const ev = await store.processMutationCommit(canvasId, laneId, eventId, actor, {
        type: "canvas.nodes.deleted",
        nodeIds,
        edgeIds,
        cascadeChildren,
      })
      publishToLane(ev.laneId, { kind: "event", event: ev })
      return { ok: true, seq: ev.seq }
    }
    case "canvas.connect_nodes": {
      const edges = (Array.isArray(args.edges) ? args.edges : []).map((e) => CanvasEdgeSchema.parse(e))
      const ev = await store.processMutationCommit(canvasId, laneId, eventId, actor, {
        type: "canvas.edges.upserted",
        edges,
      })
      publishToLane(ev.laneId, { kind: "event", event: ev })
      return { ok: true, seq: ev.seq }
    }
    case "canvas.set_drawing": {
      const layer = CanvasDrawingLayerSchema.parse(args.layer)
      const ev = await store.processMutationCommit(canvasId, laneId, eventId, actor, {
        type: "canvas.drawing.upserted",
        layer,
      })
      publishToLane(ev.laneId, { kind: "event", event: ev })
      return { ok: true, seq: ev.seq }
    }
    case "canvas.snapshot_png": {
      const rect = args.rect !== undefined ? CanvasRectSchema.parse(args.rect) : undefined
      const scale = typeof args.scale === "number" && args.scale > 0 ? args.scale : undefined
      const doc = store.getMaterializedDocument(canvasId, { includeDrawings: true, autoCreate: true, laneId })!
      const clientPng = await requestClientSnapshot(doc.laneId, canvasId, { rect, scale })
      if (clientPng) return { imageBase64: clientPng }
      const rendered = await renderCanvasSnapshotPng(doc, { rect, scale, store })
      return { imageBase64: rendered.imageBase64 }
    }
    default:
      throw new Error(`Unknown canvas MCP tool: ${name}`)
  }
}

export function createCanvasMcpHandler(opts: { store?: CanvasEventLogStore } = {}) {
  const store = opts.store

  async function callTool(
    id: string | number | null,
    name: string,
    args: Record<string, unknown>,
    caller: string,
  ): Promise<JsonRpcResponse> {
    if (!CANVAS_MCP_TOOLS.some((t) => t.name === name)) {
      return rpcErr(id, -32601, `Unknown tool: ${name}`)
    }
    try {
      const out = await executeCanvasMcpTool(name, args, { store, actor: caller })
      if (name === "canvas.snapshot_png" && "imageBase64" in out) {
        return rpcOk(id, {
          structuredContent: out,
          content: [
            { type: "image", data: out.imageBase64, mimeType: "image/png" },
            { type: "text", text: JSON.stringify(out) },
          ],
        })
      }
      return rpcOk(id, toolResult(out as Record<string, unknown>))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return rpcOk(id, toolResult({ ok: false, error: message }, true))
    }
  }

  return {
    callTool,
    async handleRpc(raw: Record<string, unknown>, caller = "agent:mcp"): Promise<JsonRpcResponse | null> {
      const id = typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : null
      const method = typeof raw.method === "string" ? raw.method : ""
      if (!method) return rpcErr(id, -32600, "Invalid Request: missing method")
      if (method.startsWith("notifications/")) return null
      if (method === "ping") return rpcOk(id, {})
      if (method === "initialize") {
        return rpcOk(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "companion-canvas", version: "1.0.0" },
        })
      }
      if (method === "tools/list") return rpcOk(id, { tools: CANVAS_MCP_TOOLS })
      if (method === "tools/call") {
        const params =
          raw.params && typeof raw.params === "object" && !Array.isArray(raw.params)
            ? (raw.params as Record<string, unknown>)
            : null
        const name = typeof params?.name === "string" ? params.name : ""
        if (!name) return rpcErr(id, -32602, "Invalid params: missing tool name")
        const args =
          params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {}
        return callTool(id, name, args, caller)
      }
      return rpcErr(id, -32601, `Method not found: ${method}`)
    },
  }
}

export type CanvasMcpHandler = ReturnType<typeof createCanvasMcpHandler>
export type { CanvasNode, CanvasEdge, CanvasDrawingLayer, NodeMove }

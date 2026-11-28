import { z } from "zod"

// Size caps on the base64 blobs a client can push (a drawing is stored in every snapshot).
export const MAX_DRAWING_BASE64 = 10 * 1024 * 1024
export const MAX_SNAPSHOT_BASE64 = 16 * 1024 * 1024

// --- Layout & Spatial Primitives ---

export const ViewportStateSchema = z.object({
  x: z.number(),
  y: z.number(),
  zoom: z.number().min(0.1).max(5.0),
})
export type ViewportState = z.infer<typeof ViewportStateSchema>

export const CanvasRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
})
export type CanvasRect = z.infer<typeof CanvasRectSchema>

export const CanvasLayoutSchema = z.object({
  autoLayout: z.boolean().default(false),
  direction: z.enum(["horizontal", "vertical"]).default("vertical"),
  padding: z.number().nonnegative().default(16),
  gap: z.number().nonnegative().default(12),
})
export type CanvasLayout = z.infer<typeof CanvasLayoutSchema>

// --- Typed Node Payloads ---

export const FramePayloadSchema = z.object({
  kind: z.literal("frame"),
  title: z.string(),
  layout: CanvasLayoutSchema.default({
    autoLayout: false,
    direction: "vertical",
    padding: 16,
    gap: 12,
  }),
})
export type FramePayload = z.infer<typeof FramePayloadSchema>

export const NoteCardPayloadSchema = z.object({
  kind: z.literal("noteCard"),
  text: z.string(),
  color: z.enum(["yellow", "blue", "green", "pink", "gray"]).default("yellow"),
})
export type NoteCardPayload = z.infer<typeof NoteCardPayloadSchema>

export const DiffCardPayloadSchema = z.object({
  kind: z.literal("diffCard"),
  filename: z.string(),
  oldContent: z.string(),
  newContent: z.string(),
  language: z.string().default("typescript"),
})
export type DiffCardPayload = z.infer<typeof DiffCardPayloadSchema>

export const TerminalCardPayloadSchema = z.object({
  kind: z.literal("terminalCard"),
  command: z.string(),
  output: z.string(),
  exitCode: z.number().nullable().default(null),
  isRunning: z.boolean().default(false),
})
export type TerminalCardPayload = z.infer<typeof TerminalCardPayloadSchema>

export const ChecklistItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  completed: z.boolean(),
})
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>

export const ChecklistCardPayloadSchema = z.object({
  kind: z.literal("checklistCard"),
  title: z.string(),
  items: z.array(ChecklistItemSchema),
})
export type ChecklistCardPayload = z.infer<typeof ChecklistCardPayloadSchema>

export const ImageCardPayloadSchema = z.object({
  kind: z.literal("imageCard"),
  assetId: z.string(),
  caption: z.string().optional(),
  aspectRatio: z.number().positive().default(1.0),
})
export type ImageCardPayload = z.infer<typeof ImageCardPayloadSchema>

export const CanvasNodePayloadSchema = z.discriminatedUnion("kind", [
  FramePayloadSchema,
  NoteCardPayloadSchema,
  DiffCardPayloadSchema,
  TerminalCardPayloadSchema,
  ChecklistCardPayloadSchema,
  ImageCardPayloadSchema,
])
export type CanvasNodePayload = z.infer<typeof CanvasNodePayloadSchema>

// --- Canvas Entities ---

export const CanvasNodeSchema = z.object({
  id: z.string(),
  parentFrameId: z.string().nullable().default(null),
  rect: CanvasRectSchema,
  zIndex: z.number().int().default(0),
  payload: CanvasNodePayloadSchema,
  updatedAt: z.number().default(() => Date.now()),
})
export type CanvasNode = z.infer<typeof CanvasNodeSchema>

export const CanvasEdgeSchema = z.object({
  id: z.string(),
  sourceNodeId: z.string(),
  targetNodeId: z.string(),
  label: z.string().optional(),
  style: z.enum(["solid", "dashed", "dotted"]).default("solid"),
})
export type CanvasEdge = z.infer<typeof CanvasEdgeSchema>

export const CanvasDrawingLayerSchema = z.object({
  id: z.string(),
  frameId: z.string().nullable().default(null),
  pkdrawingBase64: z.string().max(MAX_DRAWING_BASE64),
  updatedAt: z.number().default(() => Date.now()),
})
export type CanvasDrawingLayer = z.infer<typeof CanvasDrawingLayerSchema>

export const CanvasDocumentSchema = z.object({
  canvasId: z.string(),
  laneId: z.string(),
  title: z.string(),
  nodes: z.array(CanvasNodeSchema),
  edges: z.array(CanvasEdgeSchema),
  drawings: z.array(CanvasDrawingLayerSchema),
  viewport: ViewportStateSchema,
})
export type CanvasDocument = z.infer<typeof CanvasDocumentSchema>

// --- Event Log Schema & Mutation Payloads ---

export const NodesUpsertedMutationSchema = z.object({
  type: z.literal("canvas.nodes.upserted"),
  nodes: z.array(CanvasNodeSchema),
})
export type NodesUpsertedMutation = z.infer<typeof NodesUpsertedMutationSchema>

export const NodeMoveSchema = z.object({
  nodeId: z.string(),
  x: z.number(),
  y: z.number(),
  parentFrameId: z.string().nullable().optional(),
  zIndex: z.number().int().optional(),
})
export type NodeMove = z.infer<typeof NodeMoveSchema>

export const NodesMovedMutationSchema = z.object({
  type: z.literal("canvas.nodes.moved"),
  moves: z.array(NodeMoveSchema),
})
export type NodesMovedMutation = z.infer<typeof NodesMovedMutationSchema>

export const NodesDeletedMutationSchema = z.object({
  type: z.literal("canvas.nodes.deleted"),
  nodeIds: z.array(z.string()),
  edgeIds: z.array(z.string()).default([]),
  cascadeChildren: z.boolean().default(true),
})
export type NodesDeletedMutation = z.infer<typeof NodesDeletedMutationSchema>

export const EdgesUpsertedMutationSchema = z.object({
  type: z.literal("canvas.edges.upserted"),
  edges: z.array(CanvasEdgeSchema),
})
export type EdgesUpsertedMutation = z.infer<typeof EdgesUpsertedMutationSchema>

export const DrawingUpsertedMutationSchema = z.object({
  type: z.literal("canvas.drawing.upserted"),
  layer: CanvasDrawingLayerSchema,
})
export type DrawingUpsertedMutation = z.infer<typeof DrawingUpsertedMutationSchema>

export const ViewportUpdatedMutationSchema = z.object({
  type: z.literal("canvas.viewport.updated"),
  viewport: ViewportStateSchema,
  deviceId: z.string(),
})
export type ViewportUpdatedMutation = z.infer<typeof ViewportUpdatedMutationSchema>

export const CanvasMutationPayloadSchema = z.discriminatedUnion("type", [
  NodesUpsertedMutationSchema,
  NodesMovedMutationSchema,
  NodesDeletedMutationSchema,
  EdgesUpsertedMutationSchema,
  DrawingUpsertedMutationSchema,
  ViewportUpdatedMutationSchema,
])
export type CanvasMutationPayload = z.infer<typeof CanvasMutationPayloadSchema>

export const SequencedCanvasEventSchema = z.object({
  seq: z.number().int().positive(),
  canvasId: z.string(),
  laneId: z.string(),
  eventId: z.string(),
  actor: z.string(),
  payload: CanvasMutationPayloadSchema,
  createdAt: z.number(),
})
export type SequencedCanvasEvent = z.infer<typeof SequencedCanvasEventSchema>

// --- WebSocket Protocol Envelopes ---

export const ClientToServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("hello"),
    laneId: z.string(),
    canvasId: z.string(),
    lastSeenSeq: z.number().int().nonnegative(),
    deviceId: z.string(),
  }),
  z.object({
    kind: z.literal("commit"),
    eventId: z.string(),
    canvasId: z.string(),
    laneId: z.string(),
    actor: z.string(),
    mutation: CanvasMutationPayloadSchema,
  }),
  z.object({
    kind: z.literal("ping"),
  }),
  z.object({
    kind: z.literal("snapshot_response"),
    requestId: z.string(),
    canvasId: z.string(),
    imageBase64: z.string().max(MAX_SNAPSHOT_BASE64),
  }),
])
export type ClientToServerMessage = z.infer<typeof ClientToServerMessageSchema>

export const ServerToClientMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("welcome"),
    latestSeq: z.number().int().nonnegative(),
    snapshot: CanvasDocumentSchema.optional(),
    replayEvents: z.array(SequencedCanvasEventSchema),
  }),
  z.object({
    kind: z.literal("event"),
    event: SequencedCanvasEventSchema,
  }),
  z.object({
    kind: z.literal("ack"),
    eventId: z.string(),
    seq: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("error"),
    code: z.string(),
    message: z.string(),
    eventId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("pong"),
  }),
  z.object({
    kind: z.literal("capture_snapshot"),
    requestId: z.string(),
    canvasId: z.string(),
    rect: CanvasRectSchema.optional(),
    scale: z.number().positive().optional(),
  }),
])
export type ServerToClientMessage = z.infer<typeof ServerToClientMessageSchema>

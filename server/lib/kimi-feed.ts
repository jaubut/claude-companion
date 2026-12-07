import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { appendFeedEvent, type FeedEvent } from "./feed"
import { listSessions, markHeadlessSession, recordSession } from "./sessions"
import { clampLong, extractToolResult, summarize } from "./tool-format"
import { THINKING_MAX } from "./transcript"
import { readTailLines } from "./transcript-cursor"
import type { HistorySession } from "./transcript-backfill"

export const KIMI_SESSION_ID_RE = /^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POLL_MS = 1_500
const THREAD_WINDOW_MS = 24 * 60 * 60 * 1_000
const MAX_CONVERSATIONS = 20
const FIRST_READ_TAIL_BYTES = 512 * 1024
const HISTORY_TAIL_BYTES = 2 * 1024 * 1024

export interface KimiConversationSummary {
  id: string
  title: string
  cwd: string
  status: "busy" | "idle"
  updatedAtMs: number
  wirePath: string
}

interface KimiState {
  id?: unknown
  cwd?: unknown
  archived?: unknown
  createdAt?: unknown
  updatedAt?: unknown
  lastTurnReason?: unknown
  custom?: { title?: unknown }
}

interface KimiWireRecord {
  type?: string
  time?: number
  message?: {
    id?: string
    role?: string
    content?: unknown
    origin?: { kind?: string }
  }
  event?: {
    type?: string
    uuid?: string
    parentUuid?: string
    toolCallId?: string
    name?: string
    args?: Record<string, unknown>
    part?: { type?: string; text?: string; think?: string }
    result?: { output?: unknown; durationMs?: number; isError?: boolean; error?: unknown }
  }
}

interface PendingKimiTool { name: string; summary: string }
type PendingTools = Map<string, PendingKimiTool>
const pendingBySession = new Map<string, PendingTools>()
const offsets = new Map<string, number>()
let timer: ReturnType<typeof setInterval> | null = null

export function kimiSessionsRoot(home = homedir()): string {
  return join(home, ".kimi-code", "sessions")
}

export function kimiWirePathForSession(sessionId: string, home = homedir()): string | null {
  if (!KIMI_SESSION_ID_RE.test(sessionId)) return null
  const root = kimiSessionsRoot(home)
  try {
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const path = join(root, workspace.name, sessionId, "agents", "main", "wire.jsonl")
      if (existsSync(path)) return path
    }
  } catch { /* no Kimi sessions */ }
  return null
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim()
}

export function parseKimiWireLine(
  line: string,
  ident: Pick<FeedEvent, "key" | "cwd" | "tty" | "sessionId">,
  pending?: PendingTools,
): FeedEvent[] {
  if (!line.trim()) return []
  let record: KimiWireRecord
  try { record = JSON.parse(line) as KimiWireRecord } catch { return [] }
  const ts = typeof record.time === "number" && Number.isFinite(record.time) ? record.time : Date.now()
  const sid = ident.sessionId ?? ""
  const tools = pending ?? (() => {
    let value = pendingBySession.get(sid)
    if (!value) { value = new Map(); pendingBySession.set(sid, value) }
    return value
  })()

  if (record.type === "context.append_message" && record.message?.role === "user" && record.message.origin?.kind === "user") {
    const text = textContent(record.message.content)
    if (!text) return []
    return [{
      id: `kimi:${sid}:message:${record.message.id ?? ts}`,
      ts, kind: "user_prompt", text: clampLong(text, 16_000), ...ident,
    }]
  }
  if (record.type !== "context.append_loop_event" || !record.event) return []
  const event = record.event
  const uuid = event.uuid ?? event.parentUuid ?? `${ts}`
  const idBase = `kimi:${sid}:${uuid}`

  const text = event.type === "content.part" && event.part?.type === "text" ? event.part.text?.trim() : ""
  if (text) {
    return [{ id: idBase, ts, kind: "assistant_text", text: clampLong(text, 64_000), ...ident }]
  }
  const thinking = event.type === "content.part" && event.part?.type === "think" ? event.part.think?.trim() : ""
  if (thinking) {
    return [{ id: idBase, ts, kind: "assistant_thinking", text: clampLong(thinking, THINKING_MAX), ...ident }]
  }
  if (event.type === "tool.call" && event.name) {
    const args = event.args && typeof event.args === "object" ? event.args : {}
    const summary = summarize(event.name, args)
    if (event.toolCallId) tools.set(event.toolCallId, { name: event.name, summary })
    return [{ id: idBase, ts, kind: "tool_start", tool: event.name, summary, ...ident }]
  }
  if (event.type === "tool.result") {
    const prior = (event.toolCallId ? tools.get(event.toolCallId) : undefined) ?? { name: "tool", summary: "" }
    if (event.toolCallId) tools.delete(event.toolCallId)
    const result = extractToolResult(prior.name, event.result?.output)
    const failed = event.result?.isError === true || event.result?.error != null
    return [{
      id: `${idBase}:end`, ts, kind: "tool_end", tool: prior.name, summary: prior.summary,
      ...(typeof event.result?.durationMs === "number" ? { durationMs: Math.max(1, event.result.durationMs) } : {}),
      ...(result.excerpt ? { outputExcerpt: result.excerpt } : {}),
      errored: failed || result.errored === true,
      ...ident,
    }]
  }
  return []
}

function readKimiTitle(wirePath: string, state: KimiState): string {
  if (typeof state.custom?.title === "string" && state.custom.title.trim()) return state.custom.title.trim()
  const ident = { sessionId: "title" }
  const pending: PendingTools = new Map()
  let lines: string[] = []
  try {
    const buffer = Buffer.allocUnsafe(128 * 1024)
    const fd = openSync(wirePath, "r")
    let bytesRead = 0
    try { bytesRead = readSync(fd, buffer, 0, buffer.length, 0) } finally { closeSync(fd) }
    lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n")
    if (bytesRead === buffer.length) lines = lines.slice(0, -1)
  } catch { return "Kimi" }
  for (const line of lines) {
    const event = parseKimiWireLine(line, ident, pending)[0]
    if (event?.kind !== "user_prompt") continue
    const title = (event.text ?? "").replace(/\s+/g, " ").trim()
    return title.length > 60 ? `${title.slice(0, 59)}…` : title
  }
  return "Kimi"
}

export function readRecentKimiConversations(home = homedir(), windowMs = THREAD_WINDOW_MS, now = Date.now()): KimiConversationSummary[] {
  const root = kimiSessionsRoot(home)
  const out: KimiConversationSummary[] = []
  try {
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const workspaceDir = join(root, workspace.name)
      for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !KIMI_SESSION_ID_RE.test(entry.name)) continue
        const dir = join(workspaceDir, entry.name)
        const wirePath = join(dir, "agents", "main", "wire.jsonl")
        try {
          const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as KimiState
          if (state.id !== entry.name || state.archived === true || typeof state.cwd !== "string" || !state.cwd.startsWith("/")) continue
          const updatedAtMs = typeof state.updatedAt === "number" ? state.updatedAt : statSync(wirePath).mtimeMs
          if (updatedAtMs < now - windowMs || !existsSync(wirePath)) continue
          const running = state.lastTurnReason && state.lastTurnReason !== "completed" && now - updatedAtMs < 90_000
          out.push({
            id: entry.name, title: readKimiTitle(wirePath, state), cwd: state.cwd,
            status: running ? "busy" : "idle", updatedAtMs, wirePath,
          })
        } catch { /* incomplete or malformed session */ }
      }
    }
  } catch { /* no Kimi sessions */ }
  return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, MAX_CONVERSATIONS)
}

export function eventsFromKimiTranscript(path: string, s: HistorySession, tailBytes = HISTORY_TAIL_BYTES): FeedEvent[] {
  if (!existsSync(path)) return []
  const ident = { key: s.key, cwd: s.cwd, ...(s.tty ? { tty: s.tty } : {}), sessionId: s.sessionId }
  const pending: PendingTools = new Map()
  const out: FeedEvent[] = []
  for (const line of readTailLines(path, tailBytes)) out.push(...parseKimiWireLine(line, ident, pending))
  return out.sort((a, b) => a.ts - b.ts)
}

function readKimiTranscriptDelta(convo: KimiConversationSummary, key: string): FeedEvent[] {
  const path = convo.wirePath
  let size = 0
  try { size = statSync(path).size } catch { return [] }
  const firstRead = !offsets.has(path)
  let start = offsets.get(path) ?? Math.max(0, size - FIRST_READ_TAIL_BYTES)
  if (size < start) start = Math.max(0, size - FIRST_READ_TAIL_BYTES)
  if (size <= start) { offsets.set(path, size); return [] }

  const buffer = Buffer.allocUnsafe(size - start)
  let bytesRead = 0
  try {
    const fd = openSync(path, "r")
    try { bytesRead = readSync(fd, buffer, 0, size - start, start) } finally { closeSync(fd) }
  } catch { return [] }
  if (bytesRead <= 0) return []
  const slice = buffer.subarray(0, bytesRead)
  const lastNewline = slice.lastIndexOf(0x0a)
  if (lastNewline < 0) return []
  offsets.set(path, start + lastNewline + 1)
  let body = slice.subarray(0, lastNewline)
  if (firstRead && start > 0) {
    const firstNewline = body.indexOf(0x0a)
    if (firstNewline < 0) return []
    body = body.subarray(firstNewline + 1)
  }
  const lines = body.toString("utf8").split("\n")
  const ident = { key, cwd: convo.cwd, sessionId: convo.id }
  const out: FeedEvent[] = []
  for (const line of firstRead ? lines.slice(-250) : lines) out.push(...parseKimiWireLine(line, ident))
  return out
}

export function pollKimiOnce(home = homedir()): void {
  const conversations = readRecentKimiConversations(home)
  const sessions = listSessions()
  const events: FeedEvent[] = []
  for (const convo of conversations) {
    const existing = sessions.find((s) => s.sessionId === convo.id)
    const key = existing?.key ?? `kimi:sid:${convo.id}`
    if (!existing) {
      markHeadlessSession(convo.id)
      recordSession({
        agent: "kimi", cwd: convo.cwd, sessionId: convo.id, herdrPane: `headless:kimi:${convo.id}`,
        title: convo.title, label: convo.title, firstSeenAt: convo.updatedAtMs,
        lastActiveAt: convo.updatedAtMs, agentStatus: convo.status, model: "", pid: String(process.pid),
      }, { provisional: true, sessionIdConfirmed: true })
    } else if (existing.title !== convo.title || existing.agentStatus !== convo.status || existing.lastActiveAt !== convo.updatedAtMs) {
      recordSession({
        ...existing, title: convo.title, label: existing.label || convo.title,
        lastActiveAt: convo.updatedAtMs, agentStatus: convo.status,
      }, { provisional: true, sessionIdConfirmed: true })
    }
    events.push(...readKimiTranscriptDelta(convo, key))
  }
  events.sort((a, b) => a.ts - b.ts)
  for (const event of events) appendFeedEvent(event)
}

export function startKimiFeedMonitor(home = homedir()): { stop: () => void } {
  if (!timer) {
    pollKimiOnce(home)
    timer = setInterval(() => { pollKimiOnce(home) }, POLL_MS)
    if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
      (timer as unknown as { unref: () => void }).unref()
    }
  }
  return { stop: () => { if (timer) clearInterval(timer); timer = null } }
}

export function resetKimiFeedStateForTests(): void {
  offsets.clear()
  pendingBySession.clear()
}

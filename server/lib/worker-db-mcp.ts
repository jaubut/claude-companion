import { createInterface } from "node:readline"
import { type CompanionDbBackend, DashboardKeyMissing, DashboardUnreachable, companionDbBackend } from "./dashboard-client"
import { dashboardGetNote, dashboardSearchNotes } from "./dashboard-reads"
import { type QueryFn, type Row, type SqlArg, TlsSqldUnreachable, sqldQuery } from "./tls-sqld"

// Worker-scoped read-only TLS database MCP server (stdio, newline-delimited JSON-RPC).
// Spawned per worker session by the family CLIs (kimi `.kimi-code/mcp.json`, claude
// `--mcp-config`, codex `-c mcp_servers.tls.*`) so a headless worker on Zettlab can read
// notes/tasks by ref_code like Mac claude workers do. Exposes ONLY `note`, `search` and
// `query` — never note_create/note_update or any write tool — and `query` is guarded to a
// single SELECT/WITH statement. The DB token is read by tls-sqld.ts from the agent env
// files (~/.config/tls-agent/{env,secrets.env}); it never enters the worker env, the MCP
// config files, logs, or prompts. Nothing here may write to stdout except protocol frames.

export const WORKER_DB_MCP_SERVER_NAME = "tls"
const PROTOCOL_VERSION = "2024-11-05"
const SQL_MAX_CHARS = 8000
const QUERY_MAX_ROWS = 200
const QUERY_CELL_MAX = 2000
const NOTE_BODY_MAX = 12000
const SEARCH_EXCERPT_MAX = 240
const SEARCH_MAX_LIMIT = 25

export const WORKER_DB_MCP_TOOLS = [
  {
    name: "note",
    description: "Read one TLS database note by ref_code (e.g. RES-C6M4, PRJ-XXXX) or note id (folder/stem). Read-only.",
    inputSchema: {
      type: "object",
      required: ["ref_code"],
      properties: { ref_code: { type: "string", description: "Note ref_code or id." } },
    },
  },
  {
    name: "search",
    description: "Search TLS database notes by title/body substring, newest first (journal excluded). Read-only.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Substring to match in note title or body." },
        limit: { type: "number", description: `Max results (1-${SEARCH_MAX_LIMIT}, default 10).` },
      },
    },
  },
  {
    name: "query",
    description: "Run ONE read-only SQL statement (SELECT or WITH only) against the TLS database (notes, tasks, ...). Any write or stacked statement is refused.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string", description: "A single SELECT/WITH statement." },
        args: { type: "array", items: { type: ["string", "number", "null"] }, description: "Optional positional ? arguments." },
      },
    },
  },
] as const

/** Remove SQL comments and string/identifier literals so the guard scans only real keywords. */
function stripSqlNoise(sql: string): string {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const c = sql[i]!
    const n = sql[i + 1]
    if (c === "-" && n === "-") {
      const nl = sql.indexOf("\n", i + 2)
      i = nl === -1 ? sql.length : nl
      out += " "
      continue
    }
    if (c === "/" && n === "*") {
      const end = sql.indexOf("*/", i + 2)
      i = end === -1 ? sql.length : end + 2
      out += " "
      continue
    }
    if (c === "'" || c === '"' || c === "`") {
      i++
      while (i < sql.length) {
        if (sql[i] === c && sql[i + 1] === c) { i += 2; continue }
        if (sql[i] === c) { i++; break }
        i++
      }
      out += " "
      continue
    }
    if (c === "[") {
      const end = sql.indexOf("]", i + 1)
      i = end === -1 ? sql.length : end + 1
      out += " "
      continue
    }
    out += c
    i++
  }
  return out
}

const WRITE_KEYWORD_RE = /\b(insert|update|delete|replace|drop|alter|create|attach|detach|pragma|vacuum|truncate|grant|revoke|begin|commit|rollback|savepoint|reindex|analyze)\b/i

/**
 * Guard for worker sessions: exactly one statement, led by SELECT or WITH, no write keyword
 * anywhere outside literals/comments (`WITH ... DELETE` is a write in SQLite), no stacking.
 * Returns the statement with any single trailing semicolon removed.
 */
export function assertReadOnlySql(sql: string): string {
  if (typeof sql !== "string" || !sql.trim()) throw new Error("read-only guard: empty statement")
  if (sql.length > SQL_MAX_CHARS) throw new Error(`read-only guard: statement over ${SQL_MAX_CHARS} chars`)
  const stripped = stripSqlNoise(sql)
  const body = stripped.replace(/;\s*$/, "")
  if (body.includes(";")) throw new Error("read-only guard: one statement only (no semicolons)")
  if (!/^\s*(select|with)\b/i.test(body)) throw new Error("read-only guard: only SELECT/WITH statements are allowed for worker sessions")
  const write = WRITE_KEYWORD_RE.exec(body)
  if (write) throw new Error(`read-only guard: "${write[1]!.toLowerCase()}" is not allowed for worker sessions`)
  return sql.replace(/;\s*$/, "")
}

export interface WorkerDbMcpDeps {
  query?: QueryFn
  backend?: () => CompanionDbBackend
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

type JsonRpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

function rpcErr(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function toolText(payload: Record<string, unknown>, isError = false): { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown>; isError?: boolean } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  }
}

function clipCell(v: string | number | null, max: number): string | number | null {
  if (typeof v !== "string" || v.length <= max) return v
  return `${v.slice(0, max)}… [clipped ${v.length - max} chars]`
}

function clipRow(row: Row, max: number): Row {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, clipCell(v, max)]))
}

function dbErrorText(err: unknown): string {
  if (err instanceof DashboardKeyMissing) {
    return "TLS dashboard not configured on this host: set TLS_DASHBOARD_API_KEY in ~/.config/tls-agent/secrets.env"
  }
  if (err instanceof DashboardUnreachable) return `TLS dashboard unreachable: ${err.message.replace("dashboard unreachable: ", "")}`
  if (err instanceof TlsSqldUnreachable && err.message.includes("no token configured")) {
    return "TLS database not configured on this host: set TLS_SQLD_AUTH_TOKEN (or legacy TURSO_AUTH_TOKEN) in ~/.config/tls-agent/secrets.env"
  }
  if (err instanceof TlsSqldUnreachable) return `TLS database unreachable: ${err.message.replace("tls-sqld unreachable: ", "")}`
  if (err instanceof Error && err.message.startsWith("read-only guard:")) return err.message
  return "TLS database query failed"
}

export function createWorkerDbMcp(deps: WorkerDbMcpDeps = {}) {
  const query = deps.query ?? sqldQuery
  const useDashboard = () => !deps.query && (deps.backend ?? companionDbBackend)() === "dashboard"

  async function callTool(name: string, args: Record<string, unknown>): Promise<ReturnType<typeof toolText>> {
    try {
      if (name === "note") {
        const ref = typeof args.ref_code === "string" ? args.ref_code.trim() : ""
        if (!ref) return toolText({ ok: false, error: "ref_code is required" }, true)
        if (useDashboard()) {
          const note = await dashboardGetNote(ref)
          if (!note) return toolText({ ok: false, error: `note_not_found: ${ref}` }, true)
          const row: Row = {
            id: note.id, ref_code: note.ref_code, title: note.title, folder: note.folder,
            status: note.status, type: note.type, tags: JSON.stringify(note.tags),
            updated_at: note.updated_at, body: note.body,
          }
          return toolText({ ok: true, note: clipRow(row, NOTE_BODY_MAX) })
        }
        const rows = await query(
          "SELECT id, ref_code, title, folder, status, type, tags, updated_at, body FROM notes WHERE ref_code = ? OR id = ? ORDER BY CASE WHEN ref_code = ? THEN 0 ELSE 1 END LIMIT 1",
          [ref, ref, ref],
        )
        const row = rows[0]
        if (!row) return toolText({ ok: false, error: `note_not_found: ${ref}` }, true)
        return toolText({ ok: true, note: clipRow(row, NOTE_BODY_MAX) })
      }
      if (name === "search") {
        const q = typeof args.query === "string" ? args.query.trim() : ""
        if (!q) return toolText({ ok: false, error: "query is required" }, true)
        const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 10)))
        if (useDashboard()) {
          const rows = await dashboardSearchNotes(q, limit)
          return toolText({ ok: true, count: rows.length, notes: rows.map((r) => clipRow(r, SEARCH_EXCERPT_MAX + 64)) })
        }
        const like = `%${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
        const rows = await query(
          "SELECT id, ref_code, title, folder, status, updated_at, substr(body, 1, ?) AS excerpt FROM notes WHERE (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\') AND folder != 'journal' AND id NOT LIKE 'journal/%' ORDER BY updated_at DESC LIMIT ?",
          [SEARCH_EXCERPT_MAX, like, like, limit],
        )
        return toolText({ ok: true, count: rows.length, notes: rows.map((r) => clipRow(r, SEARCH_EXCERPT_MAX + 64)) })
      }
      if (name === "query") {
        if (useDashboard()) {
          return toolText({
            ok: false,
            error: "raw_sql_unavailable_on_dashboard_backend: raw SQL is disabled when COMPANION_DB_BACKEND=dashboard; use note or search",
          }, true)
        }
        const sql = assertReadOnlySql(typeof args.sql === "string" ? args.sql : "")
        const rawArgs = Array.isArray(args.args) ? args.args : []
        const sqlArgs: SqlArg[] = rawArgs.map((v) => (typeof v === "string" || typeof v === "number" ? v : null))
        const rows = await query(sql, sqlArgs)
        const truncated = rows.length > QUERY_MAX_ROWS
        return toolText({ ok: true, count: Math.min(rows.length, QUERY_MAX_ROWS), ...(truncated ? { truncated: true } : {}), rows: rows.slice(0, QUERY_MAX_ROWS).map((r) => clipRow(r, QUERY_CELL_MAX)) })
      }
      return toolText({ ok: false, error: `unknown_tool: ${name} (this server is read-only: note, search, query)` }, true)
    } catch (err) {
      return toolText({ ok: false, error: dbErrorText(err) }, true)
    }
  }

  async function handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return rpcErr(null, -32600, "Invalid Request")
    const msg = raw as JsonRpcMessage
    const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null
    const method = typeof msg.method === "string" ? msg.method : ""
    if (!method) return rpcErr(id, -32600, "Invalid Request: missing method")
    if (!("id" in msg) || msg.id === undefined) return null
    if (method.startsWith("notifications/")) return null
    if (method === "ping") return rpcOk(id, {})
    if (method === "initialize") {
      return rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: WORKER_DB_MCP_SERVER_NAME, version: "1.0.0", readOnly: true },
      })
    }
    if (method === "tools/list") return rpcOk(id, { tools: WORKER_DB_MCP_TOOLS })
    if (method === "tools/call") {
      const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {}
      const name = typeof params.name === "string" ? params.name : ""
      if (!name) return rpcErr(id, -32602, "Invalid params: missing tool name")
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments as Record<string, unknown> : {}
      return rpcOk(id, await callTool(name, args))
    }
    return rpcErr(id, -32601, `Method not found: ${method}`)
  }

  return { handleMessage, callTool }
}

async function serveStdio(): Promise<void> {
  const server = createWorkerDbMcp()
  const rl = createInterface({ input: process.stdin, terminal: false })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let msg: unknown
    try {
      msg = JSON.parse(text)
    } catch {
      process.stdout.write(`${JSON.stringify(rpcErr(null, -32700, "Parse error"))}\n`)
      continue
    }
    const res = await server.handleMessage(msg)
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`)
  }
}

if (import.meta.main) void serveStdio()

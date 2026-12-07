import {
  DashboardUnreachable,
  companionDbBackend,
  getChartOfAccounts,
  getNote,
  listAccounting,
  listNotes,
  listNotesFull,
  listNotesLite,
  listTasks,
  listTasksByNote,
  searchDashboard,
  updateTask,
} from "./dashboard-client"
import {
  type CanvasNode,
  type ContextPrompt,
  NOTE_TRUNCATED,
  type ReferencedNote,
  oneLine,
  referenceRef,
} from "./canvas"
import { MINE, MINE_LIMIT, type TaskRow, type WriteResult, normDate } from "./my-tasks"

// Normalized read/write adapters over tls-dashboard-v2's live HTTP API (Postgres-backed
// after S6 cutover). Activated only when COMPANION_DB_BACKEND=dashboard; every caller
// stays on tls-sqld by default and rolls back cleanly by unsetting that env var.
// Auth headers (X-API-Key) are added per call by dashboard-client.ts; secrets are never
// read or logged here.

const REF_CODE_RE = /^[A-Z]{3}-[A-Z0-9]{4}$/i
const CANVAS_BODY_MAX = 32_000
const SEARCH_EXCERPT_MAX = 240

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "")
const optStr = (v: unknown): string | null => {
  const s = str(v)
  return s ? s : null
}
const isJournalNote = (n: { folder?: string; id?: string }): boolean =>
  n.folder === "journal" || (typeof n.id === "string" && n.id.startsWith("journal/"))

const sortTs = (v: string | null | undefined): string => (v ?? "").replace("T", " ").slice(0, 19)
const clipCanvasBody = (text: string): string =>
  text.length > CANVAS_BODY_MAX ? text.slice(0, CANVAS_BODY_MAX - NOTE_TRUNCATED.length) + NOTE_TRUNCATED : text

export interface DashboardNote {
  id: string
  ref_code: string | null
  title: string
  folder: string
  status: string | null
  type: string | null
  tags: string[]
  updated_at: string | null
  body: string
}

export interface DashboardTask {
  id: string
  noteId: string
  parentId: string | null
  text: string
  description: string | null
  done: boolean
  dueDate: string | null
  position: number
  assignee: string | null
  dispatchStatus: string | null
  noteTitle: string | null
  noteFolder: string | null
  updatedAt?: string | null
  rowVersion?: string | null
}

function assertOkArray(status: number, value: unknown, label: string): unknown[] {
  if (status !== 200 || !Array.isArray(value)) {
    throw new DashboardUnreachable(status, `${label} http ${status}`)
  }
  return value
}

function toNote(raw: unknown): DashboardNote | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id) return null
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === "string")
    : typeof raw.tags === "string" && raw.tags.startsWith("[")
      ? (() => {
          try {
            const p = JSON.parse(raw.tags) as unknown
            return Array.isArray(p) ? p.filter((t): t is string => typeof t === "string") : []
          } catch {
            return []
          }
        })()
      : []
  return {
    id: raw.id,
    ref_code: optStr(raw.ref_code),
    title: typeof raw.title === "string" ? raw.title : "",
    folder: typeof raw.folder === "string" ? raw.folder : "",
    status: optStr(raw.status),
    type: optStr(raw.type),
    tags,
    updated_at: optStr(raw.updated_at),
    body: typeof raw.body === "string" ? raw.body : "",
  }
}

/** Flatten nested subtasks returned by GET /api/tasks or GET /api/tasks/:noteId (cycle-safe). */
export function flattenDashboardTasks(raw: unknown): DashboardTask[] {
  if (!Array.isArray(raw)) return []
  const out: DashboardTask[] = []
  const seen = new Set<string>()
  const walk = (items: unknown[]) => {
    for (const item of items) {
      if (!isObj(item) || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue
      seen.add(item.id)
      const source = isObj(item.source) ? item.source : null
      out.push({
        id: item.id,
        noteId: str(item.noteId ?? item.note_id ?? source?.id),
        parentId: optStr(item.parentId ?? item.parent_id),
        text: typeof item.text === "string" ? item.text : "",
        description: optStr(item.description),
        done: item.done === true || Number(item.done ?? 0) === 1,
        dueDate: normDate(item.dueDate ?? item.due_date),
        position: Number(item.position ?? 0) || 0,
        assignee: optStr(item.assignee),
        dispatchStatus: optStr(item.dispatchStatus ?? item.dispatch_status),
        noteTitle: optStr(source?.title ?? item.note_title),
        noteFolder: optStr(source?.folder ?? item.note_folder),
        updatedAt: optStr(item.updatedAt ?? item.updated_at),
        rowVersion: optStr(item.rowVersion ?? item.row_version),
      })
      if (Array.isArray(item.subtasks)) walk(item.subtasks)
    }
  }
  walk(raw)
  return out
}

// ── Notes ────────────────────────────────────────────────────────────────────

/** Read one note by ref_code (e.g. PRJ-XXXX) or note id (folder/slug). null on 404. */
export async function dashboardGetNote(refOrId: string): Promise<DashboardNote | null> {
  const key = refOrId.trim()
  if (!key) return null
  const primary = REF_CODE_RE.test(key) ? { ref: key.toUpperCase() } : { id: key }
  const first = await getNote(primary)
  if (first.status === 200) return toNote(first.json)
  if (first.status !== 404) throw new DashboardUnreachable(first.status, `note http ${first.status}`)
  // Fallback in case a ref-like id or non-standard ref was passed.
  const secondary = "ref" in primary ? { id: key } : { ref: key }
  const second = await getNote(secondary)
  if (second.status === 200) return toNote(second.json)
  if (second.status === 404) return null
  throw new DashboardUnreachable(second.status, `note http ${second.status}`)
}

export async function dashboardListNotesFull(): Promise<DashboardNote[]> {
  const res = await listNotesFull()
  return assertOkArray(res.status, res.value, "notes?full=1")
    .map(toNote)
    .filter((n): n is DashboardNote => n !== null)
}

export async function dashboardListNotes(): Promise<DashboardNote[]> {
  const res = await listNotes()
  return assertOkArray(res.status, res.value, "notes")
    .map(toNote)
    .filter((n): n is DashboardNote => n !== null)
}

/** Search non-journal notes by title/body substring + dashboard full-text search, newest first. */
export async function dashboardSearchNotes(query: string, limit: number): Promise<Array<{
  id: string; ref_code: string | null; title: string; folder: string; status: string | null; updated_at: string | null; excerpt: string
}>> {
  const q = query.trim()
  if (!q) return []
  const [notes, search] = await Promise.all([
    dashboardListNotes(),
    searchDashboard(q, Math.min(200, Math.max(20, limit * 4))),
  ])
  if (search.status !== 200) throw new DashboardUnreachable(search.status, `search http ${search.status}`)

  const nonJournal = notes.filter((n) => !isJournalNote(n))
  const byId = new Map(nonJournal.map((n) => [n.id, n]))
  const needle = q.toLowerCase()
  const matched = new Map<string, { note: DashboardNote; snippet?: string }>()

  for (const n of nonJournal) {
    if (n.title.toLowerCase().includes(needle) || n.body.toLowerCase().includes(needle)) {
      matched.set(n.id, { note: n })
    }
  }
  const results = Array.isArray(search.json?.results) ? (search.json!.results as unknown[]) : []
  for (const r of results) {
    if (!isObj(r) || r.kind !== "note" || typeof r.id !== "string") continue
    const n = byId.get(r.id)
    if (!n) continue
    if (!matched.has(n.id)) matched.set(n.id, { note: n, snippet: optStr(r.snippet) ?? undefined })
  }

  return [...matched.values()]
    .sort((a, b) => sortTs(b.note.updated_at).localeCompare(sortTs(a.note.updated_at)))
    .slice(0, limit)
    .map(({ note, snippet }) => ({
      id: note.id,
      ref_code: note.ref_code,
      title: note.title,
      folder: note.folder,
      status: note.status,
      updated_at: note.updated_at,
      excerpt: (note.body || snippet || "").slice(0, SEARCH_EXCERPT_MAX),
    }))
}

/** Boot read (wiring/brain.ts): newest resources/ note carrying the given tag. */
export async function dashboardBrainMemoryRef(tag: string): Promise<string | null> {
  const notes = await dashboardListNotes()
  const match = notes
    .filter((n) => n.folder === "resources" && n.tags.includes(tag) && n.ref_code)
    .sort((a, b) => sortTs(b.updated_at).localeCompare(sortTs(a.updated_at)))[0]
  return match?.ref_code ?? null
}

/** Backend-aware brain memory lookup (dashboard HTTP when COMPANION_DB_BACKEND=dashboard, else tls-sqld). */
export async function resolveBrainMemoryRef(
  tag: string,
  sqldFallback: (sql: string, args: Array<string | number | null>) => Promise<Array<Record<string, string | number | null>>>,
): Promise<string | null> {
  if (companionDbBackend() === "dashboard") return dashboardBrainMemoryRef(tag)
  const rows = await sqldFallback(
    "SELECT ref_code FROM notes WHERE folder = 'resources' AND tags LIKE ? ORDER BY updated_at DESC LIMIT 1",
    [`%"${tag}"%`],
  )
  return typeof rows[0]?.ref_code === "string" && rows[0].ref_code ? rows[0].ref_code : null
}

// ── Tasks (my-tasks, goals, auto-compact, canvas) ────────────────────────────

export async function dashboardListAllTasks(): Promise<DashboardTask[]> {
  const res = await listTasks()
  return flattenDashboardTasks(assertOkArray(res.status, res.value, "tasks"))
}

export async function dashboardListNoteTasks(noteId: string): Promise<DashboardTask[]> {
  const res = await listTasksByNote(noteId)
  return flattenDashboardTasks(assertOkArray(res.status, res.value, "tasks/:noteId"))
}

/** Jeremie's open tasks (GET /api/tasks + GET /api/notes?lite=1 for note ref_code). */
export async function dashboardListMine(): Promise<TaskRow[]> {
  const [tasks, liteRes] = await Promise.all([dashboardListAllTasks(), listNotesLite()])
  const refs = new Map<string, string | null>()
  if (liteRes.status === 200 && Array.isArray(liteRes.value)) {
    for (const raw of liteRes.value) {
      if (isObj(raw) && typeof raw.id === "string") refs.set(raw.id, optStr(raw.ref_code))
    }
  }
  return tasks
    .filter((t) => !t.done && !!t.assignee && MINE.includes(t.assignee))
    .sort((a, b) => (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : a.position - b.position))
    .slice(0, MINE_LIMIT)
    .map((t): TaskRow => ({
      id: t.id,
      noteId: t.noteId,
      parentId: t.parentId,
      text: t.text,
      description: t.description,
      due: t.dueDate,
      position: t.position,
      noteTitle: t.noteTitle,
      noteRef: refs.get(t.noteId) ?? null,
      noteFolder: t.noteFolder,
    }))
}

async function findMyTask(id: string): Promise<DashboardTask | null> {
  const tasks = await dashboardListAllTasks()
  const hit = tasks.find((t) => t.id === id)
  return hit && hit.assignee && MINE.includes(hit.assignee) ? hit : null
}

export async function dashboardSetMineDone(id: string, done: boolean): Promise<WriteResult> {
  const cur = await findMyTask(id)
  if (!cur) return { ok: false, error: "no_such_task" }
  if (cur.done === done) return { ok: true, done: cur.done, due: cur.dueDate }
  const res = await updateTask(id, { done })
  if (res.status === 404) return { ok: false, error: "no_such_task" }
  if (res.status < 200 || res.status >= 300 || res.json?.ok === false) {
    throw new DashboardUnreachable(res.status, `task update http ${res.status}`)
  }
  return { ok: true, done, due: cur.dueDate }
}

export async function dashboardSetMineDue(id: string, due: string | null): Promise<WriteResult> {
  const cur = await findMyTask(id)
  if (!cur) return { ok: false, error: "no_such_task" }
  if (cur.dueDate === due) return { ok: true, done: cur.done, due: cur.dueDate }
  const res = await updateTask(id, { due_date: due ?? "" })
  if (res.status === 404) return { ok: false, error: "no_such_task" }
  if (res.status < 200 || res.status >= 300 || res.json?.ok === false) {
    throw new DashboardUnreachable(res.status, `task update http ${res.status}`)
  }
  return { ok: true, done: cur.done, due }
}

/** Auto-compact rollover read (wiring/auto-compact.ts): notes this session touched + their open tasks. */
export async function dashboardAutoCompactNoteState(
  ids: string[],
  refs: string[],
): Promise<{ notes: Array<{ id: string; ref: string; openTasks: string[] }>; human: string[] }> {
  const keys = [...new Set([...ids.slice(0, 4), ...refs.slice(0, 4)])]
  if (!keys.length) return { notes: [], human: [] }
  const fetched = await Promise.all(keys.map((k) => dashboardGetNote(k).catch(() => null)))
  const seen = new Set<string>()
  const resolved: DashboardNote[] = []
  for (const n of fetched) {
    if (!n || seen.has(n.id)) continue
    seen.add(n.id)
    resolved.push(n)
  }
  const rank = (n: DashboardNote): number => {
    const i = ids.indexOf(n.id)
    const j = refs.indexOf(n.ref_code ?? "")
    return Math.min(i < 0 ? 99 : i, j < 0 ? 99 : j)
  }
  const human: string[] = []
  const notes = await Promise.all(
    resolved
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, 4)
      .map(async (n) => {
        const tasks = (await dashboardListNoteTasks(n.id))
          .filter((t) => !t.done)
          .sort((a, b) => a.position - b.position)
          .slice(0, 12)
        const mine = tasks.filter((t) => !!t.assignee && MINE.includes(t.assignee))
        human.push(...mine.map((t) => t.text))
        return {
          id: n.id,
          ref: n.ref_code ?? "",
          openTasks: tasks.filter((t) => !mine.includes(t)).map((t) => t.text),
        }
      }),
  )
  return { notes, human }
}

// ── Canvas (linked notes & task context prompt) ──────────────────────────────

export async function dashboardReadCanvasReferences(nodes: CanvasNode[]): Promise<ReferencedNote[]> {
  const uniqueRefs = [...new Set(nodes.map((n) => n.ref).filter(Boolean))]
  const fetched = new Map<string, DashboardNote | null>()
  await Promise.all(
    uniqueRefs.map(async (ref) => {
      const note = await dashboardGetNote(ref)
      fetched.set(ref, note && !isJournalNote(note) ? note : null)
    }),
  )
  return nodes.map((n): ReferencedNote => {
    if (!n.ref) {
      const text = str(n.data.text)
      return {
        nodeId: n.id,
        ref: referenceRef(n),
        refCode: "",
        title: str(n.data.title),
        body: clipCanvasBody(text),
        source: "canvas",
        updatedAt: n.updatedAt,
        truncated: text.length > CANVAS_BODY_MAX,
      }
    }
    const row = fetched.get(n.ref)
    if (!row) {
      return {
        nodeId: n.id,
        ref: n.ref,
        refCode: "",
        title: str(n.data.title),
        body: "",
        source: "notes",
        updatedAt: "",
        truncated: false,
        missing: true,
      }
    }
    return {
      nodeId: n.id,
      ref: n.ref,
      refCode: row.ref_code ?? "",
      title: row.title,
      body: clipCanvasBody(row.body),
      source: "notes",
      updatedAt: row.updated_at ?? "",
      truncated: row.body.length > CANVAS_BODY_MAX,
    }
  })
}

export async function dashboardCanvasContextPrompt(node: CanvasNode): Promise<ContextPrompt> {
  if (node.kind !== "task" || !node.ref) return { ok: false, error: "source_not_found" }
  const tasks = await dashboardListAllTasks()
  const t = tasks.find((x) => x.id === node.ref)
  if (!t) return { ok: false, error: "source_not_found" }
  if (!t.text.trim()) return { ok: false, error: "source_empty" }
  const note = t.noteId ? await dashboardGetNote(t.noteId).catch(() => null) : null
  const refCode = note?.ref_code ?? ""
  const title = note?.title || t.noteTitle || ""
  const label = [refCode, title && `"${title}"`].filter(Boolean).join(" ")
  const head = `Canvas task (task ${node.ref}${label ? `, note ${label}` : ""}) — start working on it: `
  return { ok: true, text: oneLine(head + t.text.trim() + (t.description ? `\n${t.description}` : "")) }
}

// ── Receipt QA (accounting duplicate check + chart of accounts) ──────────────

export async function dashboardDupExpenses(
  date: string,
  excludeId: string,
): Promise<Array<{ id: string; merchant: string; total: string }>> {
  const res = await listAccounting()
  const rows = assertOkArray(res.status, res.value, "accounting")
  const out: Array<{ id: string; merchant: string; total: string }> = []
  for (const raw of rows) {
    if (!isObj(raw)) continue
    const id = str(raw.id)
    if (!id || id === excludeId || str(raw.date) !== date) continue
    out.push({ id, merchant: str(raw.merchant), total: str(raw.total) })
    if (out.length >= 200) break
  }
  return out
}

export async function dashboardChartRows(): Promise<Array<{ code: string; name: string }>> {
  const res = await getChartOfAccounts()
  if (res.status !== 200 || !Array.isArray(res.json?.entries)) {
    throw new DashboardUnreachable(res.status, `chart-of-accounts http ${res.status}`)
  }
  return (res.json!.entries as unknown[])
    .filter((e): e is Record<string, unknown> => isObj(e))
    .map((e) => ({ code: str(e.code), name: str(e.name) }))
    .filter((e) => e.code !== "" && e.name !== "")
}

import { basename } from "node:path"
import { redactSecrets } from "./secret-redact"

// Hot-path NDJSON stream parser and progress reducer (`*.hot.ts`).
// Invoked synchronously on every stdout line emitted by headless Claude, Codex,
// and Antigravity (`agy`) workers and Brain sessions.
// Enforced by lint/rules/hot-path-no-sync-io.yml and hot-path-no-timers.yml:
// zero sync fs/child_process I/O and zero timer allocations allowed here.

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/

/** The agent's own plan, read off its todo / plan tool: `source` todos = Claude TodoWrite or Gemini write_todos, plan = Codex todo_list. */
export interface PlanProgress { done: number; total: number; label: string; source: "todos" | "plan" }

/** A worker task's progress bar (snapshot, `builder_jobs` item, brain card `ref.progress`). source none = no plan seen:
 *  done / total are 0 and label is the last step. elapsedMs = turn start → last update. */
export interface WorkerProgress { done: number; total: number; label: string; source: PlanProgress["source"] | "none"; startedAt: number; elapsedMs: number }

export interface StreamJsonEvent {
  sessionId?: string; step?: string; assistantText?: string; textDelta?: string; resultText?: string; isError?: boolean; prUrl?: string; done?: boolean; plan?: PlanProgress
  stepType?: string; stepIndex?: number; stepState?: string
}

/** Step labels stay short enough for a phone card. */
export const STEP_LABEL_MAX = 40
export const clipLabel = (s: string): string => (s.length > STEP_LABEL_MAX ? `${s.slice(0, STEP_LABEL_MAX - 1)}…` : s)

/** The progress bar of a supervised task: its plan when it wrote one, else its last step. */
export function progressOf(t: { plan?: PlanProgress | null; step: string | null; turns?: ReadonlyArray<{ startedAt: number }>; startedAt: number; updatedAt: number; completedAt: number | null }): WorkerProgress {
  const turnStart = t.turns?.at(-1)?.startedAt ?? t.startedAt
  const time = { startedAt: turnStart, elapsedMs: Math.max(0, (t.completedAt ?? t.updatedAt) - turnStart) }
  return t.plan ? { ...t.plan, ...time } : { done: 0, total: 0, label: clipLabel(t.step ?? "Working"), source: "none", ...time }
}

/** Apply a stream event's plan / step to a task's progress: the worker's own plan beats tool labels (its current item is
 *  the step, pct = done / total). false = the event carries no progress. */
export function applyProgressEvent(t: { plan?: PlanProgress | null; step: string | null; pct: number | null; sessionStarted: boolean }, ev: StreamJsonEvent): boolean {
  if (ev.plan) t.plan = ev.plan
  if (!ev.step && !ev.plan) return false
  t.sessionStarted = true; t.step = t.plan?.label ?? ev.step ?? t.step
  t.pct = t.plan ? Math.round((t.plan.done / t.plan.total) * 100) : Math.min(90, Math.max(10, (t.pct ?? 5) + 8))
  return true
}

const SUBCOMMAND_TOOLS = new Set(["git", "gh", "bun", "npm", "pnpm", "yarn", "npx", "bunx", "cargo", "go", "docker", "turso", "herdr", "uv", "pip", "brew", "xcodebuild", "swift"])
const TEST_RE = /^(?:(?:bun|npm|pnpm|yarn|cargo|go|swift|deno)\s+(?:run\s+)?test|pytest|vitest|jest|python3?\s+-m\s+pytest|uv\s+run\s+pytest)\b/
const TYPECHECK_RE = /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?)?(?:tsc|typecheck|type-check)\b/
const BUILD_RE = /^(?:(?:bun|npm|pnpm|yarn)\s+run\s+build|yarn\s+build|(?:astro|vite)\s+build)\b/
const HEREDOC_RE = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\b/g
/** Commands that say nothing about what the worker is doing: skipped when picking the real command of a chain. */
const NOISE_COMMANDS = new Set(["cd", "pushd", "popd", "set", "true", "echo", "exit"])
/** Wrappers that run the next command; the flags that take a value are listed so the value isn't mistaken for the command. */
const WRAPPERS: Record<string, Set<string>> = {
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group"]),
  xargs: new Set(["-n", "-I", "-P", "-d", "-L", "-s", "-E", "-a"]),
  env: new Set(["-u", "-C", "-S"]),
  nohup: new Set(), time: new Set(), stdbuf: new Set(), npx: new Set(), bunx: new Set(), pnpx: new Set(),
}

/** Split a script on && || ; & and newlines outside quotes (2>&1 and &> are redirects); a pipeline keeps only its first command. */
function chainSegments(s: string): string[] {
  const out: string[] = []
  let cur = "", quote = "", piped = false
  const add = (x: string): void => { if (!piped) cur += x }
  const flush = (): void => { out.push(cur); cur = ""; piped = false }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === "\\" && quote !== "'") { add(c + (s[++i] ?? "")); continue }
    if (quote) { if (c === quote) quote = ""; add(c); continue }
    if (c === "'" || c === '"') { quote = c; add(c); continue }
    if (c === "|") { if (s[i + 1] === "|") { flush(); i++ } else piped = true; continue }
    if (c === ";" || c === "\n" || (c === "&" && !"<>".includes(s[i - 1] ?? "x") && s[i + 1] !== ">")) { flush(); continue }
    add(c)
  }
  out.push(cur)
  return out
}

const shellWords = (seg: string): string[] =>
  (seg.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"?|'[^']*'?)+/gs) ?? []).map((w) => w.replace(/\\(.)|"((?:[^"\\]|\\.)*)"?|'([^']*)'?/gs, (_, e, d, q) => e ?? d ?? q))

/** Drop leading `VAR=x`, `export`, `timeout 600`, `nice -n 5`, `sudo -u x`, `nohup`, `npx` … until the real command. */
function stripWrappers(words: string[]): string[] {
  const w = [...words]
  for (;;) {
    const head = w[0] ? basename(w[0]) : ""
    if (head === "export" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0] ?? "")) { w.shift(); continue }
    if (!Object.hasOwn(WRAPPERS, head)) return w
    const valueFlags = WRAPPERS[head]!
    w.shift()
    while (w[0]?.startsWith("-")) if (valueFlags.has(w.shift()!)) w.shift()
    if (head === "timeout" && /^\d/.test(w[0] ?? "")) w.shift()
  }
}

/** The last meaningful command of a script, as words: `cd x && timeout 5 bash -c 'gh pr checks'` → [gh, pr, checks]. */
function lastCommand(script: string): string[] | null {
  let found: string[] | null = null
  for (const seg of chainSegments(script.replace(HEREDOC_RE, ""))) {
    let w = stripWrappers(shellWords(seg))
    if (/^(?:ba|z|da)?sh$/.test(w[0] ? basename(w[0]) : "")) {
      let c = 1
      for (; /^[-+]./.test(w[c] ?? "") && w[c] !== "--" && !/^-[a-z]*c[a-z]*$/.test(w[c]!); c++) {
        if (/^(?:[-+][oO]|--rcfile|--init-file)$/.test(w[c]!)) c++
      }
      if (/^-[a-z]*c[a-z]*$/.test(w[c] ?? "")) w = (w[c + 1] !== undefined ? lastCommand(w[c + 1]!) : null) ?? []
    }
    if (w.length && !NOISE_COMMANDS.has(basename(w[0]!))) found = w
  }
  return found
}

/** A known command as a phrase, null = no phrase (the caller labels it "Running: <command>"). Matches on the command word and
 *  its leading words only, never on argument text. */
function commandPhrase(head: string, w: string[]): string | null {
  const [a, b] = [w[1], w[2]]
  const rest = w.slice(1)
  if (head === "gh") {
    if (rest.includes("--watch") || (a === "pr" && b === "checks") || (a === "run" && b === "watch")) return "Waiting for CI"
    if (a === "pr" && b === "create") return "Opening PR"
    if (a === "pr" && (b === "view" || b === "list")) return "Checking PR"
    return null
  }
  if (head === "git") return a === "push" ? "Pushing" : a === "commit" ? "Committing" : null
  if (head === "curl") return "Calling an API"
  if (head === "sleep") return "Waiting"
  if (head === "docker") return a === "build" ? "Building image" : null
  if (head === "wrangler") return a === "deploy" ? (rest.some((x) => /^(?:--env=?)?staging$/.test(x) || x === "--env=staging") ? "Deploying (staging)" : "Deploying") : null
  if (head === "gcloud") return a === "run" && b === "deploy" ? "Deploying to Cloud Run" : null
  if (head === "xcodebuild") return rest.includes("test") ? "Running tests" : null
  const lead = w.slice(0, 4).join(" ")
  return TEST_RE.test(lead) ? "Running tests" : TYPECHECK_RE.test(lead) ? "Type-checking" : BUILD_RE.test(lead) ? "Building" : null
}

/**
 * A shell command as a human label: "Waiting for CI", "Running tests", or "Running: <command word>" (plus its subcommand
 * for git / gh / bun …). The real command only: env assignments, `timeout 600`, `nohup`, `sudo`, `bash -c '…'`, `cd … &&`
 * and `export …;` are looked through. Never the pipeline, never an argument: no token or file content reaches the label.
 */
export function commandLabel(raw: unknown): string {
  const s = typeof raw === "string" ? raw
    : Array.isArray(raw) ? raw.filter((a): a is string => typeof a === "string").map((a) => (/[\s'"\\]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(" ") : ""
  const w = lastCommand(s)
  if (!w) return "Running command"
  const head = basename(w[0]!)
  const phrase = commandPhrase(head, w)
  if (phrase) return phrase
  if (!/^[A-Za-z0-9._+-]{1,32}$/.test(head)) return "Running command"
  const word = (x: string | undefined): boolean => !!x && /^[a-z][a-z0-9:-]{0,20}$/.test(x)
  const sub = SUBCOMMAND_TOOLS.has(head) && word(w[1]) ? ` ${w[1]}${w[1] === "run" && word(w[2]) ? ` ${w[2]}` : ""}` : ""
  return clipLabel(`Running: ${head}${sub}`)
}

function shortPath(raw: unknown, prefix: string): string {
  const base = typeof raw === "string" && raw.trim() ? basename(raw.trim()) : ""
  return clipLabel(base ? `${prefix} ${base}` : prefix)
}

/** A full todo list (TodoWrite `todos[{content, status, activeForm}]`, write_todos `todos[{description, status}]`,
 *  TodoList `todos[{title, status}]`, Codex `items[{text, completed}]`) → done / total and the current item. null = not a usable list. */
export function planProgress(items: unknown, source: PlanProgress["source"]): PlanProgress | null {
  if (!Array.isArray(items)) return null
  const list = items.filter((i): i is Record<string, unknown> => !!i && typeof i === "object")
    .map((i) => ({
      text: [i.activeForm, i.content, i.description, i.text, i.step, i.title].find((v): v is string => typeof v === "string" && !!v.trim()) ?? "",
      todo: [i.content, i.description, i.text, i.step, i.title].find((v): v is string => typeof v === "string" && !!v.trim()) ?? "",
      status: i.completed === true || i.status === "done" ? "completed" : typeof i.status === "string" ? i.status : "pending",
    }))
    .filter((i) => i.status !== "cancelled")
  if (!list.length) return null
  const done = list.filter((i) => i.status === "completed").length
  const current = list.find((i) => i.status === "in_progress") ?? list.find((i) => i.status !== "completed")
  const label = current ? (current.status === "in_progress" ? current.text : current.todo) : "Wrapping up"
  return { done, total: list.length, label: clipLabel(redactSecrets(label).replace(/\s+/g, " ").trim() || "Working"), source }
}

function setPlan(out: StreamJsonEvent, items: unknown, source: PlanProgress["source"]): void {
  const plan = planProgress(items, source)
  if (plan) out.plan = plan
}

function toolStep(name: string, input: Record<string, unknown>): string {
  const path = input.file_path ?? input.path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit" || name === "write_file" || name === "edit_file" || name === "replace" || name === "write_to_file" || name === "replace_file_content" || name === "multi_replace_file_content") return shortPath(path, "Editing")
  if (name === "Read" || name === "read_file" || name === "view_file") return shortPath(path, "Reading")
  const pattern = input.pattern ?? input.Query ?? input.Pattern
  if (name === "Grep" || name === "search_file_content" || name === "grep_search") return typeof pattern === "string" && pattern.trim() ? clipLabel(`Searching ${redactSecrets(pattern.trim())}`) : "Searching codebase"
  if (name === "Glob" || name === "glob" || name === "find_by_name" || name === "list_dir") return typeof pattern === "string" && pattern.trim() ? clipLabel(`Listing ${pattern.trim()}`) : "Listing files"
  if (name === "Bash" || name === "run_shell_command" || name === "run_command") {
    const said = typeof input.description === "string" ? redactSecrets(input.description).replace(/\s+/g, " ").trim() : ""
    return said ? clipLabel(said) : commandLabel(input.command ?? input.CommandLine)
  }
  if (name === "TodoWrite" || name === "write_todos" || name === "TodoList") return "Updating plan"
  return clipLabel(`Tool: ${name.split("__").at(-1)}`)
}

/** Parse one NDJSON line from headless `claude`, `codex`, or `agy` (family gemini). Pure & never throws. */
export function parseStreamJsonLine(line: string): StreamJsonEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return null
  let obj: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>
  } catch { return null }
  if (!obj) return null

  const out: StreamJsonEvent = {}
  if (typeof obj.session_id === "string" && obj.session_id.trim()) out.sessionId = obj.session_id.trim()
  if (typeof obj.thread_id === "string" && obj.thread_id.trim()) out.sessionId = obj.thread_id.trim()

  if (obj.event === "init" || obj.event === "step_update" || obj.event === "result" || obj.event === "error") {
    const body = [obj.init, obj.step_update, obj.result].find((v) => v && typeof v === "object" && !Array.isArray(v)) as Record<string, unknown> | undefined
    const cid = obj.conversation_id ?? body?.conversation_id
    if (typeof cid === "string" && cid.trim()) out.sessionId = cid.trim()
    if (obj.event === "step_update" && body) {
      if (body.step_type === "tool" && body.state === "ACTIVE") {
        const info = body.tool_info && typeof body.tool_info === "object" ? (body.tool_info as Record<string, unknown>) : {}
        const params = info.parameters && typeof info.parameters === "object" && !Array.isArray(info.parameters) ? (info.parameters as Record<string, unknown>) : {}
        out.step = toolStep(String(body.tool_name ?? info.name ?? "tool"), params)
        if (body.tool_name === "write_todos" || info.name === "write_todos") setPlan(out, params.todos, "todos")
      } else if (body.step_type !== "tool" && body.step_type !== "user_input" && body.step_type !== "system_message") {
        if (typeof body.step_type === "string") out.stepType = body.step_type
        if (typeof body.step_index === "number") out.stepIndex = body.step_index
        if (typeof body.state === "string") out.stepState = body.state
        const delta = typeof body.delta === "string" ? body.delta : typeof obj.delta === "string" ? obj.delta : ""
        const msgContent = body.message && typeof body.message === "object" ? (body.message as Record<string, unknown>).content : undefined
        const text = typeof body.text === "string" ? body.text : typeof body.content === "string" ? body.content : typeof body.response === "string" ? body.response : typeof msgContent === "string" ? msgContent : ""
        if (delta) { out.textDelta = delta; out.assistantText = delta }
        else if (text.trim()) { out.assistantText = text.trim(); const pr = out.assistantText.match(PR_URL_RE)?.[0]; if (pr) out.prUrl = pr }
      }
    }
    if (obj.event === "result" || obj.event === "error") {
      out.done = true
      out.isError = obj.event === "error" || body?.status !== "SUCCESS"
      const errObj = (obj.error ?? body?.error) as unknown
      const msg = typeof body?.response === "string" && body.response.trim() ? body.response
        : typeof errObj === "string" ? errObj : errObj && typeof errObj === "object" && typeof (errObj as Record<string, unknown>).message === "string" ? String((errObj as Record<string, unknown>).message)
        : typeof obj.message === "string" ? obj.message : ""
      if (msg.trim()) {
        out.resultText = msg.trim()
        const pr = out.resultText.match(PR_URL_RE)?.[0]
        if (pr) out.prUrl = pr
      }
    }
    return Object.keys(out).length > 0 ? out : null
  }

  if (obj.type === "content_block_delta" || obj.type === "text_delta" || obj.event === "text_delta" || obj.event === "assistant_delta") {
    const dObj = obj.delta && typeof obj.delta === "object" ? (obj.delta as Record<string, unknown>) : null
    const delta = typeof obj.delta === "string" ? obj.delta : typeof dObj?.text === "string" ? dObj.text : typeof obj.text === "string" ? obj.text : ""
    if (delta) { out.textDelta = delta; out.assistantText = delta; return out }
  }

  if (obj.type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null
    const content = Array.isArray(msg?.content) ? msg.content : []
    const texts: string[] = []
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      const b = block as Record<string, unknown>
      if (b.type === "tool_use" && typeof b.name === "string") {
        const input = b.input && typeof b.input === "object" && !Array.isArray(b.input) ? (b.input as Record<string, unknown>) : {}
        out.step = toolStep(b.name, input)
        if (b.name === "TodoWrite") setPlan(out, input.todos, "todos")
      } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        texts.push(b.text.trim())
      }
    }
    if (texts.length > 0) {
      out.assistantText = texts.join("\n")
      const pr = out.assistantText.match(PR_URL_RE)?.[0]
      if (pr) out.prUrl = pr
    }
    return Object.keys(out).length > 0 ? out : null
  }

  if (obj.type === "item.started" || obj.type === "item.updated" || obj.type === "item.completed") {
    const item = obj.item && typeof obj.item === "object" && !Array.isArray(obj.item) ? (obj.item as Record<string, unknown>) : null
    if (item) {
      if (item.type === "todo_list") setPlan(out, item.items, "plan")
      else if (obj.type === "item.updated") { /* only a plan's updates matter */ }
      else if (item.type === "command_execution") out.step = commandLabel(item.command)
      else if (item.type === "file_change") out.step = "Editing files"
      else if (item.type === "mcp_tool_call") out.step = clipLabel(`Tool: ${String(item.tool ?? item.server ?? "mcp")}`)
      else if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        out.assistantText = item.text.trim()
        const pr = out.assistantText.match(PR_URL_RE)?.[0]
        if (pr) out.prUrl = pr
      }
    }
    return Object.keys(out).length > 0 ? out : null
  }

  if (obj.type === "turn.completed") { out.done = true; out.isError = false; return out }
  if (obj.type === "turn.failed" || obj.type === "error") {
    out.done = true; out.isError = true
    const errObj = obj.error && typeof obj.error === "object" ? (obj.error as Record<string, unknown>) : null
    const msg = typeof errObj?.message === "string" ? errObj.message : typeof obj.message === "string" ? obj.message : ""
    if (msg.trim()) out.resultText = msg.trim()
    return out
  }

  if (obj.type === "tool_use") {
    const toolName = typeof obj.tool_name === "string" ? obj.tool_name : typeof obj.name === "string" ? obj.name : "tool"
    const params = (obj.parameters && typeof obj.parameters === "object" && !Array.isArray(obj.parameters))
      ? (obj.parameters as Record<string, unknown>)
      : (obj.input && typeof obj.input === "object" && !Array.isArray(obj.input))
      ? (obj.input as Record<string, unknown>)
      : {}
    out.step = toolStep(toolName, params)
    if (toolName === "write_todos") setPlan(out, params.todos, "todos")
    return out
  }

  if (obj.type === "message" && obj.role === "assistant" && typeof obj.content === "string" && obj.content.trim()) {
    out.assistantText = obj.content.trim()
    const pr = out.assistantText.match(PR_URL_RE)?.[0]
    if (pr) out.prUrl = pr
    return out
  }

  if (obj.type === "result") {
    out.done = true
    const errObj = obj.error && typeof obj.error === "object" ? (obj.error as Record<string, unknown>) : null
    out.isError = obj.is_error === true || obj.status === "error" || (typeof obj.subtype === "string" && obj.subtype.startsWith("error"))
    if (typeof obj.result === "string" && obj.result.trim()) {
      out.resultText = obj.result.trim()
      const pr = out.resultText.match(PR_URL_RE)?.[0]
      if (pr) out.prUrl = pr
    } else if (typeof errObj?.message === "string" && errObj.message.trim()) {
      out.resultText = errObj.message.trim()
    }
    return out
  }

  // kimi (`-p --output-format stream-json`): role-tagged rows, no `type` on assistant rows. Tool calls arrive
  // OpenAI-style (`tool_calls[].function.{name,arguments}`, arguments a JSON string); the closing
  // `session.resume_hint` meta row only prints once the turn ended cleanly, so it marks done (errors exit
  // non-zero with a plain-text stderr line instead — the supervisor's exit path reports those).
  if (obj.role === "assistant") {
    if (Array.isArray(obj.tool_calls)) {
      for (const call of obj.tool_calls) {
        if (!call || typeof call !== "object") continue
        const fn = (call as Record<string, unknown>).function
        if (!fn || typeof fn !== "object" || Array.isArray(fn)) continue
        const f = fn as Record<string, unknown>
        const name = typeof f.name === "string" && f.name.trim() ? f.name : "tool"
        let params: Record<string, unknown> = {}
        if (typeof f.arguments === "string") {
          try { const p: unknown = JSON.parse(f.arguments); if (p && typeof p === "object" && !Array.isArray(p)) params = p as Record<string, unknown> } catch { /* partial args */ }
        } else if (f.arguments && typeof f.arguments === "object" && !Array.isArray(f.arguments)) params = f.arguments as Record<string, unknown>
        out.step = toolStep(name, params)
        if (name === "TodoList" || name === "TodoWrite" || name === "write_todos") setPlan(out, params.todos, "todos")
      }
    }
    if (typeof obj.content === "string" && obj.content.trim()) {
      out.assistantText = obj.content.trim()
      const pr = out.assistantText.match(PR_URL_RE)?.[0]
      if (pr) out.prUrl = pr
    }
    return Object.keys(out).length > 0 ? out : null
  }
  if (obj.role === "meta" && obj.type === "session.resume_hint") { out.done = true; out.isError = false; return out }

  return Object.keys(out).length > 0 ? out : null
}

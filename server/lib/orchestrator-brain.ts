import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { brainText } from "./brain"
import { pruneContext, turnsToInteractiveMessages } from "./context-pruning"
import { getFeatureFlags } from "./feature-flags"
import type { Turn } from "./orchestrator-chat"
import { db } from "./orchestrator-db"
import { parseCliResult } from "./cli-json"
import { buildDeterministicColdSummary, getSessionSummarySync, upsertSessionSummary } from "./session-summaries"
import { agyBin, buildPersistentGeminiArgs, formatGeminiStreamInput, parseStreamJsonLine } from "./worker-invocation"

// Orchestrator brain (PRJ-OR1T). Decides whether to answer a user message inline
// (chat) or propose dispatching a worker Claude (proposal). Phase 3 tiers the
// work by cost:
//   gate+chat  (classify, and answer if chat)  → Haiku — cheap, runs on EVERY message
//   compose    (proposal cwd+prompt)           → Opus  — only when the gate says task
// Runs via `claude -p` headless (Max OAuth, no API key). Two notes that shape the
// design:
//  - `claude -p` is a full agent WITH tools, so every call is pinned
//    classifier/responder-only (work tools denied + system prompt) or it just
//    DOES the task instead of routing it.
//  - Each `claude -p` carries a process-startup floor (no API-key path on Max to
//    avoid it), so a separate Sonnet "chat" tier would be a pure latency tax for
//    marginal quality. Instead the Haiku gate ALSO writes the chat reply in the
//    same call; only a task escalates to a second (Opus) call. Brain calls run
//    lean (brainArgs): no user settings, hooks, MCP, tools or session file, in a
//    bare cwd — measured 2026-10-04 on the Mac: ~6.4 s → ~3.0 s per gate call.

// A proposal files a notes DB agent task (orchestrator-one-queue P2): noteId + agent
// are the brain's pick, validated server-side against /projects and the agent
// allowlist; cwd is only for a live tmux run ("" when none).
export type BrainDecision =
  | { kind: "chat"; text: string }
  | { kind: "proposal"; cwd: string; prompt: string; reasoning: string; noteId: string | null; agent: string | null; title: string | null }

/** What compose may pick from: projects, dispatchable agents, the channel's own note. */
export interface ComposeTargets {
  projects: { noteId: string; ref: string | null; title: string }[]
  agents: string[]
  channelNoteId: string | null
  /** Every project (any status, with its repo) + the repo map, one line each; replaces `projects` in the prompt when set. */
  catalog?: string[]
  /** The front door's resolution for this message (Jev / alias / channel). */
  resolved?: { noteId: string | null; title: string; repo: string | null } | null
}

export interface DecideOpts {
  /** Skip the Haiku gate: the front door already knows this is a task. */
  forceTask?: boolean
}

const GATE_MODEL = process.env.COMPANION_GATE_MODEL || "gemini-4-carbon-low"
const COMPOSE_MODEL = process.env.COMPANION_COMPOSE_MODEL || "gemini-4-carbon-high"
const CALL_TIMEOUT_MS = 90_000
const BRAIN_MAX_ATTEMPTS = 3
const BRAIN_RETRY_BACKOFF_MS = 1500

// Run brain calls here — a directory with no .mcp.json — so claude -p doesn't
// load project MCP servers on every classification. The companion data dir fits.
const BRAIN_CWD = join(homedir(), ".claude-companion")

const NO_TOOLS_SYSTEM =
  "You have NO tools and must NEVER attempt to run, read, edit, or search anything. " +
  "Do not perform the user's task. Follow the output format exactly, nothing else."

/**
 * Lean headless argv (the Body investigator's startup flags): no user settings
 * (auto mode, hooks, plugins), no hooks, no MCP servers, no tools at all, no
 * session file. The prompt goes on stdin.
 */
export function brainArgs(bin: string, model: string): string[] {
  return [
    bin, "-p", "--model", model, "--output-format", "json",
    "--setting-sources", "project,local",
    "--settings", JSON.stringify({ disableAllHooks: true }),
    "--strict-mcp-config",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--tools", "",
    "--append-system-prompt", NO_TOOLS_SYSTEM,
  ]
}

// The launchd service PATH excludes ~/.local/bin where claude installs, so the
// bare name won't resolve under the daemon. Resolve to an absolute path.
function resolveClaudeBin(): string {
  const candidates = [join(homedir(), ".local/bin/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]
  return candidates.find((p) => existsSync(p)) ?? "claude"
}

function stripFence(s: string): string {
  return s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
}

export function history(turns: Turn[], env: Record<string, string | undefined> = process.env): string {
  if (!getFeatureFlags(env).ENABLE_CONTEXT_PRUNING) {
    const h = turns.slice(-20).map((t) => `${t.role}: ${brainText(t)}`).join("\n")
    return h || "(empty)"
  }
  const threadId = turns[0]?.threadId ?? ""
  const interactive = turnsToInteractiveMessages(turns)
  if (interactive.length === 0) return "(empty)"

  const stored = threadId ? getSessionSummarySync(db, threadId) : null
  const initial = pruneContext(interactive, stored?.summaryMarkdown)
  let summaryBlock = initial.coldSummarySystemBlock

  if (threadId && initial.coldMessages.length > 0) {
    const cursor = stored?.summarizedUpToTurnId ?? -1
    const unsummarized = initial.coldMessages.filter((m) => m.id > cursor)
    if (unsummarized.length > 0) {
      const nextMarkdown = buildDeterministicColdSummary(unsummarized, stored?.summaryMarkdown)
      const maxId = unsummarized.reduce((max, m) => Math.max(max, m.id), cursor)
      void upsertSessionSummary(db, { sessionId: threadId, summarizedUpToTurnId: maxId, summaryMarkdown: nextMarkdown })
      summaryBlock = nextMarkdown ? `### Cold Session Summary\n${nextMarkdown}` : undefined
    }
  }

  const lines = initial.messages.map((m) => {
    const roleLabel = m.role === "assistant" ? "orchestrator" : m.role === "tool" ? "worker" : "user"
    return `${roleLabel}: ${m.content}`
  })
  return [summaryBlock, ...lines].filter(Boolean).join("\n") || "(empty)"
}

export const AGY_NO_TOOLS_DENY: readonly string[] = [
  "read_file(*)",
  "view_file(*)",
  "grep_search(*)",
  "search_file_content(*)",
  "glob(*)",
  "find_by_name(*)",
  "list_dir(*)",
  "read_url_content(*)",
  "write_file(*)",
  "edit_file(*)",
  "run_command(*)",
  "command(*)",
  "search_web(*)",
  "invoke_subagent(*)",
  "define_subagent(*)",
  "manage_subagents(*)",
  "send_message(*)",
  "manage_task(*)",
  "run_workflow(*)",
  "swarm(*)",
  "schedule(*)",
  "schedule",
  "ask_question(*)",
  "update_steps(*)",
  "call_mcp_tool(*)",
  "list_resources(*)",
  "read_resource(*)",
  "mcp(*)",
]

/** Tool-less `agy` settings JSON for `runBrainCall`: disables slash commands, hooks, and every built-in & MCP tool. */
export function agyBrainCallSettings(): string {
  return JSON.stringify({
    disableSlashCommands: true,
    disableAllHooks: true,
    permissions: { deny: [...AGY_NO_TOOLS_DENY] },
  })
}

function isLegacyClaudeCliModel(model: string): boolean {
  return /^(?:claude(?:[- ]|$)|(?:opus|sonnet|haiku|fable)(?:\b|$))/i.test(model.trim())
}

function parseAgyStreamResult(out: string): string | null {
  let resultText = ""
  let assistantText = ""
  for (const line of out.split("\n")) {
    const ev = parseStreamJsonLine(line)
    if (!ev) continue
    if (ev.resultText && !ev.isError) resultText = ev.resultText
    if (ev.assistantText) assistantText += ev.textDelta ? ev.assistantText : (assistantText ? `\n${ev.assistantText}` : ev.assistantText)
  }
  const captured = (resultText || assistantText).trim()
  return captured || parseCliResult(out)
}

export interface RunModelOnceDeps {
  spawn?: typeof Bun.spawn
  agyPath?: string
  timeoutMs?: number
}

// One headless model call, tools disabled. Defaults to Gemini (`agy`); only an
// explicit legacy Claude model override invokes `claude -p`. Returns the model's
// text or null on any failure. Caller decides how to parse it.
export async function runModelOnce(model: string, prompt: string, deps: RunModelOnceDeps = {}): Promise<string | null> {
  const spawnFn = deps.spawn ?? Bun.spawn
  const timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS
  if (!isLegacyClaudeCliModel(model)) {
    let emptyCwd: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      emptyCwd = mkdtempSync(join(tmpdir(), "cc-agy-brain-call-"))
      chmodSync(emptyCwd, 0o700)
      // Deliver prompt via stdin (--print= --input-format stream-json) so arbitrary >90 KB prompts
      // never need temp-file read_file indirection while read_file(*) is denied.
      const args = buildPersistentGeminiArgs({
        mode: "plan",
        model,
        settings: agyBrainCallSettings(),
      })
      const stdinPayload = formatGeminiStreamInput(`[System: ${NO_TOOLS_SYSTEM}]\n\n${prompt}`)
      const proc = spawnFn([deps.agyPath ?? agyBin(), "--disable-slash-commands", ...args], {
        stdin: new Blob([stdinPayload]),
        stdout: "pipe",
        stderr: "pipe",
        cwd: emptyCwd,
        env: { ...process.env, DISPATCH_HEADLESS: "1" },
      })
      timer = setTimeout(() => { try { proc.kill() } catch { /* gone */ } }, timeoutMs)
      const [out] = await Promise.all([
        new Response(proc.stdout as ReadableStream).text(),
        new Response(proc.stderr as ReadableStream).text(),
      ])
      if ((await proc.exited) !== 0) return null
      return parseAgyStreamResult(out)
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
      if (emptyCwd) try { rmSync(emptyCwd, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const bin = resolveClaudeBin()
    const proc = spawnFn(brainArgs(bin, model), { stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", cwd: BRAIN_CWD, env: { ...process.env, DISPATCH_HEADLESS: "1" } })
    timer = setTimeout(() => { try { proc.kill() } catch { /* gone */ } }, timeoutMs)
    const [out] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
    ])
    if ((await proc.exited) !== 0) return null
    // Field order and leading warnings vary across CLI versions — see cli-json.ts.
    return parseCliResult(out)
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Retry the headless call before giving up. A null return means the model was
// genuinely unreachable, not that the user was unclear.
async function runClaude(model: string, prompt: string): Promise<string | null> {
  for (let attempt = 0; attempt < BRAIN_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await Bun.sleep(BRAIN_RETRY_BACKOFF_MS * attempt)
    const out = await runModelOnce(model, prompt)
    if (out !== null) return out
  }
  return null
}

/** One lean, tool-less `claude -p` (brainArgs) with the brain's retries; the model's text or null. */
export function runBrainCall(model: string, prompt: string): Promise<string | null> {
  return runClaude(model, prompt)
}

// Extra live context (e.g. the Body monitor digest, wiring/body.ts) placed
// before the thread. Empty when there is none, so prompts are unchanged.
export function contextLines(context: string | null): string[] {
  return context?.trim() ? ["Live system context (read-only; use it for health and work-queue questions):", context.trim(), ""] : []
}

// ---- tier 1: gate + chat (Haiku) ------------------------------------------

type Gate = { kind: "chat"; text: string } | { kind: "task" }

// One cheap call that classifies AND, when it's chat, writes the reply — so the
// common case costs a single Haiku call. A task returns just the marker; Opus
// composes the dispatch in tier 2.
async function gateAndChat(turns: Turn[], userMessage: string, context: string | null = null, projects: string[] = []): Promise<Gate | null> {
  const prompt = [
    "You are the orchestrator for Jeremie — one always-open chat that can dispatch work to worker Claude sessions.",
    "Classify the latest user message and respond accordingly. Return ONLY minified JSON, one of:",
    '{"kind":"chat","text":"<your concise direct reply>"}',
    '{"kind":"task"}',
    "",
    "CHAT = you can answer now: a question, a fact, planning, chit-chat, or anything ambiguous/underspecified. Put your reply in text.",
    "TASK = real work to dispatch to a worker in a project directory (run/build/edit/test something concrete). A stronger model will compose the dispatch — return just the marker, no text.",
    "A question about a specific project's code, versions, files or deploy state that the context below does not answer is a TASK (a worker checks it and reports back).",
    "Never ask Jeremie for a repo path, a directory, or permission to check: every project's repo is already known to the dispatcher.",
    ...(projects.length ? ["", "Jeremie's projects (any status; → repo when one is mapped):", ...projects] : []),
    "",
    ...contextLines(context),
    "Recent thread:",
    history(turns),
    "",
    "Latest user message:",
    userMessage,
  ].join("\n")
  const raw = await runClaude(GATE_MODEL, prompt)
  if (!raw) return null
  try {
    const o = JSON.parse(stripFence(raw)) as { kind?: string; text?: string }
    if (o.kind === "task") return { kind: "task" }
    if (o.kind === "chat" && typeof o.text === "string" && o.text.trim()) return { kind: "chat", text: o.text.trim() }
    return null
  } catch {
    return null
  }
}

// ---- tier 2: compose proposal (Opus) --------------------------------------

function parseProposal(raw: string, fallbackNoteId: string | null = null): BrainDecision | null {
  let obj: unknown
  try {
    obj = JSON.parse(stripFence(raw))
  } catch {
    return null
  }
  if (typeof obj !== "object" || obj === null) return null
  const o = obj as Record<string, unknown>
  if (o.kind === "chat" && typeof o.text === "string" && o.text.trim()) {
    return { kind: "chat", text: o.text.trim() }
  }
  if (o.kind === "proposal" && typeof o.prompt === "string" && o.prompt.trim() && typeof o.reasoning === "string") {
    const cwd = typeof o.cwd === "string" && o.cwd.startsWith("/") ? o.cwd : ""
    const noteId = typeof o.noteId === "string" && o.noteId.trim() ? o.noteId.trim() : fallbackNoteId
    if (!cwd && !noteId) return null
    const opt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null)
    return { kind: "proposal", cwd, prompt: o.prompt.trim(), reasoning: o.reasoning.trim(), noteId, agent: opt(o.agent), title: opt(o.title) }
  }
  return null
}

function targetLines(t: ComposeTargets | null): string[] {
  if (!t) return []
  const projects = t.catalog?.length ? t.catalog : t.projects.slice(0, 160).map((p) => `  - ${p.noteId}${p.ref ? ` (${p.ref})` : ""}: ${p.title}`)
  const r = t.resolved
  return [
    "- noteId = the project this task belongs to. Pick from ALL of Jeremie's projects (status shown when not active — an inactive project is still valid; → repo = its checkout):",
    ...(projects.length ? projects : ["  (none listed)"]),
    ...(r?.noteId ? [`- This message was resolved to the project ${r.noteId} (${r.title})${r.repo ? `, repo ${r.repo}` : ""} — use it unless the message clearly names another.`] : []),
    ...(!r?.noteId && r?.repo ? [`- This message is about the repo ${r.repo} (${r.title}) — use it as cwd.`] : []),
    ...(t.channelNoteId ? [`- This channel is the project ${t.channelNoteId} — use it unless the user explicitly names another project.`] : []),
    "- NEVER ask for a repo path, a directory or permission: the worker's repo comes from the project note. A check or question about a project (e.g. a dependency version) is a proposal for a worker to check and report.",
    `- agent = who runs it, one of: ${t.agents.slice(0, 60).join(", ") || "builder"} (code changes → builder).`,
    "- title = a short task title (≤ 80 chars).",
  ]
}

async function composeProposal(
  turns: Turn[], userMessage: string, candidateCwds: string[], channelCwd: string | null, context: string | null = null,
  targets: ComposeTargets | null = null,
): Promise<BrainDecision | null> {
  const dirs = candidateCwds.length ? candidateCwds.map((d) => `  - ${d}`).join("\n") : "  (none currently active)"
  const channelLine = channelCwd
    ? `- This conversation is the channel for the project at ${channelCwd} — dispatch there unless the user explicitly names another project.`
    : null
  const prompt = [
    "You are the orchestrator brain. The user wants real work done — compose a dispatch proposal for a worker Claude.",
    "Return ONLY minified JSON. No prose, no markdown fences. One of:",
    '{"kind":"proposal","noteId":"<project note id>","agent":"<agent slug>","title":"<short title>","cwd":"<absolute project dir, optional>","prompt":"<full self-contained task prompt for the worker>","reasoning":"<one sentence: why this worker, why now>"}',
    '{"kind":"chat","text":"<a clarifying question>"}   ← only if you truly cannot tell WHAT to do, or no listed project fits',
    "",
    "Rules:",
    ...targetLines(targets),
    "- cwd (optional) MUST be an absolute path. Candidate project directories:",
    dirs,
    ...(channelLine ? [channelLine] : []),
    "- The worker prompt must be self-contained — the worker has NO memory of this conversation.",
    "- If what to do is ambiguous, return the chat form with a clarifying question. Never ask which repo/path when a project fits.",
    "",
    ...contextLines(context),
    "Recent thread:",
    history(turns),
    "",
    "Latest user message:",
    userMessage,
  ].join("\n")
  const raw = await runClaude(COMPOSE_MODEL, prompt)
  return raw ? parseProposal(raw, targets?.resolved?.noteId ?? targets?.channelNoteId ?? null) : null
}

// ---- orchestration --------------------------------------------------------

// Tiered decide: Haiku gates-and-chats; only a task escalates to Opus compose.
// channelCwd (Phase 6) anchors compose to the project channel the message came
// from, so "fix the payload" sent in #tls-dashboard needs no project spelled out.
// Returns null only if the gate call fails outright (caller falls back to a soft note).
export async function decide(
  turns: Turn[],
  userMessage: string,
  candidateCwds: string[],
  channelCwd: string | null = null,
  context: string | null = null,
  targets: ComposeTargets | null = null,
  opts: DecideOpts = {},
): Promise<BrainDecision | null> {
  if (!opts.forceTask) {
    const g = await gateAndChat(turns, userMessage, context, targets?.catalog ?? [])
    if (!g) return null
    if (g.kind === "chat") return g
  }
  // task → Opus composes the dispatch (and may downgrade to a clarifying chat).
  const proposal = await composeProposal(turns, userMessage, candidateCwds, channelCwd, context, targets)
  if (proposal) return proposal
  return { kind: "chat", text: "Looks like a task, but I couldn't compose the dispatch just now — send it again (naming the project helps)." }
}

import { companionLog } from "../lib/log"
import { ESC_SETTLE_MS } from "../lib/command-list"
import type { Dialog } from "../lib/dialogs"
import { choicesFrom, isModelPicker, openRefusal, setKeys, type ModelChoice, type ModelScope } from "../lib/model-control"
import { recordSession, removeSessionByKey, resolveSession, setSessionModel, type Session } from "../lib/sessions"
import { type SessionPane, sessionPaneOf } from "../lib/session-pane"
import { dialogWatcher } from "../wiring/dialogs"
import { checked, jsonObject } from "../lib/json-body"
import { AGY_BRAIN_TASK_ID, getAgyBrainModel, setAgyBrainModel } from "../lib/agy-feed"
import { isBrainModelPinned } from "../lib/brain-model"
import { getBrainModel, setBrainModel } from "../wiring/brain"
import { workerSupervisor } from "../wiring/worker-mcp"
import { isDeskRow } from "../lib/desk-runner"
import { DEFAULT_GEMINI_WORKER_MODEL } from "../lib/worker-invocation"
import { deskRunner } from "../wiring/desk-deliver"

interface HeadlessModelEntry {
  id: string
  family: "codex" | "gemini" | "kimi"
  text: string
  aliases: string[]
}

const HEADLESS_MODELS: HeadlessModelEntry[] = [
  { id: "auto", family: "gemini", text: "Auto (Jev Router) · Gemini Neon for planning, Carbon for routine", aliases: ["auto", "jev", "gemini-4-carbon-low"] },
  { id: "gpt-5.4", family: "codex", text: "GPT-5.4 (Codex) · OpenAI flagship coding agent", aliases: ["gpt-5.4", "codex"] },
  { id: "o3", family: "codex", text: "o3 (Codex) · Deep reasoning model", aliases: ["o3"] },
  { id: "gemini-pro-orchestrator-neon", family: "gemini", text: "Orchestrator (Neon) · Frontier multi-agent /boost engine", aliases: ["gemini-pro-orchestrator-neon", "orchestrator (neon)", "orchestrator-neon"] },
  { id: "gemini-pro-orchestrator", family: "gemini", text: "Orchestrator (Carbon) · Multi-agent /boost engine", aliases: ["gemini-pro-orchestrator", "orchestrator", "orchestrator (carbon)"] },
  { id: "gemini-pro-orchestrator-argon", family: "gemini", text: "Orchestrator (Argon) · Fast multi-agent /boost engine", aliases: ["gemini-pro-orchestrator-argon", "orchestrator (argon)"] },
  { id: "gemini-4-neon-xhigh", family: "gemini", text: "Gemini 4 Neon (XHigh) · Highest-quality Brain reasoning", aliases: ["gemini-4-neon-xhigh", "gemini 4 neon (xhigh)", "gemini neon (xhigh)"] },
  { id: "gemini-helium-xhigh", family: "gemini", text: "Gemini Helium (XHigh) · Flagship Helium deep reasoning", aliases: ["gemini-helium-xhigh", "gemini helium (xhigh)", "gemini-4-helium-xhigh", "helium xhigh"] },
  { id: "gemini-helium-high", family: "gemini", text: "Gemini Helium (High) · Deep Helium reasoning", aliases: ["gemini-helium-high", "gemini helium (high)", "gemini-4-helium-high", "gemini-helium", "gemini helium", "helium"] },
  { id: "gemini-helium-medium", family: "gemini", text: "Gemini Helium (Medium) · Balanced Helium reasoning", aliases: ["gemini-helium-medium", "gemini helium (medium)", "gemini-4-helium-medium", "helium medium"] },
  { id: "gemini-helium-low", family: "gemini", text: "Gemini Helium (Low) · Fast low-effort Helium", aliases: ["gemini-helium-low", "gemini helium (low)", "gemini-4-helium-low", "helium low"] },
  { id: "gemini-4-hydrogen-high", family: "gemini", text: "Gemini 4 Hydrogen (High) · Deepest reasoning", aliases: ["gemini-4-hydrogen-high", "gemini 4 hydrogen (high)", "gemini hydrogen (high)", "hydrogen"] },
  { id: "Gemini 4 Argon (Low)", family: "gemini", text: "Gemini 4 Argon (Low) · Fast low-effort reasoning", aliases: ["gemini-4-argon-low", "gemini 4 argon (low)", "gemini-4-argon", "gemini 4 argon"] },
  { id: "Gemini 4 Argon (Medium)", family: "gemini", text: "Gemini 4 Argon (Medium) · Balanced reasoning", aliases: ["gemini-4-argon-medium", "gemini 4 argon (medium)"] },
  { id: "Gemini 4 Argon (High)", family: "gemini", text: "Gemini 4 Argon (High) · Deep reasoning", aliases: ["gemini-4-argon-high", "gemini 4 argon (high)"] },
  { id: "Gemini 4 Carbon (Low)", family: "gemini", text: "Gemini 4 Carbon (Low) · Fast low-effort Brain default", aliases: ["gemini-4-carbon-low", "gemini 4 carbon (low)", "gemini carbon (low)", "gemini-4-carbon", "gemini 4 carbon"] },
  { id: "Gemini 4 Carbon (Medium)", family: "gemini", text: "Gemini 4 Carbon (Medium) · Balanced frontier multimodal", aliases: ["gemini-4-carbon-medium", "gemini 4 carbon (medium)", "gemini carbon (medium)"] },
  { id: "Gemini 4 Carbon (High)", family: "gemini", text: "Gemini 4 Carbon (High) · Frontier multimodal", aliases: ["gemini-4-carbon-high", "gemini 4 carbon (high)", "gemini carbon (high)"] },
  { id: "Gemini 3.8 Flash (High)", family: "gemini", text: "Gemini 3.8 Flash (High) · High-speed agentic", aliases: ["gemini-3.8-flash-high", "gemini 3.8 flash (high)", "gemini 3.8 flash"] },
  { id: "gemini-3.1-pro-preview", family: "gemini", text: "Gemini 3.1 Pro · Google flagship multimodal agent", aliases: ["gemini-3.1-pro-preview", "gemini"] },
  { id: "kimi-code/kimi-for-coding", family: "kimi", text: "Kimi for Coding · Kimi subscription default", aliases: ["kimi", "kimi-for-coding", "kimi-code/kimi-for-coding"] },
  { id: "kimi-code/kimi-for-coding-highspeed", family: "kimi", text: "Kimi for Coding Highspeed · Faster Kimi turns", aliases: ["kimi-for-coding-highspeed", "kimi highspeed"] },
  { id: "kimi-code/k3.1-pro", family: "kimi", text: "K3.1 Pro · Highest-quality Kimi Brain", aliases: ["k3.1-pro", "k3.1"] },
  { id: "kimi-code/k3.1-pro-highspeed", family: "kimi", text: "K3.1 Pro Highspeed · Kimi pro model", aliases: ["k3.1-pro-highspeed", "k3.1 highspeed"] },
  { id: "kimi-code/k3-256k", family: "kimi", text: "K3 256k · Long-context Kimi", aliases: ["k3-256k", "k3"] },
]

function isHeadlessSession(session: Session | null): boolean {
  if (!session) return false
  if (typeof session.herdrPane === "string" && session.herdrPane.startsWith("headless:")) return true
  if (session.agent === "gemini" || session.agent === "codex" || session.agent === "kimi") return true
  return false
}

// The one filter both open and set use, so an index round-trips.
function headlessCatalogFor(session: Session): HeadlessModelEntry[] {
  // A desk turn passes the id as --model: its own family (never "auto"); legacy Claude rows safely fall back to Gemini.
  if (isDeskRow(session)) {
    const familyModels = HEADLESS_MODELS.filter((m) => m.family === session.agent && m.id !== "auto")
    return familyModels.length ? familyModels : HEADLESS_MODELS.filter((m) => m.family === "gemini" && m.id !== "auto")
  }
  if (session.taskId === "brain") {
    const pins = new Set(["auto", "gemini-4-neon-xhigh", "gemini-helium-xhigh", "kimi-code/k3.1-pro"])
    return HEADLESS_MODELS.filter((m) => pins.has(m.id))
  }
  if (session.taskId === AGY_BRAIN_TASK_ID || (!session.taskId && session.agent === "gemini")) {
    return HEADLESS_MODELS.filter((m) => m.family === "gemini" && m.id !== "auto")
  }
  return HEADLESS_MODELS.filter((m) => m.id !== "auto")
}

function buildHeadlessChoices(session: Session): ModelChoice[] {
  const catalog = headlessCatalogFor(session)
  const fallbackModel = session.agent === "codex"
    ? "gpt-5.4"
    : session.agent === "kimi"
      ? "kimi-code/kimi-for-coding"
      : session.taskId === "brain"
        ? "auto"
        : DEFAULT_GEMINI_WORKER_MODEL
  const rawCurrent = (
    session.taskId === "brain"
      ? (isBrainModelPinned() ? (session.model || getBrainModel()) : "auto")
      : session.taskId === AGY_BRAIN_TASK_ID
        ? (session.model || getAgyBrainModel())
        : (session.taskId ? workerSupervisor.getTask(session.taskId)?.model : null) || deskRunner.modelFor(session.sessionId) || session.model || fallbackModel
  ).trim().toLowerCase().replace(/\[1m\]$/, "")
  let matchedIndex = catalog.findIndex((m) => m.id.toLowerCase() === rawCurrent || m.aliases.includes(rawCurrent))
  if (matchedIndex < 0) matchedIndex = 0
  return catalog.map((m, idx) => ({
    index: idx,
    text: m.text,
    current: idx === matchedIndex,
  }))
}

// Model control routes (PRJ-OR1T Phase 14, gap-table A1·A2·A3).
//
// Two calls: `open` puts the picker up and hands back the real list, `set`
// drives it. Both go through the session's tmux pane
// (lib/session-pane.ts) the same way lib/dialogs.ts already does; see lib/model-control.ts for why the picker is driven rather than
// `/model <id>` sent as text.

// How long to wait for the pane to reach the state we asked for, and how often
// to re-read while waiting.
//
// A single fixed sleep was not enough, and prod verify is what caught it: at
// 450ms /api/model/open returned not_a_picker against a session whose picker
// was in fact on screen. The reason is dialog-watch's cheap gate — it only
// captures a pane when Claude Code's ~/.claude/sessions/<pid>.json says
// status "waiting", and that file has its own update cadence. Land the check
// before the file flips and the watcher reports no dialog at all. Polling
// removes the guess: we ask repeatedly until the pane agrees or we give up.
const SETTLE_TIMEOUT_MS = 3_000
const SETTLE_POLL_MS = 250
const KEY_GAP_MS = 40        // same gap /api/dialog/pick uses between keys

// One flow per session at a time. Two phones (or a phone and a retry) driving
// one picker would interleave arrow keys and land on the wrong row — the keys
// are relative to wherever the cursor currently sits.
const inFlight = new Set<string>()

function sendKey(pane: SessionPane, key: string): Promise<boolean> {
  // A named key goes as-is; a single character goes literal, so "s" is typed
  // rather than interpreted. Same split as /api/dialog/key. Both ride the
  // shared per-pane gate (lib/key-gate.ts): /api/model/cancel's Escape holds
  // off every other sender for its chord window, and a cancel arriving just
  // after a phone's Escape waits its turn too.
  const named = /^(Enter|Escape|Up|Down|Left|Right|Tab|Space)$/.test(key)
  return named ? pane.key(key) : pane.literal(key)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Re-read one session's pane until the model picker is present (want=true) or
// gone (want=false), or the timeout runs out. Returns whatever the last read
// saw, so callers report the real state rather than assuming the wait worked.
async function settle(key: string, want: boolean): Promise<Dialog | undefined> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  for (;;) {
    await dialogWatcher.refresh(key)
    const dialog = dialogWatcher.current()[key]
    if (isModelPicker(dialog) === want) return dialog
    if (Date.now() >= deadline) return dialog
    await sleep(SETTLE_POLL_MS)
  }
}

function log(msg: string): void {
  const reset = "\x1b[0m"; const cyan = "\x1b[36m"
  companionLog(`${cyan}model${reset} ${msg}`)
}

export async function handleModelRoute(req: Request, url: URL): Promise<Response | null> {
  // ── Open the picker and return the real model list ──
  // Body: { key }. The list is never cached and never hardcoded: it is
  // whatever Claude Code shows for this account right now (gap-table A3).
  if (url.pathname === "/api/model/open" && req.method === "POST") {
    const body = checked(await jsonObject<{ key?: string }>(req, {}), { key: "string" })
    const key = (body.key ?? "").trim()
    const session = key ? resolveSession(key) : null
    if (key && !session) return Response.json({ ok: false, error: "target_gone" }, { status: 410 })

    if (session && isHeadlessSession(session)) {
      const choices = buildHeadlessChoices(session)
      log(`open (headless) → ${choices.length} models on ${session.label || session.key}`)
      return Response.json({
        ok: true,
        key: session.key,
        choices,
        hints: [
          { key: "Enter", label: "to set as default" },
          { key: "s", label: "to use this session only" },
        ],
      })
    }

    const refusal = openRefusal(session, dialogWatcher.current()[session?.key ?? ""])
    if (refusal) {
      log(`open refused — ${refusal.error} (${session?.label || session?.key || key})`)
      return Response.json({ ok: false, ...refusal }, { status: 409 })
    }
    const pane = sessionPaneOf(session)!

    if (inFlight.has(session!.key)) {
      return Response.json({ ok: false, error: "busy_flow" }, { status: 409 })
    }
    inFlight.add(session!.key)
    try {
      // Already open (the user opened it, or a previous call left it up):
      // don't send /model again, that would type into the picker. Read the
      // pane now rather than trust the watcher's last tick (up to 2 s old):
      // "/model" + Enter typed into a picker that IS open confirms its
      // cursor row and saves it as the default for new sessions.
      await dialogWatcher.refresh(session!.key)
      let dialog = dialogWatcher.current()[session!.key]
      if (dialog && !isModelPicker(dialog)) {
        log(`open refused — other_dialog (${session!.label || session!.key})`)
        return Response.json({ ok: false, error: "other_dialog" }, { status: 409 })
      }
      if (!isModelPicker(dialog)) {
        await sendKey(pane, "/model")  // literal, then Enter
        await sendKey(pane, "Enter")
        dialog = await settle(session!.key, true)
      }
      if (!isModelPicker(dialog)) {
        log(`open failed — no picker on ${session!.label || session!.key}`)
        return Response.json({ ok: false, error: "not_a_picker" }, { status: 409 })
      }
      const choices = choicesFrom(dialog!)
      log(`open → ${choices.length} models on ${session!.label || session!.key}`)
      return Response.json({ ok: true, key: session!.key, choices, hints: dialog!.hints })
    } finally {
      inFlight.delete(session!.key)
    }
  }

  // ── Pick a model ──
  // Body: { key, index, scope }. scope "session" confirms with the picker's
  // "s to use this session only" hint; "default" confirms with Enter, which
  // Claude Code also saves as the new-session default. That distinction is the
  // whole reason this drives the picker instead of sending `/model <id>`.
  if (url.pathname === "/api/model/set" && req.method === "POST") {
    const body = checked(await jsonObject<{ key?: string; index?: number; scope?: string }>(req, {}), { key: "string" })
    const key = (body.key ?? "").trim()
    const index = body.index
    const scope: ModelScope = body.scope === "session" ? "session" : "default"
    if (typeof index !== "number") return Response.json({ ok: false, error: "invalid-args" }, { status: 400 })

    const session = key ? resolveSession(key) : null
    if (session && isHeadlessSession(session)) {
      const catalog = headlessCatalogFor(session)
      if (index < 0 || index >= catalog.length) {
        return Response.json({ ok: false, error: "no_such_model" }, { status: 400 })
      }
      const picked = catalog[index]!
      if (isDeskRow(session)) {
        // Hooks overwrite Session.model each turn: the pick lives in the desk runner, the pill follows the next reply.
        // If a legacy Claude desk row switches to Gemini, migrate its session record to agent:"gemini" so subsequent turns run via agy.
        deskRunner.setModel(session.sessionId, picked.id)
        let responseKey = session.key
        if (session.agent !== picked.family) {
          const recorded = recordSession({ ...session, agent: picked.family, model: picked.id }, { sessionIdConfirmed: true })
          responseKey = recorded?.key ?? session.key
          if (responseKey !== session.key) removeSessionByKey(session.key)
        } else {
          setSessionModel(session.key, picked.id)
        }
        log(`set (desk) → "${picked.id}" scope=${scope} on ${session.label || session.key}`)
        return Response.json({ ok: true, key: responseKey, scope, chosen: { index, text: picked.text, current: true } })
      }
      let selectedSession = session
      let persistedModel = picked.id
      if (session.taskId === "brain") {
        setBrainModel(picked.id)
        if (picked.id === "auto") persistedModel = getBrainModel()
      } else if (session.taskId === AGY_BRAIN_TASK_ID) {
        setAgyBrainModel(picked.id)
      } else if (session.taskId) {
        const task = workerSupervisor.setTaskModel(session.taskId, picked.id)
        selectedSession = (task && resolveSession(`${task.family}:sid:${task.sessionId}`)) || {
          ...session, agent: picked.family, sessionId: task?.sessionId ?? session.sessionId,
        }
      }
      setSessionModel(selectedSession.key, persistedModel)
      const recorded = recordSession({ ...selectedSession, model: persistedModel }, { sessionIdConfirmed: true })
      const responseKey = recorded?.key ?? selectedSession.key
      if (responseKey !== session.key) removeSessionByKey(session.key)
      const chosen: ModelChoice = { index, text: picked.text, current: true }
      log(`set (headless) → "${picked.id}" scope=${scope} on ${session.label || session.key}`)
      return Response.json({ ok: true, key: responseKey, scope, chosen })
    }

    const pane = sessionPaneOf(session)
    if (!session || !pane) return Response.json({ ok: false, error: "no_pane" }, { status: 410 })

    if (inFlight.has(session.key)) {
      return Response.json({ ok: false, error: "busy_flow" }, { status: 409 })
    }
    inFlight.add(session.key)
    try {
      // Re-read the pane rather than trusting the list the client was handed:
      // the user may have moved the cursor, or closed and reopened the picker,
      // since /open. The arrow count is relative to where the cursor IS.
      await dialogWatcher.refresh(session.key)
      const dialog = dialogWatcher.current()[session.key]
      if (!isModelPicker(dialog)) {
        log(`set refused — picker not open on ${session.label || session.key}`)
        return Response.json({ ok: false, error: "not_a_picker" }, { status: 409 })
      }

      const keys = setKeys(dialog!, index, scope)
      if (!Array.isArray(keys)) {
        return Response.json({ ok: false, ...keys }, { status: 400 })
      }
      const chosen = choicesFrom(dialog!)[index]
      for (const k of keys) {
        if (!await sendKey(pane, k)) {
          return Response.json({ ok: false, error: "send_failed" }, { status: 500 })
        }
        await sleep(KEY_GAP_MS)
      }
      // The picker should be gone now. If it is still up after the wait, the
      // confirm did not take — report that instead of claiming a set that did
      // not happen.
      const after = await settle(session.key, false)
      const settled = !isModelPicker(after)
      log(`set → "${chosen?.text ?? index}" scope=${scope} on ${session.label || session.key}${settled ? "" : " (picker still open)"}`)
      return Response.json({
        ok: settled,
        error: settled ? undefined : "not_settled",
        key: session.key,
        scope,
        chosen: chosen ?? null,
        // What the pane shows now. The session's `model` field only catches up
        // on the next answered turn, so this is the immediate confirmation.
        dialog: settled ? undefined : after,
      }, { status: settled ? 200 : 409 })
    } finally {
      inFlight.delete(session.key)
    }
  }

  // ── Close the picker without choosing ──
  // The phone dismissing its sheet must not leave a modal on the pane: while
  // one is up, inject refuses (Phase 13) and the session looks stuck.
  if (url.pathname === "/api/model/cancel" && req.method === "POST") {
    const body = checked(await jsonObject<{ key?: string }>(req, {}), { key: "string" })
    const key = (body.key ?? "").trim()
    const session = key ? resolveSession(key) : null
    if (session && isHeadlessSession(session)) {
      return Response.json({ ok: true, closed: true })
    }

    const pane = sessionPaneOf(session)
    if (!session || !pane) return Response.json({ ok: false, error: "no_pane" }, { status: 410 })
    // Fresh read, same reason as open: a stale "no picker" would leave one up.
    await dialogWatcher.refresh(session.key)
    const dialog = dialogWatcher.current()[session.key]
    if (!isModelPicker(dialog)) return Response.json({ ok: true, closed: false })
    await sendKey(pane, "Escape")
    // Escape is a meta-chord prefix (ESC_SETTLE_MS, lib/command-list.ts): the
    // next byte inside this window is read as opt+<byte>, the Escape never
    // fires, and the picker the caller thinks it just closed is still up. The
    // settle also buys the redraw `settle()` is about to look for — a fixed
    // 40ms gap once reported closed:false on a cancel that had in fact worked.
    await sleep(ESC_SETTLE_MS)
    const after = await settle(session.key, false)
    log(`cancel on ${session.label || session.key}`)
    return Response.json({ ok: true, closed: !isModelPicker(after) })
  }

  return null
}

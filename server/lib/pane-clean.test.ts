import { test, expect, beforeEach } from "bun:test"
import { beginFlow, isPaneDirty, resetFlows, yieldPane } from "./command-scrape"
import { finishSuggestProbe, type ClearablePane } from "./suggest-cleanup"
import { type PaneReadDeps, paneReadsClean } from "./pane-clean"

// A styled capture (`capture-pane -e`): every row behind an SGR run.
function styled(rows: string[]): string {
  return rows.map((l) => (l ? `\x1b[0m\x1b[38;2;153;153;153m${l}\x1b[0m   ` : "")).join("\r\n").replace(/\r/g, "").replace(/[ \t]+$/gm, "")
}
const DIV = "─".repeat(40)
const GHOST = styled(["", DIV, "❯ \x1b[2mtry \"fix the failing build\"\x1b[0m", DIV, "  ? for shortcuts", ""])
const TYPED = styled(["", DIV, "❯ fix the failing build", DIV, "  ? for shortcuts", ""])
// The /help overlay with its title split by styling runs.
const OVERLAY = styled(["", "\x1b[1mHelp\x1b[0m  \x1b[7mGeneral\x1b[0m   Commands   Custom commands", "", "Claude understands your codebase", "", DIV, "❯ ", DIV, ""])

const TMUX = { tmuxPane: "%4" }
const live = () => new AbortController().signal
function reads(screen: string | null): PaneReadDeps {
  return { tmuxCapture: async () => screen }
}

test("a pane with only dim ghost text in the box reads clean", async () => {
  expect(await paneReadsClean(TMUX, live(), reads(GHOST))).toBe(true)
})

test("a pane with real typed text is not clean", async () => {
  expect(await paneReadsClean(TMUX, live(), reads(TYPED))).toBe(false)
})

test("a styled /help overlay is still detected (not clean)", async () => {
  expect(await paneReadsClean(TMUX, live(), reads(OVERLAY))).toBe(false)
})

test("the pane is read styled (capture-pane -e), on its own socket", async () => {
  const seen: string[] = []
  const deps: PaneReadDeps = {
    tmuxCapture: async (pane, socket) => { seen.push(`${socket}|${pane}`); return GHOST },
  }
  expect(await paneReadsClean({ tmuxPane: "%4", tmuxSocket: "/s" }, live(), deps)).toBe(true)
  expect(seen).toEqual(["/s|%4"])
})

test("no tmux pane → not clean, nothing read", async () => {
  expect(await paneReadsClean({}, live(), { tmuxCapture: async () => { throw new Error("must not read") } })).toBe(false)
})

beforeEach(() => resetFlows())

// Codex's reproduction: a failed suggest cleanup marks the pane dirty; the
// user clears it and Claude Code shows a predicted reply (dim) in the box.
// The next phone inject's verify must hand the pane over.
test("failed suggest cleanup, then a cleared pane with ghost text → the next inject gets the pane", async () => {
  const KEY = "claude:tty:/dev/pts/9"
  const failing: ClearablePane = { async capture() { return styled([DIV, "❯ /mo", DIV]) }, async key() { return false } }
  expect(beginFlow(KEY, "suggest")).toBe(true)
  expect(await finishSuggestProbe(KEY, failing, ["/mo"], "work", async () => {})).toBe(false)
  expect(isPaneDirty(KEY)).toBe(true)
  const y = await yieldPane(KEY, { verify: (signal) => paneReadsClean(TMUX, signal, reads(GHOST)), sleep: async () => {} })
  expect(y.freed).toBe(true)
  expect(isPaneDirty(KEY)).toBe(false)
})

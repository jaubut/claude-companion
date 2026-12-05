import { test, expect, describe } from "bun:test"
import { sessionPaneOf } from "./session-pane"
import { openRefusal } from "./model-control"
import { parseCommandMenu, suggestRefusal } from "./command-menu"
import type { Session } from "./sessions"

// The 2.1.310 menu as a styled `capture-pane -e` returns it: pointer row +
// 4-space rows, styled.
const STYLED_MENU = [
  "  \x1b[0m\x1b[38;2;177;185;249m❯ /\x1b[0m\x1b[1m\x1b[38;2;177;185;249mmo\x1b[0m\x1b[38;2;177;185;249mdel                                                   Set the AI \x1b[0m\x1b[1m\x1b[38;2;177;185;249mmo\x1b[0m\x1b[38;2;177;185;249mdel for Claude Code (currently Opus 5.5)\x1b[0m",
  "  \x1b[0m\x1b[38;2;153;153;153m  /\x1b[0m\x1b[1mmo\x1b[0m\x1b[38;2;153;153;153mbile                                                  Show QR code to download the Claude \x1b[0m\x1b[1mmo\x1b[0m\x1b[38;2;153;153;153mbile app\x1b[0m",
  "\x1b[0m\x1b[38;2;136;136;136m────────────────────────────────────────\x1b[0m",
  "❯ /mo",
  "\x1b[0m\x1b[38;2;136;136;136m────────────────────────────────────────\x1b[0m",
].join("\n")

function session(over: Partial<Session> = {}): Session {
  return {
    key: "claude:tty:/dev/ttys009", agent: "claude", label: "s009", title: "",
    sidConfirmed: true, agentStatus: "idle", waitingFor: "", cwd: "/x", sessionId: "sid",
    termProgram: "", tty: "/dev/ttys009", iTermSessionId: "", tmuxPane: "%9", herdrPane: "", taskId: "",
    waitingSince: 0, waitingKind: "", waitingRef: "", waitingReasons: [],
    pid: "1", firstSeenAt: 0, lastSeenAt: 0, model: "",
    ...over,
  } as Session
}

test("the 2.1.310 menu parses off the unstyled screen", () => {
  const plain = STYLED_MENU.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
  expect(parseCommandMenu(plain).map((r) => r.name)).toEqual(["/model", "/mobile"])
})

describe("sessionPaneOf picks a tmux pane, else nothing", () => {
  test("a tmux session is drivable", () => {
    expect(sessionPaneOf(session())).not.toBeNull()
  })
  test("no pane: nothing to drive", () => {
    expect(sessionPaneOf(session({ tmuxPane: "" }))).toBeNull()
    expect(sessionPaneOf(null)).toBeNull()
  })
})

describe("the model picker and suggest agree on what counts as a pane", () => {
  test("open is not refused for a tmux session", () => {
    expect(openRefusal(session(), null)).toBeNull()
  })
  test("still refused with no pane", () => {
    expect(openRefusal(session({ tmuxPane: "" }), null)).toEqual({ error: "no_pane" })
  })
  test("the other refusals still apply", () => {
    expect(openRefusal(session({ agentStatus: "busy" }), null)).toEqual({ error: "busy" })
  })
  test("suggest and model agree", () => {
    for (const s of [session(), session({ tmuxPane: "" }), session({ tmuxPane: "%1" })]) {
      expect(openRefusal(s, null)?.error === "no_pane").toBe(suggestRefusal(s, null, "", "")?.error === "no_pane")
    }
  })
})

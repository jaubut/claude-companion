// A session's terminal as the phone-driven flows (slash suggest, model
// picker) drive it: the session's tmux pane.
//
// Every key and literal goes through the shared per-pane gate
// (lib/key-gate.ts), so nothing here can land inside another sender's chord
// window (a phone Escape, a cancel), and a send that wedges is killed at the
// gate's deadline and reads as a failed send (false).

import { type KeyGate, keyGate, runTmux } from "./key-gate"
import { type PaneRef, capturePane, paneKey, paneRefOf, sendKeysArgs } from "./tmux-pane"

export interface SessionPane {
  // escapes = the `capture-pane -e` shape.
  capture(escapes?: boolean): Promise<string | null>
  // A named key (Enter, Escape, Up, C-u…).
  key(key: string): Promise<boolean>
  // Literal text, typed as-is.
  literal(text: string): Promise<boolean>
}

type GateSend = Pick<KeyGate, "send">

async function gated(gate: GateSend, gateKey: string, key: string, send: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
  try {
    await gate.send(gateKey, key, send)
    return true
  } catch {
    return false
  }
}

export function tmuxSessionPane(ref: PaneRef, gate: GateSend = keyGate): SessionPane {
  const gk = paneKey(ref.pane, ref.socket)
  return {
    capture: (escapes = false) => capturePane(ref.pane, undefined, { escapes, socket: ref.socket }),
    key: (key) => gated(gate, gk, key, (signal) => runTmux(sendKeysArgs(ref, key), signal)),
    literal: (text) => gated(gate, gk, text, (signal) => runTmux(sendKeysArgs(ref, "-l", text), signal)),
  }
}

// The session's drivable pane, or null when it has no tmux pane (a plain
// terminal: nothing can be typed into it from here).
export function sessionPaneOf(session: { tmuxPane?: string; tmuxSocket?: string } | null | undefined): SessionPane | null {
  const ref = paneRefOf(session)
  return ref ? tmuxSessionPane(ref) : null
}

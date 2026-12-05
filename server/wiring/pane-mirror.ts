import type { ServerWebSocket } from "bun"
import { companionLog } from "../lib/log"
import { type KeyGate, keyGate, runTmux } from "../lib/key-gate"
import { PaneMirror, mirrorControl, mirrorKey, scrollbackRequest, type MirrorSource, type MirrorViewer } from "../lib/pane-mirror"
import { type PaneRef, capturePane, paneKey, sendKeysArgs, tmuxPaneWidth } from "../lib/tmux-pane"
import { describeClient, type WsData } from "../state"

// /api/pane-mirror sockets (lib/pane-mirror.ts). One PaneMirror per pane
// (mirrorKey: tmux socket+pane), shared by up to
// MAX_MIRROR_VIEWERS sockets; the last one to close stops its poll.

// A tmux pane: the visible screen with escapes (`capture-pane -e -p`, ~2.4 ms
// a spawn on tmux 3.4), its width, and keystrokes as `send-keys -H` hex bytes:
// byte-exact for ESC sequences, \x03, UTF-8 and a leading "-" (measured), one
// spawn per send. Sends take the pane's turn on the shared key gate, so they
// never interleave with an inject or a dialog key (a lone ESC opens the
// gate's chord window, as from any sender).
export function tmuxPaneSource(ref: PaneRef, gate: Pick<KeyGate, "send"> = keyGate): MirrorSource {
  const gk = paneKey(ref.pane, ref.socket)
  return {
    read: () => capturePane(ref.pane, undefined, { escapes: true, socket: ref.socket }),
    cols: () => tmuxPaneWidth(ref),
    async send(_pane, text) {
      const hex = [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0"))
      await gate.send(gk, text, (signal) => runTmux(sendKeysArgs(ref, "-H", ...hex), signal))
    },
  }
}

const mirrors = new Map<string, PaneMirror>()
const viewers = new WeakMap<ServerWebSocket<WsData>, MirrorViewer>()

export const mirrorViewerCount = (key: string): number => mirrors.get(key)?.viewerCount ?? 0

export function mirrorOpen(ws: ServerWebSocket<WsData>, source?: MirrorSource): void {
  const t = ws.data.mirror!
  const { pane, key } = t
  const mk = mirrorKey(t)
  let m = mirrors.get(mk)
  if (!m) {
    m = new PaneMirror(pane, source ?? tmuxPaneSource(t.tmux))
    mirrors.set(mk, m)
  }
  const v: MirrorViewer = {
    frame: (bytes) => { ws.sendBinary(new TextEncoder().encode(bytes)) },
    control: (json) => { ws.sendText(json) },
    end: (code, reason) => ws.close(code, reason),
  }
  viewers.set(ws, v)
  m.add(v)
  companionLog(`\x1b[36mpane-mirror\x1b[0m open ${key} ${mk} (${m.viewerCount}) ${describeClient("ws", ws.data.client)}`)
}

export function mirrorMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
  const m = mirrors.get(mirrorKey(ws.data.mirror!))
  const v = viewers.get(ws)
  if (!m) return
  const data = typeof raw === "string" ? raw : new Uint8Array(raw)
  const lines = scrollbackRequest(data)
  if (lines !== null) { if (v) m.scrollback(v, lines); return }
  const size = mirrorControl(data)
  if (size) { if (v) m.resize(v, size) } else m.input(data)
}

export function mirrorClose(ws: ServerWebSocket<WsData>): void {
  const mk = mirrorKey(ws.data.mirror!)
  const v = viewers.get(ws)
  const m = mirrors.get(mk)
  if (v && m && m.remove(v)) mirrors.delete(mk)
  viewers.delete(ws)
  companionLog(`\x1b[2mpane-mirror close ${mk}\x1b[0m`)
}

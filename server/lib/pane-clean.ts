// The read behind a dirty mark's verify (wiring/dialogs.ts paneLooksClean):
// one styled capture of the session's own tmux pane (`capture-pane -e`),
// judged by isPaneClean. Styled so dim predicted text in an empty input box
// is not taken for typed input; isPaneClean unstyles it for the overlay
// check itself.

import { isPaneClean } from "./command-list"
import { capturePane } from "./tmux-pane"

export type CleanTarget = { tmuxPane?: string; tmuxSocket?: string }

export interface PaneReadDeps {
  tmuxCapture(pane: string, socket: string | undefined, signal: AbortSignal): Promise<string | null>
}

const realReads: PaneReadDeps = {
  tmuxCapture: (pane, socket, signal) => capturePane(pane, signal, { escapes: true, socket }),
}

export async function paneReadsClean(target: CleanTarget, signal: AbortSignal, deps: PaneReadDeps = realReads): Promise<boolean> {
  if (!target.tmuxPane || signal.aborted) return false
  const text = await deps.tmuxCapture(target.tmuxPane, target.tmuxSocket, signal)
  return text !== null && !signal.aborted && isPaneClean(text)
}

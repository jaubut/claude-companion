import { useCallback, useEffect, useRef, useState } from "react"
import {
  type A2UIWireMessage,
  type A2UISurfaceState,
  applyA2UIMessagesPreservingUi,
  setPointer,
} from "../../../packages/protocol/src/a2ui"

// Dedicated external-state & streaming-reconciliation hook for A2UI v2 surfaces.
// Keeps client-owned `/ui/*` interactions alive across incoming server stream frames.

export interface UseA2UISurfaceResult {
  surface: A2UISurfaceState
  setUiPointer: (path: string, value: unknown) => void
  applyServerMessages: (messages: readonly A2UIWireMessage[], opts?: { forceResetUi?: boolean }) => void
}

export function useA2UISurface(initial: A2UISurfaceState): UseA2UISurfaceResult {
  const [surface, setSurface] = useState<A2UISurfaceState>(() => structuredClone(initial))

  const setUiPointer = useCallback((path: string, value: unknown) => {
    setSurface((prev) => ({
      ...prev,
      dataModel: setPointer(prev.dataModel, path, value),
    }))
  }, [])

  const applyServerMessages = useCallback(
    (messages: readonly A2UIWireMessage[], opts?: { forceResetUi?: boolean }) => {
      setSurface((prev) => applyA2UIMessagesPreservingUi(prev, messages, opts) ?? prev)
    },
    [],
  )

  return { surface, setUiPointer, applyServerMessages }
}

/**
 * Progressive stream replay hook demonstrating OpenAI-style incremental arrival
 * while preserving all local `/ui/*` state (tabs, disclosures, selected checkboxes).
 */
export function useStreamReplay(onTick: (step: number) => void): { streaming: boolean; replay: () => void } {
  const [streaming, setStreaming] = useState(false)
  const timersRef = useRef<number[]>([])

  const clearAll = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id)
    timersRef.current = []
  }, [])

  useEffect(() => clearAll, [clearAll])

  const replay = useCallback(() => {
    clearAll()
    setStreaming(true)
    onTick(0)
    const schedule: Array<[number, number]> = [
      [140, 1],
      [420, 2],
      [720, 3],
      [1040, 4],
      [1360, 5],
    ]
    for (const [ms, step] of schedule) {
      timersRef.current.push(window.setTimeout(() => onTick(step), ms))
    }
    timersRef.current.push(
      window.setTimeout(() => {
        setStreaming(false)
      }, 1480),
    )
  }, [clearAll, onTick])

  return { streaming, replay }
}

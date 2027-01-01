import { useCallback, useEffect, useRef, useState } from "react"
import {
  type A2UISurfaceState,
  type A2UIWireMessage,
  applyA2UIMessagesPreservingUi,
  isValidPointer,
  setPointer,
} from "../../../packages/protocol/src/a2ui"

// Dedicated external-state & streaming-reconciliation hook for A2UI v2 surfaces.
// Keeps client-owned `/ui/*` interactions alive across incoming server stream frames.

export interface UseA2UISurfaceResult {
  surface: A2UISurfaceState
  setUiPointer: (path: string, value: unknown) => void
  applyServerMessages: (messages: readonly A2UIWireMessage[], opts?: { forceResetUi?: boolean }) => void
  updateSurface: (updater: (prev: A2UISurfaceState) => A2UISurfaceState) => void
}

export function useA2UISurface(initial: A2UISurfaceState): UseA2UISurfaceResult {
  const [surface, setSurface] = useState<A2UISurfaceState>(() => structuredClone(initial))

  const setUiPointer = useCallback((path: string, value: unknown) => {
    if (!path || !isValidPointer(path)) return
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

  const updateSurface = useCallback((updater: (prev: A2UISurfaceState) => A2UISurfaceState) => {
    setSurface(updater)
  }, [])

  return { surface, setUiPointer, applyServerMessages, updateSurface }
}

/**
 * Progressive stream replay hook demonstrating OpenAI-style incremental arrival
 * while preserving all local `/ui/*` state (tabs, disclosures, selected checkboxes).
 * Uses a ref for `onTick` so scheduled replay timers always invoke the latest callback.
 */
export function useStreamReplay(onTick: (step: number) => void): { streaming: boolean; replay: () => void } {
  const [streaming, setStreaming] = useState(false)
  const timersRef = useRef<number[]>([])
  const onTickRef = useRef(onTick)
  onTickRef.current = onTick

  const clearAll = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id)
    timersRef.current = []
  }, [])

  useEffect(() => clearAll, [clearAll])

  const replay = useCallback(() => {
    clearAll()
    setStreaming(true)
    onTickRef.current(0)
    const schedule: Array<[number, number]> = [
      [140, 1],
      [420, 2],
      [720, 3],
      [1040, 4],
      [1360, 5],
    ]
    for (const [ms, step] of schedule) {
      timersRef.current.push(window.setTimeout(() => onTickRef.current(step), ms))
    }
    timersRef.current.push(
      window.setTimeout(() => {
        setStreaming(false)
      }, 1480),
    )
  }, [clearAll])

  return { streaming, replay }
}

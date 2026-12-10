interface GateRetryEntry {
  m: Record<string, unknown>
  lastTry: number
  expiresAt: number
}

interface PrGateRetryOptions {
  maxEntries?: number
  load?: () => string | null
  save?: (raw: string) => void
}

export function createPrGateRetry(options: number | PrGateRetryOptions = {}) {
  const config = typeof options === "number" ? { maxEntries: options } : options
  const maxEntries = config.maxEntries ?? 30
  const entries = new Map<string, GateRetryEntry>()
  let restored = false

  function persist(): void {
    try {
      config.save?.(JSON.stringify([...entries].map(([url, entry]) => ({ url, ...entry }))))
    } catch { /* Memory remains available when the local store is unavailable. */ }
  }

  function restore(now: number): void {
    if (restored) return
    restored = true
    if (!config.load) return
    try {
      const parsed = JSON.parse(config.load() ?? "[]") as unknown
      if (!Array.isArray(parsed)) return
      for (const candidate of parsed) {
        if (entries.size >= maxEntries) break
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue
        const item = candidate as Record<string, unknown>
        const url = typeof item.url === "string" ? item.url : ""
        const m = item.m && typeof item.m === "object" && !Array.isArray(item.m) ? item.m as Record<string, unknown> : null
        const lastTry = Number(item.lastTry)
        const expiresAt = Number(item.expiresAt)
        if (!url || !m || !Number.isFinite(lastTry) || !Number.isFinite(expiresAt) || expiresAt <= now) continue
        entries.set(url, { m: { ...m }, lastTry, expiresAt })
      }
      persist()
    } catch { /* Malformed local state starts empty. */ }
  }

  function prune(now: number): void {
    let changed = false
    for (const [url, entry] of entries) {
      if (entry.expiresAt <= now) {
        entries.delete(url)
        changed = true
      }
    }
    if (changed) persist()
  }

  return {
    track(url: string, m: Record<string, unknown>, now: number, ttlMs: number): void {
      restore(now)
      prune(now)
      if (!entries.has(url) && entries.size >= maxEntries) entries.delete(entries.keys().next().value!)
      entries.delete(url)
      entries.set(url, { m: { ...m }, lastTry: now, expiresAt: now + ttlMs })
      persist()
    },

    untrack(url: string, now: number): void {
      restore(now)
      prune(now)
      if (entries.delete(url)) persist()
    },

    async retry(now: number, intervalMs: number, call: (m: Record<string, unknown>) => Promise<void>): Promise<void> {
      restore(now)
      for (const [url, entry] of entries) {
        if (entry.expiresAt <= now) {
          entries.delete(url)
          persist()
          continue
        }
        if (now - entry.lastTry < intervalMs) continue
        entry.lastTry = now
        persist()
        await call(entry.m)
      }
    },
  }
}

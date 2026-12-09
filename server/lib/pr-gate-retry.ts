interface GateRetryEntry {
  m: Record<string, unknown>
  lastTry: number
  expiresAt: number
}

export function createPrGateRetry(maxEntries = 30) {
  const entries = new Map<string, GateRetryEntry>()

  return {
    track(url: string, m: Record<string, unknown>, now: number, ttlMs: number): void {
      for (const [key, entry] of entries) if (entry.expiresAt <= now) entries.delete(key)
      if (!entries.has(url) && entries.size >= maxEntries) entries.delete(entries.keys().next().value!)
      entries.delete(url)
      entries.set(url, { m: { ...m }, lastTry: now, expiresAt: now + ttlMs })
    },

    async retry(now: number, intervalMs: number, call: (m: Record<string, unknown>) => Promise<void>): Promise<void> {
      for (const [url, entry] of entries) {
        if (entry.expiresAt <= now) {
          entries.delete(url)
          continue
        }
        if (now - entry.lastTry < intervalMs) continue
        entry.lastTry = now
        await call(entry.m)
      }
    },
  }
}

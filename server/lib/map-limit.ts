export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const workers = Array.from({ length: Math.min(Math.max(1, Math.floor(limit)), items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        out[index] = await fn(items[index]!, index)
      } catch (err) {
        failed = true
        throw err
      }
    }
  })
  await Promise.all(workers)
  return out
}

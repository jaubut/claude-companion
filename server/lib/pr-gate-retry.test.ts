import { expect, test } from "bun:test"
import { createPrGateRetry } from "./pr-gate-retry"

const NOW = 1_000_000
const TTL = 7 * 24 * 60 * 60_000
const INTERVAL = 3 * 60_000

test("retry state survives restart with the 30-entry cap, original TTL, and attempt spacing", async () => {
  let stored: string | null = null
  const persistence = { load: () => stored, save: (value: string) => { stored = value } }
  const first = createPrGateRetry(persistence)
  for (let n = 0; n < 35; n++) first.track(`https://github.com/o/r/pull/${n}`, { n }, NOW, TTL)
  expect(JSON.parse(stored!)).toHaveLength(30)

  const second = createPrGateRetry(persistence)
  const calls: number[] = []
  await second.retry(NOW + 1_000, INTERVAL, async (m) => { calls.push(Number(m.n)) })
  expect(calls).toEqual([])
  await second.retry(NOW + INTERVAL, INTERVAL, async (m) => { calls.push(Number(m.n)) })
  expect(calls).toEqual(Array.from({ length: 30 }, (_, i) => i + 5))

  const third = createPrGateRetry(persistence)
  await third.retry(NOW + TTL + 1, INTERVAL, async (m) => { calls.push(Number(m.n)) })
  expect(calls).toHaveLength(30)
  expect(JSON.parse(stored!)).toEqual([])
})

test("malformed or unavailable persistence degrades to the bounded in-memory queue", async () => {
  const retry = createPrGateRetry({ load: () => "{bad json", save: () => { throw new Error("db unavailable") } })
  retry.track("https://github.com/o/r/pull/1", { n: 1 }, NOW, TTL)
  const calls: number[] = []
  await retry.retry(NOW + INTERVAL, INTERVAL, async (m) => { calls.push(Number(m.n)) })
  expect(calls).toEqual([1])
})

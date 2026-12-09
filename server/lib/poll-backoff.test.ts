import { expect, test } from "bun:test"
import { PollBackoff } from "./poll-backoff"

test("failure backoff grows exponentially to its cap and resets on success", () => {
  const backoff = new PollBackoff(100, 800)
  expect(backoff.blocked(0)).toBe(false)
  expect(backoff.failed(0)).toEqual({ failures: 1, retryMs: 100 })
  expect(backoff.blocked(99)).toBe(true)
  expect(backoff.blocked(100)).toBe(false)
  expect(backoff.failed(100)).toEqual({ failures: 2, retryMs: 200 })
  expect(backoff.failed(300)).toEqual({ failures: 3, retryMs: 400 })
  expect(backoff.failed(700)).toEqual({ failures: 4, retryMs: 800 })
  expect(backoff.failed(1_500)).toEqual({ failures: 5, retryMs: 800 })
  expect(backoff.succeeded()).toBe(true)
  expect(backoff.succeeded()).toBe(false)
  expect(backoff.blocked(1_500)).toBe(false)
  expect(backoff.failed(1_500)).toEqual({ failures: 1, retryMs: 100 })
})

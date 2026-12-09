import { describe, expect, test } from "bun:test"
import { mapLimit } from "./map-limit"

describe("mapLimit", () => {
  test("a rejection stops surviving workers before they start queued items", async () => {
    const sibling = Promise.withResolvers<void>()
    const failure = Promise.withResolvers<void>()
    const started: number[] = []
    const running = mapLimit([0, 1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item)
      if (item === 0) await sibling.promise
      if (item === 1) {
        await failure.promise
        throw new Error("boom")
      }
      return item
    })
    const rejection = running.catch((err) => err)
    expect(started).toEqual([0, 1])
    failure.resolve()
    sibling.resolve()
    expect((await rejection).message).toBe("boom")
    expect(started).toEqual([0, 1])
  })

  test("results keep input order when work settles out of order", async () => {
    const first = Promise.withResolvers<void>()
    const running = mapLimit(["a", "b"], 2, async (item) => {
      if (item === "a") await first.promise
      return item.toUpperCase()
    })
    await Bun.sleep(0)
    first.resolve()
    expect(await running).toEqual(["A", "B"])
  })

  test("Promise.all rejection semantics preserve the first error to settle", async () => {
    const slow = Promise.withResolvers<void>()
    const fast = Promise.withResolvers<void>()
    const running = mapLimit([0, 1], 2, async (item) => {
      await (item === 0 ? slow.promise : fast.promise)
      throw new Error(`error-${item}`)
    })
    const rejection = running.catch((err) => err)
    fast.resolve()
    expect((await rejection).message).toBe("error-1")
    slow.resolve()
    await Bun.sleep(0)
  })
})

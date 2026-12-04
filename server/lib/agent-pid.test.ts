import { expect, test } from "bun:test"
import { pidInAncestry } from "./agent-pid"

test("pidInAncestry: self, real descendant, wrong direction, unrelated and unknown pids", () => {
  expect(pidInAncestry(String(process.pid), String(process.pid))).toBe(true)
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" })
  try {
    expect(pidInAncestry(String(child.pid), String(process.pid))).toBe(true)
    expect(pidInAncestry(String(process.pid), String(child.pid))).toBe(false)
    expect(pidInAncestry("1", String(process.pid))).toBe(false)
    expect(pidInAncestry("", String(process.pid))).toBe(false)
    expect(pidInAncestry(String(process.pid), "")).toBe(false)
    expect(pidInAncestry("99999999", String(process.pid))).toBe(false)
  } finally {
    child.kill()
  }
})

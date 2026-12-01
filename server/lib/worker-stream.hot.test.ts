import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type PlanProgress,
  applyProgressEvent,
  commandLabel,
  parseStreamJsonLine,
  planProgress,
  progressOf,
} from "./worker-stream.hot"
import { parseStreamJsonLine as reexportedParseStreamJsonLine } from "./worker-invocation"

const repoRoot = join(import.meta.dir, "..", "..")
const sgConfig = join(repoRoot, "sgconfig.yml")
const astGrepBin = join(repoRoot, "node_modules", ".bin", "ast-grep")

let scratch = ""
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "cc-hot-test-")) })
afterEach(() => rmSync(scratch, { recursive: true, force: true }))

describe("worker-stream.hot", () => {
  test("backward-compatible re-export from worker-invocation points to the same hot parser", () => {
    expect(reexportedParseStreamJsonLine).toBe(parseStreamJsonLine)
  })

  test("fast-rejects blank, plain-text, and malformed NDJSON lines without throwing", () => {
    expect(parseStreamJsonLine("")).toBeNull()
    expect(parseStreamJsonLine("plain stdout banner")).toBeNull()
    expect(parseStreamJsonLine("{broken json")).toBeNull()
    expect(parseStreamJsonLine("[]")).toBeNull()
  })

  test("parses Claude, Codex, and Antigravity stream-json lines and reduces plan progress", () => {
    const claudeLine = JSON.stringify({
      session_id: "sess-1",
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Inspect archmap", status: "completed" },
                { content: "Add lint rules", activeForm: "Adding lint rules", status: "in_progress" },
              ],
            },
          },
          { type: "text", text: "Opened https://github.com/jaubut/claude-companion/pull/999" },
        ],
      },
    })
    const ev = parseStreamJsonLine(claudeLine)
    expect(ev).toMatchObject({
      sessionId: "sess-1",
      prUrl: "https://github.com/jaubut/claude-companion/pull/999",
      plan: { done: 1, total: 2, label: "Adding lint rules", source: "todos" },
    })

    const state: {
      plan: PlanProgress | null
      step: string | null
      pct: number | null
      sessionStarted: boolean
      startedAt: number
      updatedAt: number
      completedAt: number | null
    } = { plan: null, step: null, pct: null, sessionStarted: false, startedAt: 1000, updatedAt: 4000, completedAt: null }
    expect(applyProgressEvent(state, ev!)).toBe(true)
    expect(state.pct).toBe(50)
    expect(state.step).toBe("Adding lint rules")
    expect(progressOf(state)).toEqual({
      done: 1,
      total: 2,
      label: "Adding lint rules",
      source: "todos",
      startedAt: 1000,
      elapsedMs: 3000,
    })

    const agyDelta = parseStreamJsonLine(JSON.stringify({
      event: "step_update",
      conversation_id: "conv-42",
      step_update: { step_type: "thought", delta: "Streaming delta" },
    }))
    expect(agyDelta).toMatchObject({ sessionId: "conv-42", textDelta: "Streaming delta" })

    const codexCmd = parseStreamJsonLine(JSON.stringify({
      thread_id: "th-9",
      type: "item.started",
      item: { type: "command_execution", command: "cd app && bun test --isolate" },
    }))
    expect(codexCmd).toMatchObject({ sessionId: "th-9", step: "Running tests" })
    expect(commandLabel("timeout 60 gh pr checks --watch")).toBe("Waiting for CI")
    expect(planProgress([{ text: "Ship PR", completed: true }], "plan")).toEqual({
      done: 1,
      total: 1,
      label: "Wrapping up",
      source: "plan",
    })
  })

  test("ast-grep hot-path rules pass worker-stream.hot.ts and catch sync I/O and timers in *.hot.ts", () => {
    const cleanScan = Bun.spawnSync([astGrepBin, "scan", "-c", sgConfig, join(import.meta.dir, "worker-stream.hot.ts")])
    expect(cleanScan.exitCode).toBe(0)

    const sub = join(scratch, "sub")
    mkdirSync(sub, { recursive: true })
    const badFile = join(sub, "bad.hot.ts")
    writeFileSync(badFile, [
      'import { readFileSync } from "node:fs"',
      'export function badHot(p: string) {',
      '  setTimeout(() => {}, 10)',
      '  return readFileSync(p, "utf-8")',
      '}',
    ].join("\n"))

    const badScan = Bun.spawnSync([astGrepBin, "scan", "-c", sgConfig, badFile])
    const combined = `${badScan.stdout.toString()}\n${badScan.stderr.toString()}`
    expect(badScan.exitCode).not.toBe(0)
    expect(combined).toContain("hot-path-no-sync-io")
    expect(combined).toContain("hot-path-no-timers")
  })
})

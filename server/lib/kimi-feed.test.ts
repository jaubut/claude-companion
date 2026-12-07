import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  eventsFromKimiTranscript,
  kimiWirePathForSession,
  parseKimiWireLine,
  readRecentKimiConversations,
  resetKimiFeedStateForTests,
} from "./kimi-feed"

const sid = "session_ca10c2a7-d481-47d1-b3b0-94b0b6fb10a3"
const ident = { key: "kimi:sid:test", cwd: "/repo", sessionId: sid }
let home = ""
let wire = ""

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kimi-feed-"))
  const dir = join(home, ".kimi-code", "sessions", "wd_repo", sid)
  mkdirSync(join(dir, "agents", "main"), { recursive: true })
  wire = join(dir, "agents", "main", "wire.jsonl")
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    id: sid, cwd: "/repo", archived: false, updatedAt: 1_000_000, lastTurnReason: "completed",
  }))
  resetKimiFeedStateForTests()
})

afterEach(() => { rmSync(home, { recursive: true, force: true }) })

describe("Kimi wire feed", () => {
  test("imports real user prompts but skips injections", () => {
    const user = JSON.stringify({ type: "context.append_message", time: 10, message: {
      id: "msg_1", role: "user", origin: { kind: "user" }, content: [{ type: "text", text: "Fix the parser" }],
    } })
    const injected = JSON.stringify({ type: "context.append_message", time: 11, message: {
      id: "msg_2", role: "user", origin: { kind: "injection" }, content: [{ type: "text", text: "internal reminder" }],
    } })
    expect(parseKimiWireLine(user, ident).map((e) => [e.kind, e.text])).toEqual([["user_prompt", "Fix the parser"]])
    expect(parseKimiWireLine(injected, ident)).toEqual([])
  })

  test("maps prose, thinking and paired tool calls to existing feed kinds", () => {
    const pending = new Map()
    const text = parseKimiWireLine(JSON.stringify({ type: "context.append_loop_event", time: 20, event: {
      type: "content.part", uuid: "text-1", part: { type: "text", text: "Implemented." },
    } }), ident, pending)
    const thinking = parseKimiWireLine(JSON.stringify({ type: "context.append_loop_event", time: 21, event: {
      type: "content.part", uuid: "think-1", part: { type: "think", think: "Checking edge cases" },
    } }), ident, pending)
    const start = parseKimiWireLine(JSON.stringify({ type: "context.append_loop_event", time: 22, event: {
      type: "tool.call", uuid: "call-1", toolCallId: "tool-1", name: "Bash", args: { command: "bun test" },
    } }), ident, pending)
    const end = parseKimiWireLine(JSON.stringify({ type: "context.append_loop_event", time: 23, event: {
      type: "tool.result", parentUuid: "call-1", toolCallId: "tool-1", result: { output: "3 passed", durationMs: 42 },
    } }), ident, pending)

    expect(text[0]).toMatchObject({ kind: "assistant_text", text: "Implemented." })
    expect(thinking[0]).toMatchObject({ kind: "assistant_thinking", text: "Checking edge cases" })
    expect(start[0]).toMatchObject({ kind: "tool_start", tool: "Bash", summary: "bun test" })
    expect(end[0]).toMatchObject({ kind: "tool_end", tool: "Bash", summary: "bun test", durationMs: 42, outputExcerpt: "3 passed" })
    expect(pending.size).toBe(0)
  })

  test("discovers recent sessions and rebuilds history", () => {
    const lines = [
      { type: "context.append_message", time: 10, message: { id: "msg_1", role: "user", origin: { kind: "user" }, content: [{ type: "text", text: "Fix the parser" }] } },
      { type: "context.append_loop_event", time: 20, event: { type: "content.part", uuid: "text-1", part: { type: "text", text: "Done" } } },
      { type: "context.append_message", time: 30, message: { id: "msg_2", role: "user", origin: { kind: "user" }, content: [{ type: "text", text: "A later prompt" }] } },
    ]
    writeFileSync(wire, lines.map((line) => JSON.stringify(line)).join("\n") + "\n")

    expect(kimiWirePathForSession(sid, home)).toBe(wire)
    expect(readRecentKimiConversations(home, 2_000, 1_001_000)).toEqual([{
      id: sid, title: "Fix the parser", cwd: "/repo", status: "idle", updatedAtMs: 1_000_000, wirePath: wire,
    }])
    expect(eventsFromKimiTranscript(wire, { ...ident, agent: "kimi", tty: "" }).map((e) => e.kind)).toEqual(["user_prompt", "assistant_text", "user_prompt"])
  })

  test("ignores archived, malformed and old sessions", () => {
    writeFileSync(wire, "")
    const statePath = join(home, ".kimi-code", "sessions", "wd_repo", sid, "state.json")
    writeFileSync(statePath, JSON.stringify({ id: sid, cwd: "/repo", archived: true, updatedAt: 1_000_000 }))
    expect(readRecentKimiConversations(home, 2_000, 1_001_000)).toEqual([])
    expect(kimiWirePathForSession("../../state.json", home)).toBeNull()
  })
})

import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toolsDir } from "./live-repo"
import { headReview, hasLedgerApproval } from "./pr-review-ledger"
import { APPROVED_MERGE, approvalRow as tapApprovalRow } from "./triage-pr"
import type { ExecFn, Row } from "./tls-sqld"

// pr-review-ledger (the PR gates' read of the pr-flow ledger): fixtures are built
// from the REAL writer shapes — roundRow (claude-config tools/pr-flow.ts:394),
// both approvalRow builders (tools/pr-shepherd-approval.ts:77 AND this repo's
// lib/triage-pr.ts:132), a byte-copy of the recordReview meta
// (tools/pr-shepherd.ts:2473) and a legacy verdict-less round — so a writer-side
// rename turns this file red. The notes DB is a real sqlite; no network.

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-pr-review-ledger-")), "test.db")

const REAL_TOOLS = toolsDir()
const HAS_FLOW = existsSync(join(REAL_TOOLS, "pr-flow.ts"))
const HAS_APPROVAL = existsSync(join(REAL_TOOLS, "pr-shepherd-approval.ts"))
const flowTools = HAS_FLOW ? await import(join(REAL_TOOLS, "pr-flow.ts")) : null
const approvalTools = HAS_APPROVAL ? await import(join(REAL_TOOLS, "pr-shepherd-approval.ts")) : null

const URL = "https://github.com/o/r/pull/7"
const SHA = "1111111111111111111111111111111111111111"
const OLD = "0000000000000000000000000000000000000000"
const NOW = Date.parse("2026-12-04T12:00:00Z")

function world() {
  const db = new Database(":memory:")
  db.exec("CREATE TABLE agent_activity (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_slug TEXT NOT NULL, action TEXT NOT NULL, target_kind TEXT, target_id TEXT, summary TEXT, meta TEXT, ts TEXT DEFAULT (datetime('now')))")
  const exec: ExecFn = async (sql, args) => ({ rows: db.query(sql).all(...args) as Row[], affected: 0 })
  const insert = (action: string, meta: unknown, ts?: string) =>
    ts === undefined
      ? db.query("INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta) VALUES ('pr-shepherd', ?, 'pr', ?, 'row', ?)").run(action, URL, typeof meta === "string" ? meta : JSON.stringify(meta))
      : db.query("INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, summary, meta, ts) VALUES ('pr-shepherd', ?, 'pr', ?, 'row', ?, ?)").run(action, URL, typeof meta === "string" ? meta : JSON.stringify(meta), ts)
  return { db, exec, insert }
}

// Byte-copy of the pr:review meta written by recordReview (claude-config tools/pr-shepherd.ts:2473):
// { url, sha, verdict, tag, summary, trigger, tiebreak?, tiebreak_count?, timed_out? } — no findings key.
const reviewMeta = (over: Record<string, unknown> = {}) => ({
  url: URL, sha: SHA, verdict: "APPROVE", tag: "claude+gemini", summary: "two lanes agree", trigger: "re-review", ...over,
})
// A legacy pr:flow-round meta with no verdict (pre-verdict writer): { url, repo, pr, head, round, findings }.
const legacyRoundMeta = (findings: string[], over: Record<string, unknown> = {}) => ({
  url: URL, repo: "o/r", pr: 7, head: SHA, round: 1, findings, ...over,
})
// Byte-copy of the CLI approval meta (tools/pr-shepherd-approval.ts:77-89, source "pr-shepherd";
// the Merge tap's lib/triage-pr.ts:132 writes the same keys with source "companion").
const cliApprovalMeta = (over: Record<string, unknown> = {}) => ({
  repo: "o/r", pr: 7, url: URL, approvedHeadSha: SHA, approvedAt: new Date(NOW - 60_000).toISOString(), by: "jeremie", via: "cli", host: "zettlab", source: "pr-shepherd", ...over,
})

describe("headReview: the newest ledger verdict on a head", () => {
  test("a pr:review APPROVE row on the head approves; CHANGES vetoes; UNVERIFIED/UNKNOWN settle nothing", async () => {
    for (const [verdict, expected] of [["APPROVE", "APPROVE"], ["CHANGES", "CHANGES"], ["UNVERIFIED", null], ["UNKNOWN", null]] as const) {
      const w = world()
      w.insert("pr:review", reviewMeta({ verdict }))
      expect(await headReview(w.exec, URL, SHA)).toEqual(verdict === "APPROVE" || verdict === "CHANGES" ? { verdict, action: "pr:review", summary: "two lanes agree" } : null)
    }
  })

  test("pr:flow-round rows: verdict wins, findings > 0 coerces CHANGES, a legacy verdict-less empty round settles nothing", async () => {
    const cases: Array<[unknown, "APPROVE" | "CHANGES" | null]> = [
      [{ url: URL, repo: "o/r", pr: 7, head: SHA, round: 1, verdict: "APPROVE", findings: [] }, "APPROVE"],
      [{ url: URL, repo: "o/r", pr: 7, head: SHA, round: 2, verdict: "CHANGES", findings: [] }, "CHANGES"],
      [{ url: URL, repo: "o/r", pr: 7, head: SHA, round: 2, verdict: "APPROVE", findings: ["a finding"] }, "CHANGES"],
      [legacyRoundMeta(["a legacy finding"]), "CHANGES"],
      [legacyRoundMeta([]), null],
    ]
    for (const [meta, expected] of cases) {
      const w = world()
      w.insert("pr:flow-round", meta)
      const review = await headReview(w.exec, URL, SHA)
      expect(review?.verdict ?? null).toBe(expected)
      if (expected) expect(review?.action).toBe("pr:flow-round")
    }
  })

  test("newest row id wins across both actions: a later CHANGES vetoes an earlier APPROVE and back", async () => {
    const w1 = world()
    w1.insert("pr:review", reviewMeta())
    w1.insert("pr:flow-round", legacyRoundMeta(["still broken"]))
    expect((await headReview(w1.exec, URL, SHA))?.verdict).toBe("CHANGES")

    const w2 = world()
    w2.insert("pr:flow-round", legacyRoundMeta(["still broken"]))
    w2.insert("pr:review", reviewMeta())
    expect((await headReview(w2.exec, URL, SHA))?.verdict).toBe("APPROVE")

    // An UNVERIFIED newest row erases the older APPROVE: the latest word on the head is no settled review.
    const w3 = world()
    w3.insert("pr:review", reviewMeta())
    w3.insert("pr:review", reviewMeta({ verdict: "UNVERIFIED", summary: "" }))
    expect(await headReview(w3.exec, URL, SHA)).toBeNull()
  })

  test("rows for another head or another PR are ignored; unreadable meta is skipped", async () => {
    const w = world()
    w.insert("pr:review", reviewMeta({ sha: OLD, verdict: "CHANGES" }))
    w.insert("pr:flow-round", legacyRoundMeta(["other head"], { head: OLD }))
    w.insert("pr:review", reviewMeta({ url: "https://github.com/o/r/pull/8", verdict: "CHANGES" }))
    w.insert("pr:review", "{not json")
    expect(await headReview(w.exec, URL, SHA)).toBeNull()
    expect(await headReview(w.exec, URL, "")).toBeNull()
    expect(await headReview(w.exec, "", SHA)).toBeNull()
  })

  test.skipIf(!HAS_FLOW)("the real roundRow builder (tools/pr-flow.ts:394) writes rows this reader approves / vetoes", async () => {
    const roundRow = flowTools!.roundRow as (e: { repo: string; pr: number; url: string; head: string; round: number; findings: string[]; verdict?: "APPROVE" | "CHANGES" }) => { action: string; meta: string }
    const w = world()
    const approve = roundRow({ repo: "r", pr: 7, url: URL, head: SHA, round: 1, findings: [], verdict: "APPROVE" })
    w.insert(approve.action, approve.meta)
    expect((await headReview(w.exec, URL, SHA))?.verdict).toBe("APPROVE")

    const w2 = world()
    const changes = roundRow({ repo: "r", pr: 7, url: URL, head: SHA, round: 1, findings: ["broken"], verdict: "APPROVE" })
    w2.insert(changes.action, changes.meta)
    expect((await headReview(w2.exec, URL, SHA))?.verdict).toBe("CHANGES")
  })

  test("the module exports only the ledger reads (Amendment A: no LOW_FILE / isLowFiles, no consumer)", async () => {
    const mod = await import("./pr-review-ledger")
    expect(Object.keys(mod).sort()).toEqual(["hasLedgerApproval", "headReview", "roundVerdict"])
  })
})

describe("hasLedgerApproval: a live pr:approved-merge row for the head", () => {
  test("the Merge tap row (lib/triage-pr.ts:132) and the CLI byte-copy both approve the current head", async () => {
    const w = world()
    const tap = tapApprovalRow({ taskId: null, url: URL, repo: "o/r", number: 7, headSha: SHA, reason: null, agent: "builder", via: "triage", host: "zettlab", at: new Date(NOW - 60_000) })
    w.insert(APPROVED_MERGE, tap.meta)
    expect(await hasLedgerApproval(w.exec, URL, SHA, NOW)).toBe(true)

    const w2 = world()
    w2.insert("pr:approved-merge", cliApprovalMeta())
    expect(await hasLedgerApproval(w2.exec, URL, SHA, NOW)).toBe(true)
  })

  test.skipIf(!HAS_APPROVAL)("the real CLI approvalRow builder (tools/pr-shepherd-approval.ts:77) writes a row this reader honours", async () => {
    const approvalRow = approvalTools!.approvalRow as (a: { taskId: string | null; agent: string | null; repo: string; pr: number; url: string; headSha: string; reason: null; via: "cli"; host: string; at?: Date }) => { action: string; meta: string }
    const w = world()
    const row = approvalRow({ taskId: null, agent: null, repo: "o/r", pr: 7, url: URL, headSha: SHA, reason: null, via: "cli", host: "zettlab", at: new Date(NOW - 60_000) })
    w.insert(row.action, row.meta)
    expect(await hasLedgerApproval(w.exec, URL, SHA, NOW)).toBe(true)
  })

  test("head-pinned: an approval of an older head or a malformed approvedHeadSha approves nothing", async () => {
    const w = world()
    w.insert("pr:approved-merge", cliApprovalMeta({ approvedHeadSha: OLD }))
    expect(await hasLedgerApproval(w.exec, URL, SHA, NOW)).toBe(false)

    const w2 = world()
    w2.insert("pr:approved-merge", cliApprovalMeta({ approvedHeadSha: "not-a-sha" }))
    expect(await hasLedgerApproval(w2.exec, URL, SHA, NOW)).toBe(false)
    expect(await hasLedgerApproval(w2.exec, URL, "not-a-sha", NOW)).toBe(false)
  })

  test("7-day TTL with approvedAt → row-ts fallback, and a >10 min future approval is not live", async () => {
    const expired = world()
    expired.insert("pr:approved-merge", cliApprovalMeta({ approvedAt: new Date(NOW - 8 * 24 * 60 * 60 * 1000).toISOString() }))
    expect(await hasLedgerApproval(expired.exec, URL, SHA, NOW)).toBe(false)

    // approvedAt empty: the row ts decides (notes-DB datetime text, UTC).
    const fallback = world()
    fallback.insert("pr:approved-merge", cliApprovalMeta({ approvedAt: "" }), "2026-12-04 11:00:00")
    expect(await hasLedgerApproval(fallback.exec, URL, SHA, NOW)).toBe(true)
    const staleFallback = world()
    staleFallback.insert("pr:approved-merge", cliApprovalMeta({ approvedAt: "" }), "2026-11-20 11:00:00")
    expect(await hasLedgerApproval(staleFallback.exec, URL, SHA, NOW)).toBe(false)

    const future = world()
    future.insert("pr:approved-merge", cliApprovalMeta({ approvedAt: new Date(NOW + 11 * 60 * 1000).toISOString() }))
    expect(await hasLedgerApproval(future.exec, URL, SHA, NOW)).toBe(false)
  })

  test("a park or hold row NEWER than the approval holds; an older one does not", async () => {
    const parkAfter = world()
    parkAfter.insert("pr:approved-merge", cliApprovalMeta())
    parkAfter.insert("pr:needs-human", { url: URL, reason: "merge conflict unresolved after 2 attempts", head_sha: SHA })
    expect(await hasLedgerApproval(parkAfter.exec, URL, SHA, NOW)).toBe(false)

    const holdAfter = world()
    holdAfter.insert("pr:approved-merge", cliApprovalMeta())
    holdAfter.insert("pr:hold", { url: URL, reason: "waiting on infra" })
    expect(await hasLedgerApproval(holdAfter.exec, URL, SHA, NOW)).toBe(false)

    const parkBefore = world()
    parkBefore.insert("pr:needs-human", { url: URL, reason: "merge conflict unresolved after 2 attempts", head_sha: SHA })
    parkBefore.insert("pr:approved-merge", cliApprovalMeta())
    expect(await hasLedgerApproval(parkBefore.exec, URL, SHA, NOW)).toBe(true)
  })
})

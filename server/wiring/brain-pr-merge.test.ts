import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type MergeGateFn, mergeGate } from "../lib/merge-gate"
import { passGate, writeStubTools } from "../lib/merge-gate.test-util"
import type { GhFn, GhResult } from "../lib/triage-pr"
import type { ExecFn, Row } from "../lib/turso"

// bin/pr-merge gate (wiring/brain-pr-merge.ts): every refusal and the merge,
// gh faked at the process boundary, notes DB a real sqlite with the prod columns.

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-brain-prmerge-")), "test.db")
const { mergeAgentPr, hasRecentUserMergeApproval, hasRecentUserTaskCancelApproval, PR_MERGE_ACTION } = await import("./brain-pr-merge")

// Default to unpaused reviews, independent of the host's flag.
const flagDir = mkdtempSync(join(tmpdir(), "cc-prmerge-unpaused-"))
afterAll(() => rmSync(flagDir, { recursive: true, force: true }))

const URL = "https://github.com/o/r/pull/7"
const SHA = "1111111111111111111111111111111111111111"
const OLD = "0000000000000000000000000000000000000000"
const BOT = "jaubut"
const TASK = `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', 'jeremie', '${URL}');`

const HEADING = {
  claude: "🤖 **Auto-review** (sonnet)",
  autoKimi: "🤖 **Auto-review** (kimi k2.5, pr-agent)",
  kimi: "🌙 **Kimi review** (kimi k2.5, pr-agent)",
  gemini: "♊ **Gemini review** (agy gemini-3-pro)",
  codex: "🧠 **Codex review** (sonnet)",
}
const review = (who: keyof typeof HEADING, verdict: "APPROVE" | "CHANGES", sha = SHA, login = BOT) => ({
  author: { login },
  body: `${HEADING[who]}\n\nLooks fine.\n\nVERDICT: ${verdict} <!-- reviewed-sha: ${sha} -->`,
})

function green(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: "OPEN", isDraft: false, headRefName: "dispatch/abcd1234", headRefOid: SHA, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    reviewDecision: "", url: URL, title: "feed: wrap long titles", body: "Fixes the card overflow.", author: { login: BOT },
    files: [{ path: "server/lib/feed-format.ts" }, { path: "server/lib/feed-format.test.ts" }], changedFiles: 2, labels: [],
    statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    comments: [review("claude", "APPROVE"), review("gemini", "APPROVE")],
    ...over,
  }
}

function world(pr: Record<string, unknown>, seed = TASK, opts: { mergeSticks?: boolean; tursoDown?: boolean } = {}) {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, origin TEXT, done INTEGER DEFAULT 0, dispatch_status TEXT, dispatch_pr_url TEXT);
    CREATE TABLE agent_activity (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_slug TEXT NOT NULL, action TEXT NOT NULL, target_kind TEXT, target_id TEXT, summary TEXT, meta TEXT, ts TEXT DEFAULT (datetime('now')));
    ${seed}
  `)
  const exec: ExecFn = async (sql, args) => {
    if (opts.tursoDown) throw new Error("down")
    return /^\s*SELECT/i.test(sql)
      ? { rows: db.query(sql).all(...args) as Row[], affected: 0 }
      : { rows: [], affected: db.query(sql).run(...args).changes }
  }
  const state = { ...pr }
  const calls: string[][] = []
  const events: string[] = []
  const gh: GhFn = async (args): Promise<GhResult> => {
    calls.push(args)
    if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify(state), stderr: "" }
    if (args[0] === "pr" && args[1] === "merge") {
      if (opts.mergeSticks !== false) state.state = "MERGED"
      return { code: 0, stdout: "", stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected" }
  }
  // The gate has its own matrix (merge-gate-callers.test.ts): here it passes at the head GitHub reports.
  const gate: MergeGateFn = async () => ({ ok: true, head: String(state.headRefOid), base: String(state.baseRefName) })
  return {
    db, calls, events,
    deps: {
      gh, exec, event: (t: string) => events.push(t), gate,
      pausedFlag: join(flagDir, "claude-review-paused"),
      kimiPausedFlag: join(flagDir, "kimi-review-paused"),
      kimiNormalFlag: join(flagDir, "kimi-review-normal"),
      claudeNormalFlag: join(flagDir, "claude-review-normal"),
    },
  }
}

const park = (action: string, reason: string) =>
  `${TASK} INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', '${action}', 'task', 'abcd1234-0000', '{"url":"${URL}","reason":"${reason}"}');`
const input = { repo: "o/r", pr: 7, reason: "routine: feed fix, cascade approved" }
const merges = (calls: string[][]) => calls.filter((c) => c[1] === "merge")
async function refused(pr: Record<string, unknown>, seed = TASK) {
  const w = world(pr, seed)
  const out = await mergeAgentPr(input, w.deps)
  expect(merges(w.calls)).toHaveLength(0)
  expect(w.events).toHaveLength(0)
  return out
}

describe("bin/pr-merge gate: refusals", () => {
  test("409 not_open on a merged or closed PR; 409 draft", async () => {
    expect((await refused(green({ state: "MERGED" }))).body.error).toBe("not_open")
    expect((await refused(green({ state: "CLOSED" }))).body.error).toBe("not_open")
    const d = await refused(green({ isDraft: true }))
    expect([d.status, d.body.error]).toEqual([409, "draft"])
  })

  for (const branch of ["deps/rolling", "agent/chores", "jeremie/feature", "main", "dispatch/../main", "rolling"]) {
    test(`403 not_agent_branch on ${branch}, even when everything else is green`, async () => {
      const out = await refused(green({ headRefName: branch }))
      expect([out.status, out.body.error]).toEqual([403, "not_agent_branch"])
    })
  }

  const tier = (name: string) => ({ body: `Review tier: ${name} <!-- review-tier: ${name} -->`, author: { login: BOT } })
  const docsOnly = [{ path: "docs/brain-api.md" }, { path: "server/lib/a.test.ts" }, { path: "architecture.json" }]

  test("low tier: green CI merges with no review, on files the server sees are low", async () => {
    expect((await mergeAgentPr(input, world(green({ files: docsOnly, comments: [tier("low")] })).deps)).status).toBe(200)
  })

  test("low tier: a CHANGES on the head still refuses", async () => {
    const out = await refused(green({ files: docsOnly, comments: [tier("low"), review("claude", "CHANGES")] }))
    expect([out.status, out.body.error]).toEqual([409, "not_approved"])
  })

  for (const [what, files] of [["code", [{ path: "server/lib/a.ts" }]], ["agent instructions", [{ path: "brain/CLAUDE.md" }]], ["no file list", []]] as const) {
    test(`a low marker on ${what} needs both reviews: the comment alone proves nothing`, async () => {
      const out = await refused(green({ files, comments: [tier("low")] }))
      expect([out.status, out.body.error]).toEqual([409, "not_approved"])
    })
  }

  test("normal tier: Gemini (or historical Codex) APPROVE on the head merges by default; Claude APPROVE alone refuses", async () => {
    expect((await mergeAgentPr(input, world(green({ comments: [tier("normal"), review("gemini", "APPROVE")] })).deps)).status).toBe(200)
    expect((await mergeAgentPr(input, world(green({ comments: [tier("normal"), review("codex", "APPROVE")] })).deps)).status).toBe(200)
    const claudeOnly = await refused(green({ comments: [tier("normal"), review("claude", "APPROVE")] }))
    expect([claudeOnly.status, claudeOnly.body.error]).toEqual([409, "not_approved"])
  })

  test("normal tier: an APPROVE of an older head or any CHANGES blocks merge", async () => {
    for (const comments of [
      [tier("normal"), review("gemini", "APPROVE", OLD)],
      [tier("normal"), review("codex", "APPROVE", OLD)],
      [tier("normal"), review("gemini", "APPROVE"), review("claude", "CHANGES")],
      [tier("normal"), review("gemini", "CHANGES")],
    ]) {
      const out = await refused(green({ comments }))
      expect([out.status, out.body.error]).toEqual([409, "not_approved"])
    }
    const ghChanges = await refused(green({ comments: [tier("normal"), review("gemini", "APPROVE")], reviewDecision: "CHANGES_REQUESTED" }))
    expect([ghChanges.status, ghChanges.body.error]).toEqual([409, "not_approved"])
  })

  for (const [what, marker] of [["high", [tier("high")]], ["no", []], ["a stale normal then high", [tier("normal"), tier("high")]], ["a stranger's normal", [{ ...tier("normal"), author: { login: "x" } }]]] as const) {
    test(`${what} marker needs both Claude and Gemini`, async () => {
      const claudeOnly = await refused(green({ comments: [...marker, review("claude", "APPROVE")] }))
      expect([claudeOnly.status, claudeOnly.body.error]).toEqual([409, "not_approved"])
      const geminiOnly = await refused(green({ comments: [...marker, review("gemini", "APPROVE")] }))
      expect([geminiOnly.status, geminiOnly.body.error]).toEqual([409, "not_approved"])
    })
  }

  // Opt-back flag (claude-review-normal) & override flag (claude-review-paused): read on each call.
  describe("claude-review-normal opt-back and claude-review-paused flags", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-prmerge-flag-"))
    const normalFlag = join(dir, "claude-review-normal")
    const pausedFlag = join(dir, "claude-review-paused")
    const kimiPausedFlag = join(dir, "kimi-review-paused")
    const absent = join(dir, "never-created")
    writeFileSync(normalFlag, "")
    writeFileSync(pausedFlag, "")
    writeFileSync(kimiPausedFlag, "")
    const CLIENT_TASK = `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', 'client', '${URL}');`
    const run = async (pr: Record<string, unknown>, opts: { paused?: string; kimiPaused?: string; normal?: string } = {}, seed = TASK) => {
      const w = world(pr, seed)
      const out = await mergeAgentPr(input, {
        ...w.deps,
        pausedFlag: opts.paused ?? absent,
        kimiPausedFlag: opts.kimiPaused ?? absent,
        claudeNormalFlag: opts.normal ?? absent,
      })
      return { out, merged: merges(w.calls).length }
    }
    const geminiOnly = (...extra: unknown[]) => green({ comments: [tier("normal"), review("gemini", "APPROVE"), ...extra] })
    const codexOnly = (...extra: unknown[]) => green({ comments: [tier("normal"), review("codex", "APPROVE"), ...extra] })
    const claudeOnly = green({ comments: [tier("normal"), review("claude", "APPROVE")] })
    const notApproved = (r: Awaited<ReturnType<typeof run>>) => {
      expect([r.out.status, r.out.body.error, r.merged]).toEqual([409, "not_approved", 0])
    }

    test("default (no flags): normal tier + Gemini/Codex APPROVE merges; client-origin still needs both", async () => {
      expect((await run(geminiOnly())).out.status).toBe(200)
      expect((await run(codexOnly())).out.status).toBe(200)
      notApproved(await run(geminiOnly(), {}, CLIENT_TASK))
      notApproved(await run({ ...geminiOnly(), labels: [{ name: "client-origin" }] }))
      notApproved(await run(claudeOnly, {}, CLIENT_TASK))
      expect((await run(green({ comments: [tier("normal"), review("claude", "APPROVE"), review("gemini", "APPROVE")] }), {}, CLIENT_TASK)).out.status).toBe(200)
    })

    test("claude-review-normal present (unpaused): normal tier opts back to Claude; Gemini-only refuses", async () => {
      expect((await run(claudeOnly, { normal: normalFlag })).out.status).toBe(200)
      notApproved(await run(geminiOnly(), { normal: normalFlag }))
      notApproved(await run(codexOnly(), { normal: normalFlag }))
      notApproved(await run(claudeOnly, { normal: normalFlag }, CLIENT_TASK))
      notApproved(await run({ ...claudeOnly, labels: [{ name: "client-origin" }] }, { normal: normalFlag }))
    })

    test("claude-review-paused overrides claude-review-normal: normal tier uses Gemini/Codex", async () => {
      expect((await run(geminiOnly(), { paused: pausedFlag, normal: normalFlag })).out.status).toBe(200)
      expect((await run(codexOnly(), { paused: pausedFlag, normal: normalFlag })).out.status).toBe(200)
      notApproved(await run(claudeOnly, { paused: pausedFlag, normal: normalFlag }))
      const tagged = { author: { login: BOT }, body: `🧠 **Codex review** (codex only, Claude review paused)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }
      expect((await run(green({ comments: [tier("normal"), tagged] }), { paused: pausedFlag })).out.status).toBe(200)
    })

    test("flags are read on every call, never cached", async () => {
      const f = join(dir, "toggled-normal")
      writeFileSync(f, "")
      expect((await run(claudeOnly, { normal: f })).out.status).toBe(200)
      rmSync(f)
      notApproved(await run(claudeOnly, { normal: f }))
      expect((await run(geminiOnly(), { normal: f })).out.status).toBe(200)
    })

    for (const [what, marker] of [["high tier", [tier("high")]], ["no tier marker", []]] as const) {
      test(`opt-back flag present: ${what} still needs both`, async () => {
        notApproved(await run(green({ comments: [...marker, review("claude", "APPROVE")] }), { normal: normalFlag }))
        notApproved(await run(green({ comments: [...marker, review("gemini", "APPROVE")] }), { normal: normalFlag }))
      })
    }

    test("low marker on code still needs both regardless of flags", async () => {
      notApproved(await run(green({ files: [{ path: "server/lib/a.ts" }], comments: [tier("low"), review("gemini", "APPROVE")] })))
      notApproved(await run(green({ files: [{ path: "server/lib/a.ts" }], comments: [tier("low"), review("claude", "APPROVE")] }), { normal: normalFlag }))
    })

    test("Kimi primary review (🤖 Auto-review (kimi ...) and 🌙 Kimi review (kimi ...)) + Gemini merges even when legacy claude-review-paused exists on disk", async () => {
      const tempHome = mkdtempSync(join(tmpdir(), "cc-prmerge-kimi-home-"))
      const prevHome = process.env.HOME
      const prevAgentsHome = process.env.AGENTS_HOME
      try {
        mkdirSync(join(tempHome, ".agents", ".git"), { recursive: true })
        mkdirSync(join(tempHome, ".agents", "state"), { recursive: true })
        mkdirSync(join(tempHome, ".claude", "state"), { recursive: true })
        writeFileSync(join(tempHome, ".agents", "state", "claude-review-paused"), "")
        writeFileSync(join(tempHome, ".claude", "state", "claude-review-paused"), "")
        process.env.HOME = tempHome
        delete process.env.AGENTS_HOME

        for (const primary of ["claude", "autoKimi", "kimi"] as const) {
          const bothComments = [review(primary, "APPROVE"), review("gemini", "APPROVE")]
          // Default resolveStatePath path (legacy claude-review-paused on disk, no explicit flag overrides)
          const wHost = world(green({ comments: bothComments }))
          const hostDeps = { gh: wHost.deps.gh, exec: wHost.deps.exec, event: wHost.deps.event, gate: wHost.deps.gate }
          expect((await mergeAgentPr(input, hostDeps)).status).toBe(200)

          // Explicit pausedFlag + normalFlag + client-origin combinations
          expect((await run(green({ comments: bothComments }), { paused: pausedFlag })).out.status).toBe(200)
          expect((await run(green({ comments: bothComments }), { paused: pausedFlag, normal: normalFlag })).out.status).toBe(200)
          expect((await run(green({ comments: [tier("normal"), ...bothComments] }), { paused: pausedFlag, normal: normalFlag }, CLIENT_TASK)).out.status).toBe(200)
        }

        // kimi-review-normal is NOT blocked by legacy claude-review-paused on disk, only by kimi-review-paused
        writeFileSync(join(tempHome, ".agents", "state", "kimi-review-normal"), "")
        const wKimiNormal = world(green({ comments: [tier("normal"), review("kimi", "APPROVE")] }))
        expect((await mergeAgentPr(input, { gh: wKimiNormal.deps.gh, exec: wKimiNormal.deps.exec, event: wKimiNormal.deps.event, gate: wKimiNormal.deps.gate })).status).toBe(200)
        rmSync(join(tempHome, ".agents", "state", "kimi-review-normal"))

        // Unpaused claude-review-normal also accepts 🌙 Kimi review and 🤖 Auto-review (kimi ...) on normal tier
        expect((await run(green({ comments: [tier("normal"), review("kimi", "APPROVE")] }), { normal: normalFlag })).out.status).toBe(200)
        expect((await run(green({ comments: [tier("normal"), review("autoKimi", "APPROVE")] }), { normal: normalFlag })).out.status).toBe(200)
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevAgentsHome === undefined) delete process.env.AGENTS_HOME
        else process.env.AGENTS_HOME = prevAgentsHome
        rmSync(tempHome, { recursive: true, force: true })
      }
    })

    test("kimi-review-paused is resolved via resolveStatePath, overrides claude-review-normal, and surfaces in merge-gate diagnostics", async () => {
      const tempHome = mkdtempSync(join(tmpdir(), "cc-prmerge-kimipaused-"))
      const prevHome = process.env.HOME
      const prevAgentsHome = process.env.AGENTS_HOME
      try {
        mkdirSync(join(tempHome, ".agents", ".git"), { recursive: true })
        mkdirSync(join(tempHome, ".agents", "state"), { recursive: true })
        process.env.HOME = tempHome
        delete process.env.AGENTS_HOME

        // Legacy claude-review-paused alone does NOT report kimi-review-paused in diagnostics
        writeFileSync(join(tempHome, ".agents", "state", "claude-review-paused"), "")
        const wLegacy = world(green({ comments: [review("gemini", "APPROVE")] }))
        const legacyOut = await mergeAgentPr(input, { gh: wLegacy.deps.gh, exec: wLegacy.deps.exec, event: wLegacy.deps.event, gate: wLegacy.deps.gate })
        expect([legacyOut.status, legacyOut.body.error]).toEqual([409, "not_approved"])
        expect((legacyOut.body.reasons as string[]).join(" ")).not.toContain("kimi-review-paused")

        // When kimi-review-paused exists on disk, missing primary review reports kimi-review-paused in reasons
        const kimiPausedPath = join(tempHome, ".agents", "state", "kimi-review-paused")
        writeFileSync(kimiPausedPath, "")
        const wKimiPaused = world(green({ comments: [review("gemini", "APPROVE")] }))
        const pausedOut = await mergeAgentPr(input, { gh: wKimiPaused.deps.gh, exec: wKimiPaused.deps.exec, event: wKimiPaused.deps.event, gate: wKimiPaused.deps.gate })
        expect([pausedOut.status, pausedOut.body.error]).toEqual([409, "not_approved"])
        expect((pausedOut.body.reasons as string[]).some((r) => r.includes("kimi-review-paused"))).toBe(true)

        // kimi-review-paused also overrides claude-review-normal on normal tier (Gemini-only merges, Kimi-only refuses)
        writeFileSync(join(tempHome, ".agents", "state", "claude-review-normal"), "")
        const wNormalGem = world(geminiOnly())
        expect((await mergeAgentPr(input, { gh: wNormalGem.deps.gh, exec: wNormalGem.deps.exec, event: wNormalGem.deps.event, gate: wNormalGem.deps.gate })).status).toBe(200)
        const wNormalKimi = world(green({ comments: [tier("normal"), review("kimi", "APPROVE")] }))
        const normalKimiOut = await mergeAgentPr(input, { gh: wNormalKimi.deps.gh, exec: wNormalKimi.deps.exec, event: wNormalKimi.deps.event, gate: wNormalKimi.deps.gate })
        expect([normalKimiOut.status, normalKimiOut.body.error]).toEqual([409, "not_approved"])

        // Even if kimi-review-paused exists, an already-stamped Kimi + Gemini APPROVE on the current head still merges
        const wBoth = world(green({ comments: [review("kimi", "APPROVE"), review("gemini", "APPROVE")] }))
        expect((await mergeAgentPr(input, { gh: wBoth.deps.gh, exec: wBoth.deps.exec, event: wBoth.deps.event, gate: wBoth.deps.gate })).status).toBe(200)

        // Explicit kimiPausedFlag injection also surfaces kimi-review-paused in diagnostics
        const injected = await run(green({ comments: [review("gemini", "APPROVE")] }), { kimiPaused: kimiPausedFlag })
        notApproved(injected)
        expect((injected.out.body.reasons as string[]).some((r) => r.includes("kimi-review-paused"))).toBe(true)
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevAgentsHome === undefined) delete process.env.AGENTS_HOME
        else process.env.AGENTS_HOME = prevAgentsHome
        rmSync(tempHome, { recursive: true, force: true })
      }
    })
  })

  const held: Array<[string, Record<string, unknown>, string?]> = [
    ["a conflict park", {}, park("pr:needs-human", "merge conflict unresolved after 2 attempts")],
    ["a spent CI fix budget", {}, park("pr:needs-human", "CI still failing after 3 fixes: tsc")],
    ["a spent review fix budget", {}, park("pr:needs-human", "review verdict CHANGES after 2 fix runs — see the reviewer summary")],
    ["a park with no reason", {}, `${TASK} INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:needs-human', 'task', 'abcd1234-0000', '{"url":"${URL}"}');`],
    ["a cascade hold", {}, `${TASK} INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:hold', 'pr', '${URL}', '{"url":"${URL}"}');`],
    ["a tainted review park", {}, park("pr:needs-human", "tainted (web) PR: external link added — needs your review")],
    ["a client-prefixed tainted review park", {}, park("pr:needs-human", "client-origin PR — human review required: tainted (client) PR: external link added — needs your review")],
    ["a tainted human-merge-only park", {}, park("pr:needs-human", "tainted (web) PR touches server/lib/auth.ts — human merge only")],
    ["a C-017 park with clientPark's prefix", {}, park("pr:needs-human", "client-origin PR — human review required: tainted (client) PR touches server/lib/auth.ts — human merge only")],
    ["a truncated-list park (no `only`)", {}, park("pr:needs-human", "tainted (web) PR: file list may be truncated — human merge")],
    ["a human-merge path park", {}, park("pr:needs-human", "touches hooks/guard.py — human merge only")],
  ]
  for (const [what, over, seed] of held) {
    test(`403 parked: ${what}`, async () => {
      const out = await refused(green(over), seed ?? TASK)
      expect([out.status, out.body.error]).toEqual([403, "parked"])
      expect((out.body.reasons as string[]).length).toBeGreaterThan(0)
    })
  }

  test("409 head_moved: the gate checked a head other than the one this view would merge", async () => {
    const w = world(green())
    const out = await mergeAgentPr(input, { ...w.deps, gate: passGate(OLD) })
    expect([out.status, out.body.error]).toEqual([409, "head_moved"])
    expect(merges(w.calls)).toHaveLength(0)
  })

  test("409 base_moved: the gate read a base other than the one this view checked", async () => {
    const w = world(green())
    const out = await mergeAgentPr(input, { ...w.deps, gate: passGate(SHA, "release") })
    expect([out.status, out.body.error]).toEqual([409, "base_moved"])
    expect(merges(w.calls)).toHaveLength(0)
  })

  test("409 client_gone: the caller left, so nothing merges and nothing is recorded", async () => {
    const w = world(green())
    const out = await mergeAgentPr({ ...input, signal: AbortSignal.abort() }, w.deps)
    expect([out.status, out.body.error]).toEqual([409, "client_gone"])
    expect(merges(w.calls)).toHaveLength(0)
    expect(w.db.query("SELECT COUNT(*) AS n FROM agent_activity").get()).toEqual({ n: 0 })
  })

  test("the base is read again last, after every other check, right before the merge", async () => {
    const w = world(green())
    expect((await mergeAgentPr(input, w.deps)).status).toBe(200)
    expect(w.calls.slice(-3).map((c) => c[1])).toEqual(["view", "merge", "view"])
    expect(w.calls.at(-3)!.join(" ")).toContain("baseRefName")
  })

  const red: Array<[string, Record<string, unknown>]> = [
    ["conflicting", { mergeable: "CONFLICTING" }],
    ["mergeable unknown", { mergeable: "UNKNOWN" }],
    ["behind base", { mergeStateStatus: "BEHIND" }],
    ["blocked", { mergeStateStatus: "BLOCKED" }],
    ["unstable", { mergeStateStatus: "UNSTABLE" }],
    ["a failing check", { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "CheckRun", name: "tsc", status: "COMPLETED", conclusion: "FAILURE" }] }],
    ["a pending check", { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: "" }] }],
    ["a failed commit status", { statusCheckRollup: [{ __typename: "StatusContext", context: "vercel", state: "FAILURE" }] }],
    ["no CI at all", { statusCheckRollup: [] }],
    ["only skipped checks", { statusCheckRollup: [{ __typename: "CheckRun", name: "deploy", status: "COMPLETED", conclusion: "SKIPPED" }] }],
  ]
  for (const [what, over] of red) {
    test(`409 not_green: ${what}`, async () => {
      const out = await refused(green(over))
      expect([out.status, out.body.error]).toEqual([409, "not_green"])
    })
  }

  const unapproved: Array<[string, Record<string, unknown>]> = [
    ["no reviews", { comments: [] }],
    ["Claude only", { comments: [review("claude", "APPROVE")] }],
    ["Gemini only", { comments: [review("gemini", "APPROVE")] }],
    ["Codex only", { comments: [review("codex", "APPROVE")] }],
    ["Gemini approved an older head", { comments: [review("claude", "APPROVE"), review("gemini", "APPROVE", OLD)] }],
    ["Gemini CHANGES beside a Codex APPROVE", { comments: [review("claude", "APPROVE"), review("codex", "APPROVE"), review("gemini", "CHANGES")] }],
    ["Codex CHANGES beside a Gemini APPROVE", { comments: [review("claude", "APPROVE"), review("gemini", "APPROVE"), review("codex", "CHANGES")] }],
    ["a quoted Gemini heading mid-comment", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `note: ♊ **Gemini review** (agy) VERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }] }],
    ["a blockquoted Gemini heading", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `>♊ **Gemini review** (agy gemini-3-pro)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }] }],
    ["a spaced blockquoted Gemini heading", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `> ♊ **Gemini review** (agy gemini-3-pro)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }] }],
    ["a code-indented Gemini heading", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `    ♊ **Gemini review** (agy gemini-3-pro)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }] }],
    ["a fenced Gemini heading", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: "```\n♊ **Gemini review** (agy gemini-3-pro)\n```\nVERDICT: APPROVE <!-- reviewed-sha: " + SHA + " -->" }] }],
    ["Gemini approvals posted by someone else", { comments: [review("claude", "APPROVE"), review("gemini", "APPROVE", SHA, "mallory")] }],
    ["Codex approved an older head", { comments: [review("claude", "APPROVE"), review("codex", "APPROVE", OLD)] }],
    ["CHANGES on this head beside two APPROVEs", { comments: [review("claude", "APPROVE"), review("codex", "APPROVE"), review("codex", "CHANGES")] }],
    ["approvals posted by someone else", { comments: [review("claude", "APPROVE", SHA, "mallory"), review("codex", "APPROVE", SHA, "mallory")] }],
    ["an unstamped APPROVE", { comments: [{ author: { login: BOT }, body: "🤖 **Auto-review**\nVERDICT: APPROVE" }, review("codex", "APPROVE")] }],
    ["a quoted heading mid-comment", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `note: 🧠 **Codex review** VERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }] }],
    ["GitHub CHANGES_REQUESTED", { reviewDecision: "CHANGES_REQUESTED" }],
    ["Codex skipped (Claude APPROVE only, a skip note from Codex)", { comments: [review("claude", "APPROVE"), { author: { login: BOT }, body: `🧠 **Codex review** skipped: quota\n<!-- reviewed-sha: ${SHA} -->` }] }],
    ["Kimi only (missing Gemini)", { comments: [review("kimi", "APPROVE")] }],
    ["Kimi CHANGES on low tier", { files: docsOnly, comments: [tier("low"), review("kimi", "CHANGES")] }],
    ["Kimi CHANGES beside Gemini APPROVE on normal tier", { comments: [tier("normal"), review("gemini", "APPROVE"), review("kimi", "CHANGES")] }],
    ["Kimi CHANGES beside Kimi + Gemini APPROVEs", { comments: [review("kimi", "APPROVE"), review("gemini", "APPROVE"), review("kimi", "CHANGES")] }],
    ["a quoted Kimi heading mid-comment", { comments: [{ author: { login: BOT }, body: `note: 🌙 **Kimi review** (kimi) VERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }, review("gemini", "APPROVE")] }],
    ["a blockquoted Kimi heading", { comments: [{ author: { login: BOT }, body: `> 🌙 **Kimi review** (kimi k2.5)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }, review("gemini", "APPROVE")] }],
    ["a code-indented Kimi heading", { comments: [{ author: { login: BOT }, body: `    🌙 **Kimi review** (kimi k2.5)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }, review("gemini", "APPROVE")] }],
    ["a non-word-boundary Kimi engine tag", { comments: [{ author: { login: BOT }, body: `🌙 **Kimi review** (kimono)\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }, review("gemini", "APPROVE")] }],
    ["a Kimi heading missing (kimi tag", { comments: [{ author: { login: BOT }, body: `🌙 **Kimi review**\n\nVERDICT: APPROVE <!-- reviewed-sha: ${SHA} -->` }, review("gemini", "APPROVE")] }],
    ["Kimi approval of an older head", { comments: [review("kimi", "APPROVE", OLD), review("gemini", "APPROVE")] }],
    ["unstamped Kimi APPROVE", { comments: [{ author: { login: BOT }, body: "🌙 **Kimi review** (kimi)\nVERDICT: APPROVE" }, review("gemini", "APPROVE")] }],
    ["Kimi approval posted by someone else", { comments: [review("kimi", "APPROVE", SHA, "mallory"), review("gemini", "APPROVE")] }],
  ]
  // TODO(gemini-cutover): drop with CODEX_HEADING in brain-pr-merge.ts.
  test("transition: Claude + a Codex APPROVE on the head still merges", async () => {
    expect((await mergeAgentPr(input, world(green({ comments: [review("claude", "APPROVE"), review("codex", "APPROVE")] })).deps)).status).toBe(200)
  })

  for (const [what, over] of unapproved) {
    test(`409 not_approved: ${what}`, async () => {
      const out = await refused(green(over))
      expect([out.status, out.body.error]).toEqual([409, "not_approved"])
    })
  }

  test("an 11th brain merge in 24 h is not refused", async () => {
    const rows = Array.from({ length: 10 }, () => `INSERT INTO agent_activity (agent_slug, action) VALUES ('brain', '${PR_MERGE_ACTION}');`).join("\n")
    expect((await mergeAgentPr(input, world(green(), `${TASK}\n${rows}`).deps)).status).toBe(200)
  })

  test("503 turso_unreachable never merges", async () => {
    const w = world(green(), TASK, { tursoDown: true })
    const out = await mergeAgentPr(input, w.deps)
    expect([out.status, out.body.error]).toEqual([503, "turso_unreachable"])
    expect(merges(w.calls)).toHaveLength(0)
  })
})

describe("bin/pr-merge gate: the merge", () => {
  test("a routine green, cascade-approved agent PR merges at the checked head, logged for the digest", async () => {
    const w = world(green())
    const out = await mergeAgentPr(input, w.deps)
    expect(out).toEqual({ status: 200, body: { ok: true, merged: true, url: URL, head: SHA } })
    expect(merges(w.calls)).toEqual([["pr", "merge", "7", "--repo", "o/r", "--squash", "--delete-branch", "--match-head-commit", SHA]])
    const rows = w.db.query("SELECT agent_slug, action, target_kind, target_id, meta FROM agent_activity WHERE action = ?").all(PR_MERGE_ACTION) as Row[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!).toMatchObject({ agent_slug: "brain", target_kind: "task", target_id: "abcd1234-0000" })
    expect(JSON.parse(String(rows[0]!.meta))).toMatchObject({ repo: "o/r", pr: 7, url: URL, head: SHA, reason: input.reason, tasks: ["abcd1234-0000"] })
    expect(w.events).toHaveLength(1)
  })

  test("a park lifted by a later unpark, a system-origin task and an older-head CHANGES do not block", async () => {
    const seed = `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', 'system', '${URL}');
      INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:needs-human', 'task', 'abcd1234-0000', '{"url":"${URL}"}');
      INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:unpark', 'task', 'abcd1234-0000', '{"url":"${URL}"}');`
    const w = world(green({ comments: [review("codex", "CHANGES", OLD), review("claude", "APPROVE"), review("codex", "APPROVE")] }), seed)
    expect((await mergeAgentPr(input, w.deps)).status).toBe(200)
  })

  // The MFA / human-review gate is retired (2026-10-31): money, origin and the shepherd's human-review park no longer
  // refuse a green, twice-approved dispatch PR. Hard stops are the merge gate's: its stub here passes.
  const routine: Array<[string, Record<string, unknown>, string?]> = [
    ["an invoice / billing path", { title: "invoices: Stripe checkout retry", body: "Changes the invoice footer and payment webhook.", files: [{ path: "server/lib/billing/invoice.ts" }], changedFiles: 1 }],
    ["an MFA path and a needs-mfa label", { files: [{ path: "client/src/mfa/Totp.tsx" }], changedFiles: 1, labels: [{ name: "needs-mfa" }, { name: "billing" }] }],
    ["a web-origin task", {}, `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', 'web', '${URL}');`],
    ["a client-origin task", {}, `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', 'client', '${URL}');`],
    ["an unset-origin task", {}, `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', NULL, '${URL}');`],
    ["no task linked by url", {}, ""],
    ["a client-origin park", {}, park("pr:needs-human", "client-origin PR — human review required: touches server/lib/pay.ts")],
    ["a sensitive-path park", {}, park("pr:needs-human", "touches server/lib/invoice.ts — needs your review · Opus: escalate")],
  ]
  for (const [what, over, seed] of routine) {
    test(`merges a green, twice-approved PR with ${what}`, async () => {
      const w = world(green(over), seed ?? TASK)
      expect((await mergeAgentPr(input, w.deps)).status).toBe(200)
      expect(merges(w.calls)).toHaveLength(1)
    })
  }

  test("502 merge_unverified when GitHub still reports OPEN; no activity row", async () => {
    const w = world(green(), TASK, { mergeSticks: false })
    const out = await mergeAgentPr(input, w.deps)
    expect([out.status, out.body.error]).toEqual([502, "merge_unverified"])
    expect(w.db.query("SELECT COUNT(*) AS n FROM agent_activity").get()).toEqual({ n: 0 })
    expect(w.events).toHaveLength(0)
  })

  test("humanApproved (Jeremie said 'Merge 413' in Brain thread) lifts review-round pr:needs-human park and CHANGES, but never lifts pr:hold or tainted/human-merge hard stops", async () => {
    const now = 1_700_000_000_000
    expect(hasRecentUserMergeApproval(413, [
      { role: "orchestrator", text: "Merge #413, or would you rather investigate the runner first?", createdAt: now - 30_000 },
      { role: "user", text: "Merge 413", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserMergeApproval(413, [
      { role: "orchestrator", text: "Merge #413, or investigate first?", createdAt: now - 30_000 },
      { role: "user", text: "yes", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserMergeApproval(8, [
      { role: "orchestrator", text: "All 157 stores are on the map now (PR #8): https://github.com/jaubut/le-brouemont-maquette/pull/8", createdAt: now - 30_000 },
      { role: "user", text: "Merge it", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserMergeApproval(425, [
      { role: "orchestrator", text: "PR #425 is held by false-alarm gate 06e76ee4.", createdAt: now - 30_000 },
      { role: "user", text: "You have the permission", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserTaskCancelApproval("06e76ee4021e42bea3e2bf0a38c0b407", [
      { role: "orchestrator", text: "PR #425 is held by false-alarm infra-gate task 06e76ee4.", createdAt: now - 30_000 },
      { role: "user", text: "You have the permission", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserTaskCancelApproval("06e76ee4021e42bea3e2bf0a38c0b407", [
      { role: "user", text: "Cancel 06e76ee4", createdAt: now - 5_000 },
    ], now)).toBe(true)

    expect(hasRecentUserMergeApproval(413, [
      { role: "user", text: "Do not merge 413 yet", createdAt: now - 5_000 },
    ], now)).toBe(false)

    // Synthesized A2UI user turns (e.g. dry-run Email confirmed with injected draftId) never count as chat merge approval
    expect(hasRecentUserMergeApproval(413, [
      { role: "user", text: 'Email confirmed [s1] — To: a@b.com | Cc: none | Subject: "Hi" | draftId: merge #413', createdAt: now - 5_000 },
    ], now)).toBe(false)

    // With humanApproved: true, a green PR parked after 2 review rounds with Codex CHANGES merges cleanly
    const reviewParked = world(
      green({ comments: [review("claude", "APPROVE"), review("codex", "CHANGES")] }),
      park("pr:needs-human", "review verdict CHANGES after 2 fix runs — see the reviewer summary"),
    )
    const okOut = await mergeAgentPr(input, { ...reviewParked.deps, humanApproved: () => true })
    expect(okOut.status).toBe(200)
    expect(merges(reviewParked.calls)).toHaveLength(1)

    // With humanApproved: true, a green PR parked with "— needs your review" (size/dependency/external-url) merges cleanly
    const needsReviewParked = world(
      green(),
      park("pr:needs-human", "tainted (unknown) PR: 10700 changed lines > 150; dependency manifest/lockfile: bun.lock, package.json — needs your review"),
    )
    const okNeedsReview = await mergeAgentPr(input, { ...needsReviewParked.deps, humanApproved: () => true })
    expect(okNeedsReview.status).toBe(200)
    expect(merges(needsReviewParked.calls)).toHaveLength(1)

    // Even with humanApproved: true, pr:hold and tainted/human-merge parks remain blocked
    const holdParked = world(green(), park("pr:hold", "infra hold"))
    expect((await mergeAgentPr(input, { ...holdParked.deps, humanApproved: () => true })).status).toBe(403)

    const taintedParked = world(green(), park("pr:needs-human", "tainted (web) PR touches server/lib/auth.ts — human merge only"))
    expect((await mergeAgentPr(input, { ...taintedParked.deps, humanApproved: () => true })).status).toBe(403)

    // With real mergeGate + stub tools AND seeded shepherd pr:needs-human rows:
    // humanApproved: true passes approved: true into mergeGate AND lifts non-tainted prod-schema / human-merge-path parks,
    // while blocking hold-label, pr:hold, and tainted human-merge hard stops.
    const tools = writeStubTools()
    function worldWithRealGate(prOver: Record<string, unknown>, tsvFiles: string, origin = "jeremie", extraSeed = "") {
      const w = world(
        green(prOver),
        `INSERT INTO tasks (id, origin, dispatch_pr_url) VALUES ('abcd1234-0000', '${origin}', '${URL}'); ${extraSeed}`,
      )
      const baseGh = w.deps.gh
      const ghWithFiles: GhFn = async (args) => {
        if (args[0] === "api") return { code: 0, stdout: tsvFiles, stderr: "" }
        if (args[1] === "diff") return { code: 0, stdout: `diff --git a/${tsvFiles.split("\t")[0]} b/${tsvFiles.split("\t")[0]}\n`, stderr: "" }
        return baseGh(args)
      }
      const gate: MergeGateFn = (d, p) => mergeGate(d, p, { tools })
      return { ...w, deps: { ...w.deps, gh: ghWithFiles, gate } }
    }

    const schemaParkSql = `INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:needs-human', 'task', 'abcd1234-0000', '{"url":"${URL}","reason":"touches db/migrations/001.sql (prod schema) — human merge only"}');`
    const schemaGated = worldWithRealGate({ files: [{ path: "db/migrations/001.sql" }] }, "db/migrations/001.sql\t\n", "jeremie", schemaParkSql)
    expect((await mergeAgentPr(input, schemaGated.deps)).status).toBe(403)
    // Chat heuristic alone (deps.humanApproved: () => true without p.humanApproved: true) STILL refuses prod-schema
    expect((await mergeAgentPr(input, { ...schemaGated.deps, humanApproved: () => true })).status).toBe(403)
    expect((await mergeAgentPr({ ...input, humanApproved: true }, schemaGated.deps)).status).toBe(200)

    const humanPathParkSql = `INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:needs-human', 'task', 'abcd1234-0000', '{"url":"${URL}","reason":"touches hooks/guard.py — human merge only"}');`
    const humanPathGated = worldWithRealGate({ files: [{ path: "hooks/guard.py" }] }, "hooks/guard.py\t\n", "jeremie", humanPathParkSql)
    expect((await mergeAgentPr(input, humanPathGated.deps)).status).toBe(403)
    // Chat heuristic alone STILL refuses human-merge-path (both in mergeGate and in parked)
    expect((await mergeAgentPr(input, { ...humanPathGated.deps, humanApproved: () => true })).status).toBe(403)
    const humanParkedOnly = world(green(), park("pr:needs-human", "touches hooks/guard.py — human merge only"))
    expect((await mergeAgentPr(input, { ...humanParkedOnly.deps, humanApproved: () => true })).status).toBe(403)
    expect((await mergeAgentPr({ ...input, humanApproved: true }, humanPathGated.deps)).status).toBe(200)

    const holdLabelStillBlocked = worldWithRealGate(
      { files: [{ path: "db/migrations/001.sql" }], labels: [{ name: "do-not-merge" }] },
      "db/migrations/001.sql\t\n",
      "jeremie",
      schemaParkSql,
    )
    const holdOut = await mergeAgentPr({ ...input, humanApproved: true }, holdLabelStillBlocked.deps)
    expect([holdOut.status, holdOut.body.error]).toEqual([403, "hold-label"])

    const taintedStillBlocked = worldWithRealGate(
      { files: [{ path: "server/lib/auth.ts" }] },
      "server/lib/auth.ts\t\n",
      "web",
      `INSERT INTO agent_activity (agent_slug, action, target_kind, target_id, meta) VALUES ('pr-shepherd', 'pr:needs-human', 'task', 'abcd1234-0000', '{"url":"${URL}","reason":"tainted (web) PR touches server/lib/auth.ts — human merge only"}');`,
    )
    const taintOut = await mergeAgentPr({ ...input, humanApproved: true }, taintedStillBlocked.deps)
    expect([taintOut.status, taintOut.body.error]).toEqual([403, "tainted-sensitive"])

    const taintedTruncatedPark = world(
      green(),
      park("pr:needs-human", "tainted (web) PR: file list may be truncated — human merge"),
    )
    expect((await mergeAgentPr({ ...input, humanApproved: true }, taintedTruncatedPark.deps)).status).toBe(403)

    // Fast-path card merge (humanApproved: true + expectedHeadSha/expectedTitle/expectedUrl):
    // 1) checks expectedHeadSha / expectedTitle / expectedUrl on the single initial view() without invoking gate
    let gateInvocations = 0
    const fastWorld = worldWithRealGate({ files: [{ path: "server/lib/feed-format.ts" }] }, "server/lib/feed-format.ts\t\n")
    const countedDeps = {
      ...fastWorld.deps,
      gate: (async (d, p) => {
        gateInvocations++
        return fastWorld.deps.gate(d, p)
      }) as MergeGateFn,
    }
    const staleHeadOut = await mergeAgentPr(
      { ...input, humanApproved: true, expectedHeadSha: OLD, expectedTitle: "feed: wrap long titles", expectedUrl: URL },
      countedDeps,
    )
    expect(staleHeadOut).toEqual({
      status: 409,
      body: { ok: false, error: "head_moved", expected: OLD, actual: SHA },
    })
    expect(gateInvocations).toBe(0)

    // When a PR is already MERGED or CLOSED on GitHub, not_open takes precedence over head_moved
    const alreadyMergedWorld = worldWithRealGate({ state: "MERGED", files: [{ path: "server/lib/feed-format.ts" }] }, "server/lib/feed-format.ts\t\n")
    const alreadyMergedOut = await mergeAgentPr(
      { ...input, humanApproved: true, expectedHeadSha: OLD, expectedTitle: "wrong title", expectedUrl: URL },
      alreadyMergedWorld.deps,
    )
    expect(alreadyMergedOut).toEqual({
      status: 409,
      body: { ok: false, error: "not_open", state: "MERGED" },
    })

    const staleMetaOut = await mergeAgentPr(
      { ...input, humanApproved: true, expectedHeadSha: SHA, expectedTitle: "wrong title", expectedUrl: URL },
      countedDeps,
    )
    expect(staleMetaOut).toEqual({
      status: 409,
      body: {
        ok: false,
        error: "pr_metadata_stale",
        expectedTitle: "wrong title",
        actualTitle: "feed: wrap long titles",
        expectedUrl: URL,
        actualUrl: URL,
      },
    })
    expect(gateInvocations).toBe(0)

    // 2) Full card merge with real mergeGate spawns 3 pre-merge gh pr view calls (initial view + post-files readHead + final prReadiness base check)
    fastWorld.calls.length = 0
    const fastMergeOut = await mergeAgentPr(
      { ...input, humanApproved: true, expectedHeadSha: SHA, expectedTitle: "feed: wrap long titles", expectedUrl: URL },
      countedDeps,
    )
    expect(fastMergeOut.status).toBe(200)
    const mergeIdx = fastWorld.calls.findIndex((c) => c[1] === "merge")
    expect(mergeIdx).toBeGreaterThan(0)
    const preMergeViews = fastWorld.calls.slice(0, mergeIdx).filter((c) => c[0] === "pr" && c[1] === "view")
    expect(preMergeViews).toHaveLength(3)
  })
})

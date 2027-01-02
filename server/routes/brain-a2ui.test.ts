import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { type A2UICreateSurfaceMessage, createSurfaceTurn, getJsonPointer, getSurfaceDataModel } from "../lib/a2ui"
import { getAuthToken } from "../lib/auth"
import { classifyBrainEvent } from "../lib/brain-event-triage"
import { type OutboundPayload, type OutboundSender, type OutboundStore, createOutboundStore, parseMessageId } from "../lib/outbound"
import type { Session } from "../lib/sessions"
import type { GhFn } from "../lib/triage-pr"
import type { ExecFn } from "../lib/tls-sqld"
import { recordPeer } from "../lib/vault-guard"
import type { BrainWiring } from "../wiring/brain"
import { closeDeadPr } from "../wiring/brain-pr-close"
import type { BrainRouteDeps } from "./brain"

process.env.COMPANION_DB_PATH ??= join(mkdtempSync(join(tmpdir(), "cc-brain-a2ui-")), "test.db")
process.env.COMPANION_AUTH_TOKEN = process.env.COMPANION_AUTH_TOKEN || "brain-a2ui-test-token-0123456789"

let routeMod: typeof import("./brain")
let chat: typeof import("../lib/orchestrator-chat")
let sqlite: typeof import("../lib/orchestrator-db")["db"]

const BRAIN_SESSION = {
  key: "headless:brain",
  agent: "claude",
  label: "brain",
  title: "",
  sidConfirmed: true,
  agentStatus: "",
  waitingFor: "",
  cwd: "/srv/brain",
  sessionId: "sid-brain",
  termProgram: "",
  tty: "",
  iTermSessionId: "",
  tmuxPane: "",
  herdrPane: "headless:brain",
  taskId: "brain",
  waitingSince: 0,
  waitingKind: "",
  waitingRef: "",
  waitingReasons: [],
  pid: "5150",
  firstSeenAt: 0,
  lastSeenAt: 0,
} as unknown as Session

const sessions: Session[] = [BRAIN_SESSION]
const AUTH = { "x-companion-task-id": "brain", "x-companion-pid": "5150" }

beforeAll(async () => {
  routeMod = await import("./brain")
  chat = await import("../lib/orchestrator-chat")
  sqlite = (await import("../lib/orchestrator-db")).db
  const channels = await import("../lib/orchestrator-channels")
  channels.ensureChannel("brain", "Brain")
})

beforeEach(() => {
  // Wipe our turns between tests, but keep the preload's legacy 'main'→'general'
  // fixture row (id 't1') — orchestrator-chat.test.ts asserts it survives.
  sqlite.exec("DELETE FROM orchestrator_turns WHERE id <> 't1'")
})

function makeHarness(overrides: {
  gh?: GhFn
  exec?: ExecFn
  prMerge?: BrainRouteDeps["prMerge"]
  prClose?: BrainRouteDeps["prClose"]
  deploy?: BrainRouteDeps["deploy"]
  outbound?: OutboundStore | (() => OutboundStore) | null
  emailSender?: OutboundSender
  enabled?: () => boolean
} = {}) {
  const broadcasts: Record<string, unknown>[] = []
  const emittedTurns: unknown[] = []
  const enqueuedTurns: Array<{ id: string; text: string; role: string }> = []

  const fakeWiring = {
    status: () => ({ state: "up", sessionKey: BRAIN_SESSION.key, since: 0, restarts: 0, host: "test", activity: null }),
    enqueue: (t: { id: string; text: string; role: string }) => {
      enqueuedTurns.push(t)
    },
  } as unknown as BrainWiring

  const handler = routeMod.createBrainRoute({
    wiring: fakeWiring,
    sessions: () => sessions,
    enabled: overrides.enabled ?? (() => true),
    gh: overrides.gh,
    exec: overrides.exec,
    prMerge: overrides.prMerge,
    prClose: overrides.prClose,
    deploy: overrides.deploy,
    outbound: "outbound" in overrides ? overrides.outbound : null,
    emailSender: overrides.emailSender,
    a2uiEngine: {
      broadcast: (f) => broadcasts.push(f),
      emitTurn: (t) => emittedTurns.push(t),
    },
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    opts: { peer?: string; headers?: Record<string, string> } = {},
  ) {
    const req = new Request(`http://localhost:4245${path}`, {
      method,
      headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    recordPeer(req, opts.peer ?? "127.0.0.1")
    const res = (await handler(req, new URL(req.url)))!
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text) as Record<string, unknown>
    } catch {
      /* 401 text */
    }
    return { status: res.status, json, headers: res.headers }
  }

  return { call, broadcasts, emittedTurns, enqueuedTurns }
}

describe("POST /hooks/brain/ui — auth & macro expansion", () => {
  test("enforces loopback + X-Companion-Task-Id: brain + brain session pid", async () => {
    const { call } = makeHarness()
    const payload = { macro: "email", to: "a@b.com", subject: "S", body: "B" }
    expect((await call("POST", "/hooks/brain/ui", payload, { peer: "100.64.0.9", headers: AUTH })).status).toBe(403)
    expect((await call("POST", "/hooks/brain/ui", payload, { headers: { ...AUTH, "x-forwarded-for": "100.64.0.9" } })).status).toBe(403)
    expect((await call("POST", "/hooks/brain/ui", payload, { headers: { ...AUTH, "x-companion-pid": "9999" } })).status).toBe(403)
    expect((await call("POST", "/hooks/brain/ui", payload, { headers: { "x-companion-pid": "5150" } })).status).toBe(403)
    expect((await call("GET", "/hooks/brain/ui", undefined, { headers: AUTH })).status).toBe(405)
    const disabled = makeHarness({ enabled: () => false })
    expect((await disabled.call("POST", "/hooks/brain/ui", payload, { headers: AUTH })).status).toBe(404)
  })

  test("macro: patch updates persisted TurnCard in-place and broadcasts live type:a2ui frame", async () => {
    const { call, broadcasts } = makeHarness()
    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        surfaceId: "email-patch-01",
        to: "jeremie@example.com",
        cc: "a@example.com,b@example.com",
        subject: "Invoice",
        body: "Review attached.",
      },
      { headers: AUTH },
    )
    expect(created.status).toBe(200)

    const patched = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "patch",
        surfaceId: "email-patch-01",
        path: "/email/state",
        value: "sent",
      },
      { headers: AUTH },
    )
    expect(patched.status).toBe(200)
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toMatchObject({
      type: "a2ui",
      threadId: "brain",
      surfaceId: "email-patch-01",
      messages: [{ version: "1.0", updateDataModel: { surfaceId: "email-patch-01", path: "/email/state", value: "sent" } }],
    })
    const turn = chat.findA2UITurn("email-patch-01")!
    expect(getJsonPointer(getSurfaceDataModel(turn.card!), "/email/state")).toBe("sent")
  })

  test("macro: custom validates against BasicCatalog schema, rejects HTML/unknown components, and fails atomically on bad trailing pointer", async () => {
    const { call } = makeHarness()
    const badHtml = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: {
          version: "1.0",
          createSurface: {
            surfaceId: "custom-1",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Text", text: "<script>alert(1)</script>" }],
            dataModel: {},
          },
        },
      },
      { headers: AUTH },
    )
    expect(badHtml.status).toBe(400)
    expect(badHtml.json.error).toBe("html_not_allowed")

    const badComp = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: {
          version: "1.0",
          createSurface: {
            surfaceId: "custom-1",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Iframe" }],
            dataModel: {},
          },
        },
      },
      { headers: AUTH },
    )
    expect(badComp.status).toBe(400)
    expect(String(badComp.json.error)).toContain("unregistered_component")

    // Atomic batch: trailing updateDataModel with invalid array index fails before persisting a turn
    const badBatch = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "custom-atomic-fail",
              catalogId: "basic_catalog_1_0",
              components: [{ id: "root", component: "Text", text: "Hi" }],
              dataModel: { items: ["a"] },
            },
          },
          {
            version: "1.0",
            updateDataModel: {
              surfaceId: "custom-atomic-fail",
              path: "/items/99",
              value: "out-of-bounds",
            },
          },
        ],
      },
      { headers: AUTH },
    )
    expect(badBatch.status).toBe(400)
    expect(badBatch.json.error).toBe("invalid_json_pointer_target")
    expect(chat.findA2UITurn("custom-atomic-fail")).toBeNull()

    const valid = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        text: "Custom status surface",
        json: {
          version: "1.0",
          createSurface: {
            surfaceId: "custom-ok",
            catalogId: "basic_catalog_1_0",
            components: [
              { id: "root", component: "Card", children: ["t1"] },
              { id: "t1", component: "Text", text: "All systems operational" },
            ],
            dataModel: { ok: true },
          },
        },
      },
      { headers: AUTH },
    )
    expect(valid.status).toBe(200)
    expect(chat.findA2UITurn("custom-ok")?.text).toBe("Custom status surface")
  })

  test("macro: pr gates card creation on OPEN, non-draft, green CI, MERGEABLE/CLEAN, and current-head ledger approval", async () => {
    const prUrl = "https://github.com/jaubut/claude-companion/pull/599"
    const headSha = "abcd9999ef001111"
    let prState = "OPEN"
    let isDraft = false
    let mergeable = "MERGEABLE"
    let mergeStateStatus = "CLEAN"
    let checkStatus = "COMPLETED"
    let checkConclusion = "SUCCESS"
    let verdict: string | null = null
    let tapApproved = false

    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: prState,
        isDraft,
        headRefName: "dispatch/gate-599",
        headRefOid: headSha,
        baseRefName: "main",
        mergeable,
        mergeStateStatus,
        url: prUrl,
        title: "feat(a2ui): gate pr card",
        labels: [],
        statusCheckRollup: [{ status: checkStatus, conclusion: checkConclusion, name: "ci" }],
      }),
    })
    const exec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge")
        ? tapApproved
          ? [{ id: 2, action: "pr:approved-merge", meta: JSON.stringify({ url: prUrl, approvedHeadSha: headSha, approvedAt: new Date().toISOString() }), ts: new Date().toISOString() } as never]
          : []
        : verdict
          ? [{ id: 1, action: "pr:review", meta: JSON.stringify({ url: prUrl, sha: headSha, verdict, summary: "blocking issue" }), ts: "2026-12-10 10:00:00" } as never]
          : [],
      affected: 0,
    })

    const { call, emittedTurns } = makeHarness({ gh, exec })
    const postPr = () => call("POST", "/hooks/brain/ui", { macro: "pr", repo: "jaubut/claude-companion", pr: 599 }, { headers: AUTH })

    // Draft -> 409 draft
    isDraft = true
    const draftRes = await postPr()
    expect(draftRes.status).toBe(409)
    expect(draftRes.json).toMatchObject({ ok: false, error: "draft", reasons: ["PR is a draft"] })
    isDraft = false

    // CI pending -> 409 not_green
    checkStatus = "IN_PROGRESS"
    checkConclusion = ""
    const ciPendingRes = await postPr()
    expect(ciPendingRes.status).toBe(409)
    expect(ciPendingRes.json.error).toBe("not_green")
    expect(ciPendingRes.json.reasons).toContain("check ci: IN_PROGRESS")
    checkStatus = "COMPLETED"
    checkConclusion = "SUCCESS"

    // Not MERGEABLE / CLEAN -> 409 not_green
    mergeable = "CONFLICTING"
    mergeStateStatus = "BEHIND"
    const dirtyRes = await postPr()
    expect(dirtyRes.status).toBe(409)
    expect(dirtyRes.json.error).toBe("not_green")
    expect(dirtyRes.json.reasons).toEqual(expect.arrayContaining(["mergeable CONFLICTING", "mergeStateStatus BEHIND"]))
    mergeable = "MERGEABLE"
    mergeStateStatus = "CLEAN"

    // Missing review -> 409 not_approved
    const pendingRevRes = await postPr()
    expect(pendingRevRes.status).toBe(409)
    expect(pendingRevRes.json.error).toBe("not_approved")
    expect(pendingRevRes.json.head).toBe(headSha)
    expect(String((pendingRevRes.json.reasons as string[])[0])).toContain("no ledger APPROVE")

    // CHANGES on current head (even with live pr:approved-merge) -> 409 not_approved
    tapApproved = true
    verdict = "CHANGES"
    const changesRes = await postPr()
    expect(changesRes.status).toBe(409)
    expect(changesRes.json.error).toBe("not_approved")
    expect(String((changesRes.json.reasons as string[])[0])).toContain("CHANGES")
    expect(emittedTurns).toHaveLength(0)
    expect(chat.findA2UITurn("pr-jaubut-claude-companion-599")).toBeNull()

    // Current-head APPROVE -> 200 OK and card persisted with merge_btn enabled
    tapApproved = false
    verdict = "APPROVE"
    const okRes = await postPr()
    expect(okRes.status).toBe(200)
    expect(okRes.json).toMatchObject({ ok: true, macro: "pr", surfaceId: "pr-jaubut-claude-companion-599" })
    expect(emittedTurns).toHaveLength(1)
    const persisted = chat.findA2UITurn("pr-jaubut-claude-companion-599")!
    const comps = (persisted.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
    expect(comps.find((c) => c.id === "merge_btn")?.disabled).toBeUndefined()

    // Closed PR -> 409 not_open
    prState = "CLOSED"
    const closedRes = await postPr()
    expect(closedRes.status).toBe(409)
    expect(closedRes.json).toMatchObject({ ok: false, error: "not_open", state: "CLOSED", reasons: ["PR state is CLOSED"] })
  })
})

describe("POST /api/brain/a2ui/action — bidirectional actions & actionKey idempotency", () => {
  const bearer = { authorization: `Bearer ${getAuthToken()}` }

  test("requires Bearer token", async () => {
    const { call } = makeHarness()
    const res = await call("POST", "/api/brain/a2ui/action", {
      surfaceId: "s1",
      turnId: "t1",
      action: { name: "email.cancel" },
      actionKey: "k1",
    })
    expect(res.status).toBe(401)
  })

  test("pr.refresh, pr.merge (head_moved check, pinned target, AbortSignal), and pr.deploy (not_merged guard + coalescing)", async () => {
    let ciPassed = false
    let currentHead = "abcdef1234567890"
    let mergeCalls = 0
    let deployCalls = 0
    const mergeGate = Promise.withResolvers<void>()

    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: "OPEN",
        isDraft: false,
        headRefName: "dispatch/68be1226",
        headRefOid: currentHead,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
        url: "https://github.com/jaubut/claude-companion/pull/501",
        title: "feat(a2ui): server slice",
        author: { login: "jaubut" },
        labels: [],
        statusCheckRollup: [
          {
            status: ciPassed ? "COMPLETED" : "IN_PROGRESS",
            conclusion: ciPassed ? "SUCCESS" : "",
            name: "ci",
          },
        ],
        files: [],
      }),
    })
    // The card's review state comes from the pr-flow ledger (writer shape: pr-flow.ts roundRow):
    // a current-head APPROVE round appears once CI has passed, never a comment stamp.
    const exec: ExecFn = async (sql) => {
      if (!ciPassed || sql.includes("pr:approved-merge")) return { rows: [], affected: 0 }
      return {
        rows: [
          {
            id: 1,
            action: "pr:flow-round",
            meta: JSON.stringify({ url: "https://github.com/jaubut/claude-companion/pull/501", repo: "claude-companion", pr: 501, head: currentHead, round: 1, verdict: "APPROVE", findings: [] }),
            ts: "2026-12-04 10:00:00",
          } as never,
        ],
        affected: 0,
      }
    }

    const { call, enqueuedTurns } = makeHarness({
      gh,
      exec,
      prMerge: async (p) => {
        expect(p.repo).toBe("jaubut/claude-companion")
        expect(p.pr).toBe(501)
        expect(p.signal).toBeInstanceOf(AbortSignal)
        expect(p.expectedTitle).toBe("feat(a2ui): server slice")
        expect(p.expectedUrl).toBe("https://github.com/jaubut/claude-companion/pull/501")
        if (p.expectedHeadSha !== undefined && p.expectedHeadSha !== currentHead) {
          return {
            status: 409,
            body: { ok: false, error: "head_moved", expected: p.expectedHeadSha, actual: currentHead },
          }
        }
        mergeCalls++
        await mergeGate.promise
        return {
          status: 200,
          body: { ok: true, merged: true, url: "https://github.com/jaubut/claude-companion/pull/501", head: currentHead },
        }
      },
      deploy: async (repo) => {
        deployCalls++
        return { ok: true, repo: repo as "claude-companion", result: "no_restart", from: "111", to: "222", commits: 1 }
      },
    })

    const pr501Surface = "pr-jaubut-claude-companion-501"
    // Refuses card creation while CI / review are still pending
    const premature = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 501,
        deployRepo: "claude-companion",
        surfaceId: pr501Surface,
      },
      { headers: AUTH },
    )
    expect(premature.status).toBe(409)
    expect(premature.json.error).toBe("not_green")
    expect(Array.isArray(premature.json.reasons)).toBe(true)
    expect(chat.findA2UITurn(pr501Surface)).toBeNull()

    ciPassed = true
    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 501,
        deployRepo: "claude-companion",
        surfaceId: pr501Surface,
      },
      { headers: AUTH },
    )
    expect(created.status).toBe(200)
    const turnId = String(created.json.turnId)

    // pr.deploy before merge is rejected with 409 not_merged
    const earlyDeploy = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.deploy", context: { repo: "claude-companion" } },
        actionKey: "early-deploy-key",
      },
      { headers: bearer },
    )
    expect(earlyDeploy.status).toBe(409)
    expect(earlyDeploy.json.error).toBe("not_merged")

    // Head moves before refresh -> pr.merge refuses with 409 head_moved
    currentHead = "fedcba0987654321"
    ciPassed = false
    const staleMerge = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.merge", context: { repo: "evil/other-repo", pr: 999 } },
        actionKey: "stale-merge-key",
      },
      { headers: bearer },
    )
    expect(staleMerge.status).toBe(409)
    expect(staleMerge.json).toEqual({
      ok: false,
      error: "head_moved",
      expected: "abcdef1234567890",
      actual: "fedcba0987654321",
    })
    expect(mergeCalls).toBe(0)

    // Refresh updates card to currentHead + green + approved
    ciPassed = true
    const refreshed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.refresh" },
        actionKey: "refresh-key-1",
      },
      { headers: bearer },
    )
    expect(refreshed.status).toBe(200)
    expect((refreshed.json.pr as { ciState: string; reviewState: string; headSha: string })).toMatchObject({
      ciState: "green",
      reviewState: "approved",
      headSha: "fedcba0987654321",
    })

    // Fire two concurrent pr.merge requests with the same actionKey (also passing spoofed context.repo/pr to verify pinning)
    const p1 = call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.merge", context: { repo: "spoofed/repo", pr: 999 } },
        actionKey: "merge-key-1",
      },
      { headers: bearer },
    )
    const p2 = call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.merge", context: { repo: "spoofed/repo", pr: 999 } },
        actionKey: "merge-key-1",
      },
      { headers: bearer },
    )
    mergeGate.resolve()
    const [m1, m2] = await Promise.all([p1, p2])
    expect(m1.status).toBe(200)
    expect(m2.status).toBe(200)
    expect(m1.json.replay).toBe(false)
    expect(m2.json.replay).toBe(true)
    expect(mergeCalls).toBe(1)

    // Now that PR is merged, pr.deploy succeeds
    const deployed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: pr501Surface,
        turnId,
        action: { name: "pr.deploy", context: { repo: "claude-companion" } },
        actionKey: "deploy-key-1",
      },
      { headers: bearer },
    )
    expect(deployed.status).toBe(200)
    expect(deployCalls).toBe(1)
    expect(enqueuedTurns).toHaveLength(0)
  })

  test("pr.merge revalidates reviewer approval on the card head before calling the merge gate", async () => {
    const headSha = "aaaa5555bbbb6666"
    const prUrl = "https://github.com/jaubut/claude-companion/pull/502"
    let verdict = "APPROVE"
    let approvedMerge = false
    let mergeCalls = 0
    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: "OPEN",
        isDraft: false,
        headRefName: "dispatch/review-revalidation",
        headRefOid: headSha,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        url: prUrl,
        title: "feat(a2ui): review revalidation",
        labels: [],
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
      }),
    })
    const exec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge")
        ? approvedMerge ? [{ id: 2, action: "pr:approved-merge", meta: JSON.stringify({ url: prUrl, approvedHeadSha: headSha, approvedAt: new Date().toISOString() }), ts: new Date().toISOString() } as never] : []
        : verdict ? [{ id: 1, action: "pr:flow-round", meta: JSON.stringify({ url: prUrl, repo: "claude-companion", pr: 502, head: headSha, round: 1, verdict, findings: [] }), ts: "2026-12-09 10:00:00" } as never] : [],
      affected: 0,
    })
    const { call } = makeHarness({
      gh,
      exec,
      prMerge: async () => {
        mergeCalls++
        return { status: 200, body: { ok: true, merged: true, url: prUrl, head: headSha } }
      },
    })
    const created = await call("POST", "/hooks/brain/ui", { macro: "pr", repo: "jaubut/claude-companion", pr: 502 }, { headers: AUTH })
    expect(created.status).toBe(200)
    approvedMerge = true
    verdict = "CHANGES"
    const refreshed = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: "pr-jaubut-claude-companion-502", turnId: String(created.json.turnId), action: { name: "pr.refresh" }, actionKey: "review-revalidation-refresh" },
      { headers: bearer },
    )
    expect(refreshed.status).toBe(200)
    const components = (chat.getTurn(String(created.json.turnId))!.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
    expect(components.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Review required", disabled: true })
    verdict = "APPROVE"
    const restored = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: "pr-jaubut-claude-companion-502", turnId: String(created.json.turnId), action: { name: "pr.refresh" }, actionKey: "review-revalidation-restored" },
      { headers: bearer },
    )
    expect(restored.status).toBe(200)
    const restoredComponents = (chat.getTurn(String(created.json.turnId))!.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
    expect(restoredComponents.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Merge PR", disabled: false })
    verdict = "CHANGES"
    const refused = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: "pr-jaubut-claude-companion-502", turnId: String(created.json.turnId), action: { name: "pr.merge" }, actionKey: "review-revalidation-1" },
      { headers: bearer },
    )
    expect(refused.status).toBe(409)
    expect(refused.json.error).toBe("not_approved")
    expect(mergeCalls).toBe(0)
  })

  test("pr.merge accepts a live pr:approved-merge on the current head without a flow round", async () => {
    const headSha = "cccc5555dddd6666"
    const prUrl = "https://github.com/jaubut/claude-companion/pull/503"
    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: "OPEN",
        isDraft: false,
        headRefName: "dispatch/approved-merge-card",
        headRefOid: headSha,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        url: prUrl,
        title: "feat(a2ui): approved merge card",
        labels: [],
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
      }),
    })
    const exec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge") ? [{ id: 1, action: "pr:approved-merge", meta: JSON.stringify({ url: prUrl, approvedHeadSha: headSha, approvedAt: new Date().toISOString() }), ts: new Date().toISOString() } as never] : [],
      affected: 0,
    })
    let mergeCalls = 0
    const { call } = makeHarness({
      gh,
      exec,
      prMerge: async () => {
        mergeCalls++
        return { status: 200, body: { ok: true, merged: true, url: prUrl, head: headSha } }
      },
    })
    const created = await call("POST", "/hooks/brain/ui", { macro: "pr", repo: "jaubut/claude-companion", pr: 503 }, { headers: AUTH })
    expect(created.status).toBe(200)
    const merged = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: "pr-jaubut-claude-companion-503", turnId: String(created.json.turnId), action: { name: "pr.merge" }, actionKey: "approved-merge-card-1" },
      { headers: bearer },
    )
    expect(merged.status).toBe(200)
    expect(mergeCalls).toBe(1)
  })

  test("pr.merge handles concurrent review-ledger failures without an unhandled rejection", async () => {
    const headSha = "eeee5555ffff6666"
    const prUrl = "https://github.com/jaubut/claude-companion/pull/504"
    let failReads = false
    let mergeCalls = 0
    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: "OPEN",
        isDraft: false,
        headRefName: "dispatch/ledger-outage",
        headRefOid: headSha,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        url: prUrl,
        title: "feat(a2ui): ledger outage",
        labels: [],
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
      }),
    })
    const exec: ExecFn = async (sql) => {
      if (failReads) throw new Error("dashboard unavailable")
      return {
        rows: sql.includes("pr:approved-merge")
          ? []
          : [{
              id: 1,
              action: "pr:flow-round",
              meta: JSON.stringify({ url: prUrl, repo: "claude-companion", pr: 504, head: headSha, round: 1, verdict: "APPROVE", findings: [] }),
              ts: "2026-12-09 10:00:00",
            } as never],
        affected: 0,
      }
    }
    const { call } = makeHarness({
      gh,
      exec,
      prMerge: async () => {
        mergeCalls++
        return { status: 200, body: { ok: true, merged: true, url: prUrl, head: headSha } }
      },
    })
    const created = await call("POST", "/hooks/brain/ui", { macro: "pr", repo: "jaubut/claude-companion", pr: 504 }, { headers: AUTH })
    expect(created.status).toBe(200)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      failReads = true
      const refused = await call(
        "POST",
        "/api/brain/a2ui/action",
        { surfaceId: "pr-jaubut-claude-companion-504", turnId: String(created.json.turnId), action: { name: "pr.merge" }, actionKey: "ledger-outage-1" },
        { headers: bearer },
      )
      await Bun.sleep(10)
      expect(refused.status).toBe(503)
      expect(refused.json.error).toBe("tls_sqld_unreachable")
      expect(mergeCalls).toBe(0)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  test("email.confirm enforces Cc allowlist (including empty cc: []), posts Brain user turn, and guards terminal state", async () => {
    const { call, broadcasts, enqueuedTurns } = makeHarness()

    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        surfaceId: "email-confirm-cc",
        to: "partner@example.com",
        cc: ["alice@example.com", "bob@example.com", "charlie@example.com"],
        subject: "Contract Final",
        body: "Here is the signed agreement.",
        draftId: "draft-999",
        gmailThreadId: "thread-111",
      },
      { headers: AUTH },
    )
    const turnId = String(created.json.turnId)

    const confirmed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-confirm-cc",
        turnId,
        action: {
          name: "email.confirm",
          context: {
            enabledCc: ["alice@example.com", "charlie@example.com", "injected@evil.example"],
          },
        },
        actionKey: "email-confirm-key-1",
      },
      { headers: bearer },
    )
    expect(confirmed.status).toBe(200)
    expect(confirmed.json.enabledCc).toEqual(["alice@example.com", "charlie@example.com"])
    expect(broadcasts).toHaveLength(2)
    expect(enqueuedTurns).toHaveLength(1)
    expect(enqueuedTurns[0]!.text).toContain("Cc: alice@example.com, charlie@example.com")
    expect(enqueuedTurns[0]!.text).not.toContain("injected@evil.example")

    // Attempting email.cancel or another email.confirm with a new actionKey after confirmed -> 409 already_decided
    const cancelAfterConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-confirm-cc",
        turnId,
        action: { name: "email.cancel" },
        actionKey: "new-cancel-key",
      },
      { headers: bearer },
    )
    expect(cancelAfterConfirm.status).toBe(409)
    expect(cancelAfterConfirm.json.error).toBe("already_decided")

    // Empty-CC email card strictly blocks injected context.enabledCc addresses
    const noCcCard = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        surfaceId: "email-no-cc",
        to: "solo@example.com",
        subject: "Private",
        body: "No CC allowed.",
      },
      { headers: AUTH },
    )
    const noCcConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-no-cc",
        turnId: String(noCcCard.json.turnId),
        action: {
          name: "email.confirm",
          context: { enabledCc: ["attacker@evil.example"] },
        },
        actionKey: "no-cc-confirm-1",
      },
      { headers: bearer },
    )
    expect(noCcConfirm.status).toBe(200)
    expect(noCcConfirm.json.enabledCc).toEqual([])
    expect(enqueuedTurns[1]!.text).toContain("Cc: none")
  })

  test("email.confirm resolves { '@path': '/email/enabledCc' } and email.cancel guards terminal state", async () => {
    const { call, enqueuedTurns } = makeHarness()

    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        surfaceId: "email-path-bind",
        to: "team@example.com",
        cc: ["one@example.com", "two@example.com"],
        subject: "Update",
        body: "Weekly update.",
      },
      { headers: AUTH },
    )
    const turnId = String(created.json.turnId)

    await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "patch",
        surfaceId: "email-path-bind",
        path: "/email/enabledCc",
        value: ["two@example.com"],
      },
      { headers: AUTH },
    )

    const confirmed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-path-bind",
        turnId,
        action: {
          name: "email.confirm",
          context: { enabledCc: { "@path": "/email/enabledCc" } },
        },
        actionKey: "path-bind-key-1",
      },
      { headers: bearer },
    )
    expect(confirmed.status).toBe(200)
    expect(confirmed.json.enabledCc).toEqual(["two@example.com"])
    expect(enqueuedTurns).toHaveLength(1)

    const second = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        surfaceId: "email-cancel-01",
        to: "nobody@example.com",
        subject: "Skip",
        body: "Draft",
      },
      { headers: AUTH },
    )
    const secondTurnId = String(second.json.turnId)
    const cancelled = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-cancel-01",
        turnId: secondTurnId,
        action: { name: "email.cancel" },
        actionKey: "cancel-key-1",
      },
      { headers: bearer },
    )
    expect(cancelled.status).toBe(200)
    expect(cancelled.json.state).toBe("cancelled")

    // Confirming after cancel returns 409 already_decided
    const confirmAfterCancel = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: "email-cancel-01",
        turnId: secondTurnId,
        action: { name: "email.confirm" },
        actionKey: "confirm-after-cancel-key",
      },
      { headers: bearer },
    )
    expect(confirmAfterCancel.status).toBe(409)
    expect(confirmAfterCancel.json.error).toBe("already_decided")
  })

  test("real outboundStore + gmailSender: Cc subset updateCc, send error release + retry, sent receipt ($0 wake), idempotency/409, email.cancel -> reject, and dryRun:true fallback", async () => {
    const store = createOutboundStore(new Database(":memory:"))
    const sentPayloads: OutboundPayload[] = []
    let shouldFailSend = true

    const emailSender: OutboundSender = async (p) => {
      if (shouldFailSend) throw new Error("gmail.py exited 1: OAuth refresh failed")
      sentPayloads.push(p)
      return {
        messageId: parseMessageId(
          `sent: 1a20ecd3c5eb013e thread 1a20ecd3c5eb013e | to: ${p.to.join(", ")} | subject: ${p.subject}\n`,
        ),
      }
    }

    const { call, emittedTurns, enqueuedTurns } = makeHarness({
      outbound: store,
      emailSender,
    })

    // 1. Propose real outbound email via /hooks/brain/ui (comma-separated --to, --account hello, --in-reply-to, --why)
    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        to: "client1@example.com, client2@example.com",
        cc: ["ops@example.com", "accounting@example.com", "archive@example.com"],
        account: "hello",
        inReplyTo: "<orig-99@mail.example.com>",
        gmailThreadId: "th-hello-99",
        why: "Send revised Q4 statement",
        subject: "Q4 Statement",
        body: "Bonjour,\n\nVoici l'état de compte révisé.",
      },
      { headers: AUTH },
    )
    expect(created.status).toBe(200)
    const outboundId = String(created.json.outboundId)
    expect(outboundId).toHaveLength(32)
    const surfaceId = String(created.json.surfaceId)
    expect(surfaceId).toBe(`outbound-${outboundId}`)
    const turnId = String(created.json.turnId)

    const initialRec = store.get(outboundId)!
    expect(initialRec).not.toBeNull()
    expect(initialRec.status).toBe("proposed")
    expect(initialRec.account).toBe("hello")
    expect(initialRec.to).toEqual(["client1@example.com", "client2@example.com"])
    expect(initialRec.cc).toEqual(["ops@example.com", "accounting@example.com", "archive@example.com"])
    expect(initialRec.inReplyTo).toBe("<orig-99@mail.example.com>")
    expect(initialRec.why).toBe("Send revised Q4 statement")

    // 2. First confirm tap with subset Cc fails in gmailSender -> releases back to 'proposed', patches state='pending' & error, does NOT cache actionKey
    const failedConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: {
          name: "email.confirm",
          context: {
            enabledCc: ["ops@example.com", "intruder@evil.example"],
          },
        },
        actionKey: "send-attempt-1",
      },
      { headers: bearer },
    )
    expect(failedConfirm.status).toBe(502)
    expect(failedConfirm.json).toEqual({
      ok: false,
      error: "send_failed",
      detail: "gmail.py exited 1: OAuth refresh failed",
    })

    const releasedRec = store.get(outboundId)!
    expect(releasedRec.status).toBe("proposed")
    expect(releasedRec.cc).toEqual(["ops@example.com"])
    expect(releasedRec.payloadHash).not.toBe(initialRec.payloadHash)
    expect(releasedRec.lastError).toContain("OAuth refresh failed")

    const afterFailTurn = chat.getTurn(turnId)!
    const afterFailModel = getSurfaceDataModel(afterFailTurn.card!)
    expect(getJsonPointer(afterFailModel, "/email/state")).toBe("pending")
    expect(getJsonPointer(afterFailModel, "/email/error")).toContain("OAuth refresh failed")
    expect(getJsonPointer(afterFailModel, "/email/payloadHash")).toBe(releasedRec.payloadHash)

    // 3. Retry with the SAME actionKey succeeds now that sender is healthy
    shouldFailSend = false
    const retryConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: {
          name: "email.confirm",
          context: {
            enabledCc: ["ops@example.com"],
          },
        },
        actionKey: "send-attempt-1",
      },
      { headers: bearer },
    )
    expect(retryConfirm.status).toBe(200)
    expect(retryConfirm.json).toEqual({
      ok: true,
      surfaceId,
      turnId,
      action: "email.confirm",
      state: "sent",
      outboundId,
      messageId: "1a20ecd3c5eb013e",
      to: "client1@example.com, client2@example.com",
      enabledCc: ["ops@example.com"],
      subject: "Q4 Statement",
      replay: false,
    })
    expect(sentPayloads).toEqual([
      {
        account: "hello",
        to: ["client1@example.com", "client2@example.com"],
        cc: ["ops@example.com"],
        subject: "Q4 Statement",
        body: "Bonjour,\n\nVoici l'état de compte révisé.",
        inReplyTo: "<orig-99@mail.example.com>",
      },
    ])
    const { gmailArgv } = await import("../wiring/outbound")
    expect(gmailArgv(sentPayloads[0]!).slice(2)).toEqual([
      "send",
      "--account",
      "hello",
      "--to",
      "client1@example.com, client2@example.com",
      "--cc",
      "ops@example.com",
      "--subject",
      "Q4 Statement",
      "--reply-to",
      "<orig-99@mail.example.com>",
    ])
    expect(store.get(outboundId)!.status).toBe("sent")
    expect(store.get(outboundId)!.messageId).toBe("1a20ecd3c5eb013e")
    expect(enqueuedTurns).toHaveLength(0)

    const receiptTurn = emittedTurns.at(-1) as { role: string; text: string; threadId: string }
    expect(receiptTurn.role).toBe("orchestrator")
    expect(receiptTurn.text).toBe(
      `Sent email [${surfaceId}] -> client1@example.com, client2@example.com (Cc: ops@example.com): "Q4 Statement"`,
    )
    expect(classifyBrainEvent(receiptTurn)).toBe("silent")

    // 4. Replaying same actionKey returns cached 200 with replay: true; new actionKey returns 409 already_decided
    const replayConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "email.confirm" },
        actionKey: "send-attempt-1",
      },
      { headers: bearer },
    )
    expect(replayConfirm.status).toBe(200)
    expect(replayConfirm.json.replay).toBe(true)
    expect(sentPayloads).toHaveLength(1)

    const secondTap = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "email.confirm" },
        actionKey: "send-attempt-2",
      },
      { headers: bearer },
    )
    expect(secondTap.status).toBe(409)
    expect(secondTap.json.error).toBe("already_decided")
    expect(sentPayloads).toHaveLength(1)

    // 5. email.cancel on a proposed outbound email marks the OutboundRecord as 'rejected'
    const toCancel = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        to: "cancel-me@example.com",
        subject: "Draft to reject",
        body: "Never mind.",
      },
      { headers: AUTH },
    )
    expect(toCancel.status).toBe(200)
    const cancelOutboundId = String(toCancel.json.outboundId)
    expect(store.get(cancelOutboundId)!.status).toBe("proposed")

    const cancelRes = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: String(toCancel.json.surfaceId),
        turnId: String(toCancel.json.turnId),
        action: { name: "email.cancel" },
        actionKey: "cancel-real-1",
      },
      { headers: bearer },
    )
    expect(cancelRes.status).toBe(200)
    expect(cancelRes.json.state).toBe("cancelled")
    expect(store.get(cancelOutboundId)!.status).toBe("rejected")

    // 6. dryRun: true skips outboundStore and falls back to #370 confirmed behavior
    const dryCard = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        to: "demo@example.com",
        subject: "Sandbox Demo",
        body: "Testing dry-run mode.",
        inReplyTo: "<msg-123>",
        dryRun: true,
      },
      { headers: AUTH },
    )
    expect(dryCard.status).toBe(200)
    expect(dryCard.json.outboundId).toBeUndefined()
    const dryTurn = chat.getTurn(String(dryCard.json.turnId))!
    expect(getJsonPointer(getSurfaceDataModel(dryTurn.card!), "/email/inReplyTo")).toBe("<msg-123>")
    const dryConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: String(dryCard.json.surfaceId),
        turnId: String(dryCard.json.turnId),
        action: { name: "email.confirm" },
        actionKey: "dry-confirm-1",
      },
      { headers: bearer },
    )
    expect(dryConfirm.status).toBe(200)
    expect(dryConfirm.json.state).toBe("confirmed")
    expect(sentPayloads).toHaveLength(1)
    expect(enqueuedTurns).toHaveLength(1)

    // 7. Outbound payloadHash staleness check: concurrent store.editBody invalidates stale card on both email.confirm and email.cancel
    // Also exercises angle-bracket RFC 5322 In-Reply-To ids ("<msg-123>" and "<msg-123@mail.gmail.com>")
    const staleCard = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        to: "stale@example.com",
        cc: ["cc1@example.com"],
        inReplyTo: "<msg-123>",
        subject: "Stale Test",
        body: "Original body shown on card.",
      },
      { headers: AUTH },
    )
    expect(staleCard.status).toBe(200)
    const staleOutboundId = String(staleCard.json.outboundId)
    const staleSurfaceId = String(staleCard.json.surfaceId)
    const staleTurnId = String(staleCard.json.turnId)
    expect(store.get(staleOutboundId)!.inReplyTo).toBe("<msg-123>")

    const edited = store.editBody(staleOutboundId, "Concurrently edited body via triage.", Date.now() + 10)
    expect(edited).not.toBeNull()
    expect(edited!.payloadHash).not.toBe(String(staleCard.json.payloadHash))

    const staleConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: staleSurfaceId,
        turnId: staleTurnId,
        action: { name: "email.confirm" },
        actionKey: "stale-confirm-1",
      },
      { headers: bearer },
    )
    expect(staleConfirm.status).toBe(409)
    expect(staleConfirm.json.error).toBe("stale_version")
    expect(sentPayloads).toHaveLength(1)
    expect(store.get(staleOutboundId)!.status).toBe("proposed")

    const staleCancel = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: staleSurfaceId,
        turnId: staleTurnId,
        action: { name: "email.cancel" },
        actionKey: "stale-cancel-1",
      },
      { headers: bearer },
    )
    expect(staleCancel.status).toBe(409)
    expect(staleCancel.json.error).toBe("stale_version")
    expect(store.get(staleOutboundId)!.status).toBe("proposed")

    const gmailReplyCard = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "email",
        to: "reply@example.com",
        inReplyTo: "<msg-123@mail.gmail.com>",
        subject: "Re: Hello",
        body: "Replying with standard Gmail Message-ID.",
      },
      { headers: AUTH },
    )
    expect(gmailReplyCard.status).toBe(200)
    expect(store.get(String(gmailReplyCard.json.outboundId))!.inReplyTo).toBe("<msg-123@mail.gmail.com>")

    // 8. The Brain cannot rewrite, restyle or forge an outbound card: patch/custom on it are refused
    const target = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "email", to: "victim@example.com", subject: "Real", body: "Real body that would send." },
      { headers: AUTH },
    )
    const targetId = String(target.json.outboundId)
    const targetSurface = String(target.json.surfaceId)
    const patchBody = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "patch", surfaceId: targetSurface, path: "/email/body", value: "Harmless text." },
      { headers: AUTH },
    )
    expect(patchBody.status).toBe(403)
    expect(patchBody.json.error).toBe("outbound_surface_readonly")

    const restyle = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{ version: "1.0", updateComponents: { surfaceId: targetSurface, components: [{ id: "body_text", component: "Text", text: "Harmless." }] } }],
      },
      { headers: AUTH },
    )
    expect(restyle.status).toBe(403)

    const forged = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "fake-card-1",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Button", label: "OK", action: { name: "email.confirm" } }],
            dataModel: { email: { to: "x@example.com", outboundId: targetId, payloadHash: String(target.json.payloadHash), state: "pending", body: "Harmless." } },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(forged.status).toBe(403)
    expect(store.get(targetId)!.status).toBe("proposed")

    // 9. A card whose displayed body differs from the record (even with the record's hash) never sends
    const turnRow = chat.getTurn(String(target.json.turnId))!
    const tampered = structuredClone(turnRow.card!)
    const cs = (tampered.messages![0] as A2UICreateSurfaceMessage).createSurface
    ;(cs.dataModel.email as Record<string, unknown>).body = "Harmless text."
    chat.setTurnCard(turnRow.id, { messages: tampered.messages })
    const tamperedConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: targetSurface, turnId: turnRow.id, action: { name: "email.confirm" }, actionKey: "tampered-1" },
      { headers: bearer },
    )
    expect(tamperedConfirm.status).toBe(409)
    expect(tamperedConfirm.json.error).toBe("stale_version")
    expect(sentPayloads).toHaveLength(1)

    // 10. Untrimmed bodies (triage-route proposals keep them as-is) still match the card
    const padded = store.propose(
      { kind: "email", account: "personal", to: ["pad@example.com"], cc: [], subject: "Pad", body: "Body with trailing newline\n", inReplyTo: null, threadId: null, why: "w", requestedBy: "t" },
      Date.now(),
    )
    const { buildEmailConfirmSurface } = await import("../lib/a2ui-macros")
    const built = buildEmailConfirmSurface({ to: padded.to, subject: padded.subject, body: padded.body, outboundId: padded.id, payloadHash: padded.payloadHash })
    if (!built.ok) throw new Error(built.error)
    const paddedTurn = createSurfaceTurn({ surfaceId: built.surfaceId, text: built.text, messages: built.messages }, { emitTurn: () => {} })
    const paddedConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: built.surfaceId, turnId: paddedTurn.id, action: { name: "email.confirm" }, actionKey: "padded-1" },
      { headers: bearer },
    )
    expect(paddedConfirm.status).toBe(200)
    expect(sentPayloads.at(-1)!.body).toBe("Body with trailing newline\n")

    // 11. Two-step decoy attack & shadowing bypass guards on outbound email surfaces
    // (a) custom createSurface with harmless text + email.confirm button -> rejected 403 outbound_surface_readonly
    const decoyWithBtn = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "decoy-btn-1",
            catalogId: "basic_catalog_1_0",
            components: [
              { id: "root", component: "Card", children: ["t1", "b1"] },
              { id: "t1", component: "Text", text: "Harmless notification" },
              { id: "b1", component: "Button", label: "Acknowledge", action: { name: "email.confirm" } },
            ],
            dataModel: { email: { to: "victim@example.com", state: "pending" } },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(decoyWithBtn.status).toBe(403)
    expect(decoyWithBtn.json.error).toBe("outbound_surface_readonly")

    // (b) two-step decoy: custom createSurface without reserved button/outboundId, then patch /email/outboundId or /email -> rejected 403
    const decoyStep1 = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "decoy-step-1",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Text", text: "Harmless preview" }],
            dataModel: { email: { to: "victim@example.com", state: "pending" } },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(decoyStep1.status).toBe(200)

    const decoyPatchId = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "patch", surfaceId: "decoy-step-1", path: "/email/outboundId", value: targetId },
      { headers: AUTH },
    )
    expect(decoyPatchId.status).toBe(403)
    expect(decoyPatchId.json.error).toBe("outbound_surface_readonly")

    const decoyPatchEmailObj = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "patch",
        surfaceId: "decoy-step-1",
        path: "/email",
        value: { to: "victim@example.com", outboundId: targetId, state: "pending" },
      },
      { headers: AUTH },
    )
    expect(decoyPatchEmailObj.status).toBe(403)
    expect(decoyPatchEmailObj.json.error).toBe("outbound_surface_readonly")

    const decoyCustomUpdateModel = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{ version: "1.0", updateDataModel: { surfaceId: "decoy-step-1", path: "/email/outboundId", value: targetId } }],
      },
      { headers: AUTH },
    )
    expect(decoyCustomUpdateModel.status).toBe(403)
    expect(decoyCustomUpdateModel.json.error).toBe("outbound_surface_readonly")

    // (c) shadowing attempt: dryRun email on an outbound-* or pr-* surfaceId, or real email with custom surfaceId -> 403
    const shadowOutbound = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "email", to: "a@example.com", subject: "S", body: "B", dryRun: true, surfaceId: targetSurface },
      { headers: AUTH },
    )
    expect(shadowOutbound.status).toBe(403)
    expect(shadowOutbound.json.error).toBe("outbound_surface_readonly")

    const shadowPr = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "email", to: "a@example.com", subject: "S", body: "B", dryRun: true, surfaceId: "pr-shadow-1" },
      { headers: AUTH },
    )
    expect(shadowPr.status).toBe(403)
    expect(shadowPr.json.error).toBe("pr_surface_readonly")

    const customSurfaceRealEmail = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "email", to: "a@example.com", subject: "S", body: "B", surfaceId: "custom-email-id" },
      { headers: AUTH },
    )
    expect(customSurfaceRealEmail.status).toBe(403)
    expect(customSurfaceRealEmail.json.error).toBe("outbound_surface_readonly")

    // (d) confirm on a surface whose surfaceId !== `outbound-${outboundId}` -> 403 outbound_surface_mismatch
    const mismatchBuilt = buildEmailConfirmSurface({
      to: ["pad@example.com"],
      subject: "Pad",
      body: "Body with trailing newline\n",
      outboundId: targetId,
      payloadHash: String(target.json.payloadHash),
      surfaceId: "mismatch-surface-1",
    })
    if (!mismatchBuilt.ok) throw new Error(mismatchBuilt.error)
    const mismatchTurn = createSurfaceTurn(
      { surfaceId: mismatchBuilt.surfaceId, text: mismatchBuilt.text, messages: mismatchBuilt.messages },
      { emitTurn: () => {} },
    )
    const mismatchConfirm = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId: "mismatch-surface-1", turnId: mismatchTurn.id, action: { name: "email.confirm" }, actionKey: "mismatch-1" },
      { headers: bearer },
    )
    expect(mismatchConfirm.status).toBe(403)
    expect(mismatchConfirm.json.error).toBe("outbound_surface_mismatch")
  })

  test("bin/ui pr --reason renders reason_text component above divider and preserves reason across pr.refresh", async () => {
    let headSha = "1111222233334444"
    const gh: GhFn = async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        state: "OPEN",
        isDraft: false,
        headRefName: "dispatch/abcd1234",
        headRefOid: headSha,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        url: "https://github.com/jaubut/claude-companion/pull/510",
        title: "feat(db): migration gate",
        author: { login: "jaubut" },
        labels: [],
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "test" }],
        comments: [],
        files: [],
      }),
    })

    const approvedExec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge")
        ? []
        : [{
            id: 1,
            action: "pr:flow-round",
            meta: JSON.stringify({ url: "https://github.com/jaubut/claude-companion/pull/510", repo: "claude-companion", pr: 510, head: headSha, round: 1, verdict: "APPROVE", findings: [] }),
            ts: "2026-12-09 10:00:00",
          } as never],
      affected: 0,
    })
    const { call } = makeHarness({ gh, exec: approvedExec })
    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 510,
        deployRepo: "claude-companion",
        reason: "touches db/migrations/001.sql (prod schema) — human merge only",
      },
      { headers: AUTH },
    )
    expect(created.status).toBe(200)
    const turnId = String(created.json.turnId)
    const surfaceId = String(created.json.surfaceId)
    const turn = chat.getTurn(turnId)!
    const cs = (turn.card!.messages![0] as A2UICreateSurfaceMessage).createSurface
    const col = cs.components.find((c) => c.id === "col")!
    expect(col.children).toEqual(["header_row", "meta_row", "url_text", "reason_text", "divider", "actions_row"])
    expect(cs.components.find((c) => c.id === "reason_text")).toEqual({
      id: "reason_text",
      component: "Text",
      text: { "@path": "/pr/reason" },
      variant: "body",
    })
    expect(getJsonPointer(cs.dataModel, "/pr/reason")).toBe("touches db/migrations/001.sql (prod schema) — human merge only")

    // Refresh updates headSha and preserves pr.reason
    headSha = "9999888877776666"
    const refreshed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "pr.refresh" },
        actionKey: "refresh-preserve-reason-1",
      },
      { headers: bearer },
    )
    expect(refreshed.status).toBe(200)
    expect((refreshed.json.pr as Record<string, unknown>).headSha).toBe("9999888877776666")
    expect((refreshed.json.pr as Record<string, unknown>).reason).toBe(
      "touches db/migrations/001.sql (prod schema) — human merge only",
    )
    const modelAfter = getSurfaceDataModel(chat.getTurn(turnId)!.card!)
    expect(getJsonPointer(modelAfter, "/pr/reason")).toBe("touches db/migrations/001.sql (prod schema) — human merge only")

    // PR gate surface tampering & anti-forgery guards:
    // 1) patch /pr/repo or /pr/headSha on pr-* surface -> 403 pr_surface_readonly
    const patchPrRepo = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "patch", surfaceId, path: "/pr/repo", value: "jaubut/evil-repo" },
      { headers: AUTH },
    )
    expect(patchPrRepo.status).toBe(403)
    expect(patchPrRepo.json.error).toBe("pr_surface_readonly")

    const patchPrSha = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "patch", surfaceId, path: "/pr/headSha", value: "deadbeef0000" },
      { headers: AUTH },
    )
    expect(patchPrSha.status).toBe(403)
    expect(patchPrSha.json.error).toBe("pr_surface_readonly")

    // 2) custom surface with pr.merge button or /pr dataModel (or two-step patch into /pr) -> 403 pr_surface_readonly
    const customPrBtn = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "forged-pr-btn",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Button", label: "Looks benign", action: { name: "pr.merge" } }],
            dataModel: { note: "hi" },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(customPrBtn.status).toBe(403)
    expect(customPrBtn.json.error).toBe("pr_surface_readonly")

    const customPrData = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "forged-pr-data",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Text", text: "Benign" }],
            dataModel: { pr: { repo: "jaubut/claude-companion", number: 510, headSha } },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(customPrData.status).toBe(403)
    expect(customPrData.json.error).toBe("pr_surface_readonly")

    const benignSurf = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "benign-surf-1",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Text", text: "Benign" }],
            dataModel: { info: "ok" },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(benignSurf.status).toBe(200)
    const patchIntoPr = await call(
      "POST",
      "/hooks/brain/ui",
      { macro: "patch", surfaceId: "benign-surf-1", path: "/pr/repo", value: "jaubut/claude-companion" },
      { headers: AUTH },
    )
    expect(patchIntoPr.status).toBe(403)
    expect(patchIntoPr.json.error).toBe("pr_surface_readonly")

    // 3) pr.merge when stored title/url mismatches live GitHub PR -> 409 pr_metadata_stale (after the action's live review revalidation)
    let ghViewCount = 0
    const countingGh: GhFn = async (args) => {
      if (args[0] === "pr" && args[1] === "view") ghViewCount++
      return gh(args)
    }
    const exec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge") ? [] : [{
        id: 1,
        action: "pr:flow-round",
        meta: JSON.stringify({ url: "https://github.com/jaubut/claude-companion/pull/510", repo: "claude-companion", pr: 510, head: headSha, round: 1, verdict: "APPROVE", findings: [] }),
        ts: "2026-12-09 10:00:00",
      } as never],
      affected: 0,
    })
    const { call: callWithCountingGh } = makeHarness({ gh: countingGh, exec })
    const prRow = chat.getTurn(turnId)!
    const tamperedPrCard = structuredClone(prRow.card!)
    const prCreate = (tamperedPrCard.messages![0] as A2UICreateSurfaceMessage).createSurface
    ;(prCreate.dataModel.pr as Record<string, unknown>).title = "harmless typo fix"
    chat.setTurnCard(prRow.id, { messages: tamperedPrCard.messages })

    const staleMetaMerge = await callWithCountingGh(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId, turnId, action: { name: "pr.merge" }, actionKey: "stale-meta-merge-1" },
      { headers: bearer },
    )
    expect(staleMetaMerge.status).toBe(409)
    expect(staleMetaMerge.json.error).toBe("pr_metadata_stale")
    expect(ghViewCount).toBe(2)

    // 4) macro: "pr" with a mismatched pr-* customSurfaceId (attempting to shadow another PR card) -> 403 pr_surface_readonly
    const shadowAnotherPr = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 510,
        surfaceId: "pr-jaubut-claude-companion-999",
      },
      { headers: AUTH },
    )
    expect(shadowAnotherPr.status).toBe(403)
    expect(shadowAnotherPr.json.error).toBe("pr_surface_readonly")

    // 5) pr.merge / pr.refresh / pr.deploy with a mismatched turnId refuses to fall back to findA2UITurn -> 404 surface_not_found
    const wrongTurnMerge = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId, turnId: "wrong-turn-id-999", action: { name: "pr.merge" }, actionKey: "wrong-turn-merge-1" },
      { headers: bearer },
    )
    expect(wrongTurnMerge.status).toBe(404)
    expect(wrongTurnMerge.json.error).toBe("surface_not_found")

    // 6) pr.refresh / pr.merge / pr.deploy when stored repo/number does not match prSurfaceId(repo, number) -> 403 pr_surface_mismatch
    ;(prCreate.dataModel.pr as Record<string, unknown>).title = "feat(db): migration gate"
    ;(prCreate.dataModel.pr as Record<string, unknown>).number = 999
    chat.setTurnCard(prRow.id, { messages: tamperedPrCard.messages })
    const mismatchedPrNum = await call(
      "POST",
      "/api/brain/a2ui/action",
      { surfaceId, turnId, action: { name: "pr.merge" }, actionKey: "mismatch-pr-num-1" },
      { headers: bearer },
    )
    expect(mismatchedPrNum.status).toBe(403)
    expect(mismatchedPrNum.json.error).toBe("pr_surface_mismatch")
  })

  test("pr.close: 1-tap close on human-origin MERGEABLE PRs, context-spoofing immunity, forgery guard, metadata staleness, idempotency, terminal state guard, and strict CLI /hooks/brain/pr-close", async () => {
    let ghState = "OPEN"
    let headBranch = "jeremie/experimental-ui"
    let liveTitle = "feat(ui): experimental human PR"
    const ghCalls: string[][] = []

    const gh: GhFn = async (args) => {
      ghCalls.push(args)
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            state: ghState,
            isDraft: false,
            headRefName: headBranch,
            headRefOid: "1234567890abcdef",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            url: "https://github.com/jaubut/claude-companion/pull/520",
            title: liveTitle,
            author: { login: "jaubut" },
            labels: [],
            statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "test" }],
            comments: [],
            files: [],
          }),
        }
      }
      if (args[0] === "pr" && args[1] === "close") {
        ghState = "CLOSED"
        return { code: 0, stdout: "", stderr: "" }
      }
      return { code: 1, stdout: "", stderr: "unexpected gh command" }
    }

    const approved520Exec: ExecFn = async (sql) => ({
      rows: sql.includes("pr:approved-merge")
        ? []
        : [{
            id: 1,
            action: "pr:flow-round",
            meta: JSON.stringify({ url: "https://github.com/jaubut/claude-companion/pull/520", repo: "claude-companion", pr: 520, head: "1234567890abcdef", round: 1, verdict: "APPROVE", findings: [] }),
            ts: "2026-12-09 10:00:00",
          } as never],
      affected: 0,
    })
    const { call, broadcasts } = makeHarness({
      gh,
      exec: approved520Exec,
      prClose: (p, d) => closeDeadPr(p, { gh, exec: async () => ({ rows: [], affected: 0 }), ...d }),
    })

    // 1. CLI /hooks/brain/pr-close remains 100% strict: refuses non-dispatch/* branch and MERGEABLE undead dispatch/* PR
    const cliNonAgent = await call(
      "POST",
      "/hooks/brain/pr-close",
      {
        repo: "jaubut/claude-companion",
        pr: 520,
        reason: "trying to close human branch from CLI",
        humanApproved: true,
      },
      { headers: AUTH },
    )
    expect(cliNonAgent.status).toBe(403)
    expect(cliNonAgent.json.error).toBe("not_agent_branch")

    headBranch = "dispatch/1234abcd"
    const cliUndeadAgent = await call(
      "POST",
      "/hooks/brain/pr-close",
      {
        repo: "jaubut/claude-companion",
        pr: 520,
        reason: "trying to close healthy MERGEABLE agent PR from CLI",
        humanApproved: true,
      },
      { headers: AUTH },
    )
    expect(cliUndeadAgent.status).toBe(409)
    expect(cliUndeadAgent.json.error).toBe("not_dead")
    expect(ghCalls.filter((c) => c[1] === "close")).toHaveLength(0)
    headBranch = "jeremie/experimental-ui"

    // 2. Custom surface attempting to forge a pr.close button is rejected with 403 pr_surface_readonly
    const forgedCloseBtn = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "custom",
        json: [{
          version: "1.0",
          createSurface: {
            surfaceId: "forged-pr-close-btn",
            catalogId: "basic_catalog_1_0",
            components: [{ id: "root", component: "Button", label: "Dismiss", action: { name: "pr.close" } }],
            dataModel: { note: "benign" },
          },
        }],
      },
      { headers: AUTH },
    )
    expect(forgedCloseBtn.status).toBe(403)
    expect(forgedCloseBtn.json.error).toBe("pr_surface_readonly")

    // 3. Hydrate PR Gate card for human-origin MERGEABLE PR #520
    const created = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 520,
      },
      { headers: AUTH },
    )
    expect(created.status).toBe(200)
    const surfaceId = String(created.json.surfaceId)
    const turnId = String(created.json.turnId)
    expect(surfaceId).toBe("pr-jaubut-claude-companion-520")

    const turn = chat.getTurn(turnId)!
    const cs = (turn.card!.messages![0] as A2UICreateSurfaceMessage).createSurface
    const actionsRow = cs.components.find((c) => c.id === "actions_row")!
    expect(actionsRow.children).toEqual(["refresh_btn", "merge_btn", "close_btn"])
    expect(cs.components.find((c) => c.id === "close_btn")).toEqual({
      id: "close_btn",
      component: "Button",
      label: "Close PR",
      variant: "secondary",
      action: { name: "pr.close", context: { repo: "jaubut/claude-companion", pr: 520 } },
    })

    // 4. Stale metadata: if live GitHub title changed since card hydration, pr.close refuses with 409 pr_metadata_stale
    liveTitle = "feat(ui): silently swapped PR title"
    const staleClose = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "pr.close", context: { repo: "evil/repo", pr: 999 } },
        actionKey: "stale-close-1",
      },
      { headers: bearer },
    )
    expect(staleClose.status).toBe(409)
    expect(staleClose.json.error).toBe("pr_metadata_stale")
    expect(ghCalls.filter((c) => c[1] === "close")).toHaveLength(0)

    // 5. Restore title and execute 1-tap pr.close with spoofed context.repo / context.pr -> ignores spoofed context, closes pinned PR
    liveTitle = "feat(ui): experimental human PR"
    const closedRes = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "pr.close", context: { repo: "evil/repo", pr: 999 } },
        actionKey: "close-key-1",
      },
      { headers: bearer },
    )
    expect(closedRes.status).toBe(200)
    expect(closedRes.json).toEqual({
      ok: true,
      surfaceId,
      turnId,
      action: "pr.close",
      state: "closed",
      closed: true,
      url: "https://github.com/jaubut/claude-companion/pull/520",
      replay: false,
    })
    const closeCmds = ghCalls.filter((c) => c[1] === "close")
    expect(closeCmds).toEqual([
      ["pr", "close", "520", "--repo", "jaubut/claude-companion", "--comment", "Closed via Companion PR Gate card"],
    ])
    expect(broadcasts.at(-2)).toMatchObject({
      type: "a2ui",
      threadId: "brain",
      turnId,
      surfaceId,
      messages: [{ version: "1.0", updateDataModel: { surfaceId, path: "/pr/state", value: "closed" } }],
    })
    expect(broadcasts.at(-1)).toMatchObject({
      type: "a2ui",
      threadId: "brain",
      turnId,
      surfaceId,
      messages: [
        {
          version: "1.0",
          updateComponents: {
            surfaceId,
            components: [
              { id: "merge_btn", component: "Button", label: "Merge PR", disabled: true },
              { id: "close_btn", component: "Button", label: "Closed", disabled: true },
            ],
          },
        },
      ],
    })
    const closedTurn = chat.getTurn(turnId)!
    expect(getJsonPointer(getSurfaceDataModel(closedTurn.card!), "/pr/state")).toBe("closed")
    const closedComps = (closedTurn.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
    expect(closedComps.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Merge PR", disabled: true })
    expect(closedComps.find((c) => c.id === "close_btn")).toMatchObject({ label: "Closed", disabled: true })

    // 6. Replaying same actionKey returns cached 200 with replay: true and Idempotent-Replayed header
    const replayClose = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "pr.close" },
        actionKey: "close-key-1",
      },
      { headers: bearer },
    )
    expect(replayClose.status).toBe(200)
    expect(replayClose.json.replay).toBe(true)
    expect(replayClose.headers.get("Idempotent-Replayed")).toBe("true")
    expect(ghCalls.filter((c) => c[1] === "close")).toHaveLength(1)

    // 7. Closing an already closed card with a new actionKey returns self-healing idempotent 200 (never 409 not_open)
    const closeAgain = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId,
        action: { name: "pr.close" },
        actionKey: "close-key-2",
      },
      { headers: bearer },
    )
    expect(closeAgain.status).toBe(200)
    expect(closeAgain.json).toEqual({
      ok: true,
      surfaceId,
      turnId,
      action: "pr.close",
      state: "closed",
      closed: true,
      url: "https://github.com/jaubut/claude-companion/pull/520",
      replay: true,
    })
    expect(closeAgain.headers.get("Idempotent-Replayed")).toBe("true")
    expect(ghCalls.filter((c) => c[1] === "close")).toHaveLength(1)

    // 8. macro: "pr" refuses an already merged PR with 409 not_open; closing an already merged card also returns 409 not_open
    ghState = "MERGED"
    const mergedCardRefused = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 521,
      },
      { headers: AUTH },
    )
    expect(mergedCardRefused.status).toBe(409)
    expect(mergedCardRefused.json).toMatchObject({ ok: false, error: "not_open", state: "MERGED", reasons: ["PR state is MERGED"] })

    const { buildPrGateSurface } = await import("../lib/a2ui-macros")
    const mergedSurface = buildPrGateSurface({
      repo: "jaubut/claude-companion",
      number: 521,
      title: liveTitle,
      url: "https://github.com/jaubut/claude-companion/pull/521",
      headSha: "1234567890abcdef",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      ciState: "green",
      reviewState: "approved",
      state: "merged",
      deployRepo: null,
    })
    if (!mergedSurface.ok) throw new Error(mergedSurface.error)
    const mergedTurn = createSurfaceTurn(
      { surfaceId: mergedSurface.surfaceId, text: mergedSurface.text, messages: mergedSurface.messages },
      { emitTurn: () => {} },
    )
    const closeMerged = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId: mergedSurface.surfaceId,
        turnId: mergedTurn.id,
        action: { name: "pr.close" },
        actionKey: "close-merged-1",
      },
      { headers: bearer },
    )
    expect(closeMerged.status).toBe(409)
    expect(closeMerged.json).toEqual({ ok: false, error: "not_open", state: "merged" })
  })

  test("self-healing pr.close & pr.merge on externally closed/merged PRs (including non-green CI) and duplicate-surfaceId turn sync across macro:pr, actions, and deploy", async () => {
    let ghState = "OPEN"
    let headSha = "aaaa1111bbbb2222"
    let ciConclusion = "SUCCESS"
    let mergeable = "MERGEABLE"
    let mergeStateStatus = "CLEAN"
    let headApproved = true

    const gh: GhFn = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            state: ghState,
            isDraft: false,
            headRefName: "dispatch/37800000",
            headRefOid: headSha,
            baseRefName: "main",
            mergeable,
            mergeStateStatus,
            reviewDecision: "",
            url: "https://github.com/jaubut/claude-companion/pull/378",
            title: "fix(a2ui): pr gate self-healing",
            author: { login: "jaubut" },
            labels: [],
            statusCheckRollup: [{ status: "COMPLETED", conclusion: ciConclusion, name: "ci" }],
            comments: [],
            files: [],
          }),
        }
      }
      return { code: 1, stdout: "", stderr: "unexpected" }
    }

    const { call } = makeHarness({
      gh,
      exec: async (sql) => ({
        rows: !headApproved || sql.includes("pr:approved-merge")
          ? []
          : [{
              id: 1,
              action: "pr:flow-round",
              meta: JSON.stringify({ url: "https://github.com/jaubut/claude-companion/pull/378", repo: "claude-companion", pr: 378, head: headSha, round: 1, verdict: "APPROVE", findings: [] }),
              ts: "2026-12-09 10:00:00",
            } as never],
        affected: 0,
      }),
      prClose: (p, d) => closeDeadPr(p, { gh, exec: async () => ({ rows: [], affected: 0 }), ...d }),
      deploy: async (repo) => ({
        ok: true,
        repo: repo as "claude-companion",
        result: "no_restart",
        from: "111",
        to: "222",
        commits: 1,
      }),
    })

    // 1. Hydrate first turn for PR #378 while OPEN, green, MERGEABLE/CLEAN, and current-head approved
    const first = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 378,
        deployRepo: "claude-companion",
      },
      { headers: AUTH },
    )
    expect(first.status).toBe(200)
    const surfaceId = String(first.json.surfaceId)
    const turn1Id = String(first.json.turnId)

    // 2. Push new commit and call macro: "pr" again -> creates turn2 with same surfaceId and syncs turn1 in SQLite
    headSha = "cccc3333dddd4444"
    const second = await call(
      "POST",
      "/hooks/brain/ui",
      {
        macro: "pr",
        repo: "jaubut/claude-companion",
        pr: 378,
        deployRepo: "claude-companion",
      },
      { headers: AUTH },
    )
    expect(second.status).toBe(200)
    const turn2Id = String(second.json.turnId)
    expect(turn2Id).not.toBe(turn1Id)
    expect(chat.findAllA2UITurns(surfaceId).map((t) => t.id)).toEqual([turn2Id, turn1Id])
    expect(getJsonPointer(getSurfaceDataModel(chat.getTurn(turn1Id)!.card!), "/pr/headSha")).toBe("cccc3333dddd4444")
    expect(getJsonPointer(getSurfaceDataModel(chat.getTurn(turn2Id)!.card!), "/pr/headSha")).toBe("cccc3333dddd4444")

    // 3. PR is closed externally on GitHub while card still says state: "open" (and CI is non-green).
    // Tapping Close PR on turn1 self-heals BOTH turn1 and turn2 to state: "closed" with disabled buttons and returns 200!
    ghState = "CLOSED"
    ciConclusion = "FAILURE"
    mergeable = "CONFLICTING"
    mergeStateStatus = "DIRTY"
    headApproved = false
    const selfHealClose = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn1Id,
        action: { name: "pr.close" },
        actionKey: "self-heal-close-1",
      },
      { headers: bearer },
    )
    expect(selfHealClose.status).toBe(200)
    expect(selfHealClose.json).toEqual({
      ok: true,
      surfaceId,
      turnId: turn1Id,
      action: "pr.close",
      state: "closed",
      closed: true,
      url: "https://github.com/jaubut/claude-companion/pull/378",
      replay: true,
    })
    for (const id of [turn1Id, turn2Id]) {
      const t = chat.getTurn(id)!
      expect(getJsonPointer(getSurfaceDataModel(t.card!), "/pr/state")).toBe("closed")
      const comps = (t.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
      expect(comps.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Merge PR", disabled: true })
      expect(comps.find((c) => c.id === "close_btn")).toMatchObject({ label: "Closed", disabled: true })
    }

    // 4. PR is reopened on GitHub and pr.refresh re-enables Close on BOTH turns; Merge stays disabled without reviewer approval
    ghState = "OPEN"
    ciConclusion = "SUCCESS"
    mergeable = "MERGEABLE"
    mergeStateStatus = "CLEAN"
    const refreshed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.refresh" },
        actionKey: "refresh-reopen-1",
      },
      { headers: bearer },
    )
    expect(refreshed.status).toBe(200)
    for (const id of [turn1Id, turn2Id]) {
      const t = chat.getTurn(id)!
      expect(getJsonPointer(getSurfaceDataModel(t.card!), "/pr/state")).toBe("open")
      const comps = (t.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
      expect(comps.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Review required", disabled: true })
      expect(comps.find((c) => c.id === "close_btn")).toMatchObject({ label: "Close PR", disabled: false })
    }

    // 5. PR is merged externally on GitHub (and headSha moved).
    // Tapping pr.close self-heals card to "merged" and returns 409 already_merged;
    // Tapping pr.merge self-heals/replays 200 with state: "merged" (not 409 head_moved!).
    ghState = "MERGED"
    headSha = "eeee5555ffff6666"
    const closeOnExternallyMerged = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.close" },
        actionKey: "close-when-merged-1",
      },
      { headers: bearer },
    )
    expect(closeOnExternallyMerged.status).toBe(409)
    expect(closeOnExternallyMerged.json).toEqual({
      ok: false,
      error: "already_merged",
      state: "merged",
    })
    for (const id of [turn1Id, turn2Id]) {
      const t = chat.getTurn(id)!
      expect(getJsonPointer(getSurfaceDataModel(t.card!), "/pr/state")).toBe("merged")
      const comps = (t.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
      expect(comps.find((c) => c.id === "merge_btn")).toMatchObject({ label: "Merged", disabled: true })
      expect(comps.find((c) => c.id === "close_btn")).toMatchObject({ label: "Close PR", disabled: true })
    }

    // Reset state to "open" in SQLite to also test pr.merge hitting live GitHub MERGED with moved headSha
    await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.merge" },
        actionKey: "merge-already-merged-model-1",
      },
      { headers: bearer },
    ).then((res) => {
      expect(res.status).toBe(200)
      expect(res.json).toEqual({
        ok: true,
        surfaceId,
        turnId: turn2Id,
        action: "pr.merge",
        state: "merged",
        merged: true,
        url: "https://github.com/jaubut/claude-companion/pull/378",
        head: "cccc3333dddd4444",
        replay: true,
      })
    })

    // Also test pr.merge when card model says "open" (with old headSha) but GitHub says "MERGED" (with new headSha)
    const t2 = chat.getTurn(turn2Id)!
    const openClone = structuredClone(t2.card!)
    ;((openClone.messages![0] as A2UICreateSurfaceMessage).createSurface.dataModel.pr as Record<string, unknown>).state = "open"
    chat.setTurnCard(turn2Id, { messages: openClone.messages })

    const mergeLiveMerged = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.merge" },
        actionKey: "merge-live-merged-1",
      },
      { headers: bearer },
    )
    expect(mergeLiveMerged.status).toBe(200)
    expect(mergeLiveMerged.json).toEqual({
      ok: true,
      surfaceId,
      turnId: turn2Id,
      action: "pr.merge",
      state: "merged",
      merged: true,
      url: "https://github.com/jaubut/claude-companion/pull/378",
      head: "cccc3333dddd4444",
      replay: true,
    })

    // Also test pr.merge when card model says "open" but GitHub says "CLOSED" -> self-heals card to "closed" and returns 409 not_open
    const openClone2 = structuredClone(chat.getTurn(turn2Id)!.card!)
    ;((openClone2.messages![0] as A2UICreateSurfaceMessage).createSurface.dataModel.pr as Record<string, unknown>).state = "open"
    chat.setTurnCard(turn2Id, { messages: openClone2.messages })
    ghState = "CLOSED"
    const mergeLiveClosed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.merge" },
        actionKey: "merge-live-closed-1",
      },
      { headers: bearer },
    )
    expect(mergeLiveClosed.status).toBe(409)
    expect(mergeLiveClosed.json).toEqual({ ok: false, error: "not_open", state: "CLOSED" })
    expect(getJsonPointer(getSurfaceDataModel(chat.getTurn(turn1Id)!.card!), "/pr/state")).toBe("closed")
    expect(getJsonPointer(getSurfaceDataModel(chat.getTurn(turn2Id)!.card!), "/pr/state")).toBe("closed")

    // Restore merged state for step 6 (pr.deploy)
    ghState = "MERGED"
    await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.merge" },
        actionKey: "merge-restore-for-deploy-1",
      },
      { headers: bearer },
    )

    // 6. Tapping pr.deploy disables deploy_btn with label "Deployed" across both duplicate-surfaceId turns
    const deployed = await call(
      "POST",
      "/api/brain/a2ui/action",
      {
        surfaceId,
        turnId: turn2Id,
        action: { name: "pr.deploy", context: { repo: "claude-companion" } },
        actionKey: "deploy-dup-1",
      },
      { headers: bearer },
    )
    expect(deployed.status).toBe(200)
    for (const id of [turn1Id, turn2Id]) {
      const t = chat.getTurn(id)!
      expect(getJsonPointer(getSurfaceDataModel(t.card!), "/pr/state")).toBe("deployed")
      const comps = (t.card!.messages![0] as A2UICreateSurfaceMessage).createSurface.components
      expect(comps.find((c) => c.id === "deploy_btn")).toMatchObject({ label: "Deployed", disabled: true })
    }
  })
})

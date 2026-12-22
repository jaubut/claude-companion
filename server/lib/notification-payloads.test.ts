import { describe, expect, test } from "bun:test"
import type { ApnsPayload } from "./apns"
import type { A2UIEngineDeps } from "./a2ui"
import { createSurfaceTurn, updateSurfaceData } from "./a2ui"
import { buildEmailConfirmSurface, buildPrGateSurface } from "./a2ui-macros"
import {
  a2uiCardPushPayload,
  brainReplyPushPayload,
  formatNotificationExcerpt,
  workerTerminalPushPayload,
} from "./notification-payloads"
import type { Turn } from "./orchestrator-chat"
import { notifyWorkerTerminal } from "../wiring/worker-mcp"

describe("notification payloads & dispatch triggers", () => {
  test("brainReplyPushPayload formats markdown cleanly and sets active priority", () => {
    const payload = brainReplyPushPayload({
      id: "turn-123",
      threadId: "brain",
      text: "## Done\n**Wedding recap v8** (`04_Collage_Recap_v8`) is live on your review link.",
    })
    expect(payload).toMatchObject({
      title: "Brain",
      body: "Done Wedding recap v8 (04_Collage_Recap_v8) is live on your review link.",
      category: "brain_reply",
      interruptionLevel: "active",
      threadId: "brain",
      collapseId: "brain-reply-turn-123",
      userInfo: { kind: "brain_reply", threadId: "brain", turnId: "turn-123" },
    })
  })

  test("formatNotificationExcerpt clamps long replies with ellipsis", () => {
    const out = formatNotificationExcerpt("a".repeat(250), 40)
    expect(out.length).toBe(40)
    expect(out.endsWith("…")).toBe(true)
  })

  test("createSurfaceTurn pushes for open PrGateCard and live EmailConfirmCard, never on updates or dry-run", () => {
    const pushes: ApnsPayload[] = []
    const turns = new Map<string, Turn>()
    const deps: A2UIEngineDeps = {
      appendTurn: (role, text, taskId = null, threadId = "brain", card): Turn => {
        const turn: Turn = { id: `t-${turns.size + 1}`, threadId, role, text, taskId, createdAt: Date.now(), card }
        turns.set(turn.id, turn)
        return turn
      },
      findTurn: (sid: string) => [...turns.values()].find((t) => t.card?.kind === "a2ui" && t.card.surfaceId === sid) ?? null,
      findAllTurns: (sid: string) => [...turns.values()].filter((t) => t.card?.kind === "a2ui" && t.card.surfaceId === sid),
      getTurn: (id: string) => turns.get(id) ?? null,
      setCard: (id: string, patch: Partial<NonNullable<Turn["card"]>>) => {
        const cur = turns.get(id)
        if (!cur || !cur.card) return null
        const next: Turn = { ...cur, card: { ...cur.card, ...patch } }
        turns.set(id, next)
        return next
      },
      broadcast: () => {},
      emitTurn: () => {},
      push: (p: ApnsPayload) => pushes.push(p),
    }

    const prBuilt = buildPrGateSurface({
      repo: "jaubut/claude-companion",
      number: 427,
      title: "Fix notifications pipeline",
      url: "https://github.com/jaubut/claude-companion/pull/427",
      headSha: "abcdef1234567",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      ciState: "green",
      reviewState: "approved",
      state: "open",
      deployRepo: "claude-companion",
      reason: "touches human-merge path",
    }, "pr-jaubut-claude-companion-427")
    expect(prBuilt.ok).toBe(true)
    if (!prBuilt.ok) return

    createSurfaceTurn({ surfaceId: prBuilt.surfaceId, text: prBuilt.text, messages: prBuilt.messages }, deps)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({
      title: "PR ready to merge: claude-companion#427",
      category: "a2ui",
      interruptionLevel: "active",
      collapseId: "a2ui-pr-jaubut-claude-companion-427",
      userInfo: { kind: "a2ui_pr_gate", repo: "jaubut/claude-companion", pr: "427" },
    })

    // Updating the card's dataModel must not send a second push.
    const patched = updateSurfaceData(prBuilt.surfaceId, "/pr/ciState", "green", deps)
    expect(patched.ok).toBe(true)
    expect(pushes).toHaveLength(1)

    // Live pending EmailConfirmCard pushes as time-sensitive.
    const emailBuilt = buildEmailConfirmSurface({
      to: "client@example.com",
      subject: "Invoice #42",
      body: "Attached is your invoice.",
      outboundId: "out-1",
      dryRun: false,
    })
    expect(emailBuilt.ok).toBe(true)
    if (!emailBuilt.ok) return
    createSurfaceTurn({ surfaceId: emailBuilt.surfaceId, text: emailBuilt.text, messages: emailBuilt.messages }, deps)
    expect(pushes).toHaveLength(2)
    expect(pushes[1]).toMatchObject({
      title: "Confirm email: Invoice #42",
      body: "To: client@example.com",
      category: "a2ui",
      interruptionLevel: "time-sensitive",
      userInfo: { kind: "a2ui_email_confirm", surfaceId: "outbound-out-1" },
    })

    // Dry-run email card and custom informational surfaces do not push.
    const dryBuilt = buildEmailConfirmSurface({
      to: "client@example.com",
      subject: "Preview only",
      body: "Dry run body",
      dryRun: true,
    })
    expect(dryBuilt.ok).toBe(true)
    if (!dryBuilt.ok) return
    createSurfaceTurn({ surfaceId: dryBuilt.surfaceId, text: dryBuilt.text, messages: dryBuilt.messages }, deps)
    expect(pushes).toHaveLength(2)

    expect(a2uiCardPushPayload({ id: "t-x", threadId: "brain", card: { kind: "a2ui", source: "app", surfaceId: "info-1" } }, { note: "hi" })).toBeNull()
  })

  test("notifyWorkerTerminal always pushes failures, pushes completions only when Brain is down", () => {
    const pushes: ApnsPayload[] = []
    const baseTask = {
      taskId: "4408b91e49c700f2",
      repo: "claude-companion",
      title: "Fix notifications",
      prUrl: "https://github.com/jaubut/claude-companion/pull/427",
      error: null,
      result: "All checks green",
    }

    // Completed while Brain is up → Brain's reply pushes, so no duplicate worker push.
    expect(notifyWorkerTerminal({ ...baseTask, status: "completed" }, { brainUp: true, push: (p) => pushes.push(p) })).toBe(false)
    expect(pushes).toHaveLength(0)

    // Completed while Brain is down/paused → fallback push fires so Jeremie is notified.
    expect(notifyWorkerTerminal({ ...baseTask, status: "completed" }, { brainUp: false, push: (p) => pushes.push(p) })).toBe(true)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({
      title: "PR ready: Fix notifications",
      category: "dispatch_task",
      interruptionLevel: "active",
      userInfo: { kind: "worker_completed", taskId: baseTask.taskId },
    })

    // Failed worker → always pushes even when Brain is up.
    expect(
      notifyWorkerTerminal({ ...baseTask, status: "failed", prUrl: null, error: "tests exited 1" }, { brainUp: true, push: (p) => pushes.push(p) }),
    ).toBe(true)
    expect(pushes).toHaveLength(2)
    expect(pushes[1]).toMatchObject({
      title: "Worker failed: Fix notifications",
      body: "tests exited 1",
      category: "dispatch_task",
      interruptionLevel: "active",
      userInfo: { kind: "worker_failed", taskId: baseTask.taskId },
    })

    expect(workerTerminalPushPayload({ ...baseTask, status: "running" })).toBeNull()
  })
})

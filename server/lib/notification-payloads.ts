import type { ApnsPayload } from "./apns"
import type { Turn } from "./orchestrator-chat"
import type { SupervisedTaskSnapshot } from "./worker-task"

// Pure APNs payload builders for Brain replies, actionable A2UI cards
// (PrGateCard / EmailConfirmCard), and headless worker terminal alerts.

/** Strip lightweight markdown noise, collapse whitespace, and clamp cleanly. */
export function formatNotificationExcerpt(raw: string, max = 180): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
  const chars = [...cleaned]
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("").trimEnd()}…`
}

/** APNs payload for a visible Brain assistant reply in the Brain thread. */
export function brainReplyPushPayload(turn: Pick<Turn, "id" | "text" | "threadId">): ApnsPayload {
  const threadId = turn.threadId || "brain"
  const body = formatNotificationExcerpt(turn.text, 180) || "New reply"
  return {
    title: "Brain",
    body,
    category: "brain_reply",
    interruptionLevel: "active",
    threadId,
    collapseId: `brain-reply-${turn.id}`.slice(0, 64),
    userInfo: { kind: "brain_reply", threadId, turnId: turn.id },
  }
}

/**
 * APNs payload for newly created actionable A2UI surfaces (open PrGateCard
 * waiting on merge approval, or live pending EmailConfirmCard). Returns null
 * for informational/custom surfaces or already-settled cards.
 */
export function a2uiCardPushPayload(
  turn: Pick<Turn, "id" | "threadId" | "card">,
  dataModel: Record<string, unknown>,
): ApnsPayload | null {
  const surfaceId = turn.card?.kind === "a2ui" ? turn.card.surfaceId : ""
  if (!surfaceId) return null
  const threadId = turn.threadId || "brain"

  const pr = dataModel.pr && typeof dataModel.pr === "object" ? dataModel.pr as Record<string, unknown> : null
  if (pr && typeof pr.repo === "string" && typeof pr.number === "number" && (pr.state === undefined || pr.state === "open")) {
    const repoShort = pr.repo.split("/").pop() || pr.repo
    const prTitle = typeof pr.title === "string" ? pr.title.trim() : ""
    const reason = typeof pr.reason === "string" ? pr.reason.trim() : ""
    const summary = prTitle && reason ? `${prTitle} — ${reason}` : prTitle || reason || "Waiting for your review"
    return {
      title: formatNotificationExcerpt(`PR ready to merge: ${repoShort}#${pr.number}`, 120),
      body: formatNotificationExcerpt(summary, 180),
      category: "a2ui",
      interruptionLevel: "active",
      threadId,
      collapseId: `a2ui-${surfaceId}`.slice(0, 64),
      userInfo: {
        kind: "a2ui_pr_gate",
        surfaceId,
        turnId: turn.id,
        threadId,
        repo: pr.repo,
        pr: String(pr.number),
      },
    }
  }

  const email = dataModel.email && typeof dataModel.email === "object" ? dataModel.email as Record<string, unknown> : null
  if (email && typeof email.subject === "string" && email.dryRun !== true && (email.state === undefined || email.state === "pending")) {
    const to = typeof email.to === "string" ? email.to.trim() : ""
    return {
      title: formatNotificationExcerpt(`Confirm email: ${email.subject}`, 120),
      body: formatNotificationExcerpt(to ? `To: ${to}` : "Tap to confirm or cancel", 180),
      category: "a2ui",
      interruptionLevel: "time-sensitive",
      threadId,
      collapseId: `a2ui-${surfaceId}`.slice(0, 64),
      userInfo: { kind: "a2ui_email_confirm", surfaceId, turnId: turn.id, threadId },
    }
  }

  return null
}

/** APNs payload for terminal headless worker runs (always on failure, or on completion when Brain is unavailable). */
export function workerTerminalPushPayload(
  task: Pick<SupervisedTaskSnapshot, "taskId" | "repo" | "title" | "status" | "prUrl" | "error" | "result">,
): ApnsPayload | null {
  const label = (task.title || task.repo || task.taskId.slice(0, 8)).trim()
  if (task.status === "failed") {
    return {
      title: formatNotificationExcerpt(`Worker failed: ${label}`, 120),
      body: formatNotificationExcerpt(task.error || `${task.repo} worker failed`, 180),
      category: "dispatch_task",
      interruptionLevel: "active",
      threadId: "brain",
      collapseId: `worker-${task.taskId}`.slice(0, 64),
      userInfo: { kind: "worker_failed", taskId: task.taskId, repo: task.repo, threadId: "brain" },
    }
  }
  if (task.status === "completed") {
    const prefix = task.prUrl ? "PR ready" : "Worker done"
    return {
      title: formatNotificationExcerpt(`${prefix}: ${label}`, 120),
      body: formatNotificationExcerpt(task.prUrl || task.result || task.repo, 180),
      category: "dispatch_task",
      interruptionLevel: "active",
      threadId: "brain",
      collapseId: `worker-${task.taskId}`.slice(0, 64),
      userInfo: { kind: "worker_completed", taskId: task.taskId, repo: task.repo, threadId: "brain" },
    }
  }
  return null
}

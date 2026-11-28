import { homedir } from "node:os"
import { join } from "node:path"
import { type Session, listSessions, markHeadlessSession, recordSession, removeSessionByKey, setSessionModel } from "./sessions"
import { workerAgentStatus } from "./worker-invocation"
import type { SupervisedTaskSnapshot } from "./worker-supervisor"

/**
 * Whether a recent agy conversation belongs to a supervised worker, so discovery / the agy poller must not card it as
 * `headless:agy:<id>`. A worker's cwd is its own worktree under ~/apps/wt, which also covers a conversation id the
 * worker already retired (placeholder, family switch, pruned finished task).
 */
export function workerOwnsConvo(id: string, cwd: string, sessions: Session[], home = homedir()): boolean {
  if (cwd.startsWith(join(home, "apps", "wt") + "/")) return true
  return sessions.some(
    (s) =>
      (!!s.herdrPane?.startsWith("headless:worker:") || s.herdrPane === "headless:brain" || s.taskId === "brain") &&
      (s.sessionId === id || s.cwd === cwd),
  )
}

/** Mark the headless Brain's IDs and purge duplicate `headless:agy:<id>` rows created in `brainDir`. */
export function purgePhantomBrainAgySessions(brainDir: string, currentSessionId?: string, agyConversationId?: string): void {
  if (currentSessionId) markHeadlessSession(currentSessionId)
  if (agyConversationId) markHeadlessSession(agyConversationId)
  for (const s of listSessions()) {
    if (s.herdrPane?.startsWith("headless:agy:") && (s.cwd === brainDir || (!!agyConversationId && s.sessionId === agyConversationId))) {
      removeSessionByKey(s.key)
    }
  }
}

/**
 * The drawer card of a headless worker task. One task = one live session: the supervisor registers the card under its
 * own uuid before agy / codex mint their conversation id (a family switch mints another), so once the task reports a
 * new id, every other headless record of the same task is retired.
 */
export function recordWorkerSession(task: SupervisedTaskSnapshot, pid: number | null, model: string): Session | null {
  markHeadlessSession(task.sessionId)
  const recorded = recordSession({
    cwd: task.worktree,
    agent: task.family,
    sessionId: task.sessionId,
    label: `${task.repo} · ${task.taskId}`,
    title: task.status === "running" && task.step ? `${task.title} · ${task.step}` : task.title,
    taskId: task.taskId,
    herdrPane: `headless:worker:${task.taskId}`,
    herdrAgent: task.builder,
    agentStatus: workerAgentStatus(task.status),
    pid: String(pid ?? process.pid),
    firstSeenAt: task.startedAt,
    model,
  }, { sessionIdConfirmed: true })
  if (!recorded) return null
  if (model) setSessionModel(recorded.key, model)
  for (const s of listSessions()) {
    if (s.key !== recorded.key && s.taskId === task.taskId && s.herdrPane?.startsWith("headless:")) removeSessionByKey(s.key)
  }
  return recorded
}

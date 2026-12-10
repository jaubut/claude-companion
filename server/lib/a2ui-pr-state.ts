import { type A2UIComponent, type A2UIEngineDeps, getSurfaceDataModel, updateSurfaceComponents } from "./a2ui"
import { findA2UITurn } from "./orchestrator-chat"
import type { HeadReview } from "./pr-review-ledger"

// PR Gate card state (CI rollup from `gh pr view` JSON, review state from the
// pr-flow ledger — the same read the merge gate makes) plus anti-forgery /
// readonly surface guards for outbound email and PR gate surfaces.

export interface GhCheck { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string }

function checkPassed(c: GhCheck): boolean {
  if (c.__typename === "StatusContext" || (c.state !== undefined && c.conclusion === undefined)) {
    return c.state === "SUCCESS"
  }
  return c.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(c.conclusion))
}

function checkFailed(c: GhCheck): boolean {
  if (c.__typename === "StatusContext" || (c.state !== undefined && c.conclusion === undefined)) {
    return ["FAILURE", "ERROR"].includes(String(c.state))
  }
  return (
    c.status === "COMPLETED" &&
    ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(String(c.conclusion))
  )
}

export function computeCiState(checks: GhCheck[], mergeable: string, mergeStateStatus: string): "green" | "pending" | "failed" {
  if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") return "failed"
  if (checks.some(checkFailed)) return "failed"
  if (checks.length === 0) return "pending"
  if (checks.every(checkPassed) && checks.some((c) => c.conclusion === "SUCCESS" || c.state === "SUCCESS")) {
    return "green"
  }
  return "pending"
}

/**
 * The card's review badge, mapped from the same ledger read the merge gate makes
 * (lib/pr-review-ledger.ts) so card and gate cannot disagree: a ledger APPROVE on
 * the head or a live `pr:approved-merge` row approves, a CHANGES row requests
 * changes, anything else is pending. Every tier, no file-list exemption.
 */
export function computeReviewState(review: HeadReview | null, ledgerApproved = false): "approved" | "changes_requested" | "pending" {
  if (ledgerApproved || review?.verdict === "APPROVE") return "approved"
  if (review?.verdict === "CHANGES") return "changes_requested"
  return "pending"
}

const RESERVED_OUTBOUND_ACTIONS = new Set(["email.confirm", "email.cancel"])
const RESERVED_PR_ACTIONS = new Set(["pr.merge", "pr.close", "pr.deploy", "pr.refresh"])

export const prSurfaceId = (repo: string, pr: number): string =>
  `pr-${repo.replace(/[^A-Za-z0-9_.-]/g, "-")}-${pr}`

export const isReservedAction = (name: string): boolean =>
  RESERVED_OUTBOUND_ACTIONS.has(name) || RESERVED_PR_ACTIONS.has(name)

export const backsOutbound = (model: Record<string, unknown>): boolean => {
  const email = model.email
  return !!email && typeof email === "object" && (email as Record<string, unknown>).outboundId != null
}

export const backsPrGate = (model: Record<string, unknown>): boolean =>
  model.pr !== undefined && model.pr !== null

/** Outbound-backed email cards are server-written only: the Brain may not patch, restyle or shadow one. */
export function isOutboundSurface(surfaceId: string, engine: A2UIEngineDeps = {}): boolean {
  if (/^outbound-/.test(surfaceId)) return true
  const turn = (engine.findTurn ?? findA2UITurn)(surfaceId)
  return turn?.card?.kind === "a2ui" && backsOutbound(getSurfaceDataModel(turn.card))
}

/** PR gate cards are server-hydrated only: the Brain may not patch, restyle or shadow one. */
export function isPrGateSurface(surfaceId: string, engine: A2UIEngineDeps = {}): boolean {
  if (/^pr-/.test(surfaceId)) return true
  const turn = (engine.findTurn ?? findA2UITurn)(surfaceId)
  return turn?.card?.kind === "a2ui" && backsPrGate(getSurfaceDataModel(turn.card))
}

export function checkSurfaceWriteGuard(
  surfaceId: string,
  engine: A2UIEngineDeps = {},
): "outbound_surface_readonly" | "pr_surface_readonly" | null {
  if (isOutboundSurface(surfaceId, engine)) return "outbound_surface_readonly"
  if (isPrGateSurface(surfaceId, engine)) return "pr_surface_readonly"
  return null
}

export function checkDataModelGuard(
  model: Record<string, unknown>,
): "outbound_surface_readonly" | "pr_surface_readonly" | null {
  if (backsOutbound(model)) return "outbound_surface_readonly"
  if (backsPrGate(model)) return "pr_surface_readonly"
  return null
}

export function checkComponentActionsGuard(
  components: A2UIComponent[],
): "outbound_surface_readonly" | "pr_surface_readonly" | null {
  for (const c of components) {
    const act = c.action?.name
    if (act && RESERVED_OUTBOUND_ACTIONS.has(act)) return "outbound_surface_readonly"
    if (act && RESERVED_PR_ACTIONS.has(act)) return "pr_surface_readonly"
  }
  return null
}

/** Synchronize PR Gate button labels and disabled flags across terminal transitions and refresh. */
export function syncPrGateButtons(
  surfaceId: string,
  state: "open" | "merged" | "closed" | "deployed",
  deployRepo?: string | null,
  engine: A2UIEngineDeps = {},
  reviewState?: "approved" | "changes_requested" | "pending",
): void {
  const isTerminal = state !== "open"
  const reviewBlocked = reviewState !== undefined && reviewState !== "approved"
  const components: A2UIComponent[] = [
    { id: "merge_btn", component: "Button", label: state === "merged" || state === "deployed" ? "Merged" : reviewBlocked ? "Review required" : "Merge PR", variant: "primary", action: { name: "pr.merge" }, disabled: isTerminal || reviewBlocked },
    { id: "close_btn", component: "Button", label: state === "closed" ? "Closed" : "Close PR", variant: "secondary", action: { name: "pr.close" }, disabled: isTerminal },
    ...(state === "deployed"
      ? [{ id: "deploy_btn", component: "Button" as const, label: "Deployed", variant: "secondary", action: { name: "pr.deploy", ...(deployRepo ? { context: { repo: deployRepo } } : {}) }, disabled: true }]
      : state === "open" && deployRepo
        ? [{ id: "deploy_btn", component: "Button" as const, label: `Deploy ${deployRepo}`, variant: "secondary", action: { name: "pr.deploy", context: { repo: deployRepo } }, disabled: false }]
        : []),
  ]
  updateSurfaceComponents(surfaceId, components, engine)
}

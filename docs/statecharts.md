# Companion Statecharts Reference

Baseline `stateDiagram-v2` specifications for Companion's stateful lifecycles.
When a PR adds a state, guard, retry, or self-heal branch to a stateful flow, update its diagram here alongside the code so reviewers verify transitions before reading handlers.

---

## 1. Supervised Worker Turn Lifecycle

**Code owners:** `server/lib/worker-supervisor.ts`, `server/lib/worker-turns.ts`, `server/lib/worker-turn-watch.ts`, `server/lib/worker-task.ts`, `server/lib/worker-stream.hot.ts`

Each supervised task (`dispatch/<taskId>`) tracks a persisted `WorkerTaskStatus` (`running | completed | failed | interrupted`) plus an append-only `turns[]` history (`WorkerTurn`).

```mermaid
stateDiagram-v2
    state "Reserving (inFlightDispatches + worktree lock)" as reserving
    state "Running (detached worker + watchTurn)" as running
    state "Turn Result Seen (closeTurn + 10s reapTimer)" as result_seen
    state "Reaping Lingering Process (SIGTERM -> SIGKILL)" as reaping
    state "Linking PR (deps.linkPr with handoffClaim)" as linking_pr
    state "Completed (receipt queued in outbox)" as completed
    state "Failed (error recorded + aborted job)" as failed
    state "Interrupted (caller stop or unattached restart)" as interrupted

    [*] --> reserving : dispatchTask() [valid taskId/repo/claim]
    reserving --> running : ensureWorktree() + openTurn() + spawnWorker()
    reserving --> failed : spawn throws / worktree error

    running --> running : stdout delta/step/plan [applyProgressEvent, 1h check-in]
    running --> result_seen : NDJSON result / turn.completed [closeTurn, armReap]
    result_seen --> running : post-result stdout activity [cancel reapTimer, openTurn]
    result_seen --> reaping : reapGraceMs (10s) elapsed [lingered = true]

    running --> linking_pr : onExit(code=0) [prUrl && prLinkBound && handoffClaim]
    result_seen --> linking_pr : onExit(code=0) [prUrl && prLinkBound]
    reaping --> linking_pr : onExit [lingered && prUrl && prLinkBound]
    linking_pr --> completed : linkPr() settled -> status=completed

    running --> completed : onExit(code=0) [no bound PR link needed]
    result_seen --> completed : onExit(code=0) [no bound PR link needed]
    reaping --> completed : onExit [lingered preserves turn report]

    running --> failed : onExit(non-zero) / turn.failed / timeoutS / 30m idle silence
    running --> interrupted : interruptTask() [SIGTERM -> SIGKILL]

    running --> running : Companion restart [logFile.out present -> attachDetachedWorker]
    running --> completed : Companion restart [last turn already ended completed]
    running --> interrupted : Companion restart [open turn without attachable log]

    completed --> reserving : follow-up dispatchTask() [turnCount + 1, --resume]
    failed --> reserving : retry dispatchTask() [turnCount + 1]
    interrupted --> reserving : resume dispatchTask() [turnCount + 1]
```

### Key Guardrails & Invariants
- **Synchronous reservation before `await`:** `inFlightDispatches` and `inFlightWorktrees` are claimed synchronously at the top of `dispatchTask()` and `interruptTask()`; concurrent dispatches return `409 task_already_running`.
- **Claim-bound resume:** A task with `prLinkBound === true` refuses follow-up dispatches without the matching `handoffClaim` (`409 claim_required`) before mutating state or touching git.
- **PR link precedes `completed`:** When a bound worker reports a `prUrl`, `deps.linkPr` runs *before* `status` flips to `completed`, ensuring `await_task` callers and the PR shepherd observe the linked task origin immediately.
- **No-PR worktree hygiene:** A `completed` turn with no `prUrl` checks `worktreeDirtyPaths`: clean worktrees close under `withReservation`; dirty worktrees stay on disk and append a warning to the outbox receipt. Sweeps also close PR-less `failed` / `interrupted` worktrees after 24 hours, using the same cleanliness and pushed-HEAD guards; only known regenerable ignored directories are exempt.

---

## 2. A2UI PR Gate & Outbound Email Card Lifecycles

**Code owners:** `server/lib/a2ui.ts`, `server/lib/a2ui-actions.ts`, `server/lib/a2ui-pr-state.ts`, `server/lib/outbound.ts`

All reserved A2UI actions (`POST /api/brain/a2ui/action`) pass three shared front-door gates before entering surface handlers:
1. **Readonly surface write guard (`checkSurfaceWriteGuard`):** `pr-*` and `outbound-*` surfaces are server-authored only; Brain attempts to patch or shadow them return `pr_surface_readonly` / `outbound_surface_readonly`.
2. **Strict `(turnId, surfaceId)` pin:** Reserved actions require `getTurn(turnId)` to own `surfaceId` (`404 surface_not_found` otherwise).
3. **`actionKey` idempotency + in-flight coalescing:** Cached keys on `turn.card.actionKeys` replay `200 { ...cached, replay: true }`; concurrent identical taps join `inFlightActions.get("${turnId}:${actionKey}")`.

### 2A. PR Gate Card (`surfaceId: pr-<repo>-<n>`, `/pr/state`)

```mermaid
stateDiagram-v2
    state "open (Merge / Close enabled)" as open
    state "review_blocked (Merge disabled)" as review_blocked
    state "merged (Deploy enabled if deployRepo)" as merged
    state "closed (all buttons disabled)" as closed
    state "deployed (all buttons disabled)" as deployed
    state "deploy_requested (Brain deploy turn queued)" as deploy_req

    [*] --> open : POST /hooks/brain/ui [hydratePrGateData: open]
    [*] --> merged : POST /hooks/brain/ui [hydratePrGateData: merged]
    [*] --> closed : POST /hooks/brain/ui [hydratePrGateData: closed]

    open --> open : pr.refresh [still OPEN on GitHub]
    open --> merged : pr.refresh [GitHub state MERGED]
    open --> closed : pr.refresh [GitHub state CLOSED]

    open --> review_blocked : stuck sweep [same-head approval lost -> update reviewState + disable Merge]
    review_blocked --> open : stuck sweep [current-head approval restored -> enable Merge]
    review_blocked --> review_blocked : pr.refresh [still unapproved, Merge stays disabled]

    open --> merged : pr.merge [headSha matches && no current-head CHANGES && (review APPROVE || live pr:approved-merge) && mergeGate ok -> gh pr merge]
    open --> open : pr.merge [409 not_approved / head_moved / base_moved / gate_unavailable, or 403 gate stop]
    review_blocked --> review_blocked : pr.merge [no approval or current-head CHANGES -> 409 not_approved]
    open --> merged : pr.merge self-heal [not_open + liveState == MERGED, replay=true]
    open --> closed : pr.merge self-heal [not_open + liveState == CLOSED -> 409]

    open --> closed : pr.close [closeDeadPr ok]
    open --> closed : pr.close self-heal [not_open + liveState == CLOSED, replay=true]
    open --> merged : pr.close self-heal [not_open + liveState == MERGED -> 409 already_merged]

    merged --> merged : pr.merge [idempotent terminal replay=true]
    merged --> merged : pr.close [409 not_open, buttons resynced]
    closed --> closed : pr.close [idempotent terminal replay=true]

    merged --> deployed : pr.deploy [isDeployRepo && autoDeploy.deployNow ok]
    merged --> merged : pr.deploy [deployNow failed -> 409]
    merged --> deploy_req : pr.deploy [manual deploy repo -> appends Brain user turn]
```

Automatic stuck-card candidates create no surface while unapproved. Persisted in `brain_kv`, at most 30 candidates retain their original expiry and last-attempt time across restarts; the existing stuck sweep retries them serially every three minutes for seven days, emitting on current-head approval and revoking a same-head surface if approval is later lost. Terminal and tainted PRs are untracked.

### 2B. Outbound Email Card (`surfaceId: outbound-<id>`, `/email/state` + `outbound_actions.status`)

```mermaid
stateDiagram-v2
    state "pending (store: proposed)" as pending
    state "sending (store: sending, CAS claimed)" as sending
    state "sent (store: sent, messageId recorded)" as sent
    state "cancelled (store: rejected)" as cancelled
    state "confirmed (dryRun / draft-only turn queued)" as confirmed

    [*] --> pending : produceOutbound() + createSurface [SHA-256 payloadHash]

    pending --> cancelled : email.cancel [cardShowsRecord && store.reject CAS]
    pending --> pending : email.cancel / email.confirm [hash mismatch -> 409 stale_version]
    pending --> pending : email.confirm [policyRefusal -> 422 refused]

    pending --> sending : email.confirm [cardShowsRecord, optional updateCc re-hash, store.claim CAS]
    sending --> sent : gmailSender() ok [store.markSent + orchestrator receipt turn]
    sending --> pending : gmailSender() throws [store.release -> proposed, /email/error set, 502 send_failed]

    pending --> confirmed : email.confirm [dryRun or draft card without outboundId]

    sent --> sent : email.confirm / email.cancel [409 already_decided, syncs /email/state=sent]
    cancelled --> cancelled : email.confirm / email.cancel [409 already_decided]
    confirmed --> confirmed : email.confirm / email.cancel [409 already_decided]
```

### 2C. A2UI v2 Local Client State (`/ui/*`) Across Progressive Streaming

**Code owners:** `server/lib/a2ui-catalog-v2.ts`, `client/src/hooks/useA2UISurface.ts`

```mermaid
stateDiagram-v2
    state "Hydrated (server dataModel + /ui/* defaults)" as hydrated
    state "Streaming (incoming updateDataModel / updateComponents)" as streaming
    state "UserMutated (/ui/* dirty keys owned by client)" as mutated
    state "Submitted (actionKey sent, pending/settled)" as submitted

    [*] --> hydrated : createSurface [seed missing /ui/* defaults only]
    hydrated --> streaming : WS updateDataModel / updateComponents
    streaming --> hydrated : non-/ui/* patch applied [layout + data updated]

    hydrated --> mutated : client interaction (Tab / Disclosure / DataTable checkbox / sort)
    mutated --> mutated : local /ui/* pointer update [instant, no server round-trip]
    mutated --> streaming : incoming server patch during interaction
    streaming --> mutated : mergeServerDataModelPreservingUi [server data merged, existing /ui/* preserved]

    mutated --> hydrated : explicit reset (forceResetUi=true or Reset action)
    mutated --> submitted : primary Button action [resolved /ui/* context + actionKey]
    submitted --> mutated : user toggles row/tab again [clears local submitted state]
```

**Invariants:**
- Server `updateDataModel` patches outside `/ui/*` merge freely without touching `model.ui`.
- Server patches under `/ui/*` only seed missing keys unless `forceResetUi: true` is explicitly requested, guaranteeing interactive tabs, disclosures, and checkboxes survive progressive streaming.
- Component updates (`updateComponents`) reconcile by stable component `id` without resetting client `/ui/*` state.

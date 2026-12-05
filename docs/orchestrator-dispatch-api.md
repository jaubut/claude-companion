# Orchestrator ↔ notes DB dispatch API

Change Plan: orchestrator-one-queue (STATE.md, 2026-10-03). Notes DB `tasks` is the one
work queue; the Companion reads it (P1), files and steers it (P2), triages it
from #Body (P3). Every filing is `pending` until the dashboard release stamp (see One work stream).
All routes sit behind the `/api/*` bearer gate. The phone never sees the notes DB token.
Every field below is additive: decode permissively, absent = null.

## Task DTO

Inside `task` of the `orchestrator_task` frame, in `tasks[]` of `GET /api/orchestrator/thread`,
and in `GET /api/orchestrator/task/<id>`.

```json
{
  "taskId": "notes DB id (32-hex, or a dashed UUID for dashboard-made tasks) | 8-char local id",
  "threadId": "channel id (linked channel, else general)",
  "prompt": "task title",
  "cwd": "project title for source=dispatch (display only); local cwd otherwise",
  "reasoning": null,
  "status": "queued|dispatched|running|done|error|proposed|rejected|cancelled",
  "logTail": "PR <url> · <verdict>",
  "sessionKey": null,
  "tmuxSession": null,
  "createdAt": 1759485600000,
  "updatedAt": 1759492800000,
  "source": "dispatch|local|proposal",
  "dispatchStatus": "pending|queued|running|blocked|pr|completed|failed|cancelled|null",
  "agent": "builder",
  "noteId": "projects/2026-01-01-dash",
  "projectTitle": "TLS Dashboard",
  "prUrl": "https://github.com/o/r/pull/7",
  "resultRef": "RES-AB12",
  "blocker": "reason (blocked/failed only)",
  "done": false,
  "owner": "zettlab | companion:<host>",
  "mode": "headless|live",
  "localTaskId": "live only: the 8-char local worker id",
  "tmuxSocket": null,
  "stage": "queue|dispatch|builder|shepherd|merged|blocked|failed|cancelled|null",
  "shepherd": { "ci": "pending|passing|failing|none", "review": "pending|approved|changes|none", "parked": true, "parkedReason": "touches migrations" },
  "mergedAt": 1759496400000,
  "prNumber": 7
}
```

`stage`, `shepherd`, `mergedAt` and `prNumber` are `source:"dispatch"` only and optional (absent
on local tasks and from older servers) — see [Pipeline stage](#pipeline-stage).

- `pr` = notes DB `completed` with a PR URL.
- Legacy `status` for `source:"dispatch"`: pending→queued, queued→queued, running→running,
  completed/pr→done, blocked/failed→error, cancelled→cancelled.
- `prUrl` / `resultRef` need the P0 notes DB columns; until then they are null
  (the detail route falls back to the result note whose banner names the task).
- Takeover tasks (`owner` = `companion:takeover:<name>`; slice B removes them) are listed once, as their notes DB row, with
  `mode:"live"` plus the session's `sessionKey` and `localTaskId`
  (null until the spawn is recorded). `orchestrator_worker_output` frames and the worker's reply
  turn are tagged with `localTaskId`. `logTail` falls back to the worker's final pane snapshot.
  The local worker row is never listed on its own, and on the wire it reads `status:"filed"`
  (the proposal card leaves).
- Local tasks keep every field they had, except `tmuxSession` and `tmuxSocket`, which are always
  null since herdr Stage 3b (shipped apps decode them; removed after one iOS release); `source` is
  `proposal` for proposed/rejected/filed, else `local`; `mode` is `live` (tmux worker).
- Proposals (P2) also carry `noteId` / `agent` (the brain's validated pick, else null),
  `title`, and `dispatchTaskId` (the notes DB id once approve started; set on `filed`).
  Status `filed` = handed to the notes DB. The server sends one `orchestrator_task` frame with
  `status:"filed"` (the card leaves: `isPending` is false) and then the notes DB task's own
  frame. `/thread` never lists `filed` rows; their notes DB task is listed instead.

## Pipeline stage

The Brain Queue graph (Queue → Dispatch → Builder → Shepherd → Merged, plus Blocked / Failed /
Cancelled) reads `stage`, which the server derives in `server/lib/dispatch-stage.ts`
from the notes DB row and the PR shepherd's `agent_activity` ledger:

| Notes DB row | `stage` |
|---|---|
| `queued` | `queue` |
| `running`, headless, `dispatch_run_id` NULL (dispatch-run claimed it; the runner has not reported start through `dispatch.sh <id> running`) | `dispatch` |
| `running` with a run id, or a live row (`owner` = `companion:<host>`, its own runner) | `builder` |
| `completed` + PR URL, `done=0` | `shepherd` |
| `completed` + PR URL, `done=1` with an `outcome:merged` ledger row | `merged` + `mergedAt` |
| `completed` + PR URL, `done=1`, no `outcome:merged`, ever parked (`pr:needs-human` row; still parked, or approved / unparked but not merged yet) | `shepherd` |
| `completed` + PR URL, `done=1`, no `outcome:merged`, never parked (a manual merge with no ledger row) | `merged` + `mergedAt` = `updated_at` |
| `completed` without a PR (research / note results) | `merged`, no `prNumber` and no `mergedAt` |
| `blocked` / `failed` / `cancelled` (a closed PR → `cancelled`, dispatch-reconcile) | same name |
| unknown / NULL | `null` |

- `prNumber`: parsed from `prUrl`, present whenever a GitHub PR URL is set.
- `mergedAt` (epoch ms): the `outcome:merged` row's `ts`, else the row's `updated_at` (a manual merge
  with no ledger row). Use it to tell a merge from a no-PR completion.
- `shepherd` (stage `shepherd` only), from the task's newest `pr:*` rows:
  - `ci`: newest `pr:local-gates` (`tests` / `build`): any `fail` → `failing`, else any `pass` →
    `passing`, both `none` → `none`; no row yet → `pending`. GitHub check runs are not polled.
  - `review`: newest `pr:review` / `pr:flow-round` / `pr:approved-merge`: `APPROVE` (a round with findings
    counts as `CHANGES`) or Jeremie's live approval → `approved`
    (an approval older than 7 days → `pending`),
    `CHANGES` → `changes`, `UNVERIFIED` / `UNKNOWN` → `none`; a legacy round with no verdict and no
    findings, or no row yet → `pending`.
  - `parked`: a `pr:needs-human` newer than every `pr:unpark` and every live `pr:approved-merge`
    (approval TTL 7 days, `approvedAt` else `ts`, same rule as Needs you). An expired approval parks again.
    `parkedReason` = its reason without the cascade's ` · Opus: …` brief (absent when not parked).
- The ledger is read once per poll, in two parameterized queries (the tasks' rows, then their PRs'
  `pr:flow-round` rows keyed by url). If that read fails, the poll still succeeds and keeps the last ledger.
- `counts` / `queue.dispatch` add `failed` (open failed tasks) and `mergedToday` (PR merges whose
  `mergedAt` falls on today, in `COMPANION_TASKS_TZ`, default America/Toronto).
- A change that only touches the ledger (a new park, an approval, an approval expiring) re-sends the task's
  `orchestrator_task` frame on the next poll when its derived `stage` / `shepherd` / `mergedAt` / `prNumber` change.
  It posts no thread turn and no push. The first poll of a boot only records the derived fields.

## Frames

| frame | shape | when |
|---|---|---|
| `orchestrator_task` | `{task: TaskDto}` | local transition, or a notes DB task whose `(dispatch_status, updated_at, done, pr_url, dispatch_run_id, owner)` changed since last seen; re-sent for a note's tasks when its channel link changes |
| `orchestrator_channel` | `{channel: Channel}`; Channel gains `noteId, noteTitle, noteRef, counts{queued,running,blocked,pr,failed,mergedToday}` | channel create/link, or its dispatch counts changed |
| `orchestrator_queue` (new) | `{queue: {cap, live, queued, dispatch:{queued,running,blocked,pr,failed,mergedToday}}}` | after a poll that changed any of it |
| `orchestrator` | `{turn}` | a notes DB task moved into blocked / pr / completed / done: one turn in the owning channel, `turn.taskId` = the notes DB id |

Status flows from the record: the server polls the notes DB every 20 s; `POST /hooks/dispatch-event`
only triggers a poll. The announce cursor persists in sqlite (`dispatch_seen`), so a restart
never re-announces. Blocked / PR transitions push (category `dispatch_task`,
`userInfo {kind:"dispatch_task", taskId, channel}`) only on a host with
`COMPANION_DISPATCH_PUSH=1`, never on the first poll after boot, at most 3 per poll.

## Channel ↔ project

- At most one non-archived channel per `noteId`. A linked channel lists its note's agent tasks.
- `general` lists agent tasks of unlinked notes. `body` lists blocked tasks across all notes
  (their `threadId` stays the owning channel). `general` and `body` cannot be linked.

## Routes

| route | response |
|---|---|
| `GET /api/orchestrator/thread?channel=` | `{channel, channels[], turns[], tasks[], queue:{cap,live,queued,dispatch}}`; `tasks` = local rows + the channel's notes DB tasks from the last poll (never blocks on the notes DB) |
| `GET /api/orchestrator/channels` | `{channels[]}` with `counts` |
| `GET /api/orchestrator/task/<id>` | `{ok, task, description, result?:{ref,title,excerpt(≤4000)}, activity:[{action,summary,ts}](≤20)}`; 404 `no such task` |
| `POST /api/orchestrator/channels/<id>/link` `{noteId: string\|null}` | `{ok, channel}`; 409 `note_linked_elsewhere`; 404 unknown channel/note; 400 bad body or system channel |
| `GET /api/orchestrator/projects[?fresh=1]` | `{projects:[{noteId, ref, title, openAgentTasks}]}`, active `projects/` notes, 5-min cache |
| `GET /api/orchestrator/pipeline` | `{items:[PipelineItem], generatedAt}` (epoch ms), see [Pipeline list](#pipeline-list) |
| `POST /hooks/dispatch-event` `{taskId?}` | 202 `{ok:true, polled:bool}`; a nudge inside 2 s arms one trailing poll. Loopback peer (dispatch.sh → 127.0.0.1) needs no header; any other peer needs the bearer, else 403 |

Errors: any notes DB (GCP `tls-sqld`) failure → 503 `{ok:false, error:"tls_sqld_unreachable"}`; never the SQL.

## Pipeline list

`GET /api/orchestrator/pipeline` (one work stream, slice D; `server/lib/pipeline.ts`) is one list of agent tasks with ONE state each. It reads the notes DB on every call, not the poller cache. It returns the same rows as the poller: `assignee LIKE 'agent:%'` or `'handoff'` with a status (a handoff row has none until the relay's ACK), open, or touched in the last 7 days, newest first, at most 300. The PR shepherd verdict comes from the `pr:*` / `outcome:merged` ledger, the same one the [pipeline stage](#pipeline-stage) uses.

`PipelineItem = {id, title, agent, noteId, state, prUrl, shepherd, updatedAt, approveUrl?}`

| tasks row | `state` |
|---|---|
| `pending` | `pending_approval` + `approveUrl` (dashboard `/tasks?task=<id>`, the release stamp) |
| `queued` | `queued` |
| `running` | `running` |
| `completed` + PR not merged (stage `shepherd`) | `pr_open` + `shepherd` `{ci, review, parked, parkedReason?}` |
| `completed` + PR merged (`outcome:merged`, or done=1 and never parked), or `completed` without a PR | `merged` |
| `blocked` / `failed` / `cancelled` | the same name |

`shepherd` is null except on `pr_open`. A row with an unknown `dispatch_status` is left out. The endpoint is read-only. The dashboard stamp stays the only way to approve.

## Write path (P2)

Every write is one named, guarded compare-and-set in `server/lib/dispatch-tasks.ts`
(`UPDATE … WHERE id=? AND (<expected states>)`; 0 rows → 409, nothing written) plus one
`agent_activity` row: `action "dispatch:<state>"`, `meta {source:"companion", host, channel, from, op?}`.
There is no generic SQL route. Approve, cancel, requeue and unblock honour `Idempotency-Key`
(a replay within 24 h returns the first success with `Idempotent-Replayed: true`).

| route | body | 200 | errors |
|---|---|---|---|
| `POST /api/orchestrator/proposal/<id>/approve` | optional `{agent?, noteId?}` | `{ok, taskId, status:"queued"|"pending_approval", dispatchTaskId, approveUrl?, replay}` (`queued` for a tap on his own conversation's proposal) (replay=true when it was already filed: same id, no new row) | 404 `no such proposal` · 409 `not proposable (status X)` · 422 `no_project` (no brain pick, no `noteId`, unlinked channel) · 400 `unknown_agent` · 404 `no such note` · 503 `tls_sqld_unreachable` (the proposal stays `proposed` and can be retried) |
| `POST /api/orchestrator/proposal/<id>/reject` | — | `{ok, taskId, status:"rejected"}` | 404 · 409. Never reaches the notes DB |
| `POST /api/orchestrator/task/<id>/cancel` | — | local id: `{ok, taskId, status:"cancelled"}` (tmux kill, as before). Notes DB id: `{ok, taskId, status:"cancelled", task}`. Allowed from pending / queued / blocked / failed; sets `done=1` | 409 `{ok:false, error:"running_on_<owner>", owner, dispatchStatus:"running", task}` for a running task · 409 `{ok:false, error:"conflict", dispatchStatus, owner, task}` when not cancellable or another writer moved it first (`task` = the current, unchanged row) · 404 `no such task` · 503 |
| `POST /api/orchestrator/task/<id>/requeue` | — | `{ok, task}` (`dispatchStatus:"queued"`, `done:false`) | from blocked / failed / cancelled / completed-not-done only; same 409 / 404 / 503 shapes. Local ids → 409 |
| `POST /api/orchestrator/task/<id>/unblock` | `{answer: string, 1..4000 chars after trim}` | `{ok, task}` | 400 `answer must be 1..4000 chars` · 409 `conflict` unless blocked · 404 · 503 |
| `POST /api/orchestrator/channels` | `{name, cwd?, noteId?}` | `{ok, channel}` (with `noteId, noteTitle, noteRef, counts`) | 400 `name required` / bad `noteId` · 404 `no such note` · 409 `note_linked_elsewhere` (nothing created) · 503 |
| `POST /api/orchestrator/dispatch` | `{prompt, channel?, noteId?, agent?, title?}` | `{ok, taskId, dispatchTaskId, status:"queued"}`: files one notes DB task as origin `jeremie` (`pending_approval` + `approveUrl` on a schema without `origin`) | 422 `no_project` · 400 `unknown_agent` · 404 · 503 |

- **Requeue** resets what `dispatch.sh <id> queued` resets: `done=0`, run id, started / completed
  times, blocker, owner, result ref, PR URL.
- **Unblock** is one UPDATE: it appends `"\n\n[unblock YYYY-MM-DD] <answer>"` (UTC date) to
  `description` and requeues. dispatch-run puts `description` into the worker's brief, so
  the next run reads the answer.
- **Agents:** `agent` is checked against `~/.claude/agents/*.md` plus `claude`. The
  `agent:` prefix is stripped, and dispatch-run's aliases apply (`build` and `frontend-design` → `builder`;
  `seo-audit` and `business-profiler` → `claude`). Default `builder`.
- **Target note on approve:** body `noteId`, else the brain's pick (only if it is one of the active
  projects), else the channel's linked note.
- After every Companion write the task's `orchestrator_task` frame and the counts
  (`orchestrator_channel` / `orchestrator_queue`) go out at once, plus one turn in the owning
  channel: `cancelled …`, `requeued …`, `unblocked … Answer: …`, `filed [id] → agent …`.
- **No auto-dispatch** (one work stream Q3): every brain proposal waits for a tap. The
  `POST .../channels/<id>/auto` toggle is gone (400 `unknown action`), and `Channel` no longer
  carries `autoDispatch`. Companion runs no local workers, so `queue.cap` is `0`.

## #Body triage (P3)

- `GET /api/orchestrator/thread?channel=body` adds `vitals`. It is `null` when the Body read
  fails or takes longer than 1.5 s:
  ```json
  {"line":"43 components: 38 ok · 1 failing · 1 dead · 2 dormant · 1 unknown — 2 tasks blocked",
   "summary":{"ok":38,"warning":0,"failing":1,"dead":1,"crash_loop":0,"dormant":2,"stopped":0,"unknown":1,"total":43},
   "worst":"dead","problems":2,"blockedTasks":2,"generatedAt":"2026-10-03T12:00:00.000Z"}
  ```
  `worst` ranks dead > crash_loop > failing > warning > unknown > stopped > dormant > ok; `problems` is
  dead + crash_loop + failing (`warning` is never a problem). Other channels have no `vitals` key. The live counts come from
  the `body` channel's `counts` (blocked tasks across every note) and `orchestrator_queue`.
- **`body_alert` banner** (frame unchanged, see `body-api.md`):
  `{type:"body_alert", alert:{component_id, severity, title, message, state, from_state, at}}`.
  Show a banner on any screen: critical in red, warning in amber, info in neutral. Tapping it opens
  #Body. The same alert also arrives as an `orchestrator` turn in `body`, so the banner is
  only a pointer. Refresh `vitals` by re-reading `/thread?channel=body` when a banner
  arrives or the channel opens.
- **Brain context.** Every message gets the channel's dispatch digest (≤ 800 chars): counts, then
  the 5 longest-blocked tasks with their reasons. #Body's digest covers every project.
  #Body (and health questions anywhere) also get the Body digest.

## One work stream (filing)

Every Companion write that starts work files ONE notes DB row, never `running`. Jeremie's own work
(typed `POST .../dispatch`, or an approve tap on a proposal from his own conversation) is filed
`origin='jeremie'`, `dispatch_status='queued'`: dispatch-run claims it directly. Everything else
(#Body proposals and agents, Opus rescopes) has no trusted origin, defaults to
`unknown` and is filed `pending` (ledger `dispatch:pending`, meta `op:"file"`). Jeremie releases it
on the dashboard `/tasks` (task_stamps `release` stamp, MFA), which moves it to `queued`.
Responses carry `status:"queued"`, or `status:"pending_approval"` plus `approveUrl` =
`<COMPANION_DASHBOARD_URL>/tasks?task=<id>`. On a schema without `origin`, everything is `pending`. A #Body fix card for a Mac component is
filed with `requires_host='mac'` (when the column exists), so only the Mac's dispatch-run claims
it (docs/one-stream-plan.md, Q1). Live mode (P4: `mode:"live"`, `claimLive`, the tmux worker) is
gone. A `mode` field is ignored.

## Non-interactive sessions stay out of the drawer

Any agent spawned without a human at the keyboard (headless workers, weft programs, cron scripts) exports
`COMPANION_HEADLESS=1` (plus `COMPANION_ORIGIN=<spawner>`, for logs). `lib/worker-invocation.ts` `buildWorkerEnv` sets it
for every worker family. The server reads the marker from the agent's process env (`lib/dispatch-worker.ts`): discovery
never registers that process and its hooks register, push and ask nothing (`lib/worker-hook-gate.ts`).

- **weft flows:** set it in the env of every step that runs `claude -p`, `codex exec` or `agy -p`, e.g.
  `env COMPANION_HEADLESS=1 COMPANION_ORIGIN=weft agy -p …`. A `claude -p` without it still shows up while it runs.
- `agy -p` conversations are also caught after the process exits: a conversation with no user-input step
  (`last_user_input_step_index = -1`) is print mode and never becomes a `headless:agy:` thread.
- A worker task's session id is recorded as headless (`markHeadlessSession`), so a resumed gemini worker's
  conversation does not come back as a thread once its card is gone.
- The only drawer row a worker gets is its card (`headless:worker:<taskId>`). Its status follows the task: `busy` while
  running, `idle` otherwise. The card leaves 1 h after the task finished.
- `lib/session-archive.ts` archives idle sessions after 24 h without activity and ended rows 24 h after they ended,
  never the Brain, Brain · Boost or a lead. The first pass at boot is the one-time prune after a deploy.

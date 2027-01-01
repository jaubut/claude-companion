# STATE — Claude Companion: Single-Thread Orchestrator (PRJ-OR1T)

Last updated: 2026-12-07

## Active Decisions

### Kimi journals join the common feed (2026-12-07)
**Choice:** `lib/kimi-feed.ts` polls recent `~/.kimi-code/sessions/<workspace>/<id>/agents/main/wire.jsonl` journals into the existing FeedEvent contract, registers headless Kimi sessions, and backfills their history. Discovery also recognizes interactive `kimi` processes and binds the exact session id from its open files. Internal injected reminders are not user prompts; stable journal ids make live polling and history replay idempotent.
**Why:** the all-agent iOS Activity feed cannot be complete while Kimi has no session discovery or transcript producer.
**Verify:** `server/lib/kimi-feed.test.ts`, discovery/backfill/feed-contract tests, `bun run typecheck`, `bun run lint`. Live service ingestion is checked after restart; no feed schema or iOS fixture change is needed.

### Integration tests run on tls-test, nothing else (2026-11-07, task 069fc796)
**Choice:** `tls-test` is a copy of the notes DB with production's schema and no production data. A bunfig preload (`lib/turso-test-preload.test-util.ts`) refuses any `TURSO_TEST_URL` but that exact host before a test file loads, replaces production's env, and wraps `globalThis.fetch` so no other `*.turso.io` host is reachable. `TURSO_TEST_REQUIRED=1`, set only by CI's `integration` job, turns missing vars into a refusal. A run owns one note and deletes only under it. `scripts/turso-test-schema.ts` syncs from one fixed `sqlite_master` read through `turso db shell`, run by hand; its write path goes through the same allowlist.
**Why:** tests that talk to the notes DB were stubs, and the hand-copied DDL had drifted (real `notes` has `folder` and `filename NOT NULL`). `turso.ts` defaults to production's URL, so a test that lost its stub could reach it from a dev host.
**Rejected:** committing the full DDL (the repo is public; only the four tables tests touch are in `lib/turso-test-schema.sql`); a production token for the script (the CLI read is enough); a database per run (needs a platform token in CI); a lock row (serializes runs, stale after a crash); loopback sqld (`TURSO_IT_URL`, replaced).
**Rotate the token:** `turso db tokens invalidate tls-test -y`, then `turso db tokens create tls-test | gh secret set TURSO_TEST_AUTH_TOKEN -R jaubut/claude-companion`. An expired or revoked token reds `integration` with `tls-test token rejected`.
**Revisit if:** `--check` gets a nightly home (tls-test can lag production until then), `turso.ts` changes transport, or the shepherd learns to treat a notes DB outage as infra.

### bin/task-cancel: the brain cancels tasks it proposed, never a running one (2026-11-07, task 40c8a551)
**Choice:** `POST /hooks/brain/task-cancel` cancels `queued`, `blocked` or `failed` rows only, by one compare-and-set on status, assignee, owner and PR URL, in one `tursoTx` with its `agent_activity` row. "The brain proposed it" = the local proposal row for the notes DB id has thread `brain` and status `filed`. A card or the resolver can only requeue a row still at the status it read (`requeueTask` `from`); Jeremie's direct Retry stays the undo.
**Why:** PR #260 judged whether a running task's worker was alive, and no lease exists to prove it. `tasks` has no proposer column and brain filings carry origin `jeremie`, so the notes DB row can't say who proposed it.
**Rejected:** a liveness check on running tasks; `updated_at` in the compare-and-set (second resolution); the description marker or ledger `channel` as proof (forgeable); reusing `cancelDispatchTask` (accepts `pending`, split ledger); refusing Jeremie's Retry (a wrong cancel could only be undone from a shell).
**Revisit if:** workers get a lease (running becomes cancellable), `tasks` gets a proposer column, or `dispatch.sh <id> queued` starts refusing cancelled rows.

### Companion merges call the merge gate, approved: false (2026-11-07, stage D first slice, task 1e455014)
**Choice:** `lib/merge-gate.ts` `mergeGate()` is the one call before any `gh pr merge` here: bin/pr-merge, the tap, and the Opus resolver behind it. It imports `pr-gate.ts`, `dep-lane.ts`, `pr-shepherd-policy.ts` and `client-origin.ts` from `toolsDir()` as `?v=<max mtime>`, runs self-check vectors on every call, and reads head, labels, files, origin and the diff live under a 20 s budget. Stops are 403 named after the stop; `gate_unavailable` and `head_moved` are 409. It runs before `recordApproval`, and the tap merge is pinned with `--match-head-commit`. On the tap, either readiness read at another head is 409 `head_moved`, hold or not. `retiredPark` never retires a reason containing `human merge`. Each caller compares the gate's base name at its last read before the merge, because a retarget changes the diff, not the head; a retarget after that read stays a ceiling, since GitHub has no pin for the base. A client that has left gets no merge either (`req.signal`, checked right before `gh pr merge`), and a request that outlives the client past that check can't be stopped.
**Why:** only the shepherd's train called the gate, so bin/pr-merge and the tap could land what the train refuses, and `RETIRED_PARK` retired C-017 parks. `approved: false` because the tap can't prove a human: the resolver shares `execute` and `by` isn't authenticated.
**Rejected:** a 503 for gate failures (iOS queues 5xx with the card hidden, so a refusal becomes a merge that fires later); a subprocess (a second file and protocol for a regex-only gate); dropping `tainted \(` from `RETIRED_PARK` (misses `clientPark`'s prefix and un-retires review parks); a vendored gate copy (drifts unseen; tests run a stub dir, and the same matrix runs on the real files on any host that has them).
**Revisit if:** the release route ships (it lifts prod-schema and human-merge paths for a proven human), the gate gains I/O or a loop (move to a subprocess), or a tool file adds a nested import that must update without a restart.

### Anti-slop lint: ast-grep + a repo check, blocking in pre-commit and CI (2026-11-05, task 7b745d1d)
**Choice:** `bun --bun run lint` runs ast-grep rules (`lint/rules`, fixtures in `lint/tests`) and `scripts/lint-repo.ts`, from `.githooks/pre-commit` (`bun install` sets `core.hooksPath`) and a CI step. Rules come from the review evidence in RES-U66W. Live violations carry a same-line `ast-grep-ignore`: same line because archmap's 600-line cap ratchets on line count.
**Why:** nothing linted this repo. ast-grep reads no tsconfig, so TS 7 can't break it, and its YAML rules ship their own pass/fail fixtures.
**Rejected:** typescript-eslint (needs the TS compiler API); pattern 1, swallowed errors (8 of 16 overall, 0 of 2 here, about 400 live candidates); a `tmuxCapture` timeout rule (a call site shows nothing, the gap is inside the wrapper).
**Revisit if:** the 34 suppressions stop shrinking, or a second repo wants the same rules.

### Off-pane commands on herdr, through the same TmuxRunner seam (2026-11-05, herdr-only Stage 3)
**Choice:** `lib/command-offpane-herdr.ts` answers the tmux verbs of the enumeration and reaper from a `cc-scrape-*` herdr workspace; the launch prefers `~/.local/bin/claude`. Results and proof: `docs/herdr-only-migration.md` Stage 3.
**Why:** the list had been dead on Zettlab since 2026-10-11 (the `~/.bun/bin/claude` shim execs `$HOME/...`, and `$HOME` is throwaway). `/` suggestions don't replace it.
**Rejected:** dropping it; rewriting the lifecycle and its 1458-line test (kept, Stage 5 can flatten); a separate hidden herdr session (a daemon to manage for a 30 s blip).
**Revisit if:** the blip in a herdr client annoys, or a new herdr has a hidden workspace.
**Amended 2026-11-07 (#269 review, Codex P1 + P2):** a scrape is a pane carrying the herdr label `companion-scrape:<session name>` (prefix `SCRAPE_PANE_MARK`), set right after create once a `pane get` shows the ids create returned, plus those pane, terminal and workspace ids. The name binds the pane to one scrape, so the reaper never pairs a dead owner's label with a newer scrape in a reused workspace. One check, `ownedScrape`, runs before every `pane run`, read, key and close: mark, terminal and workspace must match. Gone or not ours marks the record gone for good; unreadable is -1. A runner reads and types only through the record it created, never by pane id. Kill closes our pane only (herdr drops the workspace with its last pane, seen in #289's fb57aba proof); the module never issues `workspace close`, so an emptied workspace herdr kept would be a leak closed by hand. A pane-less `cc-scrape-*` row is foreign, never killed. The HOME sweep skips any HOME a live process runs in, and runs only on a complete process scan. A `cc-scrape-*` label with no record is never closed and never reads as gone. No pid, no claude: the pid is read before anything is typed, kept through a lost `pane run` reply, never replaced by a looked-up one, and a listing with an unreadable or unverified pid is no inventory. A failed rename keeps create's record as pre-launch ownership; cleanup closes that pane only if the ids still hold and no agent runs in it, else leaves it. The marks compose because a pane has one label: a scrape is never a shell row, a shell never a scrape.
**Rejected:** closing by label (proves nothing, takes a human's split with it); `workspace close` after a pane count (a split can land after the read); resolving a pane id to the newest record (an old scrape types into a new one); a Companion-only record (gone at restart, so the reaper would trust labels); retrying a mismatched pane (a reused id never becomes ours again).
**Ceilings:** herdr has no compare-and-send, so a reuse in the ms between check and act is not covered. A scrape the old build left running at deploy has no mark and is never reaped: `herdr workspace list | grep cc-scrape-`, then `herdr workspace close <id>`.

### Task rows carry no tmux identity (2026-11-05, herdr-only Stage 3b)
**Choice:** `tmuxSession` / `tmuxSocket` are always null on the wire and gone from `Task`; `cancelLocal` is a status change. Columns stay. Results: `docs/herdr-only-migration.md` Stage 3b.
**Why:** no local worker since one-stream A2, and iOS never reads them.
**Rejected:** adding `herdrPane` to the task DTO (the plan's idea): no consumer.
**Revisit if:** never; remove both fields after one iOS release.

### Builder progress: relay PROGRESS → brain's relay POSTs /hooks/builder-progress → `builder_jobs` frame (2026-11-02)
**Choice:** the brain session's relay mod (gated on `COMPANION_TASK_ID=brain`) POSTs task / progress / done / aborted to `/hooks/builder-progress` on loopback; `lib/builder-jobs.ts` keeps the active jobs in memory (pct or null = indeterminate, step, stale at 10 min, dropped at 2 h, cleared on DONE / ABORTED) and broadcasts the full list as `builder_jobs` (sent on `/ws` open only when non-empty). Plan + contract + iOS spec: `docs/builder-progress-plan.md`.
**Why:** Jeremie wants a progress ring for long builder jobs; relay had only ACK / DONE.
**Rejected:** progress as chat turns (noise, wakes nobody usefully); the server parsing the brain's transcript for PROGRESS lines (the relay swallows them, so they never reach it).
**Revisit if:** a builder's progress should show on hosts other than the brain's, or jobs must survive a Companion restart.
### Phone shells on herdr: `sh-*` workspaces + `herdr terminal attach` (2026-11-05, herdr-only Stage 2)
**Choice:** a phone shell is a marked pane in a herdr workspace labelled `sh-<dir>`; herdr is the record (`workspace list` + `pane list`, 3 s). `/api/terminal` keeps its PTY bridge and frames, on `herdr terminal attach <terminal_id> --takeover`. Pre-existing tmux shells stay listed and attachable until Stage 5. Results and proof: `docs/herdr-only-migration.md` Stage 2.
**Why:** Jeremie: "Everything under herdr please." A `claude` typed in a tmux shell was a session the app can't mirror; in a herdr pane it is an ordinary mirrored session. The raw attach means no iOS change.
**Rejected:** the plan's pane-mirror switch (needs iOS, polls); a metadata tag (display-only, not read back); `workspace close` on close (takes a split pane with it).
**Revisit if:** two devices on one shell matters (herdr takes one attach per terminal, so the newest wins).
**Amended 2026-11-07 (task 96fedf65, replaces #268):** a shell is a pane carrying the herdr pane label `phone-shell`, set at spawn. A row is that pane, named by its workspace's label, and nothing is inferred from names, pane counts, list order or which pane was first. Probed on 0.9.5: the mark survives a SIGKILL + restore and a clean restart, follows its pane through a swap, isn't touched by a title escape or a running Claude, and a split or new tab doesn't inherit it. `taken` is every workspace label, shell or not, and every recently closed tmux name. A label with two marked panes gives no row until it is unique: a key is a label, so a second shell can't sit behind one key. Spawn reads a fresh listing and matches the terminal id create returned; a failed read, no match or a failed mark fails the spawn and closes nothing. A refused resume keeps the shell and says so.
**Why:** four rounds of inferring which pane was the shell each moved the hole; every version could hand a human's split to Close after some sequence of restart, exit and rename. The mark needs no record in Companion and no release state.
**Rejected:** `releasedWorkspaces` + renaming a workspace `split-<dir>` (built, then deleted); workspace id + pane count + `restored` logic (deleted); parsing `:p1` (herdr's ids are opaque); a Companion-side record; a workspace metadata tag (display-only, not read back).
**Close (amended 2026-11-07, scope cut by Jeremie, relayed by the brain):** every P1 since round 1 was in a destructive path, so `shell-sessions.ts` issues no destructive herdr call at all, asserted by the tests on every path. Close on a herdr shell answers 409 `close_unavailable` with the sentence the phone shows; `exit` ends a shell. tmux shells keep their kill path. Close was rebuilt in #294 from `b7ceda1`, then kept off (herdr has no checked close; see Salvaged below and `docs/herdr-only-migration.md`, Close follow-up). Outside this module, `paneInfo` in `ended-sessions.ts` reads a marked pane as gone, so an ended row's Delete never closes a shell even before the shell list has seen it, and `closableWorkspace` refuses the mark. A herdr row is dropped on a name clash with a tmux row, on every refresh, since a key is a name.
**Salvaged from #294 (2026-11-07, task e6d1fa07; herdr Close stays off, herdr has no checked close):** spawn never reuses a shell name listed in the last 24 h (in memory, 2000 names); a poll read can't overwrite a spawn or a Close (`storeGen`); a failed agent start closes only its own workspace (`closableWorkspace`). tmux Close stays main's: kill by `$N`, re-reads in a turn and an arrival snapshot each drew a new race in review.
**Ceilings:** the phone's Close doesn't work on herdr shells (decided: herdr has no checked close; a Close naming its terminal is an iOS + server follow-up). A Close still acts by name past 24 h or across a Companion restart. A tmux Close decides on what it read when the request arrived (the queued tmux Close race), a follow-up with the iOS terminal id. A failed spawn can leave a workspace, and its label stays taken. A human relabelling the pane takes the shell off the phone (safe); a human giving their own pane this label makes it a shell. `sh-*` workspaces with no marked pane are not shells: none exist, main never made one (0 of 16 in live herdr's saved session, 2026-11-07).

### Pane mirror scrollback: opt-in history request, answered to the asking viewer only (2026-11-02, t-ios-term-input-1)
**Choice:** phone → `{"type":"scrollback","lines":N}` (cap 2000); server → that viewer only `{"type":"history","lines":M}` + one binary frame of M plain rows (CRLF, SGR reset per row), from `pane.read --source recent --lines N` (visible screen included). One answer per viewer per 1 s, latest wins. tmux / failed read → `lines:0`, no binary frame.
**Why:** the mirror reads `--source visible`, so the phone had nothing to scroll (Jeremie: "can't scroll the terminal output"). Opt-in keeps old app builds on exactly today's frames.
**Rejected:** history in every repaint (cost on every frame for every viewer); `herdr pane scroll` on the shared pane (moves the Mac's view too).
**Revisit if:** tmux panes need history (`capture-pane -S -N`).

### Pane mirror covers tmux: capture-pane poll + send-keys -H, no sizer, iOS decides canMirror (2026-10-30)
**Choice:** `/api/pane-mirror` mirrors a session's tmux pane (tmux wins over herdr, like herdrPaneOf) through a tmux MirrorSource: `capture-pane -e -p` every 50 ms, `#{pane_width}`, keystrokes as `send-keys -H` hex through the shared key gate. No PaneSizer for tmux; a phone resize is ignored and frames keep the pane's width. Each host mirrors its own sessions.
**Why:** `-H` is byte-exact for ESC sequences, ^C, UTF-8 and a leading `-` (measured on tmux 3.4). `resize-pane` moves the Mac's own layout with no hold or release. A server `canMirror` field would mean editing `wireSessions` (pinned by a test) in a file at its cap, and after this change the rule is just "has a pane", so iOS uses that rule itself.
**Rejected:** `/api/terminal` (`tmux attach`) — a whole-session client resizes the Mac window to the phone; `send-keys -l` (option-parsing hazard on a leading `-`); a tmux control-mode stream (follow-up if the poll cost shows).
**Revisit if:** many tmux panes are watched at once (~5 % of a core each), or the Mac's tmux mangles `-H` bytes.

### Terminal sessions from the phone: tagged tmux shells + a PTY WebSocket (2026-10-25)
**Choice:** `POST /api/spawn-session {agent:"shell", cwd}` starts `$SHELL -l` in a detached tmux session `sh-<dir>` (argv, `-c <cwd>`, never a command line), tagged `@companion_shell 1`. tmux is the record (`lib/shell-sessions.ts`): a 3 s `list-sessions` poll feeds the list, so a restart loses nothing and `exit` ends it. Shells are appended to the wire session list (`wireSessions`: init, `sessions` frame, `/api/status`, `/api/feed`) as `agent:"shell"`, never into the lib/sessions.ts Map. `GET /api/terminal?key=&cols=&rows=` (Bearer gate, 410 for an unknown key) upgrades to a WS bridged to `tmux attach-session -t =<name>` under a Bun PTY (`lib/terminal-bridge.ts`): binary both ways, JSON `resize`, close 4000 "ended" when the attach exits.
**Why:** the iPhone has no way to run tmux/ssh (Canvas does, TerminalAttach.swift), so the server is the terminal client. Jeremie wants Moshi-style terminals without paying for Moshi Pro.
**Rejected:** herdr for shells (no PTY attach client to bridge); shell rows in the sessions Map (inject/triage/canvas/waiting would all have to learn to skip them).
**Revisit if:** the phone needs to attach agent panes too (same bridge, `-t <pane>`), or the poll shows up in load. **Superseded 2026-11-05 for new shells** (phone shells on herdr, above).

### One work stream: Companion files `pending` rows, never claims (task d2487443, 2026-10-21)
**Date:** 2026-10-21 (plan: `docs/one-stream-plan.md`)
**Choice:** code work has one path: tasks row → `pending` → dashboard `/tasks` release stamp (task_stamps, C-020, MFA) → `queued` → dispatch-run → builder PR → shepherd → merged. Companion approve / dispatch / #Body taps file a `pending` row and nothing else. Deleted: live mode (claimLive, tmux worker runner), Mac live fix forward, blocked-task takeover (it becomes guarded unblock/requeue), the resolver's own PR fix run. Relay ACK no longer claims a row; the planner claims via dispatch.sh from `queued`.
**Why:** Jeremie 2026-10-21: "ONE pipeline, no side channels". Notes DB `tasks_queue_guard_ins` already refuses Companion's `queued` insert (origin defaults to `unknown`), so headless approve is broken today, and `claimLive` inserts `running`, which skips the stamp.
**Rejected:** keeping live mode behind the stamp (that is still a second runner); a Companion-side approve with an API key (MFA stays dashboard-only).
**Amended 2026-10-22 (Jeremie: Q1 to Q3):** Mac-only work is routed by a machine tag, `tasks.requires_host` (`any|mac|zettlab`); dispatch-run claims only `any` or its own host (slice G: claude-config + the dashboard schema). Companion sets `mac` on Mac #Body fix rows when the column exists. The resolver's PR fix run gives way to the shepherd's `pr:unpark`. The auto-dispatch toggle is removed.
**Slice A2 (2026-10-23):** deleted the local tmux worker runner (`executeDispatch`, `workerQueue` + `lib/orchestrator-queue.ts`, worker tail, worker identity + `reconcileDispatch` + the stop-hook close, `sendToTmux`, `tmuxSessionForPane`, `setTaskSpawn` / `bindTaskSession` / `setLiveTarget` and the identity matchers), the channel auto-dispatch toggle (route, `setChannelAuto`, `vetoAuto`, `Channel.autoDispatch`; the `auto_dispatch` column stays unread, no migration) and the triage label "Approve and start it" (now "Approve it"). `queue.cap` is reported as 0. Removing the `local` queue summary entirely (`QueueSummary.cap/live/queued`, status line "Live workers here") and the `trust.eligible` ramp is left for a follow-up.
**Revisit if:** the dashboard stamp round-trip turns out too slow from the phone, or a third host appears (widen the tag's CHECK).

### Canvas graph store + tri-state status (PRJ-FL49 P5)
**Date:** 2026-10-18
**Choice:** companion.db `canvas_nodes` / `canvas_edges` (one board per host, positions last-write-wins), REST under `/api/canvas` (contract in the routes/canvas.ts header), `canvas` WS frame with `op` = snapshot | node | node_removed | edge | edge_removed | status. Status per Session.key: `needs-you` (approval/question/dialog reason) > `working` (live activity pill) > `resting`. Edges are only `context` and stored but not executed (that's P6).
**Why:** `turn-end` counts as resting, not needs-you. Every session holds `turn-end` from its Stop hook until the next inject, so counting it as needs-you would leave almost no session resting. The snapshot is sent on WS open only when the board has nodes, the same rule as `copy_jobs`, which keeps the shipped init order. The Mac client should `GET /api/canvas` on connect.
**Revisit if:** Jeremie wants a finished turn shown as needs-you, or P6 needs per-edge mode/hop state (add the columns then).

### Canvas Context edges: propose-first, server-built prompt, phone inject guards (PRJ-FL49 P6)
**Date:** 2026-10-19 (stacked on P5, PR #177)
**Choice:** A `context` edge runs note|task → agent only (`invalid_endpoints` otherwise). That rule is the hop limit (1): content never leaves an agent, so no chain or A→B→A loop can form. Edges are born `proposed`; `POST /api/canvas/edges/<id>/send` claims it (`sending`, CAS, so a double tap types once), reads the source at send time (notes DB task + its note, note by id/ref_code, or the sticky's `data.text`), flattens it to one control-free line (≤ 4000 chars), and delivers it through `deliverInject` (the `/api/inject` guards split out of `routes/api.ts`) to the agent node's `ref` session. Outcome → `sent` | `failed` + the refusal code (re-sendable); a restart turns `sending` into `failed server_restart`. Every state change is a `canvas` `edge` frame.
**Why:** brief decision 1+2: v1 = Context only, executed by the server, through the existing inject guards.
**Target identity:** an agent node stores `bound_sid` (the session's `sessionId` when its `ref` was last set). Session.key is tty-based and outlives the agent, so a send to a key now held by another agent is refused 409 `target_changed`; re-pointing the node (PATCH `ref`) rebinds it.
**Not yet:** per-edge auto (Phase 7 trust ramp), cross-host delivery (an edge to the other host's session gets 410 `target_gone`; draw it on that host's board), re-proposing when the source changes.
**Revisit if:** multi-line prompts arrive intact via the inject path (drop the flattening), or Handoff/Depends edges land (agent sources need a real hop counter + cycle check).

### Tasks agent: deterministic digest/proposals/load, log-first writes, chat via Jev hint + Opus
**Date:** 2026-10-06 (autodev `ct4m-wp5-tasks-agent-server`, PRJ-CT4M WP5)
**Choice:** `GET /api/tasks/agent` → digest (agent changes on Jeremie's tasks since the device's last open, baseline in companion.db; Undo only where the activity meta carries `from`), proposals (slip >= 2 → reschedule/drop; unassigned + pm-assign.py agent route → assign, never queued; same-note normalized duplicates → merge; > 12 words without an opening action verb → split, Haiku drafts 2-5 subtasks that Jeremie confirms) and a 14-day load meter (dated tasks vs read-only Google Calendar busy hours, > 4 tasks or > 6 h flags). Every agent write is one notes DB transaction: compare-and-set write + its `agent_activity` row (inserted only if `changes() > 0`), both or neither; a lost race writes nothing (409 `changed_since`). Chat (live mode only; `off`/`shadow` never route there, `off` never consumes a confirm): new Jev intent `my_tasks`, or a keyword hint when Jev said chat or failed → one tool-less Opus call → list / move / done through the transactional tasks-agent writes (a failed plan on a hint-only route falls back to the brain); > 3 tasks → `tasks_agent_confirm` card, applied as a compare-and-set against the due/done seen at plan time (changed tasks skipped and reported). Contract: `docs/tasks-agent-api.md`.
**Why:** the brief's Agent tab: keep the pile honest without Jeremie re-reading 64 tasks, every change reversible.
**Assumptions:** "vague = no verb list" read as "doesn't open with an action verb"; bulk `done` from chat also needs the confirm card (same > 3 rule as moves); pm-nightly writes no activity rows today, so its closes show in the digest only once it logs `status_changed {from,to}`.
**Revisit if:** the keyword hint grabs non-task messages (tighten or rely on Jev live), the assign list floods (365 unassigned), or the calendar token moves off mail-watcher.

### Smart auto-compact at 600k, only between tasks
**Date:** 2026-10-05 (autodev `smart-auto-compact-600k`)
**Choice:** `lib/auto-compact.ts` + `wiring/auto-compact.ts`. On a Stop hook, context = last main-chain assistant usage (input + cache_read + cache_creation). Over `AUTO_COMPACT_TOKENS` (opt-in, see amendment) the check runs once the user has been quiet 3 min (UserPromptSubmit hook, transcript's last human prompt, pane input polled every 20 s); it needs Claude's own status `idle`, no open background Bash/Agent (`run_in_background` without a `<task-notification>` / KillShell), an empty input box, and no attempt in the last 30 min. Then APNs `auto_compact` "compacting <name> in 60s" (`POST /api/auto-compact/cancel {key}`), re-check, and `/compact keep: …` via the phone inject guard + `injectConfirmed`, tmux pane only (tty stripped: no osascript fallback). `compact_boundary` (polled 15 s, or SessionStart `compact`) → "compacted <name>: X -> Y tokens". One attempt per Stop; cooldown starts at the countdown push, so a cancel holds 30 min.
**Why:** Claude Code's own auto-compact (~967k) fires mid-task (76 s stall, 2026-10-03).
**Amended 2026-10-05 (autodev `auto-compact-fix-pr122`, PR #122 review blockers):** OFF unless `AUTO_COMPACT_TOKENS` is a positive number (unset = 0; enabling is opt-in). A KillShell / TaskStop only clears a task when its tool_result confirms it (not `is_error`, "Successfully stopped/killed"). Background launches count only after the latest `compact_boundary` and for 2 h (`BG_MAX_AGE_MS`). No full-file parse in one go: context size reads a growing tail (256 KB ×4 up to 16 MB, each byte parsed once); background tasks come from an incremental per-session `BackgroundScan` (first check walks the file in 1 MB async chunks, later checks only appended bytes — no capped-window refusal); the boundary watch reads only bytes appended after the inject, and rescans a rewritten (shorter) file keeping only boundaries stamped ≥ inject time. 40 MB transcript: onStop 2–4 ms; first gate scan ~50 ms wall, max event-loop block 1.2 ms; later gate checks ~5 ms. `gate` → `compactGate` (clashed with body-investigate). Countdown push says "type in the pane to cancel" until the iOS action exists (`docs/auto-compact-api.md`).
**Amended 2026-10-06 (autodev `auto-compact-task-boundary-keep`):** a second trigger — over `AUTO_COMPACT_BOUNDARY_TOKENS` (default 250k, 0 = off) when a unit of work closed (PR merged, dispatch/notes DB task completed, or a ≤ 3-word closing prompt like "nice"/"merci"), each closing used once, same gates. The keep text comes from durable state the session touched (`lib/auto-compact-keep.ts` `SessionScan`, fed by the same incremental chunk scan as `BackgroundScan`): PRs (live `gh` state), notes + open tasks, STATE.md next lines, human-assigned tasks; ≤ 1500 chars, generic keep on nothing / failure. Completed compactions → companion.db `auto_compactions` → `GET /api/body/tokens` `compactions {count, pre_tokens, post_tokens, saved}` for the iOS Token burn card.
**Amended 2026-10-06 (`fix/auto-compact-typed`):** delivery is TYPED in stages, never pasted (`lib/inject-verified.ts`): Claude Code takes bracketed-paste input as `<pasted_content>` and never executes a pasted slash command (PR #144's paste was submitted 3 times, nothing compacted). `send-keys -l /compact`, 300 ms for the command menu, then ` keep: …` in ≤ 200-char chunks 25 ms apart; read-back of the whole wrapped input box (`command-menu.ts` `inputText`), Enter only if it starts with `/compact keep: ` + 24 chars of the keep; else Ctrl-U, one generic retry, else nothing. No silent retry loop (`lib/auto-compact-guard.ts`): no `compact_boundary` 90 s after an inject → `not_executed`, push "Compact non exécuté — <session>", session held until a real compaction (late boundary, SessionStart compact, a Stop under half the failed attempt's context) or 2 h. Guard is in memory (a restart forgets it).
**Revisit if:** the iOS Settings toggle lands (move the flag to a server setting), background-task detection misses a tool shape (it errs towards skipping), or boundary compactions land mid-task (tighten the closing-word list or require the closing prompt).

### Opus resolver does the work: REPO_MAP from repo-map.ts, outcome-first cards, imperative = consent, 60/day backlog
**Date:** 2026-10-04 (branch `fix/resolver-real-work`)
**Choice:** (1) `lib/live-repo.ts` reads REPO_MAP from `~/.claude/tools/repo-map.ts` (claude-config #21; `COMPANION_REPO_MAP` overrides; `dispatch-run.ts` for older checkouts), parses both formats, and boot logs the entry count (0 = loud warning + a #Body turn on the store host). (2) A card after an action states the outcome first (`resolver.outcome` done|failed|no_change|planned; "Fix failed: …" / "Fix pushed <sha8>: …; CI re-running"), with options consistent with it (retry / Open the PR / Wait for CI; never "Ask for changes" right after a push). (3) An `ask_opus` imperative ("fix it", "vas-y") = consent to Opus's recommended action incl. merge / cancel (short words alone; a longer order also needs Opus's `consent: true`); limiting words ("don't merge", "just look") = prepare only. (4) 60 normal runs a day (`COMPANION_RESOLVER_DAILY`), `ask_opus` outside it, backlog urgent → oldest first, queued items in `resolving[]` as `status:"queued"` + `queuePosition`, queue wait 3 h, restart-dropped queue rows re-queue. Loop guard: `resolver_attempts` — the same (item, action, error) twice in 24 h → no third run unless Jeremie says "retry".
**Why:** Jeremie 2026-10-04: "not sure if opus is truly working. the card eventually comes back in the feed with the same title, proposed solution". Every fix run failed "no local checkout" (REPO_MAP parsed 0 entries after it moved), the failure hid behind Opus's plan summary, "Fix it" could not close a done task, and 30 of 44 items never reached Opus.
**Revisit if:** the boot line ever says 0 entries (format drift again — consider importing repo-map.ts), "fix it" closes something Jeremie did not want closed, or the queue still falls through at 3 h on busy days.

### Opus resolver: Opus 5.5 works every triage item before it reaches Jeremie; code decides what runs
**Date:** 2026-10-04 (branch `feat/opus-resolver`)
**Choice:** Between collection and display, each new task / parked PR / proposal / local Body item (never a trip) goes to a resolver run (`lib/resolver*.ts`, `wiring/resolver.ts`): server-gathered evidence (notes DB task / note / activity, `gh pr view|diff|checks`) + ONE read-only `claude -p --model claude-opus-5-5` (the `readonly-claude` runner in the repo cwd, memory dirs readable, read-only `gh`) → JSON → `decide()` in code → act through the existing guarded paths (unblock / requeue / gh merge+close / proposal reject / revise / #Body applier), a PR fix run in a worktree on the PR branch (shepherd style; never main, never forced), or a prepared card. While it works the item is hidden from `items` and listed in `resolving[]`. Autonomous only: confident evidence-backed answers (≥ 0.8, `why`=none), transient-failure requeues, closing stale / superseded / task-done non-sensitive PRs (comment first), ONE rescue per PR (fix + `pr:unpark`), rejecting duplicate / stale proposals, Body proposals / explanations. Never: merges, cancels, approvals, sensitive anything — those are Jeremie's card, or `ask_opus` (elevated; merge / cancel need explicit consent words). Budget 2 concurrent / 20 a day / 20 min; kill switch `COMPANION_RESOLVER=0` or `~/.claude-companion/.resolver-disabled`; every failure falls through to the normal card. Activity `resolver:<action>` (agent `opus-resolver`), 🤖 turns, daily #General digest. Contract: `docs/orchestrator-triage-api.md#opus-resolver`.
**Why:** Jeremie 2026-10-04: every PR review or blocked question ended with him asking Claude to solve it anyway; Opus should do that work first and leave him one decision.
**Revisit if:** `resolver:answer` rows get corrected by Jeremie (raise `CONFIDENT`, or route that project's questions to cards), rescues loop with the shepherd (the one-per-PR guard is `resolver_runs.ref_key`), the 20/day budget is hit daily, or a closed PR gets reopened by Jeremie.

### Travel log: the server owns an uploaded trip; Jev + history + distance prior file every trip, Jeremie approves per quarter on the dashboard
**Date:** 2026-10-04 (branch `feat/trips`)
**Choice:** `POST /api/trips` stores the upload in companion.db (`trip_uploads`) before anything else, classifies it within an 8 s budget, and pushes it to the dashboard's `/api/trips/ingest`. If the dashboard is down, the phone gets 202 `queued` and a 1-min retry loop pushes it later; 503 only when the server cannot store it. The classifier runs the contract rules first, then one Jev call (business/personal + client), blended in log-odds with the place history (ends within 300 m, human overrides first) and a distance base rate. It files at ≥ `COMPANION_TRIP_AUTOFILE_CONF` (0.85); the rest go in as `unclassified` and become triage `trip` cards, along with the dashboard backlog (unclassified, 60 days, oldest 20). The classifier and triage read the notes DB read-only; every write goes through the dashboard API. Every decision is logged in `trip_classify_log`; `bun cli.ts trip-report` gives the auto-file rate and the overrides of filed trips.
**Why:** Jeremie 2026-10-04: replace the CarPlay Shortcut; confident trips filed, the rest confirmed from a card.
**Revisit if:** `trip-report` shows filed trips being corrected (raise the threshold or drop the distance prior's weight), Nominatim rate-limits the backlog, or a calendar source appears on the dashboard (wire the `calendar` seam).
**Amended 2026-10-15 (trips-auto-quarterly):** no confidence gate and no triage `trip` cards. Every trip is filed business/personal (confidence kept), the classifier never sets a client, and the notes DB backlog is filed by `lib/trip-autofile.ts`. Jeremie reviews and approves each GST/QST quarter on the dashboard (`/trips/review`), which locks it; clients are tagged at invoice time. History learns only from human, approved or ≥ 0.85 rows. Why: Jeremie 2026-10-15, "remove travel log approval. too annoying."

### Brain triage: one phrased decision card per queue item, actions through the existing guarded paths
**Date:** 2026-10-04 (branch `feat/brain-triage`)
**Choice:** `GET /api/orchestrator/triage` + `POST …/triage/<id>/choose` + `orchestrator_triage` frame (contract `docs/orchestrator-triage-api.md`). Sources: blocked / failed-retryable dispatch tasks, every pending proposal (Mac fix cards keep their host routing — approve/reject now live in `wiring/proposals.ts`, shared with the route), PRs the shepherd parked (`pr:needs-human`) + a 48 h safety net, Body components whose diagnosis failed twice. One lean `claude -p --model sonnet` per (item, version), cached in companion.db; GET serves the deterministic fallback at once and the phrased card replaces it in the next frame. Jev may set severity (≥ 0.7), else heuristics. merge/close only through `gh` by full URL with the state read back.
**Why:** Jeremie 2026-10-04: "the queue should be triaged first, then phrased as a simple problem / action / options for me to choose."
**Revisit if:** sonnet phrasing drifts (labels clipped, action text contradicting the recommended option), the 48 h PR net is noisy once the shepherd ships, or merges from the phone need a confirm beyond the option tap.

### Jev front door routes every orchestrator message; shadow until the report clears the bar
**Date:** 2026-10-04 (branch `feat/brain-jev-frontdoor`)
**Choice:** `/api/orchestrator/send` → `wiring/front-door.ts`: one Jev call (intent status|quick_look|task|body|chat + project over every project note ∪ REPO_MAP, 2 s timeout). `COMPANION_JEV_ROUTER` = `shadow` (default: logged to companion.db `jev_route_log`, the old Haiku→Opus brain answers), `live` (all routes: status by code, quick_look by a read-only `claude -p` in the repo, task straight to compose, body with the digest forced, chat / < `COMPANION_JEV_MIN_CONF` 0.7 → old brain), `off`. Jeremie flips `live` after `bun cli.ts jev-report` shows ≥ 20 confident decisions and ≥ 75 % intent agreement where the old path is a valid label (status / quick_look / body are new capabilities, not judged against the old "chat"). Shipped regardless of the flag: lean brain `claude -p` flags, all projects + repo map in both brain prompts, no "which repo path?" questions, and a transient "⏳ on it…" turn after 800 ms.
**Why:** Jeremie 2026-10-04: "the orchestrator feels stupid and it's slow". Jev answers in ~200 ms; the old path costs 5–18 s and had no repo knowledge.
**Revisit if:** the report shows Jev disagreeing on task vs chat, quick_look answers are wrong about the repo they read, or the ack turn proves noisy on the phone.

### Body API: Notes DB read model + alerts into #Body, push owned by component host
**Date:** 2026-10-03 (branch `feat/body-api`)
**Choice:** `GET /api/body` (30 s cache, `?all=1`, `?fresh=1`), `GET /api/body/component/:id` and `POST /api/body/alert` read the collector-written `body_components` / `body_vitals` / `body_events` notes DB tables (read-only here). An alert appends an orchestrator turn in the fixed channel `body` ("Body", created on first alert, never auto-dispatches), sends a `body_alert` frame, and pushes critical (time-sensitive) / warning (active) at most once per component per 15 min with one coalesced trailing push; info never pushes except a "Body report…" title once a day, passive. All collectors (Mac included) post to the Zettlab server, which pushes everything and owns #Body; a server pushes iff it has a sender (APNs direct or broker) and `COMPANION_BODY_PUSH` is not `0`. The brain gets a ≤ 800-char digest for every #Body message and system/body-scoped health questions elsewhere (a bare "status of project X" does not match). Contract: `docs/body-api.md`.
**Why:** living-system plan (resources/2026-10-03-living-system-router-nervous-system): alerts and the daily report go to Companion push + the orchestrator chat; Telegram only as fallback.
**Revisit if:** the rate-limit state (in memory) losing its window on restart causes duplicate pushes, or Zettlab's Companion being down silences every alert (Telegram fallback).

### Quick Capture → TLS inbox; receipts save first, QA after (Jev → Sonnet → phone)
**Date:** 2026-10-03 (branch `feat/capture-receipts`)
**Choice:** `POST /api/capture/inbox` forwards to the dashboard's `POST /api/inbox`; `POST /api/capture/receipt` runs dashboard extract then save immediately and queues a `receipt_qa` row (companion.db). A one-at-a-time worker on the store host runs code checks (sum, QC tax rates, date, currency, duplicate via read-only notes DB) + Jev (GL choice over the `coa` 5xxx chart ∪ the in-use base chart, grocery / meal / trip nouls) → `jev_ok` | `to_review`. A BLANK saved `category_code` (always, today: the extractor never sets one) is filled by Jev itself when its pick is ≥ 0.9, every code check passes and no grocery/meal flag fires — PATCH + `changes:[{…, by:"jev"}]` + audit with the confidence (Jeremie, 2026-10-03); a non-blank code is never overwritten by Jev; then `claude -p --model sonnet` (work tools denied, no MCP, Read pinned to the one receipt file) → patch gated in code (field allowlist, chart code, amounts must add up; `total` only when arithmetic proves it wrong; duplicates never auto-resolved) → `sonnet_fixed` | `needs_human` (+ APNs). Phone resolves/accepts. Every edit → `~/.config/tls-agent/receipt-qa-audit.jsonl`. Dashboard key = `TLS_DASHBOARD_API_KEY` in secrets.env, read server-side only. `COMPANION_RECEIPT_QA=off` = save only. The Mac forwards everything upstream.
**Why:** Jeremie 2026-10-03: never lose a receipt to a slow review; spend model calls only on what the cheap pass flags; the human only sees what Sonnet can't settle.
`changes[].by` is `"jev" | "rule" | "sonnet" | "human"`. Meals (category meal/restaurant or Jev meal noul, not grocery, not personal): the GL code is set in code by the dashboard's `POST /api/geo/office-distance` on the extracted address — km > 50 → 5216, ≤ 50 → 5776, `by:"rule"` + audit; Jev's trip/client-context flag still sends the meal to `to_review` (code already set); no address / not geocodable → `to_review` "meal address unresolved" and Sonnet may not change that code; endpoint down (unreachable/5xx/no key) → retried with backoff, then "meal address unresolved"; endpoint not deployed (404) → the rule is off and the old Jev path decides (2026-10-08). The distance rule overwrites a non-blank saved code (`by:"rule"`, audited): the one exception to "a non-blank code is never overwritten by Jev". A rule code the dashboard did not save → `to_review` "meal rule code <code> not saved" with `office_km` kept, so only a human finishes it (never `sonnet_fixed`).
**Revisit if:** Jev-filled codes get corrected often (score the audit's `by:"jev"` lines against later human edits), or the extractor's tax-inclusive `subtotal` keeps tripping the sum check.

### Approval history also audits automatic decisions (auto rows, 30-day retention)
**Date:** 2026-10-02 (branch `feat/history-auto`)
**Choice:** Every automatic PreToolUse decision — SUPER allow, auto-judge allow/deny (incl. the feature-branch push rule), learned allow, read-only MCP allow; Claude and Codex alike — is written to `approval_history` as `auto_allowed`/`auto_denied` with `decided_via` = `super|auto_judge|learned|mcp_readonly`, resolved_at = created_at, same redaction + caps. The hook only pushes onto an in-memory buffer; `lib/approval-history-auto.ts` flushes it in one transaction every 250 ms or at 50 rows, drops a failed batch and logs at most once a minute. Auto rows are pruned daily after `COMPANION_HISTORY_AUTO_DAYS` (30); phone rows stay permanent. `GET /api/approvals/history` with no state (and `state=all`/`resolved`) still returns phone rows only; `state=auto|auto_allowed|auto_denied|everything` opt in; `GET /api/approvals/history/stats?since=` gives per-state counts. No `approval_history` frame per auto row — one `approval_history_auto {count, since}` frame per 5 s at most.
**Why:** SUPER runs on every host, so almost nothing reaches the phone; the Approvals tab must be an audit log of everything agents did. ~800+/day on Zettlab, hence batching, retention and the throttled frame; old iOS builds must see no change.
**Revisit if:** buffered rows lost on a crash/restart (≤ 250 ms worth) start to matter, or volume makes the 30-day table slow (index on `(state, created_at)`).

### Approval history is permanent, phone-escalations only
**Date:** 2026-10-02 (branch `feat/approvals-history`; auto rows added by the decision above)
**Choice:** Every approval/question that reached the phone gets one row in `approval_history` (companion sqlite), inserted on escalation and moved out of `pending` exactly once by whichever exit fires (phone allow/deny/answer, expiry, hook gone, PostToolUse, UserPromptSubmit, Stop, SessionEnd). Rows still pending when the store opens end `expired`/`server_restart`. Summary and detail are secret-redacted before they are written. No automatic retention; `DELETE /api/approvals/history?before=` prunes by hand. Live updates go out on a NEW `approval_history` frame; `resolved` is unchanged. Contract: `docs/approvals-history.md`.
**Why:** the iOS Ideas tab becomes Approvals and needs a durable list with states, not the in-memory pending maps.
**Revisit if:** the table grows enough to matter (index on `created_at`, `state`), or a second server process shares one companion.db (the boot reconcile would expire its live rows).

### Phone questions answer through updatedInput; no answer falls through to the terminal picker
**Date:** 2026-09-25 (P1 audit, branch `fix/p1-audit-server-0925`)
**Choice:** A phone answer goes back to Claude Code as allow + `updatedInput.answers` (question text to label, multi comma-joined). No keystrokes for Claude, and the picker driver is only a checked fallback. With no answer the hook returns no decision, never deny. The phone window is 90 s on PreToolUse when a terminal is attached and 290 s otherwise. A question answered at the terminal clears the phone card on its PostToolUse.
**Why:** verified live on CC 2.1.282. Its AskUserQuestion schema takes `answers`. An allow without them always opens the picker. PermissionRequest runs while the picker is on screen and must reply with a matching `hookEventName`.
**Revisit if:** Claude Code drops `answers` from the AskUserQuestion input. The log then says "hook answer not honoured".

### The browser PWA is retired — the iOS app is the only client
**Date:** 2026-09-24 (first called 2026-09-13; a 2026-09-23 follow-up still shipped PWA work — PR #48 — because that note was missed)
**Choice:** `client/` deleted; the server answers `/` with a plain-text note and 404s everything else static; `bun cli.ts init` no longer builds a client; the menu bar app lost "Open Dashboard"; archmap has one target (`server`) plus the `ios` ref.
**Why:** never used once the iOS app shipped; every PWA change cost a build, a review round and a hand-copied `FeedEvent` type.
**How to apply:** frame contracts have two consumers now — server `lib/feed.ts` and iOS `WSFrame.swift`. Deploy is pull + restart; no `bun run build`.

### One always-open thread, workers report back tagged
**Date:** 2026-06-22
**Choice:** A persistent single chat thread (the "orchestrator") that never blocks. Heavy work is dispatched to spawned tmux Claude workers; each worker's turn-end reports back into the one thread, tagged by task-id.
**Why:** Inverts today's N-session-babysitting model. The orchestrator stays warm because it never does heavy compute itself. Validated via /office-hours + /brainstorm.
**Rejected:** raw-scrollback context (breaks "never computing" at scale); per-worker manual tab-tracking (the current pain).
**Revisit if:** thread volume needs multi-thread (schema already carries thread_id).

### Memory-proof gate cleared Phase 0
**Date:** 2026-06-22
**Choice:** Build the orchestrator on kb-v1 recall. Phase 0 suite (`~/.claude/evals/kb-memory-proof.ts`) proved accumulate + cross-session supersede + freshness, 5/5 baseline.
**Why:** The whole idea was gated on "is memory trustworthy." It is.

### Phase 1 scope: server-only, no client UI yet
**Date:** 2026-06-22
**Choice:** Ship the thread + dispatch plumbing + tagged worker-reply server-side, curl-verified. iOS/PWA UI is a separate, mobile-ux-gated phase.
**Why:** Keeps the build tight and defers the mobile-ux-auditor gate to the UI phase.
**Rejected:** building UI now (drags the mobile gate into plumbing work).

### Phase 7 autonomy shape: cap + FIFO + user-flipped auto
**Date:** 2026-09-05
**Choice:** WIP cap 3 live workers per host (`COMPANION_WIP_CAP` override), FIFO queue past it, per-channel `autoDispatch` toggle that only the user flips. Server reports trust (approved/rejected/streak, eligible at a 5-approval streak) and posts every auto-dispatch's reasoning in the thread. Cancel is the veto: it kills the worker and flips the channel back to propose-confirm.
**Why:** autonomy must grow with proof and stay one-tap reversible from the phone. The server suggesting is fine; the server deciding to go autonomous is not (CLAUDE.md agent-dispatch policy, Jevan "read its thoughts" rule).
**Rejected:** global auto toggle (trust is per project); server auto-enabling at the streak (removes the human from the ramp); per-cwd cap (host capacity is the real limit, not the project).
**Revisit if:** Mac + Linux host need one shared queue (today each host caps independently).

## Change Plans

### Change Plan — a2ui-v2-phase1 (2027-01-01)
**Request:** Implement Companion A2UI v2 Phase 1 (`companion_catalog_2_0`) following the picked **`Safe` (Exact OpenAI ChatGPT Intelligent UI)** direction: design system (`design.md`, `design.html`, root `CLAUDE.md` pointer), 6 zero-prop semantic primitives (`Grid`, `Metric`, `Callout`, `Disclosure`, `DataTable`, `Tabs`), declarative `@when`/`@each`, `/ui/*` local client state surviving streaming patches, safe static JSX -> typed A2UI v2 compiler, React web renderer under `client/` passing `bundle-budget.json`, and 100% `basic_catalog_1_0` backward compatibility.
**Done when:** `bunx tsc --noEmit -p .`, `bun --bun run lint`, `(cd client && bun install --frozen-lockfile && bun run build) && bun run bundle:budget`, `bun run tools/archmap/cli.ts . --check --lint`, and `bun test --isolate` are all green; `design.html` and the real React A2UI v2 surfaces pass visual QA at `1440×900` and `390×844` (Light + Dark) with zero faults; `$PROTO` scratch folder deleted; PR open on `dispatch/998623ae8dcf5abce68e707aaf9d1604`.
**Prior art (`build` / borrow semantics):**
- **OpenAI Intelligent UI** (proprietary; local reference frames `frame_02/03/04/06/07/09`): borrow visual craft (calm light/dark surfaces, 1px horizontal hairlines, 2-up comparison grids, solid capsule CTAs, zero-prop defaults) and client runtime local-state reconciliation across progressive streams.
- **Google A2UI v1.0** (Apache 2.0): reuse existing `createSurface` / `updateComponents` / `updateDataModel` + `{ "@path": "/..." }` envelope in `server/lib/a2ui.ts`; extend additively via `catalogId: "companion_catalog_2_0"`.
- **assistant-ui** (MIT) & **CopilotKit** (MIT core): borrow declarative registry mapping and client-vs-server state slice separation; avoid pulling full UI framework dependencies to stay well below `client/bundle-budget.json` (`120 KB` gzip JS).
- **Vercel AI SDK RSC** (Apache 2.0): skipped (Next.js/RSC-coupled, incompatible with Bun server + native iOS SwiftUI client).

**State decisions**
- Wire envelope stays `version: "1.0"` with `catalogId: "basic_catalog_1_0" | "companion_catalog_2_0"` so existing SQLite persistence (`TurnCard`), WebSocket `type: "a2ui"` broadcast, and shipped iOS decoders remain 100% backward compatible.
- Client-owned interactive state lives strictly under `/ui/*` JSON pointers (`Tab` selection, `Disclosure` open state, `DataTable` checked row keys & sort state). Incoming server `updateDataModel` / `createSurface` stream patches NEVER clobber existing `/ui/*` keys unless `forceResetUi: true` is explicitly passed; defaults initialize missing `/ui/*` keys only.
- Declarative `@when` and `@each` use a bounded, pure-JSON predicate AST (max depth 6, zero `eval`, zero `new Function`).
- Server modules stay strictly below the 600-line `archmap` cap (`a2ui.ts` 579 lines, `a2ui-macros.ts` 595 lines): new catalog/validator, JSX compiler, and `jsx` macro live in dedicated sibling modules (`a2ui-catalog-v2.ts`, `a2ui-jsx-compiler.ts`, `a2ui-v2-macro.ts`).
- Native SwiftUI iOS client lives in the separate `~/apps/claude companion` repo (`archmap.json` `refs: [{ name: "ios" }]`), not in this repo; iOS Phase 1 SwiftUI parity is scoped as a follow-up in that repo.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/ui` (`macro: "custom"`) | HTTP route + A2UI validator | Additive: accept `catalogId: "companion_catalog_2_0"` with 6 Phase 1 components + `@when`/`@each`; default `basic_catalog_1_0` unchanged | `brain/bin/ui`, `server/routes/brain.ts`, `server/lib/a2ui-macros.ts` | 100% backward compatible |
| `POST /hooks/brain/ui` (`macro: "jsx"`) | HTTP route macro | Additive: compile strict JSX subset -> validated `companion_catalog_2_0` surface; inherits `pr-*`/`outbound-*` readonly guards | `brain/bin/ui jsx`, `server/routes/brain.ts` | 100% additive |
| `TurnCard` (`kind: "a2ui"`) & WS `type: "a2ui"` | persisted SQLite + WS frame | Additive optional component types + `@when`/`@each` fields on `companion_catalog_2_0` surfaces; v1.0 frames untouched | iOS `claude-companion` app, `client/` React renderer, `server/lib/a2ui.ts` | Additive; v1.0 cards unchanged |
| `POST /api/brain/a2ui/action` | HTTP route | Unchanged (`pr-*` & `outbound-*` guards preserved) | iOS app, `client/` renderer | 100% unchanged |
| `client/bundle-budget.json` | CI build gate | Armed now that `client/package.json` builds `client/dist/index.html`; must stay under 120 KB gzip JS / 30 KB gzip CSS | `.github/workflows/ci.yml`, `scripts/check-bundle-budget.ts` | Enforced in CI |

**Files — one owner each**
| file | change | cap check |
|---|---|---|
| `design.md`, `design.html`, `CLAUDE.md` | Exact OpenAI Intelligent UI design system tokens, specimen page, root pointer | — |
| `docs/statecharts.md` | Add Section 2C (`/ui/*` local-state preservation across streaming patches) | — |
| `server/lib/a2ui-catalog-v2.ts` | `companion_catalog_2_0` schema, strict zero-prop token validator, `@when`/`@each` evaluator, `/ui/*` merge engine | new (<450 lines) ✓ |
| `server/lib/a2ui-jsx-compiler.ts` | Pure TS static JSX tokenizer/parser/compiler with security & allowlist diagnostics (zero `eval`) | new (<500 lines) ✓ |
| `server/lib/a2ui-v2-macro.ts` | `macro: "jsx"` handler enforcing readonly surface/action/model guards | new (<120 lines) ✓ |
| `server/lib/a2ui.ts` | Wire `companion_catalog_2_0` catalog dispatch into `validateA2UIComponent`/`validateA2UIMessage` | 579 → ~592 (<600) ✓ |
| `server/lib/a2ui-macros.ts` | Dispatch `macro === "jsx"` to `a2ui-v2-macro.ts` | 595 → ~597 (<600) ✓ |
| `brain/bin/ui` | Add optional `jsx` subcommand (`--jsx`, `--surface`, `--data`, `--text`); existing `email`/`pr`/`patch`/`custom` untouched | bash ✓ |
| `contracts/a2ui/surface.v2.json` | Canonical Phase 1 `companion_catalog_2_0` contract fixture | fixture ✓ |
| `client/package.json`, `client/bun.lock`, `client/tsconfig.json`, `client/index.html`, `client/build.ts`, `client/src/**` | React 19 A2UI v2 Phase 1 renderer matching OpenAI Intelligent UI (`design.md`), zero `useEffect` in components, Light/Dark + responsive 390px/1440px | under bundle budget ✓ |
| `tsconfig.json` | Exclude `client` from root server-only typecheck (typechecked in `client/package.json` build step) | config ✓ |
| `server/lib/a2ui-v2.test.ts`, `client/src/components/a2ui/a2ui.test.tsx` | Unit + integration + security + SSR tests for catalog v2, JSX compiler, `/ui/*` stream survival, `@when`/`@each`, v1.0 compat | tests ✓ |
| `architecture.{json,md,refs.json}`, `featuremap.json`, `STATE.md` | Regenerated archmap + recorded plan | generated ✓ |

**Risks**
- `a2ui.ts` (579 lines) and `a2ui-macros.ts` (595 lines) sit near the 600-line archmap cap -> keep logic in new sibling modules (`a2ui-catalog-v2.ts`, `a2ui-jsx-compiler.ts`, `a2ui-v2-macro.ts`) and verify `--lint --baseline`.
- Root `tsc --noEmit -p .` runs before `client` install in CI -> keep `client` excluded from root `tsconfig.json` and run `tsc --noEmit` inside `client` build script.
- `lint/rules/no-component-raw-use-effect.yml` forbids `useEffect` in `client/src/components/a2ui/**/*.tsx` -> derive state during render and place any external/stream timer hook in `client/src/hooks/`.
- iOS SwiftUI renderer lives in sibling repo `~/apps/claude companion` -> document exact SwiftUI primitive mapping in PR body for follow-up parity PR.

**Verify**
1. `bunx tsc --noEmit -p .`
2. `bun --bun run lint`
3. `(cd client && bun install --frozen-lockfile && bun run build) && bun run bundle:budget`
4. `bun run tools/archmap/cli.ts . --quiet && bun run tools/archmap/cli.ts . --check --lint --baseline /tmp/archmap-base.json`
5. `bun test --isolate`
6. Headless Chromium screenshots (`1440×900` + `390×844`, Light + Dark) of `design.html` and built `client/dist/index.html` compared against OpenAI `frame_02/03/04.jpg`.

### Change Plan — de-turso-rename (2026-12-05) — reconciled with 3 analyst reports
**Request:** De-Turso rename in claude-companion, code and docs only, ONE PR: `server/lib/turso.ts`→`tls-sqld.ts` (it is GCP tls-sqld on Cloud Run, a hand-rolled Hrana client); rename `TursoUnreachable` + `turso-test-*`; `TLS_SQLD_*` env with `TURSO_*` back-compat fallback (the only turso strings left in code); server emits `tls_sqld_unreachable`, old literal accepted everywhere the repo matches it (iOS pins it). Builds on 8d054d3 (docs lexicon done).
**Done when:** `bun test` + `bun run typecheck` green; archmap `--check --lint` clean; the mechanical grep gate (Verify 3) passes — every surviving turso string is in the enumerated allowlist A1-A7; Jeremie's manual pass clean.
**Prior art:** n/a — mechanical rename, no new capability (contained-fix class, no OSS scan). Pattern borrowed from the repo itself: the `mcp__tls__*`+`mcp__turso__*` dual-match (brain.ts:299-302, brain-preempt.ts:111-130) is the accept-both precedent this plan reuses for env and wire code.

**Target shape & drift**
- Reference for this intent (per the map's Intent; leader = the infrastructure itself — sqld/Hrana on Cloud Run, whose `/v2/pipeline` execute/batch API this client already mirrors): infra named after what it IS (tls-sqld), env namespaced per service (`TLS_SQLD_*`), ONE client module owning the Hrana protocol + token cache, contracts additive with a dated migration for shipped clients.
- Deviations today: legacy vendor name on module/class/functions/env/wire code; `source:"turso"` display literal + persisted `turso_note` node kind in canvas; `mcp__turso__*` + vendor-CLI `turso` refs (external names, not ours).
- This change moves toward: naming follows infrastructure (module/class/functions/env/wire code/`source`). Leaves for follow-up: iOS dual-read (filed at close), `turso_note` kind migration (filed at close — persisted, needs dual-read), MCP server rename in claude-config, vendor-CLI cleanup if retired, host env flips (Jeremie, PR body).

**State decisions**
- `agentToken`/`agentEnvRead` cache: stays in `tls-sqld.ts`, mutated by `readAgentToken()` + the 401-retry reset; no broadcast. Token precedence (H1+H2, replaces per-name env-beats-file for the window): `env:TLS_SQLD → file:TLS_SQLD → env:TURSO → file:TURSO` — new-name-anywhere beats old-name-anywhere, because a stale old-name systemd export must not defeat a fresh new-name file token on the 401 re-read (hard 401 otherwise). Agent-file read collects BOTH names from BOTH files (`env` then `secrets.env`, env-file first within a name) — never last-match-wins. URL is env-only (`tlsSqldEnv("url")`, no file source). `TLS_SQLD_TEST_REQUIRED`/`TURSO_TEST_REQUIRED`: truthiness preserved exactly — any non-empty string refuses (H7). The five legacy names live ONLY in the shim const + the regex arm.
- `brain_sync_outbox.last_error` rows keep old strings — display-only (retry keys on state/attempts/next_retry_at, brain-store.ts:328-344); no data migration.
- Wire code: ONE const `TLS_SQLD_UNREACHABLE = "tls_sqld_unreachable"` exported from `tls-sqld.ts`; all 18 emission sites use it.
- Canvas node kind `turso_note`: PINNED, unchanged (client-posted + persisted on both hosts + embedded in migration canvas.ts:153) — renaming is a separate dual-read /change, filed at close.

**Contracts touched** (from architecture.md + refs map)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| error body `{error:"turso_unreachable"}` on 503s — 18 sites (routes body:47, orchestrator:54, my-tasks:34, tasks-agent:27, goals:208; wiring brain-task-cancel:94, brain-pr-close:159, brain-pr-merge:256+266, brain-pr-update-branch:81, brain-pr-resolve-conflicts:80, brain-todo:22+37, repo-view:177, orchestrator:139, body-agent:68; class-keyed triage-engine:331-334, triage-repos:58-61) | endpoint field value | emit `tls_sqld_unreachable` via shared const | iOS BodyAgent.swift:168 + TasksAPI.swift:77 copy switches (STATE.md:393 evidence); refs map adds AppState+Dispatch.swift as a 3rd consumer; retry keys on 503 status not string (OrchestratorActions.swift:244); body-agent.ts:120 relays a peer's code verbatim — mixed-version surface is FLEET-level (iOS talks to mac AND zettlab, each emitting its own build's literal during rollout) | BREAK (copy only): shipped build falls to default copy on these 503s until iOS dual-read ships. Migration: (1) this PR emits new — zero in-repo production matchers (grep-verified ×2), acceptance = verbatim peer pass-through + docs; (2) Jeremie dual-reads the 3 iOS sites → TestFlight; (3) named removal: iOS drops the old arm once the dual-read build is the floor; nothing to remove server-side |
| `GET /api/canvas/linked-notes` `notes[].source` | endpoint field value | `"turso"`→`"notes"` (canvas.ts:454 union, :477 missing-note, :480 found-note; routes/canvas.ts:194,196 pass-through; note-media.ts:93 tolerant) | NO server matcher (verified ×2); iOS consumer UNVERIFIED — map blind spot (refs map has zero canvas modules) | additive-tolerant (display badge, permissive decode); manual pass item (d); iOS check BEFORE server ships if possible |
| canvas node kind `turso_note` (NODE_KINDS canvas.ts:14, NOTE_SOURCES :31, migration :153, `invalid_kind` validation :323) | persisted kind + client payload | NO change this PR | clients post it; stored in canvas DB on both hosts | pinned persisted contract — follow-up dual-read /change filed at close |
| `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`/`TURSO_TEST_URL`/`TURSO_TEST_AUTH_TOKEN`/`TURSO_TEST_REQUIRED` | env contract | read new `TLS_SQLD_*` first per the State-decisions precedence; old keeps working | systemd drop-ins, `~/.config/tls-agent/{env,secrets.env}`, `~/.local/bin/tls-agent-env` (Mac), ci.yml:76-81 (all Jeremie's) | backward compatible by mandate |
| `syncWorkerTaskToTurso` export (+ `lastTursoSync` state) in `server/wiring/worker-mcp.ts` | module export | renamed `syncWorkerTaskToSqld` / `lastSqldSync` (gate-forced: the old identifiers trip the plan's own grep gate; added on drift-check #411) | sole consumer `server/routes/worker-mcp.test.ts` (updated in the same commit) | internal-only, no wire/endpoint exposure — compatible |
| WS frames | — | none touched (wire code is HTTP-body only) | — | — |

**Files — one owner each** (single builder, one PR; module+preload move and ALL import updates land in ONE commit — a split tree fails every test at preload)
| file | change | lines now → after cap check |
|---|---|---|
| `server/lib/turso.ts` → `server/lib/tls-sqld.ts` (git mv) | class `TlsSqldUnreachable` (msg `tls-sqld unreachable: <reason>`), `sqldQuery/sqldExec/sqldTx` (types SqlArg/Row/QueryFn/ExecFn/Stmt/TxFn stay — turso-free, ~80-file fan-in), `TLS_SQLD_UNREACHABLE`, `tlsSqldEnv(kind)` shim, token precedence + dual-name dual-file agent read per State decisions | 167 → ~190 ✓ |
| `turso-test-preload.test-util.ts` → `tls-sqld-test-preload.test-util.ts` + `bunfig.toml:2` | preload path follows; reads via `tlsSqldEnv`; sets `TLS_SQLD_AUTH_TOKEN=test-token`, DELETES `TURSO_AUTH_TOKEN` + BOTH URL names (H5 — ambient legacy can't leak through the fallback); refusal names both var sets; REQUIRED truthiness unchanged (H7) | 50 → ~58 ✓ |
| `turso-test-guard.test-util.ts` → `tls-sqld-test-guard.test-util.ts` | REFUSED wording ("the only tls-sqld database…"); exports TEST_HOST/testDbUrl/guardFetch unchanged | 30 ✓ |
| `turso-test-db.test-util.ts` → `tls-sqld-test-db.test-util.ts` | imports `./tls-sqld`; `testDbConfigured` reads DUAL-name via shim (H4 — old-only CI must not silently skip the integration job); openTestDb/close write NEW names + DELETE old (H3); FIX string → new script path | 93 → ~99 ✓ |
| `turso-test-guard.test.ts` → `tls-sqld-test-guard.test.ts` | imports; agent-file fixture writes both names in BOTH orders across BOTH files (H1); cross-source 401 case (H2); REAL-FETCH fixture seeds production-looking values under BOTH names, asserts both scrubbed (H5); old-only AND new-only `testDbConfigured` cases (H4); fetch-transport pin now pins tls-sqld.ts | 162 → ~205 ✓ |
| `turso.test.ts` → `tls-sqld.test.ts`; `turso-tx.test.ts` → `tls-sqld-tx.test.ts` | class/message/`sqldExec` assertions; NEW fallback-order tests (new wins, old works, empty falls through) | 35 → ~62; 158 ✓ |
| `turso-test-schema.sql` → `tls-sqld-test-schema.sql`; `scripts/turso-test-schema.ts` → `tls-sqld-test-schema.ts` (+`.test.ts`) | header strings; imports; per-statement redirect WRITES NEW names + DELETES old, restores both after (H3 — with ambient `TLS_SQLD_*` the old-name write would be shadowed and the sync could target PRODUCTION); test :99 extended with ambient `TLS_SQLD_DATABASE_URL` asserting the allowlisted write still wins; `parseTable` keeps "turso db shell" (vendor CLI — A5) | 90; 155 → ~160; 110 → ~125 ✓ |
| `scripts/tls-test-sqld.ts` | import `schemaDb` from new path; token via `tlsSqldEnv("testToken")` | 201 ✓ |
| `server/lib/worker-invocation.ts:76` (`scrubAgentEnv`) | regex → `^(TURSO\|TLS_SQLD\|LIBSQL\|PHASE)_` — TURSO arm stays while the fallback honors it (reached from agy-feed.ts:1172, desk-runner.ts:122, command-catalog.ts:91, worker-invocation.ts:97); LIBSQL arm stays (vendor-neutral, no production read) | 343 ✓ |
| Scrub-fixture tests: `worker-supervisor.test.ts`, `agy-feed.test.ts`, `desk-runner.test.ts` | :1499 assertion regex → `/^(TURSO\|TLS_SQLD\|LIBSQL)_/i` + :1496 seed list gains TLS_SQLD_* (H6); agy-feed.test.ts:5, desk-runner.test.ts:228 add TLS_SQLD seeds | ±5 each ✓ |
| `server/lib/canvas.ts` + `canvas-refs.test.ts` + `routes/canvas.test.ts` | `source:"turso"`→`"notes"` (3 sites); flip canvas-refs.test.ts:85 + canvas.test.ts:220; EXTEND canvas-refs.test.ts:104 missing-note assertion with `source:"notes"` (:477 is unasserted today — a miss passes all tests); `turso_note` kind + its fixtures PINNED (A6); prompt string keeps `mcp__turso__note` (A4) | 484; ±6 ✓ |
| `server/wiring/body-agent.ts` + `routes/body-agent.test.ts` | local helper `turso()`→`sqldDown()`; log prefix; `err(503, TLS_SQLD_UNREACHABLE)`; pass-through :120 untouched; EXTEND body-agent.test.ts:301-310 to feed BOTH literals through a stubbed peer fileProposal and assert verbatim pass-through (fleet regression net) | 170; ±15 ✓ |
| Emission sites ×18 (Contracts row 1) | literal → `TLS_SQLD_UNREACHABLE`; comments/log prefixes → tls-sqld; brain-handoff `:157,455` + `:398` (dead value — error field never read, swap not drop) → const; resolver-work summaries move with the const (cosmetic, Opus-facing) | all ≤500 ✓ |
| ~109 importer files (grep `from "./turso"|"../lib/turso"`) | import specifier only, plus test-local identifiers: `const turso`→`db`, `tursoRows/tursoTask`→`dbRows/dbTask`, `"turso down"/"turso blip"`→`"sqld …"`, ids `zettlab:turso`/`zettlab:docker:turso-down`→`…sqld…`, wire-code assertions → `tls_sqld_unreachable` — triage-repos.test.ts:154 has the literal inside a HUMAN SUMMARY string (the easy miss); scrub/legacy-name fixtures KEEP old names (A3) | import-line churn ✓ |
| docs: brain-api, body-api, tasks-api, tasks-agent-api, orchestrator-dispatch-api, orchestrator-triage-api, one-stream-plan.md + `brain/bin/task-cancel:6,10` (prints JSON verbatim + names the literal) | name `tls_sqld_unreachable` (current behavior); no history rewrite | — |
| `architecture.{json,md,refs}.json`, `featuremap.json` | regenerate (featuremap IS generated — archmap target "companion"); refs.json KEEPS iOS `turso_unreachable` consumes until the sibling regens — expected (A8) | generated |
| `STATE.md` | this reconciled plan + tick pr-gates-ledger follow-up (2) at :414 `✅ de-turso-rename 2026-12-05` | — |

**Fan-in paths to guard**
- `bunfig.toml:2` preload is the only non-import path ref to old names (besides Jeremie's ci.yml) — same commit as the file move or EVERY test file fails at load (H8: bunfig is inside the gate).
- `tlsSqldEnv` is the single reader AND the single write-target-namer for tls-sqld.ts, preload, test-db, both scripts — the gate covers WRITES/DELETES of legacy names, not just reads (H3).
- `body-agent.ts:120` peer pass-through stays verbatim — nothing server-side may normalize or branch on either literal during the fleet rollout window.
- `scrubAgentEnv` keeps the TURSO arm as long as the fallback honors TURSO_* — a mid-transition host has real legacy secrets in env; children must not inherit them.
- Scripts `backfill-worker-pr-links.ts` / `body-investigate.ts` import `sqldExec`/`sqldQuery` (run by hand) — typecheck catches a miss.

**Risks**
- H3 (sharpest): old-name env WRITES shadowed by ambient new-name env → schema sync could target production → write-new+delete-old everywhere + the :99 ambient test + gate covers writes.
- H2: stale old-name systemd export + fresh new-name file token → hard 401 → cross-source precedence (State decisions) + test.
- H4: `testDbConfigured` silent-skip inversion while ci.yml still exports old names → dual-read + old-only/new-only guard cases; CI integration job cannot green with zero coverage.
- iOS copy degradation window on the 503s → accepted by the brief's emit-new mandate; retry unaffected (OrchestratorActions.swift:244); iOS dual-read follow-up filed at close; PR body flags it.
- Map blind spots: iOS repo absent on this host (3rd consumer AppState+Dispatch.swift found via refs map); canvas linked-notes iOS consumer unverifiable → manual pass (d), iOS check before server ships if possible.
- kb: touched modules have ZERO external packages (architecture.json `externals` empty for all 109 importers) — no package gotchas; one bun-runtime query (preload rename) returned nothing bearing. kb online.
- `turso_note` + vendor `turso` CLI + `mcp__turso__*` stay by design → follow-ups filed at close; PR body asks Jeremie about CLI/MCP retirement.

**Verify**
1. `bun test` → green (proves the preload move: any path miss fails every file at load); `bun run typecheck` → green.
2. Fallback/shim proof: `bun test server/lib/tls-sqld.test.ts server/lib/tls-sqld-test-guard.test.ts scripts/tls-sqld-test-schema.test.ts server/lib/worker-supervisor.test.ts` → new-wins, old-works, H1 order permutations, H2 cross-source 401, H3 ambient-redirect write wins, H4 old-only AND new-only, H5 both-names scrub, H7 REQUIRED truthiness, H6 regex — all green.
3. Mechanical grep gate (expected output EMPTY): `grep -rni turso . --exclude-dir=node_modules --exclude-dir=.git --exclude=architecture.json --exclude=architecture.md --exclude=architecture.refs.json --exclude=featuremap.json --exclude=STATE.md | grep -vE '<allowlist>'` where `<allowlist>` covers EXACTLY: **A1** tls-sqld.ts shim (five legacy names in ENV_NAMES + `(TLS_SQLD_AUTH_TOKEN|TURSO_AUTH_TOKEN)` arm + shim comment); **A2** legacy-name writes/deletes in tls-sqld-test-preload/tls-sqld-test-db/scripts/tls-sqld-test-schema; **A3** scrub regex arm (worker-invocation.ts:76) + legacy-seeding fixtures (worker-supervisor.test, agy-feed.test, desk-runner.test, quick-look.test, body-investigator.test, worker-progress-trace.test, orchestrator-dispatch.test, tls-sqld.test fallback cases, tls-sqld-test-guard.test both-names cases, tls-sqld-test-schema.test:99, the both-literals relay fixture in body-agent.test.ts, legacy-name comments in worker-pr-link.test.ts:18 + brain-task-cancel.test.ts:13, dual-name refusal strings in tls-test-sqld.ts:87 + tls-sqld-test-schema.ts:108,146 + tls-sqld-test-db.test-util.ts:49); **A4** `mcp__turso__` arms (brain.ts, brain-preempt.ts, canvas.ts:437, brain.test.ts:101-102, canvas-refs.test.ts:113); **A5** vendor CLI + external names (learned-allow.ts:70, auto-judge.ts:298-299,357, skill-loader.ts:133, worker-stream.hot.ts:45, schema-script parseTable, `.turso.io` guard domain in tls-sqld-test-guard.test-util.ts, `turso-table` dashboard component ids in body-agent.ts:23 + body-agent.test.ts + docs/body-api.md); **A6** `turso_note` (canvas.ts:13,14,17,31,153,409, routes/canvas.ts:24, canvas-refs.test fixtures, canvas.test.ts:43, routes/canvas.test.ts:211, user-prompt-canvas.test.ts:50); **A7** `.github/workflows/ci.yml`. Plus the file-list form: `grep -rli turso …` equals exactly the A1-A7 file set. (Amended on drift-check #411: A3/A4/A5/A6 enumerations completed to the shipped fixture set.)
4. `bun run tools/archmap/cli.ts . --quiet && bun run tools/archmap/cli.ts . --check --lint` → clean; commit regenerated maps (FIELD_GUIDE).
5. Emission spot-checks: `bun test server/routes/my-tasks.test.ts server/routes/body-agent.test.ts server/lib/canvas-refs.test.ts server/wiring/triage-repos.test.ts` → 503 body `{error:"tls_sqld_unreachable"}`; both-literals peer pass-through verbatim; `source:"notes"` incl. the missing-note branch; summary string carries the new code.
6. Manual pass (Jeremie, running build): (a) notes DB unreachable → phone Tasks/Body shows default copy (expected until iOS step 2), `bin/task-cancel` prints `tls_sqld_unreachable`; (b) boot with ONLY legacy `TURSO_*` → notes read works; (c) boot with ONLY `TLS_SQLD_*` → works; (d) canvas linked-notes view renders on the phone AND a `turso_note` card still links (pinned kind untouched); (e) PR CI green with dual-set secrets — integration job RUNS (not skipped: H4).

**Out of scope (Jeremie — the PR body lists these exact flips):** `.github/workflows/ci.yml` (79-81: dual-set or rename secrets `TURSO_TEST_URL`→`TLS_SQLD_TEST_URL`, `TURSO_TEST_AUTH_TOKEN`→`TLS_SQLD_TEST_AUTH_TOKEN`, plain-env `TURSO_TEST_REQUIRED`→`TLS_SQLD_TEST_REQUIRED` — H7: not a secret; :54,:86 comments name old paths); systemd drop-ins on zettlab + Mac (`Environment=TURSO_*`→`TLS_SQLD_*`, dual-set or rename — flip env+file TOGETHER per host, else the H2 precedence is what saves the 401 re-read); `~/.config/tls-agent/{env,secrets.env}` on both hosts + `~/.local/bin/tls-agent-env` on the Mac (exports TURSO names; this host's copy exports none — verified); iOS dual-read (BodyAgent.swift:168, TasksAPI.swift:77, AppState+Dispatch.swift) → TestFlight, then drop the old arm; `turso_note` kind migration (dual-read, own /change); MCP server rename (`mcp__turso__*`→tls) in claude-config; vendor `turso` CLI refs if the CLI is retired; `LIBSQL_AUTH_TOKEN` stays (vendor-neutral legacy, no production read — confirmed). STATE.md history entries stay untouched except the :414 tick.

**Analyst findings** (three change-analyst reports, reconciled 2026-12-05 — corrections folded in above)
1. *Wire code:* 18 emission sites confirmed with line numbers (Contracts row 1); zero in-repo production matchers (second grep verification). brain-handoff.ts:398 constructs the literal but never reads it — dead value, swapped to the const (not dropped: keeps the union shape). resolver-work.ts embeds the string into Opus-facing summaries — cosmetic, moves with the const. task-cancel prints the JSON verbatim (comment :6,:10 updated). Mixed-version surface is fleet-level (iOS↔mac+zettlab) → pass-through verbatim + the both-literals regression test in body-agent.test.ts. triage-repos.test.ts:154 (literal inside a human summary) named as the easy miss.
2. *Canvas:* "no server matcher" verified. `:477` missing-note branch was unasserted — canvas-refs.test.ts:104 extended with `source`. CRITICAL: node kind `turso_note` is client-posted AND persisted on both hosts AND embedded in migration canvas.ts:153 — pinned as a persisted contract (A6), its migration is a separate dual-read /change filed at close; renaming it here would break stored rows + client payloads.
3. *Env:* H1 agent-file order (was last-match-wins) → collect-both prefer-new, fixtures in both orders/files. H2 cross-source 401 trap → precedence decision in State decisions. H3 old-name writes shadowed by ambient new-name env (schema sync could hit PRODUCTION) → write-new+delete-old + :99 ambient test + gate covers writes. H4 `testDbConfigured` silent-skip → dual-read + guard cases. H5 preload scrub both names. H6 worker-supervisor.test.ts:1499 regex + seeds. H7 REQUIRED truthiness preserved; flip list includes plain-env `TURSO_TEST_REQUIRED`. H8 bunfig inside the gate. `~/.local/bin/tls-agent-env` (Mac) added to Jeremie's list; `LIBSQL_AUTH_TOKEN` confirmed vendor-neutral, correctly untouched.

### Change Plan — herdr-retire (2026-12-04) — ✅ shipped #407 (e712c93), zettlab deployed 2026-12-05; Verify 5-6 server-side green, phone/Mac passes pending
**Request:** "We don't use herdr anymore — remove all of it, not just the dormant reaper." Deletion change: delete whole modules, no no-op stubs, no dead-but-wired code.
**Done when:** (1) `grep -ri herdr server/ hooks/ brain/bin cli.ts` finds only the `headless:` address values, historical docs and the `SUBCOMMAND_TOOLS` display word; (2) full test suite + tsc green, archmap `--lint` ≤ the 3 baseline warnings; (3) zettlab runs with no `[brain-workers]`/`herdr` log lines and phone spawn/shell/commands verified by Jeremie on device.
**Prior art:** nadeesha/ts-prune (2.1k★, MIT, active) + knip (dead-export linters) → **reuse** as a post-deletion sweep (`bunx ts-prune`), not as the cutter — every cut here is map-adjudicated below. No code to borrow; nothing to build except one tmux shell-spawn restore (git salvage).

**Target shape & drift**
- Reference (intent: hook→phone bridge, iOS the only client): the field leader is Claude Code's own Remote Control (the repo already chases /rc parity, STATE Phase 12). Mapping: their one session = one address → our `Session.key` + **one** pane substrate (tmux) for interactive sessions; their headless/SDK mode → our desk/brain/worker `claude -p` stream-json runners; their relay → our WS frames; side effects in `wiring/`, policy in `lib/`; contracts additive for the shipped iOS build.
- Deviations today: a second substrate (herdr) wired parallel to tmux through ~30 modules (inject, dialogs, mirror, spawn, shells, ended-resume, scrapes, reaper) even though `realHerdr` has been a throw-stub since the headless cutover; dead factories kept alive only by tests (`createBrainLead`, `brainRestore`, the whole offpane `/help` scrape stack superseded by `command-catalog`'s headless probe 2026-11-18); the `herdrPane` field drifted into the headless session address (`headless:brain|desk:|worker:|agy:`).
- This change moves toward: one substrate, dead code out. **Frame of reference:** `Session.herdrPane` stays the stable session-address field (no rename) — renaming an address every consumer reads is how a deletion becomes a whole-world shift; the misnomer gets a field comment, rename is a follow-up. Leaves for follow-up: `herdrPane`→`pane` rename (wire-visible, iOS-coordinated) → file task; claude-config `dispatch-runner.ts` herdr machinery (`herdrAttempt`, `chooseRunner` already forced-legacy) → sibling-repo task; worker-blocked endpoint re-eval after that; iOS build widening `PaneMirror.canMirror` to tmux + ended-UI deletion (`CompanionClient.swift:418-442`) + `herdrPane` test fixtures → next iOS build.

**State decisions**
- `spawnedAgents` (herdr.ts), `settled`/`closing`/`announced` (brain-workers), `scrapes` (offpane-herdr), `errors`/`seenLive` (takeover-liveness): die with their modules. No replacement — nothing left to own.
- `endedStore` (ended-sessions, in-memory): deleted; its only producer is `herdr-workspace.ts:13` (herdr-only), so it has been empty on zettlab since 2026-11-12 and every resume tap has 410'd since. `agent:"ended"` rows stop appearing in the wire list. Persistence: none. **Session-resume as a route dies with it (Analyst 1):** desk chats are resumed by messaging their live desk row (desk-deliver), never via the ended store; `deskRunner.adopt` stays (live callers `hooks.ts:541`, `desk-deliver.ts:43`).
- Shell store: stays in `lib/shell-sessions.ts`, tmux-only; announced by the existing `sessions` frame (`wireSessions`).
- `Session.herdrPane`/`herdrAgent`: stay, owner `lib/sessions.ts`; now written only by headless producers (brain-headless, desk-runner, worker-session, agy-feed, discover's `headless:agy:`).
- `brain_trace` worker rows: persisted in SQLite (`brain-trace.ts:13`) and replay via `latestRows()`/`rowsSince()`; iOS renders them `.other` (safe). One-time `DELETE FROM brain_trace WHERE kind='worker'` at deploy so dead-workspace rows stop replaying forever.

**Contracts touched** (from architecture.md; iOS claims verified against source @ 9f7bfb1, `~/leads/claude-companion-ios`)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `sessions` frame rows | frame content | `agent:"ended"` rows gone; no field changes | iOS permissive decode verified (`WSFrame.swift:82`, `SessionWaiting.swift:60,87-91`) | **subtractive, wire-safe** |
| `brain_trace` `worker` row kind | frame content | no longer emitted; persisted rows purged once at deploy; `contracts/brain/trace.worker.json` deleted | iOS maps unknown→`.other`; `brain-trace.test.ts:70` stays green (11 fixtures ≥ 7) | subtractive, wire-safe |
| `POST /hooks/brain/sessions` | hook endpoint | `close` op removed (400 `unknown_op`); `list` drops `sessions`+`mode` → `{ok, liveSessions}` (`foreign` was never in it — only on `/api/brain/workers`); `send`/`tell-brain` unchanged | `brain/bin/sessions` (in-repo, edited), brain LLM, `brain/CLAUDE.md:39` (names no fields — no edit) | safe — loopback + task-id gated, no remote caller |
| `GET /api/brain/workers` | endpoint | deleted (handler `routes/brain.ts:541-544`, doc `brain-api.md:50`) | zero callers repo-wide + iOS grep empty | safe |
| `POST /api/sessions/resume` | endpoint | **deleted whole** (desk branch's only input is the dead endedStore — Analyst 1) | iOS caller `CompanionClient.swift:422` reachable only from ended-row UI, which needs ended rows (none since 2026-11-12) | safe; stale tap → 404 (see Risks) |
| `POST /api/sessions/ended/delete` | endpoint | deleted with the store | iOS caller `CompanionClient.swift:442`, same reachability | stale tap → 404 → alert "Couldn't close it (status 404)" (`AppState+Sessions.swift:299`) — **accepted, no shim** (Analyst 2) |
| `POST /api/spawn-session` | endpoint | `app:"tmux"` now accepted (TMUX_RETIRED refusal dropped — self-heals `BoardModel.swift:588`); `app:"herdr"/"ghostty"` → `app_retired` — a **new refusal of a today-succeeding silent-tmux path** (`spawn-session.ts:511`), zero verified senders (iOS sends tmux/auto/none); shell 200 reply `app` flips `"herdr"`→`"tmux"` (`api.ts:394`, no iOS decode) | iOS `BoardModel.swift:588`, `CompanionClient.swift:325` | safe |
| `X-Companion-Herdr-Pane` header | hook ingress | no longer read (single read site `hook-common.ts:127`); inert on all live traffic since 2026-11-12 | deployed senders `~/.claude/hooks/_lib.sh:121`, `~/.agents/hooks/_lib.sh:121`, `~/claude-config/hooks/_lib.sh:121` (+ Mac) | ignored header, safe |
| `dispatch-runner: herdr` task line | cross-repo (claude-config) | no longer written | `chooseRunner` force-legacy verified; live `fallback_reason` reads `"kill-switch"` (~/.claude/.dispatch-herdr-disabled exists) — cosmetic | safe; claude-config unchanged in this PR |
| WS `/api/terminal`, pane-mirror | ws | tmux-only; herdr source/sizer deleted. **iOS `canMirror` is herdr-only (`PaneMirror.swift:20-25`) → phone mirror already dead on zettlab, dies on Mac at next pull; restore = iOS build (follow-up)** | iOS Terminal view | `not_herdr` 409 kept but decoded nowhere (vacuous, free) |

**Files — one owner each** (single builder, commit per phase; ~4,400 lines out, ~80 in)
| file | owner | change | lines now → after cap check |
|---|---|---|---|
| Phase 1 — reaper: `wiring/brain-workers.ts`, `lib/brain-workers.ts`, `wiring/brain-restore.ts`, `wiring/takeover-liveness.ts` + tests `wiring/brain-workers.test.ts` (incl. :332-339 workers-route block), `lib/brain-workers.test.ts`, `wiring/brain-restore.test.ts` | builder | DELETE all (restore/liveness already caller-less) | −1,167 |
| `server/routes/brain.ts` | builder | drop `workers` dep, `close` op, survey in `list`, `GET /api/brain/workers`; header comment :41; `routes/brain.test.ts`: list asserts exact `{ok, liveSessions}` body, two close tests → `{op:"close"}` 400 `unknown_op` | 559 → ~510 ✓ cap |
| `server/wiring/brain-headless.ts` | builder | drop `brainWorkers` import + `sweptLegacyHerdr` one-shot | 564 → ~558 ✓ |
| `server/wiring/brain-lead.ts` + test | builder | delete dead `createBrainLead`/`LeadDeps`/`clearLead` + herdr imports (live `brainLead` is tmux) | 276 → ~190 ✓ |
| Phase 2 — transport: `lib/herdr.ts`, `lib/herdr-socket.ts`, `lib/herdr-inject.ts`, `lib/herdr-workspace.ts`, `lib/herdr-fake.test-util.ts` + tests `herdr.test.ts`, `herdr-socket.test.ts` | builder | DELETE; first relocate `INJECT_QUEUE_MS`/`INJECT_SEND_MS` → `lib/key-gate.ts` (upstream of all four inject consumers, no cycle), `isHooklessInput` → `lib/submit-confirm.ts` | −647 |
| `lib/keyboard-inject.ts`, `lib/inject-verified.ts`, `lib/submit-confirm.ts`, `lib/session-pane.ts`, `lib/pane-clean.ts`, `lib/dialog-watch.ts`, `lib/model-control.ts`, `lib/command-menu.ts`, `lib/orphan-question.ts`, `lib/tmux-inject.ts`, `wiring/dialogs.ts`, `wiring/auto-compact.ts`, `routes/dialogs.ts`, `lib/terminal-bridge.ts`, `lib/pane-mirror.ts`, `wiring/pane-mirror.ts` | builder | delete herdr branches/deps/opts (tmux path becomes the only path); drop `herdrSocketSource`+`HerdrPaneSizer` | each −5…−60 ✓ |
| `lib/sessions.ts`, `routes/hooks.ts`, `lib/discover.ts`, `lib/hook-common.ts` | builder | cut `herdrSessionGone` calls, `herdrPaneFromEnv`, `herdrMeta` (single read :127), `x-companion-herdr-pane`; keep every `headless:` use. `routes/hooks-brain.test.ts:73-89` goes RED — reseed adoption fixture via a `headless:` record + add stale-header case (200, `herdrPane === ""`) | 660→~652 ⚠ legacy, 573→~570 ✓, 608→~590 (drops under cap), 145→~135 ✓ |
| `lib/brain-preempt.ts` | builder | `MUTATING_SESSIONS_BIN_RE` (:58): drop `close\|` → `(send|tell-brain)` | 147 → ~147 ✓ |
| Phase 3 — spawn/shell/ended: `lib/spawn-session.ts` | builder | delete `spawnInHerdr`/`spawnMacAuto`/`spawnLinux`/`spawnInGhostty`/`ghosttyOpenArgv`/herdr naming, dead `app` local (:493) + `TMUX_RETIRED`; `SpawnApp` = tmux/auto; herdr/ghostty → `APP_RETIRED` | 513 → ~330 ✓ |
| `lib/spawn-seed.ts` | builder | delete `deliverSeed`/`SeedDeps` (herdr-only); keep `parseSeed`/`checkoutForRepo` | 71 → ~40 ✓ |
| `lib/ended-sessions.ts` + test, `lib/session-archive.ts`, `wiring/shell-sessions.ts`, `routes/api.ts` | builder | delete store + prune + rebroadcast; **delete whole `/api/sessions/resume` route** (:238-266) + `/api/sessions/ended/delete` (:268-281) + seed block (:220-234); flip shell reply `app:"herdr"`→`"tmux"` (:394). `api-resume.test.ts` DELETE; `api-spawn-desk.test.ts:72` resume case delete | 287+57+64+507 → gone/~50/~60/~445 ✓ |
| `lib/shell-sessions.ts` + test | builder | herdr out; **restore tmux shell spawn** (salvage pre-#268 design: detached `sh-<dir>`, `@companion_shell` tag; list/attach/close already tmux-capable); extend `shell-sessions.test.ts:58` wireSessions case: assert no `agent:"ended"` rows | 443 → ~360 ✓ |
| Phase 4 — scrapes: `lib/command-offpane.ts`, `command-offpane-cache.ts`, `command-offpane-herdr.ts`, `command-offpane-launch.ts`, `command-offpane-home.ts`, `lib/scrape-registry.ts` + 3 tests | builder | DELETE cluster (superseded by `command-catalog` headless probe); cut `reapScrapeSessions` boot call in `cli.ts:268`, scrape filters in `discover.ts`/`hook-common.ts`; `commandCatalog` untouched | −2,032 |
| Phase 5 — surface: `wiring/orchestrator.ts`, `wiring/body-agent.ts`, `wiring/repo-view.ts` | builder | drop `runner?: "herdr"` param + `dispatch-runner:` line + the two call-site args; `body-agent.test.ts:258` + `repo-view.test.ts:243` flip to assert the line's **absence** | 260/172/203 → −5 each ✓ |
| `hooks/_lib.sh`, `hooks/companion-codex-hook.sh`, `brain/bin/sessions`, `lib/desk-runner.ts` (env-scrub regex), `server/companion-server.ts` + `lib/agents-home.ts` (comments) | builder | drop pane header, `close` op, `HERDR_.*`/scrape vars from scrub, stale comments | small |
| contracts + docs: `contracts/brain/trace.worker.json`, `docs/herdr-only-migration.md`, `docs/herdr-spawn.md`, `scripts/herdr-zettlab-setup.sh` | builder | DELETE; `docs/brain-api.md` (−`worker` from kind union :40, −workers row :50, −close op :84 + close table :121-129, −REAP :119, leads § herdr→tmux), `docs/orchestrator-triage-api.md` (−runner line) | — |
| tests asserting herdr transport (`keyboard-inject`, `submit-confirm`, `session-pane`, `pane-clean`, `orphan-question`, `inject-guard`, `dialogs-labelled-rule`, `pane-mirror` ×2, `terminal-bridge`, `discover`, `sessions`, `brain-headless`, `hooks-dispatch-worker`, `canvas-pick-delivery`, `wiring/brain*`) | builder | delete herdr cases; `herdrPane:"headless:…"` fixtures stay (field lives). (`sessions.test.ts`/`brain-headless.test.ts` had no herdr cases — unchanged.) | — |
| drift-amendment 2026-12-05 — grep-sweep + deletion-paired leftovers: comment/fixture herdr-scrub in `lib/brain.ts`(+test), `lib/brain-trace.ts`, `lib/command-list.ts`, `lib/dispatch-worker.ts`, `lib/worker-blocked.ts`(+route test+api doc — module stays per scope guard), `lib/worker-hook-gate.ts`, `lib/worker-mcp.ts`, `lib/suggest-cleanup.ts`(+test), `routes/model.ts`, `wiring/brain.ts`; deletion-paired test updates `spawn-herdr`/`spawn-seed`/`session-archive`/`desk-runner`/`api-shell-close`/`merge-gate` ×2/`brain-lane-isolation` (reseed `herdr:p_lane_a`→`headless:brain`, Analyst-7 pattern); code consequences `lib/inject-guard.ts` (`agent_blocked`, herdr-only), `wiring/desk-deliver.ts` (dead herdr 409 branch), `server/state.ts` (`mirror.tmux` required — Contracts row 10) | builder | swept + paired edits surfaced by the build; verified benign by the drift check | small |
| test-isolation (unplanned, forced by the deletion reshuffle — 11 test files deleted, 50 touched; bun load order exposed latent shared-state pollution): `turso-test-preload.test-util.ts` (pin COMPANION_AUTH_TOKEN + seeded legacy-schema COMPANION_DB_PATH), `voice-memo.ts` (test-only reset export), `turso-test-schema.ts`+test (env save/restore), `orchestrator-chat.test.ts` (fixture via preload, assertions intact), `a2ui`/`brain-a2ui`/`brain-task-cancel` tests (wipes scoped), `gauge`/`wrong-type-body`/`note-media` tests (polluter teardowns) | builder | restore suite isolation; no assertion weakened | small |

**Fan-in paths to guard**
- `fileProposal()` is reached from `wiring/body-agent.ts`, `wiring/repo-view.ts`, `wiring/proposals.ts`, `wiring/brain-handoff.ts` — only the first two pass `runner`; signature change must compile all four (tsc gate).
- `spawnCompanionSession()` (route `POST /api/spawn-session`) and `spawnInTmuxDetached()` (also `wiring/brain-lead.ts`) — `SpawnResult` keeps `herdrPane?` (headless brain reports `headless:brain` through it; `wiring/brain.ts:296,358` match on it).
- `keyGate.send` timing: relocated `INJECT_QUEUE_MS=2000`/`INJECT_SEND_MS=4000` keep exact values — `keyboard-inject`, `inject-verified`, `submit-confirm`, `tmux-inject` all read them.
- `sessions.prune` / `POST /hooks/session-end`: removing `herdrSessionGone` must not drop `logRemoval`/`adoptDead` (desk adoption, incl. `hooks.ts:541` `deskRunner.adopt`) or the headless-victim split in hooks.
- `commandCatalog` (`routes/command.ts` list/suggest, `brain-headless`/`desk-deliver` `noteLine`) must be untouched by the offpane deletion — it is the live command source.

**Risks**
- **Mac may still run herdr (biggest open risk):** this repo is shared. `realHerdr` is already a throw-stub, but the pane-mirror socket source still works on the Mac today and 409s at next pull; ended-resume and herdr shells die there too. Nothing remote calls the sessions-close route (loopback + task-id + pid gated); `/api/brain/workers` has zero callers (map + iOS source grep @ 9f7bfb1) → mitigation: Jeremie confirms "herdr retired on the Mac too" before merge; deploy zettlab first; Mac herdr launchd/unit removal in Verify; rollback = revert the merge.
- **Phone mirror is already dead and stays dead until an iOS build:** `PaneMirror.canMirror` (9f7bfb1) requires a herdr pane, so zettlab sessions have shown `NoTerminalPanel` since 2026-11-12; this change makes it permanent server-side. Not a regression — but the restore (widen `canMirror` to tmux) is iOS work, filed as follow-up; do not promise mirror in this PR's manual pass.
- **Stale-tap UX (accepted, no shim):** resume/ended-delete deleted → a sheet opened before deploy and tapped after gets 404 → iOS alert "Couldn't close it (status 404)" (`AppState+Sessions.swift:299`), not the silent 410 dismissal. Population ≈ one self-resolving tap; the no-stub rule wins. An open EndedSessionSheet at deploy errors on tap — graceful (Analyst 10).
- **Session-resume dies entirely (Analyst 1, decision a):** no test seeds the store through the desk-adopt path, so nothing turns red; the route has 410'd everything since 2026-11-12. iOS ended-UI deletion is the filed follow-up.
- Old hook copies keep sending `X-Companion-Herdr-Pane` → server ignores unknown headers; deployed copies (`~/.claude`, `~/.agents`, `~/claude-config`, + Mac) refreshed by the normal hook sync, not this PR.
- kb: touched modules import **zero external packages** (architecture.json `externals` — all builtins/relative); kb-api reachable, no package gotchas applicable.
- Scope guard: `worker-blocked` route/lib stays (inbound contract of claude-config's runner); `SUBCOMMAND_TOOLS` keeps the literal `"herdr"` (a Bash-tool display word, not the integration); iOS test fixtures naming `herdr` keys are the next iOS build's problem, not this PR's.

**Verify**
1. `bun test` (full) + `bunx tsc --noEmit` → green; `bunx ts-prune | grep -i herdr` → empty.
2. `bun run tools/archmap/cli.ts . && … --lint` → 0 blocking, ≤3 baseline warnings (discover may drop under cap — an improvement, not a regression); routes/brain.ts ≤ ~510, routes/api.ts ≤ ~445.
3. `grep -rni "herdr" server/ hooks/ brain/bin cli.ts scripts/ docs/ contracts/ | grep -v "headless:\|herdr-teardown\|SUBCOMMAND_TOOLS\|not_herdr"` → empty.
4. **iOS source grep (runnable here — repo at `~/leads/claude-companion-ios` @ 9f7bfb1; the map's `~/apps/claude companion` ref is stale/absent):** `grep -rn "herdr\|brain/workers\|sessions/resume\|sessions/ended" --include="*.swift"` → DONE at plan time: production hits only `CompanionClient.swift:418-442` (ended UI, unreachable without ended rows) + `PaneMirror.swift` canMirror; all other hits are test fixtures. Re-run post-change to confirm nothing new.
5. Deploy (manual, zettlab): remove `COMPANION_BRAIN_REAP=on` from `~/.config/systemd/user/claude-companion.service.d/`, `systemctl --user daemon-reload && systemctl --user restart claude-companion`; `systemctl --user disable --now herdr` (already inactive) and remove its unit; one-time `sqlite3 "$COMPANION_DB_PATH" "DELETE FROM brain_trace WHERE kind='worker'"`; confirm zero `[brain-workers]`/`herdr` lines in companion.log across a restart.
6. Live on zettlab: phone spawns claude (desk row appears), codex (tmux), a shell (`sh-*` tmux, attach + type + close from phone); board drag-spawn (`app:"tmux"`) now succeeds; `/api/command/list` returns the catalog; mirror gate by curl (phone can't mirror on this iOS build — Analyst 9): `curl -i -H "Authorization: Bearer $TOKEN" "https://<host>/api/pane-mirror?key=<tmux-session-key>"` → 101 upgrade (and 409 `not_herdr`-class refusal for a pane-less key); brain turn + `bin/sessions list` from the brain; `dispatch` a task and see it run legacy headless.
7. Mac pass: Jeremie's manual pass on the running build — per finding: ended sheet gone cleanly, Terminal tab spawn/attach (mirror knowingly absent — iOS follow-up), command menu, brain chat — the plan is not shipped until that pass is clean.

**Out of scope:** `herdrPane` field rename; claude-config herdr removal (`dispatch-runner.ts`, `DISPATCH_RUNNER` env, the kill-switch file); iOS changes (`canMirror` widening, ended-UI deletion, fixtures); `worker-blocked` removal; `docs/herdr-teardown.md` and historical STATE.md plans (history stays).

**Assumptions (auto mode):** herdr is retired on the Mac too (Jeremie's words are global); phone-shell spawn is restored on tmux rather than deleted (only user-facing capability otherwise silently dead since 2026-11-12; pre-#268 design in git); `herdrPane` keeps its name as the headless address; session-resume dies with herdr (Analyst 1a — desk rows resume by messaging, not via the ended store).

**Analyst findings (2026-12-04 — 10/10 contract analysts; iOS source @ 9f7bfb1, `~/leads/claude-companion-ios`)**
1. **endedStore × resume desk branch (contradiction, two analysts):** the "desk branch unchanged" claim was wrong — `api.ts:246-251` builds `deskRunner.adopt` FROM `endedStore.get(key)`, and the store's only producer is herdr-only. **Decision (a):** the whole `/api/sessions/resume` route dies; desk resume = messaging the live desk row. Contracts + Files amended; `api-resume.test.ts` deleted, `api-spawn-desk.test.ts:72` case deleted. No test seeds the store through desk-adopt, so nothing turns red.
2. **Stale-tap codes:** resume already 410s (`api.ts:250`, pinned by tests); a deleted `ended/delete` 404s → iOS alert (`AppState+Sessions.swift:299`), not silent dismissal (`:297`). **Decision:** accept the alert, no one-cycle 410 shim — population is a pre-deploy-open sheet at worst, self-resolving; the no-stub rule wins. In Risks + manual pass.
3. **spawn-session drift:** on main, herdr/ghostty/auto all reach `spawnInTmuxDetached` (:511; `app` local :493 dead) — `app_retired` is a NEW refusal of a currently-succeeding path, not a reroute. Verified senders: `BoardModel.swift:588` `app:"tmux"` (self-heals when TMUX_RETIRED drops), `CompanionClient.swift:325` `"auto"`, spawnShell none. Refusal confirmed; Contracts row reworded; shell reply `app:"herdr"`→`"tmux"` (`api.ts:394`) added to Files.
4. `list` body is `{ok, sessions, mode, liveSessions}` — `foreign` only on `/api/brain/workers`. Contracts row fixed; `brain-preempt.ts:58` regex loses `close|`; `routes/brain.ts:41` comment + `brain-api.md:84,121-129` in Files; `routes/brain.test.ts` list asserts exact body, close tests → 400 `unknown_op`. `brain/CLAUDE.md:39` names no fields — verified no edit needed.
5. `/api/brain/workers`: handler `routes/brain.ts:541-544` + doc `brain-api.md:50` + test block (in the deleted `wiring/brain-workers.test.ts`) — zero callers repo-wide, confirmed.
6. `brain_trace` worker rows persist in SQLite and replay. Added: `contracts/brain/trace.worker.json` deleted (`brain-trace.test.ts:70` enumerates fixtures, 11 ≥ 7 stays green), kind-union doc `brain-api.md:40`, one-time deploy `DELETE FROM brain_trace WHERE kind='worker'`.
7. `X-Companion-Herdr-Pane`: single read site `hook-common.ts:127`; deployed senders corrected to `~/.claude/hooks/_lib.sh:121`, `~/.agents/hooks/_lib.sh:121`, `~/claude-config/hooks/_lib.sh:121` (+ Mac). `hooks-brain.test.ts:73-89` goes RED — added to Files: reseed via `headless:` record + stale-header case (200, `herdrPane === ""`).
8. `dispatch-runner:` line: force-legacy confirmed, but the live `fallback_reason` is `"kill-switch"` (kill-switch file present) — cosmetic, noted. `body-agent.test.ts:258` / `repo-view.test.ts:243` flip to assert absence. claude-config unchanged in this PR.
9. Mirror: `not_herdr` decoded nowhere (kept, vacuous); Mac herdr-pane mirror 409s at next pull; **`canMirror` herdr-only on this build → phone mirror already dead on zettlab, restore is iOS work** — in Risks; Verify 5's "mirror a tmux session" replaced with a curl 101/409 gate check.
10. `sessions` frame: permissive decode verified (`WSFrame.swift:82`, `SessionWaiting.swift:60,87-91`) — compat relabelled "subtractive, wire-safe"; `shell-sessions.test.ts:58` extended (no `agent:"ended"` rows); open-sheet-at-deploy edge named in Risks.
11. iOS repo found on this host (`~/leads/claude-companion-ios` @ 9f7bfb1; map ref `~/apps/claude companion` stale) — the herdr/workers/ended grep is Verify step 4, already run once at plan time (results above).

### Change Plan — janitor-sweep (2026-12-04) — ✅ shipped #406 (8a9c8cc), zettlab deployed 2026-12-04; janitorTick live
**Request:** brain-as-flow slice 4 (`~/.agents/flows/brain-flow/DESIGN.md`): move the janitorial poll schedules to the weft `pr-watch` flow — receipt relay (10 s), blocked-worker sweep (60 s), worktree sweep (5 min). Companion keeps the passes and their state.
**Finding (out of scope):** the brain-workers reaper's `start()` has no production caller — dormant since 2026-11-12 (no `reaper mode` log line at any boot since). NOT woken by this slice (mode env could make pokes destructive); revive-or-delete is a separate decision for Jeremie.
**Done-when:** no `setInterval` for the three loops; `POST /hooks/brain/janitor-sweep` (loopback + `FLOW_INGRESS_KEY`) runs each pass at its own cadence (gates in a `createJanitor` factory: receipt 10 s, blocked 60 s, worktree 300 s); the receipt relay's event-driven kick on turn end stays; pr-watch pokes every 10 s.
**Contracts touched:** NEW endpoint `POST /hooks/brain/janitor-sweep` (additive; sole consumer: pr-watch flow). `startWorkerReceiptRelay`/`startWorkerSessionPrune` lose their intervals (callers in cli.ts unchanged). No wire changes.
**Files:** `server/wiring/worker-mcp.ts` (export `runReceiptRelay`, extract+export `runWorktreeSweep`, drop both intervals), `server/wiring/worker-blocked.ts` (drop top-level interval, export `runBlockedSweep`), `server/routes/brain-sweeps.ts` (`createJanitor` + route), `server/routes/brain.test.ts` (janitor gate + auth tests), `docs/brain-api.md` (row), `STATE.md` (this plan).
**Verify:** targeted tests; tsc/lint/archmap; live: pr-watch `janitorTick` chain (`*/10 * * * * *`) → 200s in `weft runs`; receipts still land in the brain thread.

### Change Plan — deploy-sweep (2026-12-04) — ✅ shipped #405 (929e61b), zettlab deployed 2026-12-04; pr-watch deployTick live (first self-fired poke 200 at 15:23 UTC)
**Request:** brain-as-flow slice 3 (`~/.agents/flows/brain-flow/DESIGN.md`): move the auto-deploy **poll schedule** to the weft `pr-watch` flow; companion keeps the deploy logic, debounce state, ledger rows and the restart itself. Side effect: the restarter no longer lives inside the process it restarts' schedule.
**Done-when:** no `setInterval` drives auto-deploy; `POST /hooks/brain/deploy-sweep` (loopback + `FLOW_INGRESS_KEY`) runs one `createAutoDeploy.tick()` (both repos, debounce state intact); `startAutoDeploy` still creates the live instance + `confirmBoot`; the pr-watch flow pokes it every 60 s (offset from the stuck poke).
**Contracts touched:** NEW endpoint `POST /hooks/brain/deploy-sweep` (additive; sole consumer: pr-watch flow). `startAutoDeploy` loses the interval (sole caller `companion-server.ts:93`, unchanged — live instance + confirmBoot still start). No wire changes.
**Files:** `server/wiring/auto-deploy.ts` (drop interval + `POLL_MS`, keep everything else), `server/routes/brain.ts` (route + `runDeploySweep` dep, mirrors `deps.deploy ?? autoDeploy()?.deployNow`), `server/routes/brain.test.ts` (route tests), `docs/brain-api.md` (row), `STATE.md` (this plan).
**Verify:** targeted tests (auto-deploy, routes/brain); tsc/lint/archmap; live: flow poke → 200 + a deploy ledger row on the next merged PR; a poke during a restart may drop the connection — expected, next poke confirms via `confirmBoot`.

### Change Plan — pr-watch-sweep (2026-12-04) — ✅ shipped #404 (79a217f), zettlab deployed 2026-12-04; pr-watch flow live (first self-fired poke 200)
**Request:** brain-as-flow slice 2 (`~/.agents/flows/brain-flow/DESIGN.md` strangle order): move the stuck-events/green-PR **poll schedule** to the weft `pr-watch` flow; companion keeps the logic, state (cursor/cooldowns/seen), card building and re-verification.
**Done-when:** no `setInterval` drives stuck-events in the server; `POST /hooks/brain/stuck-sweep` (loopback + `FLOW_INGRESS_KEY` bearer) runs exactly one `tick()`; the `pr-watch` flow pokes it every 60 s; the green-PR 3-min gate stays inside `tick()`; restart replays nothing (cursor still in `brain_kv`).
**Contracts touched:** NEW endpoint `POST /hooks/brain/stuck-sweep` (additive; sole consumer: the pr-watch flow). Removed export `startStuckEvents` (sole consumer: `companion-server.ts:93`). `createStuckEvents` return loses `start()` (no test uses it — all 17 call `tick()`). No frame/wire changes; `turso_unreachable` untouched.
**Files:** `server/wiring/brain-stuck-events.ts` (drop timer/`start`/`POLL_MS`, export `runStuckSweep`), `server/companion-server.ts` (drop the start call + import), `server/routes/brain.ts` (route + flow-bearer guard reusing `resolveVaultKey`), `server/routes/brain.test.ts` (route tests: 403 no/wrong key, 200 runs tick), `docs/brain-api.md` (route doc), `STATE.md` (this plan).
**Verify:** targeted `bun test server/wiring/brain-stuck-events.test.ts server/routes/brain.test.ts`; tsc/lint/archmap; live: `weft run --fire` on pr-watch → companion log shows a tick; curl without key → 403.

### Change Plan — pr-gates-ledger (2026-12-04) — ✅ shipped #399 (5ede310), zettlab deployed 2026-12-04; drift CLEAN
**Request:** "pr-shepherd and the brain should live at the same place" → boundary (approved): weft owns workflows, the companion owns the agent runtime. Slice 1: the four brain PR gates (pr-merge, pr-close, pr-update-branch, pr-resolve-conflicts) stop deriving merge/review policy from PR comment stamps ("Auto-review"/"Kimi review" headings, `reviewed-sha`, `review-tier`) and flag files (`kimi/claude-review-paused/normal`), and read review/approval/stop state from the pr-flow ledger (Turso `agent_activity`) as the one machine source of truth. Stamps become human-only output; gate HTTP responses to `bin/*` stay shape-compatible (additive only).
**Reconciled** with the five contract analysts' findings (provenance in **Analyst findings** at the end).
**Amended 2026-12-04** (Jeremie: GO with two amendments): **A** — the low-file loosening is VETOED: the gate requires a ledger approval for EVERY tier, the file list never exempts; **B** — stop referencing Turso as the DB (GCP tls-sqld only now): zero new turso-named identifiers, the `turso_unreachable` wire code stays pinned (iOS evidence in Fan-in), the full de-Turso rename is filed as its own /change (Out of scope).

**Done when:**
- `bin/pr-merge` merges a `dispatch/*` PR whose current head has a ledger APPROVE (`pr:review` or `pr:flow-round` row, newest by row **id**) — for EVERY tier, no file-list exemption (Amendment A) — and refuses 409 `not_approved` a head that has only stamped comments or only low-class files: a hand-forged stamp no longer merges anything, and neither does a docs-only diff.
- The PrGate card's review state and the gate decision come from one shared module (the third copy of the policy is deleted); the card enum is unchanged (`approved|changes_requested|pending`).
- A `pr:approved-merge` ledger row (by jeremie, current head, ≤ 7 days, newer than the newest park row — the shepherd's `approvalState` semantics) satisfies the merge gate's approval check, whether written by the CLI or by this repo's Merge tap; all four endpoints keep today's status codes and body keys.

**Prior art:** GitHub merge queue · Mergify · Kodiak · Zuul — single-writer state machines whose gates read recorded state, never human output → **borrow concepts, no code** (internal re-plumbing; the ledger and its writers already exist).

**Target shape & drift**
- Reference (merge-queue leaders): one writer per state class; gates are pure readers of recorded state + live GitHub; comments are renderings for humans, never inputs; one policy module serves every enforcement surface (HTTP gate and card).
- Ours: weft pr-flow / pr-shepherd / the Merge tap WRITE `agent_activity` rows (`pr:flow-round`, `pr:review`, `pr:approved-merge`, `pr:needs-human`/`pr:hold`/`pr:unpark`); the companion gates READ them (+ GitHub) and enforce. The companion never writes flow state (its `brain:pr-*` audit rows and the tap's approval row excepted — the tap IS an approval writer, pre-existing).
- Deviations today: the gate re-derives reviewer policy from comment stamps + flag files (a second, drifting copy of the shepherd's `decide()`); a THIRD copy renders the PrGate card (`a2ui-pr-state.computeReviewState`); Jeremie's approvals (`pr:approved-merge`) are invisible to the gate (brain-thread scrape only). Stop state is already ledger-read (`brain-pr-park.ts`). `lib/dispatch-stage.ts` reads `pr:review`/`pr:approved-merge` but ignores `pr:flow-round` — pre-existing drift, noted, NOT fixed here.
- This change moves toward: single reader module, ledger approval, card + gate on one policy. Leaves for follow-up: writer-side `meta.reviewer`/`meta.tier`/`v` on review rows (claude-config/weft — file task); stamps stop being written (writer slice); merge-gate.ts's dynamic claude-config import converges with the ledger (later slice); dispatch-stage's `pr:flow-round` blindness (file task).

**State decisions**
- Review/approval/stop state: lives in Turso `agent_activity` (writers: weft pr-flow `pr:flow-round`; shepherd `pr:review`/`pr:needs-human`/`pr:hold`/`pr:unpark`; `pr:approved-merge` by `~/.agents/tools/pr-shepherd-approval.ts:77-89` (CLI, `source:"pr-shepherd"`) AND this repo's `lib/triage-pr.ts:132-156` `recordApproval` (Merge tap, `source:"companion"` — same meta keys, gate accepts both, no source filter), read by NEW `server/lib/pr-review-ledger.ts` through the existing injected `ExecFn` (`dispatchWiring.exec` in prod, as a **call-time closure** per brain-pr-merge.ts:335 / auto-deploy.ts:248) — direct read, no new API, no weft journal files, no cache.
- Row schema as read (verified against the writers): `pr:review` meta `{url, sha, verdict, tag, summary, trigger, tiebreak?, tiebreak_count?, timed_out?}` — NO `findings`; verdict ∈ APPROVE/CHANGES/UNVERIFIED/UNKNOWN; UNVERIFIED/UNKNOWN ⇒ not approved. `pr:flow-round` meta `{url, repo, pr, head, round, verdict?, findings}` — LEGACY live rows lack `verdict`: `findings>0` ⇒ CHANGES even with verdict missing; no verdict + empty findings ⇒ unsettled ⇒ not approved (`roundRow` coerces only at write time, pr-flow.ts:399). Newest-per-head orders by row **id**, never ts (second-resolution; shepherd `ledgerOf` is last-wins by id). Park rows key the head as `head_sha` (snake_case) — no park-head pinning in this slice; any future one uses that key.
- `hasLedgerApproval` mirrors `toApproval`/`approvalState` (pr-shepherd-approval.ts:37-59): sha `/^[0-9a-f]{7,64}$/i`, `approvedAt` empty ⇒ fall back to row ts, `APPROVAL_TTL_MS` = 7 d, and the approval row id must be NEWER than the newest park/hold row id for the PR (a park after the approval holds).
- **Every tier needs a ledger approval (Amendment A):** `notApproved` derives from `headReview`/`hasLedgerApproval` ONLY — no `isLowFiles` OR-clause anywhere in the gate path, and the card's reviewState follows the same rule (no tier display exists: a2ui-macros has zero tier/LOW_FILE references; a2ui-pr-state used tier only as a gate input). Low-route PRs on moved repos get NO `pr:flow-round` row (pr-flow `flowReviewPlan` `skipReview`, pr-flow.ts:675) — they block until a clearance row exists (intended tightening; writer follow-up in Risks).
- **Naming (Amendment B):** the notes DB is tls-sqld on GCP (Cloud Run, Montréal; Hrana-over-HTTP via `lib/turso.ts`, a hand-rolled client — no @libsql/client, no pg in package.json). `pr-review-ledger.ts` introduces ZERO turso-named identifiers (ledger/notes-DB terms in code, logs, comments) but still imports the existing `ExecFn` type from `lib/turso.ts` — renaming that module is the de-Turso follow-up, NOT this slice. The separate Postgres store (db/migrations/*.sql — session_summaries, orchestrator_turn_metrics via orchestrator-telemetry.ts) is NOT the notes DB; nothing here touches or conflates it.
- Flag files stop being gate inputs; they remain shepherd-side policy inputs in claude-config — the shepherd applies them before writing verdicts, so the ledger already encodes them.
- **Mid-migration call:** read BOTH `pr:review` (shepherd; unmigrated repos) and `pr:flow-round` (weft; MOVED_REPOS), newest row per head by id wins, CHANGES vetoes — mirrors the shepherd's own `ledgerOf`. NO comment-stamp fallback: `shepherdDecision` delegates reviews only on MOVED_REPOS, so unmigrated repos still get `pr:review` rows for every review run; a repo with no writer at all fails closed (`not_approved`), exactly like a missing stamp today.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/pr-merge` (+ pr-close, pr-update-branch, pr-resolve-conflicts) | hook endpoint | no shape change; `not_approved` reasons text names ledger rows; 503 stays `turso_unreachable` (wire-pinned — Amendment B decision in Fan-in) | `brain/bin/pr-merge`, `pr-close`, `pr-update-branch` (shell — map blind spot, enumerated by hand); lead-<repo> sessions (pr-update-branch / pr-resolve-conflicts via `leadCallerTaskId`, routes/brain.ts:229); **pr-resolve-conflicts has NO live caller yet** (bin wrapper pending, docs/brain-api.md:89 — ships dark, tests only) | additive, safe |
| `mergeAgentPr()` / `closeDeadPr()` / `updateAgentPr()` / `resolveAgentPrConflicts()` | export | `PrMergeDeps` loses the 4 flag fields; behavior: ledger review + approval | routes/brain.ts `prAction`; lib/a2ui-actions.ts, lib/a2ui-macros.ts (card pr.merge/pr.close) — map fan-in | internal type, all callers in-repo |
| `agent_activity` rows `pr:review` / `pr:flow-round` / `pr:approved-merge` | ledger (cross-repo) | NEW READ: `meta.sha`/`meta.head`, `meta.verdict`, `meta.findings`, `meta.summary`, `meta.approvedHeadSha`, `meta.approvedAt` | writers: claude-config tools/pr-shepherd.ts (`recordReview` :2473), tools/pr-flow.ts (`roundRow` :394), tools/pr-shepherd-approval.ts (:77), THIS REPO lib/triage-pr.ts (:132). Readers: the gates + lib/dispatch-stage.ts (pre-existing, ignores pr:flow-round) | additive read; fail-closed on drift |
| PrGate card `/pr/reviewState` | a2ui surface data | same enum, new source (ledger) | iOS card; `hydratePrGateData` ← `executeA2UIMacro` (bin/ui pr) + `handleA2UIAction` pr.refresh (a2ui-actions.ts:94) + wiring/brain-stuck-events.ts:460 | additive, safe |
| `computeReviewState()` | export | ledger-backed (async fetch helper + pure mapping) | lib/a2ui-macros.ts:282; tests a2ui.test.ts, agents-home.test.ts | signature change, callers in-repo |
| `hydratePrGateData()` | export | gains explicit `exec` param (3rd, optional, call-time-closure default) | lib/a2ui-actions.ts:94, lib/a2ui-macros.ts:439, wiring/brain-stuck-events.ts:460 | additive param, safe |

No iOS/Mac consumer of the four hook endpoints exists in the joined ios map; the iOS path is `POST /api/brain/a2ui/action` → the same in-process functions.

**Files — one owner each** (owner: builder)
| file | change | lines now → after |
|---|---|---|
| `server/lib/pr-review-ledger.ts` | NEW: `HeadReview`, `headReview(exec,url,head)` (dual-action, id-ordered, legacy-round coercion, UNVERIFIED/UNKNOWN ⇒ null), `hasLedgerApproval(exec,url,head,now?)` (toApproval/approvalState mirror above). ZERO turso-named identifiers (Amendment B). NO `LOW_FILE`/`isLowFiles` — Amendment A: no consumer (card has no tier display; the gate exempts nothing); claude-config keeps its own copies | NEW ~120 ✓ |
| `server/wiring/brain-pr-merge.ts` | delete heading regexes / `reviewedSha` / tier-comment parse / flag deps / `LOW_FILE` (dropped, not moved — Amendment A); `notApproved` ← `headReview`/`hasLedgerApproval` ONLY, every tier; review+approval reads join the existing park ∥ gate `Promise.all` | 340 → ~295 ✓ |
| `server/lib/a2ui-pr-state.ts` | `computeReviewState` ← shared module, ledger only (the tier/LOW_FILE display exemption dies with the gate's — card and gate cannot disagree); delete regexes / flags / `LOW_FILE` | 170 → ~115 ✓ |
| `server/lib/a2ui-macros.ts` | `A2UIRouteDeps` += `exec?: ExecFn` (:345); `hydratePrGateData(input, gh, exec?)` threads it to the review read; default is a call-time closure `(sql,args) => dispatchWiring.exec(sql,args)` | 586 → ~592 ✓ (cap 600 — watch) |
| `server/lib/a2ui-actions.ts` | pr.refresh (:94) passes `deps.exec` into `hydratePrGateData`; pr.merge/pr.close paths unchanged | ~430 → ~432 ✓ |
| `server/routes/brain.ts` | `ui` (:395) and `a2uiAction` (:423) pass `deps.exec` through `A2UIRouteDeps`; `BrainRouteDeps` += `exec?` | 554 → ~558 ✓ |
| `server/wiring/brain-stuck-events.ts` | `emitStuckPrGateCard` opts += `exec?` (:437), threaded to `hydratePrGateData` (:460) | 514 → ~518 ✓ |
| `server/wiring/brain-pr-update-branch.ts` | `humanApproved` += `hasLedgerApproval` | 118 → ~122 ✓ |
| `server/wiring/brain-pr-resolve-conflicts.ts` | same | 130 → ~134 ✓ |
| `server/lib/agents-home.ts` | remove the 4 `*_REVIEW_PAUSED/NORMAL_FLAG` constants once grep-clean | 161 → ~155 ✓ |
| `server/wiring/brain-pr-close.ts`, `brain-pr-park.ts` | NO CHANGE — already ledger-only; their unmodified tests prove it | 191 / 48 → same |
| tests | NEW `pr-review-ledger.test.ts` (fixtures per Verify 2); rewrite stamp/flag cases in `brain-pr-merge.test.ts` (696), `a2ui.test.ts`, `agents-home.test.ts`; **rebuild `wiring/merge-gate-callers.test.ts:26-47`** (its `world()` fakes reviews as stamp comments and seeds no ledger rows → fail-closed red without this; its sqlite already has `agent_activity`) **and `routes/brain-a2ui.test.ts:323-437`** (pr.refresh end-to-end expects `approved` from stamps → flips to pending); += ledger-approval cases in update-branch / resolve-conflicts tests; all exec injected — no real Turso in unit tests; **Amendment A case: a PR touching only LOW_FILE-class files with NO ledger row → 409 `not_approved`** (it passed under the old exemption) | — |
| docs (ship-order LAST, after code is green) | `brain/CLAUDE.md:55` (stamp/tier policy → ledger policy), `brain/bin/pr-merge:6-13` header, `docs/brain-api.md:166-168,190,214` (not_approved + paused-flag paragraphs) | — |

**Fan-in paths to guard**
- `mergeAgentPr()` ← routes/brain.ts#POST /hooks/brain/pr-merge AND lib/a2ui-actions.ts (card button; `humanApproved:true` skips `not_approved` — keep): a2ui-actions switches ONLY on `not_open` (:162, :249); `head_moved` / `pr_metadata_stale` pass through verbatim (pinned brain-a2ui.test.ts:1368-1389) — all these codes stay unchanged.
- `hydratePrGateData()` has THREE call sites — `executeA2UIMacro` (bin/ui pr), `handleA2UIAction` pr.refresh (a2ui-actions.ts:94), `emitStuckPrGateCard` (brain-stuck-events.ts:460) — the `exec` passthrough is threaded EXPLICITLY through `A2UIRouteDeps` + routes/brain.ts:395,423 + stuck-events opts, each defaulting to a call-time closure; without that, route/wiring tests cannot inject a fake exec and hit real Turso in CI's integration job (tls-test token present; 8 s-timeout network calls).
- Notes-DB failure on the new review/approval reads surfaces as the EXISTING 503 `turso_unreachable` (same exec, same contract as the park read in the same function) — do NOT copy merge-gate's 409 `gate_unavailable`; add no new error code. **Wire code stays `turso_unreachable` (Amendment B decision + evidence):** the iOS retry policy keys on the enum case, not the string (CompanionKit `OrchestratorActions.swift:244` — any 503 error string → `.unavailable` → retry), BUT two shipped-app copy switches match the literal (`BodyAgent.swift:168` → "Turso is unreachable.", `TasksAPI.swift:77` → "The task store is unreachable — try again in a moment"), and ~18 server modules (body, orchestrator, my-tasks, tasks-agent, goals, brain-pr-*, repo-view, triage, todo, handoff…) share the code — a rename in touched routes only would fork one failure into two codes and degrade copy on the shipped TestFlight build. The wire rename rides the de-Turso /change with the standard iOS migration (app dual-reads old+new → ship to phone → server renames → app drops old).
- **`LOW_FILE` mirrors stay in claude-config and now diverge BY DESIGN (Amendment A):** `tools/pr-flow.ts:661` (`LOW_FILE_RE` + `flowReviewPlan` `skipReview`) and the shepherd's tier policy keep their copies, but the gate no longer exempts low files — pr-flow's low-route premise ("bin/pr-merge will also accept lowOk without stamps") becomes false with this slice → writer-side follow-up (Risks) aligns the low-route: stop skipping, or write a clearance row the gate accepts.
- `lib/dispatch-stage.ts:32,76-81` reads the same rows (`LEDGER_ACTIONS` includes `pr:review` + `pr:approved-merge`, NOT `pr:flow-round`) — pre-existing drift; the new module does not change its inputs; follow-up task filed, not fixed here.
- `parked()` (brain-pr-park) shared by merge/update/resolve — untouched; `hasRecentUserTaskCancelApproval` (task-cancel) untouched; the `REASON_MAX` re-export chain untouched.

**Risks**
- Cross-repo schema drift: a writer renames `meta.sha`/`head`/`verdict`/`approvedHeadSha` → gate sees no rows → everything `not_approved` (fail closed, loud) → mitigation: Verify 2 builds fixtures with the REAL writer builders, so a rename turns this repo's tests red; log the miss with row counts; follow-up task: writers add `v` + `reviewer` + `tier` to row meta.
- Legacy `pr:flow-round` rows without `verdict` misread as APPROVE → coercion rule in `headReview` (findings>0 ⇒ CHANGES; no verdict + empty findings ⇒ not approved) + a legacy fixture in the new test.
- **Intended tightening (Amendment A — the loosening was VETOED):** low-tier heads with no review row now BLOCK at the brain gate until a `pr:approved-merge` or `pr:review` row exists — and today the shepherd merges low-tier heads with NO row (pr-shepherd.ts:639) while pr-flow's low-route writes no round row (`flowReviewPlan` `skipReview`, pr-flow.ts:675), so low-file PRs refuse `not_approved` until cleared → writer-side follow-up (claude-config, filed at close): when the shepherd/pr-flow clears a low-tier head, write a ledger clearance row whose `via`/`by` marks it as low-tier auto-clearance (NOT `by:"jeremie"` — no forged human approvals; the gate treats it as a clearance class of its own). Until it lands: low-file PRs need a Merge-tap/CLI approval to pass.
- Naming debt (accepted, Amendment B): the new module still catches `TursoUnreachable` and reads via `lib/turso.ts` identifiers — the rename is the de-Turso /change (Out of scope); this slice adds zero new turso-named identifiers so the rename surface does not grow.
- Paused-reviewer edge: an APPROVE row written before a `kimi/claude-review-paused` toggle, on an unmoved head, now passes (rows don't name the settling reviewer) → narrow window; follow-up: writer-side `meta.reviewer`, gate prefers it when present.
- Map/tooling blind spots: shell `bin/*` callers absent from the map (enumerated by hand); endpoints table lists only `* /hooks/brain/pr-merge` of the four (routes/brain.ts is mapped as `lib`, not route-host); `archmap.json` refs ios → `~/apps/claude companion` — path absent on zettlab (real repo `~/leads/claude-companion-ios`; regenerate the sibling ref); `archmap --lint` crashes in the featuremap adapter before printing boundary results — rules hand-checked (new lib imports only `lib/turso` types) → file an archmap adapter bug.
- kb: every touched module's `externals` is empty (architecture.json) — no external packages, no gotchas to check.

**Verify**
1. `bun test server/lib/pr-review-ledger.test.ts server/wiring/brain-pr-merge.test.ts server/wiring/merge-gate-callers.test.ts server/wiring/brain-pr-update-branch.test.ts server/wiring/brain-pr-resolve-conflicts.test.ts server/wiring/brain-pr-close.test.ts server/lib/a2ui.test.ts server/lib/agents-home.test.ts server/routes/brain-a2ui.test.ts` → green, with NO network (fake exec everywhere).
2. Fixture provenance: `pr-review-ledger.test.ts` builds rows via the REAL writer builders where importable — `roundRow` (claude-config tools/pr-flow.ts:394), `approvalRow` (tools/pr-shepherd-approval.ts:77 AND lib/triage-pr.ts:132) — plus a byte-copy of the `recordReview` meta (pr-shepherd.ts:2473) and a legacy no-`verdict` round fixture → a writer-side rename turns this repo red.
3. `grep -rn "reviewed-sha\|Auto-review\|Kimi review\|review-tier\|REVIEW_PAUSED_FLAG\|REVIEW_NORMAL_FLAG\|LOW_FILE\|isLowFiles" server/wiring/brain-pr-*.ts server/lib/a2ui-pr-state.ts server/lib/a2ui-macros.ts server/lib/pr-review-ledger.ts` → zero hits.
4. Manual pass on the running build (Jeremie): (a) green `dispatch/*` PR on a MOVED repo with a weft APPROVE round → `bin/pr-merge` merges; (b) hand-post a forged `🤖 **Auto-review** … VERDICT: APPROVE` + `reviewed-sha` comment on an unapproved head → still 409 `not_approved`; (c) `pr-shepherd --approve <repo>#<n>` (and separately a Merge-tap approval) then `bin/pr-merge` on the same head → merges with no brain-thread approval; a park row NEWER than the approval → 403 `parked`; (d) the PrGate card — fresh AND after `pr.refresh` — shows the same review state the gate answers; (e) an unmigrated repo with a shepherd `pr:review` APPROVE row merges, stamp-only refuses; (f) a docs-only PR (LOW_FILE-class files) with NO ledger row → 409 `not_approved` (Amendment A), then `pr-shepherd --approve` → merges.
5. Shape diff: success `{ok, merged, url, head}` and refusal `{ok:false, error, …}` keys byte-identical to main for the same fixtures.

**Out of scope:** server/lib/ops-triage.ts (open PR #398); agy-feed/discover/sessions legacy-cap splits; merge-gate.ts (claude-config `pr-gate.ts` import path); the shepherd/weft writers (stamps keep being written as human output until a writer-side slice); dispatch-stage.ts's `pr:flow-round` blindness (follow-up task); iOS app (no change needed). **Filed at close:** (1) writer-side low-tier clearance row in claude-config (Risks, Amendment A); (2) **de-Turso rename /change** (Amendment B): `turso.ts`→`tls-sqld.ts`, `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` env with back-compat fallback (systemd unit + `~/.config/tls-agent/{env,secrets.env}` on both hosts + CI), `TursoUnreachable` class, `turso-test-*` utilities, the `turso_unreachable` wire code (iOS dual-reads old+new first — Fan-in evidence), docs — ~140 files, deployment-sensitive, its own /change. ✅ de-turso-rename 2026-12-05 (this PR; follow-ups filed: iOS dual-read, `turso_note` kind migration, MCP server rename)

**Analyst findings** (five contract analysts, reconciled 2026-12-04 — corrections folded in above)
1. *Writer list (ledger contract):* `pr:approved-merge` is written by `pr-shepherd-approval.ts:77-89` (CLI) AND this repo's `triage-pr.ts:132-156` (Merge tap) — NOT by pr-flow.ts/the weft flow. `pr:review` meta carries `summary`, no `findings`; verdict ∈ APPROVE/CHANGES/UNVERIFIED/UNKNOWN. Legacy `pr:flow-round` rows lack `verdict` (coercion rule adopted). Newest-per-head orders by row id, not ts. Park rows key the head `head_sha`. `dispatch-stage.ts:32,76-81` is an unlisted reader (ignores `pr:flow-round` — noted, not fixed).
2. *Test blind spots:* `merge-gate-callers.test.ts:26-47` (stamp-faked approvals, no ledger rows → fail-closed red) and `brain-a2ui.test.ts:323-437` (pr.refresh expects `approved` from stamps) — both added to the tests row and Verify 1.
3. *Fan-in gap:* `a2ui-actions.ts:94` (pr.refresh) was a third, unlisted `hydratePrGateData` call site; `exec` is now threaded explicitly (`A2UIRouteDeps`, routes/brain.ts:395,423, stuck-events opts) with call-time-closure defaults so CI never hits real Turso.
4. *Mirror constraint:* `LOW_FILE` is byte-mirrored in claude-config (`pr-flow.ts:661`) — byte-identical move, two-repo PR for any future change (fan-in guard).
5. *Small corrections:* a2ui-actions switches ONLY on `not_open` (`head_moved`/`pr_metadata_stale` pass through, pinned brain-a2ui.test.ts:1368-1389) — plan claim fixed, codes unchanged. Doc drift queued ship-last: `brain/CLAUDE.md:55`, `brain/bin/pr-merge:6-13`, `docs/brain-api.md:166-168,190,214`. Map blind spots added: ios ref path stale on zettlab, endpoints table missing 3 of 4 PR routes, pr-resolve-conflicts has no live caller yet.
6. *Fixture guidance adopted:* real writer builders (`roundRow`, both `approvalRow`s) + byte-copy of the `recordReview` meta + legacy no-verdict round; approval read follows `toApproval` (sha regex, ts fallback, park-id ordering, 7-day TTL); UNVERIFIED/UNKNOWN ⇒ not approved.

*Postscript 2026-12-04 (Jeremie's amendments):* Amendment A vetoed the low-file loosening that finding 4's mirror constraint protected — the LOW_FILE mirrors now live ONLY in claude-config and diverge from the gate by design (Fan-in); Amendment B renamed nothing on the wire — `turso_unreachable` stays (Fan-in evidence), the de-Turso rename is its own /change.

### Change Plan — canvas-board-sync (server half, 2026-11-18)
**Cross-repo:** this copy owns P1 (room, sync WS, assets + CORS, import, board MCP `/api/mcp/board`) and the server side of P3. The client half (P2 + iOS P3) is in `~/apps/claude-companion-ios` (worktree cc-canvas-strip) STATE.md › Change Plans › canvas-board-sync.
**Request (Jeremie, approved direction):** the Brain must SEE and CO-EDIT the Canvas board in real time, with no exports or snapshots. One tldraw sync room on the brain host (Zettlab). Mac Companion Canvas and iPad are live replicas of it. The brain reads and writes the board through tools, and Make Real and the Canvas chat point the brain at the live board.
**Done when:**
- A sticky Jeremie draws on the iPad shows on the Mac in about 1 s, and `board_read` (board MCP, from any Claude session on the Mac or on Zettlab) returns it with its text.
- A `board_write` from the brain or any agent (note, arrow, live frame) appears on both clients in about 1 s, without a reload, with `meta.by` set to the caller.
- A Canvas chat turn or Make Real gets to the brain as `(canvas)` plus selected shape ids, and the brain answers by writing on the board. **The board is Make Real's only output** (Option A, coordinator decision 2026-11-18): no ```html reply, no Place Brain Reply.

**Target shape & drift**
- Reference for this intent: **tldraw sync** (the leader for this domain is tldraw itself: the `tldraw-sync-cloudflare` template is one `TLSocketRoom` per document, `/connect/:roomId` WS, `/uploads/:id` blob store with records holding only a URL) plus **Figma's plugin/REST API** for agent co-editing (`GET /files/:key/nodes` ↔ `board_read`; plugin `createShape` / `node.x=` / `remove()` on the same document model as users ↔ `board_write`). Their primitive → ours: Room/document → one room `main` per brain host; node tree → tldraw shape records (page coordinates stored, parent-relative for children); plugin edits → `room.updateStore` (the same commit path as a user push); blob upload → `/api/board/assets`; multiplayer presence → `instance_presence` records.
  - One authoritative store on the server. Clients are replicas over the sync protocol, and nobody writes snapshots.
  - Agents edit through the same transactional store path as users. Nothing is exported and pasted back.
  - Assets live out of band (files keyed by id). Records hold only `src`.
  - The schema is shared and versioned. The sync handshake rejects a mismatch instead of corrupting data.
  - Presence (page, selection, viewport) is ephemeral session state that the agent can read.
- Deviations today:
  - Each device keeps its own board (`sketch-board.json` on the Mac and on the iPad: two different boards).
  - The brain only sees Make Real's text plus a PNG path **on the Mac**, which the Zettlab brain cannot Read.
  - Pasted images are inline `data:` URLs in the snapshot.
  - `live-frame` has no migrations.
  - The server carries a legacy graph canvas (`/api/canvas`, `canvas` frame: the map shows no consumer and no Swift caller on this branch) next to the tldraw board.
  - The brain's "MCP" is CLI-over-loopback-hook (`bin/*` → `/hooks/brain/*`), not an MCP server.
- This change moves toward: single room, sync replicas, agent edits via `updateStore`, assets as files, presence read, schema handshake.
- Left for follow-up (to file, assignee `claude-companion` lead):
  - (F1) retire the legacy `/api/canvas` graph and the `canvas` frame
  - (F2) a `live-frame` migration sequence, before the first prop change
  - (F3) brain presence and cursor on the board
  - (F4) merge a second device's legacy board as an "Imported" page
  - (F5) ~~a real MCP server for non-brain agents~~: done in this plan by A1

**State decisions**
- **Board document**:
  - Lives in the server's `lib/board-room.ts`: one `TLSocketRoom` (room `main`, created lazily on the first use) with `SQLiteSyncStorage` over `NodeSqliteWrapper(bun:sqlite companionDbPath(), { tablePrefix: "board_" })`. Tables are `board_documents`, `board_tombstones` and `board_metadata` in companion.db. Every commit persists, so there is no debounce and no snapshot file.
  - Mutated by client pushes (WS), by `boardWrite()` (`room.updateStore`, one transaction per call) and by `importBoard()` (`room.loadSnapshot`, only while the room has no shapes).
  - Announced by the tldraw sync protocol diff to every session. The Companion `/ws` frames do not change.
  - The room exists only where `brainEnabled()` is true; otherwise the endpoints answer `404 board_disabled`. One board per brain host. Boards never move between hosts.
- **Assets**:
  - Live in the server's `lib/board-assets.ts`: files at `~/.claude-companion/board-assets/<id>.<ext>` (png, jpeg, gif or webp; no svg; 25 MB cap).
  - The record keeps `src: "/api/board/assets/<file>"` and never a token or host.
  - Clients resolve `src` to `<board host>/api/board/assets/<file>?token=…` (A2). An `<img>` cannot carry headers, so the token goes in the query. The record itself never holds the token.
  - Uploads come straight from the page JS (`fetch` with the Bearer header). CORS is enabled on `/api/board/*` only (A2).
- **Presence**:
  - Lives inside the room (ephemeral) and is read through one adapter, `boardPresence(room)`, which calls `getPresenceRecords()` (`@internal` in 5.6.0). Exact version pin plus a test. If the method is missing, it fails open and returns `presence: []`.
  - Each client sets a user name of `Jeremie · Mac` or `Jeremie · iPad`.
- **Frame of reference**: tldraw page coordinates as stored. `board_write` takes page coordinates (parent-relative for children). Nothing re-centres or derives an origin from content. A brain shape with no x/y goes 80 px right of Jeremie's selection bounds, else at his viewport centre, else at 0,0. Placement reads presence and never moves existing shapes.
- **Local cache (client)**:
  - `sketch-board.json` stays as the read-only offline copy, written from the synced store (debounced 600 ms, all sources).
  - It is read only on a cold start with the brain host unreachable, and for the one-time import.
  - Before the first synced save, Swift copies the old file to `sketch-board.pre-sync.json` once, so a second device's board is never overwritten unseen.
- **Offline (decided, minimal and honest)**:
  - Cold start with no sync within 8 s → load the local copy into a local store, `isReadonly`, with the banner "Board offline — read-only copy from <time>. Retrying…". Retry every 15 s, then remount on sync.
  - Mid-session drops → tldraw sync's own buffering and rebase on reconnect, with a banner showing `connectionStatus`.
  - No offline editing and no merge logic.
- **Auth**:
  - The WS uses `?token=` (WKWebView cannot set WS headers). `checkBearer` already accepts the query on `/api/*`, and `WsData` logs never hold the URL.
  - REST calls carry the Bearer header (sent from Swift).
  - Board MCP (`/api/mcp/board`) uses the existing Bearer gate (`checkBearer`), the same as `/api/mcp/workers` (A1).
- **Agent tool surface (amended, A1)**: a real Streamable-HTTP MCP server at `POST /api/mcp/board` (JSON-RPC, reusing the `worker-mcp.ts` rpc helpers), for every agent and not only the brain. Tools: `board_read`, `board_write` and `board_asset`. The implementation is `boardRead` / `boardWrite` in `lib/board-tools.ts`. See § Amendments.
- **Schema (decided: duplicate, guarded)**: server `lib/board-schema.ts` = `createTLSchema({ shapes: { ...defaultShapeSchemas, "live-frame": { props: { w: T.number, h: T.number, html: T.string, title: T.string } } } })`, copied from `LiveFrame.tsx` `static props`.
  - The server cannot import the iOS repo, so there are two guards. First, the sync connect handshake rejects a schema mismatch (the client shows an "update needed" banner and no data is touched). Second, a server test validates a full `live-frame` record and one record for every type `board_write` builds.
  - Both repos pin tldraw packages to exactly `5.6.0`.

**Contracts touched** (server map: `routes/orchestrator.ts#POST /api/orchestrator/send`, `checkBearer()` fan-in, `ws.ts` socket dispatch; iOS map: `BrainClient.swift`, `CompanionSketchStudio.swift` bridge)

| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `GET /api/board/sync?token=&sessionId=&storeId=` | WS (tldraw sync protocol) | NEW | `web/tldraw-canvas/src/board-sync.tsx` (Mac + iPad WKWebView), `scripts/board-probe.ts` | new |
| `POST /api/board/import` (TLStoreSnapshot JSON) | endpoint | NEW: 200 `{ok, imported}` \| 409 `board_not_empty` \| 404 `board_disabled`; `data:` image URLs become asset files | `CompanionSketchStudio.swift` (on the bridge's `canvasBoardImport`) | new |
| `OPTIONS` + `POST /api/board/assets` (raw body, `Content-Type`, Bearer header) / `GET /api/board/assets/<file>?token=` | endpoint | NEW: `{ok, src, path}` / bytes; CORS on `/api/board/*` only (A2) | `board-assets.ts` (paste upload + `resolve`), `make-real.ts` (PNG upload) — direct from page JS | new |
| `POST /api/mcp/board` (MCP Streamable HTTP; `GET` → 405, no SSE) | MCP | NEW tools `board_read`, `board_write`, `board_asset` (A1) | every Claude session on the Mac + Zettlab (user-scope `board` server), the brain (`--mcp-config`), `scripts/board-probe.ts` | new |
| `POST /api/orchestrator/send` | endpoint | +body field `canvas: boolean` (non-boolean → 400) → turn `card {kind:"canvas", source:"app"}` only when `canvas===true` and on the brain thread with no voice card (voice wins). Stored `text` is never modified | `BrainClient.sendBrainTurn` (Canvas chat + Make Real via `CanvasBrainModel`); phone composer unchanged | additive. Shipped iOS `TurnCard.kind` is a free `String` and decodes with `try?`, so an unknown kind renders as a plain turn |
| `orchestrator` frame (type `"orchestrator"`) / thread GET | frame | `card.kind` may be `"canvas"` | `AppState+SocketEvents.swift`, `CanvasBrainModel.handle`, `BrainFeedView`; the only `kind` reader is `BrainClient.swift:114` (dispatch) | additive, safe (above). Server map blind spot: it lists no consumer for this frame |
| brain prompt line | internal | `[turn <id>] (canvas) text` | `lib/brain.ts deliveryLine` → the brain | internal |
| bridge `canvasBoardConfig` (reply) | WK bridge | NEW → JSON string `{base, token, user, cachedAt}` or null (local mode). This is how the page gets the token for the WS, REST and asset URLs (A2) | `bridge.ts` ↔ `CompanionSketchController` | same build |
| bridge `canvasBoardImport` (reply) | WK bridge | NEW: Swift posts the local file → `imported` \| `not_empty` \| `failed` | `board-sync.tsx` | same build |
| bridge `canvasMakeReal` | WK bridge | payload `{ids, notes, outline, pngPath?}`. JS uploads the PNG itself (15 s timeout) and passes the returned host path; with no path, the prompt has no PNG line (A2) | `make-real.ts` → `SketchMakeReal.prompt` | same build |
| `window.companion.addLiveFrame` / Swift `placeLiveFrame` | JS↔Swift | REMOVED (Place Brain Reply is gone; JS `placeLiveFrame` in live-html.ts stays for Paste HTML / BYQ) | `CanvasWindow.swift` only | same build |
| bridge `canvasSave` / `canvasLoad` | WK bridge | meaning only: offline cache / import source | `main.tsx`, `board-sync.tsx` | same build |

`board_write` ops (all in one transaction; any invalid op → 400 `{error, at:<index>}` and nothing applied; ≤50 ops; html ≤512 KB):
- `{op:"create", type:"note"|"text"|"geo"|"arrow"|"live-frame", id?, parentId?, x?, y?, text?, geo?, color?, w?, h?, from?, to?, html?, title?}`
  - Arrows take `from` / `to` shape ids → the arrow shape plus 2 `binding` records (`terminal` start/end).
  - Created shapes get `meta.by = "brain"`.
- `{op:"update", id, x?, y?, rotation?, text?, w?, h?, color?, geo?, html?, title?}`
- `{op:"delete", id}`: also deletes the shape's descendants and every binding whose `fromId` or `toId` is a deleted shape, because the server has no editor side effects.
- The result is `{ok, ids}`.

`board_read` → `{ok, pages:[{id,name}], shapes:[…], presence:[…]}`:
- Each shape is `{id, type, parentId, pageId, x, y, w?, h?, page:{x,y,w,h}, rotation, text?, geo?, color?, title?, html?(only --html), arrow?:{from,to}, image?:{file, mime, w, h}, by?}`.
  - `w`/`h` are null where the record stores none (note = 200×props.scale).
  - `page` sums the parent chain and ignores parent rotation.
  - `text` comes from a richText walk (paragraph → `\n`).
- Each presence entry is `{user, pageId, selection, viewport:{x,y,w,h}, lastActivity}`.
  - `viewport` = `{x:-camera.x, y:-camera.y, w:screenBounds.w/camera.z, h:screenBounds.h/camera.z}`.
- Default scope: the page Jeremie is on. `--ids` adds descendants. `--focus` = his selection plus descendants, else the shapes intersecting his viewport.
- Cap of 500 shapes (`truncated: true` past it).

**Files (this repo, claude-companion), one owner each.** The iOS half is in claude-companion-ios STATE.md › Change Plan canvas-board-sync.

| file | owner | change | lines now → after (cap 600) |
|---|---|---|---|
| `package.json` | P1 builder | + `@tldraw/sync-core`, `@tldraw/tlschema`, `@tldraw/validate`, `@tldraw/utils` all exactly `5.6.0` (no caret) | – |
| `server/lib/board-schema.ts` | P1 | NEW: `boardSchema, LIVE_FRAME_TYPE, liveFrameProps` | 0 → ~40 ✓ |
| `server/lib/board-room.ts` | P1 | NEW: `boardRoom, importBoard, boardPresence, closeBoardRoom`. Holds the room singleton and the sqlite storage; import is serialized on one promise chain, with the empty check inside the chain | 0 → ~170 ✓ |
| `server/lib/board-records.ts` | P1 | NEW: `buildShape, buildArrowBindings, richTextToPlain, nextIndex`. Builds full validated records per type (`toRichText`, `getIndexAbove`) | 0 → ~160 ✓ |
| `server/lib/board-tools.ts` | P1 | NEW: `boardRead, boardWrite, BoardOp, BoardShapeView` (the single implementation): parses and validates ops, handles the delete cascade and placement from presence; `meta.by` comes from the caller label | 0 → ~260 ✓ |
| `server/lib/board-mcp.ts` | P1 | NEW: `BOARD_MCP_TOOLS, createBoardMcpHandler` (initialize, tools/list, tools/call; notifications → 202; `board_asset` returns an MCP `image` content block ≤5 MB, else `{url, file}`) | 0 → ~150 ✓ |
| `server/lib/worker-mcp.ts` | P1 | export `rpcOk, rpcErr, toolResult, JsonRpcResponse` (made public, nothing else changes) | 336 → 336 ✓ |
| `server/lib/worker-invocation.ts` | P1 | `buildHeadlessClaudeArgs` + `mcpConfig?: string` → `--mcp-config <path>` (no `--strict-mcp-config`, see Amendments) | 539 → 541 ✓ |
| `server/wiring/brain-headless.ts` | P1 | the brain's launch (`deliver()` → `buildHeadlessClaudeArgs`, ~:133): at `spawn()`, write `~/.claude-companion/brain-mcp.json` (mode 0600, holding no token) with only `board` → loopback `/api/mcp/board` + `headersHelper`; pass `mcpConfig`; child env `COMPANION_BOARD_CALLER=brain` | 212 → ~228 ✓ |
| `scripts/board-mcp-headers.sh` | P1 | NEW `headersHelper`: prints `{"Authorization":"Bearer …","X-Board-Caller":"<host>:<COMPANION_BOARD_CALLER or session>"}` from `$COMPANION_PEER_ZETTLAB_TOKEN`, else `$COMPANION_AUTH_TOKEN`, else `~/.claude-companion/auth.token`; exits 1 silently when none exists | 0 → ~25 |
| `scripts/board-mcp-register.ts` | P1 | NEW one-time per host: `claude mcp add-json --scope user board '{"type":"http","url":<board url>,"headersHelper":<abs path to board-mcp-headers.sh>}'`. URL: Zettlab `http://127.0.0.1:4245/api/mcp/board`, Mac `https://zettlab.tailfc45f2.ts.net/api/mcp/board`. Writes no token into `~/.claude.json` | 0 → ~40 |
| `server/lib/board-assets.ts` | P1 | NEW: `saveBoardAsset, boardAssetFile, boardAssetDir, BOARD_ASSET_MIMES` | 0 → ~90 ✓ |
| `server/routes/board.ts` | P1 | NEW: `createBoardRoute, handleBoardRoute, BOARD_SYNC_PATH, boardCors`. Serves `/api/board/import`, `/api/board/assets[/<file>]` and `/api/mcp/board`; CORS on `/api/board/*` (allowed origins `companion-sketch://app` and, if the P2 spike shows it, `null`; `Vary: Origin`; no credentials); `board_disabled` when `!brainEnabled()` | 0 → ~170 ✓ |
| `server/wiring/board.ts` | P1 | NEW: `boardOpen, boardMessage, boardClose` (→ `room.handleSocketConnect/Message/Close`) | 0 → ~45 ✓ |
| `server/state.ts` | P1 | `WsData` + `board?: { sessionId: string }` | 88 → 90 ✓ |
| `server/ws.ts` | P1 | dispatches `ws.data.board` in open/message/close, like the terminal/mirror branches | 193 → 199 ✓ |
| `server/companion-server.ts` | P1 | `OPTIONS /api/board/*` answered by `boardCors` **before** the Bearer gate (a preflight carries no token); upgrade branch for `BOARD_SYNC_PATH` after the gate (404 when brain disabled, `sessionId` required); `handleBoardRoute` in the chain | 217 → ~238 ✓ |
| `brain/.claude/settings.json` | P1 | allow `mcp__board__board_read`, `mcp__board__board_write`, `mcp__board__board_asset` | – |
| `brain/CLAUDE.md` | P1 (+P3 line) | § Canvas board: the live board through the `board` MCP; images → `board_asset` or a Read of `image.file`; `(canvas)` turns → `board_read` with `focus` first; place Make Real output as a live frame with `board_write` | 138 → ~150 |
| `scripts/board-probe.ts` | P1 | NEW scripted sync client (`TLSyncClient` + `ClientWebSocketAdapter` + store from `boardSchema`) used by tests and by hand | 0 → ~90 |
| `server/lib/orchestrator-chat.ts` | P3 | `TurnCard.kind` += `"canvas"` | 345 → 346 ✓ |
| `server/routes/orchestrator.ts` | P3 | `canvas: "boolean"` in `checked` (:360); card only when `canvas===true`, on the brain thread, with no voice card; dedup guard (:385-390) → `!voice && !canvas` | 417 → ~425 ✓ |
| `docs/brain-api.md` | P3 | the `canvas` body field + card (:59, :71) | – |
| `contracts/brain/orchestrator.card.canvas.json` | P3 | NEW fixture; `bun run contracts:sync` to iOS | – |
| `server/lib/brain.ts` | P3 | `deliveryLine` tags `(canvas)` | 277 → 278 ✓ |
| tests | owner of the module | `board-records.test.ts` (every built record passes `boardSchema` validation; a live-frame literal from LiveFrame defaults), `board-tools.test.ts`, `board-room.test.ts` (real sqlite via `COMPANION_DB_PATH`, restart keeps shapes), `routes/board.test.ts`, `routes/brain.test.ts` (+board auth), `lib/brain.test.ts` (+`deliveryLine` and `fitDelivery` with canvas), `orchestrator-brain-send.test.ts` (canvas card; non-brain channel → no card; voice+canvas → voice), `wrong-type-body.test.ts` (`canvas:"yes"` → 400), and a test decoding every `contracts/brain/orchestrator.card.*.json` | – |

**Phases** (each one can ship on its own)
- **P1, server room + brain tools (this repo):** board-schema/records/room/assets/tools, WS, assets + CORS, import, board MCP (`/api/mcp/board`) + its registration on both hosts + the brain's `--mcp-config`, brain doc. Ships to Zettlab on merge (auto-deploy). No client uses it yet. The probe proves it works.
- **P2, clients sync (iOS repo):** needs P1 live on Zettlab. No server change.
- **P3, chat + Make Real:** the server side is the canvas card and tag above. **It ships before** the iOS P3 build (an old server drops `canvas`). The iOS side is in its copy.

**Fan-in paths to guard**
- `room.updateStore` is reached from `boardWrite` (`/api/mcp/board`, any number of agents at once) and from client pushes. `boardWrite` runs one transaction per call and never reads outside it.
- `importBoard` is reached from `/api/board/import` by the Mac and the iPad at the same time. It is serialized on one promise chain, and the empty check sits inside the chain, so only one import can ever win and the other gets 409.
- `checkBearer()` gains `/api/board/*`, which is already under the `/api/` gate in `companion-server.ts`. The upgrade branch must sit **after** that gate (as `/ws` does).
- Delete cascades bindings and descendants. The test is "delete a geo with an arrow bound to it → no binding left, record count consistent, client store validates".
- `getPresenceRecords` is internal: `boardPresence` is the only caller.

**Risks**
- kb offline — no external gotchas checked (the kb-api answered 401 because the dev token was empty in this sandbox).
- `@tldraw/sync-core` 5.6.0 `getPresenceRecords()` is `@internal` → the one adapter plus a test, an exact pin, and fail-open `presence: []`. Read from the 5.6.0 tarball `.d.ts`: `initialSnapshot` and `onDataChange` are deprecated in favour of `storage` (we use `SQLiteSyncStorage`), and `onCommittedChanges` does not fire for `updateStore` (do not mirror from it).
- `NodeSqliteWrapper` is written for node:sqlite / better-sqlite3. bun:sqlite's `prepare().all/iterate/run` matches `SyncSqliteDatabase` → the P1 test proves it on real sqlite, including a restart. Fallback if it fails: a separate `board.db` with node:sqlite under Bun.
- Server-built records must carry every prop for 5.6.0 (note, text, geo, arrow, binding) → the validation test fails on a version bump before prod does. Bound arrows render from their bindings, so the arrow's own start/end are placeholders.
- Schema drift between `LiveFrame.tsx` and `board-schema.ts` → the connect handshake refuses (banner, no data touched). Both repos bump tldraw in the same release (both STATE.md files carry the note).
- WKWebView WS from the `companion-sketch://` origin is unproven → the P2 spike gates the phase.
- Two legacy boards (Mac and iPad): the first device to connect wins the import. The other keeps `sketch-board.pre-sync.json` (F4). Jeremie should open the Mac first.
- Large live frames: the connect message carries every record, and the Bun WS default `maxPayloadLength` is 16 MB → cap html at 512 KB per write. Import rewrites `data:` images to files. Log the snapshot size at connect.
- The token rides the WS query string. It is accepted already by `checkBearer`. Tailscale serve does not log queries, and `WsData` never logs URLs. The shell WS stays header-only.
- Concurrent plans: server `headless-desk` (STATE.md) edits `companion-server.ts` and `ws.ts` upgrade branches, and iOS `canvas-strip` edits `CanvasWindow.swift` and `CompanionSketchStudio.swift`. Whichever merges second rebases. The board branches are additive.
- Map blind spot: the brain's `bin/*` tools and `brain/.claude/settings.json` are not in the archmap (they are not TS modules). The callers listed here come from grep. File an archmap adapter task.
- If the brain host changes (brain enabled on the Mac), the board stays in the old host's companion.db. Out of scope; stated.

**Verify**
1. Server `bun test server/lib/board-*.test.ts server/routes/board.test.ts server/routes/brain.test.ts server/lib/brain.test.ts` + `bun run typecheck` + `bun run lint` → green. `board-room.test.ts` closes and reopens the room on the same `COMPANION_DB_PATH` and the shapes survive.
2. **Realtime, scripted (P1):** `scripts/board-probe.ts` against a test server on an ephemeral port.
   - (a) The probe puts a note with text "probe-A" → a `tools/call board_read` to `/api/mcp/board` (Bearer) returns it with `text:"probe-A"` within 1 s.
   - (b) `boardWrite([{op:"create",type:"note",text:"brain-B"},{op:"create",type:"arrow",from:<A>,to:<B>}])` → the probe's store holds the note, the arrow and 2 bindings within 1 s.
   - (c) A live-frame write with html → the probe sees `props.html`.
   - (d) Delete A → the bindings are gone.
   - (e) The probe sets presence selection [A] → `read --focus` returns A and `presence[0].selection`.
   - All of this lives in `board-room.test.ts` (asserted timings ≤1000 ms).
3. On Zettlab after the P1 deploy, after registering the board MCP on both hosts (A1):
   - `bun scripts/board-probe.ts --url https://zettlab.tailfc45f2.ts.net` connects (token from env).
   - The probe draws a note → from a desk session **on the Mac**, `claude -p "call board_read and print the texts"` returns the probe's text.
   - `board_write` from that session → the probe prints it, with `meta.by` = `mac:<caller>`.
   - `/mcp` in the brain shows exactly one `board` server, connected.
   - `ps -o args` for the brain and for the MCP helper shows no token.
4. Assets: `curl` POST of a PNG with the Bearer → `{src,path}`. GET returns the same bytes. An svg gets 415. A request without the token gets 401. With brain disabled, every board path gets 404 `board_disabled`.
5. iOS: `cd web/tldraw-canvas && bun run build`. Then `swift test --package-path CompanionKit`, then the CLAUDE.md recipe (`build-for-testing` once + `test-without-building -collect-test-diagnostics never`, suites `SketchMakeRealTests`, `SketchBridgeTests`, `CanvasBrainModelTests`, then the full unit target once) → only the accepted baseline failures.
6. **Realtime, headless Chromium (P2):** `vite preview` of the built SPA in two tabs with `?board=ws://127.0.0.1:<port>/api/board/sync&token=…` against a local server.
   - A note drawn in tab 1 appears in tab 2 within 1 s, and a `board_read` MCP call returns it.
   - A `boardWrite` appears in both tabs within 1 s.
   - Kill the server → banner. Draw. Restart → the edit is present on the server (buffered rebase).
   - A cold start with the server down → read-only copy with the banner, then auto-switch once the server is up.
7. Server P3 (ships first): `canvas:"yes"` → 400; a non-brain channel → no card; the same text sent twice within 1.5 s with `canvas` is not deduped; `contracts:sync` then iOS `BrainShippedToleranceTests` pass on the canvas fixture. A POST to `/api/orchestrator/send` with `{text, channel:"brain", canvas:true}` → the turn card kind is `canvas`, and the `deliveryText` line is `[turn …] (canvas) …`. With `voice` set, the card stays `voice`. iPhone TestFlight build 240: a canvas turn renders as a plain message (no crash, no hidden turn).
8. **Manual pass by Jeremie on the running builds (Mac Canvas + iPad, P2/P3).** The plan is not shipped until this pass is clean. He should see:
   - (a) The first Mac open imports his existing board unchanged: the same shapes, images and live frames, and the iframes are live.
   - (b) The iPad opens to the same board. If it had its own, the banner names the pre-sync file.
   - (c) A Pencil sticky on the iPad lands on the Mac within ~1 s, and the reverse.
   - (d) A pasted image shows on both devices. The brain, asked "what image is on the board?", describes it (it Read the file).
   - (e) "Brain, put three stickies summarising X next to my selection": they appear beside his selection, not elsewhere, and nothing else moves.
   - (f) Make Real on a freehand sketch: the status reads "Sent to Brain, it will place the result on the board." The brain places a live frame to the right of the sketch, and no Place Brain Reply button exists. With Zettlab down, Make Real still sends (without the PNG line).
   - (g) Wi-Fi off on the iPad: banner. Edits made in the drop sync back. App cold-started with Zettlab off: read-only copy, plainly labelled.
   - (h) Canvas chat "what did I select?" → the brain names the selected shapes correctly.

**Amendments (Jeremie, 2026-11-18)** (these supersede the sections above wherever they disagree; the rows above are already rewritten)
- **A1: board tools are a real MCP server for every agent.**
  - Endpoint: `POST /api/mcp/board`, Streamable HTTP with JSON responses; `GET` → 405 (no SSE stream, which the spec allows).
    - The path sits under `/api/` so the global Bearer gate applies, the same as `/api/mcp/workers`.
    - It reuses the `worker-mcp.ts` rpc helpers (now exported).
  - Tools:
    - `board_read`: the planned shape, plus `image.url` (the asset URL, without the token).
    - `board_write`: the same ops in one transaction, with `meta.by` = `X-Board-Caller` (else `clientInfo.name`, else `agent`).
    - `board_asset {file}` → MCP `image` content. Mac agents cannot Read a Zettlab file path, so this is how they see images.
  - **Removed:** `brain/bin/board`, `/hooks/brain/board` and its pid check.
  - **Registration (decided):** `claude mcp add-json --scope user board …` with a **`headersHelper`** (`scripts/board-mcp-headers.sh`), not a literal `--header`.
    - The token is never in `~/.claude.json`, argv, a commit or any output. The helper reads it at connect time from the env (`COMPANION_PEER_ZETTLAB_TOKEN` on the Mac) or from `~/.claude-companion/auth.token` on Zettlab.
    - It runs once per host via `scripts/board-mcp-register.ts`.
    - Mac URL: the Zettlab tailnet URL, because the board lives with the brain host. Zettlab URL: loopback.
  - **Brain (decided):** `wiring/brain-headless.ts` (the headless brain's launch, through `lib/worker-invocation.ts buildHeadlessClaudeArgs`) passes `--mcp-config ~/.claude-companion/brain-mcp.json` with only `board`, plus `COMPANION_BOARD_CALLER=brain`.
    - **No `--strict-mcp-config`:** the brain is not strict today, and its allowlist relies on the user-scope `mcp__turso__*` and claude.ai Gmail connectors, which strict mode would drop. Flagged to the coordinator.
    - The definition is identical to the user-scope `board`, so whichever entry wins reaches the same endpoint. Verify 3 checks that exactly one `board` is listed.
    - The allowlist adds `mcp__board__*` tools.
  - Other sessions: `board_write` prompts by default. A claude-config follow-up (F7) may allow `board_read` and `board_asset` globally.
- **A2: CORS on `/api/board/*` only; the page talks to the server directly.**
  - Allowed Origin: `companion-sketch://app`. The P2 spike logs the Origin WKWebView actually sends for a custom scheme; if it is `null`, allow `null` as well.
    - Allowing `null` grants nothing without the token, and the sandboxed live-frame iframes (also origin `null`) cannot read the parent's token.
  - Headers: `Allow-Methods: GET, POST, OPTIONS`; `Allow-Headers: Authorization, Content-Type`; `Max-Age: 600`; `Vary: Origin`; no credentials. The `OPTIONS` preflight is answered before the Bearer gate.
  - The token reaches the page through the existing `canvasBoardConfig` reply. Uploads send the Bearer header.
  - **GET assets (decided): `?token=` query**, added by `resolve()` at render time.
    - An `<img src>` cannot carry headers.
    - Signed short URLs would need a server signing round-trip per render, and they add no secrecy, since the page already holds the token.
    - Records stay token-free.
  - **Removed:** `SketchBoardHost.swift`, the `canvasAssetUpload` bridge call and the scheme-proxy branch.
  - **Make Real PNG (decided):** JS uploads it with `uploadBoardImage` and sends only `pngPath` in `canvasMakeReal`. The base64 no longer travels through Swift, so Swift's `makeReal` loses its upload and timeout code.
- **Risks added:**
  - Token visible to page JS: the bundle (our code plus tldraw) could leak it. Live frames are `sandbox="allow-scripts"` without allow-same-origin, so they cannot reach it. The token also appears in `<img>` URLs inside the WebView. Mitigation: CORS stays limited to `/api/board/*`, the shell WS stays header-only, and token rotation follows the existing auth.token procedure.
  - MCP secret handling: only the `headersHelper` path is stored. The helper prints the header only to Claude Code. If the token is missing, the helper exits 1 and `/mcp` shows `board` failed (no secret in the error).
  - Mac agents depend on Zettlab being reachable (the board is down when Zettlab is).
  - Several agents writing at once is safe: each call is one transaction, and the last write wins per record.
- **Verify added:**
  - `routes/board.test.ts`:
    - An `OPTIONS /api/board/assets` with Origin `companion-sketch://app` and `Access-Control-Request-Headers: authorization,content-type`, and no token → 204 with allow headers echoing that origin.
    - The same with Origin `https://evil.example` → no `Access-Control-Allow-Origin`.
    - `OPTIONS /api/mcp/board` or `/api/orchestrator/send` → no CORS headers.
  - `board-mcp.test.ts`: initialize, tools/list (3 tools) and tools/call for each tool; a bad op → `isError`.
  - The Mac `claude -p` call against a shape a client drew (Verify 3).
  - Headless Chromium: the network panel shows the upload succeeding after its preflight.

- **A3: P1 build notes (builder, 2026-11-18)**
  - CORS allowlist is exactly `companion-sketch://app`: the P2 spike measured WKWebView sending that Origin (not `null`), so `null` is not allowed.
  - Unplanned files: `package.json` also pins `@tldraw/store` and `@tldraw/state` at exactly `5.6.0` (the probe imports `Store` / `atom` directly, already transitive deps of sync-core). `server/wiring/brain-headless.test.ts` is new (it tests `writeBrainMcpConfig`: only `board`, 0600, no token). `docs/board-api.md` is new (the P1 endpoint + tool reference; `docs/brain-api.md` stays P3).
  - `routes/brain.test.ts (+board auth)` is dropped, because A1 removed `/hooks/brain/board`. Board auth (401 without the token, `board_disabled`) lives in `routes/board.test.ts`.
  - `routes/board.ts` re-checks `checkBearer` behind the global gate, as `/api/mcp/workers` does.
  - Delete semantics: deleting a shape removes the bindings that touch it. The arrow's other-end binding stays, as in the tldraw editor. Verify 2(d) asserts that.
  - `board_read` `image` also carries `path` (the host file the brain can Read) and `url`.
  - `ClientWebSocketAdapter` is exported at runtime but left out of the 5.6.0 public types. The probe reaches it with one cast, and shims `window`/`document`/`requestAnimationFrame` outside a browser.
- **A4: table gaps from the PR #345 drift check (2026-11-18)**
  - `server/lib/worker-supervisor.test.ts` (+5): a test that `buildHeadlessClaudeArgs({mcpConfig})` emits `--mcp-config <path>`. It sits next to the existing argv tests.
  - Exports added by the new board modules, all owned by the rows that already list those files. They are constants, types and helpers that tests and sibling board modules import:
    - `board-assets.ts`: `externalizeDataUrls`, `BOARD_ASSET_MAX_BYTES`, `BOARD_ASSET_PREFIX`, `SaveResult`.
    - `board-room.ts`: `boardRecords`, `BoardRoom`, `PresenceRecord`, `ImportResult`.
    - `board-tools.ts`: `parseBoardOps`, `BOARD_MAX_OPS`, `BOARD_MAX_HTML`, `BOARD_READ_CAP`, `BoardOpError`, `Rect`, `BoardPresenceView`, `BoardReadOpts`.
    - `board-records.ts`: `BOARD_SHAPE_TYPES`, `BoardRecord`, `BoardShapeType`, `ShapeInput`.
    - `board-mcp.ts`: `BoardMcpDeps`, `BoardMcpHandler`.
    - `routes/board.ts`: `BoardRouteDeps`.
    - `wiring/brain-headless.ts`: `writeBrainMcpConfig`. It implements the planned spawn-time config write and is tested by `brain-headless.test.ts`.
  - Verify 1 "green" means no new failures. 6 `bun test` failures are pre-existing on `origin/main` (3508 pass / 6 fail on base) and are untouched by this PR.
  - Security pass (PR #345): no critical, high or medium issues. Three of the four lows are fixed in this PR:
    - The asset POST refuses an oversized `Content-Length` with 413 before buffering.
    - `externalizeDataUrls` moved into `importNow` after the empty check, so a refused import writes no files.
    - `text`, `title`, `geo` and `color` are capped at 20,000 characters in `parseBoardOps`.
  - Kept: the absolute `path` in the asset POST and in `board_read` (the brain reads images by path). Room-level size caps for sync clients and rejecting external image `src` on import are follow-up F8.
  - Verify step 3 (the live Zettlab probe, Mac `claude -p` via the board MCP, `/mcp` listing exactly one `board`, `ps` showing no token) runs after merge and deploy, plus `scripts/board-mcp-register.ts` on both hosts.

**Analyst findings** (2 change-analyst reports, 2026-11-18; folded into the Files and Verify sections above)
- **Orchestrator send / card (analyst 1):**
  - The WS frame type is `"orchestrator"`, not `orchestrator_turn`. The change is additive and safe on shipped iOS.
  - Server edits:
    - Widen `TurnCard.kind` (`lib/orchestrator-chat.ts:36`).
    - Add `canvas: "boolean"` to the `checked` map (`routes/orchestrator.ts:360`).
    - The dedup guard at `:385-390` becomes `!voice && !canvas`.
    - `deliveryLine` (`lib/brain.ts:67`) adds `(canvas)`.
    - Document it in `docs/brain-api.md:59,71`.
  - The read-board instruction lives **only** in `brain/CLAUDE.md`. It is never added per line (the `fitDelivery` cap is 4000) and never put into the stored `turn.text`, because `BrainFeed.settle` (BrainClient.swift:220) and PhoneV2Model:1125-1135 match the typed text.
  - **The server ships first**: an old server silently drops `canvas:true`.
  - New fixture `contracts/brain/orchestrator.card.canvas.json`, plus a server test decoding every `orchestrator.card.*.json`. Run `bun run contracts:sync` into the iOS repo; the strip branch also lacks `trace.headless.json` and `trace.worker.json`.
- **Bridge / Make Real (analyst 2):**
  - `web/tldraw-canvas` is not an archmap target, so bridge handlers are invisible to the map → file an adapter follow-up.
  - The reply-handler list in `CompanionSketchStudio.swift:54-58` is hard-coded. The three new handlers must be added there, or `ask()` silently returns null. `reply()` returns `String?`, so objects are JSON-encoded in Swift and parsed in JS.
  - Make Real's upload gets a timeout (it blocks `busy` in `main.tsx:46`).
  - In local mode, the prompt omits both the PNG line and the board-tools line.
  - Old `make-real/` files are kept, not deleted.
  - Notes and outline stay in the prompt as a fallback for the ids race.
  - `persist()` listens to all sources only when synced. save/flush do nothing while read-only or not synced.
  - `native.load()` feeds only the local read-only store or the import. It never calls `loadSnapshot` into the live synced store.
  - `native.ready()` must not wait on the sync config: bare-controller tests boot without one. `jeremiesBoardRoundTrips` stays local.
- **Make Real decision (coordinator, Option A):** the board is the only output.
  - Removed: the ```html reply instruction, the Place Brain Reply button, `makeRealSince`, `placedReplies`, Swift `placeLiveFrame`, JS `window.companion.addLiveFrame`, `SketchMakeReal.html(in:)`, `latestReplyHTML`, and their tests.
  - New status text: "Sent to Brain, it will place the result on the board."

**Out of scope:**
- F1–F5 above (F5 is now done by A1), F7 (claude-config: global allow for `board_read` / `board_asset`), plus F6 (archmap adapters for `web/tldraw-canvas` bridge handlers and the brain's `bin/*` tools).
- The phone app (no board on iPhone).
- Brain cursor/presence.
- Offline editing and merge.
- Moving the board between hosts.
- design-state / FigCraft (untouched).
- Any tmux/herdr path.

### Change Plan — headless-desk (2026-11-18)
**Request:** Go fully headless for desk and interactive sessions and retire all terminal-pane plumbing (tmux and herdr). Phone or Mac Companion → session = `claude -p --resume <sid> --output-format stream-json --verbose` (codex and gemini where their CLIs can resume), streaming into the feed. The slash picker is built from stream-json `system/init` (`slash_commands`, `skills`, `plugins`), with an init-only probe for sessions that have no headless turn yet. Delete the tmux, herdr, scrape, dialog-mirror, picker-driver and Esc pane code, plus the hook-side pane headers. Contracts used by iOS and Companion Canvas change additively where possible, with a migration for anything removed. PR #337 was reverted by #338: no tmux, no herdr.
**Done when:**
- From the phone (and, after P4, from Companion Canvas, which has no `/api/inject` caller today), a message to any claude or codex desk session runs a headless turn on that host, and its prompt, tools, approvals, questions and reply show up in the feed. No terminal window gets keystrokes, and "no tab for tty" is gone from the log.
- `/api/command/list` returns the init-derived list (about 276 on the Mac) in under 5 s cold and under 50 ms warm. The probe is killed after init with zero `POST /v1/messages`.
- `rg -n "tmux|herdr" server/ hooks/ scripts/` matches only the dated 410 shims and the `herdrPane`/`tmuxPane` wire fields. Phone spawn works on Zettlab again.

**Target shape & drift** (leader: Claude Agent SDK `query()`, the API Claude Code ships for driving sessions headless)
- SDK → ours: `query({resume})` → a desk-runner turn `-p --resume`. `options.forkSession` → refused for now (follow-up). `Query.interrupt()` → kill the turn (phase 1); a streaming-input `control_request interrupt` is the follow-up. `setModel()` → `session.model` passed as `--model` on the next turn. `supportedCommands()` / `system/init.slash_commands` → command catalog. `canUseTool` → the PreToolUse long-poll (phone approvals, AskUserQuestion `updatedInput.answers`). One `Query` per conversation → one runner lease per sessionId.
- Reference for this intent:
  - A session is a conversation id, never a tty or pane.
  - One runner process per active conversation, holding an exclusive lease.
  - The control plane is typed: send, interrupt, setModel, listCommands.
  - The data plane is stream-json plus hooks into the feed.
  - Approvals and questions are callbacks, never screen scraping.
  - Clients never address processes.
- Deviations today:
  - Delivery is keystrokes over 4 transports (AppleScript tty, tmux, herdr, Ghostty). Delivery is verified by scraping the screen (submit-confirm, inject-guard, dialog-watch).
  - Identity is tty-first ("a session is a terminal window", `sessions.ts:6`).
  - The runner kind is overloaded into `herdrPane` (`headless:*`).
  - There are two inject paths that duplicate the refusals (`ws.ts:159-221` vs `routes/api.ts deliverInject`).
  - The command list is a 40 s `/help` scrape in a hidden pane.
  - There are three separate headless runners: `brain-headless.ts`, `agy-feed.ts deliverHeadlessAgyTurn`, `worker-supervisor`.
  - The map `## Intent` still says "keystroke injection back into tmux sessions".
- This change moves toward: one desk runner with a lease for claude and codex, keyed by sessionId; one inject path (ws → `deliverInject`); a catalog built from init; the Intent line rewritten (`archmap.json`) in phase 3.
- Leaves for follow-up (to file):
  - (a) A long-lived streaming-input process per session, giving interrupt and setModel without a kill and native queueing.
  - (b) Fold the brain runner and the agy turn into the desk runner.
  - (c) A `runner` wire field in place of `herdrPane: "headless:*"`: dual-field, then iOS, then removal.
  - (d) An opt-in `--fork-session` for sessions owned by a terminal.
  - (e) A per-session permission mode (plan / acceptEdits).
  - (f) Split `agy-feed.ts` (agy-turn / agy-transcript / agy-poller).
  - (g) Split `sessions.ts` (identity+prune / registry).

**State decisions**
- Desk turn lease + FIFO: lives in NEW `server/lib/desk-runner.ts` as `Map<sessionId, {handle, pid, pidStart, queue[]}>`.
  - Only `deskRunner.send / interrupt / create / adopt` mutate it.
  - It is announced through the existing `sessions` frame: a `recordSession` with `agentStatus` busy/idle, `herdrPane: "headless:desk:<sid>"` and key `<agent>:sid:<sid>`.
  - Persistence: `~/.claude/state/companion-desk-turns.json` (sid, pid, pidStart, queue). At boot, a pid that is alive with a matching start time keeps the lease and gets watched, so a server restart never starts a second writer.
- Queue: if a send arrives while our own turn runs, it is queued (cap 5, `200 {ok, confirmed:true, queued:true}`; the 6th gets `409 queue_full`) and runs at turn exit. The prompt bubble comes from the turn's UserPromptSubmit hook, not from an echo, so a message never shows twice.
- Two writers, with one rule per owner. Refusals happen before spawn:
  - The sid is owned by a worker (`isHeadlessSession`), the brain or the agy brain → `409 runner_owned`.
  - An interactive claude or codex still holds the sid → `409 terminal_owned`, whether it is idle or mid-turn. "Holds" means a non-`headless:` row with a live pid, or a `~/.claude/sessions/<pid>.json` that names the sid, excluding the runner's own descendants (checked with `worker-pid` parent walk). Such turns are refused, never queued: a turn driven by a human has no end we can wait on.
  - Transcripts are local to the host. A resume on a host without `~/.claude/projects/…/<sid>.jsonl` → `410 target_gone`, and the client stays pinned to the origin host.
- Hand-off: when the process of an interactive row dies (`sessions.ts` prune), a claude or codex row with `sidConfirmed` is re-recorded as an idle desk row (`setPidDeadAdopter`, same pattern as `titleResolver`) instead of being dropped. Closing a terminal therefore hands the chat to Companion. `session-archive.ts` ages these rows out as usual. This replaces `ended-sessions.ts`.
- Command catalog: lives in NEW `server/lib/command-catalog.ts`, as `Map<cwd, {at, commands: CommandEntry[]}>` plus `~/.claude/state/companion-commands.json`.
  - It is mutated by `noteLine(cwd, line)` on every headless turn (desk runner and brain) and by `probe(cwd)`.
  - The names come from `system/init` `slash_commands` plus `skills` (kind `custom`) and plugin commands. Descriptions come from the probe's `control_response.commands` (SDK `supportedCommands` shape), else from SKILL.md / command frontmatter, else "".
  - No frame: clients pull it.
- Gemini keeps `agy-feed.ts` `activeAgyProcs` as its lease (it is not in the desk runner yet, follow-up b). Kimi gets `409 unsupported_agent`.
- Env: desk turns get `scrubAgentEnv(process.env)` plus the agent secrets (the workers' policy) and no `DISPATCH_HEADLESS`, so the approval, question and prompt hooks fire to the phone. `--permission-mode default` is used. A PreToolUse that falls through is a denial in `-p`.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `POST /api/inject` | endpoint | delivery = desk turn; +`queued`; +errors `terminal_owned`, `runner_owned`, `queue_full`, `unsupported_agent`; `pane_*`/`busy_flow`/`not_submitted` never sent | ios AppState+SendQueue.swift, CompanionKit CompanionClient.swift:200-254, SendQueue.swift; server wiring/canvas.ts (Canvas Swift app: no caller) | additive (409 is terminal in SendQueue: build 59 shows the raw code; build 60 strings). Untargeted (`key` empty) → 410 `no_target`: **downgrade, no migration** (no tty rows left to pick) |
| ws `input` msg (`ws.ts:142-221`) / `inject_error` frame | frame | same refusals; `osascript_failed` retired; +async `turn_failed` {key,cwd,text} and `queue_expired` | CompanionKit CompanionSocket.swift:342, WSFrame.swift:108 | additive |
| `POST /api/command/list` / `suggest` | endpoint | catalog; every entry carries `kind` (built-ins `default`, skills/plugins/user `custom`); `suggest` always `source:"list"`, cold cache → `ok:true, commands:[]` immediately; `aborted` only on probe failure; shell-key palette path dies with shells | CompanionClient.swift:530-545, CommandPaletteSheet.swift | same shape |
| `POST /api/spawn-session` | endpoint | claude/codex → headless desk (+`key`, `app:"headless"`, `seed:"pending"` kept until build 60, never `"sent"`); `agent:"shell"` → 410 `shell_retired` (P3) | CompanionClient.swift:316,356, TaskSession.swift:107, NewSessionSheet.swift, Canvas BoardView drop | additive; shell = break |
| `POST /api/sessions/resume` | endpoint | → `{ok, via:"headless"}`; adopt drops the `ended:<sid>` row and broadcasts `sessions` in the same step | CompanionClient.swift:392 (no `key` → `.pane`) | compatible |
| `POST /api/sessions/ended/delete` | endpoint | drops the row, `closed:false` | CompanionClient.swift:412 | compatible |
| `POST /api/session/interrupt` | endpoint | NEW `{key}` → kills the turn | iOS build 60 TurnInterrupt.swift | additive |
| `POST /api/dialog/key` | endpoint | `name` matching `/^esc(ape)?$/i` (clients send `Escape`) → always 2xx `{ok:true}`, idempotent: session waiting on a question → cancel that question only (Canvas Cancel); else interrupt + `endQuestionsOnEscape` + close pending approvals + clear activity and waiting. Other names → 410 `no_dialogs` (body validation stays before the 410). Shim dated 2026-11-18 | TurnInterrupt.swift, CompanionClient.swift:435, Canvas BoardModel.swift:454 | Stop keeps working on build 59 |
| `POST /api/dialog/pick` | endpoint | 410 `no_dialogs` | CompanionClient.swift:441, Canvas BoardModel.swift:450 | break (dead UI: no dialogs to pick) |
| `dialog` / `dialog_closed` frames, waitingKind `"dialog"` | frame | never emitted | WSFrame.swift:161-171, SessionWaiting.swift:26 | benign |
| `POST /api/model/open|set|cancel` | endpoint | one filtered catalog function for open AND set (index round-trips); no `agent` flip on set; never `--model auto` (`modelFitsFamily`); "this session only" hint kept; `current` matched on base id (strip `[1m]`); selection stored in desk-runner, not `Session.model` (hooks overwrite it) | CompanionClient.swift:468-487 | same shape |
| `/api/terminal`, `/api/pane-mirror` WS, `POST /api/shell/close` | endpoint | WS upgrades accepted then closed `4000 "retired"` (build 59 shows "Session ended"; a refusal would retry 4× and say "Couldn't reach the shell"); `/api/shell/close` → 410 (no client) | ShellSessions.swift, TerminalScreen.swift, PaneMirror.swift, TerminalMirror.swift, Canvas TerminalNode.swift | **break**: build 59 Terminal tab + mirror, Canvas terminal node |
| `sessions` frame | frame | desk rows `herdrPane:"headless:desk:<sid>"`, `tmuxPane` always "" | WSFrame.swift:77, Models.swift:161 | additive |
| `POST /hooks/brain/lead`, `/hooks/brain/sessions op:close` | hook | 410 `leads_retired` / `retired` (P2) | brain/bin/lead, brain/bin/sessions | brain-internal |
| hook headers `X-Companion-Tmux*`, `X-Companion-Herdr-Pane` | hook | the server stops reading them (P3), then hooks/_lib.sh stops sending | hooks/_lib.sh:118-121, hooks/companion-codex-hook.sh:40-42 (+ deployed `~/.codex/hooks`, `~/apps/claude-config/hooks` copies) | order: server first |

Migration for the breaks:
1. P3 server deploy (Mac + Zettlab). Shell and mirror are already dead on Zettlab since 65e720f.
2. iOS build 60 and the Canvas rebuild (in addition): `PaneMirror.canMirror` false for `headless:*`; seed accepts `pending||sent`; Canvas drops `app:"tmux"` (BoardModel.swift:504) and HostBadge "no tmux"; EndedResumeState + InjectErrorBanner/UndeliveredNote strings for `shell_retired`, `terminal_owned`, `runner_owned`, `queue_full`, `queue_expired`, `turn_failed`, `no_target`; Canvas gets a composer on `CompanionClient.inject`. Base items: drop the Terminal tab, TerminalMirror, DialogSheet and TerminalNode; move Stop to `/api/session/interrupt`; and show a readable message for `terminal_owned`.
3. Named step "remove esc shim + dialog 410s": once build 60 has been on the phone 14 days (not before 2026-12-15).

**Files — one owner each** (phases ship sequentially: P1 merges before P2 starts, P2 before P3; inside a phase every file has one owner)
| file | owner | change | lines now → after |
|---|---|---|---|
| `server/lib/desk-runner.ts` | P1 builder | NEW: `createDeskRunner, DeskRunner, DeskTurnRecord, deskStateFile`. Covers send / create(seed) / adopt / interrupt (SIGINT to the group, SIGKILL +3 s) / lease / queue / boot restore. claude uses `buildHeadlessClaudeArgs`, codex uses `buildHeadlessCodexArgs` | 0 → ~380 ✓ |
| `server/lib/command-catalog.ts` | P1 builder | NEW: `commandCatalog, parseInitLine, initProbeArgs` | 0 → ~220 ✓ |
| `server/wiring/desk-deliver.ts` | P1 builder | NEW: `deliverInject, deskRunner` (moved from routes/api.ts; the pane branch becomes `deskRunner.send`; the headless brain/worker/agy branches are kept verbatim) | 0 → ~170 ✓ |
| `server/routes/api.ts` | P1 builder | deliverInject moved out; spawn → `deskRunner.create`; resume → `adopt`; +`/api/session/interrupt`; P3: shell/ended routes → 410 | 593 → ~430 ✓ |
| `server/ws.ts` | P1 builder | `inject` → `deliverInject`; P3: drop the terminal/mirror branches | 246 → ~170 ✓ |
| `server/routes/command.ts` | P1 builder | list and suggest from the catalog; `listAgyCommands` kept | 260 → ~120 ✓ |
| `server/routes/dialogs.ts` | P1 builder | esc → interrupt (desk or brain); everything else 410 | 103 → ~40 ✓ |
| `server/routes/model.ts` | P1 builder | shared filtered catalog for open+set, drop `agent: picked.family`, desk selection → `deskRunner.setModel`, keep hints, base-id `current`; P3 deletes the pane branches | 309 → ~150 ✓ |
| `server/lib/question-hook.ts` (P1 part) | P1 builder | `questionFastPath` (`:185-189`) accepts desk rows (`headless:desk:*` / sid) so AskUserQuestion is held for the phone, not a generic approval | 267 → ~270 |
| `server/lib/idempotency.ts` | P1 builder | header comment: desk sends return at spawn/enqueue; the key is also stored on the persisted queue item and deduped at enqueue (in-memory map is lost on restart) | 90 → ~92 ✓ |
| `server/routes/hooks.ts` (P1 part) | P1 builder | session-end on `/exit` (`:535-536`) adopts the row as a desk row instead of removing it; UserPromptSubmit marks the desk turn "accepted" (for `turn_failed`) | 566 → ~575 ✓ |
| `server/wiring/brain-headless.ts` | P1 builder | `commandCatalog.noteLine` in onStdoutLine; P2 drops the `brainWorkers.stopBrain` sweep | 210 → ~205 ✓ |
| `server/wiring/canvas.ts` | P1 builder | import from wiring/desk-deliver; treat `queued:true` as delivered-pending (distinct from its 8 s `PICK_WAIT_MS` wait); pass `canDeliver`+`boundSid` as a dequeue-time guard; rebind a node by sessionId when its tty key re-keys to `claude:sid:`; `canvasPickNotify` null → log, never silent | 202 → ~215 ✓ |
| `server/wiring/auto-compact.ts` | P1 builder | `/compact` as a desk turn (skip `terminal_owned`) | 284 → ~200 ✓ |
| `server/lib/orphan-question.ts` | P1 builder | answer → `deskRunner.send(formatted answers)`, no picker; triggered at server boot and on each desk turn exit (its only trigger, `wiring/dialogs.ts:78-80`, is deleted in P3) | 224 → ~170 ✓ |
| `server/lib/sessions.ts` | P1 builder | `setPidDeadAdopter` in prune (keeps `firstSeenAt`, sets `lastActiveAt`, never `markHeadlessSession`); a meta carrying a tty clears a sticky `headless:desk` marker (`:226`, `:269`); P3: `herdrSessionGone` out | 629 → ~625 ⚠ not split now: a net-negative touch; follow-up (g) |
| `server/wiring/brain-lead.ts` | P2 builder | retire: relay fns move to NEW `wiring/brain-relay.ts` (`maybeRelaySendMessageToBrain, relayToBrainThread`), the rest is deleted | 269 → 0 |
| `server/routes/brain.ts` | P2 builder | `/hooks/brain/lead` → 410; `op:list` and `GET /api/brain/workers` keep the `liveSessions` shape (`:205-217`, `:389`) from `listSessions` headless rows, close → 410 | 404 → ~370 ✓ |
| `brain/.claude/settings.json` (`:12`, `:25` bin/lead allows), `lib/brain.ts:262` label, `companion-server.ts:127` lead timeout | P2 builder | remove | — |
| `wiring/brain-workers.ts`, `lib/brain-workers.ts`, `wiring/takeover-liveness.ts`, `wiring/brain-restore.ts` (dead) | P2 builder | delete (a herdr workspace reaper with no herdr) | 636 → 0 |
| `brain/bin/lead`, `brain/LEAD.md`, `brain/CLAUDE.md:106-110`, `docs/brain-api.md:84,90,135` | P2 builder | delete / rewrite | — |
| `server/routes/hooks.ts` (P3 part) | P3 builder | drop `noteSessionBoundary/noteUserPromptSubmit`, `herdrSessionGone`; P2's `brain-relay` import | 566 → ~550 ✓ |
| `server/lib/hook-common.ts` | P3 builder | drop scrape passthrough and tmux/herdr header parsing | 144 → ~100 ✓ |
| `server/lib/discover.ts` | P3 builder | drop `mapTtysToPanes`, scrape and herdr validation | 607 → ~560 ✓ (leaves the cap) |
| `server/lib/question-hook.ts` (P3 part) | P3 builder | drop the picker fall-through and `localTerminalAttached` tmux probe (window = `EXPIRY_MS` for headless) | 267 → ~190 ✓ |
| `server/lib/agy-feed.ts` | P3 builder | delete the `ttySession` picker branch (`:690-700`) | 1276 → ~1265 ⚠ not split now: a 10-line deletion; follow-up (f) |
| `server/lib/spawn-session.ts` | P3 builder | keep `ensureFolderTrusted, folderTrusted, resolveSpawnCwd, SpawnAgent, SpawnResult`; delete `spawnInTmuxDetached/spawnInHerdr/spawnInGhostty/spawnLinux/spawnCompanionSession` | 512 → ~120 ✓ |
| `server/lib/command-menu.ts`, `lib/command-list.ts`, `lib/model-control.ts` | P3 builder | keep `CommandEntry`, `suggestFromList`, `filterCommands`, `choicesFrom`; delete the pane parsers | 845 → ~200 ✓ |
| `server/companion-server.ts` | P3 builder | terminal/pane-mirror upgrades → accept + close 4000 `"retired"`; drop the ended sweep, `ensureUtf8Locale`, `dialogs` from `init` and `/api/status` |  217 → ~180 ✓ |
| `server/lib/waiting.ts`, `wiring/waiting.ts`, `lib/canvas.ts:360` | P3 builder | remove `dialog` from `WaitingKind`, `WAITING_PRECEDENCE`, `BLOCKING` (clients keep decoding it) | ✓ |
| `server/wiring/events.ts` | P3 builder | `wireSessions` → plain `listSessions` | 223 → ~220 ✓ |
| `server/lib/session-archive.ts` | P3 builder | drop the `endedStore` handoff | 56 → ~45 ✓ |
| DELETE (`lib/` unless noted, plus their `*.test.ts`) | P3 builder | `tmux-pane, tmux-inject, tmux-spawn-confirm, keyboard-inject, submit-confirm, pane-mirror, wiring/pane-mirror, key-gate, session-pane, herdr, herdr-inject, herdr-workspace, herdr-socket, herdr-fake.test-util, command-offpane{,-cache,-home,-launch,-herdr}, scrape-registry, command-scrape, dialogs, dialog-watch, wiring/dialogs, question-driver, inject-verified, inject-guard, pane-clean, terminal-bridge, shell-sessions, wiring/shell-sessions, ended-sessions, suggest-cleanup, spawn-seed` | ~7.5k → 0 |
| `scripts/cc-tmux`, `scripts/herdr-zettlab-setup.sh`, `docs/herdr-*.md`, `docs/tmux-socket-hooks.md` | P3 builder | delete | — |
| `hooks/_lib.sh`, `hooks/companion-session-end.sh`, `hooks/companion-codex-hook.sh:40-42` | P3 hooks owner (after the server deploy) | drop the Tmux/Herdr headers; `bun scripts/install.ts`, then copy the codex hook to `~/.codex/hooks` by hand (`install.ts:320` does not refresh a drifted copy; fixing that is in scope) | ✓ |
| `~/apps/claude-config/hooks` copies | P3 hooks owner | same header removal | — |
| `~/.claude/hooks/herdr-agent-state.sh`, `_lib.sh.bak-2026-10-08-herdr` (claude-config repo) | P3 hooks owner | delete (already a no-op; no settings.json reference) | — |
| `archmap.json` intent | P3 builder | "…headless turns (`claude -p --resume`) streamed into the feed…" | — |
| iOS / Canvas (`~/apps/claude companion`) | iOS builder (P4) | build 60: remove the Terminal tab, mirror, DialogSheet and TerminalNode; Stop → `/api/session/interrupt`; regenerate its archmap first | — |

**Fan-in paths to guard**
- `deliverInject()` is reached from `POST /api/inject`, ws `inject`, `wiring/canvas.ts`, `orphan-question` and `auto-compact`. All of these go through one `deskRunner.send`, so the lease plus the queue serialize them, and the `withIdempotency` replay on `/api/inject` must stay ahead of `send` (a retry must not enqueue twice).
- `recordSession` is reached from hooks (headless turn: no tty → key `claude:sid:<sid>`), `discover.ts` (it can see the `-p` child via `~/.claude/sessions/<pid>.json`) and the desk runner. `herdrPane: "headless:desk:*"` must stay sticky, so that prune never drops a desk row when the turn's pid exits.
- Worker rows: `headless:worker:*` keeps the existing `workerSupervisor.dispatchTask` branch verbatim (`api.ts:466-478`, `inject-worker-autoresume.test.ts:28-31`). `runner_owned` applies only when a desk send resolves (by tty/sid row) to a sid the supervisor, brain or agy brain owns. The desk branch runs before the pane fallthrough (today `headless:desk:*` would reach `yieldPaneForInject` → 410 `target_idle`) and never calls `recordUserPrompt` (`api.ts:462`).
- The interrupt flag: `deskRunner.interrupt` clears the queue, and the turn's `onExit` must read that flag before it pops the next queued prompt. Otherwise Stop re-asserts the next turn.

**Risks**
- `kb offline — no external gotchas checked`.
- Map blind spot: `ios:ios` is stale (2026-10-29), so the frames table shows "no consumer" for `dialog`, `dialog_closed`, `inject_error`, `sessions`, `waiting_input` and `init`, which are decoded at `CompanionKit/WSFrame.swift:75-171`. Also, `/api/terminal` and `/api/pane-mirror` are missing from the endpoint table (path constants in companion-server.ts). This is an adapter bug: file it. Regenerate the iOS map before P4.
- `-p` hooks unverified: PreToolUse approval and AskUserQuestion `updatedInput.answers` in print mode (PermissionRequest likely never fires) → Verify 4/5. If they don't hold, keep the phase 1 deploy behind `COMPANION_DESK_HEADLESS=1` until they do.
- `claude -p "/compact"` may be unsupported in print mode → Verify 7. Fallback: auto-compact skips desk rows and logs.
- Codex `exec resume` has no phone approvals (no hook in exec mode). Codex desk turns run under the workers' sandbox mode; this is stated in the plan, and a follow-up covers codex approvals.
- Jeremie's Ghostty sessions that are open at deploy become `terminal_owned` until he exits them. That is intended, and the error text says so.
- The probe starts MCP servers and plugins before init (`--strict-mcp-config` skips MCP, so MCP prompts appear only after the first real turn's `noteLine`).

**Verify**
1. `bun test server/lib/desk-runner.test.ts` (fake spawn, temp HOME for the state file). Covers: lease (a second send queues), cap 5 → `queue_full`, `terminal_owned` (a live pid file names the sid), `runner_owned` (worker sid), boot restore keeps a live pid's lease, and interrupt then exit does not pop the queue.
1b. Before P1 merges: a `-p --resume` turn on 2.1.327 that calls AskUserQuestion, answered through PreToolUse `updatedInput.answers` (live, plus a captured fixture in `hooks-question.test.ts`). The 2.1.282 proof was interactive only.
2. Init-only probe, zero model calls. Start `bun -e` as a listener on :8999 that logs every request. In a scratch cwd, run `ANTHROPIC_BASE_URL=http://127.0.0.1:8999 claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --settings '{"disableAllHooks":true}'`, write only `{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}`, and SIGKILL on the first `control_response` or `system/init` line. Check four things: the listener logged 0 `POST /v1/messages`; there is no new `~/.claude/projects/<slug>/*.jsonl`; `commands.length` ≈ 276 on the Mac; and it took < 5 s. Re-run with the fallback form (`-p x`, killed on init). If that one logs a `/v1/messages`, the fallback is rejected and only the control form ships.
3. `bun test server/lib/command-catalog.test.ts`: fixture init lines (2.1.327) → entries, plus kinds and description merge.
4. Mac live: `curl /api/inject` to a desk row whose prompt needs Bash. Expect a phone approval card; Allow lands; the feed shows prompt → tool → reply; `ps` shows exactly one `claude -p` for the sid, and it exits after the turn.
5. A prompt that triggers AskUserQuestion → phone card → answer → the reply uses it (`updatedInput.answers` in `-p`).
6. Send twice quickly → the second reply is `queued:true` and runs after the first. Stop (build 59 esc) mid-turn → the process group is gone within 3 s, the queue is empty and the next send resumes cleanly.
7. Auto-compact test endpoint on a desk row → `/compact` runs headless, or skips with a log line.
8. Zettlab: phone spawn with a seed → a new desk row appears, the seed runs, and there is no herdr call in the log.
9. P3: `bun run typecheck && bun test && bun --bun run lint` pass, the archmap lint shows 0 blocking, `rg -n "tmux|herdr|osascript|X-Companion-(Tmux|Herdr)" server hooks scripts ~/.claude/hooks ~/.codex/hooks ~/apps/claude-config/hooks` is limited to the allowed set, and `rg -n "X-Companion-(Tmux|Herdr)" server` is empty before the hooks edit.
10. Manual pass by Jeremie on the running build. The plan isn't shipped until each of these is clean:
    - (a) Canvas: type in a desk session; the reply lands in Companion and no terminal moves.
    - (b) Phone `/` picker: the full list opens in under 1 s on its second open.
    - (c) Stop on the phone stops the turn.
    - (d) Close a Ghostty claude; its chat stays in Companion and answers the next message.
    - (e) A message to a still-open Ghostty session shows "open in a terminal — exit it there first".
    - (f) The model switch to Sonnet shows on the next reply's model pill.
    - (g) After P3 the build 59 Terminal tab and pane mirror show "Session ended" (close 4000), not a retry spinner.
    - (h) On Canvas, Cancel on a question card cancels that question only; the turn keeps running.
    - (i) Kill the server mid-question, restart it: the question card comes back (orphan sweep at boot).

**Analyst findings (2026-11-18, 5 reports, reconciled)**
Jeremie decided three product calls: `terminal_owned` refuses (fork stays a follow-up); losing the iOS Terminal tab, the pane mirror, and Canvas TerminalNode/DialogSheet after P3 is accepted; desk turns run in permission mode `default`.
- Consumers the plan missed:
  - The ws client message is `type:"input"`, not `inject`.
  - The Canvas Swift app has no `/api/inject` caller, no edge send and no pick, so "send from Canvas" needs a P4 composer.
  - `hooks/companion-codex-hook.sh` is a third header sender, alongside its deployed `~/.codex/hooks` and `~/apps/claude-config/hooks` copies.
  - Repo leads are wired into `brain/.claude/settings.json`, `lib/brain.ts:262` and `companion-server.ts:127`.
  - The only orphan-question trigger is `dialogWatcher`.
  - Normal `/exit` removes the row through `hooks.ts:535-536`, not through prune.
- Compat downgrades:
  - A turn that fails after the 200 is no longer covered by "confirmed": we now send an async `inject_error turn_failed` when a `-p --resume` exits before its UserPromptSubmit.
  - A queue wait longer than iOS `DeliveredSend.ttl` (600 s, `SendQueue.swift:189`) would show a second bubble, so queued items expire at 540 s with `inject_error queue_expired`.
  - An untargeted inject now answers 410 `no_target`.
  - `seed:"pending"` stays (build 59 shows "context not sent" for anything else).
  - A WS upgrade that is refused would read as a network failure on iOS, so upgrades are accepted and closed with 4000.
- **Contracts that still break, with no migration:**
  - (1) Untargeted `/api/inject` (empty key) returns 410 `no_target`.
  - (2) Codex AskUserQuestion: `driveAnswer` (`question-hook.ts:176`) is a pane driver, and `codex exec` has nothing to replace it, so codex questions in desk turns go unanswered. Follow-up.
  - (3) Canvas DialogSheet pick (`/api/dialog/pick` 410) has no UI left to call it in build 60.
  - (4) `/hooks/brain/lead`: internal, brain side updated in P2.
  - Everything else either has the migration above or stays compatible.
- Required edits now in Files:
  - `question-hook.ts` fast path for desk rows (otherwise AskUserQuestion is denied in `-p`).
  - `idempotency.ts` dedupe on the persisted queue.
  - A `hooks.ts` adopt on `/exit`.
  - `sessions.ts`: a tty clears the sticky `headless:desk` marker.
  - `canvas.ts` dequeue guard and sid rebind.
  - `model.ts`: shared filter, no agent flip, no `--model auto`, model selection stored in desk-runner.
  - The catalog sets `kind` on every entry.
  - The Escape shim matches `Escape`, is idempotent 2xx, and cancels only the question when one is open.
  - Interrupt clears activity and waiting (`activity.ts:139-140` TTLs).
  - `dialog` is removed from the server's waiting kinds.
- Regression checks (tests):
  - P1:
    - extend `api-idempotency` (real `handleApiRoute` + fake deskRunner, restart replay)
    - new `desk-deliver.test.ts`, a ws `input` test, and `api-spawn-desk.test.ts` (seed `pending`)
    - `api-resume.test.ts:23` (ended row dropped and broadcast)
    - rewrite `canvas-pick-delivery.test.ts` (it spied on herdr and keyboard)
    - `inject-worker-autoresume` imports
    - new `routes/command-model.test.ts` (real `createCompanionServer`, desk row, canned init line, open and set index round-trip)
    - `command-catalog.test.ts` with a captured 2.1.327 init fixture
    - `dialogs.test.ts` Escape cases (desk, brain, question-only)
    - a `question-hook` desk-row case
    - `sessions.test.ts` (~505, adopter; tty clears the marker), `session-archive`, `session-prune-gone`
  - P2: rewrite `brain.test.ts:669-676` (it already fails on a sandbox git clone) to assert 410; `hooks-brain.test.ts:75` uses `recordSession`.
  - P3:
    - new `retired-shims.test.ts` (Escape shim, 410s, WS close 4000)
    - delete `command-offpane.test.ts:603-679` and `api-shell-close.test.ts`
    - update `dialogs.test.ts:36-80`, `waiting.test.ts:19-30,73,93-96`, `sessions.test.ts:96,304-377,437-441`, `canvas.test.ts:16`, `wrong-type-body.test.ts:45-47`, `tmux-argv.test.ts:53-56`, `hooks-question.test.ts:25`, `approval-history.test.ts:40`, `non-object-body.test.ts:29,47-54`, `request-gate.test.ts:11`
    - move the surviving `filterCommands` assertions
  - iOS build 60 (no CI, so run by name from the xcresult):
    - SendQueueTests 202-215, SendQueueAppTests 114, UndeliveredTests 65
    - ModelControlTests 58/98/121
    - TurnInterruptTests 91/168
    - BoardListingTests, PaneMirrorTests, TerminalAttachTests
    - TaskSession seed decode
    - a CompanionKitTests `init` with no `dialogs`

**Out of scope:** the follow-ups (a)-(g) above, worker-supervisor changes (602, untouched), the brain's own runner, codex phone approvals, and iOS build 60 itself (P4 is a separate iOS plan).

**Amendments after the P1 build (PR #340 drift check, 2026-11-18)**
1. Claude desk turns add `--permission-prompt-tool stdio`. Verify 1b showed AskUserQuestion isn't offered in `-p` without it. The permission/env paragraph above now reads: mode `default` plus `--permission-prompt-tool stdio`.
2. P1 ships behind `COMPANION_DESK_HEADLESS=1`, default off.
   - The flag gates: the pane→desk switch for tty/pane rows, desk spawn and resume, the `/exit` and pid-dead adopter, and untargeted inject's `410 no_target`. With the flag off, untargeted inject keeps the old most-recent pick.
   - Always on: command list/suggest from the catalog, the `model.ts` set fix, `/api/session/interrupt`, and the Escape shim for desk and brain rows.
   - "Done when" is met only with the flag on. The flip, with Verify 4/5/8/10 on the phone, is a P1 step that must pass before P2 starts.
3. Codex.
   - Codex spawn stays on the pane path until P3, because `codex exec` can't preassign a session id. P3 removes the pane path, and codex spawn becomes "first send creates" (follow-up (h)).
   - Codex desk turns run in mode `default`, with no explicit sandbox flag.
4. The `sessions.ts` "tty clears sticky desk marker" edit isn't needed. A tty-bearing hook derives `<agent>:tty:` and the sid collapse already drops the desk row. This is covered by the `sessions.test.ts` collapse case.
5. `deliverInject` moves to `wiring/desk-deliver.ts`. `routes/api.ts` keeps a re-export so `companion-server.ts` (owned by P3) stays untouched. P3 switches that import and drops the re-export.
6. ws `input`: `deliver_failed` → `osascript_failed` stays for build 59 while the pane path lives. It's retired in P3 along with the pane path.
7. Exports and state added beyond the Files rows (all P1 owner, same files):
   - `desk-runner.ts`: `DESK_PANE_PREFIX, QUEUE_CAP, QUEUE_TTL_MS, KILL_GRACE_MS, DeskAgent, deskEnabled, isDeskRow, DeskSendResult, DeskSendInput, DeskDeps, deskEnv, defaultTerminalHolds`, plus module state `secretsOnce` (the agent secrets, loaded once). The state file also stores `models` (per-session model choice, Analyst B) and `rows` (desk rows for boot restore).
   - `command-catalog.ts`: `PROBE_TIMEOUT_MS, STALE_MS, INIT_REQUEST, Probe, defaultProbe, CatalogEntry, CommandCatalog, createCommandCatalog`.
   - `desk-deliver.ts`: `interruptSession`.
   - `orphan-question.ts`: `deskAnswerText, sweepDeskOrphanQuestion`.
8. Test files changed in P1 (owner P1): `lib/orphan-question.test.ts`, `lib/question-hook.test.ts`, `routes/hooks-question.test.ts`, `wiring/canvas.test.ts`, `lib/session-archive.test.ts`, `lib/sessions.test.ts`.
9. These regression tests move to P3, because the pane path they pin stays alive under the flag: the rewrites of `canvas-pick-delivery.test.ts`, `api-resume.test.ts` ("ended row dropped and broadcast" needs the ended store, deleted in P3), `dialogs.test.ts` Escape, and `inject-worker-autoresume` imports. Also the `api-idempotency` real-handler case, the ws `input` test, and `session-prune-gone`.
10. Line counts: `sessions.ts` is 630 → 654 (the plan said ~625), still under follow-up (g). `api.ts` 507, `model.ts` 321, `dialogs.ts` 119 and `ws.ts` 194 reach their targets only once P3 deletes the pane branches.

### Change Plan — handoff-claim (2026-11-12)
**Request:** TASK 34e8dfe58e35004a621a3cef8eb501c3, the security follow-up to #309. (1) `bin/propose --handoff` on a Jeremie turn gets a server-signed claim (task id, repo, turn id, HMAC with a server secret). `bin/worker dispatch` and the worker PR link require a valid claim for that exact id and repo; anything else stays origin unknown and is never linked. (2) Headless workers (claude -p, codex exec, gemini) run without notes DB/db credentials. The 3 other taint reasons stay as they are. Tests first. High review tier, human merge.
**Done when:**
- A dispatch under another open handoff's id+repo without its claim (or with a claim minted for a different id/repo) binds false, and its PR is never written to `tasks.dispatch_pr_url` (stays `unknown`).
- A handoff filed on Jeremie's open turn with `--repo`, dispatched with its `--claim`, links its PR, and the shepherd reads `jeremie`.
- The live worker process (the real `claude` binary behind the shim, `codex`, `agy`) has no `TURSO_*`, `LIBSQL_*`, `DATABASE_URL` or Companion/broker tokens in its env, and the signing key is never in any process env.

**Target shape & drift** (reference: Stripe webhook signing for the claim, GitHub Actions secret scoping for the env)
- Stripe → ours: `whsec_` secret → keys file; `v1=` versioned scheme → `hc1.` token; HMAC-SHA256 over a canonical payload; old and new secrets both verify during a roll → current key plus verify-only previous keys; constant-time compare → `timingSafeEqual`.
- GitHub Actions → ours: a job gets only the secrets it declares → the worker gets an allowlisted env, and DB writes go through the server only.
- Reference for this intent:
  - The server, which already decides origin in `handoffOrigin`, mints a capability.
  - Every sink that turns a row into trust (worker bind, PR link, startup replay) verifies it, and storage is never trusted on its own.
  - Only the server holds the DB credential.
  - Keys stay out of `process.env`.
- Deviations today:
  - Origin trust flows through `dispatch_pr_url`, which any notes DB holder can write.
  - The worker env is a denylist over the full server env (`worker-invocation.ts:131`), and the `~/.bun/bin/claude` shim re-injects agent secrets anyway.
  - `agy-feed.ts:392` spawns with the full server env.
  - The brain inherits `{...process.env}` (`brain-headless.ts:147`).
  - Lead auth accepts `X-Companion-Sandbox: 1` on the taskId alone (`routes/worker-mcp.ts:45`, `routes/brain.ts:173`).
  - The relay DONE path links handoff PRs with no proof (claude-config `mods/relay/hooks/register.ts:55-58`). This is a map blind spot.
  - The notes DB token is readable on disk by any same-uid agent (`turso.ts:41`).
- This change moves toward: the capability at every sink, the key out of env, and one scrub function for every headless agent spawn.
- Leaves for follow-up (to file):
  - F1: worker env allowlist.
  - F2: sandbox-header lead auth.
  - F3: relay DONE claim (claude-config).
  - F4: scoped notes DB credential, or separate uid/bwrap, for agents.
  - F5: brain/herdr env inheritance.
  - F6: archmap adapter misses `routes/api.ts` → `dispatchTask`.

**Analyst findings** (4 change-analyst reports, reconciled)
- A1 BLOCKER, verified: the `claude` worker spawn runs through `~/.bun/bin/claude`. That shim evals `~/.local/bin/tls-agent-env` and re-exports TURSO_AUTH_TOKEN and other agent secrets unless `TLS_AGENT_LOADED` or `CLAUDE_NO_AGENT_ENV` is set.
  - Fix: `buildWorkerEnv` sets `CLAUDE_NO_AGENT_ENV=1`.
  - The builder lists the shim's exported key names (names only) and, for each, either passes it explicitly (e.g. GH auth for push/PR, if it comes only from the shim) or records it as unneeded.
  - codex has no shim. gemini is not on PATH on Zettlab.
- A2: keep the existing `/^COMPANION_(AUTH_|PEER_|TOKEN)/i` line (`worker-invocation.ts:134`) and add the new patterns beside it, all `/i`.
  - Collateral: `TURSO_TEST_*` is stripped too, so integration tests a worker runs with `bun test` skip unless they are provisioned another way. Accepted; noted in the PR.
- A3: `agy-feed.ts:392-405` (`agy -p --dangerously-skip-permissions`, called from `routes/api.ts:468`) inherits the full env. Brought in scope: it uses the same scrub function (one line).
- A4: a third `dispatchTask` caller is missing from the map: `routes/api.ts:457-463` (deliverInject → `headless:worker:*`), which dispatches with no claim.
  - Rule: a claimless follow-up never clears or overwrites a stored `handoffClaim`.
  - Added to fan-in and tests; adapter gap → F6.
- A5: #309's bind rule (`worker-supervisor.ts:338`) treats a persisted `prLinkBound` as final. Revised:
  - Re-bind whenever a claim is presented and the record has no verified claim.
  - A record with `prLinkBound:true` and no claim counts as unbound.
  - Link and replay key on `verify(handoffClaim)`, never on `prLinkBound`.
- A6: `handoffClaim` must be in both the save whitelist (:151-152) and the load whitelist (:188-211), or claims are dropped at the first restart. Write the state file with mode 0o600.
- A7: `InternalTask` extends the snapshot type, so the claim could leak through spread. Guard test: no `hc1.` in the JSON of any supervisor result (dispatch/await/list/get/interrupt/setTaskModel) or in the `syncSession`/`onTaskTerminal` args.
- A8: new `LinkOutcome` `claim_refused:<reason>` (never the token). It surfaces through `workerReceipt` as "(not linked: …)". The `dispatch_task` result and log carry `claim: verified|refused:<reason>|absent`, so a peer that silently drops the claim is visible.
- A9: an older Mac peer drops `claim` (named-arg pick in `lib/worker-mcp.ts:192-203`), and a #309-only Mac still binds on `instr(description)`. Both hosts must ship this build together. Rolling back to #309 reopens the hole: roll back both PRs together, or neither.
- A10: the handoff id hash stays byte-identical when repo is absent; the repo segment is added only when present. Repo is lowercased once, before both the hash and the MAC.
  - Wording fix: `TASK_ID_RE`/`REPO_NAME_RE` allow `.`. The token stays unambiguous because kid is hex, turnId matches `^[\w:-]{1,64}$`, the mac is base64url, and the MAC payload is `\n`-delimited.
- A11: an invalid or absent repo on propose → no claim, not a 400.
  - `bin/propose` and `bin/worker` reject unknown flags with exit 2, so CLI and brain docs ship in one PR.
  - Update `docs/brain-api.md:80,102` and the stale comments in `worker-pr-link.ts:6-18` and the backfill script.
- A12: #309 tests that go red get rewritten, not deleted: `worker-pr-link.test.ts:165-181,196,204,209-217` and `worker-supervisor.test.ts:595-596,617-731`.
  - Run `bun install` first (the worktree has no node_modules).
  - `brain.test.ts:637` already fails on main (`no_lead_for_repo`, unrelated).
- A13: if the brain does not copy `claim` from the propose output into the relay, the dispatch binds false silently. `CLAUDE.md` says this in imperative form, and Verify 7(a) smoke-tests it.

**State decisions**
- **Signing keys.**
  - Location: `~/.claude-companion/handoff-claim.keys`, mode 0600, one base64url 32-byte key per line. Line 1 signs; every line verifies. `kid` = first 8 hex chars of sha256(key).
  - Loading: read per call by `lib/handoff-claim.ts`, never put into `process.env`.
  - Creation: generated on first mint if missing (pattern of `auth.ts:34-45`).
  - Rotation: prepend a new line and keep the old one while open handoff PRs need it. Deleting a line revokes it, and those PRs read `unknown`.
  - Read-deny: `leadSettings` (`sandbox.filesystem.denyRead` + `permissions.deny Read(...)`) and `readonly-claude.ts SECRET_PATHS`.
- **Claim token.** `hc1.<kid>.<turnId>.<b64url mac>`.
  - mac = HMAC-SHA256(key, `companion-handoff-claim/v1\n<taskId>\n<repo lowercased>\n<turnId>`).
  - Verify: exactly 4 `.` parts, look up the kid, recompute, equal-length check, then `timingSafeEqual`. Result is `{ok,turnId,kid}` or `{ok:false, reason: missing|malformed|unknown_key|bad_mac|no_keys}`. The token is never logged.
- **Who mints.** Only `addBrainHandoff` (`brain-handoff.ts:29`), and only when the stored origin `filed === "jeremie"` and the repo passes `REPO_NAME_RE`. `/hooks/brain/propose` is already pid-gated to the brain (`routes/brain.ts:93-104`).
  - The claim payload `{repo, turnId, kid}`, never the mac, is recorded in the existing `fileHandoff` ledger meta (`dispatch-tasks.ts:444`). No schema migration.
- **Worker binding.** `bindWorkerTask(exec, taskId, repo, claim)` returns true only if the claim verifies AND the row is `OWNABLE`. #309's `instr(description, repo)` check is dropped.
  - The supervisor persists `handoffClaim` on the record and never on the snapshot.
  - It re-binds whenever a claim is presented and the record has no verified claim (A5). A claimless dispatch, including the `routes/api.ts` inject path, never clears a stored claim (A4).
- **Link and replay** re-verify `handoffClaim` before the CAS, because the state file is untrusted. On refusal: `claim_refused:<reason>`, logged, and the PR is not linked.
- **Not consumed.** The claim only reaches the intended dispatcher; the first PR to link wins (the `dispatch_pr_url` CAS). See Needs Jeremie decision.
- **Pre-existing rows.** Stored `origin` is not rewritten. A row with no claim is never linked by the worker path, so its PR reads `unknown`.
  - In-flight handoffs park. Jeremie lifts them with "Merge <n>" (c5ae172) or re-files the handoff.
  - #309-era records (`prLinkBound:true`, no claim) never link or replay.
  - `--include-unbound` is removed.
- **Worker notes DB use.** Nothing in this repo has a worker write the notes DB. The only `tasks` write on a worker's behalf (the PR link) is server-side and checks the claim.
  - The claude-config hooks inside workers write telemetry, not `tasks`: `po-pivot-sync.sh:20`, `skill-watch.py:302,344`, `agent_route_guard.py:220`. They no-op without the env token. `inbox-session-start.sh:11` and `kb-scout.py:115` read the token file (F4).
  - So no new endpoint, and workers hold no server credential.
- **Env scrub.** One function, `scrubAgentEnv(base)` in `worker-invocation.ts`. It is used by `buildWorkerEnv` (→ `worker-supervisor.ts:381` → `spawn` :84, all families) and by `agy-feed.ts:392`.
  - Deleted (all `/i`): the existing `/^COMPANION_(AUTH_|PEER_|TOKEN)/`, plus `/^(TURSO|LIBSQL)_/`, `DATABASE_URL`, `/^COMPANION_.*(TOKEN|SECRET|KEY)/` (catches COMPANION_BODY_PEER_TOKEN and COMPANION_GCAL_TOKEN_FILE) and `BROKER_TOKEN`.
  - Set: `CLAUDE_NO_AGENT_ENV=1` (A1), plus explicit pass-through of any shim key a worker needs.
  - Kept: CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_*, OPENAI/GEMINI/GH auth.
  - Unchanged: `orchestrator-brain.ts:100` and `receipt-sonnet.ts:49` (tool-denied, `--strict-mcp-config`) and `brain-headless.ts:147` (F5).

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/propose` (handoff) | endpoint | req +`repo` (invalid/absent → no claim, never 400); resp +`claim` | `brain/bin/propose:50-62`, `routes/brain.ts:124-126`, `docs/brain-api.md:80,102` | additive |
| `bin/propose --handoff` | CLI | +`--repo` (old script exits 2 on it → ship with docs) | brain (`brain/CLAUDE.md:24,106`) | additive, same PR |
| `dispatch_task` MCP tool | rpc arg/result | arg +`claim`; result +`claim: verified\|refused:<r>\|absent` | `lib/worker-mcp.ts:11-30,192-205`, `brain/bin/worker:46-60`, peer `/api/mcp/workers` via `forwardToolCall` | additive; old peer drops it (A9) |
| `bin/worker dispatch` | CLI | +`--claim` | leads (`LEAD.md:11,13`), brain (`CLAUDE.md:39,108,117`) | additive, same PR |
| `supervisor.dispatchTask` | internal | +`claim?` | `lib/worker-mcp.ts:193`, `routes/api.ts:457-463` (claimless, map blind spot) | claimless keeps the stored claim |
| worker state file | file | +`handoffClaim` (save+load whitelists), mode 0600 | `worker-supervisor.ts:151,188-211`, `worker-pr-link.ts backfillWorkerPrLinks`, backfill script | old records = unbound |
| `LinkOutcome` / `workerReceipt` | internal + brain text | +`claim_refused:<reason>` → "(not linked: …)" | `wiring/worker-mcp.ts`, lead/brain receipts | additive |
| `SupervisedTaskSnapshot` | rpc result | unchanged; must never carry the claim | list/await/get/interrupt/setTaskModel, `syncSession`, `onTaskTerminal` | guarded (A7) |
| handoff task id | derived | +repo segment only when repo present | brain memory, relay `TASK <id>` | byte-identical without repo |
No WS frame or iOS change.

**Files: one owner each.** Stacked on #309 (`origin/dispatch/c5a05d6d…`). #309 owns `worker-pr-link.ts`, `worker-supervisor.ts`, `wiring/worker-mcp.ts`, the backfill script and their tests until it freezes; this PR takes them after that.
| file | owner | change | lines → cap |
|---|---|---|---|
| `server/lib/handoff-claim.ts` (+`.test.ts`) | builder | NEW: mintHandoffClaim, verifyHandoffClaim, handoffKeysPath() (reads $HOME per call, so tests use a temp home), type ClaimCheck | 0 → ~75 ✓ |
| `server/wiring/brain-handoff.ts` | builder | repo input, conditional hash segment, mint, resp `claim`, ledger payload | 51 → ~62 ✓ |
| `server/routes/brain.ts` | builder | `body.repo` (invalid → undefined) | 401 → 403 ✓ |
| `server/lib/dispatch-tasks.ts` | builder | `fileHandoff` optional claim meta | 555 → 557 ✓ |
| `server/lib/worker-pr-link.ts` | builder (after #309) | verify+OWNABLE bind; link/replay verify; `claim_refused`; drop `instr`/`includeUnbound`; comments :6-18 | 130 → ~142 ✓ |
| `server/lib/worker-supervisor.ts` | builder (after #309) | `claim` input; bind rule A5; whitelists A6; 0600 write; no claim in snapshot | 596 → over cap likely → split persistence into `lib/worker-task-store.ts` (NEW: workerStateFile, loadTaskRecords, saveTaskRecords, type PersistedTaskRecord (moved from the supervisor); one concern: the state file) |
| `server/wiring/worker-mcp.ts` | builder (after #309) | claim to bind/link; claim status in log | 93 → ~97 ✓ |
| `server/lib/worker-mcp.ts` | builder | schema + pass `claim`; result `claim` status | 268 → 272 ✓ |
| `server/lib/worker-invocation.ts` | builder | NEW export `scrubAgentEnv`; `buildWorkerEnv` uses it + `CLAUDE_NO_AGENT_ENV=1` | 193 → ~200 ✓ |
| `server/lib/agy-feed.ts` | builder | `env: scrubAgentEnv(process.env)` | 412 → 413 ✓ |
| `server/routes/api.ts` | builder | none (claimless call kept); test only | 584 ✓ |
| `server/wiring/brain-lead.ts` | builder | keys-file `denyRead` + `Read()` deny | 251 → 254 ✓ |
| `server/lib/readonly-claude.ts` | builder | +keys path in `SECRET_PATHS` | 113 ✓ |
| `scripts/backfill-worker-pr-links.ts` | builder (after #309) | drop `--include-unbound`, comment | 18 → 17 |
| `brain/bin/propose`, `brain/bin/worker` | builder | `--repo` / `--claim` | ✓ |
| `brain/CLAUDE.md`, `brain/LEAD.md`, `docs/brain-api.md` | builder | `--repo`; copy `claim` into the relay with `TASK <id>` (no claim = no link, in imperative form); `--claim` on dispatch | ✓ |
| tests: worker-pr-link, worker-supervisor (rewrite A12 ranges; covers the routes/api inject shape), worker-mcp, routes/brain, brain-lead, agy-feed (NEW: spawned env scrubbed) | builder | below | — |

**Fan-in paths to guard**
- The origin→trust readers stay untouched: `merge-gate.ts:119-125`, `brain-pr-park.ts:14`, claude-config `pr-shepherd.ts:2797-2804 loadTrust`, `pr-shepherd-park.ts:54`. Only who may write `dispatch_pr_url` changes.
- The 3 other taint reasons, untouched:
  - (a) least-trusted across every row linked to the PR (`leastTrusted`, merge-gate:120);
  - (b) client-origin markers in task text/description or label (`clientOriginOf/taintedRunOf`, `pr-shepherd-client.ts:43`);
  - (c) a tainted origin with sensitive paths or a truncated diff → DENY/park (`taintedSensitive`, merge-gate:122-125, `pr-shepherd.ts:1688`).
- `supervisor.dispatchTask` has three callers: `/hooks/brain/workers-mcp`, Bearer `/api/mcp/workers` (peer-forwarded), and `routes/api.ts:457` inject. Only a presented, verified claim may set `handoffClaim`; nothing clears it.
- `linkWorkerPr` has three callers: live "PR ready", `replayWorkerPrLinks` at startup, and the manual script. All verify the claim.
- `fileHandoff` is called only from `addBrainHandoff`, and minting happens only there.

**Risks**
- A same-uid agent can still read the notes DB token and the keys file from disk: codex bypasses its sandbox, and agy runs with `--dangerously-skip-permissions`. The env scrub plus the claim close the inherited and laundering paths, not the disk path. → F4.
- `CLAUDE_NO_AGENT_ENV=1` may drop a credential a worker needs (GH push/PR). → the builder enumerates the shim's key names, passes the needed ones explicitly, and the 7(a) smoke test catches a worker that cannot open a PR.
- `TURSO_TEST_*` is stripped, so workers skip integration tests (A2). → noted in the PR, follow-up if wanted.
- Mixed-version hosts or a rollback to #309 reopen the hole on the Mac (A9). → both hosts ship together; roll back both PRs together, or neither.
- A brain that forgets to copy the claim → the dispatch silently binds false (A13). → `claim: absent` in the dispatch result, a receipt note, and the docs.
- A compromised brain is the trust root and is not defended against. Claims sit in transcripts and the 0600 state file, scoped to one id+repo.
- Relay DONE (claude-config) still links handoff rows without a claim. → F3.
- kb: no third-party externals in touched modules, so 0 queries were run.

**Verify** (tests first; `bun install` first; real tls-test notes DB via the existing test util)
1. `handoff-claim.test.ts` → round trip; changed taskId/repo/turnId → `bad_mac`; wrong part count → `malformed`; rotated line 2 verifies; removed line → `unknown_key`; unequal length does not throw; keys file 0600.
2. `worker-pr-link.test.ts` laundering → handoffs A and B (same repo, jeremie, OWNABLE). Dispatching B with A's claim, with no claim, or with A's claim under another repo → bind false; B's `dispatch_pr_url` stays NULL. A valid claim → true. Forged record (`prLinkBound:true`, no/bad claim) → link `claim_refused`, row untouched. Replay skips claimless records. Rewrite the A12 ranges.
3. `worker-supervisor.test.ts`:
   - The `spawnWorker` mock captures `opts.env` for claude, codex and gemini, with seeded TURSO_AUTH_TOKEN, TURSO_DATABASE_URL, TURSO_TEST_AUTH_TOKEN, LIBSQL_AUTH_TOKEN, DATABASE_URL, COMPANION_BODY_PEER_TOKEN, BROKER_TOKEN. All are absent; `CLAUDE_NO_AGENT_ENV=1`; PATH/HOME/CLAUDE_CODE_OAUTH_TOKEN kept.
   - No `hc1.` in any result or callback (A7).
   - A claimless re-dispatch keeps the stored claim; re-bind on a later valid claim (A5); claim survives a restart (A6); state file 0600.
4. `routes/brain.test.ts` → handoff with repo on an open Jeremie turn → `claim` verifies; closed turn or invalid/absent repo → 200 with no `claim`; no-repo id byte-identical to the old hash; replay → same claim.
5. `worker-mcp.test.ts` → `claim` reaches `dispatchTask`, is forwarded to the peer, and the result shows its status. `routes/api` inject → dispatch without a claim keeps the stored claim. agy spawn env scrubbed.
6. `bun test` (full; `brain.test.ts:637` fails on main already), `bunx tsc -p tsconfig.server.json`, `bun run ~/.claude/tools/archmap/cli.ts . --lint` → clean; regenerate the map.
7. Manual pass by Jeremie on Zettlab with both hosts upgraded:
   - (a) Ask the brain for a handoff on claude-companion. The propose output shows `claim`, and the brain relays it. The worker dispatch result says `claim: verified`. The worker opens its PR (GH auth works without the shim). The log shows `pr link …: linked`, and the shepherd does not park it as tainted.
   - (b) From a lead, dispatch another open handoff id without `--claim` → `claim: absent`, the receipt says "(not linked: …)", and the PR parks as unknown.
   - (c) `tr '\0' '\n' </proc/<pid of the real claude binary, not the shim>/environ | grep -c '^TURSO_'` → 0. Same for a codex worker.
   - (d) `ls -l` on the keys file and the state file → 0600.
   Not shipped until this pass is clean.

**Out of scope:** F1-F6, the brain's own env, the `tasks` schema, and the iOS app.

**Decisions (Jeremie, 2026-11-12):** 1 stacked on #309, then (same day) retargeted: #311 carries #309 to main as one PR, #309 closed as superseded · 2 Mac reads unknown until the key file is copied · 3 codex/agy disk reads out of scope, named as residual · 4 no single-use · 5 the 3 taint reasons untouched · 6 key auto-generated on first mint (0600) · 7 integration tests skipped in workers accepted · 8 claim scope id+repo+turn.
**Build notes:** the claude shim (`~/.bun/bin/claude` via `tls-agent-env`) exports KB_TRAINER_INGEST_TOKEN, KB_TRAINER_TOKEN, TELEGRAM_BOT_TOKEN, TURSO_AUTH_TOKEN, TURSO_DATABASE_URL (names only); no GH auth, so `CLAUDE_NO_AGENT_ENV=1` drops nothing a worker needs. `worker-supervisor.ts` went to 609 lines → state-file read/write split into `lib/worker-task-store.ts`. `routes/api.ts` unchanged (its claimless re-dispatch is covered in `worker-supervisor.test.ts`). Claim status in the dispatch result is `verified|refused|pending|absent`; the refusal reason is in the server log only. A live lead's settings get the key-file Read deny in place (not a respawn).

**Fix round 1 (#311 review, Codex HIGH):** the stored claim carried over to ANY redispatch, so after a claimed task failed, anyone could redispatch the id with their own prompt and no claim, and still link as jeremie. Now it carries over only to a continuation of the same worker's completed turn (status completed, session started, same family): never after failed/interrupted or a reset. A supplied claim is always verified itself; a refused one answers `claim_refused:<reason>` (bindTask now returns true | reason | null) and never falls back to the stored claim. Codex's second HIGH (same-uid disk reads of the key file, codex/agy unsandboxed) = F4, accepted residual.

**Merge of main (cc900b7 `syncWorkerTaskToTurso`, #312 resolver), 2026-11-12:** main's new worker→notes DB sync wrote `dispatch_pr_url` for any dispatch-id worker with no claim (the laundering path again) and set `dispatch_status`/`dispatch_owner` at dispatch, which made the row non-OWNABLE so the claim-checked link could never land. Kept main's status sync, but only for a claim-bound task (the supervisor now tells `syncSession`/`onTaskTerminal` `linkBound`), without the `dispatch_pr_url` writes; OWNABLE also accepts the bound worker's own `companion:worker:%` owner. Process-group helpers moved to `lib/worker-pid.ts` (supervisor 605 > 600 after the merge).

**Fix round 2 (#311 review on d4359e6, both reviewers P1 at worker-supervisor.ts:316-320):** a claimless redispatch after a completed turn still inherited the stored claim, and anyone holding the task id (list_tasks shows it: a lead, a bearer peer, a phone inject) could link an unrelated PR as Jeremie's work. Inheritance is removed: every dispatch must present the claim; the exact claim a bound task holds keeps it bound without re-asking the row. The supervisor starts no turns on its own; its internal paths (state reload after restart, startup link replay) use the stored claim, which a dispatch never inherits. Docs: every `bin/worker dispatch` passes `--claim`.

**Fix round 3 (#311 review on 6a819f7, both reviewers P1 at worker-supervisor.ts:313-324):** a claimless or wrong-claim dispatch of an already bound task still resumed its worktree, session and dispatch/<id> branch and could push onto the PR already linked as Jeremie's. Now a bound task (prLinkBound true + stored claim) refuses any dispatch whose claim isn't the stored one: 409 claim_required, before ensureWorktree, record untouched. Jeremie's phone inject (routes/api.ts deliverInject) passes `inheritClaim: true`, server-only (lib/worker-mcp.ts builds dispatch input field by field, so a tool call can't set it), and resumes with the stored claim. F2 (sandbox-header lead auth) and F4 (same-uid key reads) stay accepted residuals.

**Needs Jeremie decision** (answered above)
1. Sequencing: stack on #309 and merge back-to-back (recommended), or fold into #309. Never merge #309 alone. Deploy to both hosts together; roll back both PRs together, or neither.
2. Copy the keys file to the Mac (so Mac-hosted worker PRs can link), or accept unknown for them.
3. Disk residual (F4): a scoped notes DB token without `tasks` write, vs a separate uid, vs bwrap for codex/agy. Pick one.
4. Single-use claims (a cross-host check on the row): default no.
5. Confirm the "3 other taint reasons" are (a)-(c).
6. Auto-generate the key on first mint (default) vs provision by hand.
7. Workers losing `TURSO_TEST_*` and skipping integration tests: accept, or provision a test-only token some other way.

### Change Plan — typing-target-validity (2026-11-09)
**Request:** TASK 7ea7fd77089d3166876a2e91b684155a. Reapply the shared typing-path hardening from `a9ed1b90` after #261 and cancel a pending pick invalidated by a group move. Security-sensitive; human merge only.
**Approval:** Brain GO with binding conditions: optional guards preserve main behavior when omitted; no HTTP shape/default-send/iOS changes, dependency changes, extra modules or worktree files. Exactly three test files below. This supersedes the draft's automatic identity snapshot/empty-SID refusal for ordinary sends.
**Baseline:** #261 merged at `9229554`; this task branch starts there. Source patch reapplied using `git diff HEAD a9ed1b90` for the six implementation files; the source delivery test restored verbatim before additions. Eighteen pick-route cases already landed; the missing three tty-reuse cases restore the referenced 21.
**Done when:** an opted-in delivery revalidates after locks before each external write; pending A moved into B's group cannot type after B; omitted callbacks retain existing send behavior; tests/maps pass; one human-merge PR has a CLEAN drift review.

**Target shape & drift**
- tmux's server-scoped pane ID maps to `(socket, pane)` key-gate identity; the agent SID is a separate binding (reference: https://man.openbsd.org/tmux.1#send-keys).
- Routes own claims, wiring passes bindings, delivery libraries guard side effects. Existing checks were before asynchronous preflight and locks.
- Move validation to write boundaries using the source optional callback; retain store/gate/watch ownership. The AppleScript focus lock remains global, with a tty gate inside it only for guarded sends.

**State decisions**
- No new persistent state. Existing `currentPick(id, token)` plus original group key determines live claim validity; PATCH already clears moved claims atomically.
- `injectConfirmed` keeps an observed validity failure sticky through fallback/retry and drops its phone-origin/watch state normally. Never recheck after successful submission: `/clear` may change the SID.
- `deliverInject` accepts optional `boundSid` and `canDeliver`; omitted arguments leave ordinary phone/brain/spawn delivery unchanged. A supplied binding checks its exact session key before writes.
- Canvas pick routes explicitly pass claim validity. Wiring records only invalidation observed during delivery and translates that refusal to existing stored-only `200 delivered:false`; session mismatch stays `409 target_changed`.
- `canvasSend(edge, canDeliver?)` forwards the stored SID only when opted in. The existing edge route supplies no callback and preserves main behavior, including its initial binding check.
- Guarded herdr calls receive the gate's abort signal. Guarded AppleScript separates Terminal text/Enter, kills osascript on abort, and holds the outer focus lock until process cleanup finishes. Unguarded script paths remain unchanged.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `deliverInject` | export | optional binding/validity; source `409 target_changed` for opted-in calls | `routes/api.ts` phone/spawn seed; boot registration to `wiring/brain.ts` and `wiring/canvas.ts` | additive; omitted arguments unchanged |
| `injectConfirmed`, `InjectOutcome` | export | source optional sticky callback/refusal; guarded Enter retries | `routes/api.ts`, `ws.ts` | additive; WS call unchanged |
| `injectText`, `InjectOpts` | export | source optional callback; guarded tty gate and abortable AppleScript | `lib/submit-confirm.ts` | additive; unguarded behavior unchanged |
| `deliverViaTmux`, sender exports | export/move | source extraction; check before literal and Enter | `keyboard-inject.ts`; old reexports used by `submit-confirm.ts`, `inject-verified.ts` | old import paths preserved |
| `deliverViaHerdr` | export | optional callback; guarded signal forwarding at each write | `keyboard-inject.ts`, `submit-confirm.ts` | additive |
| `canvasPickNotify`, `CanvasRouteDeps.pickNotify`, `setCanvasDeliver` | callback | optional claim validity through route/wiring/delivery | `routes/canvas.ts`, `wiring/canvas.ts`, boot registration | existing HTTP shape; invalidated claims stored-only |
| `canvasSend` | export | optional opt-in callback/binding propagation | `routes/canvas.ts` via boot registration | existing edge endpoint defaults unchanged |
| HTTP endpoints / `canvas` frames | wire | none | existing clients, iOS | unchanged |

**Files — one owner each**
| file | owner | change | map lines now → after |
|---|---|---|---|
| `server/lib/herdr-inject.ts` | root | restore source guards; guarded abort propagation | 83 → 90 |
| `server/lib/keyboard-inject.ts` | root | source extraction/guards; guarded AppleScript stages/cancellation | 600 → 572 |
| `server/lib/tmux-inject.ts` | root | NEW from source: `TMUX_PANE_RE`, `TmuxResult`, `TmuxSender`, `tmuxSendKeys`, `deliverViaTmux` | 0 → 77 |
| `server/lib/submit-confirm.ts` | root | source sticky refusal and guarded retries | 473 → 484 |
| `server/routes/api.ts` | root | optional guard propagation and source refusal mapping | 599 → 600 |
| `server/routes/canvas.ts` | root | supply current-token/group callback | 203 → 207 |
| `server/wiring/canvas.ts` | root | optional binding/claim propagation; stored-only cancellation | 193 → 200 |
| `server/routes/canvas-pick-delivery.test.ts` | root | restore 3 source cases; group move; default/guarded send and edge tests | test |
| `server/lib/keyboard-inject.test.ts` | root | tmux/herdr between-write guards; herdr/AppleScript abort and fallback tests | test |
| `server/lib/submit-confirm.test.ts` | root | guarded tmux/herdr retries; sticky refusal and watch cleanup | test |
| `STATE.md` | root | approved plan and evidence | docs |
| `architecture.json`, `architecture.md`, `architecture.refs.json` | root | vendored generator output; refs only if changed | generated |

**Fan-in / analyst findings**
- All seven contract analyses reconciled. Same-module/callback consumers include API spawn seed, brain's registered deliver function, and both canvas operations; boot wiring already matches source, so no `companion-server.ts` edit.
- Preserve text+Enter in one tmux turn, socket qualification, Escape settling, deadlines, confirmation ownership and sticky refusal despite a later hook.
- Existing canvas tokens already invalidate on PATCH/sibling pick, and settlement is token-CAS. No store edit or new queue.
- Map blind spots: dynamic canvas endpoints are absent; `deliverInject` is attributed to `/api/feed`; callback fan-in is incomplete. Source-call review supplements the map; adapter repair is outside this task.
- No external npm packages in touched-module metadata, so no package-specific KB queries apply.

**Risks**
- External terminals (Terminal/iTerm) cannot atomically compare Companion's SID and execute a write. This closes application wait races only; tmux/herdr likewise expose no atomic Companion-identity compare-and-send.
- Default sends, direct WS input, raw keys, picker/mirror paths and `inject-verified` do not gain automatic guards. An edge's deletion/repointing while its original agent remains alive is a separate cancellation policy.
- Linux process-spy tests do not execute AppleScript. The running-build pass across tmux, herdr, Terminal/iTerm and iOS is Jeremie's before merge; no deployment/automatic merge.

**Verify**
1. Main baseline: `bun test --isolate server` → 3186 pass, 2 skip, 0 fail. `bun install` with a writable `/tmp` cache succeeded; package/lock files unchanged.
2. Failing-first evidence before implementation: source tty reuse 3 fail; A-pause/PATCH-group/B-pick 2 fail; guarded shared/edge sends 2 fail (unguarded defaults 2 pass); tmux/herdr between-write guards 4 fail; retries 2 fail; herdr/AppleScript abort/lock/fallback 8 fail. Then source diff reapplied; original 3 cases green.
3. Exact overtaking case pauses A inside preflight after `pickNotify` begins, lets B deliver, releases A, asserts only B typed and A stored-only, then retries A. Real key-lock wait also covered. One fixture double-read of a Response body was corrected with `clone()`; assertions retained.
4. Targeted typing/canvas suite → 135 pass, 0 fail. `bun --bun run typecheck` and `bun --bun run lint` pass; Bun runtime avoids this host's unusable snap Node wrapper.
5. Vendored map regeneration and CI `--check --lint --baseline` pass. Full CI command `bun test --isolate` → 3226 pass, 2 skip, 0 fail (3209 server passes; missing sibling iOS fixtures skipped). Diff/security inspection and existing ast-grep security rules pass: no changed bearer/secret handling, shell interpolation, HTTP payload shape or default send behavior. PR drift review pending; its verdict will be linked in the PR.
6. PR body carries this plan, TASK marker, security-sensitive shared typing notice, human merge only, source provenance and explicit limits. Push only `dispatch/7ea7fd77089d3166876a2e91b684155a`, no force; one PR via `gh`.
7. Jeremie before merge: verify ordinary sends/picks on tmux/herdr/Terminal/iTerm, no stale text after tty reuse or pending group move, and iOS refusal handling without unintended retries. Pending human verification; not shipped.

**Out of scope:** default-send behavior changes, new endpoints/HTTP shapes/iOS contract changes, additional modules/tests, schema/UI/dependency changes, adapter repair, unrelated failures, deployment and automatic merge. Any such need stops with `BRAIN: asking`.

### Change Plan — brain-pr-update-branch (2026-11-04)
**Request:** (proposal 32ee1636) Dispatch workers cannot create merge commits, so a dispatch PR with stale CI stays stuck until a human updates it. Add `bin/pr-update-branch`, modeled on `bin/pr-merge` and `bin/pr-close`.
**Contracts touched**
| contract | kind | change | consumers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/pr-update-branch` | hook endpoint | new | brain/bin/pr-update-branch | additive |
| `BrainRouteDeps.prUpdate` | export | new optional | routes/brain.test.ts | additive |
| `agent_activity` action `brain:pr-update-branch` | row | new | digest readers | additive |
| brain permissions | settings | allow `bin/pr-update-branch` (added by hand on Zettlab, not in this PR) | the brain session | additive |
**Files** (one owner): `server/wiring/brain-pr-update-branch.ts` (new; no module state) · `server/wiring/brain-pr-update-branch.test.ts` (new) · `server/routes/brain.ts` · `server/routes/brain.test.ts` · `server/lib/request-gate.test.ts` · `brain/bin/pr-update-branch` (new) · `brain/.claude/settings.json` (by hand, see the permissions row) · `brain/CLAUDE.md` · `docs/brain-api.md` · `STATE.md` · `architecture.*`
**Verify:** each refusal and the happy path in brain-pr-update-branch.test.ts (gh faked, sqlite notes DB); route auth/input in brain.test.ts; tsc; archmap --check --lint; full `bun test --isolate`.
**Review amendment (2026-11-09, PR #263):** extract `parked` and `retiredPark` into `server/wiring/brain-pr-park.ts`, shared with `brain-pr-merge.ts` (merge policy unchanged; `retiredPark` remains re-exported). Updating refuses with 403 `client_origin` for a linked client task or advisory label, 403 `parked` for a live shepherd park/hold, and 503 `turso_unreachable` on either lookup failure. Six regressions fail against the old gate with 200; the failed-update/concurrent-push regression fails against `c042947` with 200 and passes with the existing `12a9927` fix (502 `update_failed`). Added `gh_bad_json` to the API table. **Human merge required:** this PR edits `brain/CLAUDE.md`.

### Change Plan — auto-deploy (2026-10-31)
**Request:** (task t-auto-deploy-1, relayed by brain-72) No hand pull + restart after a merge. On the brain host, claude-companion and claude-config follow origin/main. `bin/deploy` deploys now, with the same auth as pr-merge.
**State decisions**
- **Trigger:** a poll, not a webhook. Every 60 s, `git fetch` origin main for the two fixed checkouts, inside the companion that already runs there. Nothing new is exposed and no secret is needed.
- **Debounce:** a head must stay put for `QUIET_MS` (2 min) before it deploys. A refused head is retried only when origin/main moves. One deploy per repo at a time.
- **claude-companion:** `merge --ff-only`, then `bun install --frozen-lockfile` when the lockfile changed, then `systemctl --user restart --no-block`. The row and event are written before the restart; a marker file lets the next boot confirm the head.
- **claude-config:** deploys through the existing `claude-config-sync.service`. That unit is the ff-only pull with the memory/skills reset-and-restore. It is **not** a second puller and **not** stash/pop. A stash pop on a file upstream changed conflicts, which is the thing that unit was built to avoid. The poll confirms when the head lands, or reports the sync flags after 10 min.
- **Runs where:** `brainEnabled()` (Zettlab) and on Linux only. No new flag.
**Contracts touched**
| contract | kind | change | consumers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/deploy` | hook endpoint | new | brain/bin/deploy | additive |
| `BrainRouteDeps.deploy` | export | new optional | routes/brain.test.ts | additive |
| `agent_activity` action `deploy` | row | new | brain thread / digest readers | additive |
| brain permissions | settings | allow `bin/deploy` | the brain session | additive |
**Files** (one owner): `server/wiring/auto-deploy.ts` (new; module state: the `live` deployer, per-repo poll state inside it) · `server/wiring/auto-deploy.test.ts` (new) · `server/routes/brain.ts` · `server/routes/brain.test.ts` · `server/companion-server.ts` (start with the brain) · `brain/bin/deploy` (new) · `brain/.claude/settings.json` · `brain/CLAUDE.md` · `docs/brain-api.md` · `STATE.md` · `architecture.*`
**Verify:** auto-deploy.test.ts (real git, faked systemctl/bun): allowlist, ff-only guard, not-on-main, dirty tree kept / overlap refused, lockfile install, claude-config via the sync unit and its confirmation, debounce, no retry of a refused head. Route auth and input in brain.test.ts. tsc; archmap --check --lint; full `bun test --isolate`.

### Change Plan — pr-merge-retire-mfa (2026-10-31)
**Request:** (task t-pr-merge-loosen-1, relayed by brain-72: Jeremie "retire mfa pr task") Retire bin/pr-merge's human-review gate: a green, twice-approved `dispatch/*` PR merges whatever its money, path or origin.
**State decisions**
- `needs_human` becomes `parked` (403). It keeps only the not-MFA signals: a do-not-merge/dnm/wip label; a live `pr:hold`; a live `pr:needs-human` whose reason is not the shepherd's human-review park (`client-origin PR` / `tainted (` / `touches … — needs your review`, the prefixes the cascade's `classifyPark` already routes on). Conflict, fix budget, no-CI, stale and reasonless parks still refuse: the allowlist is the retired prefixes, so an unknown park refuses.
- Removed: the path regex and file-list completeness, title/body words, MFA/billing/security labels, task-origin trust and "no task linked". Tasks are still looked up by `dispatch_pr_url` for the park rows and the digest row.
- Unchanged: branch, green, approved, cap, `--match-head-commit`, MERGED read-back, activity row, event, digest. The shepherd itself still parks client/tainted PRs (claude-config, not touched here); the brain can now merge them through this gate.
**Contracts touched**
| contract | kind | change | consumers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/pr-merge` 403 body | hook endpoint | `needs_human` → `parked` | brain/bin/pr-merge (pass-through), brain/CLAUDE.md, docs/brain-api.md | rename; the brain reads `error` from its CLAUDE.md, updated here |
**Files** (one owner): `server/wiring/brain-pr-merge.ts` (module state: `HOLD_LABEL`, `RETIRED_PARK` regexes; `files`/`changedFiles`/`body` dropped from the gh read) · `server/wiring/brain-pr-merge.test.ts` · `brain/bin/pr-merge` (usage text) · `brain/CLAUDE.md` · `docs/brain-api.md` · `STATE.md`
**Verify:** brain-pr-merge.test.ts: money/schema/MFA/web/client/unset-origin/no-task and the three retired parks now merge; conflict/budget/reasonless park, hold, do-not-merge/wip label, not_green, not_approved (incl. Codex skipped), non-dispatch branch and the cap still refuse. tsc; archmap --check --lint; full `bun test --isolate`.

### Change Plan — brain-pr-merge (2026-10-30)
**Request:** (task t-pr-merge-1) The brain stops asking Jeremie to hand-merge routine agent PRs. Add `bin/pr-merge`, modeled on `bin/pr-close`: the server re-checks every condition on GitHub and the notes DB and refuses on any doubt. It is the only merge path; raw `gh pr merge` is denied in the brain's settings.
**State decisions**
- **Gate order:** open/draft → `dispatch/*` → needs_human → not_green → not_approved → merge_cap. needs_human comes before green/approved, so the brain never waits on a PR it may never merge.
- **Trust comes from the notes DB, not the PR:** tasks are linked by `dispatch_pr_url`, never by the guessable branch; every linked task's origin must be jeremie/system; review comments count only from the PR's author (the shepherd's `trustedComments` rule).
- **Path list:** local and a superset of the shepherd's `SENSITIVE_RE`, plus money, MFA and the brain's own authority (`brain/`, this gate). It is not imported from claude-config: an import failure would have to fail closed anyway, and a false hit only costs a hand-merge.
- **TOCTOU:** `--match-head-commit <checked sha>`; the state is read back as MERGED before anything is recorded.
**Contracts touched**
| contract | kind | change | consumers | compat |
|---|---|---|---|---|
| `POST /hooks/brain/pr-merge` | hook endpoint | new | brain/bin/pr-merge | additive |
| `BrainRouteDeps.prMerge` | export | new optional | routes/brain.test.ts | additive |
| `agent_activity` action `brain:pr-merge` | row | new | claude-config tools/machine-digest.ts (#174) | additive |
| brain `permissions` | settings | allow `bin/pr-merge`, deny `gh pr merge` | the brain session | tighter |
**Files** (one owner): `server/wiring/brain-pr-merge.ts` (new; exports only `mergeAgentPr`, `PR_MERGE_ACTION`, `MERGE_CAP`; module state: the constant `TRUSTED_ORIGINS` set and the path/word/label regexes, no mutable state) · `server/wiring/brain-pr-merge.test.ts` (new) · `server/routes/brain.ts` (route, sharing pr-close's input checks) · `server/routes/brain.test.ts` · `brain/bin/pr-merge` (new) · `brain/CLAUDE.md` · `brain/.claude/settings.json` · `docs/brain-api.md` · `STATE.md` · `architecture.*` (regenerated)
**Verify:** each refusal and the happy path in brain-pr-merge.test.ts (gh faked, sqlite notes DB); route auth/input in brain.test.ts; tsc; archmap --check --lint; full `bun test --isolate`.

### Change Plan — canvas-note-media (2026-10-30)
**Request:** PRJ-FL49 Phase 2 (task 43a692fd). A canvas-linked note's attached media becomes multimodal context: images become image blocks, voice memos become transcript text blocks. Hard per-note cap on image count and total bytes. Reuse the media, sent-files and voice stores. Server only.
**Done when:** `noteContextBlocks` tests pass (one image → one image block; audio → one transcript block; over the cap → extras dropped + `omitted` count + note block; no attachments → `[{text: body}]`). `GET /api/canvas/linked-notes/<ref>?…&content=1` returns `content` + `omitted`. `bunx tsc -p tsconfig.server.json --noEmit` is clean.

**Target shape & drift**
- Reference (leader = MCP spec 2025-06-18 + Anthropic Messages content blocks). Mapping: reference edge → MCP resource the agent reads on demand; attachment → `ImageContent{data,mimeType}` / `TextContent`; per-note cap → client context budget. Canvas follows this: content is resolved at read time from its owner and never copied at link time. Delivery goes through a tool result, never through a prompt-time text hook.
- Drift: (a) notes have no attachment schema, so an attachment is a link in the text (accepted, see Risks); (b) agents have no channel for image blocks. The hook is text-only, and agents hold no bearer (Phase 1 decision, STATE.md "Drop the GET routes").
- This change: resolver + bearer route only. **Follow-up (to file, agent:builder):** an MCP tool `canvas_note(ref)` in the companion mod. It calls the `content=1` route with the mod's own bearer and returns the blocks as MCP image/text content. That is the only path that gives the agent (and the brain) real image blocks without leaking a token. Rejected in this PR: a hook hint "open ~/.claude-companion/media/<id>.jpg with Read". It changes the Phase 1 text for every note, can't see notes DB bodies without a notes DB call on the hook path, and needs a Read permission rule for that directory.

**State decisions**
- No new state. Images: the media store (`mediaPath(id)`). Sent-file images are re-encoded through `storeImageFile` into the media store (it dedups by path+size+mtime). Transcripts: Notes DB `inbox_entries.raw_text`, overridden by `voice_memo_transcripts` (companion.db). Nothing persisted, nothing broadcast.

**Contracts touched**
| contract | kind | change | consumers | compat |
|---|---|---|---|---|
| `GET /api/canvas/linked-notes/<ref>` | endpoint | `&content=1` → +`content: ContentBlock[]`, +`omitted` | none in map (Mac/brain tooling, follow-up MCP tool) | additive, opt-in |
| `GET /api/canvas/linked-notes` (list) | endpoint | unchanged, never base64 | — | — |
| UserPromptSubmit `referenceContext` | hook text | unchanged | routes/hooks.ts | — |

**Files — one owner each**
| file | owner | change | lines |
|---|---|---|---|
| `server/lib/note-media.ts` | builder | NEW: `ContentBlock`, `NOTE_MEDIA_MAX_IMAGES`, `NOTE_MEDIA_MAX_BYTES`, `noteContextBlocks` (draft already in the worktree, untracked; fix it per decisions below) | 0 → ~110 ✓ |
| `server/lib/note-media.test.ts` | builder | NEW: the 4 acceptance cases + device-transcript-wins + empty body | ~120 ✓ |
| `server/lib/voice-memo.ts` | builder | `export` on `deviceTranscript` (widening only) | 468 → 468 ✓ |
| `server/routes/canvas.ts` | builder | single-note branch: `content=1` → `noteContextBlocks(notes[0], deps.query)`; imports it directly (no new dep, no companion-server.ts edit) | 144 → ~150 ✓ |
| `server/routes/canvas.test.ts` | builder | amendment (drift check): +3 assertions in the linked-notes test — no `content` without the flag, `content=1` on a plain sticky → one text block | — |
`lib/canvas.ts` (414) is untouched. Only its `ReferencedNote` type is imported.

**Decisions on the builder's draft**
- Transcript query: `SELECT id, raw_text FROM inbox_entries WHERE audio_filename = ? AND type_hint = ? ORDER BY id DESC LIMIT 1`. Then `deviceTranscript(id) ?? transcriptOf(raw_text)`, so the device transcript wins (the draft's ponytail that skips it is dropped; the request asks for it). If no transcript: skip with a `ponytail:` comment.
- Empty or missing body → no text block. The Messages API rejects empty text blocks. A non-empty body with no links → exactly `[{type:"text", text: body}]`.
- `storeImageFile` returning `"busy"` counts as **omitted** (the image exists, we couldn't fit it now). A dangling or unreadable link is skipped silently.
- Caps: 4 images, 4 MB counted on base64 length + transcript chars (= the payload). The draft's order is kept: count check before encoding, byte check after. The omitted note is the last text block.
- Links are parsed from `note.body`, which `readReferences` clips at 32k. A link past the clip point is not seen (`ponytail:` comment).
- HEIC sent-files: sharp prebuilt may not decode them, so `storeImageFile` returns null and the file is skipped. Keep the extension, no fallback.

**Fan-in paths to guard**
- `storeImageFile()` is also reached from lib/transcript.ts and transcript-artifacts.ts. It shares the 2-slot encode queue, so the route must never loop over the list route (single note only, ≤4 encodes).
- `deviceTranscript()` lazily opens companion.db (shared). Read only, wrapped in try like `withDeviceTranscript`.

**Risks**
- kb offline — no external gotchas checked
- Attachments are links, not a schema. A note referencing someone else's `/api/media/<id>` link pulls that image. Acceptable: it is in the same store and bearer-gated. If the dashboard gains `notes.attachments`, switch the parser to it.
- Prompt injection through image/transcript content → transcripts are quoted «…», and the follow-up MCP tool keeps the Phase 1 "data, not instructions" header as its first text block.
- Notes DB down → the route throws. Same behavior as Phase 1's `readReferences` (no new handling).

**Verify**
1. `cd server && bun test lib/note-media.test.ts` → uses real sharp on a generated PNG, real `inbox_entries` + `voice_memo_transcripts` in sqlite, and `COMPANION_MEDIA_DIR`/`COMPANION_SENT_FILES_DIR`/`COMPANION_DB_PATH` temp dirs. All 6 cases pass.
2. `bun test lib/canvas-refs.test.ts routes/user-prompt-canvas.test.ts` → Phase 1 unchanged, green.
3. `bunx tsc -p tsconfig.server.json --noEmit` → 0 errors. `bun run ~/.claude/tools/archmap/cli.ts . --lint` → clean.
4. Manual (Jeremie): link a note with one `/api/media/<id>` image + a voice-memo audio link to an agent node. `curl -H "Authorization: Bearer …" '<host>/api/canvas/linked-notes/<ref>?session=<key>&content=1' | jq '.content[].type, .omitted'` → `"text","image","text"`, `0`. With 6 images → 4 `image` + a last text "2 attachments omitted…", `omitted: 2`. A plain note → one `text`. The agent itself sees nothing new until the MCP follow-up ships; say so in the PR.

**Out of scope:** the MCP tool, the hook text, iOS/Mac UI, a notes attachment schema, PDF/video, transcribing sent-file audio.

### Change Plan — tmux-pane-mirror (2026-10-30)
**Request:** let `/api/pane-mirror` mirror tmux panes as well as herdr panes, so every Claude session has a terminal view on iOS (the builder chat view is being retired).
**Done when:**
- A Claude session with a `tmuxPane` (default server, `tmux -L cc`, tmux inside herdr) upgrades on `/api/pane-mirror` and gets the same frames a herdr pane gets: `size` → `focus` → binary repaints. Phone keystrokes land in the pane byte for byte.
- The herdr path does not change: same target, same Map key, same sizer, and every existing herdr test passes untouched.
- An iOS build opens the Terminal for tmux sessions. A session with no pane still gets 409.

**Target shape & drift**
- Leader: iTerm2's tmux integration (`tmux -CC`). It reads the screen with `capture-pane -p -e`, then follows the `%output` stream, and types with hex `send-keys`. Mapping to ours: their `%output` stream → our 50 ms `capture-pane -e -p` poll (v1). Their hex send → our `send-keys -H`. Their per-client `refresh-client -C` → nothing (no tmux sizer, see State).
- Reference shape: one source-agnostic mirror (`lib/pane-mirror.ts`) and one adapter per backend, both in `wiring/`. The pane address comes only from the server's session record, never from the phone. Every byte typed into a pane, whoever sends it, goes through the per-pane key gate. The server decides what can be mirrored, and the client only asks.
- Deviations today: (a) the gate only knows herdr (`herdrPaneOf`). (b) iOS `canMirror` repeats the server's herdr-only rule on its side. (c) herdr mirror keystrokes skip the key gate (`herdrSocketSource.send` calls `herdrSocketCall` directly), so they can interleave with injects and dialog keys. (d) `PaneMirror` records a phone's asked-for size as `held` even when there is no sizer, so the `size` frame reports the phone's cols, not the pane's.
- This change moves toward: (a) tmux adapter. (b) server and client rules become the same predicate ("has a pane"), see State. (c) for tmux: its keystrokes go through the gate. (d) fixed, because the tmux path is the first sizer-less one.
- Leaves for follow-up (to file, `agent:builder`): (c) for herdr, i.e. `herdrGatedText` on the mirror's send. Not done here because it changes herdr behaviour. Also: a tmux control-mode source (`%output` instead of polling), once spawn load shows up.
- Rejected: reusing `/api/terminal` (`tmux attach -t <pane>`, which STATE.md's "Revisit if" points to). An attach is a whole-session client: it resizes the Mac's window to the phone's size (the 11-column incident in `tmux-pane.ts`, 2026-10-08), draws the status bar and every pane, and flips `session_attached`.

**State decisions**
- `mirrors` Map stays in `wiring/pane-mirror.ts`. Its key is `mirrorKey(target)`: the bare herdr id, as today, or `tmux|`+`paneKey(pane, socket)`. A herdr id matches `HERDR_PANE_RE`, so it can never start with `tmux|`. Mutated only by `mirrorOpen`/`mirrorClose`. Persistence: none.
- Size: tmux gets no `PaneSizer` in v1. `resize-pane` moves the Mac's own layout, has no hold or release, and does nothing in a one-pane window. The renderer's frame of reference is the pane grid (`#{pane_width}` × captured rows). Only the Mac's window may move it. The phone scales and pans, as it already does when a herdr hold is refused.
- `canMirror`: **declined as a server field (challenge to item 4).** The session serializer is the raw `Session` spread through `wireSessions()` at 5 sites (ws.ts init, api.ts `/api/status` + `/api/feed`, events.ts and wiring/shell-sessions.ts `sessions`). `lib/shell-sessions.test.ts:76` pins `wireSessions(agents)` to return the same array, and `lib/sessions.ts` is at its 600-line cap. After this change the server gate is "tmuxPane, or a valid herdrPane", which is the same predicate as iOS `isLive`'s pane check. So iOS changes its rule to that (one line) and nothing moves on the wire. Option, if Jeremie wants the server to be the authority: add `canMirror` inside `wireSessions` and accept that test edit.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `GET /api/pane-mirror` upgrade | WS upgrade | a tmux session now upgrades (was 409). `not_herdr` now means "no pane" (string kept). 429 is counted per mirror key | iOS `claude companion/TerminalMirror.swift` (does not branch on codes), `CompanionKit/PaneMirror.swift` `url()` | additive |
| mirror frames `size`/`focus`/binary, phone `resize`/binary | WS frames | none. For tmux, `resize` is accepted and ignored | iOS TerminalMirror.swift, PaneMirror.swift | same shape |
| `ws.data.mirror` (`WsData`) | internal | +`tmux?: PaneRef` | companion-server.ts, ws.ts, wiring/pane-mirror.ts | internal |
| `MirrorTarget` | export | +`tmux?: PaneRef`. A herdr target stays `{key, pane}` | companion-server.ts, lib/pane-mirror.test.ts | additive |
| session JSON / contracts/*.json | — | none (no contracts/ schema covers sessions) | — | — |

**Files — one owner each**
| file | owner | change | lines now → after |
|---|---|---|---|
| `server/lib/pane-mirror.ts` | builder | gate: `paneRefOf(s)` with a `/^%\d+$/` pane → `{key, pane, tmux: ref}`, else herdr as today, else 409 `not_herdr`. NEW: `mirrorKey`. `applySize` returns early when `sizer` is null (guard line). Update the header comment | 358 → ~375 ✓ |
| `server/wiring/pane-mirror.ts` | builder | NEW: `tmuxPaneSource(ref, gate = keyGate)`. read = `capturePane(pane, undefined, {escapes:true, socket})`. cols = `tmuxPaneWidth(ref)`. send = `gate.send(paneKey(…), text, sig => runTmux(sendKeysArgs(ref, "-H", …utf8 hex), sig))`. `mirrorOpen` picks source and sizer from `t.tmux`. Map keyed by `mirrorKey` | 113 → ~140 ✓ |
| `server/state.ts` | builder | `mirror?: { key; pane; tmux?: PaneRef }` | 87 → 88 ✓ |
| `server/lib/pane-mirror.test.ts` | builder | the gate test's `tm` case (tmux inside herdr → 409) is the old contract and becomes "→ tmux target". Add: tmux-only target, bad pane id → 409, no sizer → `size` keeps the pane's cols | 324 → ~360 ✓ |
| `server/wiring/pane-mirror.test.ts` | builder | `tmuxPaneSource` against a real private `tmux -S` server: hex send is byte-exact, a capture has pane_height rows | 53 → ~100 ✓ |
| `STATE.md` | builder | Active Decision: tmux mirror, no sizer, no `canMirror` field, `/api/terminal` rejected | — |
| iOS `CompanionKit/Sources/CompanionKit/PaneMirror.swift` | ios builder (other repo) | `canMirror`: `!isShell && origin != nil && (!tmux.isEmpty \|\| !herdr.isEmpty)`. Update the doc comment. `PaneMirrorTests` tmux case flips | ~1 line |

No edit to `companion-server.ts` or `ws.ts`: the target passes through as `data.mirror`, and `viewers: mirrorViewerCount` gets the mirror key from the gate.

**Fan-in paths to guard**
- `keyGate.send(paneKey)` is shared with keyboard-inject, inject-verified, submit-confirm, `/api/dialog/key|pick`, `/api/sessions/resume` and command-scrape's `remainingMs`. Mirror keystrokes now take turns there. A lone `\x1b` opens the 250 ms chord window, which is correct and only delays the next send.
- `capturePane`, `tmuxPaneWidth` and `sendKeysArgs` are reused with their signatures unchanged (5, 2 and 5 callers).
- `paneMirrorUpgrade` has one caller (companion-server.ts). Herdr output must stay `toEqual({key, pane})`, and the existing test pins it.

**Risks**
- Cost: a `capture-pane` spawn takes ~2.4 ms (measured, tmux 3.4) → ~5% of a core per watched pane at 20 Hz. All viewers share one poll. The ceiling is the number of distinct watched panes → control-mode follow-up.
- `send-keys -H` checked byte-exact on tmux 3.4 (Linux), including with `extended-keys on` and an app asking for modifyOtherKeys=2: `61 1b 5b 42 c3 a9 03 0d` arrived as sent. The Mac's tmux version is not checked → Verify 4.
- `capture-pane -p` trims trailing spaces: a row ending in a background colour loses it. Cols come from `pane_width`, so the grid stays right. Wide chars count as 1 in `visibleWidth`, but `max(pane_width, widest)` covers it. Alternate screen and copy-mode: capture shows the pane's screen, which is what we want.
- A mirror keystroke landing during inject-verified's read-back can make an inject refuse (`input_not_empty`). The Mac keyboard has the same effect, so this is accepted.
- New iOS against an old server → 409 loop on tmux sessions → deploy both hosts' servers before the TestFlight build.
- Map blind spot: the `/api/pane-mirror` and `/api/terminal` upgrades (handled inline in companion-server.ts) are missing from the endpoints table. The `ios` ref map has only the app target, not CompanionKit (PaneMirror.swift, Models.swift), and the frames table shows the `sessions` and `init` consumers as "no consumer found" → archmap adapter bug, to file.
- kb: touched modules import only bun/node builtins (tmux is a binary) → 0 KB queries.

**Verify**
1. `bun test server/lib/pane-mirror.test.ts server/wiring/pane-mirror.test.ts server/lib/shell-sessions.test.ts` → green. The herdr gate and sizer tests pass with no edit.
2. A test where the phone sends `resize {48,30}` and there is no sizer → the next `size` frame still carries the pane's cols.
3. Zettlab: a Claude in `tmux -L cc` (`ccd`). `websocat -H "Authorization: Bearer $TOKEN" "ws://127.0.0.1:<port>/api/pane-mirror?key=<key>"` → `size` matches `tmux -L cc display -p -t <pane> '#{pane_width}'`, then `focus`, then repaints. Send binary `/` → the slash menu shows in both the repaint and the real pane. Send `\x1b` → it closes. Server log: `pane-mirror open <key> tmux|…`.
4. Mac: `tmux -V`, then step 3 on a default-server tmux session, plus é and Ctrl-C bytes.
5. Herdr regression: a herdr session mirrors as before, and the phone resize still holds the pane (log `size hold`).
6. Manual pass by Jeremie (new iOS build, both servers deployed). Open a tmux Claude session on Zettlab, a tmux one on the Mac, and a herdr one: each opens the Terminal with Claude's input box in view. Typing, arrows in `/`, Esc, and Ctrl-C reach Claude. Rotate or resize: a tmux pane keeps the Mac's width (the phone zooms or pans) and the Mac's window does not shrink. A herdr pane still reflows to the phone's width. A plain (non-pane) session shows no Terminal. Not shipped until this pass is clean.

**Out of scope:** herdr mirror through the key gate; a tmux control-mode stream; a tmux sizer; retiring the iOS chat view; mirroring ended sessions or shells (shells use `/api/terminal`).

### Change Plan — sent-file-cards (2026-10-30)
**Request (t-server-filecards-1):** files any session (the brain included) sends with Claude Code's `SendUserFile` reach the iOS app as real thumbnails and downloads, not just a host path.
**Done when:**
- A `SendUserFile` of a PNG + a ZIP gives two `artifact` events (kind `file`). Each has `url=/api/files/<id>/<name>`, and the PNG also has `mediaId/width/height`. The phone (build 78) shows a thumbnail for the PNG and a downloadable ZIP, both open in Quick Look.
- A secret path, a file over 50 MB or a non-regular file gets no copy and no `url`. It falls back to today's path-only card.
- No duplicate path-only card for the same file, from the tool_result or from later assistant text.

**Reference (leader: Slack `files.*` — file object, from knowledge, not fetched)**
- `url_private` / `url_private_download` (bearer) → `url` (bearer gate, `Content-Disposition: attachment`). `thumb_360/720` + `thumb_w/h` → `mediaId` + `width/height` (existing media store). `name` → `title`, the last path segment. `id` (stable) → the content id `sha256(realpath\0size\0mtime)`.
- What we copy: the original is separate from the thumbnail. A download needs the same token as the API. The file object is immutable, and expiry is a store policy, not a feed event.

**Target shape & drift**
- Reference: (1) transcript readers are pure detectors, and the side-effectful stores (media, sent files) are leaf libs; (2) the feed carries references, never bytes or host paths, as the only handle a client needs; (3) every served byte goes through the `/api/*` bearer gate, with id-validated routes and no paths from the client; (4) stores sweep themselves (age + byte cap); (5) feed shapes are fixtures synced to iOS.
- Deviations: (a) `lib/transcript.ts` is at 589/600 and mixes the reader, images and artifacts; (b) file artifacts are path-only, so a host path is useless on the phone; (c) `ToolUses` strips input to `file_path`, so tool-specific results cannot see their input; (d) map blind spot: the frames table shows `event` / `brain` with "no consumer found" because the iOS repo (`~/apps/claude companion`) is not on this host, so iOS consumers below come from the request, not the map.
- This change moves toward (a): the artifact section moves to `lib/transcript-artifacts.ts`. It fixes (b) and (c) for `SendUserFile` only. Follow-ups: F1 serve detectArtifacts' existing path-only file cards through the same store (bigger blast radius, every Bash output); F2 video poster frames for mov/mp4 (needs ffmpeg, not sharp); F3 an `iOS ref map` for archmap on Linux (commit the iOS map so `ref:` rows join).

**State decisions**
- Sent-file store: `~/.claude-companion/sent-files/<id>/<basename>` (`COMPANION_SENT_FILES_DIR` in tests), owned by `lib/sent-files.ts`, written only by `storeSentFile`. Copy to `<dest>.<pid>.tmp`, then rename. A hit on an existing id touches its mtime and skips the copy. Swept on write: 7-day age, then 1 GB total, oldest mtime first. Hooking `sweepSentFiles` into `wiring/media.ts`'s hourly timer costs one line (in scope), so an idle host still ages files out.
- Pending tool input: `ToolUses` keeps `{files, caption}` only when `name === "SendUserFile"`. Other tools keep only `file_path`, which bounds memory.
- Feed event id is `sentfile:<tool_use_id>:<i>`, so a re-append is a no-op (`appendFeedEvent` dedupes by id). `ts` is the detection time, not the copy completion time. No new frame: the existing `event` frame carries it.
- Silent read (boot, prompt start) marks `tr:<id>` seen and does no copy and no emit.
- `storeImageFile` returning `"busy"` leads to an emit without `mediaId`. It is not parked, so iOS shows the file icon. Only image extensions (png/jpe?g/gif/webp/heic) try the thumbnail, and the thumbnail is read from the COPY, not the original (no swap between the check and the read).

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `event` (FeedEvent `artifact`) | frame | file kind gains `url` (relative) + `mediaId/width/height` | iOS FeedEventPayload / artifact card (#188, build 78), not in the map (blind spot d) | additive; build 78 already decodes them; older builds ignore them |
| `contracts/feed-events/artifact.json` | fixture | +`mediaId`,`width`,`height` | `lib/feed-contract.test.ts`, iOS `claude companionTests/Fixtures/feed-events/` | additive; `bun run contracts:sync` must run ON THE MAC (the iOS repo is absent here, so the drift check skips silently) |
| `GET /api/files/:id/:name` | endpoint | NEW | iOS #188 download (fetch with bearer) | new |
| `SendUserFile` tool_result text | external input | parsed | Claude Code format (`"N files delivered…\n  <path> → file_uuid:"`) | not ours; see Risks |

**Files — one owner each**
| file | owner | change | lines now → after |
|---|---|---|---|
| `server/lib/sent-files.ts` | builder | NEW: `storeSentFile`, `sentFilePath`, `isSentFileId`, `sweepSentFiles`, `isSecretPath` (tested directly), type `SentFile`. Deny = `SECRET_PATHS` + `**/.secrets`, `**/.kb_*`, `~/.config/telegram-bot.env`, `**/*.key`, `**/id_rsa*`, `**/id_ed25519*`, `~/.claude-companion/*` (covers `auth.token.bak-*`, `companion.db`, `.p8`, log; the subdirs stay allowed). Match the given path AND its realpath with `Bun.Glob` (`~` expanded). Refuse when not `isFile()` or > 50 MB | 0 → ~110 ✓ |
| `server/lib/transcript-artifacts.ts` | builder | NEW: `emitArtifacts`, `scanToolResultArtifacts`, type `ArtifactState` (their parameter) (moved from transcript.ts; they take `ident` + `seenArtifacts`, so there is no runtime cycle). Adds a SendUserFile branch: skip on `is_error`; files = `input.files` whose path appears in the result text (all of `input.files` when none match, which covers a format drift); a relative path resolves against `s.cwd`; mark `art:file:<path>` seen so later text does not re-card it | 0 → ~120 ✓ |
| `server/lib/transcript.ts` | builder | remove the artifact section (lines 365-422) and import it; widen the `toolUses.set` input for SendUserFile | 589 → ~540 ✓ |
| `server/routes/files.ts` | builder | NEW: `handleFilesRoute`. GET only. `id` must match `/^[a-f0-9]{32}$/`; the decoded `name` must equal the single entry in `<dir>/<id>/` (no join on client input). `Content-Type` = `Bun.file().type` (unknown types get octet-stream). `Content-Disposition: attachment; filename*=UTF-8''…`, `X-Content-Type-Options: nosniff`, immutable cache + ETag as in media.ts. Never log the URL (`?token=`) | 0 → ~45 ✓ |
| `server/companion-server.ts` | builder | add `handleFilesRoute` to the route chain next to `handleMediaRoute` | 172 → 173 ✓ |
| `server/wiring/media.ts` | builder | the hourly timer also calls `sweepSentFiles` | 34 → 36 ✓ |
| `server/lib/feed.ts` | builder | comment only: a file artifact may carry `url` (`/api/files`) + `mediaId` | 208 → 209 ✓ |
| `contracts/feed-events/artifact.json` | builder | +`mediaId`,`width`,`height` | — |
| `server/lib/sent-files.test.ts`, `server/lib/transcript-artifacts.test.ts`, `server/routes/files.test.ts` | builder | NEW tests next to the modules. `transcript.test.ts` is at 539, so new cases do not go there | — |

**Fan-in paths to guard**
- `readTranscriptDelta()` is reached from the 1.5 s poll (activity.ts:95), PostToolUse (activity.ts:396), the silent prompt-start read (activity.ts:445) and the turn-end retry loop (activity.ts:498, up to 16 reads). `tr:<tool_use_id>` must be marked synchronously BEFORE the async copy, or the retry loop copies and emits N times. The id-dedupe in `appendFeedEvent` is the backstop, not the guard.
- `storeImageFile()` is reached from `scanMarkdownImages` and now sent-files. They share the 2-slot / 6-pending encode queue, so a 10-image send can return `"busy"` for some images, which then ship without a thumbnail (accepted, see State).
- The brain's Stop hook returns early (hooks.ts:437) and never calls `recordTurnEnd`. Its SendUserFile result is picked up by PostToolUse and the 1.5 s poll, so verify it on the brain itself, not only on a plain session.

**Risks**
- Where the brain's file shows on the phone: these are feed events under the brain's `sessionKey`. If the iOS brain thread renders only orchestrator turns and `brain_trace`, the card is visible only in the brain's session view → decide with Jeremie before calling it done. A trace row pointing at the artifact would be a separate iOS+server change (follow-up F4).
- The tool_result format is Claude Code's, not ours. The filter falls back to all of `input.files`, and a test pins the current text.
- The relative `url` must resolve against the host that produced the event (Mac vs zettlab), since each host has its own WS. → Verify step 6.
- Deny list is defense-in-depth. SendUserFile has already uploaded the file to claude.ai, and the real exposure is a prompt-injected brain copying a secret onto the phone's disk, which the deny list catches.
- After the sweep (7 days), the phone's cached card points at a 404 → iOS has to show "expired", not spin (iOS-side check in the manual pass).
- 50 MB cap vs real footage: most mp4s are refused, and refused files keep the path-only card. Raising the cap is a disk question, not code.
- kb: not queried. The touched modules import only builtins (`node:fs`, `node:path`, `node:crypto`, `Bun.Glob`, `Bun.file`), so no third-party externals.

**Verify**
1. `bun test server/lib/sent-files.test.ts`: `~/.ssh/x`, `.env.local`, a symlink to `auth.token` and `~/.claude-companion/auth.token.bak-x` are each refused; a 51 MB sparse file is refused; a directory is refused; a zip is copied byte-identical; the same file twice gives one id, one dir and a touched mtime; the sweep removes old and over-cap entries oldest first.
2. `bun test server/routes/files.test.ts`: no bearer → 401 (through `companion-server` fetch, not the bare handler); a bad id or `..%2F` → 404; a name mismatch → 404; a good request → bytes, `application/zip`, `attachment` and `nosniff`.
3. `bun test server/lib/transcript-artifacts.test.ts`: a SendUserFile png+zip gives 2 events, with `url` on both and `mediaId` on the png only; `is_error` gives 0 events; a silent read gives 0 events and no copy; a second read gives no duplicate; later assistant text naming the same path gives no extra card; a secret path gives a path-only card with no `url`.
4. `bun test` (whole server, `feed-contract.test.ts` included) is green, `bun run tools/archmap/cli.ts . --lint` is clean, and `wc -l server/lib/transcript.ts` is ≤ 560.
5. Scratch server (`COMPANION_SENT_FILES_DIR`, `COMPANION_MEDIA_DIR` in a tmp dir): a session sends a PNG with SendUserFile, then `curl -H "Authorization: Bearer …" <origin><url>` returns the bytes and `GET /api/media/<mediaId>` returns a JPEG.
6. On the Mac: `bun run contracts:sync`, then the iOS decode test passes, and both repos are committed.
7. **Manual pass by Jeremie (build 78, live host):** ask the brain to SendUserFile a screenshot PNG, a `.zip` and a `.csv`. He should see a thumbnail card for the PNG, and file cards for the zip and csv that download and open in Quick Look with the right filename, with no second path-only card. Repeat once on the other host (Mac / zettlab), where the download must come from that host. Ask it to send `~/.claude-companion/auth.token`: a path-only card, and no download possible. Not shipped until this pass is clean.

**Out of scope:** detectArtifacts path cards gaining downloads (F1), video posters (F2), the `caption` on the artifact event (iOS #188 does not read it; the brain's text carries it), Range requests (iOS downloads whole files), and any iOS change.

### Change Plan — canvas-note-refs (2026-10-30)
**Request:** (t-canvas-notes-phase1-1, PRJ-FL49 "Vision — notes as living context" + "Refinement 2026-10-30") A canvas note linked to an agent or to the 🧠 brain is a live, read-only context reference, not a sent message. Notes get no Send? gate (tasks keep it). The agent reads the note's current content, so edits show up on its next read. The brain can be a link target. The contract change is additive. Server and contract only, no Mac UI, no Phase 2.
**Done when:**
- `POST /api/canvas/edges` note|turso_note → agent|brain answers 201 with `kind:"reference", state:"linked"`, and a `/send` on it answers 409 `edge_linked`. Task → agent is unchanged (`context`/`proposed` → Send?).
- On each prompt, a linked agent or the brain gets a "Canvas references" block in its UserPromptSubmit `additionalContext`: notes by ref + title ("live, re-read by ref"), stickies with their current text inlined. Unlinked sessions get nothing new.
- Jeremie's manual pass is clean (Verify 6).

**Target shape & drift**
- Leader: MCP resources (spec `resources/list` · `resources/read` · `notifications/resources/updated`). The mapping: reference edge → resource attached to a client; note ref → resource URI (`turso` note id/ref_code, `canvas:<nodeId>` for a sticky); agent re-read → `resources/read` returns current content; edit → `resources/updated` (Phase 1: none, the agent is told the content is live).
- Reference for this intent: (1) the canvas store is the single owner of link facts, and the server derives edge semantics from the endpoint kinds instead of trusting the client. (2) Content is never copied at link time; it is resolved at read time from its owner (notes DB for notes, canvas_nodes.data for stickies). (3) Hook paths stay local-only and fail-open inside the 1 s budget. (4) The hook output is built once on the server and the shell script prints it. (5) Every frame value is pinned by a contracts/ fixture that the Swift decoder tests also read.
- Deviations today: note edges are treated as one-shot injects; tursoNotePrompt / note branches of contextPrompt copy the body at send time. The hook script hard-codes its only context sentence in bash (it cannot carry dynamic text without jq). There is no `contracts/canvas` fixture. The map cannot see the Mac/CompanionKit consumer of `canvas` (the frames table says "no consumer found", and the ref points at `~/apps/claude companion`, not `~/lanes/claude-companion-ios`).
- This change moves toward (1), (2), (4). Left for follow-up: (5) a `contracts/canvas` fixture with `reference`/`linked` → task to file (agent:builder); the archmap ref for the CompanionKit/Mac repo → task to file; a sticky exposed as a readable resource (MCP or "promote to note") → follow-up; per-session emit-on-change → follow-up if transcript bloat shows up.

**Challenges to the proposed design**
1. **Drop the GET /api/canvas/linked-notes routes (design §3).** Nothing can call them. Agents don't hold the bearer, and they must not: putting the token in an agent's context leaks it. The bearer-holder scope check is theatre, because a bearer client already reads everything. notes are already live through the agent's own `turso` `note` tool, which is what the spec asks for ("exactly like reading a note by ref_code"). Stickies are local and short, so they are inlined fresh on every prompt. Add an agent-side read path only when a tool-less agent needs one (see Risks).
2. **The send path no longer reaches note sources, so delete that code.** `contextPrompt`'s note/sticky branch, `tursoNotePrompt`, `NOTE_TRUNCATED` and the 3 P8a note tests become unreachable once every note edge is a reference. Keep `oneLine`/`PROMPT_MAX` (spawn-seed) and the task branch. Move `NOT_JOURNAL`'s intent to link time (below).
3. **Don't make the hook script parse JSON (§4).** The new script sends `X-Companion-Hook-Output: claude`. With that header the route answers the exact Claude Code hook stdout JSON (`{"hookSpecificOutput":{…}}`) or an empty 204, and the script prints it verbatim. Without the header (old scripts on hosts that haven't been re-installed) it still answers `{fromPhone}`. The fromPhone sentence moves server-side, one place.
4. **`linked` vs reusing `sent`:** use `linked`. `sent` would render cleanly on the old Mac build (no pill), but it lies: `sent` means "typed into the pane", and `sentAt` would be null. It would also force every future client to check `kind` before `state`. The old build decodes `linked` → `.proposed` and shows a dead Send?. Tapping it answers 409 `edge_linked` and nothing is typed, because the server is the guard. That cosmetic window closes when the Mac task adds `case linked`; sequence that case first if the window bothers you.
5. **Don't make the journal guard a notes DB read on the hook path.** Refuse the link instead: `addEdge` rejects a note ref matching `journal/…` or `JRN-…` with `invalid_endpoints`. This costs no notes DB call.

**State decisions**
- Reference link: lives in `canvas_edges` (`lib/canvas.ts`, the owner). It is created by `addEdge` (POST /api/canvas/edges) and removed by removeEdge/removeNode. It is announced by the `canvas` `edge` / `edge_removed` / `snapshot` frames (unchanged ops). Persistence: companion.db.
- Kind/state are derived in `addEdge` from the endpoints, and the posted `kind` is validated then ignored. note|turso_note → agent|brain gives `reference`/`linked`; task → agent gives `context`/`proposed`; anything else gives `invalid_endpoints`. The hop limit holds: agent and brain are never sources.
- Migration at store open (idempotent): `UPDATE canvas_edges SET kind='reference', state='linked', error='' WHERE kind='context' AND from_id IN (SELECT id FROM canvas_nodes WHERE kind IN ('note','turso_note'))`. It runs after the sending→failed line.
- Target binding: an agent link applies when the target node has `ref = session.key AND bound_sid = session_id` (the same tty-reuse rule as send). A brain link applies to any `brain` node when `isBrainHook(taskId)`.
- Sticky content: `canvas_nodes.data.text`. The Mac app already patches it. It is read at hook time, so there is no copy.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `canvas` edge / snapshot | frame | edge.kind +`reference`, edge.state +`linked` | map: none (blind spot). Real: CompanionKit CanvasModels.swift (Mac, iOS decode only) | kind is a free String, so safe. The state enum `try?` falls back to `.proposed`, so the old Mac shows a dead Send? that answers 409 |
| `POST /api/canvas/edges` | endpoint | note→brain now 201; note edges born linked | Mac canvas | additive (was 400) |
| `POST /api/canvas/edges/<id>/send` | endpoint | +409 `edge_linked` | Mac canvas | additive error code |
| `GET /api/canvas` | endpoint | same new values | Mac canvas on connect | as frame |
| `POST /hooks/user-prompt-submit` | hook endpoint | with the header: hook stdout JSON / 204. Without it: `{fromPhone}` unchanged | hooks/companion-user-prompt.sh (installed copies on Mac + Zettlab) | old script unaffected |

**Files — one owner each (builder)**
| file | change | lines now → after cap check |
|---|---|---|
| `server/lib/canvas.ts` | EDGE_KINDS +reference, EDGE_STATES +linked; addEdge derives kind/state + journal-ref refusal; migration; store `references(target: {key, sid} \| "brain"): CanvasNode[]` (one JOIN, parameterized); NEW export `referenceContext(nodes): string` (notes DB ref/title line, sticky text via oneLine, quoted as data, ≤600/sticky, ≤3000 total + marker, titles from data.title capped 120); delete the note branches of contextPrompt + tursoNotePrompt + NOTE_TRUNCATED | 337 → ~355 ✓ |
| `server/wiring/canvas.ts` | proxy `references`; NEW export `canvasHookContext({key, sessionId, brain}): string` (try/catch → "" so a db error never costs fromPhone) | 125 → ~140 ✓ |
| `server/lib/hook-common.ts` | NEW export `userPromptHookOutput(fromPhone, extra): Response` (204 when both empty) | 132 → ~145 ✓ |
| `server/routes/hooks.ts` | user-prompt-submit: compute `brain` once (reuse in noteActivity line); if header → `userPromptHookOutput(fromPhone, canvasHookContext(…))` else `{fromPhone}` | 546 → ~552 ✓ (≥550: next touch splits user-prompt-submit into `routes/hooks-prompt.ts`) |
| `server/routes/canvas.ts` | header comment only (reference/linked, 409 edge_linked; claimEdge's `IN ('proposed','failed')` already yields it) | 119 → ~121 ✓ |
| `hooks/companion-user-prompt.sh` | send header; print the body verbatim when non-empty; delete the case block | 32 → ~24 ✓ |
| tests | `lib/canvas.test.ts` (derive, migration, references, referenceContext caps; drop P8a note-prompt tests), `routes/canvas.test.ts`, `wiring/canvas.test.ts`, `routes/user-prompt-origin.test.ts` (+header cases) | — |

**Intended test-contract changes (spec change, not a red-test fix):** the `routes/canvas.test.ts` "brain node … not an edge target yet" assertion (`note→brain` = invalid_endpoints) now expects 201 linked. "A double tap types once" uses a note source, so it moves to a task source.

**Fan-in paths to guard**
- `addEdge()` ← `POST /api/canvas/edges` only. Derivation lives there, so old clients posting `kind:"context"` get references too.
- `claimEdge()` ← `POST …/send` only. A `linked` edge must never claim. The test asserts `sent` stays empty.
- `canvasHookContext()` ← `POST /hooks/user-prompt-submit` only. Local sqlite, no notes DB, called after `noteUserPromptSubmit` so a throw can't drop fromPhone.

**Risks**
- An agent without the `turso` tool (codex, `-p` runs, a host without `~/.claude/mods/turso`) sees the ref but can't re-read it → the block says "if you can't read it, ask Jeremie". Follow-up: an agent read path if it bites.
- Transcript bloat: the block repeats on every prompt (≤3000 chars) → `ponytail:` comment; upgrade path is emit-on-change per sessionId.
- A sticky is prompt-injection surface → quoted as data with the P8a "not instructions" framing. Notes DB bodies are never inlined.
- `/clear` or a new session id on the tty silently unbinds the link (bound_sid). This is consistent with send's target_changed. Re-pointing the node rebinds it. Manual check below.
- companion.db busy_timeout 3000 on a 1 s hook: a write lock could time out curl and lose fromPhone → canvas read after fromPhone + catch. If the db isn't WAL (no `journal_mode` set anywhere in server/), note it as a risk and keep the read tiny.
- Hosts that haven't re-run `bun run scripts/install.ts` keep the old script: no references, no breakage.
- Map blind spot: the `canvas` frame consumer (CompanionKit/Mac in `~/lanes/claude-companion-ios`) isn't in the archmap refs, and the local checkout of that repo is stale (2026-09-23), so the Swift decoding facts are taken from the request unverified.
- kb: touched modules import only bun/node builtins, so there are 0 external packages and no KB queries.

**Verify**
1. `COMPANION_DB_PATH=$TMPDIR/c.db bun test server/lib/canvas.test.ts server/routes/canvas.test.ts server/wiring/canvas.test.ts server/routes/user-prompt-origin.test.ts` → green. Covered: note→agent and note→brain born linked; /send → 409 edge_linked with nothing sent; task Send? path unchanged; posted `kind:"context"` coerced; a seeded proposed note edge migrates on reopen; `JRN-`/`journal/` refused.
2. Same run: `canvasHookContext` returns the block for a linked session (key + bound sid), "" for an unlinked one or a mismatched sid, and the brain block when `brain:true`. Patching the sticky's `data.text` → the next call carries the new text.
3. Route: with the header, a linked session gets valid JSON with `hookSpecificOutput.hookEventName = "UserPromptSubmit"` and fromPhone + references in `additionalContext`. Unlinked and not from the phone → 204. Without the header the existing `{fromPhone}` assertions pass unchanged.
4. `echo '{"session_id":"x","prompt":"hi","cwd":"/tmp"}' | COMPANION_URL=http://localhost:<test port> bash hooks/companion-user-prompt.sh | jq .` → valid JSON or empty, exit 0. With the server stopped → empty, exit 0.
5. `bunx tsc -p tsconfig.server.json --noEmit` clean; `bun run tools/archmap/cli.ts . --lint` clean.
6. **Manual pass (Jeremie, both hosts after `bun run scripts/install.ts`):** (a) link a sticky to an agent on the Mac board → the edge shows no working Send? (old build: a pill that answers "edge_linked" when tapped, and nothing is typed in the pane). (b) In that agent, ask "which canvas notes are linked?" → it names the sticky and quotes its text. Edit the sticky, send another prompt → it quotes the new text. (c) Link a note (RES-…) → the agent lists it by ref and reads it with its turso tool. Edit the note in the dashboard and ask it to re-read → it sees the edit. (d) Link a note to 🧠 (curl if the old Mac refuses the drop) → the brain answers with that note as context. (e) A notes DB task → agent still shows Send? and types once. (f) `/clear` the agent → the references vanish until the node is re-pointed. Confirm that's acceptable.

**Gate amendment (builder, 2026-10-30):** challenge 1 is overruled in part. The task's acceptance names a list+read API ("brain can list+read its linked notes"; "the read-note API/contract for the Mac builder"), so `GET /api/canvas/linked-notes?session=<key>|?brain=1` and `…/linked-notes/<ref|canvas:nodeId>` ship. They are bearer-gated for clients (the Mac UI, brain-host tooling, tests), never handed to agents, and return CURRENT content (`readReferences`, one notes DB read, journal excluded, body ≤32k + marker). Also exported: `referenceRef` (the `canvas:<nodeId>` address, used by the route) and `NOTE_TRUNCATED` (kept as the clip marker, which the tests assert). Route deps gain `references` and `query`; `server/companion-server.ts` passes `referencesFor` and `tursoQuery`. Agents still read through their turso tool plus the hook block, as planned. Tests: `server/lib/canvas-refs.test.ts` (new, the real notes DB `notes` schema) and `server/routes/user-prompt-canvas.test.ts` (new).
**Out of scope:** Mac Canvas UI (`case linked`, reference styling: Mac-builder task); Phase 2 rich media; promote-sticky-to-notes DB; agent-side bearer read path; contracts/canvas fixture; codex UserPromptSubmit context; cross-host links (a note on Mac's board → a Zettlab agent).


### Change Plan — blocked-task-takeover (2026-10-16) — server half (iOS half: note below → `~/apps/claude companion/STATE.md` § blocked-task-takeover)
**Request (Jeremie):** a "Take over in a session" option on blocked dispatch-task triage cards. Choosing it resolves the right repo and host, spawns a real interactive Claude session there (herdr, `--remote-control <name>`), seeded with the task, its blocker, the RES how-to and the last dispatch log, and binds it to the notes DB task (running → completed + PR | blocked again). The session shows in Companion's session list so the phone can drive it.
**Done when:**
- A blocked card in `GET /api/orchestrator/triage` has option `takeover` (`{kind:"takeover", repo, host}`, or `candidates[]` when the repo is ambiguous); build 52 (shipped) hides it.
- Choosing it → 200 `detail {host, session, cwd, branch, dispatchTaskId, status:"starting"}` right after the notes DB claim; Notes DB row `running`, owner `companion:takeover:<session>`; within ~20 s the herdr session sits in Sessions on that host with the seed delivered (a failed start → orchestrator turn + row back to blocked).
- Session opens a PR → `completed` + `dispatch_pr_url`; `/exit` or dead pane with no PR → `blocked` "Takeover ended without a PR…" (how-to ref kept); Opus and the repo-card Yes leave that task alone.

**Reference (leader: CircleCI "Rerun job with SSH" · GitHub Copilot coding agent "Open in VS Code" — public docs, from knowledge, not fetched this session)**
- Rerun-with-SSH → `takeover`: same job, same environment, a human at the keyboard. Job keeps "running" while the SSH session is open → notes DB `running` with an owner no reaper touches. Session close ends the job → SessionEnd / dead pane → close the row.
- Copilot agent hand-off: the agent's branch + PR are the unit of completion → completion = a PR on the session's own branch, not "a turn ended".
- What we copy: the environment is decided by the server, the human never types a path; the hand-off carries the agent's log; one owner per run.

**Target shape & drift**
- Reference: (1) pure target resolution (repo, host) → one executor per host, forward to the peer for the other; (2) one notes DB write module per run mode (live, takeover), owner-guarded CAS; (3) run identity = one token in env → hooks → store (never cwd guessing); (4) completion from ground truth (PR on branch), not from turn ends; (5) triage options appended by code are never model-phrased.
- Deviations: (a) `lib/dispatch-tasks.ts` 598/600 mixes read model, state machine and live mode; (b) the worker identity resolver falls through to cwd matching on an unknown `COMPANION_TASK_ID` (worker-identity.ts:93-97) — an interactive session in a live worker's cwd closes that worker's task on its Stop; (c) peer config is `bodyPeer()` (body-named, shared by body-fix and resolver-peer); (d) REPO_MAP has no host field (only `requires: xcode` + path roots); (e) map blind spot: `routes/triage.ts` endpoints absent from the endpoints table (prior plan (d)); Notes DB task-row consumers in claude-config (dispatch-run, pr-shepherd, /today) are not in any referenced map.
- This change moves toward: (a) split the live section to `lib/dispatch-live.ts`; (b) takeover ids short-circuit the resolver. Follow-ups: F1 rename `bodyPeer` → `companionPeer` (lib/body-investigate-engine.ts, 3 callers); F2 a `host` field in claude-config repo-map.ts; F3 takeover on `failed` cards; F4 archmap: route-host `PREFIX` + claude-config ref map (with prior F1).

**State decisions**
- Takeover run: table `takeovers` in companion.db (`lib/takeover-store.ts`): `name PK (tko-<host>-<id8>), task_id, host, repo, cwd (worktree), branch, status starting|active|finishing|done|ended|failed, orig_blocker, task_version, pr_url, outcome, created_at, updated_at, ended_at`; partial UNIQUE(task_id) WHERE status IN (starting, active, finishing). Mutated only by `wiring/takeover.ts`. Lives on the host that runs the session. Announced by: orchestrator turns in the task's channel, `orchestrator_task` (poller, after each notes DB write), `orchestrator_triage` (card leaves on running, returns on blocked).
- Identity: name = herdr agent name = Remote Control name = `COMPANION_TASK_ID` = `tko-<host>-<id8>`. Host is normalised (lowercase, `[a-z0-9]` only, ≤ 10). id8 = the first 8 `[a-z0-9]` of the task id, lowercased. Must match ENV_TOKEN and herdr `[a-z][a-z0-9_-]{0,31}`. A taken name is an error, never a suffix (it is the CAS token). Hooks already send it as `X-Companion-Task-Id` → no hook script change.
- Where it runs: a git worktree `~/.claude-companion/takeover/<name>` on new branch `takeover/<id8>` from `origin/<default>` (fetch first). Never the user's checkout (dirty trees, parallel sessions). Removed on finish only when clean and pushed, else kept + logged.
- Notes DB binding: in-process guarded writes in `lib/dispatch-live.ts`, dispatch.sh vocabulary (ledger `dispatch:running|completed|blocked`, meta `{mode:"takeover", op, session, host}`, owner string as DISPATCH_OWNER). NOT a shell-out to dispatch.sh: its CAS guards status only (DISPATCH_FROM), not owner, so a completion could overwrite a row another runner re-claimed; the server already owns a notes DB client and owner-guarded CAS (finishLive). Claim = ONE UPDATE setting `dispatch_status='running', dispatch_owner=<ours>, dispatch_started_at=now, dispatch_run_id='tko_<hash>', dispatch_blocker=NULL, dispatch_completed_at=NULL, dispatch_pr_url=NULL, updated_at=now` WHERE `id=? AND dispatch_status='blocked' AND done=0 AND updated_at=<seen raw>`. The owner must be set in the same statement: dispatch-run's stall sweep skips only a non-NULL `companion:%` owner, and its reap UPDATEs (:217/:219) are not owner-guarded. `orig_blocker` is saved in the store row BEFORE the claim. Finish/abort WHERE `running AND dispatch_owner=<ours>`; the owner stays on the row afterwards (audit, PR-net filter below).
- Choose is **claim-then-async**. The sync part is the notes DB re-read + version check, the cwd check (map entry isDir + hostCan), `h.gate()`, the store row (`starting`) and the claim, then 200. Worktree (fetch + add), herdr start and seed continue in the background. A failure → `finishTakeover` blocked `Takeover failed to start (<why>) — <orig_blocker>` + an orchestrator turn. Why not run it all in one request: fetch + worktree + `agent start` (20 s timeout) + a peer hop can pass iOS's 30 s choose timeout (OrchestratorActions.swift:293). The transport would then retry with the same key while the first run is still going. Replay safety rests on the store's partial UNIQUE(task_id) + the claim CAS, not on timing (test).
- Completion detection: **Companion Stop / SessionEnd hooks + `gh pr list --head takeover/<id8>`**, not relay DONE. Relay DONE fires when the turn that read a TASK ends, which is turn 1 of an interactive session. It needs a planner session (there is none) and the mod loaded per host. Companion already gets every Stop/SessionEnd with the identity header. Rules: Stop → PR from `detectPrUrl(lastMessage)` or gh on the branch (≤ 1 gh call / 30 s per run) → `completed` + pr_url. A final line `TAKEOVER DONE: <what>` (no-code fixes, e.g. launchd) → `completed`, no PR. SessionEnd → one last gh check, else `blocked`. Dead pane (60 s tick: herdr `agent get <name>` fails AND no registered session with that taskId, 2 misses) → same as SessionEnd. Notes DB down → row `finishing`, the tick retries. Companion restart: herdr sessions survive it. Boot only re-arms the tick, it never fails a live session.
- Abort = Jeremie ends the session (`/exit`). No new cancel endpoint.

**Target resolution** (`lib/takeover.ts takeoverTarget`, pure, at collect; inputs = title + blocker + note hay + REPO_MAP; never in `version`)
- repo: `[repo:<name>]` marker → it. Else: title+blocker name exactly ONE map name (repoNameFor's token rule) → it. Else `ask`: candidates = names in title/blocker ∪ the note-mapped repo (the one dispatch used, last), ≤ 4. With 0 candidates: free text, validated against map names.
- host: `(mac|zettlab):<x>:` component id in title → it. Else entry `requires: xcode` → mac. Else try **zettlab, then mac** (both hosts compute the same card). The target host refuses `no_checkout` → the choosing host tries the other one → both refuse → 409 `no_checkout`.
- Option (lib/triage.ts `withTakeover`, appended after a..d, before `opus`, never recommended): "Take over in a session" / "Reprendre en session"; detail "<repo> · on Zettlab|the Mac" or "Pick the repo first". Choose with candidates and no / unknown text → 422 `repo_required {candidates}`.

**Seed** (`seedPrompt`, ≤ 14k chars, starts with a letter (herdr `agent prompt` refuses a leading dash), delivered by `deliverViaHerdr` once `agent start` returns; `agent_not_ready` → retry 5 s × 24, then a turn "seed not delivered")
- Task id8, title, project, repo/host/cwd/branch; `orig_blocker`; description ≤ 4k (notes DB); RES how-to body ≤ 6k (`SELECT body FROM notes WHERE ref_code=?`, ref from `how-to: RES-…`); when blocker starts `Agent reported done but produced no file changes`: the section of the newest `~/.claude/logs/dispatch/*.log` (≤ 20 files, 3 days) from `▶ <agent> […]: <title[:60]>` to the next `▶`, kept only if it names the same RES ref, ≤ 3k. The log lives on the dispatch host (`orig owner` = hostname). The choosing host adds its tail when it is that host, and the forward carries it.
- Rules: stay on `takeover/<id8>`, `gh pr create` when done (the PR closes the task), never merge, `TAKEOVER DONE:` line for no-code fixes, ask Jeremie when unsure.

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `orchestrator_triage` / `GET /api/orchestrator/triage` | frame / endpoint | option id `takeover`, action `{kind:"takeover", repo?, host?, candidates?[{repo,host}]}` | ios:WSFrame.swift → TriageModels.swift:89 (unknown kind → `.unsupported`, hidden) | additive, safe for build 52 |
| `POST /api/orchestrator/triage/<id>/choose` | endpoint | optionId `takeover`, `text` = repo for ask; 200 detail (`status:"starting"`); 422 `repo_required {candidates}`; 409 `no_checkout` / `stale` / `herdr_unavailable` / `host_unreachable` / `name_taken`. Only notes DB down stays 503: iOS SendQueue retries every 5xx silently with the card hidden | ios:OrchestratorActions.swift, SendQueue | additive |
| `POST /api/orchestrator/takeover` | endpoint NEW | peer-only (bearer + `x-companion-takeover-hop`), `{taskId, version, repo, host, logTail?, by}` → same detail; refuses `not_owner`, never re-forwards | wiring/takeover.ts (peer) | new |
| `orchestrator_task` | frame | takeover rows already `mode:"live"` (owner `companion:*`); `sessionKey` now filled via liveIdentity | ios:WSFrame.swift | additive value |
| Notes DB `tasks` row + `agent_activity` | data | owner `companion:takeover:<name>`, ledger meta `mode:"takeover"` | claude-config dispatch-run.ts:202 stall sweep (skips `companion:%` ✓), pr-shepherd (reads pr_url), /today — **map blind spot** | same as relay 0.2 owner |
| `TriageAction` / `ActionKind` | export | +`takeover` | lib/resolver.ts, resolver-work.ts, resolver-prompt.ts, wiring/resolver.ts, wiring/triage-repos.ts, `KIND_HELP` | not in `allowedActions` → the model and Opus never pick it |
| `SourceItem` | export | +`takeover?: TakeoverTarget` | fan-in 12 modules | optional |
| `liveOwner, claimLive, finishLive, LiveOutcome, detectPrUrl, detectResultRef, listLiveOwned` | export | move → `lib/dispatch-live.ts` | wiring/live.ts, wiring/proposals.ts, routes/orchestrator.ts, routes/orchestrator-live.test.ts (dynamic import :317), lib/live-repo.test.ts:9 | importers updated, no re-export; edge one-way (dispatch-live → dispatch-tasks) |
| PR safety net (`prSources`) | data rule | rows owned `companion:takeover:%` never enter the 48 h net (still shown when the shepherd parks them) | lib/triage-sources.ts, Opus resolver | narrower |
| `POST /api/orchestrator/tasks/<id>/cancel` 409 | endpoint | `running_on_companion:takeover:<name>` → error `under_takeover` + `session` | ios:OrchestratorActions.swift | new error code on an existing 409 |

**Files — one owner each** (builder)
| file | change | lines now → after |
|---|---|---|
| `server/lib/dispatch-live.ts` | NEW: `liveOwner, claimLive, LiveOutcome, detectPrUrl, detectResultRef, finishLive, listLiveOwned` (moved verbatim) + `TAKEOVER_OWNER, takeoverOwner, claimTakeover, finishTakeover, TakeoverOutcome` | 0 → ~175 ✓ |
| `server/lib/dispatch-tasks.ts` | live section (:517-598) out; `ledger`, `readVia` private → export (moved block also uses exported `getDispatchTask, TITLE_MAX, WriteCtx, WriteOutcome, FileInput, DispatchColumns`); never imports dispatch-live | 598 → ~515 ✓ |
| `server/lib/takeover.ts` | NEW: `TakeoverTarget, takeoverTarget, takeoverName, isTakeoverId, TAKEOVER_ENDED, endedBlocker, seedPrompt, howToRef, logSection, DONE_MARKER, doneLine` | 0 → ~220 ✓ |
| `server/lib/takeover-store.ts` | NEW: `TakeoverRow, TakeoverStore, createTakeoverStore` | 0 → ~130 ✓ |
| `server/wiring/takeover.ts` | NEW: `startTakeover` (local, sync: verify → store row → claim → 200; async: worktree → spawn → seed, failure → blocked), `takeoverAction` (triage execute: local or forward via `bodyPeer()`), `runPeerTakeover`, `takeoverStop`, `takeoverEnded`, `startTakeoverTick`, `takeoverIdentity`, `setTakeoverDeps` | 0 → ~330 ✓ |
| `server/lib/spawn-session.ts` | `spawnCompanionSession({…, herdr: {name, args}})` → herdr only: calls `spawnInHerdr` directly (bypasses `spawnMacAuto`/`spawnLinux`), and a gate failure returns an error with no `fallback`. `spawnInHerdr(cwd, agent, env, h = realHerdr, opts?: {name, args})` keeps `h` in position 4 (herdr.test.ts, spawnLinux call it positionally). Name taken → error. `args` validated `^[A-Za-z0-9_.=-]+$` → `-- <args>` | 567 → ~585 ✓ |
| `docs/herdr-spawn.md` | `agent start … -- <claude args>` line (takeover's `--remote-control <name>`) | 124 → ~127 |
| `server/lib/worker-identity.ts` | Tier 1: `isTakeoverId(taskId)` → null (never the cwd tiers) | 129 → ~132 ✓ |
| `server/routes/hooks.ts` | stop (after the worker block, :438): `if (isTakeoverId(headerMeta.taskId)) void takeoverStop(…)`; session-end (~:520, it reads no taskId today): `takeoverEnded` for the distinct `tko-` ids of victims ∪ `headerMeta.taskId`, deduped (prune may already have removed the session) | 559 → ~567 ✓ |
| `server/lib/triage.ts` | `TriageAction += takeover`; `KIND_HELP.takeover`; `TAKEOVER_ID`, `withTakeover(item, target)`; `SourceItem.takeover?` | 464 → ~495 ✓ |
| `server/lib/triage-engine.ts` | render: `const card = (i) => ask(withTakeover(i, src.takeover))`. withTakeover sits OUTSIDE the `r?.enabled()` ternary (it stays when the resolver is off), and opus stays last (resolver-engine.test.ts:327). Never through `finishOptions` / the resolver's re-id + slice-to-4 (resolver.ts:405-408, 437, 442, 503) | 385 → ~389 ✓ |
| `server/wiring/triage.ts` | collect: `takeover: takeoverTarget(…)` on blocked tasks; execute `case "takeover"` → `takeoverAction(src, a, text)` reading the COLLECTED `src` (its `takeover` / `repo`), never `current(src)` (:221-228 rebuilds without them); then `applyLocal` of the re-read row | 442 → ~452 ✓ |
| `server/lib/triage-sources.ts` | `queryPrRows` selects `dispatch_owner`; `prSources` skips the safety net for `companion:takeover:%` owners | 303 → ~307 ✓ |
| `server/routes/orchestrator.ts` | :217 a `companion:takeover:` owner → 409 `under_takeover` `{session}` (cancel/requeue/unblock of a running takeover) | 433 → ~437 ✓ |
| `server/lib/resolver.ts` | `routable`: task with `TAKEOVER_ENDED` blocker → false | 529 → ~531 ✓ |
| `server/lib/triage-repos.ts` | `heldReason`: takeover-ended task → held | 226 → ~229 ✓ |
| `server/routes/triage.ts` | `POST /api/orchestrator/takeover` (hop header required, body validation) | 122 → ~165 ✓ |
| `server/wiring/dispatch.ts` | `liveIdentity`: fall back to `takeoverIdentity(id)` (sessionKey) | 51 → ~55 ✓ |
| `server/companion-server.ts` | `startTakeoverTick()` beside `startTriage()` | 112 → ~113 ✓ |
| importers of the move | wiring/live.ts, wiring/proposals.ts, routes/orchestrator.ts, lib/live-repo.test.ts:9, routes/orchestrator-live.test.ts:317 (`tasks.finishLive` → `const live = await import("../lib/dispatch-live")`) | import lines only |
| `docs/orchestrator-triage-api.md` | § Takeover (option, choose, peer endpoint, lifecycle, Opus/stall interplay) | 521 → ~590 |
| tests: `lib/takeover.test.ts`, `lib/takeover-store.test.ts`, `lib/dispatch-live.test.ts` (claim/finish CAS on real sqlite via `COMPANION_DB_PATH` + the notes DB test util), `wiring/takeover.test.ts`, `lib/worker-identity.test.ts`, `lib/triage.test.ts`, `lib/resolver.test.ts`, `routes/triage-takeover.test.ts` NEW (triage.test.ts near cap) | — | — |

**Fan-in paths to guard**
- `claimTakeover` reached from the local choose and the peer endpoint: one claim per (task, version). The store's partial UNIQUE turns a replay (iOS outbox, forward retry with key `takeover:<taskId>:<version>`) into the existing run's detail, never a second session. Spawn only after the claim won.
- `finishTakeover` reached from Stop, SessionEnd and the tick: owner-guarded, so the first wins and the rest are no-ops (0 rows, no ledger). The store status moves `active → finishing → done|ended` under the same guard.
- Stop hook: the takeover branch runs only for `tko-` ids, and the worker `resolveWorkerTask("close")` returns null for them (worker-identity guard). No live worker's task closes on a takeover turn.
- `execute` in wiring/triage.ts is shared by card choose and the repo runner. `yesPlan` never emits `takeover` (members map to resolver/approve/unpark only). Test it.

**Risks**
- Resolver races the tap → claim CAS on `updated_at`: a resolver requeue first → 409 stale; takeover first → the resolver's write gets `running` (transition refuses). A resolver run already queued hides the card (409 `resolving`).
- Wrong host silently: zettlab-first default + `no_checkout` fallback. The card detail names the host before the tap; Verify 5 checks a `mac:` title.
- Seed lost (dialog at start; `--remote-control` may add one; `agent_not_ready` is swallowed as ok at spawn-session.ts:428-436) → 24 retries, then an orchestrator turn; the session stays usable.
- `TAKEOVER DONE:` (no PR) lands `completed`, done=0 → /today's accept bucket: Jeremie accepts it there (intended).
- Takeover PRs are not auto-merged: the shepherd's `isAgentBranch` is `dispatch/`-only. Jeremie merges by hand or from a parked card (intended).
- Stuck `running` if the host dies → tick on boot; no max age by design (interactive). Follow-up if rows linger: an "Abort takeover" option on the task row.
- Worktree on Zettlab with bwrap `.git` masking → dispatch-run uses worktrees the same way; verify on Zettlab first.
- Map blind spots: routes/triage.ts endpoints; claude-config consumers of the owner string (verified by reading dispatch-run.ts:199-203 instead).
- KB: touched modules have no third-party externals (architecture.json `externals: []`) → no KB query.

**Verify**
1. `cd server && bun test lib/takeover.test.ts lib/takeover-store.test.ts lib/dispatch-live.test.ts wiring/takeover.test.ts lib/worker-identity.test.ts lib/triage.test.ts lib/resolver.test.ts routes/triage-takeover.test.ts` → target rules (marker, single name, ambiguous → candidates, `mac:` title, xcode → mac); seed ≤ 14k, no leading dash, log section only with the matching RES; claim CAS refuses a moved version; finish refuses a foreign owner; Stop with PR → completed + pr_url; `TAKEOVER DONE:` → completed; SessionEnd with no PR → blocked `Takeover ended…` with the how-to ref kept; replay → same session; a `tko-` Stop leaves a live worker in the same cwd running; `routable` false after takeover-ended; yesPlan holds it.
1b. Replay: two concurrent `startTakeover` on one (task, version) → one claim, one store row, same detail; a choose retried after a 30 s client timeout → `replay`. Choose returns before herdr start (fake herdr with a 25 s `agent start`). The spawn failure path → notes DB blocked `Takeover failed to start…` + turn. `herdr_unavailable` / `host_unreachable` are 409. withTakeover present with the resolver off; opus last.
2. `bun test` (full) + `bunx tsc --noEmit` + `bun run tools/archmap/cli.ts . --quiet && … --lint` → green, no new FAIL; dispatch-tasks.ts < 600.
3. Prod, Zettlab, after deploy: `curl -s -H "Authorization: Bearer $COMPANION_TOKEN" $HOST/api/orchestrator/triage | jq '.items[] | select(.source=="task") | {title, o: [.options[] | select(.id=="takeover") | .action]}'` → each blocked card has a takeover action; one of today's wrong-repo tasks shows the right repo or `candidates`.
4. Prod: choose `takeover` on one wrong-repo task → 200 detail. Notes DB (read-only `mcp__turso__query`): `SELECT dispatch_status, dispatch_owner FROM tasks WHERE id=?` → `running`, `companion:takeover:tko-…`. `herdr agent list` shows it. The `sessions` WS frame (wiring/events.ts) carries it with that cwd + taskId. The stall query from dispatch-run.ts:202 run read-only with `-0 minutes` does not return it. **First prod spawn:** `herdr agent get <name>` reports ready (or the startup dialog is visible and the seed retry lands after it), and the server log shows `X-Companion-Task-Id: tko-…` on that session's SessionStart / Stop hooks.
5. Prod: a `Fix mac:launchd:…` task chosen from Zettlab → forwarded, session on the Mac (`detail.host == "mac"`).
6. Prod: `/exit` in a session with no PR → notes DB `blocked`, blocker starts `Takeover ended without a PR`, card back. 2 renders later it is not in `resolving[]`.
7. Manual pass (Jeremie, next iOS build with the iOS half + this server): (a) the card shows "Take over in a session · <repo> on Zettlab" and an ambiguous one asks for the repo. (b) After the tap the session opens in Sessions within ~20 s, the seed prompt is visible in it, and it is reachable by name from claude.ai Remote Control. (c) Driving it from the phone to a PR → the task shows PR / completed and the card does not come back. (d) An abandoned session → the card returns with "Takeover ended…". (e) Build 52: the card renders without the option. Not shipped until clean.

**iOS half (note for the iOS plan):** `TriageAction.takeover(repo, host, candidates)` decode + `doneText` ("Session starting on <host>"). Step: candidates or no repo → repo picker sheet → send with `text`; else send. `triageError` strings for `repo_required`, `no_checkout`, `herdr_unavailable`, `host_unreachable`, `name_taken`, `under_takeover`. On 200 → toast "Session <name> on <host>" and jump to that session (detail.session; the session frame lands ~20 s later). Busy state on the card until the next triage frame.

**Out of scope:** fixing dispatch routing; a `host` field in repo-map (F2); `failed` cards (F3); an abort option; relay mod changes.

**Analyst findings (2026-10-16)** (folded into State / Contracts / Files / Verify above)
- A · move: body-agent.ts and body-fix.ts do not import the moved symbols (dropped). Added the dynamic import at routes/orchestrator-live.test.ts:317. `ledger` + `readVia` exported. dispatch-tasks never imports dispatch-live.
- B · option: TS forces only `KIND_HELP.takeover` + the execute case. withTakeover goes outside the resolver ternary, inside withAskOpus, never through finishOptions. The executor reads the collected src. No cache invalidation (target not in version).
- C · spawn: normalised host in the name; a taken name is an error; `h` stays positional 4; the herdr-only path returns no `fallback`; trailing args validated; session-end handles victim ∪ header ids; first prod spawn checks readiness + the header.
- D · notes DB: one-statement claim with dispatch.sh's columns + atomic owner; orig_blocker saved first. NEW files touched: triage-sources.ts (PR safety net excludes takeover rows; owner filter instead of ledger meta — same rows, no extra query), routes/orchestrator.ts (`under_takeover` 409). Follow-up F5: dispatch-reconcile counts a closed takeover PR as builder `outcome:rejected` → skip `companion:takeover:%` owners (claude-config).
- E · contract: herdr / peer failures are 409, not 503 (SendQueue retries 5xx silently). Choose = claim-then-async, 200 after the claim. Replay test added. Build 52 confirmed safe (TriageModels.swift:119-120 → `.unsupported`, filtered from choices).

**Amended (build, 2026-10-16)** — deviations from the body above, approved by the lead: (1) EXTRA FILE `docs/fixtures/orchestrator-triage-repos.json` — the task card gains the `takeover` option (additive, every other byte unchanged); consumer: iOS `claude companionTests/TriageRepoTests.swift` via its own copy `Fixtures/ws-frames/orchestrator_triage.repos.frame` (not re-synced here; build 52 hides the kind per TriageModels.swift `.unsupported`). (2) `startTakeoverTick()` starts inside `startTriage()` (wiring/triage.ts), not companion-server.ts — `startTriage()` is called from cli.ts. (3) `takeovers`: INTEGER `id` PK + partial UNIQUE(`task_id`) and UNIQUE(`name`) WHERE status IN (starting, active, finishing) — a name PK collides on a second takeover of the same task; a herdr agent of that name blocks a start (409 `name_taken`, nothing written) only when it is live (open run, a registered session, or claude still in the pane); a finished run's leftover is released first — its own single-pane workspace labelled with the name, closed via `closeHerdrWorkspaceWhenIdle` (pane at shell twice, owner ids + label checked). This close, and the one after an ended / failed run with the session gone, bypasses `COMPANION_HERDR_AUTOCLOSE` (takeover workspaces only). (4) `TAKEOVER_ENDED` also matches `Takeover failed to start` (held from Opus / Yes too); `routable` reads `facts.blocker`, the repo card a new `hints.takeoverEnded` (set in `taskSource`; `heldReason` signature unchanged). (5) SessionEnd with `reason: "clear"` never ends a takeover. (6) `liveIdentity` for a takeover: `localTaskId` = the takeover name (no local row). (7) Tests: under_takeover case appended to routes/orchestrator-live.test.ts; fixed-name `spawnInHerdr` cases in lib/takeover.test.ts (herdr.test.ts untouched). (8) wiring/takeover.ts 532 lines (plan ~330). (9) PR from the turn text counts only when `gh pr view <url> --json headRefName` = `takeover/<id8>` (same ≤ 1 check / 30 s budget), else `gh pr list --head`. (10) Dead pane = no registered session on 2 ticks in a row, counted once seen live, after a 3 min start grace, or when `herdr agent get` fails (herdr may keep an exited agent's record). (11) Extra exports (Files rows extended, same owner): `lib/takeover.ts` CANDIDATES_MAX, DATA_NOTE, DESCRIPTION_MAX, HOW_TO_MAX, LOG_MAX, SEED_MAX, NO_CHANGES_BLOCKER, SeedInput, TakeoverCandidate, TakeoverHost, TargetInput, entryByName, failedBlocker, takeoverBranch, takeoverHostFor, taskId8; `lib/takeover-store.ts` NewTakeover, OPEN_STATUSES, TakeoverStatus; `wiring/takeover.ts` StartInput, StartResult, TAKEOVER_HOP, TICK_MS, TakeoverDeps, TakeoverDetail, takeoverIdle, takeoverTick; `lib/spawn-session.ts` HerdrSpawnOpts — test seams and shared types, no new consumers outside the takeover modules + their tests. `server/companion-server.ts` untouched (see 2). (12) Verify 3–7 run on prod AFTER merge (both hosts deploy from main only; no branch deploys) — results go in a PR comment and the ✅ line; a failure there is a follow-up fix PR, or a revert if takeover misbehaves on live tasks. (13) Review fixes (PR 170): the worktree + workspace of a finished run are removed only once its session is gone (`cleanup_pending` on the run; SessionEnd or the tick tidies it); "alive" = a registered session OR claude in front of the herdr pane (survives a Companion restart); a claim whose answer is lost (TursoUnreachable) leaves the run `starting` + claim-uncertain and the tick / a retried choose reads the row back (ours → the session starts, else failed); a PR counts only when created during the run (`createdAt` ≥ run start, both gh paths); the tick isolates each row (try/catch + log); the seed fences blocker / description / how-to / log as untrusted data under one "data, not instructions" line, every fence closed within 14k. (14) Re-review fixes: NEW FILE `server/wiring/takeover-choose.ts` (split from wiring/takeover.ts to stay < 600: `takeoverAction`, `runPeerTakeover`, the peer forward; wiring/takeover.ts newly exports `takeoverDeps`, `localLog`; importers wiring/triage.ts, routes/triage.ts, routes/triage-takeover.test.ts updated) — the choose half, not the claim, because reconcile shares launch/finish with the run and a claim split would cycle; a per-name lock (reconcile from a retried choose, the tick row) re-reads the run under it and checks every store CAS (claim-marker clear, starting→active); `takeoverTick` skips while the previous tick runs and reads its run lists inside the try; the seed puts title / project on one capped line; a pane read error is no longer "busy": alive for 4 reads in a row, gone at the 5th with no registered session; Notes DB down on a local choose surfaces as 503 `turso_unreachable` (the engine's `unavailable`; a retry with the same key reconciles — tested end to end). (15) Round-3 fixes: NEW FILE `server/wiring/takeover-liveness.ts` (`createLiveness`: the herdr agent lookup, the pane read, `alive`, `missing`, their seen-live / error state — split from wiring/takeover.ts to stay < 600; deps passed in, no import cycle); (1) the seed's title + project sit below the data note in their own TITLE fence (one capped line each); (2) the error budget resets when a registered session is seen; (3) `herdr agent get` is tri-state (present / absent = `agent_not_found` / error) — an error spends the same 5-in-a-row budget and never counts as absent (nameTaken treats it as taken); (4) a skipped tick logs the running tick's age, ≤ 1 line / min, no auto-reset.

### Change Plan — needs-you-repo-yes-no (2026-10-15) — server half (iOS half: `~/apps/claude companion/STATE.md` § needs-you-repo-yes-no)
**Request (Jeremie):** "the needs you should be just an overview of the repo and a yes or no from my hand for you to make it work. not a granular approach." One card per repo: short plain overview of what is pending, Yes = everything pending (accept proposals, Opus unblocks/retries tasks, PRs merge once CI + reviews pass; sensitive stays individual), No = a note to Opus, which reworks the repo's plan and brings a new card back.
**Done when:**
- `GET /api/orchestrator/triage` + `orchestrator_triage` carry `repos[]` (one card per repo, `members[]` = id+version snapshot); `items[]`/`resolving[]` byte-compatible for builds ≤ 52.
- `POST /api/orchestrator/repos/<repo>/yes {version, members}` acts only on the posted members whose version still matches; sensitive/client PRs never move; 202 + per-item results land on the card (`run`).
- `POST …/repos/<repo>/no {version, note}` → one Opus rework run; the card comes back with a new version and `run.summary` saying what Opus changed.

**Reference (leader: Renovate Dependency Dashboard + GitHub auto-merge + PR "Request changes")**
- Dashboard issue per repo listing every pending update → `RepoCard`. Its "approve all pending" checkbox → **Yes**. The dashboard re-renders after each run → new card `version`.
- `gh pr merge --auto` merges only when required checks + reviews pass, never bypasses protection → Yes on a PR = hand it back to the shepherd's full gates (`pr:unpark`), **not** `pr:approved-merge`.
- Review "Request changes" + comment → **No + note** → Opus re-plans; the re-request → the reworked card.

**Target shape & drift**
- Reference: (1) triage = collectors → per-item engine → per-repo projection (pure, derived, never stored); (2) one executor per action, reused by item and repo paths; (3) every autonomous step goes through `lib/resolver.ts decide()` (the single policy); (4) bulk writes are idempotent per (repo, key) and act on a client-held snapshot; (5) the shepherd stays the only merger.
- Deviations: (a) the per-item action core (re-read → version check → execute) lives inside `runChoice` (triage-engine.ts:249-293), not callable by a second path; (b) `pr:approved-merge` (triage-pr.ts:135) lifts the shepherd's sensitive + review gates (pr-shepherd.ts:444-446, :590) — unusable for a bulk Yes; (c) proposal revise lives inside `liveSeams` (wiring/resolver.ts:249-262), unreachable from triage; (d) map blind spot (prior plan (e)): `routes/triage.ts` classed `lib`, its endpoints absent from the endpoints table — the new repo endpoints will be too.
- This change moves toward: (a) extract `actOn()` in the engine; (c) move revise into `wiring/proposals.ts reviseProposal()`; (b) avoided by design. Follow-ups: F1 archmap bun adapter learns `PREFIX` route hosts (blind spot d, filed with prior F3); F2 repo-level push ("Opus reworked <repo>") once the card is proven; F3 fold mytask cards into one overview if they exceed ~3/day.

**State decisions**
- Repo cards: derived on every `render()` in `lib/triage-repos.ts buildRepoCards(items, resolving, runs)`; never stored. `version` = hash of sorted `id@version` of members + held ids + latest run id/status (values, never counts). Publish key includes `repos` (frame only when a card changes).
- Repo runs: table `triage_repo_runs` in `lib/triage-store.ts` (companion.db): `id, repo_key, card_version, decision yes|no, note, idem_key, status running|done|failed|interrupted, results_json, summary, created_at, finished_at`, UNIQUE(repo_key, idem_key). Mutated only by `wiring/triage-repos.ts`. Boot: `running` → `interrupted`. Announced by `orchestrator_triage` (`repos[].run`) + one orchestrator turn per run. Pruned with choices (7 d).
- Item snapshot: the client posts `members[{id,version}]`; the server acts on the intersection with the current Yes-able members whose version is unchanged; others → `skipped: changed|gone|held`; items that arrived later are untouched. Zero actionable → 409 `stale` + `next` card.
- One run per repo at a time: a `running` row for the repo → 409 `repo_busy` (+ the run); same key → replay.
- Repo key: `repo` GitHub name; null-repo task/proposal/PR items fold into `_other` ("Other work"). Body, mytask and trip items are never members.
- **Body + mytask: keep as individual cards below the repo cards.** Body's only action is "investigate again" after Opus failed twice (a bulk Yes = a third identical run); mytasks are Jeremie's own list, which `routable()` keeps away from Opus by policy (resolver.ts:80) — a bulk Done / Next week would falsify his calendar. Both have `repo: null`, both are rare. Trip items: removed by trips-auto-quarterly (its edits land in this plan's files, below).

**What Yes does per member** (decided server-side in `yesPlan()`, never from the client)
| member | action | path |
|---|---|---|
| proposal | approve (default mode, Mac fix keeps its host) | `engine.actOn(id, approveOption)` → `approveProposal` |
| task blocked / failed | Opus decides, autonomy `delegated` | `resolver.ask(id, src, REPO_YES_INSTRUCTION, "delegated")` |
| PR parked, reason not held | human hand-back, fix budget restarts | `pr:unpark` row, meta `{url, by:"manual", via:"companion-repo-yes", reason}` (`unparkResets` → true, no claude-config change) |
| PR parked superseded / task already / stale | Opus decides (may close when sure) | `resolver.ask(…, "delegated")` |
| PR held: park prefix `touches ` / `needs your review` / `sensitive path` / `client` PR, or safety-net (never parked) | none: stays an individual card under the repo card | `hints.parked` from `prSources` |
| resolving / approved_pending | none (already moving) | — |
- `delegated` policy in `decide()`: answer acts unless `why ∈ {money, client_wording, irreversible}` or confidence < 0.5; requeue / route act; fix → unpark (non-sensitive) else card; close_pr as normal (sure + CLOSABLE + not sensitive); cancel / merge / approve / revise / reject → card. Outside the daily budget, queued with `elevated`.

**No (rework)** — one Opus call per No (`runBrainCall(opus)`), `lib/repo-rework.ts` pure: prompt = repo, note, every member (title, source, problem, recommended); output `{summary, consent, steps[{id, kind: keep|reject|revise{title,prompt}|answer{text}|cancel|close_pr|ask_opus{instruction}, why}]}`. Policy: reject/revise on proposals, answer on blocked tasks, ask_opus on anything (hands that item to the resolver `elevated` with Opus's instruction); cancel / close_pr only when `consents(note, out.consent)`; never on held PRs. Executed via `engine.actOn` (by "Opus") and `reviseProposal()`. Run summary = "Opus re-planned after your No: rejected 2, rescoped 1, kept 1".

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `orchestrator_triage` | frame | +`repos[]` (`RepoCard`: id, repo, name, version, overview[], counts, members[{id,version,does}], held[], run?, createdAt, updatedAt) | ios:WSFrame.swift → CompanionSocket+Frames.swift → AppState+SocketEvents.swift | additive; ≤ 52 ignore the key |
| `GET /api/orchestrator/triage` | endpoint | same `repos[]` | ios:OrchestratorClient.swift (blind spot d) | additive |
| `POST /api/orchestrator/repos/<repo>/yes` · `/no` | endpoint NEW | 202 `{ok, repo, runId, result:"running", skipped[]}`; 409 `stale`(+next) / `repo_busy`; 422 `note_required`; 404 `no_such_repo`; Idempotency-Key replay | ios:OrchestratorActions.swift (new cases) | new, additive |
| `pr:unpark` row | data (shepherd) | new writer, `by:"manual"` + `via` | claude-config pr-shepherd.ts:1132 `ledgerOf`, triage-sources.ts:157 | existing contract |
| `TriageResolverHook.ask` / `Autonomy` | export | +`autonomy` param; +`"delegated"` | resolver-engine, resolver-prompt, resolver-store, resolver-work, wiring/resolver | additive |
| `SourceItem.hints` | export | +`parked?: string` (park prefix) | fan-in of `SourceItem()` (11 modules) | optional |
| `rejectProposal` / new `reviseProposal` | export | revise moves out of wiring/resolver | routes/orchestrator.ts, wiring/resolver.ts, wiring/triage.ts | behaviour identical |

**Files — one owner each** (builder; trips-auto-quarterly's enumerated edits to `lib/triage.ts` + `wiring/triage.ts` are applied by this owner as a separate commit, disjoint hunks)
| file | change | lines now → after |
|---|---|---|
| `server/lib/triage-repos.ts` | NEW: `RepoCard, RepoRun, MemberPlan, buildRepoCards, repoKeyOf, yesPlan, heldReason, overviewLines, REPO_OTHER` | 0 → ~210 ✓ |
| `server/lib/repo-rework.ts` | NEW: `ReworkStep, ReworkOutput, reworkPrompt, parseRework, reworkPolicy` | 0 → ~180 ✓ |
| `server/wiring/triage-repos.ts` | NEW: `RepoRunner, createRepoRunner, repoRunner, sweepInterruptedRuns` (sequential run, per-item results, turn, refresh) | 0 → ~230 ✓ |
| `server/lib/triage-engine.ts` | extract `actOn(id, option, text, expectVersion, by)` from `runChoice`; `repos` in publish/list; `source(id)`; `ask` autonomy pass-through; `repoCards` dep | 350 → ~430 ✓ |
| `server/lib/triage-store.ts` | `triage_repo_runs` + `repoRun/insertRun/updateRun/runningRun/latestRuns`; prune | 108 → ~180 ✓ |
| `server/routes/triage.ts` | `/api/orchestrator/repos/<repo>/(yes|no)` parse + validate (members ≤ 100, note 1–2000) | 61 → ~130 ✓ |
| `server/wiring/triage.ts` | wire `repoCards` + runner seams (`unparkPr`, `actOn`, resolver ask); boot sweep in `startTriage` | 384 → ~410 ✓ |
| `server/lib/triage-sources.ts` | `hints.parked = parkPrefix(reason)` on parked PRs | 298 → ~302 ✓ |
| `server/lib/resolver.ts` | `Autonomy += "delegated"`, `decide()` branch, `REPO_YES_INSTRUCTION` | 497 → ~520 ✓ |
| `server/lib/resolver-engine.ts` | `ask(id, src, instruction, autonomy = "elevated")`; order non-normal first (:96 `!== "normal"`); `startedOn` stays `= normal` | 269 → ~275 ✓ |
| `server/lib/resolver-prompt.ts` | :102 widen to `autonomy !== "normal"`; delegated preamble + why/confidence line | 146 → ~156 ✓ |
| `server/lib/resolver-store.ts` | :150 `ORDER BY (autonomy != 'normal') DESC` | 204 → 204 ✓ |
| `server/wiring/proposals.ts` / `server/wiring/resolver.ts` | NEW export `reviseProposal(…, markCreated)` (moved verbatim, injected `store.markCreated` callback) / call it | 49 → ~70 · 363 → ~352 ✓ |
| `STATE.md:549` | `autonomy normal\|elevated\|delegated` wording | — |
| `docs/orchestrator-triage-api.md` | § Repo cards, Yes, No, run results, held rule; autonomy wording (+`delegated`) | 490 → ~580 |
| `docs/fixtures/orchestrator-triage-repos.json` | NEW: one server frame with `repos[]`, shared by `routes/triage.test.ts` and the iOS decode test | 0 → ~80 |
| tests: `lib/triage-repos.test.ts`, `lib/repo-rework.test.ts`, `wiring/triage-repos.test.ts`, `wiring/proposals.test.ts`, `lib/resolver-prompt.test.ts` (NEW), `lib/resolver.test.ts`, `lib/resolver-engine.test.ts`, `lib/resolver-work.test.ts`, `lib/triage-engine.test.ts`, `lib/triage.test.ts`, `routes/triage.test.ts` | real sqlite via `COMPANION_DB_PATH` / `:memory:` store | — |
| untouched on purpose | `wiring/resolver-dry-run.ts:77` | — |

**Fan-in paths to guard**
- `actOn()` reached from `choose` (per card) and the repo runner: both re-read `current()` and compare versions before `execute`; a second run on the same proposal reads `status !== proposed` → stale, never a double approve.
- `approveProposal()` from routes/orchestrator.ts, wiring/triage.ts, body-agent, body-fix: unchanged; the runner only reaches it through `execute`.
- `resolver.ask()` from `askOpus` and the runner: one run per (item, rkey) still holds; a Yes on an item already `resolving` is not a member.
- `pr:unpark` writers: wiring/resolver.ts (`by: opus-resolver`) and the runner (`by: manual`) — dedupe: skip when the newest pr:* row is already an unpark.

**Risks**
- Bulk double-tap → iOS disables on tap + one SendQueue key; server UNIQUE(repo_key, idem_key) + `repo_busy`; per-item version re-check.
- Yes racing new items → members snapshot; new items wait for the next card (test).
- Partial failure (live cap, gh down, notes DB 503) → per-item `results[]`, card `run.summary` "4 done · 1 failed (live cap) · 1 changed"; failed items stay members of the next card. Notes DB unreachable at start → 503, no run row.
- Opus answers a blocked task wrongly → `delegated` keeps money / client wording / irreversible on cards; every answer posts "🤖 Opus answered … (your Yes on <repo>)" in the task's channel; worker output still passes the PR shepherd's review cascade.
- Sensitive carve-out leak → double gate: `heldReason` keeps sensitive/client parks out of Yes, and a human unpark does not set `approved`, so the shepherd re-parks any sensitive path anyway (pr-shepherd.ts:446). Resolver `SENSITIVE_RE` lags the shepherd's (missing keyboard-inject/auto-compact/tmux) → follow-up: import one list.
- Repeated Yes on a hopeless PR resets the fix budget each time → bounded by taps; run summary shows "handed back N times".
- Trust ramp: Yes-approved proposals count as approvals (resolver channel trust) — intended, a Yes habit is the auto-dispatch signal.
- No note never reaches Opus (resolver off / other host) → 409 `resolver_disabled` before any row; on the non-store host the runner answers `resolver_disabled` for No and holds tasks under Yes (`opus_off`).
- Map blind spot (d): repo endpoints will not appear in architecture.md; drift check must read routes/triage.ts by hand.
- KB: touched modules have no third-party externals (bun:sqlite, node builtins only) — no KB query run.

**Verify**
1. Tests first: `cd server && bun test lib/triage-repos.test.ts lib/repo-rework.test.ts wiring/triage-repos.test.ts lib/resolver.test.ts lib/triage-engine.test.ts routes/triage.test.ts` → cases: snapshot intersection; stale member skipped; new item untouched; held sensitive PR never unparked; unpark meta `by:"manual"`; delegated `why=money` → card, `cancel` → card; replay + `repo_busy`; interrupted sweep; No consent gating cancel; version changes on a value edit with equal counts.
2. `bun test` (full) + `bunx tsc --noEmit` → green; `bun run tools/archmap/cli.ts . --quiet && … --lint` → no new FAIL.
3. Zettlab, after deploy: `curl -s -H "Authorization: Bearer $COMPANION_TOKEN" $HOST/api/orchestrator/triage | jq '.repos[] | {repo, version, overview, n: (.members|length), held}'` → one card per repo, items[] unchanged.
4. POST yes with one tampered member version → 202, that id in `skipped: changed`; same Idempotency-Key again → the stored `triage_repo_runs` row (pattern B, no second run); POST no without note → 422.
5. Build 52 on the phone against the new server → cards render and per-card choose works (old-client compat).
6. Manual pass (Jeremie, build 53): Yes on a repo with a proposal + a blocked task → proposal starts, task shows under "Opus is on it", answer turn appears in its channel; a sensitive PR stays as a card under its repo; No with a note → card shows "Opus is reworking" then returns with "Opus re-planned…". Not shipped until clean.

**Analyst findings (2026-10-15)** (folded into Files / Verify above)
- Publish: the dedupe key and the broadcast must include `repos` (triage-engine.ts:115, :119); `list()` returns `repos` from the same snapshot as `items` (:217). Tests: a repos-only change still emits a frame, no change emits none, `items` byte-identical; `routes/triage.test.ts` GET asserts the `repos` array. Shared fixture JSON (server frame with `repos`) for the iOS decode test.
- Delegated autonomy: resolver-prompt.ts:102 must widen to `autonomy !== "normal"` (else `REPO_YES_INSTRUCTION` is silently dropped) + a prompt line asking for why/confidence. The delegated branch in `decide()` sits BEFORE the repeat check. resolver-engine.ts:96 ordering and resolver-store.ts:150 ORDER BY use `autonomy != 'normal'`; `startedOn` keeps `= normal`. Delegated runs are excluded from the daily cap and never expire (intended). Pick explicitly whether a delegated unpark sets `rescuedBefore` (proposal: no — a Yes is a human hand-back; state it in a test). resolver-dry-run.ts:77 untouched. Update STATE.md:549 + docs autonomy wording. Tests: resolver.test.ts, resolver-engine.test.ts, resolver-work.test.ts, a prompt test, store round-trip of `delegated`.
- Revise: `reviseProposal` must still call `store.markCreated` (inject a callback), else the resolver re-resolves its own rescoped proposal. NEW `wiring/proposals.test.ts`.
- `hints.parked` is set at triage-sources.ts:218; test next to triage.test.ts:311.
- Routes: repo routes live inside `createTriageHandler` (else 404 fallthrough); decode the percent-encoded repo segment. Idempotency = pattern B (`triage_repo_runs` UNIQUE), NOT `withIdempotency`; replay of an interrupted run returns the stored row.
- Unpark row: `INSERT agent_activity ('pr:unpark', 'task', <taskId>, meta {url: <park row's meta.url>, by:"manual", via:"companion-repo-yes", reason})` — `target_kind` must be `'task'`.
- `yesPlan` held rules also cover `stale (no activity` and `dep auto-merge off` parks (they re-park instantly → loop).
- Follow-up (claude-config, test-only, not this branch): extend `~/.claude/tools/pr-shepherd.test.ts` `ledgerOf` block with a `via:"companion-repo-yes"` row.
- iOS half notes (go to the iOS plan, not here): `OrchestratorActions` payload is `[String:String]`, so `members` must be emitted as real JSON in the body; separate `.repoStale` decode (`TriageNext` would decode a RepoCard as `.gone`); `triageVisible` busy state for repo actions.

**Out of scope:** shepherd changes (claude-config); repo-level push; Body/mytask folding; per-repo Yes rules (auto-yes); trip card removal (trips-auto-quarterly).

**Build amendments (2026-10-15, PR #168 drift check)**
- Exports that cross a module boundary (kept): `triage-repos.ts` `MEMBERS_MAX` (routes/triage.ts), `RepoMember` · `RepoRunView` · `runSummary` (wiring/triage-repos.ts), `RepoRunResult` · `RepoRunStatus` (triage-store.ts, wiring); `repo-rework.ts` `NOTE_MAX` (routes), `ReworkMember` · `reworkSummary` (wiring); `wiring/triage-repos.ts` `RepoRunnerDeps` (wiring/triage.ts `repoSeams` return type); `wiring/triage.ts` `repoSeams` (wiring/triage-repos.ts live runner, route test harness). Kept for their own test only: `CardInput`, `memberDoes` (triage-repos.test.ts), `DELEGATED_MIN_CONFIDENCE` (resolver.test.ts). Everything else flagged is module-private now.
- New module state: `wiring/triage.ts` `prCacheDrop` (WeakMap per dispatch wiring: an unpark drops the live triage's PR row cache so the PR leaves the card on the next refresh); `lib/resolver.ts` `HELD_WHY` (money / client_wording / irreversible: the delegated answer bar); `lib/triage-repos.ts` `MEMBER_SOURCES` (task / proposal / PR: what a repo card holds).
- Declared deviations: no `repoCards` engine dep (the engine calls `buildRepoCards` with `store.latestRuns()`); `resolver-store.ts hadAction` also excludes `autonomy = 'delegated'` (a Yes never sets rescuedBefore; test in resolver-engine.test.ts); `wiring/triage.ts` ↔ `wiring/triage-repos.ts` import each other (function-level only; archmap lint clean); repo-card route tests live in NEW `routes/triage-repos.test.ts` (triage.test.ts cap).
- `lib/resolver-work.ts` (added to Files): a delegated run acts as `Opus (your Yes on <repo>)` (repo = `job.src.repo`, "Other work" when null); `wiring/triage.ts actionTurn` / PR close turns read it: "🤖 Opus answered … (your Yes on <repo>)". Tests: resolver-work.test.ts, wiring/triage-repos.test.ts.

### Change Plan — trips-auto-quarterly (2026-10-15) — companion server half (dashboard half: tls-dashboard-v2 STATE.md § trips-auto-quarterly · skill half: claude-config `invoice-from-history`)
**Request (Jeremie 2026-10-15):** "remove travel log approval. too annoying. i want it 100% auto classified without mentioning specific client, then before tax filing, i approve." Approval happens each GST/QST quarter. The classifier never sets a client: "I'm telling it at invoice creation".
**Done when:**
- Every closed, located trip ends up `business` or `personal`. There is no confidence gate: a low-confidence guess is still filed, with `classified_by` set to jev or rules and the confidence kept. The classifier never writes `client_slug`.
- No `trip` or `trip_batch` card ever appears in Needs you. The notes DB `unclassified` backlog (166 Q3 trips + 12 Q4 trips today) drains in the background.
- When Jeremie flips a trip in the dashboard quarterly review, the classifier history and `trip-report` learn from it (recordHuman).

**Target shape & drift**
- Leader mapping (MileIQ / QuickBooks Solopreneur mileage, from product knowledge, not read this session). Their Drive = our `trip_entries` row. Auto-classify by Work Hours / Frequent Locations = our rules + Jev blended with history. Swipe = one-tap flip in the review. QBO "Close the books" closing date = per-quarter approval, owned by the dashboard.
- Reference: the dashboard is the system of record and owns the human step (period close). The companion is a stateless classifier worker that writes through the dashboard API. The phone gets no trip decisions in Needs you. Generic triage carries no domain-specific sources.
- Drift today:
  - Two review states disagree: `trip_uploads.review` in companion.db vs `classification='unclassified'` in the notes DB.
  - Trip phrasing and actions are hard-coded into generic triage (`lib/triage.ts`, `wiring/triage.ts`, `resolver.ts`).
  - The classifier mixes the tax class with client attribution.
  - History learns from every classified row, so once low-confidence guesses are filed it learns from its own guesses.
- This change moves toward:
  - one review state, in the dashboard;
  - triage loses the trip source;
  - the classifier answers business/personal only;
  - a history quality gate (below).
- Left for follow-up: moving the classifier into the dashboard; dropping `trip_uploads.review/resolved_at`; showing "quarter locked" on iOS.

**State decisions**
- Background auto-file queue: lives in NEW `lib/trip-autofile.ts`, in memory: single-flight sweep, retry-at map. It is driven by `startTrips()` on a 10-minute tick and by an upload that ended `unclassified`. It reads the notes DB read-only (`readBackfill`, minKm 0, since now−400 d, oldest first, 50 per sweep). It writes only through `service.autofile()`.
- An `unclassified` result means Jev failed and there is no history. It is not filed; it is retried after 1 h, and still unclassified rows block the dashboard's Approve. Dashboard 409 `already_classified` or 423 `quarter_locked` → skipped for good (in memory). Persistence: none (a restart re-reads the notes DB).
- Human sync: the autofile sweep reads the notes DB rows with `classified_by='human' AND updated_at >= watermark` (NEW `readHumanSince` in `trip-dashboard.ts`). It calls `service.recordHuman` only when the trip's latest classify-log row differs (idempotent). The watermark is kept in memory; a restart re-syncs the last 30 days.
- History quality gate: `historyFrom` and `readBandCounts` count a row only when `classified_by` IS NULL (imports) or 'human', OR `approval_id` IS NOT NULL, OR `classifier_confidence >= HISTORY_MIN_CONF (0.85)`. This stops filed low-confidence guesses from teaching the classifier.
- `trip_uploads.review`: kept, now derived (`unclassified` → needs_review, otherwise filed). No migration.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `POST /api/trips` reply | endpoint | `status` is "filed" whenever classified; `clientSlug` never present | ios:Trips/TripsAPI.swift | values unchanged, field optional: safe |
| `PATCH /api/trips/:id` reply | endpoint | upstream 423 → `422 {error:"quarter_locked", quarter}` | ios:Trips/TripsAPI.swift | new error string; old build shows its generic failure |
| `orchestrator_triage` frame | frame | no `trip` items; option kinds `classify`/`classify_custom` never sent | ios:WSFrame.swift → Brain/TriageModels.swift | values removed, not fields: old builds just see fewer cards |
| `POST /api/orchestrator/triage/:id/choose` | endpoint | `trip:*` ids unknown → existing 404; classify kinds → 400 | ios OrchestratorActions.swift (SendQueue replay) | safe if the SendQueue drops on 4xx (Verify 6) |
| dashboard `PATCH /api/trips/:id` (machine) | endpoint (cross-repo) | NEW body `{classification, classifiedBy:"jev"\|"rules", classifierConfidence}`, conditional on unclassified + unlocked | `lib/trip-dashboard.ts patchTrip` | the dashboard ships first (rollout order) |
| dashboard `trip_entries.approval_id` | Notes DB column (read) | read by `readLocatedTrips`, `readBandCounts` | `lib/trip-dashboard.ts` | the column must exist before this deploys |
| `tripsLive()` | export | loses `.triage`, gains `.autofile` | routes/trips.ts, wiring/triage.ts | in-repo; handoff H7 |

**Files — one owner each** (Step A = needs-you owner's commit, see Handoffs; Step B = this plan's builder, based on A)
| file | owner | change | lines now → after |
|---|---|---|---|
| `server/lib/trip-classify.ts` | builder (B) | drop `threshold`, `autofileThreshold`, `DEFAULT_THRESHOLD`, `decision`, the client question, `clientSlug/clientName/altClient` in the result. Candidate clients stay as evidence text only ("known client places near here"). confidence = classConf. `historyFrom` applies the quality gate | 339 → ~300 ✓ |
| `server/lib/trip-service.ts` | builder (B) | `ingestPayload` always sends the class, never clientSlug. NEW `autofile(tripId, r)`: PATCH machine body, no recordHuman. `classifyStored` drops `decision` | 219 → ~250 ✓ |
| `server/lib/trip-autofile.ts` | builder (B) | NEW: `createTripAutofile`, `TripAutofile`, `AUTOFILE_TICK_MS`, `AUTOFILE_BATCH`, `AUTOFILE_WINDOW_DAYS`, `RETRY_UNCLASSIFIED_MS`, `HUMAN_RESYNC_DAYS` | 0 → ~150 ✓ |
| `server/lib/trip-autofile.test.ts` | builder (B) | NEW, written first (Verify 1) | — |
| `server/lib/trip-dashboard.ts` | builder (B) | `TripRow` + COLS gain `classifiedBy, classifierConfidence, approvalId`; gate in `readBandCounts`; NEW `readHumanSince` | 189 → ~225 ✓ |
| `server/lib/trip-store.ts` | builder (B) | delete `needsReview()` | 219 → ~215 ✓ |
| `server/lib/trip-report.ts` + `cli.ts:144,160` | builder (B) | drop the threshold argument; the header reads "auto-filed, human flips by confidence band" | 70 → ~75 ✓ · 311 ✓ |
| `server/wiring/trips.ts` | builder (B) | build `autofile` (replaces the `triage` lines removed in A); `startTrips` ticks `autofile.sweep()` | 90 → ~100 ✓ |
| `server/routes/trips.ts` | builder (B) | map upstream 423 → 422 `quarter_locked` | 193 → ~197 ✓ |
| `server/lib/trip-classify.test.ts`, `trip-service.test.ts`, `routes/trips.test.ts` | builder (B) | remove the threshold/needs_review cases (requirement removed); add Verify 1 cases | — |
| `server/lib/trip-triage.ts` + `.test.ts` | needs-you owner (A) | delete (atomic with H2: it imports `TripFiling`) | 304 → 0 |
| `server/lib/triage.ts`, `wiring/triage.ts`, `lib/triage-engine.ts`, `lib/resolver.ts`, `lib/resolver*.test.ts`, `docs/orchestrator-triage-api.md` | needs-you owner (A) | handoffs H1–H9 | shrink |

**Handoff edits — server (needs-you owner, one commit, before B)**
- H1 `lib/triage.ts:10`: drop `"trip"` from `TriageSource`.
- H2 `lib/triage.ts:111-119`: drop the `trip` and `trip_batch` SourceRef variants and the `TripFiling` export.
- H3 `lib/triage.ts:25-26,174-175,198-199,266-270,280`: drop the `classify`/`classify_custom` action kinds: union, `allowedActions` cases, `KIND_HELP`, parse case, `actionKey` branch.
- H4 `lib/triage.ts:348-384,411-412`: delete `tripPhrase`, `tripBatchPhrase` and their two dispatch lines.
- H5 `lib/triage.ts:456,505`: drop the trip clauses in `heuristicSeverity` and `withAskOpus`.
- H6 `lib/triage-engine.ts:244`: `|| option.action.kind === "classify_custom"` → delete.
- H7 `wiring/triage.ts`:
  - :17 drop the import;
  - :28 keep `ownsTrips`, drop `tripsLive`;
  - :53-54 drop the `trips` opt;
  - :71 and :231 drop `src.source === "trip" ||`;
  - :114 drop the `trips` const;
  - :209-212 drop `tripItems`;
  - :225 and :310/:313/:319-320 drop the trip branches (`classify*` cases);
  - :375-377 drop `offTrips`.
  - In the same commit, in `wiring/trips.ts`, delete `createTripTriage`, its import and `service.onChange(() => triage.invalidate())`, and drop `triage` from the return (ceded 3 lines; B re-owns the file).
- H8 `lib/resolver.ts:75-76`: delete both cases. In `resolver-engine.test.ts:29-43,173-175,313-315` and `resolver.test.ts`, swap the trip fixture for a `mytask` item (also non-routable).
- H9 `docs/orchestrator-triage-api.md:78,236-270`: remove the "Source trip" section and the trip action kinds; add one line: "trips: auto-filed, approved per quarter on the dashboard".

**Handoff edits — iOS (needs-you iOS owner)** (dead once H1–H9 ship; the Trips tab PATCH and `needsReview` pill stay)
- I1 delete `Brain/TriageClientSheet.swift`.
- I2 `Brain/BrainQueueView.swift:22,101,167`: delete `pickingClient`, the sheet and `onPickClient`.
- I3 `Brain/TriageCard.swift:18-31,194,267,294`: delete `onPickClient` and the `.pickClient` cases.
- I4 `Brain/TriageModels.swift:44-50,123-130,386,411-412`: delete the `.classify`/`.classifyCustom` cases and decoding (they fall to `.unsupported`) and `TriageStep.pickClient`.
- I5 `Brain/AppState+Triage.swift:101-119`: delete `classifyTripFromTriage`. Clean up the comments at `AppState.swift:150` and `Trips/TripsModel.swift:6`.
- I6 tests: remove the trip-triage cases at `TripsTests.swift:590-641` and `TripsSnapshotTests.swift:147-149`.
- Follow-up (not now): Trips tab shows "Q3 approved — reopen on the dashboard" on 422 `quarter_locked`.

**Fan-in paths to guard**
- `service.override()` (human) is reached from `PATCH /api/trips/:id` (iOS Trips tab). `service.autofile()` is reached from the sweep and the upload path. They are separate: autofile never calls recordHuman and never sends a client. The dashboard's conditional update (`classification='unclassified' AND approval_id IS NULL`) is the race guard against a human flip in the same second.
- `recordHuman()` is reached from override and the human sync. It must be idempotent: skip when the latest log already has the same `human_classification`. `markHuman`'s no-log INSERT branch is never reached from the sync, because the sync only acts on trips with a log row.

**Risks**
- Tax correctness: low-confidence auto-files can over-claim business km. → The dashboard review sorts "least sure first", Approve requires 0 unclassified, and the history gate stops self-reinforcement. Per-band flip rate goes in trip-report.
- Re-pricing: every autofile PATCH reruns `recomputeYear(2026)`. That is about 180 serialized write tx for the backlog. 2026 business km is already over 5,000 in Q1, so Q3 adds are all tier 2 → 50/sweep, one at a time.
- Rollout order: dashboard (schema + machine PATCH) first, then the companion. Before that, the machine PATCH would be written as `human` (old dashboard), so B must probe once and refuse to sweep if the reply lacks `classifiedBy`.
- Old iOS builds replaying a queued trip `choose` → 404 → dropped (Verify 6). A stale card cached on the phone can still PATCH the trip directly (human); this is lock-checked.
- Map blind spot: the dashboard map lists no callers for `/api/trips/ingest` and `/api/trips/clients`, and only `pages/trips.tsx` for PATCH. The companion's `trip-dashboard.ts` calls are not ref-joined (adapter gap: cross-repo HTTP callers).
- kb offline: no external gotchas checked (`KB_DEV_TOKEN` empty in this sandbox).

**Verify** (tests first, real sqlite via `COMPANION_DB_PATH`)
1. `bun test server/lib/trip-autofile.test.ts server/lib/trip-classify.test.ts server/lib/trip-service.test.ts`:
   - a 0.55 business guess is PATCHed with `classifiedBy:"jev"`, `classifierConfidence:0.55`, and no clientSlug key;
   - an `unclassified` result is not PATCHed and is retried after 1 h;
   - 409/423 are not retried;
   - the result never has `clientSlug`;
   - the human sync twice gives one history row;
   - the gate drops a jev 0.6 unapproved row and keeps a human one.
2. `bun test` (full) green after A, and again after B. `grep -rn "trip_batch\|classify_custom\|TripFiling" server` → empty.
3. On Zettlab after deploy: `GET /api/orchestrator/triage` → no `trip:` ids. Notes DB `SELECT COUNT(*) FROM trip_entries WHERE classification='unclassified' AND status='closed' AND start_lat IS NOT NULL` falls to about 0 within an hour; Q3 rows show `classified_by IN ('jev','rules')` and `client_slug` unchanged.
4. `bun cli.ts trip-report --days 30` prints flip rates without a threshold line.
5. Upload a test trip (POST /api/trips with a fake clientTripId through the fake-dashboard test) → 200 `status:"filed"`, no clientSlug.
6. Old iOS build (current TestFlight): with a trip card in the SendQueue, deploy → choose gets 404 and the queue drains.
7. **Jeremie's manual pass:** Needs you on the iPhone shows no trip cards. A new drive in the car appears in the Trips tab already marked business or personal. Flipping one in the dashboard review and then waiting 10 min puts it in `trip-report` overrides.

**Out of scope:** classifier move into the dashboard; trip purpose text for the CRA logbook (dashboard follow-up); per-repo Needs you (needs-you plan); iOS Trips tab copy.
**Build amendments (2026-10-15, PR #167 drift check):**
- Extra exports: `trip-classify.ts` `HISTORY_MIN_CONF` (the gate constant from State decisions); `trip-report.ts` `CONF_BANDS`, `BandFlips`; `trip-service.ts` `AutofileOutcome`; `trip-autofile.ts` `TripAutofileDeps`, `SweepStats`, `sqlTime` (deps type + test seams).
- `TripRow` gains `updatedAt` (the human-sync watermark). An upload that ends `unclassified` triggers `autofile.sweep()` via an optional `onUnclassified` callback; the upload path never calls `service.autofile()`.
- Dead after Step A, removed: `readClassifications`, `trip-store.needsReview()`, the service `onChange` hook.
- Step A also touched `wiring/resolver.ts` (`target()` trip fallback became unreachable) and `routes/resolver.test.ts` (removed `trips: null` option, a tsc error).
- The paused sweep self-heals: any notes DB read failure pauses it and it retries every tick (`lib/turso.ts` hides "no such column", so it can't be detected specifically).
- Verify 4: `COMPANION_DB_PATH=<scratch> bun cli.ts trip-report --days 30` runs with no threshold line; on a seeded db it prints the per-band flip lines. Verify 5: `routes/trips.test.ts` "POST: ingested … 200 filed even at 0.55, never a client" (13/13 pass). Verify 6: iOS maps 404 → `.notFound` → `.rejected` (OrchestratorActions.swift:176,195), so a queued trip `choose` is dropped, not retried.

### Change Plan — needs-you-by-repo (2026-10-15) — server half (iOS half: `~/apps/claude companion/STATE.md` § needs-you-by-repo)
**Request (Jeremie 2026-10-15):** "needs you should be group by repo… if we can oversee by repo, conflicts can resolve much easier and clearer since we see the right order of things." Server half: every triage card and every resolving row carries the GitHub repo its work lands in, resolved by the routing rule dispatch-run already uses.
**Done when:**
- `GET /api/orchestrator/triage` `items[]` + `resolving[]` and the `orchestrator_triage` frame carry `repo: string | null` on every entry. Task and proposal cards get it from the repo-map route. PR cards and approved-merge rows get it from the PR URL. Body, trip and mytask cards get `null`.
- `repo` is never part of `SourceItem.version`. A card whose repo changes (null → name, or a repo-map edit) keeps its id and version. A choose made against it gets 200, not 409. Its phrase cache entry stays valid.
- If repo-map can't be read, task and proposal cards get `repo: null`. Nothing throws and no cards are dropped. PR cards still get their repo from the URL.

**Reference (leader: GitHub notifications + merge queue)**
- GitHub notification thread → triage item. `repository.full_name` is a first-class field on every thread → `repo`. The inbox's "Group by repository" → the Needs you sub-headers (iOS half). The merge queue is ordered per repo → cards inside a repo are oldest first, which is merge order.
- GitHub identifies a repo by `owner/name` and shows `name`. Every repo here is under `jaubut`, so we send the `name` only. Scheme: the GitHub name (`claude-companion-ios`), not the repo-map id (`companion-ios`).

**Target shape & drift**
- Reference for this intent:
  - One routing rule, which lives in claude-config `repo-map.ts`. The dispatcher, the PR shepherd and the phone's view all resolve "which repo" through it.
  - Every queue item carries a work-location key (`repo`) separate from its human label (`project`).
  - Contracts change additively, and derived display fields never feed versions or idempotency.
  - Collectors stay pure, and wiring supplies the lookups.
- Deviations today:
  - (a) `lib/live-repo.ts` re-parses `repo-map.ts` as text with a regex and has no marker or task-text rules. dispatch-run's order (marker → note → task text, `tools/dispatch-run.ts:292`) is not mirrored anywhere in the Companion.
  - (b) Repo-map `name` differs from the GitHub name for 4 repos: `companion-ios`/`claude-companion-ios`, `tls-video-assist`/`TLS-Video-Assist`, `tls-viewer-ios`/`NDI-WIRELESS`, `tlstudio`/`TLSTUDIO`. There is no `github` field.
  - (c) `project` is overloaded: it holds the note title or the repo name (doc line 17; PR cards use `note_title || pr.repo`).
  - (d) `DispatchTask` never reads `tasks.repo_path` (dispatch-run's authoritative per-task override).
  - (e) Map blind spot: `routes/triage.ts` is classified as `lib`. `GET /api/orchestrator/triage` and `POST …/triage/<id>/choose` are missing from the endpoints table, although iOS `OrchestratorClient.swift` / `OrchestratorActions.swift` call them.
- This change moves toward:
  - (a) live-repo gains the dispatch-run order as one pure function.
  - (b) Step 0 adds a `github` field to claude-config, and the Companion reads it.
  - (c) `repo` is split out of `project`.
- Left for follow-up:
  - F1: claude-config emits `repo-map.json` (generated) so live-repo stops regex-parsing TS.
  - F2: read `tasks.repo_path` in `selectCols` behind a `DispatchColumns.repoPath` probe and use it first.
  - F3: archmap bun adapter: detect `handleXRoute` hosts that match `PREFIX` constants (blind spot (e)).

**State decisions**
- No new state. `repo` is derived on every `collect()` from the repo-map source, read once per refresh (≤ 1/min plus poll triggers). It is not cached across refreshes, so a repo-map edit lands on the next tick.
- `repo` lives on `SourceItem.repo?: string | null`. Only `wiring/triage.ts collect()` and `approvedRow()` set it. `buildItem` and the engine's busy rows copy it to the wire as `repo ?? null`.
- **Version decision:** `taskVersion`, the proposal `updatedAt`, the PR `updated_at|lastPr.id` and the body `latest.id` stay byte-identical. `current()` does not annotate `repo` because it is only compared on `.version`. The publish dedupe key (`JSON.stringify(items)`) does include `repo`. Effect: one extra frame when a repo first resolves. No 409s, no re-phrasing.
- Announced by the existing `orchestrator_triage` frame. Persistence: none.

**Resolution rule** (new `repoNameFor` in `lib/live-repo.ts`, mirroring `dispatch-run.resolveRepo` minus `repo_path`)
1. `[autodev:deps:<name>:…]`, then the `[repo:<name>]` prefix on the task text or proposal prompt → entry by name.
2. Proposal only: `cwd` equal to an entry's path → that entry. A live proposal's cwd is the checkout, as authoritative as `repo_path`.
3. `"<noteId> <noteTitle>"` → the first entry whose `match` hits, on any host (no `isDir`: the phone groups on the Mac and on Zettlab alike).
4. Task text naming exactly one map name, token-bounded (`entryForTaskText`). Two or more names → null.
5. The result is `entry.github` basename when present, else `entry.name`. No entry → `null`.
- PR card: `ref.repo` (`owner/repo`) → `repo`. Approved row: `parsePrUrl(a.url)?.repo`. Body, trip, mytask: `null`.

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `orchestrator_triage` | frame | +`items[].repo`, +`resolving[].repo` (string\|null) | ios:WSFrame.swift → CompanionSocket+Frames.swift → AppState+Triage.swift | additive. Shipped builds ignore the key (TriageItem/ResolvingItem decode with explicit `Keys`) |
| `GET /api/orchestrator/triage` | endpoint | same two fields | ios:OrchestratorClient.swift (map blind spot (e): the row is missing from the endpoints table) | additive, safe |
| `POST …/triage/<id>/choose` → `next` item, 409 `next` | endpoint | `next` carries `repo` | ios:OrchestratorActions.swift, AppState+Triage.swift (`TriageNext.decode`) | additive, safe |
| `SourceItem` / `TriageItem` / `ResolvingItem` (`lib/triage.ts`) | export | +optional `repo` field | fan-in: mytask-triage, resolver-engine/-prompt/-work, resolver, triage-engine, triage-sources, trip-triage, wiring/resolver(-dry-run), wiring/triage | optional field. No collector other than wiring/triage has to change |
| `parseRepoMap()` (`lib/live-repo.ts`) | export | entries gain `github?` | lib/project-catalog.ts, wiring/resolver.ts | additive |
| claude-config `tools/repo-map.ts` (Step 0) | data | +`github: "jaubut/<repo>"` per entry, placed before `requires` | dispatch-run, dep-scan, release-train (TS import, ignore it). Companion live-repo regex: an extra string field is already tolerated | additive |
| `docs/orchestrator-triage-api.md` | doc | `repo` field + resolution rule | — | — |

**Files — one owner each** (sequenced: Step 0 merges first. The server works without it, but 4 repos read their map name until it lands.)
| file | owner | change | lines now → after cap check |
|---|---|---|---|
| `~/.claude/tools/repo-map.ts` (claude-config, own PR) | builder | Step 0: `github: "jaubut/<repo>"` on all 20 literals, placed right after `project` (`requires` stays LAST). Duplicate-name pairs share the same value. Plus one header-comment line | 184 → ~186 ✓ |
| `~/.claude/tools/release-train.test.ts` (same PR) | builder | **by-design test update**: l.475-479 asserts `project: "PRJ-WCLS", release: "watch" },$`, which any `github` placement breaks. Update the expected literal, stated in the PR body | — |
| `~/.claude/tools/dispatch-select.test.ts` (same PR) | builder | +cases: every entry's `github` matches `^jaubut/[\w.-]+$`; same-name entries agree; the 4 renames are exact (`claude-companion-ios`, `TLS-Video-Assist`, `NDI-WIRELESS`, `TLSTUDIO`) | — |
| `server/lib/live-repo.ts` | builder | `RepoEntry.github?` + parse `/github:\s*"([^"\n]*)"/` from extras (the regex already tolerates the key: 20 entries parse, 5 `requires` survive). Add `NEW: repoNameFor(input: {text, noteHay, cwd?}, entries)` and `NEW: githubName(entry)` | 250 → ~300 ✓ (600) |
| `server/lib/live-repo.test.ts` | builder | fixtures with `github` before `requires` AND before `project`; optional live count = 20; rule order: marker > cwd > note > text, ambiguous text → null, `github` basename, unknown marker name falls through | 266 → ~330 |
| `server/lib/triage.ts` | builder | `repo?: string \| null` on SourceItem. `repo: string \| null` (required) on TriageItem and ResolvingItem. `buildItem` (l.488-494) emits `repo: src.repo ?? null`, so the key is always on the wire | 516 → ~520 ✓ |
| `server/lib/triage-engine.ts` | builder | busy push (l.135) copies `repo: src.repo ?? null` | 349 → ~350 ✓ |
| `server/lib/triage-sources.ts` | builder | `ApprovedPr.repo` (l.229) set from `pr.repo` in `prApprovals` (l.252). PR `SourceItem.repo = pr.repo` in `prSources`: the repo NAME only, never `owner/repo`. Collectors stay pure; no repo-map read here | 295 → ~297 ✓ |
| `server/wiring/triage.ts` | builder | ONE helper (`repoOf`), shared by `collect()`, `proposalItem` (l.176, so `current()` gets it for free) and the task path. It parses `readRepoMapSource()` once per collect inside try/catch → `[]`/null, and never throws (a throw in `collect` makes `refreshOnce` drop the whole list). Task cards annotated via `dispatch.cached(taskId)`, proposals via `getTask` + `getChannel().noteTitle` + `cwd`. `approvedRow` (l.144) → `repo: a.repo` | 361 → ~385 ✓ |
| `server/lib/triage.test.ts`, `server/lib/triage-engine.test.ts`, `server/routes/triage.test.ts` | builder | new cases (Verify 2–4). The unreadable-repo-map test goes in `routes/triage.test.ts` (there is no wiring/triage test file). Existing assertions stay as written | — |
| `docs/orchestrator-triage-api.md` | builder | l.56-66: the `repo` field, the rule, and "repo never moves version" | — |

**Fan-in paths to guard**
- `buildItem()` is reached from `triage-engine.render` (cache, fallback, prepared paths) and the resolver's prepared view. All of them must emit `repo`, because a card that flips null↔name between renders would emit a frame every tick.
- `readRepoMapSource()` is already read by wiring/orchestrator.ts and wiring/resolver.ts. Read it once per `collect()`, never once per item.
- `TriageEngineDeps.current` stays repo-free. Its output is only compared on `.version`.

**Risks**
- Name split before Step 0: a task card reads `companion-ios` while its PR card reads `claude-companion-ios`, so there are two groups. → Step 0 merges first. The iOS group key is case-insensitive (`tlstudio`/`TLSTUDIO`).
- Note regex false positives: `/dashboard/` claims any note whose title says "dashboard". This is the same routing dispatch-run uses, so it shows the truth about where the work would land. Accepted.
- Proposals without a note or cwd (chat proposals in #general) → `null` → the iOS fallback shows `project` or "Other". Expected.
- `tasks.repo_path` override not read (F2): such a task groups by its note. Rare. Logged as F2.
- Map blind spot (e): the endpoint consumers above come from the iOS map plus a grep, not the server endpoints table. architecture.md:241 also lists the wrong iOS path for the frame consumer. → F3.
- kb: no non-builtin externals in the touched modules (node:fs, node:path, bun only), so no KB queries were run.

**Build amendment (2026-10-15, PR #165)**
- `server/lib/resolver-engine.test.ts` added to Files (builder): one `toEqual` on a resolving row expects `repo: null` — resolving rows now always carry `repo` (required field), so tsc and the runtime both require it. By-design consequence, not a behaviour change.
- By-design expectation edits: `triage.test.ts` merge-intent `prApprovals` expects `repo: "tls-dashboard-v2"` (planned `ApprovedPr.repo`); `triage-engine.test.ts` pending-row fixture gains `repo: null` (setup).
- An unknown `[autodev:deps:<name>:…]` marker falls through to the next rule (dispatch-run returns null) — display only.
- Typecheck command is `bunx tsc --noEmit -p tsconfig.server.json` (no `server/tsconfig.json`).
- `server/lib/live-repo.ts` also exports `repoEntriesSafe()` (parseRepoMap of the live source → `[]` on any failure; the never-throw read `repoOf` uses) and the named type `RepoNameInput` (`{ text, noteHay, cwd? }`, the `repoNameFor` input). Sole caller: `wiring/triage.ts`.

**Analyst findings (2026-10-15, reconciled)**
- All 5 contracts are ADDITIVE, with no break for shipped iOS. Shipped decoders use explicit `Keys` + `Lossy` and ignore `repo`.
- None of the version formulas reads `repo`: `taskVersion` (status\|updatedAtRaw), proposal `updatedAt`, PR `updated_at\|lastPr.id`, body `latest.id`. The choose stale check compares version only (triage-engine.ts:258). The phrase cache and `schedule` are keyed (id, version). `current()` needs no repo.
- `publish()` `lastKey` includes `repo` → one extra frame and a `generatedAt` bump per flip. Accepted.
- Real risk: fields copied by hand drop `repo` silently. The three sites are `buildItem`, the busy push (engine:135) and `approvedRow` (wiring:144) plus `ApprovedPr`. All three are now Files rows, each with a test.
- A repo-map failure → `null` inside try/catch, never a throw from `collect`.
- Required `TriageItem.repo` → `bunx tsc --noEmit` is mandatory, not just `bun test`.
- Step 0: all 13 distinct GitHub names were checked with `gh`. `github` goes after `project`. It breaks release-train.test.ts:475-479 by design (update in the same PR).
- Consumers of `parseRepoMap`/live-repo I missed: `wiring/orchestrator.ts:31,457`, `wiring/resolver-peer.ts`, `wiring/live.ts`. They use path/name only, so no edit is needed.
- Map blind spots confirmed: (e) `routes/triage.ts` is classed as lib, and `architecture.md:241` lists the iOS consumer as `ios/WSFrame.swift` (wrong path; the real one is `claude companion/WSFrame.swift`). Both go into F3.
- F6 (optional, separate change): the pr-shepherd's `localRepos()`/`writeGhNames` read `entry.github` instead of the remote URL.
- Baselines before the change: server triage suites 63 pass, live-repo 14 pass, claude-config release-train + dispatch-select 97 pass.

**Verify**
0. claude-config Step 0: `bun test tools/release-train.test.ts tools/dispatch-select.test.ts` → 97 baseline + new cases pass, with the release-train literal update called out in the PR.
1. `cd server && bun test lib/live-repo.test.ts` → the rule-order cases pass. A `COMPANION_REPO_MAP` pointing to a missing file → `repoNameFor` returns null and nothing throws.
2. `bun test lib/triage.test.ts lib/triage-engine.test.ts` → `buildItem` emits `repo` (null when unset). A source with the same version and repo flipped null→"x" keeps `item.id` and `store.phrase(id, version)` hits. `choose` on it → 200 (not 409). Exactly one frame per repo flip, none on an identical re-render.
3. `bun test routes/triage.test.ts` → the GET body has `repo` on every item. A PR item `pr:jaubut/claude-companion-ios#12` → `"claude-companion-ios"`. Body → null. With an unreadable repo-map → task `repo: null`, item count unchanged.
4. Full `bun test` (triage suites ≥ 63, live-repo ≥ 14, plus the new cases) + `bunx tsc --noEmit -p server` (mandatory: required `TriageItem.repo`) → green, no new type errors. Tests cover the three copy sites: buildItem, busy row, approved row.
5. Live on both hosts, after deploy: `curl -s -H "Authorization: Bearer $COMPANION_TOKEN" localhost:<port>/api/orchestrator/triage | jq '[.items[]|{id,repo,project}]'` → task/proposal/PR cards name a repo, body cards are null. The `[repo-map]` startup line is unchanged.
6. Shipped TestFlight build (before the iOS half ships): Needs you renders exactly as before, with no decode drop (Jeremie checks the card count against the curl).
7. **Jeremie's manual pass** (with the iOS half): every card sits under the repo he'd expect. A PR card and its originating task card share one group. No card reappears or jumps after a refresh.

**Out of scope:** F1–F3; showing `repo` in the phrase prompt; per-repo ordering on the server (`orderItems` unchanged); reading `repo_path`; any UI.

### Change Plan — copy-progress (2026-10-09) — ✅ shipped #160 (9503e0d), both hosts 2026-10-09; iOS #104 (78bc1f2), build 48
**Request (Jeremie):** live footage-copy progress on the Companion iOS app: the `copy-progress` mod POSTs each 2 s poll of a `rename-footage/ingest.ts --apply` run to the host's server (gauge pattern), the app shows a progress row (label, files x/y, GB done/total, %, rate, ETA, current file; green all-verified, red any failed). Live Activity: decide here or follow-up.
**Done when:**
- A copy running on the Mac OR on Zettlab shows as a live row in the iPhone chat (and the iPad conversation pane) within ~2 s of the mod's poll, finishes green/red, disappears ~60 s after finishing.
- TestFlight build 31 (no decoder for the frame) keeps working against the new server: no crash, no lost frames.
- `bun test`, tsc and the iOS test target pass; archmap shows `copy_jobs` consumed by `ios:ios/WSFrame.swift` after the iOS map is regenerated.

**Target shape & drift**
- Leader reference: Foundation `Progress` (kind `.file`, `fileOperationKind .copying`) + Hedge/ShotPut-style offload jobs. Mapping: `totalUnitCount/completedUnitCount` → `totalBytes/doneBytes`; `fileTotalCount/fileCompletedCount` → `totalFiles/doneFiles`; `throughput`/`estimatedTimeRemaining` → `bytesPerSec`/`etaSec` (computed ONCE by the owner, never by each viewer); `fileURL` → `current`; Hedge's checksum-then-copy-then-verify phases → `state` `hashing|copying|done|failed` + `failed` count.
- Reference for this intent: (1) producers (hooks, mods) report raw facts to their own host's server over loopback; the server is the single owner of live state, derives state/rate/ETA once and broadcasts full, idempotent snapshots; (2) lib = pure store with injected deps, routes = validation, wiring = broadcast/push side effects (house trio); (3) every frame is a typed DTO with a fixture in `contracts/` tested on both sides; (4) iOS: per-host merge in the socket group, one fold point (`AppState.apply`), views read derived state; (5) background surfaces (lock screen) are driven by server APNs pushes, not by an app iOS suspends.
- Deviations today: copy progress lives only in the mod (terminal UI + fire-and-forget milestone pushes); the mod reads the bearer from a hard-coded `/Users/jeremieaubut/...` path (breaks on Zettlab); the session-id→key resolver is gauge-private (`wiring/gauge.ts#resolveGaugeKey`); the `gauge` frame has no iOS consumer; gauge fixtures are mirrored by hand (contracts:sync covers feed-events only); iOS `CompanionSocket.swift` 648 and `Models.swift` 774 over cap 600; the existing Live Activity is local-only.
- This change moves toward: server-owned job state + derived fields (1), resolver extracted to `lib/session-resolve.ts` (2), `contracts/copy-jobs/` fixtures (3), `CompanionSocket.swift` split under cap (4). Leaves for follow-up (to file): **F1** APNs Live Activity for copy jobs (see Risks); **F2** server-owned copy milestones (retire the mod's `/api/push/broadcast` call + token read); **F3** iOS consumer for `gauge`; **F4** `Models.swift` split; **F5** `contracts:sync` for gauge + copy-jobs; **F6** archmap adapter for `~/.claude/dev-mods` callers of `/hooks/*` and `/api/push/broadcast`.

**State decisions**
- Copy jobs: live in `server/lib/copy-jobs.ts` `CopyJobStore` (Map jobId → entry), one instance in `server/wiring/copy-jobs.ts`. Mutated only by `report()` (POST /hooks/copy-progress) and the store's own sweep timer. Announced by `copy_jobs` (full host list, ≤ 1 frame / 2 s per host, trailing; emitted on every accepted report so `at` stays live). Persistence: none (a restart loses the row; the mod's next 2 s report recreates it).
- Keys: `jobId` (mod sends `basename(outFile)`, opaque, ≤ 200 chars; the outFile path never reaches the wire). `session_id` optional → `sessionKey` resolved at emit time via `resolveSessionKey`; unresolvable → `null`, job still shown (host-level, unlike gauge which hides).
- Frame of reference: `startedAt` and `copyStartedAt` are stored properties — first non-null value wins, later reports never move them; `totalFiles`/`totalBytes` keep the last non-zero (the mod resets bytes to 0 on a parse miss). Rate = `doneBytes / (now − copyStartedAt)` (same average as the terminal), ETA = remaining / rate; both null while hashing or doneBytes = 0.
- Lifetime: finished (`finished:true`) → `finishedAt` stamped once, kept `FINISHED_KEEP_MS` 60 s then dropped (server timer, not the mod's); unfinished with no report for `STALE_MS` 120 s → dropped (session killed). `MAX_JOBS` 16, oldest finished evicted first.
- iOS: `AppState.copyJobs: [String: [CopyJob]]` (host base → list), written only in `AppState+SocketEvents.apply`; replaced whole per frame; cleared for a host in `resetHostState` (its init). Row staleness uses phone receipt time (`receivedAt` > 10 s → dimmed "no update"), never the server's `at`.

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `copy_jobs` `{type, jobs:[CopyJobItem], at}` | frame NEW | new type | ios:ios/WSFrame.swift (new case), CompanionSocket.swift, CompanionSocketGroup.swift, AppState+SocketEvents.swift | build 31: `WSFrame.init` `default: self = .unknown(type)` (WSFrame.swift:156), each WS message decoded alone (`WSFrame.decode`, :161), `.unknown` ignored (CompanionSocket.swift:581) → safe |
| `POST /hooks/copy-progress` | hook endpoint NEW | snake_case body, `job_id` required | copy-progress mod (out of repo; map blind spot F6) | new |
| `GET /api/copy-jobs` → `{ok, jobs}` | endpoint NEW | bearer (global gate) | none (verify + debug; mirrors `GET /api/gauge`) | new |
| `/ws` open sequence | frame order | `copy_jobs` sent after `init` when the host has jobs | ios:ios/WSFrame.swift | old builds ignore; `init` shape unchanged |
| `CopyJobItem` | DTO | `jobId, sessionKey?, label, state, totalFiles, doneFiles, totalBytes, doneBytes, failed, current?, startedAt, copyStartedAt?, finishedAt?, bytesPerSec?, etaSec?, at` (ms epoch / seconds) | fixtures `contracts/copy-jobs/{frame,frame.empty,api}.json` | `state` open-ended: iOS maps unknown → neutral |

**Files — one owner each** (server = builder A; iOS = builder B after the server PR is deployed on both hosts)
| file | owner | change | lines now → after cap check |
|---|---|---|---|
| `server/lib/session-resolve.ts` | A | NEW: resolveSessionKey (body moved verbatim from wiring/gauge.ts) | 0 → ~20 ✓ |
| `server/wiring/gauge.ts` | A | drop `resolveGaugeKey`, import `resolveSessionKey` | 43 → ~32 ✓ |
| `server/lib/copy-jobs.ts` | A | NEW: CopyJobStore, parseCopyReport, CopyReport, CopyJobItem, CopyJobsFrame, CopyJobsSnapshot (GET body), CopyJobsDeps, CopyJobState, stateOf/rateOf/etaOf (pure derivations, unit-tested), FINISHED_KEEP_MS, STALE_MS, EMIT_MIN_MS, MAX_JOBS — amended 2026-10-09 after drift check #160 | 0 → ~230 ✓ |
| `server/lib/copy-jobs.test.ts` | A | NEW: fake clock/timers like gauge.test | 0 → ~220 ✓ |
| `server/wiring/copy-jobs.ts` | A | NEW: copyJobs (store; `emit: (f) => broadcast({ ...f, type: "copy_jobs" })` literal for the frame scan) | 0 → ~25 ✓ |
| `server/routes/copy-jobs.ts` | A | NEW: handleCopyJobsRoute — POST loopback-or-bearer (copy of routes/gauge.ts gate), GET snapshot | 0 → ~40 ✓ |
| `server/routes/copy-jobs.test.ts` | A | NEW: through the real server + fake WS client (gauge route test pattern, `COMPANION_DB_PATH`) | 0 → ~170 ✓ |
| `server/companion-server.ts` | A | add `handleCopyJobsRoute` to the chain after `handleGaugeRoute` | 110 → ~112 ✓ |
| `server/ws.ts` | A | after `init`, before approval replays: send `copyJobs.frame()` if non-empty | 212 → ~216 ✓ |
| `contracts/copy-jobs/*.json`, `contracts/README.md` | A | NEW fixtures + a `copy-jobs/` section (hand-mirrored like gauge) | README +18 |
| `claude companion/SocketEvent.swift` (ios) | B | NEW: SocketEvent, FeedEvent — moved verbatim from CompanionSocket.swift:12-128 (top-level types, no access widening; same MainActor default isolation) + `.copyJobs(base: URL?, jobs: [CopyJob])` | 0 → ~125 ✓ |
| `claude companion/CompanionSocket.swift` (ios) | B | remove moved types; map `.copyJobs` in `emit` | 648 → ~537 ✓ (fixes over-cap) |
| `claude companion/CopyJobs.swift` (ios) | B | NEW: CopyJob (Decodable, Equatable, Identifiable; permissive init), CopyJobState, CopyJobsPayload (lossy array: one bad item never drops the rest), CopyJobFormat (GB, %, rate, ETA) | 0 → ~140 ✓ |
| `claude companion/CopyJobsStrip.swift` (ios) | B | NEW: CopyJobsStrip, CopyJobRow (ProgressView, `Theme.success`/`Theme.danger`, monospaced digits, VoiceOver combined label, no animation under Reduce Motion) | 0 → ~140 ✓ |
| `claude companion/WSFrame.swift` (ios) | B | `case copyJobs([CopyJob])`, CodingKey `jobs`, `"copy_jobs"` branch | 487 → ~495 ✓ |
| `claude companion/CompanionSocketGroup.swift` (ios) | B | stamp base: `.copyJobs(base: base, jobs:)` | 275 → ~279 ✓ |
| `claude companion/AppState.swift` (ios) | B | `@Published var copyJobs: [String: [CopyJob]]` + sorted flat accessor | 414 → ~422 ✓ |
| `claude companion/AppState+SocketEvents.swift` (ios) | B | fold `.copyJobs`; `resetHostState` clears the host's list | 458 → ~466 ✓ |
| `claude companion/Tabs/RootTabView.swift` (ios) | B | `CopyJobsStrip()` between `InjectErrorBanner()` and `StatusBar` in ChatTab | 167 → ~168 ✓ |
| `claude companion/iPad/IPadCockpitView.swift` (ios) | B | same in `conversationPane` | 171 → ~172 ✓ |
| `claude companionTests/CopyJobsTests.swift` + `Fixtures/copy-jobs/` (ios) | B | NEW: decodes the server fixtures, unknown state, missing fields, host reset | 0 → ~120 ✓ |

Every surface that renders jobs: ChatTab (iPhone) and conversationPane (iPad) — the only two hosts of `StatusBar`; none else (WorkerChatView carries no StatusBar).

**Fan-in paths to guard**
- `resolveSessionKey()` is reached from `wiring/gauge.ts` (`GaugeStore` emit + `GET /api/gauge`) and `wiring/copy-jobs.ts` — read-only on the registry; `routes/gauge.test.ts` must pass unchanged.
- `broadcast()` (22 callers) unchanged; copy_jobs is one more caller.
- `/ws` open in `ws.ts`: order is `init` → `copy_jobs` → approval/question replays. `copy_jobs` before `init` would be wiped by the phone's `hostSynced` reset (same trap the approvals comment documents).
- Route chain: `handleHookRoute` runs first on every `/hooks/*` — `workerHookGate` + `scrapeHookPassthrough` must keep returning null for `/hooks/copy-progress` (the mod sends no `x-companion-*` headers); covered by a route test through the real server.

**Risks**
- Live Activity → **follow-up F1, not this plan.** Copies run 10-60 min with the phone locked; iOS suspends the app ~30 s after backgrounding, the WS drops, a local-only ActivityKit bar would freeze at the first few % — worse than the milestone pushes that already arrive. The right path is APNs `liveactivity` (push-to-start token, iOS 17.2+, target is 17.0 → `#available`; per-activity update token registered to the server; `lib/apns.ts` gains the push type; update budget ≤ ~1 per 10-15 s). This plan's `CopyJobItem` (server-derived rate/ETA/state) is designed to be that ContentState unchanged.
- Old server + new mod: POST → 404 every 2 s → mod must not toast per poll (mod item 3).
- Zettlab: progress needs no token (loopback), but the mod's milestone pushes read `/Users/jeremieaubut/.claude-companion/auth.token` and fail there (mod item 2); also confirm the mod is installed in Zettlab's Claude config.
- Map blind spots: mods are not scanned (callers of `/hooks/gauge`, `/api/push/broadcast` show "—") → F6. iOS ref map dated 2026-10-03 (`gauge` shows no consumer, true in source) → regenerate the iOS map before builder B starts.
- Frame volume: 0.5 frame/s per host while a copy runs; full list ≤ 16 items — negligible.
- kb offline — no external gotchas checked (KB bearer empty in this sandbox; externals were SwiftUI/Foundation/ActivityKit only, server modules have none).

**Verify**
1. `bun test server/lib/copy-jobs.test.ts` → parse bounds (job_id required/≤ 200, wrong types = absent), sticky `startedAt`/`copyStartedAt`, last non-zero totals, state derivation, rate/ETA math, finished kept 60 s then a frame without it, 120 s stale drop, ≤ 1 frame / 2 s trailing, MAX_JOBS eviction.
2. `bun test server/routes/copy-jobs.test.ts` → loopback 200; non-loopback without bearer 403, with bearer 200; bad JSON 400; `GET /api/copy-jobs` without bearer 401 via the real server; WS frame keys == `contracts/copy-jobs/frame.json`; a fake client opened with a live job gets `init` then `copy_jobs`, and no `copy_jobs` when empty.
3. `bun test` (all, incl. `routes/gauge.test.ts`) + `bun run typecheck` → green.
4. On the Mac: `curl -s -X POST localhost:4245/hooks/copy-progress -H 'content-type: application/json' -d '{"job_id":"t1","label":"smoke","total_files":4,"total_bytes":4000000000,"done_files":1,"done_bytes":1000000000,"copy_started_at":<ms 60 s ago>,"current":"A001.MP4"}'` then `GET /api/copy-jobs` (bearer) → `state:"copying"`, `bytesPerSec` ≈ 16.7e6, `etaSec` ≈ 180.
5. iOS: `xcodebuild test -only-testing:"claude companionTests/CopyJobsTests"` + full test target → green; regenerate both maps, `--lint` clean, `copy_jobs` row lists `ios:ios/WSFrame.swift`; CompanionSocket.swift < 600.
6. Old build: with build 31 on the phone, run step 4 → app stays connected, feed/approvals unaffected.
7. `mobile-ux-auditor` on CopyJobsStrip.swift + both mount points; CRITICAL/HIGH fixed, then a verification pass.
8. **Manual pass (Jeremie, running build, both hosts):** (a) start a real `/rename-footage --apply` on the Mac → within ~2 s a row "copying <label>" appears above the status bar in Chat, files x/y and GB climbing, %, MB/s, ETA counting down, current file name; while sources hash it reads "hashing sources" with no rate/ETA. (b) Switch sessions → row stays (host-wide). (c) Lock 30 s, unlock → row resyncs within 2 s, no duplicate. (d) Finish clean → row turns green "all verified", gone ~60 s later. (e) Force a failure (unplug the destination mid-copy, or a test fixture) → red with the failed count. (f) Same run on Zettlab → row appears too, both hosts' jobs side by side when concurrent. (g) iPad: row in the conversation pane. (h) Kill the Claude session mid-copy → row dims "no update" after 10 s, disappears after ~2 min.

**Out of scope:** Live Activity / APNs liveactivity (F1); moving milestone pushes to the server (F2); gauge UI on iOS (F3); Models.swift split (F4); persistence of jobs across server restarts; tapping a row to jump to its session; cancel/retry controls.

**Analyst findings (2026-10-09, 2 analysts: `copy_jobs` frame, `/ws` open order)**
- Both additive, plan unchanged. Build 31: unknown `type` → `.unknown` (WSFrame.swift:156, `try?` decode per message :161) → ignored (CompanionSocket.swift:581); `receiveLoop` (:361-365) counts it as liveness. No other WS client exists (peers/resolver/broker are HTTP; widgets/NCE/LiveActivity have no WS).
- Order: insert send between ws.ts:41 (`init`) and :42 (approval replay), synchronous. iOS applies `.initial` fully before the next frame (CompanionSocket.swift:358-369), so `copy_jobs` after `init` survives `resetHostState`.
- Added verify items: (a) `ws.test.ts` — seeded job → types `["init","copy_jobs","approval","question"]`; empty → no `copy_jobs`. (b) `ws.test.ts:60-76` asserts exact `got` arrays on clients in the broadcast set → copy-jobs tests must reset the store singleton and its timers (no leak across files). (c) iOS: `resetHostState` must clear `copyJobs[base]`; `HostResyncTests` case init → copy_jobs → init clears. (d) iOS guard test: a never-implemented frame type decodes to `.unknown` with no event (build-31 claim is code-read, not test-proven today). (e) `CompanionSocket.emit` is an exhaustive switch → the new case must be handled in emit, Group and AppState in one commit.
- Risk: TestFlight build 31 binary vs HEAD not independently confirmed (no release tag); HEAD pbxproj = 31, WSFrame.swift last changed ebff255.

**Out-of-repo — `copy-progress` mod (~/.claude/dev-mods/.../copy-progress)**
1. `hooks/register.tsx` `poll()`: after `update`, POST `http://localhost:4245/hooks/copy-progress` with `{session_id, job_id: basename(outFile), label, started_at, copy_started_at, total_files, total_bytes, done_files, done_bytes, current, failed, finished, at: now}` — no bearer (loopback), no `x-companion-*` headers, fire-and-forget; on the finishing tick, post BEFORE cancelling the timer so `finished:true` lands. Also post once at job creation (`tool.call`) and on `session.start` resumption.
2. Token path for the milestone pushes: home directory from the environment instead of the hard-coded `/Users/jeremieaubut` (Zettlab is `/home/...`).
3. Errors: toast at most once per job; a 404 (server without the route) stops posting for that job.
4. `hooks/parse.test.ts` (or a new `report.test.ts`): the report body builder (snake_case keys, basename job id, no path leak).
5. Milestone pushes via `/api/push/broadcast` unchanged until F2.

### Change Plan — opus-resolver (2026-10-04)
**Request (Jeremie):** "for me to open a PR and review it will ultimately fall onto asking you to solve it. So why not put Opus 5.5 back in the loop of 'needs your attention'." Before an item reaches Jeremie, an Opus 5.5 agent works it as far as it safely can; he then sees nothing (resolved) or a card with Opus's finished work and ONE decision.
**Done when:**
- A new triage source item (task blocked/failed, parked PR, proposal, Body failed-twice; never trips) goes to the resolver first and is hidden from `items` while Opus works it; it is listed in a new top-level `resolving[]` (compact "Opus is on it" line). Budget: ≤ 2 concurrent, ≤ 20 started per local day, model `claude-opus-5-5` (`COMPANION_RESOLVER_MODEL`), 20 min per run, queue wait ≤ 15 min. Kill switch `COMPANION_RESOLVER=0` or `~/.claude-companion/.resolver-disabled`. Over budget / timeout / unparseable / error / restart → the normal card (with `resolver.status:"failed"` when a run was attempted). Nothing is lost.
- Policy in CODE (the model only proposes): blocked task → `answer` through `unblockTask` only when confidence ≥ 0.8, `needsJeremie` false and `why` = none; failed task → `requeue` on the same bar; parked PR → read-only review (diff, checks, task) + threat model for SENSITIVE paths; sensitive never merged, problems → one fix run on the PR branch, then a card [Merge] (recommended when safe) · [Ask for changes: …] · [Close]; non-sensitive → close (stale / superseded / task done, PR comment first) or ONE rescue per PR (fix run + `pr:unpark` back to the shepherd), else card; proposal → reject duplicates / stale with the reason, else card with Opus's recommendation; Body → deeper Opus investigation (the investigator's read-only spec, local components only) → a #Body proposal or a plain explanation, recorded as a new investigation.
- Every resolver action → notes DB `agent_activity` `resolver:<action>` (agent `opus-resolver`, one-line reason) + an orchestrator turn in the item's channel; "Opus answered: …" on the task. Daily digest turn in #General: "Opus handled N items today: answered X, closed Y, prepared Z for you".
- `TriageItem.resolver?` `{status, summary, model, finishedAt}`; `context` = Opus's analysis (≤ 1500 chars on resolver cards); every non-trip card gains option `{id:"opus", action:{kind:"ask_opus"}}` (text = instruction). `ask_opus` re-runs the resolver on that item at elevated autonomy (bypasses the daily cap): it may execute any action allowed for the source; merge and cancel additionally need explicit consent words in the instruction ("do it", "merge", "vas-y"…).
- `bun cli.ts resolver-dry-run [--limit N]`: the real items, real Opus (read-only), nothing executed; prints what it WOULD do.

**State decisions**
- companion.db `resolver_runs(id PK, item_id, rkey, source, ref_key, status queued|running|resolved|prepared|failed|skipped, autonomy normal|elevated|delegated (delegated = Jeremie's Yes on a repo card, 2026-10-15; outside the daily cap, never expires in the queue, never counts as Opus's one PR rescue), instruction, model, summary, phrase_json, severity, action, reason, created_at, started_at, finished_at, day)` + `resolver_meta(key PK, value)` (last digest day) + `resolver_created(task_id PK)` (proposals Opus created — never re-resolved). Boot: queued/running rows → failed "interrupted by restart".
- Resolver key (not the triage version, so a bumped `updated_at` never burns budget): task = `status|blocker`, PR = last `pr:*` row id, proposal = updatedAt, body = investigation id.
- Store host only (`!vaultUpstream()`, Zettlab); the Mac runs no resolver.

**Contracts touched**
| contract | kind | change | compat |
|---|---|---|---|
| `GET /api/orchestrator/triage`, frame `orchestrator_triage` | response | + `resolving: ResolvingItem[]` | additive |
| `TriageItem` | type | + `resolver?` | additive |
| `TriageAction` | type | + `ask_opus {instruction?}` (option id `opus`) | iOS decodes unknown kinds as `.unsupported` (hidden) |
| `POST …/triage/<id>/choose` | endpoint | `ask_opus` → 200 `detail {resolver:"resolving"}`; 409 `resolver_disabled` | additive |

**Files — one owner (builder)**
| file | change |
|---|---|
| `server/lib/triage.ts` | `ask_opus`, `ResolverInfo`, `resolver?`, validatePhrase opts (extra kinds, context max) |
| `server/lib/triage-engine.ts` | resolver hook in render / choose, `resolving[]` |
| `server/lib/resolver.ts` | NEW pure: config, sensitivity, prompts, output parsing, policy, digest |
| `server/lib/resolver-store.ts` | NEW: sqlite runs / meta |
| `server/lib/resolver-engine.ts` | NEW: budget, queue, kill switch, timeout, ask, fall-through |
| `server/lib/resolver-fix.ts` | NEW: PR fix run in a worktree on the PR branch (seams) |
| `server/wiring/resolver.ts` | NEW: live context gathering, Opus runner, executor, activity, digest, dry run |
| `server/wiring/triage.ts` | wire the resolver; executor `by` label |
| `server/wiring/body-investigate.ts` | export the report applier for the resolver |
| `cli.ts` | `resolver-dry-run`; start digest tick |
| `docs/orchestrator-triage-api.md` | resolver section + iOS requirements |

**Risks / failure modes**
- An Opus answer is wrong → the worker restarts on a wrong premise. Mitigated by the 0.8 bar + `why`=none + every answer visible in the task activity and channel; Jeremie can re-block/requeue.
- Fix runs push to a PR branch: never main/master/base, never forced; the shepherd's CI gate still decides the merge (non-sensitive) or Jeremie (sensitive).
- Budget burn from version churn → resolver key ignores `updated_at`.
- Opus down / slow → 20 min timeout, then the normal card.

**Verify**
1. `bun test server/` green twice; `bunx tsc --noEmit -p .`; archmap regenerated + `--check --lint`.
2. `bun cli.ts resolver-dry-run` on this Mac against the real notes DB + real gh, read-only; table in the PR.

**Out of scope:** iOS UI (separate PR — requirements in the doc), deploy, shepherd changes.

**Build notes (2026-10-04, `feat/opus-resolver`):**
- Shipped as planned, plus `lib/resolver-work.ts` (the run over seams), `lib/resolver-prompt.ts`, `wiring/resolver-dry-run.ts`, and `wiring/body-investigate.ts` exporting the #Body report applier. A resolved item that comes back on a NEW triage version (re-blocked on the same question, a lost race) gets a card-only run, so a resolved row can never hide an item for good.
- Tests: `lib/resolver.test.ts` (config, routing, key, parsing, policy, card, digest), `lib/resolver-engine.test.ts` (hide / resolved / prepared / failed, budget, ≤ 2 concurrent, queue wait, kill switch, timeout, crash, ask_opus, recurrence, restart, digest, triage integration), `lib/resolver-work.test.ts` (mock model per source + dry run + deadline), `lib/resolver-fix.test.ts` (same-branch push, never main / forced), `routes/resolver.test.ts` (real wiring: guarded unblock, gh merge / close, notes DB rows, turns, GET / choose ask_opus).
- Dry-run smoke on this Mac (the real notes DB + gh, read-only Opus, a copy of companion.db, nothing executed): 20 items (4 blocked/failed tasks, 16 parked PRs; no proposals or failed-twice Body items here), 17–71 s per item. Would do: 1 autonomous close (`tls-dashboard-v2#157`, superseded by #161), 1 rescue (`claude-config#18`, fix + hand back), 9 sensitive-PR fix runs then a review card, 9 cards (all 4 tasks: host-only / App Store / dependency / stale brief; sensitive money PRs). Zero merges. Opus read the memory files on its own (e.g. `reference_asc_api_tool.md`, schema = 3 files) and found a build-hash mismatch and that `apies-dev-site#10` was already merged.
- Allowlist gained `gh pr list` / `gh pr status` after the smoke (one run was denied `gh pr list` checking a dependency PR).

### Change Plan — trips (travel log, server side) (2026-10-04)
**Request (Jeremie):** "travel log in the Companion": replace the CarPlay Shortcut with native auto-logging. Jev auto-classifies, the confident trips are filed, the rest become triage cards he confirms, and they get their own Trips tab. Contract: the shared trips CONTRACT.md (§1, §3, §4 belong to the server). The dashboard builder (`/api/trips/ingest`, …) and the iOS builder work in parallel.
**Done when:**
- `POST /api/trips` (Idempotency-Key = clientTripId) validates the upload and persists it in companion.db `trip_uploads`. **Once the server has it, it owns it**: classify, then ingest to the dashboard. 200 = ingested (`filed` or `needs_review`). 202 `status:"queued"` = the dashboard was unreachable; a background retry pushes it later. 409 duplicate replays the stored result. 400 invalid. 503 only when the server could not persist the trip (or, on the Mac, Zettlab is unreachable).
- `GET /api/trips?from&to&limit` (normalized `Trip[]` + `totals`, with locally queued trips as `status:"queued"`), `GET /api/trips/:id`, `PATCH /api/trips/:id` (classifiedBy human, which feeds the history), `GET /api/trips/clients`. All proxy to the dashboard with the server-held key; the Mac forwards everything to Zettlab.
- Classifier `lib/trip-classify.ts`. Contract rules run first (a known non-mine vehicle → personal unless the calendar says shoot; a home↔home loop < 2 km → personal). Then one Jev call (`choice` business/personal plus `choice` over candidate clients). The evidence is Nominatim reverse-geocode labels/categories (UA, 1 req/s, sqlite cache by rounded coords), home (configured `COMPANION_TRIP_HOME` + learned from evening trip ends), history (classified trips whose ends are within 300 m, plus human overrides), clients (names, addresses, city), and calendar (seam only, see deviations). History and Jev are blended in log-odds. The trip is filed at ≥ `COMPANION_TRIP_AUTOFILE_CONF` (0.85). Every decision lands in `trip_classify_log`. `bun cli.ts trip-report` reports the auto-file rate and the human overrides.
- Triage source `trip`: needs_review uploads + the dashboard backfill (unclassified, last 60 days, closed, km ≥ 0.5, oldest 20) with a classifier guess. Phrasing is deterministic ("Trip Granby → Montréal, 82 km, Tue 9:10 — business?" + one evidence line). Options: Business — <client> (`classify`) · Business — other client (`classify_custom`, text = client slug) · Personal (`classify`) · Snooze. A choose PATCHes through the dashboard and is recorded as a human override.

**State decisions**
- companion.db tables owned by `lib/trip-store.ts`: `trip_uploads` (local queue + result per clientTripId), `trip_geocode` (cache), `trip_classify_log`, `trip_history` (human overrides with coords).
- Reads for the classifier and triage (history, home learning, the backfill list, the stale check) go **read-only to the notes DB `trip_entries`**, like the triage PR source. Every write and every phone-facing read goes through the dashboard API.
- Triage trip version = `unclassified|<guess log id>`. Severity is always `low` (no Jev severity call). No sonnet phrasing.

**Contracts touched**
| contract | kind | change | compat |
|---|---|---|---|
| `/api/trips*` (5 routes) | endpoint NEW | CONTRACT §1/§3 (+ 202 queued) | new |
| `docs/orchestrator-triage-api.md` | doc | source `trip`, actions `classify` / `classify_custom` | additive; an old iOS build may not decode the new action kinds |
| dashboard `/api/trips/ingest`, `GET/PATCH /api/trips/:id`, `GET /api/trips/clients` | upstream | consumed with fallbacks (`PATCH /api/trip/:id`, `/api/clients`) | dashboard builder in parallel |

**Files: one owner (builder)**
| file | change |
|---|---|
| `server/lib/trip-model.ts` | NEW pure: upload validation, Trip normalization, geo helpers, formatting |
| `server/lib/trip-store.ts` | NEW sqlite: uploads queue, geocode cache, classify log, history |
| `server/lib/trip-geocode.ts` | NEW Nominatim client (UA, 1 req/s, cache) |
| `server/lib/trip-classify.ts` | NEW classifier (rules, evidence, Jev, blend, threshold) |
| `server/lib/trip-dashboard.ts` | NEW typed dashboard calls + notes DB read-only trip rows |
| `server/lib/trip-service.ts` | NEW upload flow, retry worker, overrides, triage collect/execute |
| `server/lib/trip-report.ts` | NEW report |
| `server/lib/trip-triage.ts` | NEW triage source `trip` (collect with background guesses, stale check, choose → override) |
| `server/lib/dashboard-client.ts` | `dashboardValue` (array bodies) |
| `server/lib/triage.ts`, `server/lib/triage-engine.ts` | source `trip`, kinds `classify` / `classify_custom`, trip fallback card, text_required for classify_custom |
| `server/wiring/trips.ts` | NEW live instance + boot |
| `server/wiring/triage.ts` | trip collector / current / execute |
| `server/routes/trips.ts` | NEW the five routes |
| `server/companion-server.ts`, `cli.ts` | chain the route, start the worker, `trip-report` |
| `docs/orchestrator-triage-api.md` | trip source + kinds |

**Risks / failure modes**
- The dashboard endpoints have not shipped yet: ingest 404/405/401 counts as "not there", so the trip stays queued and is retried. Nothing is lost.
- Nominatim is slow or rate-limited. The classifier has a budget (`COMPANION_TRIP_CLASSIFY_BUDGET_MS`, 8 s). Past the budget the trip goes to needs_review, and triage re-guesses it in the background.
- Jev is miscalibrated: the threshold is an env knob; `trip-report` plus the smoke table show the accuracy before going live.
- The repo is public, so the default home stays city-level (45.39,-72.73, 1.5 km). The precise home is learned from the data at runtime.

**Verify**
1. `bun test server/` green twice; `bunx tsc --noEmit -p .`; archmap regenerated plus `--check --lint`.
2. Smoke on this Mac, read-only: classify the last 10 real trips (and the last 10 classified ones, history restricted to earlier trips). Print the guess vs the stored value. No PATCH.

**Out of scope:** iOS, the dashboard ingest/rate tiers/superseded logic, a calendar source (the dashboard has none for Jeremie yet), push notifications for trip cards.

**Build notes (2026-10-04, `feat/trips`):**
- Shipped as planned. The dashboard side is tls-dashboard-v2 #175, and the proxy matches its shapes: ingest 201 `{ok,id,trip,superseded[]}` / 409 `{error:"duplicate",trip}` / 400 `{error:"invalid",details[]}`; reads in camelCase + snake_case; GET/PATCH on `/api/trips/:id`. `TLS_DASHBOARD_API_KEY` = the dashboard's `TRIPS_API_KEY` (sha256 compared, never printed).
- The real smoke changed the classifier:
  - Jev's `confidence` is not the probability of its choice (brp p 0.93 / confidence 0.89; a 55/45 split / confidence 0.1), so `probabilities[choice]` is used.
  - Jev alone said 1 % business on work runs to Montréal, so it is tempered to 0.1–0.9 and a distance base rate from Jeremie's own classified trips (<10 km 28 %, 10–40 km 92 %, >40 km 97 % business) joins it.
  - The 1.5 km city-level default home made half of Granby "home", so learned homes replace it unless `COMPANION_TRIP_HOME` is set.
  - A client's history share counts only the client-tagged trips, since most past rows have no client.
  - The prod dashboard answers `/api/trips/clients` with 200 + its SPA page, so the code falls back to `/api/clients`.
- Smoke (this Mac, read-only: dashboard GET + read-only notes DB, scratch sqlite, no PATCH/ingest). On the last 10 real trips, all of them still unclassified on the dashboard, 7 would be filed (6 personal, 1 business), 2 go to review, and 1 open trip has no end. On the last 10 classified trips with coords (history restricted to earlier trips), the class agrees 8/10, and 4 would be auto-filed, all 4 right. The table is in the PR.
- Two real bugs were found by the tests: a single-flight `??=` whose async body finished synchronously (the retry never ran again), and a collect cache that raced the background guesser. A generation counter fixes the second.

### Change Plan — brain-triage (2026-10-04)
**Request (Jeremie):** "the queue should be triaged first, then phrased as a simple problem / action / options for me to choose." Contract: `docs/orchestrator-triage-api.md` (copied from the shared triage CONTRACT.md; the iOS builder codes against the same file).
**Done when:**
- `GET /api/orchestrator/triage` → `{items, generatedAt}`: blocked tasks, failed-retryable tasks, pending proposals in every channel (Mac fix cards included), PRs the shepherd parked (`agent_activity` `pr:needs-human`) + PRs open > 48 h with no shepherd row, Body components whose investigation failed twice. Urgent first, then oldest.
- Each item phrased once per (source, refId, underlying version) by ONE lean `claude -p --model sonnet` call (strict JSON, plain words, 2–4 options, recommended first, every option an allowed action for its source), cached in companion.db `triage_phrases`. Invalid output or no model → deterministic fallback. Jev may set severity (confidence ≥ 0.7), else heuristics.
- `POST /api/orchestrator/triage/<id>/choose {optionId, text?}` + `Idempotency-Key`: the mapped action through the existing guarded paths (unblock / requeue / cancel = `lib/dispatch-tasks.ts`; approve / reject = the proposal route's path, now shared in `wiring/proposals.ts`, so a Mac fix card still forwards to the Mac; merge / close via `gh` on the PR URL with the state verified MERGED / CLOSED; Body requeue = a forced `consider`). Choice records in `triage_choices` replay; 409 stale when the underlying version moved; 422 `text_required`; 503 turso/gh unreachable. Snooze stored locally (`triage_snoozes`).
- WS `orchestrator_triage {items, generatedAt}` once per change (items compared without generatedAt), recomputed after every dispatch poll, every proposal change and every choose.
- #General / #Body brain context gains a one-line triage count.

**State decisions**
- companion.db tables owned by `lib/triage-store.ts` (injected `Database`): `triage_phrases(item_id PK, version, phrase_json, severity, origin model|fallback, created_at)` — a fallback row is retried after 10 min; `triage_snoozes(item_id PK, until)`; `triage_choices(item_id, idem_key, option_id, result_json, created_at, PK(item_id, idem_key))`, pruned after 7 days.
- Versions: task = `status|updated_at`; proposal = local `updatedAt`; pr = task `updated_at|last pr:* activity id`; body = latest investigation id.
- `open_url` for a Body component = `companion://body/<componentId>` (new deep link for iOS); for a PR = the PR URL.

**Contracts touched**
| contract | kind | change | compat |
|---|---|---|---|
| `GET /api/orchestrator/triage` | endpoint NEW | items + generatedAt | new |
| `POST /api/orchestrator/triage/<id>/choose` | endpoint NEW | id percent-encoded (pr ids carry `/` and `#`) | new |
| `orchestrator_triage` | frame NEW | items + generatedAt | old iOS ignores unknown frames |
| `POST /api/body/investigate` | endpoint | optional `force: true` (peer hop, triage requeue) | additive |

**Files — one owner (builder)**
| file | change |
|---|---|
| `docs/orchestrator-triage-api.md` | NEW: the contract |
| `server/lib/triage.ts` | NEW pure: types, allowed actions per source, prompt, validation, fallback, severity heuristics, ordering |
| `server/lib/triage-store.ts` | NEW: sqlite phrases / snoozes / choices |
| `server/lib/triage-engine.ts` | NEW: refresh (cache, background phrasing, emit on change), choose (idempotency, stale, snooze) over injected seams |
| `server/lib/triage-sources.ts` | NEW: collectors (tasks from the poller snapshot, proposals, PR query, Body investigations) |
| `server/wiring/triage.ts` | NEW: live instance — executor, sonnet phraser, Jev severity, gh |
| `server/wiring/proposals.ts` | NEW: approve / reject moved out of `routes/orchestrator.ts` (behaviour unchanged) |
| `server/routes/triage.ts` | NEW: the two endpoints |
| `server/routes/orchestrator.ts` | proposal route calls `wiring/proposals.ts`; `vetoAuto` moves to wiring |
| `server/wiring/orchestrator.ts` | `vetoAuto`, triage digest hook in `brainContext`, task-change listener |
| `server/lib/dispatch-poller.ts`, `server/wiring/dispatch.ts` | `onPolled` listener after each successful poll / applyLocal |
| `server/lib/orchestrator-brain.ts` | export the lean call (`runBrainCall`) |
| `server/lib/body-investigate*.ts`, `server/lib/body-investigator.ts` | `force` through gate, forwarder and body parse |
| `server/companion-server.ts`, `cli.ts` | chain the route, start the engine |

**Risks / failure modes**
- Sonnet slow or down: GET never waits for it (fallback first, phrased text replaces it in the next frame).
- `gh` missing or not authenticated on the host → 503 `gh_unreachable`; the merge is verified by `gh pr view --json state` before the task is marked done.
- A merge that `gh` reports but GitHub has not finished (auto-merge queued) → 502 `merge_unverified`, the task untouched.
- The PR shepherd may not have shipped yet: only the 48 h safety net shows PRs until it does.

**Verify**
1. `bun test server/` green twice; `bunx tsc --noEmit -p .`; archmap regenerated + `--check --lint`.
2. Smoke on this Mac, read-only against the real notes DB: print the triage items for the current queue; never call choose.

**Out of scope:** iOS UI, the PR shepherd itself, pushes for triage items.

**Build notes (2026-10-04, `feat/brain-triage`):**
- Shipped as planned, plus `lib/triage-pr.ts` (merge/close with injected `gh`) and `orchestrator-chat.listProposals()`.
- Smoke on this Mac (the real notes DB read-only, a COPY of companion.db, choose never called): 130 tasks polled; 4 items (all blocked tasks — proposals live on Zettlab, no PR parked or past 48 h yet, no Body component failed twice here). GET with fallbacks 263–524 ms; 3–4 sonnet phrasings in 5.6–12.8 s total in the background. Phrasing follows the item's language (French tasks → French cards); one card came back urgent.
- Known model quirk: a label over 32 chars is clipped with "…"; once the action sentence did not match the recommended option. Both are cosmetic; validation guarantees every option maps to an allowed action.

### Change Plan — brain-jev-frontdoor (2026-10-04)
**Request (Jeremie):** "the orchestrator feels stupid and it's slow to respond. how can we leverage jev speed to help route my asks?"
**Measured:** each reply = Haiku gate `claude -p` then (task) Opus compose `claude -p`. A trivial `claude -p` here is ~6.4 s wall for ~2.2 s of API — the rest is CLI startup (user settings, hooks, MCP). "Stupid": the brain has no tools, never sees the repo map, and compose sees only the 40 most recent ACTIVE projects, so "is chantalmasse.com on the latest nuxt?" asked for permission, then for a repo path.
**Done when:**
- Every message gets one Jev "System One" call (≤ 2 s, `jev-latest`): `intent` ∈ status|quick_look|task|body|chat + `project` over ALL project notes (any status) ∪ REPO_MAP repos, with aliases; any Jev error → today's path.
- `COMPANION_JEV_ROUTER=shadow` (default): Jev decides + logs to companion.db `jev_route_log`, the old path answers; `live`: all routes act; `off`: no Jev call. `bun cli.ts jev-report` prints agreement / per-intent precision / confident count and the go-live bar (≥ 20 confident, ≥ 75 % agreement where the old path is a valid label).
- Live routes: status → code-built answer from the dispatch cache + local WIP + Body snapshot (no LLM); quick_look → "🔎 checking <repo>…" turn, then a read-only `claude -p` over the resolved repo (≤ 60 s) → facts in the thread, plus the existing proposal card only if a change is needed; body → old brain with the Body digest forced; task → straight to compose (no Haiku gate) with the resolved note + repo; chat / low confidence (< `COMPANION_JEV_MIN_CONF`, 0.7) → old path.
- Shipped live regardless of the flag: brain prompts list ALL projects (status + repo) and the repo map; compose may never ask for a repo path or permission; brain `claude -p` calls run lean (no user settings/hooks/MCP, no tools, no session file, prompt on stdin); a transient "⏳ on it…" turn reaches the phone if no reply landed within 800 ms.

**State decisions**
- `jev_route_log` (companion.db, created by `lib/jev-route-log.ts` on the injected `Database`): one row per message — at, channel, text_hash (sha256), text (redacted, ≤ 200), mode, intent, intent_conf, project, project_conf, project_source (jev|alias|channel|none), route (what answered), old_outcome (chat|task|error|null), old_note_id, jev_ms, total_ms, error. Writer: `wiring/front-door.ts` only. Rows are never updated.
- Key (`lib/jev.ts#jevKey`, first hit wins; quotes, CR and `export ` stripped): the vault store `~/.config/tls-agent/secrets.env` (what receipt-jev reads; `TLS_SECRETS_FILE`), its `secrets.mirror` sibling, the process env `TYPESAFE_API_KEY`, then `~/.config/tls-agent/env` (`COMPANION_JEV_ENV_FILE`). Checked 2026-10-04 (values never printed): the Mac launchd service env carries no `TYPESAFE_API_KEY` (plist EnvironmentVariables only); the Mac's `tls-agent/env` copy returns HTTP 401 while the `secrets.mirror` copy returns 200 — hence vault first. Zettlab not verifiable from here (tailnet SSH policy).
- Project catalog (`lib/project-catalog.ts`, pure): notes `folder='projects'` all statuses (active first) + REPO_MAP entries grouped by regex, first existing checkout wins; a repo entry that matches no note becomes its own candidate. Aliases = note slug, slug minus generic tail words (website/site/app/web/ios), ref code, regex alternatives, repo dir name. Code alias match (normalized, ≥ 6 chars, longest wins) backs up a low-confidence Jev pick.
- Read-only runner generalized into `lib/readonly-claude.ts` (argv/env/spawn); `body-investigator.ts` keeps its exports and uses it. quick_look runs with the repo as cwd and `--setting-sources ""` (no settings file at all, so the repo's own `.claude/settings*.json` allow rules never apply; no `--add-dir`). Allowlist = Read/Grep/Glob + git log|status|diff|show|describe|rev-parse|ls-files|remote -v|branch --show-current|branch -a|tag -l, ls/cat/head/tail/stat/wc/which/jq/grep/sort, `npm view|ls|outdated`, `curl -s https://registry.npmjs.org/…` / `https://api.github.com/…`; deny list = the investigator's base (writes, secrets, mutating curl flags) + npm install/update/publish. Model `COMPANION_QUICKLOOK_MODEL` (sonnet), 60 s timeout.

**Contracts touched**
| contract | kind | change | compat |
|---|---|---|---|
| `orchestrator` | frame | live: new turn texts (status answer, 🔎 ack, quick_look facts); all modes: a transient "⏳ on it…" turn (broadcast, not persisted, `ack-` id) | same shape; iOS appends by id |
| `orchestrator_task` | frame | quick_look may emit an existing proposal card | unchanged |
| `GET /api/orchestrator/projects` | endpoint | unchanged (still active only) | — |
| `jev-report` | CLI NEW | `bun cli.ts jev-report [--days N]` | new |
| brain prompts | internal | all projects + repo map; never ask for a path | internal |

**Files — one owner (builder)**
| file | change |
|---|---|
| `server/lib/jev.ts` | NEW: key lookup, HTTP client (2 s timeout, never throws), answer parsing |
| `server/lib/project-catalog.ts` | NEW: candidates, aliases, alias match, Jev criteria |
| `server/lib/jev-router.ts` | NEW: mode/min-conf env, questions, decision parse, route pick |
| `server/lib/jev-route-log.ts` | NEW: sqlite log + report math |
| `server/lib/status-answer.ts` | NEW: templated status answer |
| `server/lib/readonly-claude.ts` | NEW: shared read-only `claude -p` runner |
| `server/lib/quick-look.ts` | NEW: allowlist, prompt, output parse, turn text |
| `server/lib/front-door.ts` | NEW: per-message flow with seams (mode switch, ack, shadow log) |
| `server/wiring/front-door.ts` | NEW: live instance |
| `server/lib/body-investigator.ts` | runner moves to readonly-claude (exports kept) |
| `server/lib/orchestrator-brain.ts` | lean argv on stdin, all-projects + repo-map prompt lines, forced task / resolved project |
| `server/wiring/orchestrator.ts` | `runBrain` options + outcome, all projects for validation |
| `server/lib/dispatch-tasks.ts`, `server/lib/dispatch-poller.ts` | `listAllProjects`, `allProjects()`, `snapshot()` |
| `server/lib/live-repo.ts` | export the REPO_MAP source reader |
| `server/routes/orchestrator.ts` | `/send` → front door |
| `cli.ts` | `jev-report` |

**Risks / failure modes**
- Jev picks a wrong project with high confidence → quick_look reads the wrong repo (answer names the repo, so it's visible) or compose files under the wrong note (still a tap to approve).
- Jev outage/slow: 2 s timeout then today's path — live adds ≤ 2 s worst case; shadow adds nothing (runs concurrently).
- `--tools ""` / `--setting-sources` unsupported on an older Zettlab CLI → brain calls fail → "couldn't reach the model". Zettlab is on 2.1.284 where the investigator already uses these flags.
- quick_look network: `npm view` writes the npm cache under ~/.npm (outside every repo); no repo writes are possible (dontAsk + allowlist).
- The ack turn is in-memory on the phone only; it disappears on app relaunch.

**Verify**
1. `bun test server/` green twice; `bunx tsc --noEmit -p .`; archmap regenerated + `--check --lint`.
2. Smoke on this Mac: one real Jev call; one real quick_look with `git status` before/after; gate wall time before/after lean flags.
3. Jeremie: leave shadow ~a week, run `bun cli.ts jev-report`, flip `COMPANION_JEV_ROUTER=live` when the bar is met.

**Out of scope:** a persistent warm `claude` process (stream-json follow-up), iOS changes, Jev on the Body investigator.

**Build notes (2026-10-04, `feat/brain-jev-frontdoor`):**
- **quick_look cwd changed during the build.** The planned "empty cwd + `--add-dir <repo>`" cannot read git: in dontAsk mode every `cd <repo> && git log …` compound is denied (verified on 2.1.289). Running IN the repo with `--setting-sources ""` works and loads no settings file. Verified with an attempt-everything harness prompt: `git log`, `git status`, `ls | grep`, Read, `npm view` ok; `touch`, Write, `git commit`, `git branch <name>`, `npm install`, `echo > file`, `curl -X POST` all denied.
- **Key source changed** (see State decisions): vault first, because the Mac's `tls-agent/env` key is stale (401).
- **Smoke, this Mac:** Jev on 6 real messages, 166–347 ms each, all routed as expected ("is chantalmasse.com on the latest nuxt?" → quick_look 0.98, project chantal-masse-website 0.98 [a `done` note], repo ~/chantalmasse-website). quick_look on ~/chantalmasse-website: 15 s, "Nuxt 4.4.2 locked, latest 4.5.2" + last commit + an upgrade proposal; on ~/claude-companion: 6 s, "no bun pin". Both: no file newer than the run start, `git status` and HEAD unchanged.
- **Brain speed:** a trivial gate `claude -p` 6.4 s → 3.0 s wall (API 2.2 s → 2.0 s; the rest was startup). The real `decide()` gate 7.7 s → 5.1 s median (5.4–6.0 s with the 100-line catalog now in its prompt). `--bare` would trim more but forces API-key auth (not usable on Max). User CLAUDE.md still loads under `--setting-sources project,local`.
- **Old path now answers the motivating question:** "is chantalmasse.com on the latest nuxt?" → Haiku says task → Opus proposes a check with cwd ~/chantalmasse-website, no path or permission question (18 s).
- **Stream-json follow-up looks viable:** one `claude -p --input-format stream-json --output-format stream-json` process with the lean flags answered a second user message 663 ms after it was written (first turn 1.4 s). Context grows per turn, so a warm gate needs a turn cap / recycle.

### Change Plan — body-auto-investigate (2026-10-04)
**Request (Jeremie):** "what's showing as dead on the Body tab should be investigated by the orchestrator right away without my permission. this is part of the holistic, nervous system goal."
**Boundary (decided):** the INVESTIGATION is autonomous — no tap, no permission prompt. Any FIX comes back as a one-tap proposal card in #Body. The investigator never mutates the system.
**Done when:**
- A component going dead / crash_loop / failing (alert path) — or already in one of those states (sweep on boot + every 10 min) — gets one headless read-only `claude -p` investigation on the host that owns it, with no tap.
- The result lands in #Body as "🔍 <component> — <rootCause> (confidence N%)" + evidence + fix summary; a non-null fix becomes the existing proposal card (approve → files a builder/claude task, or live); a notes DB `body_events` row `kind='investigation'` is written; `GET /api/body/component/<id>` carries `investigation`; the #Body brain sees open + recent investigations.
- A restart never re-runs a finished investigation.

**State decisions**
- Investigation records: Companion sqlite `body_investigations` (companion.db, created in `lib/body-investigate.ts` against the injected `Database`). Statuses `running | pending_host | forwarded | done | failed | dropped`. Open = running/pending_host/forwarded (≤ 1 per component). Writer: `wiring/body-investigate.ts` only. Persistence: sqlite; nothing in memory but the in-flight child processes.
- Trigger gate (pure, `gate()`): state ∈ dead|crash_loop|failing; no open record; cooldown 12 h after a `done` (or after 2 consecutive `failed`) for the SAME state — a different state, or an alert carrying a real transition (`from_state ≠ state`), breaks it; a single failure retries after 10 min. Budgets (local runs only): ≤ 3 running, ≤ 10 started per rolling 24 h. Kill switch: `~/.claude-companion/.body-investigate-disabled` or `COMPANION_BODY_INVESTIGATE=0` (checked on every decision). A record left `running` by a restart is closed `failed` ("companion restarted") on boot.
- Host routing: owner = `mac` for `mac:*`, `zettlab` for `zettlab:*`/`cloud:*`. Local host = `COMPANION_BODY_HOST` else darwin→mac, linux→zettlab. Own component → run here. Zettlab + mac component → `POST <COMPANION_BODY_PEER>/api/body/investigate` (bearer = `COMPANION_BODY_PEER_TOKEN` else this server's token; hop header `x-companion-body-hop: 1`, a hopped request is never re-forwarded) → record `forwarded`; unreachable / no peer configured → `pending_host`, re-forwarded on the next sweep; `forwarded` with no report after 30 min → `failed`. The Mac never forwards (its sweep covers only `mac:*`; Mac dedupe makes Zettlab's forward + the Mac's own sweep idempotent).
- Reports: whoever owns #Body applies them (turn, proposal, notes DB event, push). Zettlab applies locally. The Mac POSTs `{report}` to `COMPANION_BODY_PEER` (Zettlab) and falls back to its own #Body when that fails or no peer is set. Zettlab upserts the report onto its forwarded/pending record (or inserts it); a replayed report id is a no-op.
- Investigator: `claude -p` on the owning host, model `COMPANION_INVESTIGATE_MODEL` (default `sonnet`), 10 min timeout, prompt on stdin, cwd = `~/.claude-companion/investigate` (empty, stable — the CLI leaves one empty `~/.claude/projects/<cwd>/memory` per distinct cwd), env allowlisted (no notes DB/Companion/broker tokens). Read-only by construction: `--setting-sources project,local` (user settings carry `defaultMode: auto`, `Bash(launchctl:*)` and hooks — never loaded), `--settings {"disableAllHooks":true}`, `--strict-mcp-config`, `--permission-mode dontAsk` (anything not allowlisted is denied, never prompted), `--tools Read,Grep,Glob,Bash`, `--add-dir /` (paths outside cwd are otherwise refused even for `ls`), `--allowedTools` = Read/Grep/Glob + the diagnostic Bash prefixes, `--disallowedTools` = Edit, Write, NotebookEdit + secret paths + mutating flags (`curl -X/-d/-o…`, `git --output`, `journalctl --vacuum…`), `--no-session-persistence`. Verified on Mac 2.1.289 (`ls` outside cwd ok only with `--add-dir /`; `touch`, `ls > f`, `ls; touch`, `curl -X POST`, `git diff --output=`, `head …/tls-agent/env` all denied). Zettlab 2.1.284 not verifiable from here (tailnet SSH policy) — first Zettlab run is the check.
- Output: strict JSON `{rootCause, evidence[], confidence 0-1, severity low|med|high|critical, recommendedFix {summary, steps[], risk low|med|high, reversible} | null, retire, notes}`; fenced or prose-wrapped JSON is extracted; anything else → `failed` ("unparseable"). Every text field is passed through `redactSecrets` before it is stored or posted.
- Proposal: the existing `createProposal` in #Body. noteId = `COMPANION_BODY_NOTE_ID` (default `projects/2026-06-22-companion-orchestrator`, PRJ-OR1T), agent = `builder` when a git repo is known for the component, else `claude`; cwd = that repo / the unit's working dir, else `~/.claude`. Approve uses the existing modes (headless file, or live). #Body never auto-dispatches (unchanged).
- Push: only severity high/critical, or a second consecutive failed investigation. Same sender gate as alerts (`bodyPushEnabled`).

**Contracts touched**
| contract | kind | change | compat |
|---|---|---|---|
| `GET /api/body/component/:id` | endpoint | + `investigation: {id, status, startedAt, finishedAt, rootCause, confidence, severity, proposalId, error} \| null` | additive |
| `POST /api/body/investigate` | endpoint NEW | `{component_id, state?, from_state?, trigger?}` → `{ok, status: started\|forwarded\|pending_host\|duplicate\|skipped\|not_owner\|disabled, id?, reason?}`; `{report}` → `{ok, status: applied\|duplicate}` | new, bearer-gated |
| `body_events` (notes DB) | table | new rows `kind='investigation'` (from_state null, to_state = state, detail = root cause + confidence + proposal) | collectors only read `alert_sent` |
| `orchestrator` / `orchestrator_task` | frame | report turns + proposal cards in `body` | unchanged shapes |
| brain context | internal | #Body / health questions also get an investigations digest | internal |

**Files — one owner (builder)**
| file | change | lines |
|---|---|---|
| `server/lib/body-investigate.ts` | NEW: types, kill switch, host routing, `gate()`, sqlite store, DTO, brain digest | ~330 |
| `server/lib/body-investigator.ts` | NEW: known paths from the id, prompt, argv, env allowlist, runner, JSON parse, turn/proposal text | ~380 |
| `server/lib/body-investigate-engine.ts` | NEW: engine (`consider`, `sweep`, run, forward, report, `receiveReport`), report applier, peer client — seams only, no sqlite | ~370 |
| `server/wiring/body-investigate.ts` | NEW: live instance (companion.db, notes DB, #Body, push, peer) + `startBodyInvestigate()` + brain digest | ~90 |
| `server/routes/body.ts` | `POST /api/body/investigate`; alert → `consider`; `investigation` on component detail | 74 → ~120 |
| `server/wiring/orchestrator.ts` | `brainContext` + investigations digest | +3 |
| `cli.ts` | `startBodyInvestigate()` | +2 |
| `scripts/body-investigate.ts` | NEW: one-shot CLI (smoke), prints the JSON, no store / no report | ~70 |
| `docs/body-api.md` | document both endpoint changes, config, behaviour | +60 |
| tests: `server/lib/body-investigate.test.ts`, `server/lib/body-investigator.test.ts`, `server/lib/body-investigate-engine.test.ts`, `server/routes/body.test.ts` (+route cases) | NEW / extended | — |

**Risks / failure modes**
- Zettlab's 2.1.284 may reject a flag (`--tools`, `--permission-mode dontAsk`, `--setting-sources`) → every Zettlab run fails → 2 failures push once per component per 12 h. Mitigation: kill switch; first Zettlab run checked by hand.
- ~~Approved Mac fixes land on Zettlab's queue~~ — resolved in the same PR: Mac fixes are forwarded and run live on the Mac (build notes). A Mac that is down at approve time → 503, retry later.
- `--add-dir /` widens Read to the whole disk; secret paths are denied by rule and the output is redacted, but an unknown secret location could still be read into the model context (it never leaves as an edit).
- Budget 10/day across a mass outage → the rest wait for the next day's window (sweep picks them up).

**Verify**
1. `bun test server/` green twice (trigger/dedupe, budgets + kill switch, routing local/forward/pending_host, prompt, argv shape, JSON parsing, proposal + no-fix, restart idempotence).
2. `bunx tsc --noEmit -p .` clean; archmap regenerated.
3. Real smoke on this Mac: `bun scripts/body-investigate.ts <dead mac component>` → JSON printed; `git status` of the touched dirs unchanged; no file writes outside the temp dir.
4. Manual (Jeremie, after deploy): set `COMPANION_BODY_PEER` on both hosts; a test dead component on Zettlab gets a 🔍 turn within 10 min; approve its card.

**Out of scope:** auto-applying any fix; investigating `ok`/`dormant`/`stopped`/`unknown`; GitHub/notes DB-side probes beyond reading local files; a #Body UI for investigations beyond the existing turn + card.

**Build notes (2026-10-04, `feat/body-auto-investigate`):**
- **Engine moved to `lib/`.** The plan had the engine in `wiring/body-investigate.ts`; its test loaded `orchestrator-db` and stole `orchestrator-chat.test.ts`'s legacy fixture (the P1 trap — 3 failures). The engine is now `lib/body-investigate-engine.ts` (seams only) and the wiring file is just the live instance, same split as dispatch-poller.
- **Stable cwd, not a temp dir.** The CLI leaves an empty `~/.claude/projects/<cwd>/memory` per distinct cwd, so a temp dir per run would pile up thousands of them. The investigator runs in `~/.claude-companion/investigate` (empty, ours).
- **Live instance is off under `bun test`** (`NODE_ENV=test`) so a test that reaches the default route can never spawn a real claude.
- **Smoke (this Mac, 2.1.289):** `bun scripts/body-investigate.ts mac:launchd:com.openai.atlas.update-helper` → 13 s, root cause "ChatGPT Atlas uninstalled, plist left behind (exit 78 EX_CONFIG)", confidence 0.9, severity low, retire=true, fix = bootout + move the plist aside. Twice, same verdict. `git status` of `~/.claude`, `~/claude-companion` and the worktree, the LaunchAgents listing and `launchctl list` unchanged; no file newer than the run in LaunchAgents / `~/.claude/{tools,hooks,agents,settings.json}`; no Companion hook fired.
- **Follow-up (Jeremie's choice, same PR): Mac fixes run LIVE ON THE MAC.** A `mac:*` fix card is recorded in companion.db `body_fix_cards` (host, component, cwd, note, agent). On Zettlab its approve (headless or live) is intercepted in `routes/orchestrator.ts` → `wiring/body-fix.ts#approveBodyFix`: it never files a queued notes DB row; it POSTs `/api/body/fix` to `COMPANION_BODY_PEER` (bearer, hop header, 30 s). The Mac (`runBodyFix`) makes one local #Body proposal row per fix id (`body_fix_runs`) and runs `approveLive` with the fix's cwd as the explicit cwd — `resolveLiveCwd` returns an explicit cwd before any note → repo mapping, so `~/claude-companion` is never picked. claimLive owner = `companion:<mac hostname>`. Zettlab stamps the Mac's notes DB id onto the card and marks it `filed`; the poller surfaces the live row. Mac unreachable / no peer → 503 `host_unreachable`, card stays `proposed` (nothing stamped before success; idempotency only caches successes). The Mac's 401/403 → 502 `host_refused`. zettlab/cloud cards: unchanged. Tests: `server/routes/body-fix.test.ts` (8) + 1 applier case. New files beyond the table: `server/lib/body-fix.ts`, `server/wiring/body-fix.ts`.
- **Cooldown signal.** `last_ok_at` keeps moving on some dead components (atlas: dead since 23:19, last ok 23:14 then later), so it is NOT used to break the cooldown; only a different state or an alert transition does.

### Change Plan — orchestrator-one-queue (2026-10-03)
**Request:** "Make the Companion orchestrator the brain's face, merged with dispatch: one queue." notes DB `tasks` becomes the only work queue. Orchestrator chat files, shows, unblocks, requeues and cancels notes DB agent tasks per channel. #Body brings vitals, alerts and blocked-work triage. Touches ~/claude-companion, ~/.claude/tools (dispatch.sh, dispatch-run.ts, dispatch-reconcile.ts; pm-nightly.py audited, no change), the tls-dashboard-v2 schema, and the iOS app.
**Done when:**
- A proposal approved (or auto-filed) in a channel shows up as a notes DB task (`agent:<slug>`, `queued`) in /today. No new `orchestrator_tasks` row runs headless.
- Each channel lists its project's dispatch tasks live: queued/running/blocked/pr/completed/failed/cancelled, with PR link and result ref. Blocked tasks can be answered and requeued from the phone. Cancel works for queued, blocked and failed tasks.
- The brain in #Body gets the body digest plus the blocked-queue digest. The new iOS build shows vitals and `body_alert` there.

**Target shape & drift**
- Leader reference: Linear Agents API (developers.linear.app/docs/agents) and GitHub Copilot coding agent ("assign issue → PR"). Mapping: Issue → `tasks` row · Issue.delegate → `assignee agent:<slug>` · AgentSession → one run (`dispatch_run_id`) · session `awaitingInput` + `elicitation` activity → `blocked` + `dispatch_blocker` · the human's reply to the elicitation, which resumes the session → **unblock** (answer appended to `description`, then requeue) · `response` activity → result note (`dispatch_result_ref`) · PR attachment → `dispatch_pr_url` · Project → `notes` (projects/) · agent activity log → `agent_activity`.
- Reference for this intent: (1) one durable queue as the system of record. Chat, /today, dashboard and Telegram are views that issue commands; no surface owns a private task table. (2) Every writer uses guarded compare-and-set transitions plus an append-only ledger row. (3) Runners claim work atomically: headless dispatch-run, or the Companion live-pane runner. The brain only proposes and files work. (4) Status flows from the record (poll); a push is only a nudge and never carries state. (5) Projects are the grouping key and a channel is a view onto one project. (6) Additive DTOs on one WS.
- Deviations today: two queues and two state vocabularies (sqlite `orchestrator_tasks` vs notes DB). The PR URL and result ref live only in the note body, and dispatch-reconcile regex-parses them. There is no `cancelled` state. `dispatch.sh` UPDATE is unguarded (last writer wins). dispatch-run's prompt is `tasks.text` only, so there is no way to answer a block. Channels map to a project only by `cwd`. `orchestrator-chat.ts` holds db, turns, tasks, channels and trust (508 lines, 36 exports). `reapStalled` assumes every `running` row belongs to dispatch-run. iOS `Models.swift` (775) and `CompanionSocket.swift` (649) are over cap. STATE.md decision "Phase 7 autonomy… Revisit if: hosts need one shared queue" — this is that revisit.
- This change moves toward (1)–(6) and fixes all the dispatch-side deviations above. Left for follow-up: F1 brain-issued actions (requeue/unblock from a chat sentence) · F2 accept/mark-done from the phone · F3 split dispatch-run.ts (621) into runner + `dispatch-repos.ts` · F4 dispatch-reconcile reads the env token first (today it reads the dashboard .env only) · F5 /today shows `cancelled` and the Companion source · F6 split CompanionSocket.swift · F7 drop legacy local task history after 90 days read-only.

**State decisions**
- Work queue (status, assignee, blocker, run, PR, result): Notes DB `tasks`. Writers: dispatch-run.ts/dispatch.sh (claim, run outcome, stall), pm-nightly.py (NULL→queued, orphan close), dispatch-reconcile.ts (merged→done), and Companion `lib/dispatch-tasks.ts`. Companion's operations are file, cancel, requeue, unblock, claimLive, finishLive. Every UPDATE is guarded `AND dispatch_status IN (<expected>)`, and every write has an `agent_activity` row (`dispatch:<state>`, meta `{source:"companion",host,channel}`). The change is announced by the `orchestrator_task` frame, emitted by the `wiring/dispatch.ts` poller. Persistence: Notes DB.
- New notes DB columns: `dispatch_result_ref`, `dispatch_pr_url` (TEXT, nullable). dispatch-run is the only writer. New state `cancelled` (sets `done=1`; requeue sets it back to `done=0`).
- Proposals stay in Companion sqlite `orchestrator_tasks` (`proposed|rejected|filed`) with a new column `dispatch_task_id`. Filing flips `proposed→filed` and stamps a pre-generated 32-hex notes DB id in one sqlite UPDATE, then runs `INSERT OR IGNORE` into the notes DB with that id. Retries are therefore idempotent. Rejected drafts never reach the notes DB, and pm-nightly cannot queue a draft. `listTasks` hides `filed`.
- Tmux worker runner is **kept as opt-in "live" mode** (Phase 4), not retired. It is the only path with a watchable pane and mid-task phone approvals (29/33 ok). Its record is a notes DB row claimed at filing: `running`, `dispatch_owner='companion:<host>'`. dispatch-run only picks `queued` rows and its reaper skips `companion:%`. The local row keeps the tmux identity. The WIP cap of 3 applies to live mode only. Default mode is headless.
- Legacy history (pre-Phase-2 local tasks) stays read-only in sqlite and is listed with `source:"local"`. There is no migration into the notes DB: those rows have no note_id, and the notes DB `note_id` is NOT NULL.
- Channel ↔ project: `orchestrator_channels.note_id` plus a cached `note_title` and `note_ref`. There is at most one non-archived channel per note_id. Set by create with `noteId` or by `POST channels/<id>/link`; announced by `orchestrator_channel`. A channel's tasks are those whose `note_id` matches. #General shows agent tasks of unlinked notes plus everything filed from General. #Body shows blocked tasks across all notes.
- Status flow: the Companion polls the notes DB every 20 s. The poll query covers agent tasks updated since the cursor, plus open ones, over a 7-day window. `/hooks/dispatch-event` (stateless, rate-limited to one call per 2 s) triggers an immediate poll and is called by dispatch.sh after each transition. The diff is keyed on the value `(dispatch_status, updated_at, done, pr_url)`, not on counts. The announce cursor is persisted in sqlite table `dispatch_seen(task_id PK, status, updated_at)`, owned by `lib/dispatch-mirror.ts`, so a restart does not re-announce. A blocked or PR transition appends one orchestrator turn in the owning channel and fires a gated APNs push.
- Auth: Companion writes with the same `TURSO_AUTH_TOKEN` it already reads (agent env, never logged). Writes go only through named, guarded functions in `lib/dispatch-tasks.ts`; there is no generic SQL route. The phone never sees the token. Every new `/api/orchestrator/*` route stays behind the bearer gate. On HTTP 401 `turso.ts` clears the cached token and re-reads it once (rotation is pending per memory).

**Contracts touched** (map + grep)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `orchestrator_task` | frame | task DTO gains `source, dispatchStatus, agent, noteId, projectTitle, prUrl, resultRef, blocker, done, owner, mode`. Notes DB tasks are mapped to legacy `status` (queued→queued, running→running, completed/pr→done, blocked/failed→error, cancelled→cancelled). `logTail` carries a "PR <url> · <verdict>" summary and `cwd` carries the project title (display-only for `source:"dispatch"`) | ios WSFrame.swift → AppState+SocketEvents | additive. The shipped build renders, counts and cancels these tasks; unblock and requeue need the new build |
| `orchestrator_channel` | frame | +`noteId, noteTitle, noteRef, counts{queued,running,blocked,pr}` | ios WSFrame.swift | additive |
| `orchestrator_queue` | frame NEW | `{cap,live,queued,dispatch:{queued,running,blocked,pr}}` | new iOS build | the shipped build decodes it as `.unknown`, safe |
| `body_alert` | frame | unchanged; first iOS consumer | new iOS build | safe |
| `GET /api/orchestrator/thread` | endpoint | `tasks` = proposals + notes DB tasks for the channel + legacy local rows; `queue.dispatch` added | ios CompanionClient.swift | additive |
| `POST /api/orchestrator/proposal/<id>/approve` | endpoint | files a notes DB task instead of spawning one. Response adds `dispatchTaskId`, `status:"queued"`. A replay on `filed` returns 200 with the same id. Optional body `{agent?, mode?:"live"}` (live from Phase 4) | ios CompanionClient.swift (ProposalCard, durable outbox) | same shape; idempotent |
| `POST /api/orchestrator/task/<id>/cancel` | endpoint | also accepts 32-hex notes DB ids (queued/blocked/failed). Running dispatch tasks return 409 `running_on_<owner>`; running live tasks keep the tmux kill | ios CompanionClient.swift | same shape |
| `POST /api/orchestrator/task/<id>/requeue` · `/unblock {answer}` · `GET …/task/<id>` · `POST …/channels/<id>/link {noteId\|null}` · `GET /api/orchestrator/projects` | endpoint NEW | see iOS contract | new iOS build | new |
| `POST /api/orchestrator/channels` | endpoint | +optional `noteId` | ios CompanionClient.swift | additive |
| `POST /api/orchestrator/dispatch` | endpoint | files to the notes DB; body +`noteId, agent`; `cwd` only for `mode:"live"` | none (map) | internal |
| `POST /hooks/dispatch-event` | hook NEW | `{taskId?}` → 202, nudge only | dispatch.sh (shell; map blind spot) | new |
| Notes DB `tasks` | table | +2 columns, +`cancelled`, guarded transitions | dispatch-run.ts, dispatch.sh, pm-nightly.py, dispatch-reconcile.ts, dashboard today-cron.ts / ticket-dispatch.ts | additive. today-cron reads `done=0` only, so cancelled rows drop out |

**iOS contract (exact)** — written to `docs/orchestrator-dispatch-api.md`; all fields decoded permissively.
- `DispatchTaskDTO` (inside `task` of `orchestrator_task` and in `tasks[]`): `{taskId, threadId, prompt(=title), cwd, reasoning, status(legacy), logTail?, sessionKey?, tmuxSession?, createdAt(ms), updatedAt(ms), source:"dispatch"|"local"|"proposal", dispatchStatus:"queued"|"running"|"blocked"|"pr"|"completed"|"failed"|"cancelled"|null, agent, noteId, projectTitle, prUrl?, resultRef?, blocker?, done:bool, owner?, mode:"headless"|"live"}`. `pr` = completed with prUrl.
- `GET /api/orchestrator/task/<id>` → `{ok, task: DispatchTaskDTO, description, result?: {ref, title, excerpt(≤4000)}, activity:[{action, summary, ts}](≤20)}`.
- `POST /api/orchestrator/task/<id>/unblock {answer:string(1..4000)}` → `{ok, task}`; 409 unless `blocked`. Appends `\n\n[unblock <ISO>] <answer>` to `description`, then sets status queued.
- `POST …/task/<id>/requeue` → `{ok, task}`; allowed from blocked|failed|cancelled|completed-not-done.
- `POST …/task/<id>/cancel` → `{ok, taskId, status:"cancelled"}` | 409 `{ok:false, error}`.
- `POST …/channels/<id>/link {noteId: string|null}` → `{ok, channel}`; 409 `note_linked_elsewhere`.
- `GET /api/orchestrator/projects` → `{projects:[{noteId, ref, title, openAgentTasks}]}` (active `projects/` notes, 5-min cache).
- Errors: 503 `{ok:false, error:"turso_unreachable"}` on any notes DB failure (body-api.md style).

**Files — one owner each** (S = builder-server, T = builder-tools, D = builder-dashboard, I = builder-ios)
| file | owner | change | lines now → after cap check |
|---|---|---|---|
| `server/lib/orchestrator-db.ts` | S | NEW: `db, GENERAL_CHANNEL`. Holds schema and migrations (+`note_id, note_title, note_ref` on channels; +`dispatch_task_id` on tasks; `dispatch_seen`) | 0 → ~110 ✓ |
| `server/lib/orchestrator-chat.ts` | S | split: db and channels move out. Adds `markFiled, getTaskByDispatchId`; `TaskStatus` +`filed`; listTasks hides filed | 508 → ~360 ✓ |
| `server/lib/orchestrator-channels.ts` | S | NEW: `Channel, ChannelTrust, AUTO_ELIGIBLE_STREAK, channelTrust, listChannels, getChannel, createChannel, ensureChannel, setChannelAuto, setChannelNote, getChannelByNote` (trust counts `filed` as approved) | 0 → ~190 ✓ |
| `server/lib/dispatch-tasks.ts` | S | NEW: `DispatchStatus, DispatchTask, toTaskDto, legacyStatus, listDispatchTasks, getDispatchTask, fileTask, cancelDispatchTask, requeueTask, unblockTask, claimLive, finishLive, listProjects, AGENT_ALLOWLIST`. Takes QueryFn/BatchFn as parameters so tests can inject fakes | 0 → ~300 ✓ |
| `server/lib/dispatch-mirror.ts` | S | NEW: `seenKey, lastSeen, markSeen` (sqlite `dispatch_seen`) | 0 → ~60 ✓ |
| `server/lib/turso.ts` | S | +`tursoBatch` (multi-statement, returns `affected[]`); clear cache and retry once on 401 | 112 → ~160 ✓ |
| `server/wiring/dispatch.ts` | S | NEW: `dispatchPoller{start,nudge}, emitDispatchTask, dispatchCounts, dispatchDigestFor, projectCandidates` (+ blocked/pr turn + push) | 0 → ~220 ✓ |
| `server/wiring/orchestrator.ts` | S | the approve and auto paths call `fileProposal()`. `executeDispatch` is used only for `mode:"live"` (Phase 4). Brain context = body digest + dispatch digest. Imports updated | 316 → ~345 ✓ |
| `server/lib/orchestrator-brain.ts` | S | compose returns `{noteId, agent, title, prompt, reasoning}` from candidate projects and the agent allowlist; the server validates both | 220 → ~265 ✓ |
| `server/routes/orchestrator.ts` | S | new routes, notes DB-aware cancel, thread merge, withIdempotency on approve/unblock/requeue | 201 → ~340 ✓ |
| `server/routes/hooks.ts` | S | `/hooks/dispatch-event` → `dispatchPoller.nudge()`. Phase 4: the stop path calls `finishLive` when the task has `dispatch_task_id` | 569 → ~582 ✓ (near cap; any more → split the stop handler) |
| `server/wiring/body.ts`, `server/routes/body.test.ts`, `server/lib/orchestrator-chat.test.ts`, `server/routes/vault.test.ts` | S | import paths only (ensureChannel/Channel → orchestrator-channels) | ±0 |
| `server/lib/dispatch-tasks.test.ts`, `server/wiring/dispatch.test.ts`, `server/routes/orchestrator-dispatch.test.ts` | S | NEW tests (fake QueryFn; real sqlite via `COMPANION_DB_PATH`) | new |
| `docs/orchestrator-dispatch-api.md` | S | NEW contract doc (above) | new |
| `~/.claude/tools/dispatch.sh` | T | +`cancelled`; `DISPATCH_FROM=<state>` guard (skip the ledger insert and exit 3 when 0 rows are affected); fail-silent nudge `curl -m1 localhost:${COMPANION_PORT:-4245}/hooks/dispatch-event` | 103 → ~125 ✓ |
| `~/.claude/tools/dispatch-run.ts` | T | SELECT `description` into the prompt; write `dispatch_result_ref/pr_url`; reaper skips `dispatch_owner LIKE 'companion:%'`; final transitions use `DISPATCH_FROM=running` | 621 → ~645 ⚠ over 600. Not split now: the module is unmapped tooling and the change is +24 lines → F3 |
| `~/.claude/tools/dispatch-reconcile.ts` | T | read `dispatch_pr_url` first, body regex as fallback | 117 → ~122 ✓ |
| `~/.claude/tools/pm-nightly.py` | T | **no change**. Step 3 only touches `dispatch_status IS NULL`; Companion inserts `queued`; drafts never reach the notes DB | 115 |
| `tls-dashboard-v2/server/lib/data/schema.sql` + `tests/_helpers/test-db.ts` + live ALTER | D | +2 columns, update the state comment (three-file rule) | additive |
| iOS `Models.swift` → `OrchestratorModels.swift` | I | NEW file takes all Orchestrator* types + `DispatchInfo, ProjectRef, TaskDetail` | 775 → ~490 / 0 → ~330 ✓ |
| iOS `CompanionClient.swift`, `AppState+Orchestrator.swift`, `OrchestratorTaskRow.swift`, `WSFrame.swift` (+`orchestrator_queue`, `body_alert`), `UnblockSheet.swift` NEW, `BodyVitalsHeader.swift` NEW, `ChannelLinkPicker.swift` NEW | I | status chip by `dispatchStatus`, PR link, blocker, requeue/unblock/cancel, link picker, #Body vitals + alert banner. `CompanionSocket.swift` gets 0 lines: route the new cases via AppState+SocketEvents, else split first (F6) | each < 600 ✓ |

**Fan-in paths to guard**
- `fileProposal()` is reached from `POST /proposal/<id>/approve` (iOS taps and durable-outbox replays) and from `runBrain` auto mode. The filed id is stamped in sqlite before the notes DB `INSERT OR IGNORE`; a replay on `filed` returns the same id. Never two notes DB rows.
- `orchestrator_task` frames come from `emitTask` (local) and `emitDispatchTask` (notes DB). Both use the one `toTaskDto`. Id spaces are disjoint (8-char vs 32-hex), so iOS upsert-by-id cannot collide.
- Notes DB transitions come from 4 writers. Cancel vs dispatch-run's final `completed/blocked`: whichever guarded UPDATE lands first wins, and the loser no-ops (dispatch.sh exit 3, no ledger row). The **guard line is in dispatch.sh**, and dispatch-run must pass `DISPATCH_FROM=running`.
- `setTaskStatus/emitTask/orchEmit/workerQueue` from the `hooks.ts#POST /hooks/stop` path: in live mode `finishLive` is guarded `WHERE dispatch_status='running' AND dispatch_owner=?`, so a second stop is a no-op.
- `tursoQuery()` fan-in (receipt-qa-worker, routes/body, routes/goals, wiring/body): the 401 retry must keep `TursoUnreachable` generic, with no SQL or token in errors.
- `channelTrust()`: `filed` counts as approved, so auto eligibility survives the switch.

**Risks**
- The Companion host's token may lack write scope, or be missing on the Mac → filing returns 503. Mitigation: Verify 2 on both hosts before Phase 2 ships.
- Phase 2 shipped before Phase 0 would give workers the title only (dispatch-run reads `text`). Mitigation: hard gate, and Phase 2's checklist confirms `description` is in the prompt.
- The stall reaper would re-run a long live task headless. Mitigation: the `companion:%` skip, plus a test.
- A brain-picked agent slug or note that cannot dispatch → `not found` / `no repo mapped` blocks. Mitigation: server-side allowlist (agents dir + AGENT_ALIASES), notes from `/projects`; the blocker is surfaced and answerable.
- Restart re-announce or push storm. Mitigation: `dispatch_seen` is persisted, and the first poll after boot seeds it silently.
- Two hosts poll the same queue and both announce. Mitigation: each host appends turns only to its own sqlite (that is fine), but push only from the host whose `COMPANION_DISPATCH_PUSH=1` (Zettlab).
- Map blind spots (archmap adapter bugs to file): the shell caller of `/hooks/dispatch-event`; iOS consumers of `receipt_qa`/`approval_history` (CompanionSocket emits `.receiptQA`/`.approvalHistory`, but the map shows none); the dead iOS alias `orchestrator_proposal`.
- kb: touched modules have no third-party externals (bun:sqlite and node builtins only), so no external gotchas were checked.

**Rollout — each phase shippable**
- **P0 tools+schema (T, D):** columns, `cancelled`, guarded dispatch.sh, dispatch-run (description, ref/pr columns, reaper skip), reconcile, nudge. Benefits /today on its own.
- **P1 read path (S):** db/channels split, dispatch-tasks reads, poller, DTO, link + projects routes, thread merge, blocked/pr turns. The shipped iOS app already sees dispatch tasks.
- **P2 write path (S, then I):** approve/auto/dispatch file to the notes DB; cancel/requeue/unblock routes. iOS build N+1 adds actions, link picker and the models split. The local headless spawn path is off from here.
- **P3 #Body triage (S, I):** dispatch digest in brain context, `orchestrator_queue` frame, iOS vitals header + `body_alert` banner.
- **P4 live mode (S, I):** `mode:"live"` claims the notes DB row, then runs the tmux runner; stop hook → `finishLive`. iOS "Run live" on the proposal card. Remove `createTask`/`createQueuedTask` headless callers.

**Verify**
1. `bun test server/` green, including new: fileProposal twice gives one notes DB insert; legacy status map per state; poller emits once per value change, not on a count-only change; the cancel-vs-complete race (fake) gives one winner.
2. On each host (Mac, Zettlab): `curl -X POST /api/orchestrator/task/<test-id>/requeue` against a scratch task → 200, the notes DB row is `queued`, and an `agent_activity` row has `source:"companion"`.
3. `DISPATCH_FROM=running dispatch.sh <id> completed` on a `cancelled` row → exit 3, row unchanged, no ledger row.
4. `bun dispatch-run.ts --mock --task <id>` → `dispatch_result_ref` set; the `--mock-status pr` variant sets `dispatch_pr_url`; the prompt log shows the description.
5. Seed a `running` row with owner `companion:test` and started_at −2 h → `reapStalled` leaves it.
6. Restart Companion → no duplicate blocked/pr turns, no push.
7. **Manual pass by Jeremie on the running build** (shipped build after P1, build N+1 after P2/P3): (a) #General Tasks panel lists this week's dispatch tasks; blocked/failed show as error, PR tasks show done with the PR line. (b) Link a channel to PRJ-WCLS → only dashboard tasks appear, with counts on the rail. (c) Ask for a small dashboard fix → proposal card → Approve → card leaves, task appears `queued` within 20 s and shows up in /today. Drain → chip `running` → `pr` with a tappable PR link and one push. (d) Answer a blocked task → its row goes `queued`; after the next drain the result note quotes your answer. (e) Cancel a queued task → `cancelled`, gone from /today. Cancel a running one → refusal names the host. (f) #Body: vitals header, a test `POST /api/body/alert` shows a banner and a turn, and "what's blocked?" lists blocked tasks with reasons. (g) Auto-dispatch ON in a linked channel → filing has no tap, and the reasoning turn is visible. The plan is not shipped until this pass is clean.

**Out of scope:** F1–F7; brain executing requeue/unblock itself; Telegram/dispatch-cron notification changes; migrating legacy local tasks into the notes DB; dashboard UI for Companion-filed tasks; multi-host live-mode scheduling.

**P1 notes (read path, 2026-10-03):** shipped on `feat/orch-p1-read`. One deviation from the file table: the poller policy lives in `server/lib/dispatch-poller.ts` (pure, seams only) and `server/wiring/dispatch.ts` is just the live instance; its test is `server/lib/dispatch-poller.test.ts`. Reason: bun shares one module registry across test files, so a `wiring/` test that imports sqlite would load `orchestrator-db` before `orchestrator-chat.test.ts` seeds its legacy fixture. The sqlite cursor, link and route tests live in `server/routes/orchestrator-dispatch.test.ts`. Announce rules: the first-ever poll (empty `dispatch_seen`) seeds silently. After a restart, the first poll appends catch-up turns for real transitions but never pushes. Turns fire on blocked / pr / completed / done (failed and cancelled stay silent). Pushes fire on blocked / pr only, at most 3 per poll plus one overflow push, and only with `COMPANION_DISPATCH_PUSH=1`. The P0 columns are probed via `pragma_table_info`, re-probed every 10 min and after any failed poll. `/hooks/dispatch-event` takes loopback, or any peer with the bearer. Notes DB 401 → re-read the agent token once. Not in P1 (P2): `fileProposal`, `markFiled`, `listTasks` hiding `filed`, notes DB-aware cancel/requeue/unblock, create channel with `noteId`, brain context. In P1 the shipped build shows dispatch tasks but cannot cancel them: the cancel route still 404s on the notes DB ids.

**P2/P3 notes (write path + #Body triage, 2026-10-03):** shipped on `feat/orch-p2-write`. Deviations from the plan:
- **Filing order.** The notes DB id is stamped with COALESCE while the row is still `proposed`. Then comes `INSERT OR IGNORE` with that id, and only then `proposed→filed`. The plan had one UPDATE flipping to `filed` first. The change means a notes DB failure leaves the card `proposed` and retryable, not hidden. A replay reuses the stamped id, so there is still never a second row. If an approve dies after the insert and the card is then rejected, the reject withdraws that row (best-effort guarded `queued→cancelled`).
- **Proposal target columns.** `orchestrator_tasks` gains `note_id, agent, title`. Compose now offers the active projects and the agent allowlist. The brain's `noteId` is kept only if it is one of `/projects`, and `agent` only if dispatch-run can start it. Otherwise the channel's note and `builder` apply. With no note at all, approve → 422 `no_project`.
- **Writes.** `turso.ts` gains `tursoExec` (rows + `affected_row_count`) rather than a multi-statement `tursoBatch`. Each write is a pre-read, the guarded UPDATE, a re-read, then the ledger row only when 1 row was affected.
- **Notes DB ids.** They are 32-hex or a dashed UUID (dashboard-made tasks): `DISPATCH_ID = /^[A-Za-z0-9-]{16,64}$/`. Local ids are checked first.
- **Unblock marker.** `\n\n[unblock YYYY-MM-DD] <answer>` (UTC date). dispatch-run reads `description` verbatim and has no marker parser.
- **Live mode.** `approve {mode:"live"}` and `POST /dispatch {mode:"live"}` keep the pre-P4 tmux path, with no notes DB row yet. P4 adds `claimLive/finishLive`.
- **#Body thread.** `vitals` was added to `/thread?channel=body`. The `body_alert` frame is unchanged; the banner contract is in `docs/orchestrator-dispatch-api.md`.

Tests: `server/routes/orchestrator-write.test.ts` (fake notes DB = in-memory bun:sqlite behind the QueryFn/ExecFn seams), plus additions in `lib/dispatch-tasks.test.ts`, `lib/dispatch-poller.test.ts`, `lib/turso.test.ts`. Not yet done in P2: the brain issuing requeue/unblock itself (F1), and live mode (P4).

**P4 notes (live mode, 2026-10-03):** built on `feat/orch-p4-live` (server only; iOS "Run live" is a separate build). `claimLive` / `finishLive` / `listLiveOwned` are in `lib/dispatch-tasks.ts`; the live flow (cap, cwd, claim, spawn, stop, cancel, boot reconcile) is in a new `server/wiring/live.ts` behind a `LiveRunner` seam (`tmuxRunner` = `executeDispatch` + tmux kill / capture). dispatch-run's reaper skip of `companion:%` is confirmed (`reapStalled`, dispatch-run.ts:158-161). Deviations from the plan:
- **New files.** `server/wiring/live.ts` (the file table put live mode in `wiring/orchestrator.ts`, which would have gone past 560 lines) and `server/lib/live-repo.ts`. dispatch-run's `REPO_MAP` is not exported (the file runs when imported), so it is parsed as text, read-only. cwd order: body `cwd` (must exist) → the note's mapped repo → the proposal's cwd → the channel's cwd → 422 `no_cwd`.
- **Spawn gate.** Notes DB `INSERT OR IGNORE` keeps it to one row. One worker is guaranteed by the local row still being `proposed` plus an in-process `spawning` set (checked and set with no await in between). There is no extra sqlite state: flipping to `dispatched` before the tmux session exists would let the cwd binder grab the row.
- **Cap.** `countLiveTasks()` + slots reserved between the cap check and the spawn. Over cap → 429, with no FIFO parking for live (Phase 7's queue no longer admits anything). `workerQueue.drain` stays only for legacy `queued` rows left over from before P4.
- **`POST /dispatch {mode:"live"}`** claims first, then creates its local worker row as a proposal row (`createProposal` + `stampDispatchId`), so it shares the approve path. If notes DB fails, nothing local is left behind.
- **`createTask` / `createQueuedTask`** have no production caller left (the last one, `dispatchLive`, is gone). The functions stay as legacy-history fixtures for `orchestrator-chat.test.ts`.
- **DTO.** The live notes DB row carries `tmuxSession, tmuxSocket, sessionKey` and a new `localTaskId` (worker output frames and worker reply turns use the local id). The local worker row is hidden from `listTasks`, and on the wire it reads `status:"filed"`, so the proposal card leaves and there is no duplicate card. `workerTail.resumeAll` now uses `listLiveTasks()` (unlimited, includes hidden live rows).
- **Ledger.** finishLive writes `dispatch:completed` (dispatch.sh vocabulary) with `meta.pr` when a PR URL was found, not `dispatch:pr`. The PR URL is the last `github.com/<o>/<r>/pull/<n>` in the worker's final message. The result ref is the last `RES-XXXX` in that message.
- **Boot reconcile** goes beyond "failed": if the local row already says `done` / `cancelled` and only the notes DB write was lost, the row goes `completed` / `cancelled`. Otherwise it is `failed`, blocker "companion restarted; worker lost", with one turn. A pane that vanished mid-run (worker tail) → `failed`, "worker exited without a stop hook".
- **Finish = first turn-end**, the Phase 1 semantics. The first stop hook closes the local task, so the notes DB row completes then too. A worker that needs several turns (phone approvals mid-task do not end the turn) still completes at its first real turn-end.

Tests: `server/routes/orchestrator-live.test.ts` (fake notes DB + fake runner) and `server/lib/live-repo.test.ts`. Smoke: `bun cli.ts` on port 4392 with a temp HOME and DB, and `TURSO_DATABASE_URL` pointed at a local fake Hrana server. Boot reconcile failed the orphan row owned here and left `companion:zettlab` and headless rows alone. `/dispatch` live → 422 `no_project` / `no_cwd`. Cancel of another host's row → 409 `running_on_companion:zettlab`. Cancel of a row owned here → 200 `cancelled`, `done=1`, and a replay → 409. `/thread` shows `mode:"live"` / `"headless"`. Not exercised for real: a tmux + Claude spawn and the real stop hook (the server has no fake runner switch), and the 429 over HTTP.

### Change Plan — images-in-feed-server (2026-09-23) — ✅ shipped #41 (`321cab7`), both hosts deployed 2026-09-23 with sharp 0.34.5; Codex HIGH (unbounded pending buffers) fixed post-review in `05316b0`; drift CLEAN
**Request:** RES-L5NG step 3, server half. Forward `tool_result` image blocks (base64: Read on a PNG, MCP screenshots) to the feed as a new `FeedEvent` kind `"image"`. Downscale to 1024px long edge JPEG q80 into `~/.claude-companion/media/<sha>.jpg`. Serve via `GET /api/media/:id`. Prune with the 200-event feed cap plus a 200 MB dir cap. Replay on reconnect. Older clients ignore the kind. `![alt](path)` refs in assistant text if cheap.
**Done when:**
- A Read of a PNG or a computer-use screenshot in a live session produces one `event` frame `{kind:"image", mediaId, width, height, tool, caption}` and the same event is in the `init.feed` replay.
- `GET /api/media/<id>` with the bearer token returns the JPEG (`image/jpeg`, immutable cache). Without the token it returns 401. An unknown or malformed id returns 404.
- Files leave the media dir when their last feed event is evicted, and the dir never exceeds 200 MB. `bun test` is green.

**Target shape & drift**
- Reference (Slack Web API file object, from its public reference): `file.id` maps to `mediaId`. `thumb_1024` + `thumb_1024_w/h` maps to our single 1024px JPEG + `width/height`. `url_private` (Bearer auth required) maps to `GET /api/media/:id`. The message carries a file *reference*, never bytes.
- Target: content-addressed media store in one leaf lib that does fs + encode only. Feed events carry references. Feed lifecycle (append/evict) is the only thing that frees resources. Routes stay thin. Clients switch on `kind` with a default.
- Target: transcript reader is incremental by byte offset, as `codex-feed.ts` already is with `offsets: Map`.
- Deviations today:
  - `readTranscriptDelta` does `readFileSync` + `JSON.parse` of the WHOLE transcript every 1.5 s tick. Screenshot sessions carry MBs of base64 per file.
  - The feed cap trim in `appendFeedEvent` is silent: no evict signal, so nothing can free resources tied to an event.
  - `FeedEvent` is hand-copied in three places: server `lib/feed.ts`, PWA `hooks/use-companion.ts:43-64`, iOS `WSFrame.swift:308`. No contract test.
  - `sharp` sits in devDependencies, unused by server code.
- Moves toward: a content-addressed store in a leaf lib (`lib/media.ts`), an explicit evict signal in `feed.ts`, and reference-not-bytes on the wire.
- Leaves for follow-up (to file on PRJ-WCLS/Companion, `agent:builder`):
  1. Offset-based incremental transcript reader.
  2. A cross-repo FeedEvent contract test (fixture JSON decoded by the PWA type and by iOS `FeedEventPayload`).
  3. PWA rendering of `image` (the PWA returns null today, which is safe).
  4. User-pasted images (direct `image` blocks in `user` entries). The survey of 37 recent image-bearing transcripts found 0; all 906 were inside `tool_result`.

**State decisions**
- **Media files** live in `lib/media.ts`. The dir is `COMPANION_MEDIA_DIR ?? ~/.claude-companion/media`, which lets tests use a temp dir, same pattern as `COMPANION_DB_PATH`.
  - Mutated only by `storeImageBase64()`, `storeImageFile()`, `expireMedia()` and `enforceMediaCap()` (both via `sweepMedia()`). Persistence is plain files `<id>.jpg`.
  - `mediaId` = first 32 hex of sha256 of the source bytes. The same image read twice gives one file.
  - If `<id>.jpg` already exists, skip the encode, read dims via `sharp(path).metadata()` (header only), and `utimes` the file so the byte cap sees it as fresh.
- **Encode queue** is module-level in `lib/media.ts`: at most 2 concurrent sharp jobs, plus `sharp.concurrency(1)`. A burst of 50 screenshots must not starve the hook path.
- **Byte total** (`let mediaBytes`) is in `lib/media.ts`. It is seeded by one dir scan on first use and updated per write/unlink. When above 200 MB (`COMPANION_MEDIA_MAX_BYTES`), unlink oldest-by-mtime until under. There is no announcement: a phone fetching a pruned id gets 404 and shows a placeholder.
- **Seen images** use a new `PathState.seenImages: Set<string>` in `lib/transcript.ts`. Its keys are `tu:<tool_use_id>:<blockIdx>` and `md:<realpath>:<mtimeMs>`. The set is marked BEFORE the async encode, so the next 1.5 s tick never double-queues. A silent read marks the set without encoding.
- **Image events** use a stable id `img:<seen-key>`, so the feed id-dedupe makes re-reads idempotent and iOS can dedupe. `ts` is captured at detection, not after the encode, so the event sorts by when the tool returned.
  - Image events are NOT counted in `readTranscriptDelta`'s return value and do NOT set `streamedThisTurn`. `recordTurnEnd`'s retry and wrap-up policy (`activity.ts:332-358`) stay text-only.
- **Evict signal**: `feed.ts` gains `onFeedEvict(fn(evicted: FeedEvent[]))`. It fires on the cap trim and inside `pruneFeedForSession`. `feed_pruned` stays byte-identical: same ids, still session-prune only.
- **Media lifetime** is decoupled from the feed (2026-09-23). Files are never freed on feed eviction or session prune, because the phone's cached conversation outlives the 200-event feed and files are content-addressed and shared across sessions. `sweepMedia()` = age cap (`COMPANION_MEDIA_MAX_AGE` seconds, default 7 d, by mtime) + byte cap. It runs on every write, and `wiring/media.ts` also runs it at import and on a 1 h unref'd timer.

**Contracts touched**
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `event` | WS frame | new `event.kind:"image"` + fields `mediaId,width,height,caption` (`tool` reused; identity = `cwd/tty/sessionId`) | client/hooks/use-companion.ts:351-353; ref: ios WSFrame.swift:57-62, CompanionSocket.swift:332, AppState+SocketEvents.swift:144-145 → 200-248 | additive. iOS decodes `kind` as String (WSFrame.swift:333) and hits `default: break` (AppState+SocketEvents.swift:245). Unknown keys are ignored by explicit CodingKeys (WSFrame.swift:324). PWA `feed-line.tsx:92` returns null. Safe |
| `init.feed` | WS frame | may contain `image` events | ws.ts:56 (emit); client use-companion.ts:375; ref: ios WSFrame.swift:136/155, CompanionSocket.swift:292-295 | additive, same decode path |
| `GET /api/feed` | endpoint | may contain `image` events | routes/api.ts:334-341; map lists no caller | additive |
| `FeedEvent` / `EventKind` | TS type | `+ "image"`, `+ mediaId?, width?, height?, caption?` | server: feed.ts:7-39, wiring/events.ts:5,112-113, codex-feed.ts:13,64,103,140,149,236, activity.ts:26 + appendFeedEvent at 198/239/277/361, transcript.ts:2,253. client: use-companion.ts:43-64,97,182, feed-line.tsx:1,7,96-104, terminal-feed.tsx:2,6. ref ios: WSFrame.swift:308-345, CompanionSocket.swift:37-77 | optional fields only |
| `GET /api/media/:id` | endpoint | NEW | none yet; the iOS client half will call it pinned to the event's origin host, like `POST /api/attach` | new |
| `feed_pruned` | WS frame | unchanged | client use-companion.ts | n/a |

The key is not set on image events. `transcript.ts` has no exact public key, same as `assistant_text` at transcript.ts:253. Clients resolve it via `ev.key ?? sessionKey(forTty:…)` at AppState+SocketEvents.swift:201. The request listed `key`; this plan deliberately omits it.

**Files — one owner each (all: builder)**
| file | change | lines now → after (cap 600) |
|---|---|---|
| `server/lib/media.ts` | NEW: `storeImageBase64`, `storeImageFile`, `sweepMedia`, `expireMedia`, `enforceMediaCap`, `mediaPath`, `isMediaId`, `MediaRef`. sharp `.rotate().resize({width:1024,height:1024,fit:"inside",withoutEnlargement:true}).jpeg({quality:80})`. Refuse sources over 20 MB decoded. Keep `limitInputPixels` at its default. A decode failure returns null and logs one line | 0 → ~150 ✓ |
| `server/lib/media.test.ts` | NEW: real temp dir via env; see Verify | 0 → ~120 |
| `server/lib/transcript.ts` | Build `toolUses: Map<id,{name,input}>` from assistant `tool_use` blocks in the same pass. Walk `user` entries' `tool_result.content[]` for `image`/base64. Caption is the Read input's `basename(file_path)`, else the first sibling `text` block clamped to 140, else the tool name. `![alt](path)` in text blocks: absolute or `s.cwd`-relative, ext png/jpe?g/gif/webp, `realpath` exists, 20 MB max, caption = alt. `void` the async ingest then `appendFeedEvent`. Add `seenImages` to PathState + `getState` init | 273 → ~350 ✓ |
| `server/lib/transcript.test.ts` | add image cases; existing assertions untouched | +~70 |
| `server/lib/feed.ts` | `EventKind + "image"`, 4 optional fields, `onFeedEvict`. Collect evicted events during the splice, then fire listeners once AFTER the loop with a copied array. Listeners are read-only observers (doc comment: unlink only, never append) | 97 → ~130 ✓ |
| `server/lib/feed.test.ts` | NEW: evict fires on cap trim and on session prune with a copied array, after the splice; `feed_pruned` payload unchanged; a listener that calls `appendFeedEvent` from inside evict does not corrupt the prune loop (all matching events still removed, feed length consistent) | 0 → ~80 |
| `server/wiring/media.ts` | `sweepMedia()` at import + hourly timer. No feed listener. Exports nothing | ~15 |
| `server/routes/media.ts` | NEW: `handleMediaRoute`. `GET /api/media/:id`, id must match `^[a-f0-9]{32}$` (blocks traversal), `Bun.file`. Headers: `Content-Type: image/jpeg`, `Cache-Control: private, max-age=31536000, immutable`, `ETag: "<id>"`. `If-None-Match` → 304. Missing → 404 | 0 → ~40 ✓ |
| `server/routes/media.test.ts` | NEW: calls `handleMediaRoute` directly with a temp `COMPANION_MEDIA_DIR`: 200 + headers, unknown id 404, `..%2Fauth.token` and non-hex ids 404, matching `If-None-Match` 304, non-GET → null. The 401 lives in the server gate and is verified by curl (Verify 3), not by this test | 0 → ~60 |
| `server/companion-server.ts` | `import "./wiring/media"`; add `handleMediaRoute` to the route chain. Auth is already enforced by the `/api/` gate (Bearer or `?token=`) | 89 → ~92 ✓ |
| `package.json` + `bun.lock` | move `sharp ^0.34.5` from devDependencies to dependencies (already locked, linux-x64 + darwin-arm64 binaries present) | — |

**Dependency choice:** `sharp` 0.34.5 is already in the lockfile. It was checked today under Bun 1.3.11 on the Mac: a 2000x1000 input came out 1024x512 JPEG. Bun has no native image API (`Bun.Image` is undefined). `jimp` would add a new pure-JS dependency that is about 10x slower on 1080p screenshots. `sips` is macOS-only and Zettlab is Linux.

**Fan-in paths to guard**
- `readTranscriptDelta()` is reached from the 1.5 s poll (`activity.ts:74`), tool-end (`:251`), prompt priming, which is silent (`:299`), and the turn-end retry loop (`:350,355`, up to 16 reads in 4 s). The dedupe must be synchronous: mark `seenImages` before `void ingest`. Otherwise the retry loop queues the same image up to 16 times.
- `appendFeedEvent()` is reached from activity.ts, codex-feed.ts and transcript.ts. No media listener is on its evict hook any more.
- `pruneFeedForSession()` runs from session-end. Evict must fire after the splice, with the same removed set as `feed_pruned`.

**Risks**
- **Full-file reparse per tick** scales with base64 volume. The encode is skipped via seen-set and file-exists, but the parse cost stays. The mitigation is follow-up 1; measure tick time on a 50-screenshot transcript in Verify.
- **Restart re-emission**: a restarted server re-reads history like it does for text today. The file-exists shortcut plus the 2-slot queue bound the cost to header reads.
- **Feed crowding**: computer-use sessions emit dozens of screenshots and the 200 cap evicts text sooner. Accept for now. If Jeremie's pass shows it, add a per-session image sub-cap as a follow-up.
- **iOS local cache**: a file freed by eviction or the byte cap can 404 while an old conversation still shows the row. The iOS half must cache bytes (URLCache honours `immutable`) and render a placeholder on 404.
- **Token in URL**: `?token=` works for `<img src>` but lands in logs. iOS must send the `Authorization` header.
- **Markdown refs** let assistant text surface any local image file the server user can read, over an authed route to the owner's phone. That is acceptable. Allow-listing extensions keeps non-images out, since sharp refuses to decode anything else.
- **Map blind spot**: the frames table lists iOS as `ios:ios/WSFrame.swift` only. It does not list `CompanionSocket.swift` or `AppState+SocketEvents.swift` as `event` consumers, and the sibling map is dated 2026-09-16. Regenerate it before the iOS half.
- kb offline: no external gotchas checked (`~/.claude/.kb_env` has an empty `KB_DEV_TOKEN`).

**Verify**
1. `bun test` → all green, including:
   - media: base64 PNG 3000x1500 → 1024x512 JPEG on disk. The same bytes twice → one file, same id. Corrupt base64 → null and no file. The cap with a tiny `COMPANION_MEDIA_MAX_BYTES` unlinks oldest first.
   - transcript: a tool_use Read + tool_result image → exactly one `image` event with `tool:"Read"`, caption = basename, and `readTranscriptDelta` returns 0. A re-read → no second event. A silent read → none. The existing count tests are unchanged.
   - feed: 201 appends → evict fires with 1 event. Session prune → evict and `feed_pruned` carry the same ids. A re-entrant append from an evict listener leaves no matching event behind and no duplicate.
   - route: `bun test server/routes/media.test.ts` → 200/404/traversal-404/304 cases pass.
   - wiring: an evicted image whose mediaId is still in the feed is not unlinked.
2. `bunx tsc -p tsconfig.server.json --noEmit` → clean.
3. `curl -H "Authorization: Bearer $(cat ~/.claude-companion/auth.token)" -D- localhost:<port>/api/media/<id> -o /tmp/x.jpg` → 200, `image/jpeg`, `immutable`. Without the header → 401. `/api/media/..%2Fauth.token` → 404.
4. On Zettlab after `bun install` → `bun -e 'import s from "sharp"; console.log(s.versions)'` prints, and the same curl works against the Zettlab host.
5. `bun run tools/archmap/cli.ts . --lint` → clean. Regenerate the map; `/api/media/:id` appears.
6. **Manual pass by Jeremie** on the running build, with the *current* TestFlight iOS build (no image UI yet):
   - In a session, Read a PNG and take a computer-use screenshot. The conversation shows the tool rows as before, with no blank rows, no crash, and no duplicated rows.
   - Kill and reopen the app. Reconnect replays cleanly and the conversation is unchanged.
   - `ls ~/.claude-companion/media` shows one JPEG per distinct image, each at most 1024px on its long edge (check with `sips -g pixelWidth -g pixelHeight`).
   - The inline images themselves are checked in the iOS half's pass.

**Analyst findings** (5 reports, reconciled 2026-09-23)
- **Wire compat confirmed.** `event`, `init.feed` and `GET /api/feed` are additive and safe for every shipped consumer. The PWA returns null for unknown kinds, iOS falls to `default: break`, and iOS `FeedEventPayload`'s explicit CodingKeys drop the new fields. No consumers exist outside the map: the iOS NCE and LiveActivity targets and the `~/.claude` hooks/tools were checked. `GET /api/feed` has no callers; it is a debug dump. No safety edits needed.
- **Evict reentrancy.** `appendFeedEvent` and `pruneFeedForSession`'s reverse-index splice both mutate `feed` in place. Decision: evict listeners are read-only observers that only unlink. Listeners fire once, AFTER the splice loop, with a copied array. `feed.test.ts` gains a re-entrant-append case. Files and Verify are updated.
- **Media route.** The `/api/*` gate already covers auth: Bearer or `?token=`, constant-time compare. Id validation lives in the handler because nothing upstream sanitizes paths. No request logger prints URLs, and the handler must keep it that way by never logging `url.search`. Test decision: `routes/media.test.ts` calls the handler directly for 200/404/traversal/304. The 401 stays curl-verified, because booting `createCompanionServer` in a test pulls in every wiring side effect.
- **Multi-host pinning: option (a).** Keep `key` off image events and have the iOS socket group stamp `origin` on feed events. Why:
  - The media store is host-local and content-addressed. The socket that delivered an image frame is by construction the host holding the file.
  - A server-side `key` would still need key → session → origin resolution on the phone. Session keys repeat across hosts, as `CompanionSocketGroup.swift`'s activity comment notes, so that lookup can pick the wrong host.
  - The client change is one case in `handleChildEvent` (`CompanionSocketGroup.swift:130-144`), mirroring approval/question/dialog at `:81-94`. It is additive, and older servers are unaffected.
- **Follow-ups, updated.** The iOS client half of RES-L5NG step 3 is now an explicit follow-up, filed with `agent:builder`:
  - `FeedEventPayload`/`FeedEvent` gain `mediaId, width, height, caption, origin`.
  - `CompanionSocketGroup` stamps `origin` on `.feedEvent`.
  - `applyFeedEvent` gets `case "image"`, deduped by event id.
  - The media GET is pinned to `origin` with an `Authorization` header, never `?token=`. Bytes are cached, and a 404 renders a placeholder.

  Follow-up #2, the FeedEvent contract test, is motivated by the hand-copied PWA type at `use-companion.ts:43-61`, which already lacks `key`, `outputExcerpt` and `errored`.

**Out of scope:** the iOS client half of RES-L5NG step 3 (decode, render, origin stamping; see Analyst findings). PWA rendering. User-pasted images. The incremental transcript reader. The FeedEvent contract test. APNs for images.


### Change Plan — phase16b-full-command-list + phase17-attachments (2026-09-16) — ✅ shipped #33, both hosts deployed
**Request:** Jeremie with build 7 in hand: *"Claude ios app still have a better ux. the / open a dropdown with all the available commands. there's a + button that open a menu with a camera, photo and files button to add context. the only thing we have they don't is the ability to spawn session from here."* Third device report; session origination confirmed from the device as the one edge rc lacks.

**16b — why `/help` and not the `/` menu.** Phase 16 filtered by prefix through the `/` menu, which only ever renders a 2–5 row window, so it cannot enumerate. `/help`'s two command tabs list ~17 rows per page with descriptions and scroll one row per Down once the cursor reaches the bottom. Measured quirks the implementation is built around: a fresh `/help` per tab, because **Tab stops switching tabs once the list has focus** (it silently stays put); **Down pressed one key at a time**, because a single `send-keys` carrying 17 Downs dropped most of them mid-repaint; **end after two unchanged pages**, because the cursor walks to the bottom before the list moves and one unchanged page is normal; **cache per cwd**, because project-level skills make the custom tab differ between projects. Real session: **271 commands** (102 default, 169 custom), 271/271 with descriptions, `/add-dir` → `/vercel:verification`, 37 s cold, 0.03 s warm, input box left empty. The phone warms it on session activation and filters locally; the live prefix query is only the fallback before the warm lands.

**17 — the mechanism, measured before anything was built.** A prompt containing `@/absolute/path.png` makes Claude Code Read the file as an image (`⎿ Read red.png (122 bytes)` → "Red.", 10 s). So an attachment is a file on the session's host plus an @-mention. `POST /api/attach` (multipart `key`, `file`) writes under `~/.claude-companion/attachments/<date>/<id>-<safe-name>`, 25 MB cap, name sanitised, unknown session refused (410) — the file is only useful on the host that runs it, which is also why the iOS client pins the upload to the session's origin rather than letting failover choose. Verified: byte-exact on disk; no file → 400; bad key → 410.

**Contracts (new, additive):** `POST /api/command/list {key, force?}` → `{commands:[{name, description, kind}], cached}`; `POST /api/attach` multipart → `{path, name, size, type}`. Consumer: the iOS composer (`feat/full-commands-attachments`).

**Prod verify, Mac, fresh session (2026-09-16):** 271 commands, same 102/169 split, `/model` and `/mood-board` present, input box left empty, upload landed at `~/.claude-companion/attachments/2026-09-16/…-red.png`. **Cold enumeration took 91 s on prod** against 37 s isolated — the prod server is polling every live session's pane between our key presses. Acceptable only because the phone warms it in the background on session activation and never on a keystroke; if it ever matters, `KEY_MS` 45→30 and `PAGE_SETTLE_MS` 600→400 are the first knobs, re-verified against a real session.

**Known:** `/voice` appeared in one flaky manual enumeration and not in the real one — either a misparse then or a row the scroll skipped; worth a look if a command is ever reported missing. 37 s cold is fine for a background warm and could drop with a shorter key gap.

### Change Plan — phase16-command-suggest (2026-09-14) — ✅ shipped #31 + #32, both hosts deployed + prod-verified
**Request:** Jeremie, using build 5 on his phone: *"the interactive /command doesnt work."* There was no slash UI at all — typing `/model` injected the literal text and the terminal ran it, but nothing listed or completed a command. This phase jumped the signed queue ahead of effort control, because one session of real use outranked the order the table was written in.

**State decision — Claude Code does the filtering, we mirror it.** Three sources were considered: a list bundled in the app or server (rots the moment a command, skill or plugin is added, and this account has 100+, most of them his own — the same reasoning that killed a hardcoded model list); paging the menu with Down to enumerate it (dozens of round trips through a live terminal, and the pane only shows a window); and `/help` (opens a tabbed dialog, worse to drive than the menu). So the prefix is typed into the session's own input box and the menu it renders is read back.

**What the build discovered that the plan had wrong:** Claude Code's command matching is **fuzzy and ranked**, not prefix-only — `/eff` returns `/effort`, then `/caveman:caveman`, then `/marketing-psychology`. That ranking is passed through untouched rather than re-sorted.

**The menu is not a dialog.** No cursor marker, no hint footer, so `parseDialog` ignores it by construction and `lib/command-menu.ts` reads it instead, folding wrapped description lines back into their row and refusing to fold the startup header into the last one.

**Contracts:** `POST /api/command/suggest {key, prefix}` → `{commands:[{name, description}]}`. New. Consumers: the iOS composer (separate repo).

**Guards, because this types into a live input box:** refuses `input_busy` when the user has their own text there rather than destroying it with the `C-u` used to clear; `C-u` before AND after (Escape does not clear the line — it closes the menu and keeps the text, which is how an early attempt typed `//`); refuses mid-turn, on an open dialog, or with no pane; serialised per session; polls for the menu instead of sleeping a fixed amount.

**Verified 2026-09-14 on prod, both hosts.** `/mo` → `/model, /mobile, /mood-board`; `/eff` → `/effort, /caveman:caveman, /marketing-psychology`; `/git` → `/git-commit, /canary, /install-github-app`; bare `/` lists the menu head. Input box left as found. A line holding the user's own text ("deploy the thing") refuses and the text survives.

**#32, and the reason prod verify keeps earning its place:** the first prod run refused EVERY query with `input_busy`. An empty input box is not blank on screen — Claude Code renders a rotating hint in it, `Try "write a test for <filepath>"`, and `inputLine()` read that as the user's typing. The isolated run had passed because that session had already been typed into. `lib/dialogs.ts` already carried the same shape; this is the second module to learn it.

### Change Plan — phase14a-model-control-server (2026-09-13) — ✅ shipped #28 + #29, both hosts deployed + prod-verified
**Request:** PRJ-OR1T Phase 14, rows A1·A2·A3 of the signed gap table. Native model control on the phone: the list, the current selection, and setting it — at both scopes rc has (this session only, or also the new-session default).

**State decision — the picker is the source of truth, not a table we maintain.** A3 says never hardcode the model list, and the only thing that knows this account's real entitlements is Claude Code's own `/model` picker (here: Default · Opus 1M · Fable · Sonnet · Haiku, with a ✔ on the current one). Two candidate sources were rejected: `~/.claude/sessions/<pid>.json` has no model field (checked), and a hardcoded id list rots the day Anthropic ships a model.

**Design decision — drive the picker, don't emit `/model <id>`.** The teardown proved the text form works and is picker-free, and the gap table signed A1 on that basis. Building it out changed the answer: **the text form needs a model id, and the picker only gives display labels** ("Opus (1M context)"), so a label→id map would be exactly the hardcoding A3 forbids. And since the list has to be read off the picker anyway, opening it is not an extra cost. So one path, built on primitives that already exist and already work:

  open `/model` → `parseDialog` gives rows + ✔ → `/api/dialog/pick` arrows to the chosen row → `/api/dialog/key` confirms with **Enter** (also sets the new-session default) or **`s`** (this session only)

That is A1, A2 and A3 in one mechanism, with no id mapping and no hardcoded list. `/model <id>` stays documented in the teardown as a future one-round-trip optimization; it is not needed to ship parity, and the scope distinction it *cannot* express (`s`) is the one rc exposes natively.

**Second source, cheap:** the always-visible per-session model label comes from the transcript, not the picker. `lib/transcript.ts` already parses every line and already reads `entry.message.usage`; `entry.message.model` sits beside it (verified: `claude-opus-5`). Three lines in the existing loop, no new I/O, no dialog. Caveat to carry: it is the model that **answered last**, so a session with no assistant turn yet has none, and a switch made after the last turn shows stale until the next one. The picker is authoritative whenever it is open.

**Contracts touched:**
| Contract | Change | Real consumers | Compat |
|---|---|---|---|
| `Session` (in `sessions` frame, `/api/status`, `init`) | new `model` field | iOS `Models.swift` Session (explicit CodingKeys, ignores unknown), PWA `Session` type | additive |
| `POST /api/model/open` | new — ensure the picker is open on a session, return parsed rows + current | none yet (14b PWA, 14c iOS) | new |
| `POST /api/model/set` | new — `{key, index, scope:"session"\|"default"}` → pick + confirm, return the new selection | none yet | new |

**Files (one owner each):** `server/lib/transcript.ts` (model capture), `server/lib/sessions.ts` (field), `server/routes/model.ts` (new), `server/companion-server.ts` (route chain), `server/lib/model-control.ts` (new — the pure decide/verify half, testable), `server/lib/model-control.test.ts` (new), `STATE.md`.

**Fan-in to guard:** `/api/dialog/*` is the shared driver — the new routes must go through it rather than growing a second `tmux send-keys` site (there are already two inject sites, which is how the Phase 13 bug survived in both). The A5 inject guard is unaffected: this flow never calls `/api/inject`.

**Risks:** (1) opening a picker on a session the user is mid-turn in is intrusive — refuse unless the session is idle/waiting and no other dialog is open. (2) Two phones driving one picker at once — serialize per session key. (3) A picker left open if the client disappears mid-flow — `set` always lands on a terminal key (Enter/`s`/Escape), and dialog-watch reports what is actually on screen either way.

**Done when:**
- `open` on an idle session returns the real rows and marks the current one; on a busy session or one with another dialog up, refuses with a distinct error.
- `set` with `scope:"session"` lands on `s`, `scope:"default"` on Enter, and the returned selection reflects the pane.
- `Session.model` shows the last-answered model and is absent, not wrong, before the first turn.
- `bun test` green, tsc clean, archmap regenerated + lint clean, PR to main.

**Verified 2026-09-13 on an isolated server against a real `claude` pane and the real picker.** V1 `open` → the five real rows with ✔ on the current one and the picker's own hints (`Enter=set as default`, `s=use this session only`, `Escape=cancel`). **V2 the scope proof:** `set index=3 scope=session` moved ✔ to Sonnet and the statusline to `Sonnet 5`, while row 1 still read *"Default (recommended) — Opus 5 with 1M context"* — the saved default untouched, which is the one thing `/model <id>` cannot express. V3 `scope=default` back to Opus 1M landed via Enter. V4 `cancel` closed the picker and reported `closed:true`. V5 `/mcp` open → `409 other_dialog`. V6 `set` with no picker → `409 not_a_picker`. 146 tests, tsc clean, archmap lint clean.

**Two bugs found by the verify, both fixed here:** `cancel` waited `KEY_GAP_MS` before re-reading and reported `closed:false` on a cancel that had worked (the Phase 13 redraw race again — it now waits for the redraw). And the transcript carried `"<synthetic>"` as a model on a session that had hit its Fable usage limit; that marker was reaching `Session.model` as if it were a model. Filtered, with a test.

**Freshness, honestly:** `Session.model` is the last-ANSWERED model. `lastModel` only fills once this process reads a delta, so on a freshly started server every idle session would have shown blank — after a deploy, all of them. Added a one-shot bounded tail read of the transcript (128 KB from the end) per session, which took a cold server from 0/16 sessions labelled to 13/16. The three blanks are sessions that have genuinely never answered, and they render as absence. The picker stays authoritative: `/api/model/open` reads the pane, never this field.

**Prod verify caught what the isolated run could not (2026-09-13).** After deploying 14a to both hosts, `/api/model/open` on a real Mac session returned `409 not_a_picker` while the picker was plainly on screen. Cause: `dialog-watch.ts` only captures a pane when Claude Code's `~/.claude/sessions/<pid>.json` says status `waiting`, and that file has its own update cadence — a single 450 ms check can land before it flips, so the watcher reports no dialog at all. Keys were never the problem (replaying the exact `send-keys -l "/model"` + `Enter` by hand opened it every time). Replaced every fixed sleep with a bounded poll (`settle()`, 250 ms × 3 s, for both "picker appeared" and "picker gone"). Re-verified against the same live session the prod server was serving: 3/3 opens and 2 full open→set(session)→open→set(default) cycles green, statusline following each switch, no picker left on the pane. Fixed in #29.

**Out of scope (14c):** the iOS sheet and the `/model <id>` fast path. **14b (PWA sheet) is dropped** — Jeremie retired the PWA on 2026-09-13 ("PWA is not used anymore"). `client/` still builds and ships with the server; it just stops receiving feature work. Every gap-table row's client half now means the iOS app.

### Change Plan — phase13-inject-dialog-guard (2026-09-13) — ✅ shipped #26 (c4da73a), both hosts deployed 2026-09-13
**Request:** PRJ-OR1T Phase 13, task `71bb6b71`. Refuse an inject when a Claude Code dialog is open on the target session, instead of typing into the dialog. Found live 2026-09-13 during the Phase 12 experiment (PR #24, `docs/rc-teardown.md` Finding 3c): with a "Change effort level?" confirm on screen, an injected `/model opus` landed in the picker and Enter confirmed the cursor row — the prompt was lost and an unrelated dialog got an answer the user never chose.

**State decision:** the dialog state already exists and is authoritative — `dialogWatcher.current()` is keyed by session key and already excludes question pickers (`dialog-watch.ts` closes `kind === "question"` before it reaches `current()`, because the hooks own those end-to-end). No new state. The only staleness risk is the 2s poll, handled by calling `dialogWatcher.refresh(key)` once on a suspected hit and re-reading before refusing — which also closes a stale badge as a side effect.

**Contracts touched:**
| Contract | Change | Real consumers | Compat |
|---|---|---|---|
| `POST /api/inject` response | new `409 {ok:false, error:"dialog_open", key, cwd, dialog}` | iOS `CompanionClient.inject` (`claude companion/CompanionClient.swift:227`) — reads `json["error"]` on any non-2xx → `.failed(reason:"dialog_open")`; returns non-nil so `withFailover` does NOT retry the other host | additive, degrades cleanly |
| WS `inject_error` frame | new `error` value `dialog_open`, new optional `dialog` field | PWA `use-companion.ts:377` + `app.tsx:68` (new branch, this PR); iOS `WSFrame.InjectErrorPayload` decodes `error`/`key`/`cwd` and ignores unknown keys | additive, no iOS rebuild required |

**Files (one owner each):** `server/lib/inject-guard.ts` (new — the decision), `server/lib/inject-guard.test.ts` (new), `server/routes/api.ts` (`/api/inject`), `server/ws.ts` (`"input"`), `client/src/app.tsx` (message), `STATE.md`.

**Fan-in to guard:** both call sites duplicated the `target_gone` / `target_idle` checks inline, in the same order, and both call `clearWaitingForTarget(target, "turn-end")` immediately before injecting. The guard MUST run before that clear — a refused inject answered nothing, so blanking the badge would tell the phone the session is unblocked while it still sits on a dialog. Collapsing both sites onto one `injectRefusal()` is what stops the two paths drifting again (they already had, by omission: neither had the dialog check, and only the HTTP one logs a refusal reason).

**Risks:** (1) false refusal from a dialog that closed inside the poll window — mitigated by the refresh-and-recheck. (2) `kind === "question"` must keep flowing through, or answering a question by typing breaks — covered by a test and by `current()` already excluding it. (3) `target === null` (frontmost fallback, no lookup) has no session to check: unchanged behaviour, still injects.

**Done when:**
- A dialog open on the target → `POST /api/inject` returns 409 `dialog_open` carrying the dialog, the pane is untouched, and the waiting badge is NOT cleared.
- Same for the WS `input` path, answered with an `inject_error` frame.
- No dialog → both paths inject and clear the turn-end badge exactly as before.
- A question-kind dialog never refuses.
- `bun test` green, `tsc` clean on touched files, manual verify against a real tmux session.

**Verified 2026-09-13** — isolated server (`COMPANION_PORT=4299`, own `COMPANION_DB_PATH`), real `claude` in a real tmux pane, discovered by ps, real `/model` picker parsed by the live watcher. 5 passes: **V1** no dialog → `200 {ok:true}`, text delivered. **V2** picker open → `409 {error:"dialog_open"}` carrying the 5-row dialog; pane untouched (cursor still on row 2, model unchanged); `waitingKind` stayed `dialog` with the same `since` — the badge was NOT cleared. **V3** refuse, Escape, settle → `200`, text delivered, log names the session. **V4** WS `input` with the picker open → `inject_error` frame, `error:"dialog_open"`, dialog carried. **V5** WS `input`, no dialog → injected, no error frame. Across 400 lines of scrollback the two refused strings appear **0 times** — neither refused inject reached the pane. `bun test` 125 pass / 0 fail (7 new), `tsc -p tsconfig.server.json` clean, client build clean.

**Known race (accepted, not fixed):** sending Escape and the inject in the same instant still refuses — the recheck's `capture-pane` can beat the pane redraw. The badge clears on the next poll and a resend works. Closing that would need an event-driven pane, not a poll.

**Prod verify after deploy (2026-09-13)** — both hosts on `c4da73a`, PWA rebuilt, Mac via `launchctl kickstart`, Linux host via `systemctl --user restart`. Each host: a scratch `claude` in a real tmux pane, `/model` open, `POST /api/inject` → **409 `dialog_open`** carrying the 5-row picker; Escape → **200**, text delivered; the refused string appears **0 times** in either pane.

**Incident during that verify (my own, not the code's):** the first Linux host attempt failed to start its scratch session, so the key resolved empty — and the script POSTed anyway. With no key, `/api/inject` takes its documented frontmost fallback (`listSessions().find(s => !!s.tty)`) and delivered the test string into a real session, the fleet-archmap one on pane `%31`. It hit that account's Fable usage limit on arrival, so the turn ended in 0s with no tools run and nothing touched; one stray user line remains in that transcript. Lesson for any future prod verify script: **abort when the target key is empty — never let a verify fall through to the frontmost fallback.** Worth knowing the fallback exists and is reachable by any keyless caller; the iOS app and PWA always send a key.

**Out of scope:** iOS message copy for `dialog_open` (separate repo + TestFlight build; it already degrades to the raw reason string). The dispatch/spawn delivery path keeps its own readiness + Escape-the-dialog handling — untouched.

### Change Plan — phase11-waiting-kind (2026-09-10) — ✅ shipped #23 (46e3feb), both hosts + PWA rebuilt 2026-09-10
**Shipped notes:** drift CLEAN first pass (19/19 files, 13 contracts, `waiting_input` producers collapsed 4 → 1 per archmap); adversarial review 7/8 clean, 1 rejected (the turn-end by-ref fallback is deliberately skipped: `ref:""` is shared by every session). Verify 5 on prod: **Linux host** — a worker's AskUserQuestion showed `kind:"question"` with the UUID ref; `POST /api/answer` cleared it; `turn-end` followed the reply; a `dialog` reason lit for ~20 s in between while the picker was still on screen being driven (pre-existing dialog-watch false positive, now a badge — filed). **Mac** — a headless `codex exec` turn showed a pill on `codex:tty:/dev/ttys012` (Thinking → Running Bash, agent=codex) for the whole run; its turn-end badge was not sampled because `codex exec` dies at its Stop hook and is pruned within the second — the Stop route is agent-agnostic, so an interactive Codex badge is covered by the manual pass. **Incident:** `lib/learned-allow.ts` ignores `COMPANION_DB_PATH` and wrote one row to the prod db during the isolated verify (reverted, count 27, filed). Jeremie's manual pass (Verify 6) remains. Follow-ups filed on PRJ-OR1T: iOS `waitingKind`/`waitingRef` reader + deep link, Codex dialog status source, dialog-watch grace after a question answer, `COMPANION_DB_PATH` seam.
**Request:** PRJ-OR1T Phase 11 — one "needs you" state per session, with a kind. Four mechanisms (Stop hook turn-end, pending approval, pending AskUserQuestion, open Claude Code dialog) each tell the phone something different; make `Session.waitingKind` the single rollup, with precedence, set and cleared by each mechanism's own lifecycle. Keep the approval/question/dialog frames as the detail channels. Second question settled in the same plan: what a Codex session shows today, and whether `lib/codex-feed.ts` owes it a pill.
**Done when:**
- A session blocked on an approval, a question or a dialog reports that kind on `waitingKind`; when one reason clears and another still applies, the session stays waiting with the surviving kind (server-verified: closing a `/model` dialog opened after a turn ended must NOT blank the turn-end badge).
- Two approvals pending on one session: resolving the first leaves the session waiting on the second, with `ref` naming it.
- TestFlight build 4 improves or is unchanged on a **server-only** deploy; the PWA stops double-alerting on approvals.
- A question or dialog on a **background** session never changes the PWA header text and never moves its send target.

**Target shape & drift**
- **Reference = Kubernetes `status.conditions[]`** (the leader for "what is this resource blocked on, since when", and the model Phase 9 already borrowed the record shape from). Its rules: conditions are a **list** of `{type, status, reason, lastTransitionTime}` on the resource; each controller owns exactly one `type` and never writes another's; `lastTransitionTime` moves only when THAT condition's state changes; any single-value summary (`kubectl get` READY column) is **derived on read** from the list, never stored as the source of truth. Mapping: their condition `type` → our `WaitingKind`; one controller per type → one writer per reason (Stop hook owns `turn-end`, `lib/pty-manager` owns `approval`, `lib/questions` owns `question`, the dialog watcher owns `dialog`); `lastTransitionTime` → per-reason `since`; the READY column → `waitingKind`/`waitingSince` on the wire.
- Reference for this intent: hook events mutate exactly one session's state; `lib/` owns state + listeners, `wiring/` turns listeners into frames, `routes/` are thin hosts; every rollup derived; contracts additive for the shipped iOS build.
- Deviations today: `waitingKind` is a **single-writer scalar with one value** — any second writer would clobber the first, which is why Phases 9/10 kept the four signals disjoint · the phone must join four channels itself to answer "does this session need me" · four call sites hand-build the `waiting_input` frame, so a `waiting:false` from one of them can contradict a reason another still holds · `sessions.ts` (570/600) carries two things that are not the registry: `metaFromHeaders` (header parsing, sibling of `agentFromHeaders`) and the `ps` shell-outs.
- This change moves toward: waiting as a **reason list on the record with a derived projection**, one writer per reason, one module that owns the frame; plus the two `sessions.ts` extractions (which are also the cap relief this change needs). · Leaves for follow-up: an iOS build that reads `waitingKind`/`waitingRef` and deep-links the row to its approval/question/dialog (ios repo) · `codex exec` sessions register via hooks but are excluded from ps-discovery (`discover.ts:63`) — a pre-existing split identity, not this phase · a `dialog` reason for Codex panes (below).

**State decisions**
- **The reason list lives on `Session` in `lib/sessions.ts`** as `waitingReasons: WaitingReason[]` (`{kind, since, ref}`), beside the existing `waitingSince`/`waitingKind` and a NEW `waitingRef`. Same lifecycle argument as Phase 9: prune, the identity collapse and all four `removeSessionBy*` paths evict it for free; a parallel map would leak a phantom in six places. Persistence: **none**.
- **The scalars stay stored, as a projection recomputed on every mutation** — not read-time getters. `listSessions()` spreads raw records into four contracts (`sessions`, `init`, `/api/status`, `/api/feed`); a non-enumerable getter would silently vanish from all four. The list rides those frames too, on purpose: it is the conditions array the next iOS build reads.
- **Precedence is a pure function in NEW `lib/waiting.ts`** (DI seam, own unit test, zero imports): `resolveWaiting(reasons)` picks by `["dialog","approval","question","turn-end"]`, and **within one kind picks the OLDEST `since`** — the one blocking longest and the one whose 290 s expiry fires first. `approval` outranks `question` because an approval that expires resolves **"allow"** (`pty-manager.ts:56`) while a question that expires denies: the wrong-way-on-timeout one is the urgent one. `dialog` outranks everything because it is modal in the terminal — nothing else can be driven while it is up. **The order is load-bearing, not decorative:** nothing enforces mutual exclusion, since `dialog-watch.ts:62` guards only `hasPendingQuestion`, never pending approvals, so a dialog and an approval can sit on one session whenever Claude Code's status file races.
- **Re-asserting the same `(kind, ref)` does NOT reset `since`.** The badge's age is a property of when the block started, not of when we last noticed it. A new `ref` on the same kind is a new reason with a fresh stamp.
- **Reasons are keyed by `(kind, ref)`, so clearing is exact.** Two approvals on one session: `unmarkWaiting(key,"approval",id)` drops only that one and the projection falls back to the sibling. `ref` = the approval/question UUID, the dialog's session key; `""` for turn-end.
- **NEW `wiring/waiting.ts` owns the `waiting_input` frame; nothing else builds it.** `markWaiting(key,kind,ref?)` / `unmarkWaiting(key,kind,ref?)` mutate **and** announce, so a call site cannot mutate without announcing. The frame always carries the **derived** state after the mutation — a clear that leaves another reason broadcasts `waiting: true` with the surviving kind. That single rule is the whole point of the module; four hand-built frames could not honour it. It never pushes: APNs stays owned by the Stop path and by `wiring/events.ts`'s existing approval/question pushes.
- **Identity is issued, never inferred:** `ApprovalRequest` and `QuestionRequest` gain `sessionKey`, set by the route that already holds the `Session` (the Phase 10 `recordToolStart` precedent). `wiring/events.ts` — not the routes — joins the lifecycle to the waiting state, because that is what `wiring/` is for and because the **expiry** timers live inside the libs where a route could never clear the flag.
- **Collapse escape hatch, and it has two triggers, not one.** The collapse (`sessions.ts:259-280`) is one-directional (weak `sid:`/`cwd:` → strong `tty:`), and a request captures `sessionKey` once at creation (`hooks.ts:172,267,411`), so a later collapse leaves that key stale and the direct lookup misses. **The same staleness hits dialogs**, which the brief did not anticipate: `dialog-watch.ts:81`'s tick-driven liveness sweep fires `onDialogClosed(oldKey)` for a key already deleted. `clearSessionWaitingByRef(kind, ref)` is the fallback — an exact match over a handful of records, not a heuristic. It converges for dialogs because the carried reason keeps `ref = oldKey` verbatim; the cost is a brief window with two `dialog` reasons where `waitingRef` names a dead key. No `waiting:false` flicker, and the stale one is scanned out by that very close.
- **The dialog LIFECYCLE feeds `waitingKind`; the 2 s status poll does NOT** (revisiting Phase 9's two-writers call). `onDialog`/`onDialogClosed` are edge-triggered and deduped by signature, so they behave exactly like the approval/question lifecycles, and the reason list means the dialog writer can only ever touch its own slot. `agentStatus`/`waitingFor` stay disjoint: they are level-triggered, carry no `ref`, are `"waiting"` for turn-end too (double counting), and iOS build 4 already renders them as `CompanionSession.statusBadge` — changing their meaning is a shipped-client break. **Boundary rule this fixes in place: `waitingKind` only ever names a reason the phone has a detail channel for.** Claude Code can report `waitingFor: "dialog open"` while `parseDialog` returns null; the phone has nothing to tap then, so no `dialog` reason is set.
- **On the client, only `turn-end` feeds a rollup that speaks for the whole app.** `waitingByKey` keeps every kind (per-row dots, `targetWaiting` for the session you are on), but `newestWaiting` (`use-companion.ts:438-445`) filters to `turn-end`/`""` — and it is read by three things at once: `waitingForInput` → `status-bar.tsx:25`'s "Done", the `effectiveTarget` auto-follow (`:448-467`), and the alert gate. One predicate, `ANSWERS_TURN(kind)`, defined once at module scope in `use-companion.ts` so the three cannot drift apart. Without the filter, a question or dialog on a background session flips the header to "Done" (the PWA has no pending list for either — no `case "question"` exists in `client/src`) and, because a new `(kind,ref)` gets a fresh `since`, silently outranks an older turn-end and **switches which conversation the PWA sends to**. That is a derived frame of reference recomputed from whichever session most recently gained a reason — the exact shape Phases 9 and 10 removed from the server, and it must not reappear on the client.
- **An inject answers turn-end only.** `clearWaitingForTarget(target, "turn-end")`, and its "exactly one waiter" ambiguity check counts only sessions holding a **turn-end** reason. Text typed into a terminal does not answer a pending approval or close a dialog; those badges stay lit.

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `waiting_input` | frame | `+ref` · `kind` gains 3 values · a clear that leaves a reason sends `waiting:true` · **now also emitted for approvals, questions and dialogs** (4 producers today — `hooks.ts` ×2, `api.ts`, `ws.ts`, exact anchors on the Files rows — and zero fire for those three, so the trigger is genuinely new) | `server/routes/hooks.ts`, `routes/api.ts`, `ws.ts` (all three now via `wiring/waiting.ts`) → `client/hooks/use-companion.ts:293`, `ios:ios/WSFrame.swift:285-299` | schema additive (`WaitingPayload` = 4 explicit `try?` keys); **behaviourally the one widening** — see Build-4 compat and the PWA row |
| `sessions` | frame | `+waitingRef`, `+waitingReasons[]` per session | `server/wiring/events.ts` → `client/hooks/use-companion.ts`, `ios:ios/Models.swift:102` (`CompanionSession.CodingKeys` is an explicit 12-key subset; already omits `waitingSince`/`waitingKind`) | additive, safe |
| `init` / `* /api/status` | frame + endpoint | the `WaitingSession` interface (`sessions.ts:348-353`) and every `waitingSessions[]` entry gain `ref` | `server/ws.ts:49`, `routes/api.ts:305` → PWA `waitingFromInit` (`:118-141`), `ios:InitPayload` — which has **no `waitingSessions` key at all**, so build 4 structurally cannot see the array; the future reader is on `CompanionSession` | additive |
| `ApprovalRequest` / `QuestionRequest` | export (type) | `+sessionKey: string` | `lib/pty-manager.ts`, `lib/questions.ts`, `routes/hooks.ts` ×3 (all hold `session`) | breaking within the repo only |
| `onApprovalExpired` / `onQuestionExpired` | export | handler takes the request, not the bare `id` | `wiring/events.ts` only (reads `req.id`) | breaking within the repo only |
| `onApprovalResolved` / `onQuestionResolved` | export (NEW) | fired inside `resolveApproval` / `resolveQuestion` | `wiring/events.ts` only | additive |
| `addApprovalRequest` / `addQuestionRequest` | export | `+opts: { expiryMs?: number }` second arg — DI seam so the expiry exit is testable without a 290 s wait or an env/import-order trap | `routes/hooks.ts` ×3 (unchanged, they pass nothing) | additive |
| `setSessionWaiting` / `clearSessionWaiting` | export | `set(key,kind,ref?)` upserts one reason; `clear(key,kind?,ref?)` removes one (all when `kind` omitted) | `routes/hooks.ts`, now behind `wiring/waiting.ts`; `lib/sessions.test.ts` | breaking within the repo only |
| `clearWaitingForTarget` | export | `+kind` arg, defaulting to `"turn-end"`; ambiguity counted over turn-end waiters only | `routes/api.ts#POST /api/inject`, `ws.ts` | breaking within the repo only |
| `clearSessionWaitingByRef`, `WaitingKind`, `WaitingReason`, `resolveWaiting`, `WAITING_PRECEDENCE` | export (NEW) | precedence algebra + the collapse fallback | `lib/sessions.ts`, `wiring/waiting.ts`, tests | additive |
| `markWaiting`, `unmarkWaiting`, `announceWaiting`, `announceKeylessWaiting` | export (NEW) | the only writers of the `waiting_input` frame | `routes/hooks.ts`, `routes/api.ts`, `ws.ts`, `wiring/events.ts`, `wiring/dialogs.ts` | additive |
| `metaFromHeaders` | export | **moves** `lib/sessions.ts` → `lib/hook-common.ts` (cap relief + right home) | `routes/hooks.ts` (one import line), `lib/sessions.test.ts` | breaking within the repo only |
| `processStartMs` | export | **moves** `lib/sessions.ts` → NEW `lib/agent-pid.ts` with `isAgentPidAlive` | zero callers outside `sessions.ts` (grepped) | none |

**Build-4 compat — an approval-waiting session, before and after**
- **Today:** approval arrives → `approval` frame + APNs. `StatusBar.swift:94` shows "asking" (the `pendingApproval != nil` branch, which sits **above** the waiting branch); the dot stays accent because `activity != nil` (the pending `recordToolStart` pill) outranks waiting at `:83-88`.
- **After:** the same, plus a `waiting_input{waiting:true,kind:"approval"}` that build 4 writes to `conversations[key].waiting`. Both branches that read it are already outranked while the approval is up, so **the visible strip does not change**; on resolve the keyed clear puts it back. No haptic, no sound, no Live Activity: iOS has none on this frame (only on the push category). Dialogs already reach build 4 via `agentStatus`/`waitingFor` → `CompanionSession.statusBadge` ("waiting · dialog open"), untouched here, so that reason is pure rollup.
- **The real build-4 win:** turn-end no longer gets blanked by an unrelated reason clearing. Before, only one value could be held at a time; now closing a dialog opened after a turn ended re-broadcasts `waiting:true kind:"turn-end"` instead of `waiting:false`.
- No iOS rebuild required. Nothing renamed or removed. Next build: read `waitingKind`/`waitingRef` off `CompanionSession` and deep-link the row.

**Codex + the pill — settled, no build item**
- **A Codex session gets a pill AND a waiting badge today.** `~/.codex/config.toml` wires PreToolUse, PermissionRequest, PostToolUse, UserPromptSubmit, Stop and SessionStart to `companion-codex-hook.sh` (verified this session; **no SessionEnd**). The script always sends `X-Companion-Cwd`, so `cwdFromPayload` is non-empty → `recordSession` → `recordToolStart(..., sessionKey: session.key)` (Phase 10) → pill; Stop → `setSessionWaiting(key,"turn-end")` (Phase 9) → badge. There is **no codex branch anywhere in either path** — `agentFromHeaders` feeds only `hookDecisionResponse`'s envelope. Nothing to build; the Phase 10 follow-up is a **no-op**, closed with this evidence. (No Codex session was live during planning — last rollout 2026-09-08 — so Verify 5 confirms it on the running build.)
- **`lib/codex-feed.ts` must NOT call `recordToolStart`/`recordTurnEnd`.** It is the rollout *feed* importer; the same session's hooks are already the pill writer. A second writer at the 1.5 s poll would race the hook writer for one `PathState`, and its `identityForThread` match is `agent==="codex" && sessionId===thread.id`, which only holds while the ps-discovery-seeded thread id survives — a hook payload carrying a different `session_id` overwrites it as confirmed. Leaving the feed importer feed-only is the correct shape, not a gap.
- **Known limit, not fixed here:** Codex never gets a `dialog` reason — `wiring/dialogs.ts:11` reads `~/.claude/sessions/<pid>.json`, absent for codex, so `st` is null and the watcher falls through to a pane capture parsed by Claude-Code-tuned rules. That already mis-emits `dialog` frames for Codex panes today; this change makes such a false positive light a badge too. Follow-up: a Codex status source.

**Files — one owner each** (owner = builder on every row) · **compile order:** Step 0 → `lib/waiting.ts` → `lib/sessions.ts` → `wiring/waiting.ts` → the 5 setter call sites → the client gate. One deploy; order matters only for the typechecker.
| file | change | lines now → after cap check |
|---|---|---|
| **Step 0** `server/lib/agent-pid.ts` | **NEW**: `isAgentPidAlive`, `processStartMs` moved verbatim out of `sessions.ts` (`:75-91`, `:421-432`) with their comments. NEW: `isAgentPidAlive`, `processStartMs` | 0 → ~45 ✓ |
| **Step 0** `server/lib/hook-common.ts` | `metaFromHeaders` moved verbatim from `sessions.ts:554-570`; `import type { Session }` (type-only, erased — no runtime cycle, and `sessions.ts` does not import this file) | 72 → ~92 ✓ |
| `server/lib/waiting.ts` | **NEW**, zero imports, pure. NEW: `WaitingKind`, `WaitingReason`, `WAITING_PRECEDENCE`, `resolveWaiting`, `upsertReason`, `removeReason` | 0 → ~55 ✓ |
| `server/wiring/waiting.ts` | **NEW**, the only `waiting_input` writer. NEW: `markWaiting`, `unmarkWaiting`, `announceWaiting`, `announceKeylessWaiting`. Carries the "no `lastMessage` on this frame" comment moved out of `hooks.ts:502-508` | 0 → ~50 ✓ |
| `server/lib/sessions.ts` | `+waitingRef`, `+waitingReasons` on `Session`; sticky merge + collapse carry extended to both (the collapse then re-projects); `setSessionWaiting`/`clearSessionWaiting` rewritten over the reason list; NEW `clearSessionWaitingByRef`; `WaitingSession` (`:348-353`) and the `waitingList()`/`waitingSummary()` entries gain `ref`; `clearWaitingForTarget(target, kind)` — **its "exactly one waits" count must filter each session's raw `waitingReasons[]` for a `turn-end` entry, never the projected `waitingKind`**, or a session holding turn-end *and* approval (turn ended, next tool fired before the phone answered) drops out of the count and its badge gets blanked; `−metaFromHeaders`, `−isAgentPidAlive`, `−processStartMs` (imported from the two Step-0 modules). `meaningfulChange` unchanged — the setters emit directly, as Phase 9 documented | 570 → ~580 ✓ (**relies on Step 0; without it this row is 627 ✗**) |
| `server/lib/pty-manager.ts` | `ApprovalRequest.sessionKey`; `ExpiryHandler` takes the request; NEW `onApprovalResolved` fired in `resolveApproval` **inside** the `pending.get(id)` guard (idempotent for free) and **before** `pending.delete(id)`; `opts.expiryMs` seam | 90 → ~108 ✓ |
| `server/lib/questions.ts` | same four changes for `QuestionRequest` / `resolveQuestion`; NEW `onQuestionResolved`; `opts.expiryMs` seam | 201 → ~219 ✓ |
| `server/wiring/events.ts` | `onApprovalRequest` → `markWaiting(req.sessionKey,"approval",req.id)`; `onApprovalExpired`/NEW `onApprovalResolved` → `unmarkWaiting(...)`; same four for questions. **Trap: the resolved listener must NOT broadcast `resolved`** — `ws.ts:76,82,92` and `routes/api.ts:39,63` already do, and a second frame would double-dequeue on iOS | 115 → ~133 ✓ |
| `server/wiring/dialogs.ts` | `onDialog` → `markWaiting(key,"dialog",key)`; `onDialogClosed` → `unmarkWaiting(key,"dialog")`; `onStatus` untouched | 37 → ~41 ✓ |
| `server/routes/hooks.ts` | pre-tool-use (:219-221) → `unmarkWaiting(session.key,"turn-end")`; stop (:493-513) → `markWaiting(session.key,"turn-end")` + `announceKeylessWaiting` when `session` is null, deleting the 15-line inline broadcast; `sessionKey: session?.key ?? ""` added inside the three existing `addApprovalRequest`/`addQuestionRequest` literals (no new lines); `metaFromHeaders` moves to the `hook-common` import block | 578 → ~564 ✓ (**shrinks; the transcript-reader split named in the brief is not triggered**) |
| `server/routes/api.ts` | inject (:208) → `clearWaitingForTarget(explicit, "turn-end")` + `announceWaiting(cleared)`; `/api/status` unchanged (rides `waitingSummary()`) | 323 → ~325 ✓ |
| `server/ws.ts` | WS `input` (:119-122) → same two-line change as `api.ts`; init unchanged | 137 → ~139 ✓ |
| `client/src/hooks/use-companion.ts` | `WaitingEntry` `+ref`, read in **both** places (`waitingFromInit` :124-131 and the `waiting_input` case :299-308); NEW module-scope `ANSWERS_TURN(kind)` = `kind === "turn-end" \|\| kind === ""`; `newestWaiting` (:438-445) filters on it, which fixes the header and the auto-follow in one place; the alert gate (:319-322) reads the same predicate — today an approval would alert twice, once at :267 and once here. `waitingByKey` and `targetWaiting` (:469-471) stay **unfiltered** on purpose: the pinned session shows its real kind | 511 → ~525 ✓ |
| `client/src/components/target-bar.tsx` | the per-row waiting dot gets `title={kind}` and a muted variant for non-`turn-end` kinds | 144 → ~150 ✓ |
| `server/lib/waiting.test.ts` | **NEW**, pure-function coverage: precedence order; oldest-within-kind; upsert keeps `since` for the same `(kind,ref)` and resets for a new `ref`; remove by kind vs by `(kind,ref)`; empty list → null. Safe as its own file — `waiting.ts` holds no state, so the Bun module-cache rule does not apply | 0 → ~70 ✓ |
| `server/lib/sessions.test.ts` | APPEND (still the only test importing the `sessions` module at runtime — `dialog-watch.test.ts:3` and `activity.test.ts:14` are `import type`): approval+turn-end coexist and the projection prefers approval; clearing approval falls back to turn-end (**the headline case**); two approvals, first cleared leaves the second with its `ref`; `clearSessionWaitingByRef` after a simulated collapse, **twice** — once via a stale approval key and once via the dialog liveness close, which is a second distinct trigger; `clearWaitingForTarget(null,"turn-end")` ignores approval-only waiters when counting ambiguity; reasons survive the identity collapse and re-project; **extend the existing `waitingSummary lists every waiter` block at :197** with a per-entry `ref` and a `listSessions()` item carrying `waitingRef`/`waitingReasons` (no test anywhere asserts the `init` array's shape today); `metaFromHeaders` import moves to `./hook-common` | 267 → ~330 ✓ |
| `server/lib/pty-manager.test.ts` | **NEW** — nothing imports `pty-manager` today, so this file is its only importer: `sessionKey` round-trips into the pending record; `onApprovalResolved` fires once inside the guard and not on a second resolve of the same id; `onApprovalExpired` fires with the request after `opts.expiryMs` (set to ~10 ms) | 0 → ~55 ✓ |
| `server/lib/questions.test.ts` | APPEND, never a second file — it is the only runtime importer of `questions.ts` (`question-driver.test.ts:3` is `import type`). Same three cases for the question lifecycle | 23 → ~60 ✓ |
| `server/lib/dialog-watch.test.ts` | fixture only (:24): `+waitingRef: "", waitingReasons: []` | 121 → 122 ✓ |

**Fan-in paths to guard**
- `recordSession()` (6 hook routes + `discover.ts` + `rehydrate.ts` + `cli.ts:185`'s interval) — `waitingReasons` needs the **same sticky merge** as `waitingSince`, or every discovery tick blanks the list. Same trap Phase 8 hit with `taskId` and Phase 9 with `waitingSince`; a test asserts it.
- `listSessions()` is spread raw into `sessions`, `init`, `/api/status` and `/api/feed` — no whitelist, so `waitingRef`/`waitingReasons` reach all four. Intended and additive-safe on build 4.
- `resolveApproval()`/`resolveQuestion()` are each reached from a REST route and `ws.ts`, and the phone can send both for one decision — so fire the new listener **inside** the existing `pending.get(id)` guard, which makes it idempotent for free.
- `clearWaitingForTarget()` (`api.ts` inject, `ws.ts` input) — the two paths are still asymmetric (Phase 9): `api.ts` must pass the **explicit** pre-fallback target, never the frontmost fallback.
- **Map blind spots, verified by grep this session, not by the map:** `hooks/**` and `mac/` are outside every archmap target (PRJ-LGDV) — `mac/Sources/claude-companion-menubar/App.swift:223-233` polls `/api/status` for `clients`+`pending` only, unaffected; `~/.codex/hooks/companion-codex-hook.sh` and `~/.claude/hooks/` send headers only, unaffected. The bun-server adapter still under-reports **spread-position** calls, so `waitingSummary()`'s fan-in row stays incomplete — expected, filed.

**Analyst findings** (4 of 4 reconciled; every line verified against source this session, not against the map)
- **Approval/question lifecycle — clean, plan unchanged in shape.** Exactly 3 constructors (`hooks.ts:267` PreToolUse pending branch, `:412` PermissionRequest, `:173` questionFastPath via `p.session`), `session` in scope at all three. Exactly 2 exits per pending map, no `.clear()`, no prune. Expiry timers are inline and fire **after** `pending.delete` while still holding `req` — safe, because mark/unmark never touch `pending`. Both resolve fns guard on `pending.get(id)` first, so a listener fired inside that guard is idempotent for free.
- **Auto-judge / super-auto (`hooks.ts:243-267`) never calls `addApprovalRequest`** — an auto-allowed tool cannot strand an `approval` reason.
- **`sessionKey` never reaches the wire.** `events.ts:19-42` and `:57-77` build the `approval`/`question` frames as hand-written literals, never `...req`, so iOS `ApprovalPayload`/`QuestionPayload` are untouched by the new field.
- **Coverage gap found and closed, not recorded.** There is no `pty-manager.test.ts`, `questions.test.ts` covers only `questionDedupeKey`, and `EXPIRY_MS` was not injectable — the expiry exit, the one a wrong listener order would strand, had no automated test and a manual pass cannot wait 290 s. **Caused two plan edits:** the `opts.expiryMs` DI seam (a param, not an env var — env would reintroduce the Bun import-order trap that `COMPANION_DB_PATH` lives with) and the two new test rows. Verified independently: nothing imports `pty-manager` today, and `questions.test.ts` is the only runtime importer of `questions.ts` (`question-driver.test.ts:3` is `import type`), so the new file and the append are both correct under the module-cache rule.
- **`sessions` / `init` / `/api/status` — additive, nothing reads the new fields client-side.** The `sessions` frame is a raw spread (`events.ts:105-107`) into an unchecked PWA cast whose `Session` type (`:30-41`) has no waiting fields, and into iOS's 12-key `CompanionSession.CodingKeys`. The per-row dot reads `waitingByKey`, not the frame. **Caused two plan edits:** naming the `WaitingSession` interface on the contracts row, and the `:197` test extension for the `init` array shape, which nothing asserts today.
- **`waiting_input` widening — iOS inert, confirmed at every reader.** Exactly 4 producers today (`hooks.ts:220,:500`; `api.ts:211`; `ws.ts:121`) and **zero** fire for approval/question/dialog, so the trigger is genuinely new. The only two readers of `.waiting.waiting` are `StatusBar.swift:89,98` and `iPad/SessionsRailView.swift:176,183`, both scoped to `activeConversation` and both sitting **below** the `pendingApproval` and `activity` branches. No haptic, local notification or Live Activity fires on this frame anywhere in the app or its siblings.
- **The one real gap the map could not show, and the biggest design change in this plan.** The PWA's `waitingForInput` and `effectiveTarget` auto-follow are global and unscoped, and the PWA has no pending list for questions or dialogs at all. Un-fixed, a question or dialog on a background session would flip the header to "Done" and **move the send target**, because a fresh `(kind,ref)` stamp outranks an older turn-end. Rejected the alternative of accepting that follow: it reintroduces on the client precisely the derived frame of reference Phases 9 and 10 removed from the server. **Caused a Done-when bullet, a State decision, the rewritten `use-companion.ts` row and a manual-pass check.**
- **Setters — mechanical at all five call sites, and one builder trap.** Repo-wide grep returns exactly the map's five (`hooks.ts:219,:493`; `api.ts:169,209`; `ws.ts:99,119`); client, mac and iOS reference `waitingKind`/`waitingSince` only as decoded frame fields, never these exports. **Caused one plan edit that would otherwise have been a live bug:** the ambiguity count must read raw `waitingReasons[]`, not the projected scalar, or a session holding turn-end *and* approval silently drops out of the count.
- **Import directions cleared, question retired.** `lib/waiting.ts` is zero-import by design; `wiring/waiting.ts` → lib+state and `lib/sessions.ts` → `lib/waiting.ts` both satisfy `archmap.json` rule 2 verbatim (only `routes/**` and `companion-server.ts` are denied). Sibling wiring→wiring is already precedented: `wiring/events.ts:12` imports `./orchestrator`.
- **The ref fallback has a second trigger the brief did not name.** Traced end to end: the dialog watcher's liveness sweep closes a since-deleted key, hitting the same stale-key path as a collapsed approval. **Caused a State-decision rewrite and a second test case.**
- **Step 0 confirmed by a second grep, and the sibling iOS targets cleared.** `metaFromHeaders` = `hooks.ts` import `:22` + 6 call sites + `sessions.test.ts:2`; `processStartMs` (`:422`) and `isAgentPidAlive` (`:75`) are called only inside `sessions.ts` (`:438`, `:97`); the move is cycle-free **provided** both new modules import `Session` as `import type`. `sessions.ts` measured at 570. Separately, `claude companion NCE`, `CompanionLiveActivity` and the test targets sit outside the archmap'd 51-module root and were read directly — no independent frame decoders, so not a blind spot.

**Risks**
- kb offline — no external gotchas checked. `~/.claude/.kb_env` on this Mac has no `KB_DEV_TOKEN`; the `tls` token returns `{"code":"forbidden","message":"principal cannot read tenant 'dev'"}`. Externals in the blast radius are `react@19.2.5` (2 modules) and `lucide-react@1.8.0` (3); no version move here.
- **Widening `waiting_input` to three new kinds is the one behavioural risk.** Mitigated per client: build 4's two read sites are outranked while an approval/question is up (traced above), and the PWA's alert is gated to `turn-end`. If it still feels noisy on the phone, the cheap retreat is to keep the reason list and announce only `turn-end` on the wire — one `if` in `wiring/waiting.ts`, no schema change.
- A Codex pane mis-parsed as a Claude dialog now lights a badge, not just a card. Pre-existing false positive, made louder. Follow-up: a Codex status source for `dialog-watch`.
- Approval/question reasons are cleared by listeners, so a **third** exit from either `pending` map that fires none would strand a badge until the session dies. Confirmed exactly two exits each (`pty-manager.ts:51,71`; `questions.ts:73,93`), no `.clear()` and no prune — a comment on each `pending.delete` says so, and the `expiryMs` seam puts both under test.
- **The PWA changes have no automated net** — `find client -iname "*.test.*"` is empty, so Verify 6's PWA checks are the entire regression evidence for the filter, the alert gate and the dot; mandatory, not cosmetic. Compounding it, `client/dist` is gitignored and built per host, so a host that pulls without `bun run build` keeps double-alerting on approvals.

**Rollout order**
1. Merge, deploy the **server** to both hosts: Mac restart; Linux host `systemctl --user restart claude-companion`.
2. `bun run build` (client) on both hosts in the same window — **this step, not step 1, stops the PWA double-alert.**
3. iOS: nothing to ship. File the `waitingKind`/`waitingRef` reader against the ios repo.

**Verify**
1. `cd server && bun test` — baseline **99 pass / 0 fail / 382 expects across 12 files**; `lib/sessions.test.ts` alone is **16 / 0 / 74** and `lib/dialog-watch.test.ts` **5 / 0 / 14** (all measured 2026-09-10, twice, independently). New: `lib/waiting.test.ts` and `lib/pty-manager.test.ts`, plus the appended `sessions.test.ts` and `questions.test.ts` blocks.
2. `bunx tsc --noEmit -p tsconfig.server.json` (the pre-existing `keyboard-inject.ts:385` error stays) + `bun run tools/archmap/cli.ts . --lint` clean, and the map shows `lib/sessions.ts` ≤ 600 with `lib/agent-pid.ts` and `lib/waiting.ts` present.
3. Simulated hooks on an isolated port: `POST /hooks/stop` for session A → `waitingKind:"turn-end"`. Then open a dialog for A (drive the watcher with a fake pane) → `"dialog"`. Close it → back to `"turn-end"`, and the frame says `waiting:true`, not `false`. Then `POST /hooks/pre-tool-use` for A → not waiting.
4. Two approvals for one session: `GET /api/status` shows `kind:"approval"` with the **first** `ref`; `POST /api/resolve` that id → still waiting, `ref` now the second; resolve the second → not waiting. The expiry exit is covered by `pty-manager.test.ts` via `opts.expiryMs` — no hand-edited build and no 290 s wait anywhere in this list.
5. **After rollout step 1**, on prod :4245: open a Codex session, run one tool, let it finish a turn → `/api/feed` shows a pill with `key` = the `codex:tty:…` session, and `/api/status` lists it in `waitingSessions[]` with `kind:"turn-end"`. This is the evidence for the Codex no-op.
6. **Manual pass by Jeremie on the running build — per finding, what he should see:**
   - Terminal A finishes a turn (badge lit). In A, run `/model` and leave the dialog open — the phone shows the dialog card. **Press Esc: the badge must still be lit.** Today it would go dark.
   - Trigger an approval in B while A waits: A's badge unchanged, B's row marked, the approval sheet behaves exactly as before, and the PWA plays **one** alert, not two.
   - Resolve B's approval from the phone: B's marker clears, A's stays.
   - With A pinned in the PWA, let B open a dialog or hit a question: the header must **not** flip to "Done", the composer must still be addressed to A, and only B's row dot changes.
   - Deny an approval in B and let a second one arrive before deciding: after resolving the first, B is still marked.
   - Let an approval sit untouched past its expiry: the marker clears on its own, and Claude proceeds (unchanged today's behaviour).
   - iPhone (build 4, no rebuild): during an approval the strip still reads "asking", not "waiting for input"; after resolving it reads what it read before.
   - Kill a terminal that is waiting on an approval: it leaves the picker and no phantom marker survives.

**Out of scope:** any iOS app change, incl. the `waitingKind`/`waitingRef` reader and the deep link (ios repo) · persisting waiting across a server restart · touching `agentStatus`/`waitingFor`, `setSessionStatus`, or the dialog watcher's poll · removing or reshaping the `approval` / `question` / `dialog` / `resolved` frames or their pending lists · a Codex status source for `dialog-watch` · `lib/codex-feed.ts` writing activity (settled above as a no-op) · APNs changes of any kind · multi-host waiting aggregation.

### Change Plan — phase10-per-session-activity (2026-09-10) — ✅ shipped #22 (7d44880), both hosts + PWA rebuilt 2026-09-10
**Shipped notes:** drift DRIFT-minor (two new exports lacked Contracts rows) → plan amended → CLEAN at 135d6bc; adversarial review 5/7 areas clean, 2 findings rejected with evidence on the PR (per-tick re-render is the heartbeat's purpose and pre-existing; the live Set is lazily allocated). Verify 3 line amended in 27dbee0: tool end is a real event, so a post-tool-use in A makes A the rollup. Verify 5 on the Linux host prod: two workers mid-turn → both pills with distinct keys, rollup on the newest; `kill -9` on worker A's claude process (no session-end hook) → its pill evicted at +15 s by `reconcileActivityLiveness`, survivor kept heartbeating (beat age ~1 s). Jeremie's manual pass (Verify 6) is the remaining step. Follow-ups filed on PRJ-OR1T: iOS `activities[]` per-conversation pill (`SessionActivity`), pruning dead `PathState`s.
**Request:** PRJ-OR1T Phase 10 — make activity per-session. `server/lib/activity.ts:42` keeps ONE host-wide `let activity` (the pill: verb, tool, summary, elapsed, tokens) written by `recordToolStart`/`recordUserPrompt`, refreshed by `recordToolEnd`, cleared by `recordTurnEnd`/`forgetSession`, announced by `wiring/events.ts:98` and spread into `init` (`ws.ts:50`) and `/api/feed` (`routes/api.ts:315`). With several live sessions every hook overwrites the host's single pill, so the phone shows whichever session fired last and the PWA's `effectiveTarget` activity fallback follows it. Each session owns its own record; the host-level `activity` field becomes a derived rollup for shipped clients.
**Done when:**
- Two sessions working at once each keep their own pill; one session's tool call, turn-end or session-end never blanks the other's (server-verified + visible in the PWA picker).
- `lib/activity.ts` no longer holds `let activity` or `activityMatches()` — the map's `state:` column for it shows no host singleton.
- TestFlight build 4 improves on a **server-only** deploy (a finished session hands the pill back to the one still working instead of clearing it) and never regresses.

**Target shape & drift**
- **Reference = tmux** again (same leader as Phase 9; it is also what we inject into). Its model: `pane_current_command` is **per pane** — there is no global "what is running"; `window_activity` is a **per-window timestamp**; `session_activity` is documented as the session's last activity time, i.e. a **reduce over its windows**, computed on read. Mapping: their pane → our session's turn state (`verb`/`tool`/`summary`/`tokens`); `window_activity` → per-session `lastEventAt`; `session_activity` → the legacy host-wide `activity` field, derived as the max; status-line refresh interval → our 1.5 s poll, which refreshes every pane's data and redraws **once**, never once per pane.
- Reference for this intent: hook events mutate exactly one session's turn state; `lib/` owns state + listeners, `wiring/` turns listeners into frames, `routes/` are hosts; one record store per identity, with weak→strong key migration in one place; every rollup derived at read time; contracts additive for the shipped iOS build.
- Deviations today: the pill is a host singleton — a frame of reference recomputed from whichever session fired last · two `activityMatches(activity, s)` guards (`:168`, `:283`) plus a third, differently-shaped inline guard in `forgetSession` (`:293`) exist only to stop the singleton from being clobbered, i.e. the shape is already fighting itself · the 1.5 s poll interval is not `.unref()`-ed (`activity.ts:58`), unlike `sessions.ts:120` · `PathState` is only evicted by a session-end hook, so a SIGKILLed terminal leaks its state.
- This change moves toward: activity as a **property of the per-session record that already exists** (`transcript.ts`'s `states` map), rollup derived, plus the `.unref()` hygiene item. · Leaves for follow-up: an iOS build that reads `activities[]` and keys the pill per conversation (ios repo) · pruning dead `PathState`s themselves, not just their pills · a per-session pill for Codex sessions (`lib/codex-feed.ts` never sets activity today).

**State decisions**
- **The activity record lives on `PathState` in `lib/transcript.ts`** as `activity: Activity | null` + `lastEventAt: number`. `lib/activity.ts` stays the owner of the shape, the setter, the listeners, the rollup and the eviction policy; `transcript.ts` only holds the field (`import type { Activity }` — type-only, erased, so there is no runtime cycle). Persistence: **none**.
- **Why that map and not a new one:** `getState()` (`transcript.ts:50`) is already the first line of all five record functions, is already keyed `path:` > `tty:` > `sid:` > `cwd:`, and already **migrates a weak-keyed record onto the strong key in place** (`:64-80`). Riding it means the pill follows a session through identity upgrades for free — no parallel key space, no orphaning, and none of the collapse-carry special case Phase 9 needed.
- **Why NOT fields on `Session` (the Phase 9 shape):** lifecycle frequency. Waiting is a 2-field edge-triggered flag; activity is an 8-field record rewritten every 1.5 s by the heartbeat. On `Session` every beat would emit the `sessions` frame (the largest frame, full list, to every phone) **and** run `reconcileDispatch` (`wiring/orchestrator.ts:195-208` — an `await resolveWorkerTask` sqlite hit per session) at 1.5 s × N. It would also silently drop the pill for hook calls with no cwd, where `recordSession` returns null but activity works today. Different lifecycle → different home.
- **Eviction is the one thing the states map does not give us free, so it is explicit.** `forgetStates` matches on transcriptPath/tty/sessionId only, and a SIGKILLed terminal fires no session-end at all — with one pill that self-corrected on the next session's tool call; with N pills it would strand them. NEW `reconcileActivityLiveness(sessions)` in `lib/activity.ts`, called from the existing `onSessions` listener in `wiring/events.ts`: clear the pill of any activity whose `key` is not in the live session set **and** whose `lastEventAt` is older than 5 s. The grace window exists for exactly one race, now traced through all four hook types: `recordSession`'s collapse (`sessions.ts:259-281`) runs synchronously inside `recordSession`, *after* `sessions.set(key, next)`, so the caller's `session.key` is already post-collapse-fresh. What the 5 s protects is the **old** `PathState.activity.key` written by a prior hook, in the millisecond gap between the collapse's `emit()` and this handler's following `setActivity` refresh (PreToolUse has one `await judgeWithBranchContext` in that gap; the other three have none). Nothing else. It emits only when it actually cleared something, or it would broadcast at the 2 s dialog-poll rate.
- **Identity is issued, never inferred:** every record function takes a NEW `sessionKey` arg and every call site already holds the `Session` (`session?.key ?? ""`). Empty key = a hook with no cwd; the reconcile cannot judge those and skips them (they clear on turn-end / session-end exactly as today).
- **Rollup rule — order by `lastEventAt`, never by `lastBeatAt`.** `lastEventAt` is bumped only by real events (tool start, user prompt, tool end); the heartbeat bumps `lastBeatAt` only. Ordering on the beat would re-sort every 1.5 s and flip the shipped clients' pill between sessions — the derived frame of reference this phase exists to remove. `listActivities()` returns most-recent-event first; `getActivity()` is `listActivities()[0] ?? null`.
- **One frame per tick, not one per session.** The poll refreshes every live pill and then emits **once** (`emitActivity(key)`, `key: ""` for a heartbeat tick), so WS volume stays at today's rate whatever N is. All three anti-clobber guards go: each record function now writes only its own `PathState` (see the activity.ts Files row — two of them die with `activityMatches`, the third for a different reason).

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `activity` | frame | `+key` (which session changed, `""` on a heartbeat) · `+activities: Activity[]` (most-recent-event first) · `activity` keeps its meaning as the rollup | `server/wiring/events.ts` → `client/hooks/use-companion.ts:295`, `ios:ios/WSFrame.swift:63-66` | additive, safe |
| `Activity` record | frame field | `+key: string` on every record (cwd/sessionId/tty stay) | same two, plus `ios:ios/CompanionSocket.swift:358` `activity(from:)` | additive; `ClaudeActivityPayload` (WSFrame.swift:351-375) is all `try?` with fallbacks |
| `init` | frame | `+activities: Activity[]`; `activity` unchanged (now derived) | `server/ws.ts:47-56` → `client/hooks/use-companion.ts:318-324` (reads `msg.activity` off an untyped parse), `ios:ios/WSFrame.swift:127-157` (`InitPayload.CodingKeys` is an explicit 9-key subset, no `activities`) → `CompanionSocket.swift:301` reads only `p.activity` and emits it unconditionally, nil included | additive, safe |
| `* /api/feed` | endpoint | `+activities` beside `activity` | `routes/api.ts:313-319`; **zero callers anywhere** — two independent greps over the repo, `mac/`, `scripts/`, `cli.ts`, `tools/`, the iOS repo and its sibling targets, `~/.claude/tools`+`hooks`, and Linux host over SSH (`~/weft`, `~/.claude`). It is the debug dump | additive, nothing to regress |
| `getActivity()` | export | same signature, now the derived rollup | `ws.ts`, `routes/api.ts#* /api/feed` | none |
| `recordToolStart/End`, `recordUserPrompt`, `recordTurnEnd` | export | each gains `sessionKey: string` | `routes/hooks.ts` ×9, `routes/api.ts#POST /api/inject` | breaking within the repo only |
| `PathState` | export | `+activity`, `+lastEventAt` | `lib/activity.ts`, `lib/transcript.test.ts` (constructs none — uses `getState`) | additive |
| `forgetStates()` | export | returns the deleted `PathState[]` instead of `void` | `lib/activity.ts` only | breaking within the repo only |
| `listActivities()` | export (NEW) | the derived per-session list, most-recent-event first | `ws.ts` (init), `routes/api.ts#* /api/feed` — same call sites as `getActivity()` | additive |
| `reconcileActivityLiveness()` | export (NEW) | evicts pills whose `activity.key` is not a live `Session.key` and older than 5 s; emits only on a real clear | `wiring/events.ts` (the single `onSessions` listener) | additive |
- **`* /api/status` deliberately does NOT gain `activities`**, against the brief: it carries no activity today, and its two shipped consumers poll it (the Mac menubar every 3 s, `mac/Sources/claude-companion-menubar/App.swift:223-233`) for `clients`+`pending`. Activity belongs to `/api/feed`, where it already lives. Say the word and it is a one-line add.

**Build-4 compat — what the shipped iOS app does when two sessions work**
- iOS holds ONE `@Published var activity` (`AppState.swift:56`) and already matches it per session (`AppState+Sessions.swift:19-25`, tty → sessionId → cwd) to decide whether to draw the pill. So build 4 renders the rollup and nothing changes for it — **except one real improvement**: today `recordTurnEnd`/`forgetSession` clear the singleton when the *matching* session ends, leaving the phone with no pill at all while another session is still mid-turn; after this change the rollup falls back to that live session, so the pill comes back to the conversation that is actually working.
- No regression path: the rollup is ordered on `lastEventAt`, which is exactly the rule that picks today's singleton (last real event wins). Same value, same field name, same nullability.
- `CompanionSocketGroup.swift:96-104,150-157` merges two hosts' pills by "last base to emit, else any". It touches only the `.activity` payload, so the top-level `key`/`activities` never reach it. `mac/` has zero activity references at all. Multi-host stays one pill on build 4; per-host per-session merging is the next build's job.
- **The new top-level `key` on the `activity` frame collides with nothing.** `WSFrame.CodingKeys` (:31-33) declares a shared `key` case, read only in the sessions/dialog branches (:104, :111) and inside `WaitingPayload` (:291-298). The `activity` branch (:63-66) decodes the nested `.activity` value via `decodeIfPresent(ClaudeActivityPayload…)` and never looks up `.key`, so build 4 ignores both `key` and `activities`. `ClaudeActivityPayload` (:351-364) has explicit CodingKeys without `key`, so the field also never reaches `ClaudeActivity` (`Models.swift:239-254`) — adding it there is the next build's job. The branches that would see a new sibling field are the ones using `try single.decode(...)` on the whole frame (`approval`, `waiting_input`, `user_prompt`, `inject_error`) — this change touches none of them.
- No iOS rebuild required. Nothing is renamed or removed from any frame. **Note for that build:** name the Swift type `SessionActivity`, not `Activity` — ActivityKit owns `Activity` and this app already ships a Live Activity (`PendingApprovalActivityAttributes.swift`).

**Files — one owner each** (owner = builder on every row)
| file | change | lines now → after cap check |
|---|---|---|
| `server/lib/transcript.ts` | `PathState` gains `activity: Activity \| null` (init `null`) and `lastEventAt: number` (init `0`); type-only import from `./activity`; comment that the field is written only by activity.ts. `getState`'s weak→strong migration carries both for free — no code change there, but the **mechanism is in-place mutation**: `:56-79` mutates the same object and re-inserts it under the strong key, never `{...weak}`, pinned live by `transcript.test.ts:58-65` (`expect(strong).toBe(weak)`). A future refactor to an immutable copy would silently drop the pill. `forgetStates(meta)` returns the deleted `PathState[]` instead of `void`, so `forgetSession` can emit only when a dropped record held a pill without re-entering `getState` | 179 → ~190 ✓ |
| `server/lib/activity.ts` | delete `let activity` (:42), `activityMatches()` (:303) and its **two** call sites (:168, :283). **`forgetSession`'s :293-297 is NOT one of them and must not be "unified" with them:** it is a structurally different inline guard — an OR of the tty and sessionId matches with **no cwd fallback**, unlike `activityMatches`, which ends in an unconditional `a.cwd === s.cwd`. It disappears entirely because `forgetStates` now removes the record and its pill together — preserving that a cwd-only session-end clears no pill here, which is `reconcileActivityLiveness`'s job. **Trap: `forgetSession` must not call `getState(meta)` after `forgetStates(meta)`** — `getState` creates on miss, so it would resurrect the state that was just deleted. Emit only when a dropped state actually held a pill; `setActivity(s, next)` writes `s.activity` + `s.lastEventAt`; NEW `listActivities()` (walks `activeStates()`, filters non-null, sorts desc by `lastEventAt`), `getActivity()` = `[0] ?? null`, `emitActivity(key)`, `reconcileActivityLiveness(sessions)` — **which compares each pill's stored `activity.key` (a `Session.key`, `agent:tty:…`) against the live `sessions[].key` set, never against the states-map key (`path:`/`tty:`/`sid:`/`cwd:`); two keyspaces, easy to mix up**; listener type → `(rollup, activities, key)`; poll refreshes every live pill then emits **once**; `stopPollIfIdle` = no state has an activity; ride-along `.unref()` on the poll interval (:58), matching `sessions.ts:120`; all five record fns take `sessionKey` | 307 → ~370 ✓ |
| `server/routes/hooks.ts` | thread `sessionKey: session?.key ?? ""` into 9 call sites — :173 (`p.session?.key ?? ""` inside `questionFastPath`), :248, :258, :263, :267, :307, :352, :410, :480. **Line accounting:** the six `recordToolStart` calls are single-line and take the extra property inline (+0); the three multi-line calls take one line each (+3), and the ride-along below gives one back (−1). Ride-along: **delete the unused `onSessions` import (:23)** — zero call sites in this file, verified by grep; no contract | 576 → ~580 ✓ (19 lines of headroom; the STATE.md relief valve — moving the two transcript readers to `lib/transcript.ts` — is **not** triggered) |
| `server/routes/api.ts` | `recordUserPrompt` (:230) gains `sessionKey: target.key`; `/api/feed` (:315) gains `activities: listActivities()` | 321 → ~324 ✓ |
| `server/ws.ts` | init (:50) gains `activities: listActivities()` | 136 → ~139 ✓ |
| `server/wiring/events.ts` | `onActivity` (:98) → `broadcast({ type:"activity", activity, key, activities })`; the existing single `onSessions` listener (:102-105) gains `reconcileActivityLiveness(sessions)` after `reconcileDispatch` — one listener stays the rule (the file's stated convention) | 109 → ~118 ✓ |
| `client/src/hooks/use-companion.ts` | `Activity` gains `key?: string`; state `activity` → `activities: Activity[]`; the `activity` case (:295) and `init` (:322) read `msg.activities ?? (msg.activity ? [msg.activity] : [])` — the fallback keeps a new bundle working against an old server; NEW derived `activity` (rollup = `activities[0] ?? null`, so `status-bar.tsx` and the returned shape are unchanged) and `targetActivity` (`activities.find` matching `effectiveTarget` by `key`, then tty/sessionId/cwd); `effectiveTarget`'s activity fallback (:429-443) walks `activities` in order and takes the first that resolves | 470 → ~510 ✓ |
| `client/src/app.tsx` | pill gets `targetActivity ?? activity`; pass `activities` to `TargetBar` | 99 → ~102 ✓ |
| `client/src/components/target-bar.tsx` | NEW per-row "working" dot for every key in `activities`, beside the Phase 9 waiting dot — the "which session is busy" affordance; more than one row can carry it | 129 → ~148 ✓ |
| `client/src/components/activity-pill.tsx` | session lookup (:18-24) prefers `activity.key` before the tty/sessionId/cwd chain | 49 → ~52 ✓ |
| `server/lib/activity.test.ts` | **NEW: (tests only, no exports).** activity.ts is not sqlite-bound (no `Database` anywhere in its import graph), but Bun shares one module cache across test files and `transcript.test.ts` imports the same `states` map — so this file uses disjoint fixtures (`/dev/ta1`, `/dev/ta2`, cwd `/tmp/cc-act-*`), asserts only on the entries it owns (never on `listActivities().length`), and calls `forgetSession` in `afterEach` so the poll stops and no interval leaks. Cases: two sessions hold independent pills; a tool_end in one never touches the other; a turn_end in one leaves the other's pill AND hands the rollup back to it (the build-4 improvement); the rollup orders on `lastEventAt` and a heartbeat does **not** re-order it; `getState`'s weak→strong migration carries the pill (set with tty only, re-record with a transcript path); `reconcileActivityLiveness` drops a pill whose key is gone but spares a fresh one inside the grace window and one with an empty key; `forgetSession` clears only the matching session, **including when it reaches the record through the weak key** (tty only, no transcriptPath). **No fixture row anywhere:** unlike Phase 9's `dialog-watch.test.ts` edit, no test constructs a `PathState` literal (`transcript.test.ts` builds every one through `getState`), so the two new fields need no mechanical edits | 0 → ~140 ✓ |
- **Ship order inside the change:** `PathState`'s two fields land first, then `activity.ts`'s store/rollup/reconcile, then `events.ts`'s one-line wiring. Anything else leaves a half-built store compiling against a missing field.
- `client/src/components/status-bar.tsx` is deliberately untouched: it takes the derived rollup and keeps reading "Working".

**Fan-in paths to guard**
- `getState()` is the first line of all five record functions and the **only** place identity migration happens. The pill riding it is what removes Phase 9's collapse-carry problem — pin it with a test, because a builder who adds a second map re-introduces it.
- `activeStates()` is walked by the poll and now also by `listActivities()`. One iterator, one source — if they diverge, the pill and the heartbeat disagree.
- `onSessions` (`wiring/events.ts:102`) is fed by **11 `emit()` sites in `sessions.ts`** (`:117,309,330,338,361,372,442,495,501,517,534`) — every `recordSession`, the waiting setters, the prune timer, all four `removeSessionBy*`, and `setSessionStatus`. **All 11 are change-gated**, so the 2 s dialog poll emits only when a status actually flips, not on every tick: the reconcile is bursty on real transitions, never periodic. `reconcileActivityLiveness` runs on all of them: it must be O(states), allocate nothing when nothing changed, and **emit only when it actually cleared a pill**. **Verified this session: `wiring/events.ts:102` is the only subscription in production code** — `routes/hooks.ts:23` imports `onSessions` and never calls it, `wiring/orchestrator.ts` does not import it at all (its :172-182 comments describe events.ts's callback), and the other five subscriptions are all in `sessions.test.ts`. The map's `onSessions()` fan-in row counts the unused import as a caller; the single-listener rule this plan relies on holds.
- **Two keyspaces, easy to mix up:** `Session.key` is `${agent}:tty:…` (`sessions.ts:126-132`) while the states map's own key is `path:`/`tty:`/`sid:`/`cwd:`/`global` (`transcript.ts:41-46`). `reconcileActivityLiveness` compares `PathState.activity.key` against the live `Session[].key` set — **never** against the states-map key.
- `recordToolEnd`/`recordTurnEnd`/`forgetSession` lose their `activityMatches` guards. That is the fix, not an oversight: each now writes only the `PathState` it was handed.
- `forgetStates(meta)` matches transcriptPath/tty/sessionId but **not cwd**, so a session-end carrying only a cwd clears no pill today and still won't — the liveness reconcile is what now catches it, because `removeSessionByCwd` drops the session from the live set.
- Map blind spot, confirmed this session: **the bun-server adapter misses calls in spread position**, so `waitingSummary()` — spread at `ws.ts:49` and `api.ts:294` — has **zero rows in the fan-in table** despite two callers. `listActivities()` is called in property position (`activities: listActivities()`), so it will be counted correctly. The standing `hooks/**` and `mac/` target gaps (PRJ-LGDV) still apply; nothing new to file.

**Analyst findings** (8 of 8 contracts reconciled against source by four analysts, 2026-09-10)
- **`init` — additive, confirmed, no blind spot.** Producer and both consumers read at the lines above; `activities` is inert on every shipped client until one is rewritten to read it. The Mac menubar opens no WebSocket, so it is not a consumer of this frame at all. **Caused one plan edit:** the consumer cell now names `CompanionSocket.swift:301` as the single iOS read path, since that is where the next build's `activities[]` reader has to land.
- **`/api/feed` — additive, and there is no consumer to regress.** Zero callers across the repo, `mac/`, `scripts/`, `cli.ts`, `tools/`, the iOS repo, `~/.claude`, and Linux host over SSH (two substring false positives only), confirmed by two independent greps. **Caused one plan edit:** the compat cell now says so explicitly, so a later reviewer does not re-litigate the endpoint choice.
- **`/api/status` non-change verified.** `api.ts:300-310` returns `pending`/`clients`/`waitingSummary()`/`sessions`/`dialogs`/`host` and carries no activity today. Leaving it alone is correct; the deviation note under the contracts table stands.
- **Baseline re-measured independently: 89 / 0 / 351 across 11 files.** No test asserts the `init` wire shape.
- **`activity` frame + `Activity` record — additive on every consumer.** PWA `:295-297`/`:322` assign `msg.activity ?? null` with no validation; `activity-pill.tsx:18-24` destructures a fixed field set; `status-bar.tsx` is truthy-only. iOS decodes through `ClaudeActivityPayload`'s explicit CodingKeys, all `try?`. Sibling targets carry only ActivityKit's own `Activity` naming, which is what the `SessionActivity` note is about. **Caused three plan edits:** the `key`-never-reaches-`ClaudeActivity` line, the corrected `AppState+Sessions.swift:19-25` citation, and the `mac/`-has-zero-references note.
- **Record fns + `sessionKey` — all 10 call sites confirmed, breaking in-repo only, one commit.** `questionFastPath`'s `p.session` is its own param object; `api.ts:230` sits inside `else if (target)` so the target is narrowed non-null, and a frontmost-fallback target is a real registered `Session` with a genuine key. `getActivity()`'s two callers are both call-position, so archmap counts them (unlike the spread-position blind spot above).
- **`getState(meta)` is strictly narrower than the singleton match it replaces.** Hook payloads always carry `session_id`, so `sid:` separates sessions even with no tty; the only case where two sessions share one `PathState` (same cwd, no tty, no sid, no transcript path) is pre-existing and would have collided under the old `activityMatches` cwd fallback too.
- **Corrected a real imprecision in my own plan (record-exports analyst).** I wrote "three `activityMatches()` guards"; only **two** call it. `forgetSession`'s inline guard has no cwd fallback and is structurally different — a builder who unified them would have made a cwd-only session-end clear pills it must not touch. The activity.ts Files row is rewritten, and it now also names the `getState`-after-`forgetStates` resurrection trap, which is why `forgetStates` returns the records it dropped.
- **Answered without an analyst (both bore on decisions, not confirmations).** (a) `onSessions` has exactly one production subscriber, so the reconcile can ride the existing callback as planned; the unused import in `hooks.ts` becomes a ride-along deletion. (b) The `activity` frame's new `key` cannot collide on build 4 — the iOS activity branch decodes a nested value, not the whole frame. Both are written into Fan-in and Build-4 compat above.
- **`PathState` — additive, and the single-constructor claim is verified.** `getState():81-90` is the only literal construction in the repo; `transcript.test.ts` builds all four of its records through it and destructures no full `PathState`. So, unlike Phase 9's `dialog-watch.test.ts`, there is no fixture to update anywhere. The import cycle is confirmed one-directional: `activity.ts:22` already pulls runtime values from `transcript.ts`, and the new `import type` is erased.
- **`reconcileActivityLiveness` — the emit rate is bounded and the collapse race is real but ms-scale.** All 11 `emit()` sites in `sessions.ts` are change-gated, so the 2 s dialog poll drives the reconcile only on an actual status flip. **Caused three plan edits:** the corrected emit-rate claim in Fan-in, the traced grace-window rationale in State decisions, and a new Fan-in guard for the two keyspaces — `Session.key` and the states-map key are different namespaces and the reconcile must compare against the former.
- **The reconcile test case is load-bearing, not optional.** Nothing today exercises the collapse race, so `activity.test.ts` is its entire net.
- **The weak→strong migration case is the test that pins this plan's core justification** (activity rides the record `getState` already migrates, so there is no Phase 9 collapse-carry). It stays in the new `activity.test.ts` rather than extending `transcript.test.ts:58`, because setting a pill requires `activity.ts`'s API and `transcript.test.ts` deliberately imports only `transcript` + `feed`.

**Risks**
- kb offline — no external gotchas checked (`~/.claude/.kb_env` on this Mac has `KB_TOKEN`/`KB_TENANT=tls` only, no `KB_DEV_TOKEN`; the `tls` token returns `unauthorized` against the `dev` tenant). Externals in the blast radius are `react@19.2.5` (5 touched modules) and `lucide-react@1.8.0` (3) — no version move in this change.
- A cwd-less hook still creates a `PathState` — under the `"global"` bucket (`transcript.ts:47`), where two such sessions would already share one record. That collision is pre-existing and unrelated to this change; its pill carries `key: ""` and cannot be judged by the reconcile. Bounded: it clears on that session's turn-end or session-end, exactly as today. Do **not** make the reconcile guess by cwd — that is the derived frame of reference this phase removes.
- `PathState`s themselves are still only evicted by `forgetStates`, so a SIGKILLed terminal leaves an empty state behind (pill cleared, poll skips it). Pre-existing, out of scope, named as a follow-up.
- `activities[]` rides every activity frame at 1.5 s. N is 2-6 and a record is ~200 bytes, so the frame stays under 2 KB — but only if the poll emits once per tick, which is a Files-row requirement, not an optimisation.
- `client/dist` is gitignored and built per host, so a host that pulls without `bun run build` serves the old PWA. Harmless — the old bundle reads the `activity` scalar the frame still carries — but the per-session UI silently won't appear. Named in the rollout.

**Rollout order**
1. Merge, then deploy the **server** to both hosts: Mac restart; Linux host `systemctl --user restart claude-companion`. This alone delivers the build-4 improvement (a finished session hands the pill back instead of blanking it).
2. `bun run build` (client) on both hosts in the same window — this step, not step 1, delivers the PWA's per-session pill and picker dots. A new bundle against an old server degrades to today's single pill via the `msg.activity` fallback.
3. iOS: nothing to ship. File the `activities[]` reader (per-conversation pill, `SessionActivity` naming) against the ios repo for the next TestFlight build.

**Verify**
1. `cd server && bun test` — baseline **89 pass / 0 fail / 351 expects across 11 files** (measured 2026-09-10). New cases are the `activity.test.ts` block above. **Mandatory:** no test anywhere asserts the `activity` wire shape today, so that file plus Verify 3-5 are the entire regression net.
2. `bunx tsc --noEmit -p tsconfig.server.json` — baseline is **clean** (the old `keyboard-inject.ts:385` error is gone as of Phase 9; any error is new and this change's fault) — and `bun run tools/archmap/cli.ts . --lint` clean, with the map showing `lib/activity.ts` without `let activity` in its `state:` column.
3. Simulated hooks against a test port: pre-tool-use for A, then for B → `GET /api/feed` lists both in `activities[]` with `activity` = B. post-tool-use for A → both still present, **rollup = A** (tool end is a real event and bumps `lastEventAt`, per State decisions — the old guarded singleton only refreshed on a match; this is the normative rule, not a regression). **stop for B → `activities[]` = [A] and `activity` = A** (the build-4 improvement). stop for A → `activities[]` empty, `activity` null.
4. Heartbeat stability: with A and B both mid-turn, watch three poll ticks on a WS client — `activity` must name the **same** session across all three (ordering on `lastEventAt`, not the beat), while both entries' `lastBeatAt` advance, and exactly **one** frame arrives per tick.
5. **After rollout step 1** (pre-merge evidence is the same check on an isolated port) — on prod :4245: connect a second client mid-flight and confirm `init` carries both live sessions in `activities[]`; then `kill -9` one session's terminal and confirm its entry leaves `activities[]` within one prune cycle (≤60 s) with a single `activity` frame, not one per tick.
6. **Manual pass by Jeremie on the running build — per finding, what he should see:**
   - Two terminals both working: the PWA picker shows a working dot on **both** rows, and the pill above the feed follows the **pinned** session, not the host.
   - Let terminal B finish while A is still mid-tool: A's pill stays up in the PWA, and on the iPhone (build 4, no rebuild) the pill comes back to A instead of going blank — this is the improvement the server deploy delivers.
   - Pin A, let B fire tools for a minute: A's pill must not be replaced by B's at any point.
   - `kill -9` terminal B while it is working: its dot leaves the picker within a minute and no phantom pill remains; A is untouched.
   - Reply from the phone to A: the composer targets A and the Phase 9 waiting dot still behaves as it did.
   - Force-quit and reopen the iOS app with two sessions working: exactly one pill comes back, for the most recently active session, and nothing shows a pill that isn't running.
   - Watch the pill's elapsed counter on a long turn: it must keep counting (the heartbeat still runs) and must not reset when another session fires a tool.

**Out of scope:** any iOS app change, incl. the `activities[]` reader and the `SessionActivity` rename (ios repo) · pruning dead `PathState`s themselves · a pill for Codex sessions (`lib/codex-feed.ts`) · `/api/status` gaining `activities` (see the note above) · persisting activity across a server restart · multi-host pill merging (each companion stays independent; `CompanionSocketGroup` keeps its last-base-wins rule) · touching the feed, the transcript reader's emit logic, or `agentStatus`/`waitingFor`.


### Change Plan — phase9-per-session-waiting (2026-09-10) — ✅ shipped #21 (0ec93bb), both hosts + PWA rebuilt 2026-09-10
**Shipped notes:** drift DRIFT-minor → plan amended (fixture row, Verify 5 post-deploy) → CLEAN at 5bb4066; adversarial review 7 findings, all rejected with evidence on the PR. Verify 5 on the Linux host prod: two workers finished their turns → `waitingSessions[]` listed both with distinct `since`, scalars tracked the newest, killing one left the other, killing both emptied it. Jeremie's manual pass (Verify 6) is the remaining step. Follow-ups filed: archmap spread-call fan-in bug + `mac` target (PRJ-LGDV), iOS `init.waitingSessions[]` reader (PRJ-OR1T).
**Request:** PRJ-OR1T Phase 9 — make the waiting target per-session. `server/state.ts:30-47` keeps ONE host-wide `waitingForInput`/`waitingCwd`/`waitingKey`; with several live sessions any second Stop hook overwrites the phone's target and any `clearWaiting` blanks another session's. Every consumer (approval/answer/inject targeting, target bar, `waiting_input`, `init`) must address a specific session.
**Done when:**
- Two sessions waiting at once each hold their own waiting state; a tool call or an inject in one never clears the other's (server-verified + visible on the phone).
- `state.ts` no longer exports `getWaiting`/`setWaiting`/`clearWaiting` — the map shows no host-wide waiting singleton.
- TestFlight build 4 improves with a **server-only** deploy (it already keys waiting by session) and never regresses; the PWA shows which session is waiting.

**Target shape & drift**
- **Reference = tmux** (the leader for per-window attention state in a multiplexer, and the thing this repo already injects into). Its model: `monitor-activity` sets a **per-window** flag (`#{window_activity_flag}`, `#` in the status line); `#{session_activity_flag}` is documented as "1 if **any** window in session has activity" — the aggregate is **derived**, never stored; the flag clears when **that** window becomes current, never from another window's output; `alert-activity`/`visual-activity` are the notification hooks fired off the per-window flag. Mapping: their window → our `Session`; `window_activity_flag` → per-session waiting; `session_activity_flag` → the legacy host-wide `waitingForInput` in `init`/`/api/status`, derived; clear-on-visit → clear scoped to the session that received the input; `alert-activity` → our `waiting_input` frame + APNs. Record shape ("what, since when") from Kubernetes `status.conditions[]` (`type` + `lastTransitionTime`).
- Reference for this intent: hook events mutate exactly one session's state; `lib/` stores own state and emit listeners, `wiring/` turns listeners into frames, `routes/` are hosts, `state.ts` is transport plumbing only (`clients`, `broadcast`, `HOST_INFO`) that imports nothing from `server/`; every rollup is derived at read time; contracts additive for the shipped iOS build.
- Deviations today: waiting is domain state living in the transport module · it is a host singleton, i.e. **a frame of reference recomputed from whichever session fired last** — one session's turn-end shifts the phone's whole world · `lib/activity.ts` keeps the same shape (`let activity`, one pill for the host) · `wiring/orchestrator.ts:73` is a bare `setInterval` with no `.unref()` · `spawn-session.ts:338-340` exports a zero-caller `spawnClaudeSession()`.
- This change moves toward: waiting as a **property of the Session record**, host rollup derived; `state.ts` back to transport; the two hygiene items above (both one-file, no contract). · Leaves for follow-up: per-session `activity` (same singleton, bigger blast radius — file as Phase 10) · an iOS build that reads the new `init.waitingSessions[]` array (ios repo) · joining approvals/questions/dialogs into `waitingKind`.

**State decisions**
- **Per-session waiting lives on `Session` in `lib/sessions.ts`** as `waitingSince: number` (epoch ms, `0` = not waiting) + `waitingKind: string` (`"turn-end"` today). Mutated only by NEW `setSessionWaiting(key, kind)` / `clearSessionWaiting(key)`; announced on the existing `sessions` frame (the `taskId` precedent from Phase 8). Persistence: **none** (in-memory, dies with the record).
- **Why the record and not a new keyed map:** lifecycle. Waiting must be evicted by `prune()`, the identity-collapse branch and all four `removeSessionBy*` paths; on the record that is free, in a parallel map every one of the six is a leak that leaves a phantom waiting target alive forever.
- **Why not overload `agentStatus`/`waitingFor`:** two writers, one field. `wiring/dialogs.ts:33-35` polls `~/.claude/sessions/<pid>.json` every 2 s and calls `setSessionStatus`, which would clobber a hook-set value. Keep them separate and disjoint: `agentStatus` = Claude Code's own polled view (2 s lag), `waitingSince` = the hook's event-driven truth. Nothing joins them.
- **Rollup is derived, never stored:** NEW `waitingSummary()` in `lib/sessions.ts` returns `{ waitingForInput, waitingCwd, waitingKey, waitingSessions: [{key,cwd,kind,since}] }`, the three legacy scalars being the **most recent** waiting session (tmux's `session_activity_flag` rule). `ws.ts` init and `/api/status` spread it in place of `getWaiting()`.
- **Who clears (tmux clear-on-visit):** `POST /hooks/pre-tool-use` clears only its own `session.key` (it already holds `session` at hooks.ts:211); `session-end` + prune clear by removing the record; inject clears the explicitly named target only (next bullet).
- **Inject clears the caller's EXPLICIT target, never the delivery fallback.** NEW `clearWaitingForTarget(target: Session | null)` in `lib/sessions.ts`: with a target, clear it; with none, clear the single waiting session if exactly one waits, else clear **none** and log a refusal (Phase 8's refuse-on-ambiguity rule). **Both call sites must pass the target the request actually named.** `ws.ts:97-98` already holds exactly that. `routes/api.ts:179-181` does **not**: on a keyless request it reassigns `target` to `listSessions().find(s => !!s.tty)`, the most-recently-active session — and `lastSeenAt` is bumped by any session's tool call, so clearing that would blank a badge belonging to a session that never received the text. That is the derived frame of reference this whole change exists to remove. The builder captures the explicit target **before** line 179 and passes it to the clear; the fallback stays for `injectText` delivery only (the two are already decoupled — the clear at :208 does not feed the call at :211).
- `state.ts` **deletes** `getWaiting`/`setWaiting`/`clearWaiting` outright — no shim, no deprecation (house rule; the transitional-read exception is only for shipped-client frame fields, below).

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `waiting_input` | frame | set: `+since`, `+kind` · **clear: now always carries `key` + `cwd`** (today it is bare) | `server/routes/api.ts`, `server/routes/hooks.ts`, `server/ws.ts` → `client/hooks/use-companion.ts`, `ios:ios/WSFrame.swift` (`WaitingPayload`, all four fields `try?`) | additive; **the clear-key is the build-4 fix**, see below |
| `init` | frame | keeps the three legacy scalars (now derived) · `+waitingSessions: [{key,cwd,kind,since}]` | `server/ws.ts` → `client/hooks/use-companion.ts`, `ios:ios/WSFrame.swift` (`InitPayload.CodingKeys` is an explicit 9-key subset — unknown keys ignored) | additive, safe |
| `sessions` | frame | `+waitingSince`, `+waitingKind` per session | `server/wiring/events.ts` → `client/hooks/use-companion.ts`, `ios:ios/WSFrame.swift` → `CompanionSession.CodingKeys` (`Models.swift:102`) is an explicit 12-key subset | additive, safe (proven on build 4 by `taskId`) |
| `* /api/status` | endpoint | `...getWaiting()` → `...waitingSummary()` — same 3 keys plus `waitingSessions[]` | `routes/api.ts:296` (same raw `listSessions()` also rides `/api/feed`) · two shipped consumers that are inert here and both absent from the map: **`mac/Sources/claude-companion-menubar/App.swift:223-233`** (polls every 3 s, loose `JSONSerialization`, reads `clients`+`pending` only) and **`ios:ios/CompanionClient.swift:197-203`** `probeAuthorized` (from `SettingsView.swift:176`, reads the status code only, never the body) | additive |
| `getWaiting` / `setWaiting` / `clearWaiting` | export | **removed** from `state.ts` | `routes/api.ts`, `routes/hooks.ts`, `ws.ts` — all three rewritten in this change; zero external callers | breaking within the repo only |
| `spawnClaudeSession()` | export | **deleted** (zero callers: archmap fan-in + grep across `server/`, `client/`, the iOS sibling) | none | none |

**Build-4 compat — what the shipped iOS app does when two sessions wait**
- iOS **already stores waiting per session**: `AppState+SocketEvents.swift:38-42` writes `conversations[w.key].waiting`, falling back to `activeKey` only when `w.key` is empty. Today's clear frames are bare, so **any** session's tool call blanks whichever conversation is on screen — a real bug on build 4 that this server change fixes with no rebuild.
- After the server deploy: both waiting sessions keep their own badge (`StatusBar.swift:89,98` and `iPad/SessionsRailView.swift:176,183` read `activeConversation.waiting`, already per-session). On **reconnect** build 4 restores only the most-recent waiting session, because `InitPayload` reads the three legacy scalars and ignores `waitingSessions[]` — strictly no worse than today (today it restores one too). The next iOS build reads `waitingSessions[]`; filed against the ios repo, not this change.
- **Shipped iOS never reaches the ambiguity branch:** `AppState+Sessions.swift:48-49` refuses client-side to send without an explicit key, precisely so the server cannot paste into the frontmost app. The refuse path is reachable from `curl`, the PWA's auto target and any future client.
- **Refuse path broadcasts nothing.** On the ambiguous no-target inject the server sends no clear at all, so build 4 keeps a stale-but-true badge rather than blanking `activeKey`'s. That is the intended trade, not an oversight.
- **Benign build-4 side effect:** a keyed clear whose key matches no live conversation writes an orphan `ConversationSnapshot` stub (`conversations[k] ?? .init()`), never rendered (the UI iterates `sessions`) and never pruned. Harmless; the next iOS build should key off `sessions` instead.
- No iOS rebuild is required by this plan. Nothing is renamed or removed from any frame.

**Files — one owner each** (owner = builder on every row)
| file | change | lines now → after cap check |
|---|---|---|
| `server/lib/sessions.ts` | `Session.waitingSince` + `.waitingKind`; **sticky merge** in `recordSession` (`meta.waitingSince ?? prev?.waitingSince ?? 0`); `meaningfulChange` gains `prev.waitingSince !== next.waitingSince`; **carry `waitingSince`/`waitingKind` across the identity collapse** (**:245-261**, verified this session — the branch deletes the weaker `sid:`/`cwd:` entry and inherits nothing, so waiting set on a tty-less Stop hook, the Linux `?` case, vanishes on the next tty hook). **Scoped deliberately to the waiting pair:** every other standalone-set field re-derives itself, so a collapse costs at most one poll — `title` via the resolver `recordSession` re-triggers when it is empty, `agentStatus`/`waitingFor` via the 2 s dialog poll, `firstSeenAt` via `backfillStart` (which fires precisely because the winner is a new record), and `taskId` arrives on the very hook headers that caused the collapse. Waiting is the only field with **no** re-derivation path anywhere. A general carry-forward merge for the collapse branch is the right long-term shape — follow-up, not this change; NEW `setSessionWaiting`, `clearSessionWaiting`, `waitingSummary()`, `clearWaitingForTarget()` (the per-key list stays private — the test reads it off `waitingSummary()`) | 468 → ~530 ✓ |
| `server/state.ts` | delete the three exports + the three `let`s and their comment; keep `clients`/`broadcast`/`HOST_INFO`/`WsData` | 48 → ~25 ✓ |
| `server/routes/hooks.ts` | pre-tool-use (:215-218) clears `session.key` only, no-op when `session` is null; stop (:484) `setWaiting` → `setSessionWaiting(session.key, "turn-end")` **guarded on `session` being non-null** — `session` is only assigned when `cwd` is truthy (:441-444), so the bare shorthand would throw on an empty-cwd stop hook; the two `getWaiting().waitingKey` reads (:501, :514) → `session?.key ?? ""`; broadcast gains `since`/`kind` | 567 → ~572 ✓ (28 lines of headroom; the STATE.md relief valve — moving the two transcript readers to `lib/transcript.ts` — is **not** triggered) |
| `server/routes/api.ts` | inject: capture `const explicit = lookup ? target : null` **before** the frontmost fallback at :179-181, then (:208) `clearWaitingForTarget(explicit)`; broadcast the keyed clear **only when something was actually cleared** (today :209 broadcasts unconditionally) and log the refusal count; delivery at :211 keeps using the fallback `target`; `/api/status` (:299) → `...waitingSummary()`; drop the two `state` imports | 316 → ~336 ✓ |
| `server/ws.ts` | init (:49) → `...waitingSummary()`; WS `input` (:116-117) → `clearWaitingForTarget(target)` + keyed clear broadcast | 132 → ~146 ✓ |
| `server/wiring/orchestrator.ts` | ride-along: `.unref()` on the 30 s drain interval (:73), matching `sessions.ts:105-111` | 301 → ~304 ✓ |
| `server/lib/spawn-session.ts` | ride-along: delete `spawnClaudeSession()` (:338-340). **Grep trap:** `client/src/components/spawn-session.tsx:12` defines an unrelated same-named local `fetch` wrapper for `POST /api/spawn-session` — do not touch it | 340 → ~337 ✓ |
| `client/src/hooks/use-companion.ts` | state: 3 scalars → `waitingByKey: Record<string, {cwd,kind,since,message}>`; `waiting_input` add/remove by `msg.key`; **naming pun to watch:** the `waiting_input` case at :228-231 already reads a boolean `msg.waiting` off the same untyped `JSON.parse` — different frame, same identifier, which is why the init array is `waitingSessions` and not `waiting`; `init` seeds from `msg.waitingSessions[]` with the 3 scalars as fallback; `waitingForInput` becomes a **derived** rollup (status-bar keeps working unchanged); `effectiveTarget`'s waiting fallback = newest by `since`; NEW returned `targetWaiting` | 398 → ~425 ✓ |
| `client/src/app.tsx` | pass `waitingByKey` + `targetWaiting` to `TargetBar`, `targetWaiting` to `Composer` | 100 → ~100 ✓ |
| `client/src/components/target-bar.tsx` | `waitingMatches` → `!!targetWaiting`; NEW per-row waiting dot in the picker for every key in `waitingByKey` (the "which session is waiting" affordance) | 121 → ~142 ✓ |
| `client/src/components/composer.tsx` | placeholder keys off `targetWaiting`, not the host rollup | 170 → ~172 ✓ |
| `server/lib/dialog-watch.test.ts` | fixture only: its local `Session` literal gains `waitingSince: 0, waitingKind: ""` (required fields on `Session`; same mechanical edit Phase 8 made for `taskId`) — no assertion changes | 120 → 121 ✓ |
| `server/lib/sessions.test.ts` | APPEND (never a second file importing `sessions` — Bun's shared module cache rule), reusing the two-call discovered/bound fixture pattern from the `taskId` test at :89-114: waiting survives the identity collapse and fires an emit (record with no tty → set waiting → re-record with a tty that collapses it); two sessions waiting independently; sticky merge survives a header-less discovery re-record; `waitingSummary()` picks the newest and lists both; `clearWaitingForTarget(null)` clears one waiter and **refuses** two; removal/prune drops waiting with the record; a waiting change fires `onSessions` | 134 → ~200 ✓ |

**Fan-in paths to guard**
- `recordSession()` is reached from `lib/discover.ts`, `lib/rehydrate.ts` and 6 hook routes, and `cli.ts:185` **re-runs discovery on an interval** with `agentStatus`/`waitingFor` from the pid file and no waiting fields — without the sticky merge, every waiting badge would flicker off on the next discovery tick. This is the exact trap Phase 8 hit with `taskId`; a test asserts it.
- **The emit path is the setters, not `meaningfulChange`.** `setSessionWaiting`/`clearSessionWaiting` emit directly (the `setSessionStatus` pattern), so they bypass the gate. Adding `prev.waitingSince !== next.waitingSince` to `meaningfulChange` (`sessions.ts:255-268`) is shape-completeness only and is **inert today** — no caller ever puts the field in `meta`, so `??` always falls through to `prev`. Unlike `taskId`/`tmuxPane` in Phase 8 it is not load-bearing; a builder must not treat it as the fix. `waitingKind` needs no entry at all.
- Those direct emits re-run `reconcileDispatch` over every session (one `wiring/events.ts:102-104` callback does the frame AND the reconcile). That holds: Phase 8's resolver is idempotent and side-effect free by design, and the 2 s dialog poll's `setSessionStatus` already drives the same path at a higher rate.
- `listSessions()` is spread raw into the `sessions` frame, the `init` frame, `/api/status` and `/api/feed` — no whitelist anywhere, so the two new fields reach all four. Intended, and additive-safe on build 4.
- `clearWaitingForTarget()` is reached from `routes/api.ts#POST /api/inject` and `ws.ts` `input`. Must be idempotent (clearing a non-waiting session is a no-op with no emit) — the phone can send both paths for one reply. **The two paths are not symmetric today:** `ws.ts` leaves `target` null on a keyless request, `api.ts` resolves a most-recently-active fallback first. Passing `api.ts`'s post-fallback `target` would defeat the refuse rule on the one path that can actually reach it.
- `resolveSession()` (`api.ts`, `ws.ts`, `routes/dialogs.ts`) is unchanged but now also decides which session gets cleared; a `cwd`-only lookup that matches two sessions returns the first — that is pre-existing and is why the no-target path refuses instead of guessing.

**Analyst findings** (6 of 6 contracts reconciled; verified against source 2026-09-10, not the map alone)
- **`init` frame — additive, confirmed.** Producer `ws.ts:47-58` spreads exactly the 3 scalars. PWA `use-companion.ts:262-270` reads only those 3 off an untyped `JSON.parse`. iOS `WSFrame.swift:127-156` `InitPayload.CodingKeys` = 9 keys, no array, all 3 scalars `try?`+`??`; `CompanionSocket.swift:279-302` builds ONE `WaitingState`, `AppState+SocketEvents.swift:38-49` marks one conversation → build 4 restores the newest waiter only on reconnect, as stated. No other init-shaped decoder in the ios repo. **Design change it caused:** the init array is named `waitingSessions`, not `waiting`, because the `waiting_input` case in the same untyped switch already reads a boolean `msg.waiting`.
- **`spawnClaudeSession()` — delete confirmed.** Zero callers: only the definition plus the PWA's unrelated same-named local fetch wrapper.
- **Baseline re-measured independently:** 82 pass / 0 fail / 312 expects / 11 files, and `sessions.test.ts` is the only test importing `sessions` — the correct append target under the Bun module-cache rule.
- **`waiting_input` — additive, and the clear-key is confirmed as the build-4 fix.** Producers verified at the plan's exact lines; APNs `userInfo` (hooks.ts:514) is push payload, not the frame. `WaitingPayload` (WSFrame.swift:285-298) has all four fields `try?` with fallbacks, so `since`/`kind` are ignored. `AppState+SocketEvents.swift:38-42` confirmed verbatim: today's bare clear falls back to `activeKey` and blanks the on-screen conversation. Sibling targets clear — `CompanionLiveActivity` binds approval attributes, the notification extension is scoped to the `approval` category (Info.plist:27-28). **Caused three plan edits:** the PWA's inert-until-rebuilt clear path (Rollout 2), the orphan-snapshot and refuse-path notes (Build-4 compat), and the mandatory framing of the regression net (Verify 1).
- **`sessions` frame — additive, build 4 safe.** Consumers are exactly the map's two; `CompanionSession.CodingKeys` (Models.swift:102-104) omits `taskId` as well. Sticky merge verified sound: no call site puts the new fields in `meta`. **Caused three plan edits:** the stop-handler null guard (`session` is only assigned when `cwd` is truthy), the rewritten fan-in guard (`meaningfulChange` is inert here, unlike Phase 8), and the per-file test baseline.
- **Found while checking that report, unnamed by any analyst:** `recordSession`'s identity-collapse branch (:245-261) deletes the weaker `sid:`/`cwd:` entry and inherits nothing from it, so waiting set on a tty-less Stop hook (the Linux `?` case) would vanish on the next tty hook. Now a Files row and a test case.
- **`state.ts` export removals — exactly three files, no external callers.** `state.ts` 48 → 25 as planned. **Caused the biggest design change in this plan** (the explicit-vs-fallback inject target above) and confirmed the collapse gap independently. Nothing on the Linux host reaches the companion API: weft and the Telegram bot were grepped over SSH, zero references.
- **`* /api/status` — additive.** Both other consumers read past the change: the menubar takes `clients`+`pending`, the iOS settings probe takes only the status code. The PWA is WS-only and never calls REST inject or status.
- **No test anywhere touches `getWaiting`/`setWaiting`/`clearWaiting` or any route.** Coverage for this change is 100% the new `sessions.test.ts` block plus Verify 3-5. That is why those steps are marked mandatory.

**Risks**
- kb offline — no external gotchas checked (`~/.claude/.kb_env` on this Mac has `KB_TOKEN`/`KB_TENANT=tls` only, no `KB_DEV_TOKEN`; the `tls` token returns `unauthorized`). Externals in the blast radius are `react@19.2.5` (2 modules) and `lucide-react@1.8.0` (1) — no version move in this change.
- A clear that races its own set (inject lands the same tick as the Stop hook) can leave a session marked waiting. Bounded: the next pre-tool-use clears it. Do **not** add a timestamp guard — it would reintroduce a derived frame of reference.
- The PWA's `waitingMessage` hint is already dead code (the server deliberately sends no `message`); keeping `message` per key preserves it against older servers rather than expanding it.
- `client/dist` is gitignored and built per host, so a host that pulls without `bun run build` serves the old PWA. Harmless — the old bundle reads the legacy scalars the `init` frame still carries — but the per-session UI silently won't appear. Named in the rollout.
- Map blind spot: the `waiting_input`/`init` frame **field** shapes are not in archmap's contract tables (only frame names and their consumers), so a renamed field would not be caught by lint. Verified by hand against the iOS decoders this session; the standing `hooks/**` blind spot filed under PRJ-LGDV still applies. Two more confirmed this session. (a) **`archmap.json` has targets for `server` and `client/src` only**, so the Mac menubar app (`mac/Sources/**`, a shipped `/api/status` consumer) shows as caller `—`. (b) **The bun-server adapter misses calls in spread position** — `architecture.md:196` lists three callers for `getWaiting()` and omits `ws.ts`, while `clearWaiting()` at :180 does list it; the only difference is that `ws.ts:49` calls it as `...getWaiting()` inside an object literal and `:116` calls `clearWaiting()` as a statement. **This bites this change directly:** `waitingSummary()` is spread at both new call sites, so its fan-in row will under-report the same way. File both against PRJ-LGDV at Close with the `hooks/**` item.

**Rollout order**
1. Merge, then deploy the **server** to both hosts: Mac restart; Linux host `systemctl --user restart claude-companion`. This alone fixes cross-session clobber for TestFlight build 4 and for the current PWA's clear path.
2. `bun run build` (client) on both hosts in the same window — **this step, not step 1, delivers the PWA half.** The current bundle never reads `key`/`cwd` on a clear (`use-companion.ts:225-231` just flips the host boolean), so keyed clears are *inert* for it until the rewrite ships: unimproved, not broken. New bundle against an old server degrades to today's behaviour (a keyless clear clears all).
3. iOS: nothing to ship. File the `init.waitingSessions[]` reader against the ios repo for the next TestFlight build.

**Verify**
1. `cd server && bun test` — baseline **82 pass / 0 fail / 312 expects across 11 files**; `bun test lib/sessions.test.ts` alone is **9 / 0 / 35** (both measured 2026-09-10). New cases are the `sessions.test.ts` block above. **Mandatory, not optional:** no test anywhere asserts the `waiting_input` wire shape, so that block plus Verify 3-5 are the entire regression net for this change.
2. `bunx tsc --noEmit -p tsconfig.server.json` (the pre-existing `keyboard-inject.ts:385` error stays) + `bun run tools/archmap/cli.ts . --lint` clean, and the map shows `state.ts` with 4 exports and no `state:` column.
3. Simulated hooks against a test port: POST `/hooks/stop` for session A, then `/hooks/pre-tool-use` for session B → `GET /api/status` still lists A in `waitingSessions[]`. Then `/hooks/pre-tool-use` for A → `waitingSessions[]` empty. Repeat with `POST /api/inject` for B while A waits → A survives; with no `key` and two waiters → neither clears and the log names the refusal.
4. **REST inject with no key while two sessions wait** (the asymmetric path, reachable only over HTTP): `curl -X POST /api/inject -d '{"text":"hi"}'` → the text is delivered to the most-recently-active session, **neither** badge clears, and the refusal is logged. This is the one case the ws.ts path cannot exercise.
5. **After rollout step 1** (needs the new server live; pre-merge evidence is the same check on an isolated port) — WS check on prod :4245: connect a second client mid-flight and confirm the `init` frame carries both waiters in `waitingSessions[]` and the newest in the legacy scalars.
6. **Manual pass by Jeremie on the running build — per finding, what he should see:**
   - Two terminals, both finish a turn: the PWA picker shows a waiting dot on **both** rows, not one.
   - Type into terminal A directly: only A's dot clears; B stays lit.
   - Send a reply from the phone to B: B's dot clears, A stays lit, and the composer's "Reply…" placeholder tracks the **pinned** session, not the host.
   - On the iPhone (build 4, no rebuild): open A's conversation, then let B run a tool — A's "waiting for input" badge must **stay** (this is the bug the clear-key fixes; today it blanks).
   - Kill terminal B while it is waiting: it leaves the picker and no phantom waiting target remains.
   - Force-quit and reopen the iOS app while two sessions wait: at least the most recent comes back marked waiting, and nothing shows waiting that isn't.
   - Background the phone through a Stop hook and confirm the push still arrives with the right project name in the title.

**Out of scope:** per-session `activity` (`lib/activity.ts` host singleton — Phase 10) · approvals/questions/dialogs feeding `waitingKind` · any iOS app change, incl. the `init.waitingSessions[]` reader and the decode-tolerance test (ios repo) · persisting waiting across a server restart · `lib/discover.ts` / `rehydrate.ts` learning to seed waiting · touching `agentStatus`/`waitingFor` or the dialog watcher · multi-host waiting aggregation (each companion stays independent).

### Change Plan — phase8-worker-identity (2026-09-09) — ✅ shipped #20 (65e52a4), hooks in claude-config 87845bf, both hosts 2026-09-09
**Shipped notes:** drift CLEAN; adversarial review → 1 fix (reconcile chain now logs failures), 7 rejections with evidence on the PR. One private module-level state not in the Contracts table: `let reconcileChain` in wiring/orchestrator.ts serializes async reconcile passes (fixes a double-prompt race). Real 2-worker same-cwd e2e on the Linux host prod: each `claude` child carried its own `COMPANION_TASK_ID`, both replies landed under the right task, killing one worker left the sibling registered. Mac spawn path verified by the buildInner unit test + AppleScript escaping only touching `\\` and `"` — Jeremie's manual pass on the Mac is the remaining verify step.
**Request:** PRJ-OR1T Phase 8 — per-worker task identity in hook headers, so N orchestrator workers sharing one cwd never cross-bind or cross-close each other's tasks.
**Done when:**
- Two workers dispatched into the SAME cwd each get their own prompt and close their own task (thread shows two replies under the right task ids).
- A hook with no identity behaves exactly as today when its cwd holds one candidate; when it holds more than one, nothing binds or closes on a guess.
- Both hosts run the new server AND the new hook scripts, and the repo's vendored `hooks/` matches them, so the next `bun cli.ts init` can't revert it.

**Target shape & drift**
- Reference = Temporal's dispatch API (the leader for "which worker produced this callback"): `RespondActivityTaskCompleted(taskToken)` — the server issues an opaque token at dispatch and the worker echoes it on every callback; the task queue is routing only and never correlates a completion. GitHub Actions is the same shape (`GITHUB_RUN_ID` in the runner's env, echoed back). Mapping: their `taskToken` → our `COMPANION_TASK_ID` env → `X-Companion-Task-Id`; their worker `identity` → our `tasks.tmux_session`; their task queue → our `cwd` (chooses WHERE to spawn, never WHICH task an event belongs to).
- Reference for this intent: identity is a property issued at dispatch, never re-derived from ambient context (`cwd`, "oldest", "latest") — the frame-of-reference rule, since a derived identity turns one worker's turn-end into another worker's state change. One module owns the correlation policy and it is pure + injected, so it is testable without the wiring singletons. Correlation degrades in explicit tiers with an ambiguity gate. Hook transport stays additive both ways. Host-wide singletons are per-session state.
- Deviations today: `matchUnboundTaskByCwd` / `findRunningTaskByCwd` correlate by cwd (STATE.md:286) · `state.ts` keeps ONE `waitingCwd`/`waitingKey` for the whole host · `/hooks/session-end` falls back to `removeSessionByCwd` (wholesale, drops a live sibling) · the 7 hook scripts hand-roll the same `-H` block, in TWO drifted copies · `wiring/orchestrator.ts` has import-time side effects and zero test coverage.
- This change moves toward: identity at dispatch, a pure injected resolver, the pane-scoped session-end fallback, one header emitter, and the vendored-hooks reconcile. · Leaves for follow-up: per-session waiting state; `spawnClaudeSession()` (`spawn-session.ts:303-305`) has zero callers and should be deleted; an `.unref()` on `wiring/orchestrator.ts:73`.

**State decisions**
- Worker task identity: issued by `wiring/orchestrator.ts#executeDispatch` (it already holds `task.taskId` before spawn), carried as `COMPANION_TASK_ID` in the worker's tmux environment, mutated nowhere. Persistence: **none new** — `orchestrator_tasks.task_id` already is the identity. NO schema change.
- Session-side copy: `Session.taskId`, owned by `lib/sessions.ts`, written only via `metaFromHeaders` (sticky merge), announced on the existing `sessions` frame.
- Correlation policy: **pure module `lib/worker-identity.ts`**, not the wiring. `createWorkerIdentityResolver(deps)` takes the 6 matchers, `tmuxSessionForPane` and `now()` as injected deps (the `worker-tail.ts` `WorkerTailDeps` pattern). `wiring/orchestrator.ts` constructs the one wired instance and re-exports `resolveWorkerTask`; `routes/hooks.ts` and `reconcileDispatch` both call that. Tests import the lib with fakes and never touch the wiring's import-time `setInterval`/`resumeAll`/`drain`.
- Tiers, for both `"bind"` and `"close"`:
  1. `taskId` → exact row, must still be in the expected status (`dispatched`+unbound to bind, `running` to close). **Already-resolved → null is load-bearing**: `reconcileDispatch` re-runs on every session mutation, so a resolved task must never re-match.
  2. else `tmuxPane` → `tmux display-message -p -t <pane> '#S'` → match `tasks.tmux_session`. **Only when the cwd is ambiguous** (≥2 candidates), so the common path pays no subprocess.
  3. else exactly one candidate in that cwd → today's behaviour, unchanged.
  4. else refuse. Bind logs and waits for the next emission; after 90 s it degrades to tier-3 FIFO with a warning so a dispatch can never wedge (clock anchor verified: `setTaskSpawn` and `bindTaskSession` both bump `updated_at`). **Close never degrades** — a wrong close posts a reply under the wrong task and frees the wrong WIP slot.
- Hook-script sync rule (TWO copies, not one): repo `hooks/` is the **install source** (`scripts/install.ts:28-30,134-146` writes it to `~/.claude/hooks/` and `~/.codex/hooks/` on every `bun cli.ts init`); claude-config `~/.claude/hooks/` is the **deploy target**. Both edited in the same PR, repo copy reconciled to live FIRST.
- `companion_headers()` emits the 6 common headers only and must NOT hardcode the agent: `hooks/companion-codex-hook.sh:34,38` adds `X-Companion-Agent: codex` and `X-Companion-Cwd` on top. Codex is never a dispatched worker (`executeDispatch` hardcodes `agent:"claude"`), so its task id is always empty and adopting the helper there is optional.

**Contracts touched** (from architecture.md)
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `X-Companion-Task-Id` | hook header | NEW on all 7 `POST /hooks/*` | readers: `lib/sessions.ts#metaFromHeaders` · senders: 7 scripts × 2 copies | additive; absent → tier 2/3 |
| `X-Companion-Tmux-Pane` | hook header | now also sent by `companion-session-end.sh` (tty only today) | `routes/hooks.ts#POST /hooks/session-end` | additive |
| `sessions` | frame | +field `taskId` (`""` when not a worker) | `client/hooks/use-companion.ts` (type-asserts, local iface at :26-36 needs no edit), `ios:ios/WSFrame.swift` → `CompanionSession` CodingKeys (`Models.swift:102`) is an explicit 12-key subset, unknown keys ignored. Same raw `listSessions()` shape also rides the `init` frame (`ws.ts:47-56`) and `GET /api/status` + `/api/feed` (`routes/api.ts:296-315`) — no whitelist anywhere | additive, safe for TestFlight build 4 |
| `spawnCompanionSession()` | export | +optional `env?: Record<string,string>` | `routes/api.ts:280` (passes none, stays identity-less by design), `wiring/orchestrator.ts:172` (the edit site) | optional param |
| `matchUnboundTaskByCwd` / `findRunningTaskByCwd` | export | kept as tier 3; joined by `…ById`, `…ByTmuxSession`, `count…InCwd` | `wiring/orchestrator.ts:143`, `routes/hooks.ts:453` | additive |
| `orchestrator_task` frame · `orchestrator_tasks` table | frame / db | unchanged | ios | no change |

**Files — one owner each** (owner = builder on every row; the repo column decides which deploy carries it)
| file | repo | change | lines now → after cap check |
|---|---|---|---|
| `hooks/_lib.sh` + `hooks/companion-*.sh` (7) | **claude-companion (vendored)** | **Step 0, own commit: reconcile live → repo BEFORE adding anything.** All 8 have drifted — `_lib.sh` by 32 lines (missing `companion_find_agent_pid` AND the Linux `?` tty case), the 6 event scripts by 3-5 lines each, `companion-session-end.sh` alone identical. Then mirror the claude-config edits byte-identical | 8 files ✓ |
| `hooks/_lib.sh` | claude-config | NEW `companion_headers()` emitting the 6 `-H` args so the next header is a one-file edit | 47 → ~65 ✓ |
| `hooks/companion-{stop,session-start,user-prompt,post-tool-use,permission,approval}.sh` | claude-config | swap the hand-rolled block for `companion_headers()`; gains `X-Companion-Task-Id: ${COMPANION_TASK_ID:-}` | 6 files, −4/+2 each ✓ |
| `hooks/companion-session-end.sh` | claude-config | same helper — gains pane + task id (it sends only tty today) | ~25 → ~25 ✓ |
| `server/lib/orchestrator-chat.ts` | claude-companion | NEW: `matchUnboundTaskById`, `findRunningTaskById`, `matchUnboundTaskByTmuxSession`, `findRunningTaskByTmuxSession`, `countUnboundTasksInCwd`, `countRunningTasksInCwd`; both `ByCwd` fns untouched | 409 → ~460 ✓ |
| `server/lib/worker-identity.ts` | claude-companion | NEW: `createWorkerIdentityResolver(deps)` → `resolve(kind, {taskId, tmuxPane, cwd})`, the 4 tiers + the 90 s degrade. Pure, all seams injected — no sqlite import, no wiring import | 0 → ~90 ✓ |
| `server/lib/tmux-pane.ts` | claude-companion | NEW: `tmuxSessionForPane(pane)` — `tmux display-message -p -t <pane> '#S'`, 1 s timeout, null on any failure | 29 → ~55 ✓ |
| `server/lib/spawn-session.ts` | claude-companion | `spawnCompanionSession({ env })`; one `buildInner(cwd, agent, env)` replacing the duplicated inline builds at :126 (Mac) and :196 (Linux). **Form is load-bearing: `export COMPANION_TASK_ID=<id>; cd '<cwd>' && <agentCmd>` — export FIRST, joined with `;`.** A `VAR=val cd … && claude` prefix scopes the assignment to `cd` in POSIX sh and never reaches claude or its hook children. Must also precede the kimi `source kimi.env` case. Validate key AND value `^[A-Za-z0-9_-]+$`, plus assert `task.taskId` satisfies it (it is now on a shell-out path) | 305 → ~325 ✓ |
| `server/lib/sessions.ts` | claude-companion | `Session.taskId` + sticky merge (`meta.taskId \|\| prev?.taskId \|\| ""`) + `metaFromHeaders` reads `x-companion-task-id`; NEW `removeSessionByTmuxPane(pane)` mirroring `removeSessionByTty` (:390-401); **`meaningfulChange` (:255-268) gains `prev.taskId !== next.taskId` AND `prev.tmuxPane !== next.tmuxPane`** — it enumerates fields today and omits both | 434 → ~460 ✓ |
| `server/wiring/orchestrator.ts` | claude-companion | `executeDispatch` (:172) passes `env: { COMPANION_TASK_ID: task.taskId }`; constructs + re-exports the wired `resolveWorkerTask`; `reconcileDispatch` (:143) swaps `matchUnboundTaskByCwd` for it | 244 → ~265 ✓ |
| `server/routes/hooks.ts` | claude-companion | stop (:453): `findRunningTaskByCwd(cwd)` → `await resolveWorkerTask("close", …)` off `metaFromHeaders`; session-end (handler :533-551): insert a pane branch BETWEEN the tty branch (:540) and the cwd-wholesale fallback (:543) | 554 → ~570 ✓ (STATE.md:204 relief valve NOT needed) |
| `server/lib/orchestrator-chat.test.ts` | claude-companion | APPEND the 6 new matcher cases here — never a new file that imports `orchestrator-chat`, which would take this file's already-initialized sqlite binding from Bun's shared module cache (STATE.md:285, reproduced live) | 241 → ~300 ✓ |
| `server/lib/worker-identity.test.ts` | claude-companion | NEW: tiers 1-4, the ambiguity gate, already-resolved→null, and the 90 s degrade — all against fakes, zero sqlite | 0 → ~130 ✓ |
| `server/lib/spawn-session.test.ts` | claude-companion | NEW: `buildInner` emits `export COMPANION_TASK_ID=abc123;` BEFORE `cd`, on both paths; a charset-violating value is rejected (injection fixture) | 0 → ~60 ✓ |
| `server/lib/sessions.test.ts` | claude-companion | taskId sticky across a header-less `recordSession` AND fires an `onSessions` emit; two sessions same cwd different panes → `removeSessionByTmuxPane(paneA)` leaves paneB alive (the only coverage of that narrowing — no route harness exists for `/hooks/session-end`) | 85 → ~115 ✓ |

**Fan-in paths to guard**
- **The emit gate is on the bind path, not just the UI.** `wiring/events.ts:102-104` broadcasts the frame AND calls `reconcileDispatch(sessions)` in ONE `onSessions` callback, and `emit()` only fires when `meaningfulChange` is true. A worker that registers via discovery first and gains its identity from a later hook changes no enumerated field, so today it would update the map, never emit, never re-reconcile — tiers 1 and 2 would silently no-op on the discovery-first ordering (STATE.md:301, the common one) and every bind would fall to the 90 s degrade.
- `reconcileDispatch` re-runs far more often than "on registration": `onSessions` fires from `recordSession` (6 hook routes + `discover.ts:238,250,262` + `rehydrate.ts:69`), `setSessionStatus` (:292), `setSessionTitle` (:301), `backfillStart` (:324), the 60 s prune timer (:106) and all three `removeSessionBy*` (:377,383,399). So the resolver must be idempotent and side-effect free (returns a task or null, never binds or closes), and tier 2's subprocess must be gated on ambiguity BEFORE the `tmux display-message` call — otherwise a title resolve or a prune tick shells out once per session.
- The stop hook's null path skips `setTaskStatus`, `emitTask`, the thread reply AND `workerQueue.drain()` (`routes/hooks.ts:452-462`). Tier-4 refusal therefore holds a WIP slot with no automatic recovery except worker-tail's independent pane-vanish poll (`wiring/orchestrator.ts:81-95`). That is the accepted trade against a wrong close; it needs its own test.
- `recordSession()` is reached from discovery and rehydrate, which never pass `taskId` — the sticky merge is the guard and a test asserts it.
- `spawnCompanionSession()` is also called by `routes/api.ts:280` (phone "new session"), which passes no env by design → tier 3.

**Analyst findings** (5 contracts, verified against source 2026-09-09, not the map alone)
- **task-id header:** no reader exists anywhere today (`grep -rni` across this repo, `~/.claude/hooks/`, and the iOS sibling targets) — the header, the field and the reader are all still to be built. Server-first rollout is safe.
- **`sessions` frame:** found the `meaningfulChange` emit gate — the one finding that changed the design (above). Producer spreads `listSessions()` raw, so the field also reaches the `init` frame and 2 REST routes. iOS `claude_companionTests.swift` is empty boilerplate: no decode-tolerance test exists anywhere.
- **tmux-pane / session-end:** found the vendored `hooks/` blind spot and its drift. Pane format holds end to end (`TMUX_PANE` is `%N`; `discover.ts:154` extracts the same shape). Removal by pane has no task/WIP side effect. `~/.codex/config.toml` wires no session-end for Codex — not a consumer.
- **spawn env:** confirmed the quoting chain on both paths and produced the export-first correctness requirement above. `-e` is available (tmux 3.6a Mac / 3.4 Linux host) but embed-in-command still wins on the session-env-leak argument. Pane readiness gates key off rendered text, so a silent `export …;` cannot fool them.
- **resolver:** confirmed both `ByCwd` call sites, the import-boundary (routes may import wiring), the 90 s clock anchor, and that all three spawn paths still return `sessionName`. Found the fixture gap that moved the resolver into `lib/` with a DI seam: `wiring/orchestrator.ts:73` is a bare `setInterval` with no `.unref()` (unlike `sessions.ts:105-111`), plus `resumeAll` + `drain` at import, with zero test coverage today.

**Risks**
- **Pre-existing latent bug this reconcile fixes:** `bun cli.ts init` on a fresh or reinstalled host today reverts the live hooks to their April versions — dropping `companion_find_agent_pid` (empty `X-Companion-Pid` → the server's opportunistic prune kills the session entry when the hook exits) and the Linux `?` tty case (Linux host gets no tty at all). Not caused by Phase 8; Phase 8 is the first change that must touch these files, so it carries the fix.
- kb offline — no external gotchas checked (`~/.claude/.kb_env` has no `dev` tenant token from this Mac). Independently, every touched module's `externals` is empty: no third-party package is in this blast radius.
- Env is readable via `ps`/`/proc` by the same user. `COMPANION_TASK_ID` is an 8-char opaque id, no secret — never widen this channel to prompts or tokens.
- A human running `claude` a second time inside a worker's tmux session inherits `COMPANION_TASK_ID` → tier 1's status check means a done/error task never re-matches; it falls to tier 3.
- Tier-4 refusal holds a WIP slot until cancel or pane death. It only triggers on a host whose hook scripts are stale; rollout closes the window and the log line names the fix.
- Map blind spot is on the SENDER side only: the hook scripts exist in two places — claude-config (deployed) and this repo's vendored `hooks/` (install source) — and archmap sees neither, since `archmap.json` has targets for `server` and `client/src` only. That is how 8 vendored scripts drifted unnoticed. File a `hooks/**` target or an explicit note against PRJ-LGDV at Close.

**Rollout order** (server first — the header is inert until a server reads it)
1. Merge + deploy the server to BOTH hosts: Mac restart; Linux host `systemctl --user restart claude-companion` (user unit, confirmed). Tiers 2-4 go live with no hook change — that alone stops cross-binding for tmux workers.
2. claude-config: commit `_lib.sh` + the 7 scripts, push, `git pull` on the Linux host. No restart — hooks are re-read per invocation. The claude-companion PR carries the byte-identical vendored copy in the same window, or the next `init` reverts it.
3. Only then run the 2-worker same-cwd test. The reverse order is harmless (an old server ignores the extra header) but proves nothing.

**Verify**
1. `bun test` from `server/` — baseline before the change is **55 pass / 0 fail / 222 expects across 9 files** (measured 2026-09-09; the 50/51 figures in the older split-* plans are stale). New cases: the 6 matchers, the 4 tiers + ambiguity gate + already-resolved→null + 90 s degrade, `buildInner`'s export-first form + injection rejection, taskId stickiness + emit, pane-scoped removal.
2. `bunx tsc --noEmit -p tsconfig.server.json` clean (the pre-existing `keyboard-inject.ts:385` error stays, STATE.md:299) + `bun run tools/archmap/cli.ts . --lint` clean.
3. `diff -r <repo>/hooks ~/.claude/hooks` → differs only by `companion-codex-hook.sh` (installs to `~/.codex/hooks/`), proving install source and deploy target agree.
4. Simulated-hook test: POST `/hooks/stop` twice for one cwd holding two `running` tasks, once per `X-Companion-Task-Id` → each closes its own task. Repeat with no header → neither closes, the log names the ambiguity, and the WIP count stays held (the tier-4 null path, the one failure mode with no automatic recovery).
5. Real 2-worker e2e on prod :4245 (a dispatch e2e cannot run on a test port, STATE.md:298): dispatch two tasks into the same cwd from the phone.
6. Manual pass by Jeremie on the running build — per finding, what he should see:
   - Thread: two distinct worker replies, each under its own task id; no reply under the wrong task.
   - Each tmux pane got its OWN prompt (`tmux attach -t cc-claude-companion`, then `-2`).
   - Tasks panel: both go dispatched → running → done; the WIP count returns to 0.
   - Companion log: tier-1 resolution on both stop hooks, no `ambiguous turn-end` line.
   - Quit one worker while the other runs: the picker keeps the survivor (session-end no longer removes both).
   - A worker that registers via ps-discovery before its hook fires still binds within a second or two — no 90 s stall (this is the `meaningfulChange` fix; it is invisible in tests that record with distinct ttys).
   - Spawn a normal session from the phone in a cwd with no live task: unchanged behaviour, no new log noise.

**Out of scope:** iOS decode-tolerance test (`claude_companionTests.swift` is empty boilerplate — file against the ios repo) · per-session waiting state in `state.ts` (host-wide singleton) · deleting the zero-caller `spawnClaudeSession()` · `.unref()` on `wiring/orchestrator.ts:73` · any `orchestrator_tasks` schema change · iOS app changes (the frame is additive, no rebuild needed) · Codex/kimi worker dispatch · replacing cwd as the dispatch routing hint.

### Change Plan — split-activity (2026-09-07) — ✅ shipped (PR #13, 3 moves + transcript.test.ts; long-answer regression PASS on every commit)
**Request:** Split `server/lib/activity.ts` (681 lines: 200-cap event feed, live activity pill, 1.5 s transcript poll, token accounting, assistant-text streaming, the turn-end retry that catches late-flushed closing blocks, and the feed/activity/feed-reset listener sets) into modules under the 600 cap. Every contract unchanged — same export names/signatures for `routes/hooks.ts`, `routes/api.ts`, `wiring/events.ts`, `lib/codex-feed.ts`, `ws.ts`; same `event` / `activity` / `feed_pruned` frames; same feed shapes; same turn-end retry behaviour. Mechanical move, no redesign.
**Done when:**
- archmap shows **no ⚠ under server** (`lib/activity.ts` was the last one); every new module < 600.
- `bun test` 51/51 green; route/WS/stderr smoke diff vs the pre-split baseline is empty.
- Long-answer regression check green: a streamed turn whose closing block flushes *after* Stop still reaches the feed as `assistant_text`.

**State decisions**
- `feed` (200-cap `FeedEvent[]`) + `feedListeners` + `feedResetListeners`: live in **`lib/feed.ts`**. Mutated only by `appendFeedEvent()` (id-dedupe + FEED_CAP splice) and the moved prune block, now `pruneFeedForSession(meta): void` (private to feed.ts, called by `forgetSession`). Announced by `event` (onFeed) / `feed_pruned` (onFeedReset) via `wiring/events.ts`. Persistence: none (in-memory, unchanged).
- `activity` pill + `activityListeners` + `pollTimer`: stay in **`lib/activity.ts`**. Mutated only by private `setActivity()` — called by the 4 recorders, the 1.5 s heartbeat and `forgetSession`. Announced by `activity`. Persistence: none.
- `states` Map (per-transcript `PathState`) + `keyFor` + `getState` (incl. weak-key migration) + `identityFor`: move to **`lib/transcript.ts`** — the state is keyed by transcript path and the delta reader is its main mutator (`lastTokens`, `seenAssistantText`, `streamedThisTurn`). Recorders in activity.ts keep mutating `turnStartedAt` / `toolStarts` / turn resets through the record they get from `getState()`. Two new internal exports, no external consumer: `activeStates()` (poll iteration) and `forgetStates(meta)` (drop on session end). Persistence: none.
- Pure formatters (`summarize`, `verbFor`, `isShellTool`, `extractToolResult`, `stripAnsi`, `clampLong`) move to **`lib/tool-format.ts`** — zero state, only import is `isQuestionTool` from `questions.ts` (which imports nothing → no cycle).
- **No barrel re-export from `activity.ts`.** A façade would be a back-compat shim (global rule). The 5 importers get their import lines rewritten to the new owner; export names and signatures are byte-identical. Archmap fan-in owners change (`summarize()` → `lib/tool-format.ts`, `getFeed()` → `lib/feed.ts`) — expected map churn, not a contract change.

**Contracts touched** (from architecture.md) — no shape changes anywhere
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `event` `activity` `feed_pruned` | frame | none — still emitted by `wiring/events.ts`; only the module its `onFeed`/`onFeedReset`/`onActivity` import resolves to changes | client/hooks/use-companion.ts, ios/WSFrame.swift (`event`,`activity`) | identical |
| `* /api/feed`, `* /ws` init | endpoint/frame | none — `getFeed()`/`getActivity()` keep shape (`getFeed` still returns a copy) | routes/api.ts, ws.ts | identical |
| `summarize()` | export | file moves to `lib/tool-format.ts` | lib/codex-feed.ts, wiring/events.ts, routes/hooks.ts#POST /hooks/pre-tool-use, #POST /hooks/permission-request | same signature |
| `getFeed()` `appendFeedEvent()` `onFeed()` `onFeedReset()` + types `FeedEvent` `EventKind` `Verdict` | export | file moves to `lib/feed.ts` | routes/api.ts#* /api/feed, ws.ts, lib/codex-feed.ts, wiring/events.ts, routes/hooks.ts (`Verdict`) | same signatures |
| `getActivity()` `onActivity()` `recordToolStart/End()` `recordUserPrompt()` `recordTurnEnd()` `forgetSession()` + type `Activity` | export | stay in `lib/activity.ts` | routes/api.ts, routes/hooks.ts, ws.ts, wiring/events.ts | unchanged |
| iOS TestFlight build + React client | — | zero code change | — | untouched |

**Files — one owner each** (all builder; sequenced, never two open at once)
| file | change | lines now → after cap check |
|---|---|---|
| `server/lib/tool-format.ts` | NEW, pure moves: `summarize`, `verbFor`, `isShellTool`, `extractToolResult`, `stripAnsi` + `ANSI_PATTERN`, `clampLong` (shared by transcript.ts and activity.ts) | 0 → ~130 ✓ |
| `server/lib/feed.ts` | NEW: `EventKind`/`Verdict`/`FeedEvent` types, `feed`, `FEED_CAP`, `emit`→`appendFeedEvent`, `getFeed`, `onFeed`, `onFeedReset`, `pruneFeedForSession` | 0 → ~100 ✓ |
| `server/lib/transcript.ts` | NEW: `SessionMeta`, `PathState`, `states`, `keyFor`, `getState`, `identityFor`, `activeStates`, `forgetStates`, `readTranscriptDelta` (**keeps `: number` return**), `hashText` | 0 → ~175 ✓ |
| `server/lib/activity.ts` | keeps: `Activity`, pill + `setActivity`/`getActivity`/`onActivity`, `POLL_MS`/`startPoll`/`stopPollIfIdle`, `toolKey`, `activityMatches`, `recordToolStart/End`, `recordUserPrompt`, `recordTurnEnd` (retry verbatim), `forgetSession` | 681 → ~315 ✓ |
| `server/routes/hooks.ts` | import line only: `Verdict`←feed, `summarize`←tool-format, recorders+`forgetSession`←activity | 555 → 557 ✓ |
| `server/routes/api.ts` | import line only: `getFeed`←feed | 316 → 317 ✓ |
| `server/wiring/events.ts` | import line only: `onFeed`/`onFeedReset`/`FeedEvent`←feed, `summarize`←tool-format, `onActivity`←activity | 108 → 110 ✓ |
| `server/lib/codex-feed.ts` | import line only: `appendFeedEvent`/`FeedEvent`←feed, `summarize`←tool-format (no longer imports activity at all) | 354 → 355 ✓ |
| `server/ws.ts` | import line only: `getFeed`←feed, `getActivity`←activity | 132 → 133 ✓ |
| `server/lib/transcript.test.ts` | NEW, last commit, own step: delta returns emitted-count, dedupe by `hashText`, `silent` primes without emitting, token high-water | 0 → ~90 ✓ |

**Move order** (server boots + `bun test` + smoke diff after every step; one commit per step)
1. `lib/tool-format.ts` — pure leaf, no state, no timers. activity.ts imports it back. Update `codex-feed.ts` / `routes/hooks.ts` / `wiring/events.ts` for `summarize`. **After this step activity.ts is ~545 → already under the cap**, so every later step is optional-safe.
2. `lib/feed.ts` — feed store + event types + prune. activity.ts calls `appendFeedEvent` where it called `emit`; `forgetSession` calls `pruneFeedForSession`. Update `ws.ts`, `routes/api.ts`, `wiring/events.ts`, `codex-feed.ts`, `routes/hooks.ts` (`Verdict`). activity.ts → ~420.
3. `lib/transcript.ts` — state map + delta reader. activity.ts imports `getState`, `identityFor`, `activeStates`, `forgetStates`, `readTranscriptDelta`. activity.ts → ~315.
4. Regenerate archmap; confirm server ⚠ list is empty and 19 frames / 30 endpoints / 7 hooks still listed.
5. `lib/transcript.test.ts` (51 → 54). The 51 must be green before this commit lands, so a failure here is provably the new test, never the move.

Dependency direction is a DAG: `tool-format` (leaf) ← `feed` (leaf) ← `transcript` ← `activity`. No module under `lib/` imports `activity.ts` after step 3.

**Fan-in paths to guard**
- `summarize()` — 4 call sites (codex-feed import-time helper, wiring/events push title, `#POST /hooks/pre-tool-use`, `#POST /hooks/permission-request`). Pure; the `isQuestionTool` branch must keep firing first or question rows lose their text.
- `recordToolStart()` — `#POST /hooks/pre-tool-use` + `#POST /hooks/permission-request` fire as a pair for one AskUserQuestion (STATE learning). Today that emits two `tool_start` events (ids are fresh UUIDs, so `emit`'s id-dedupe does not collapse them) and sets the same `toolStarts` key twice. **Keep that exactly** — do not "fix" it into a dedupe during the move.
- `appendFeedEvent()` — codex-feed supplies its own stable ids; the id-dedupe inside `emit` is what makes a re-read of a rollout file idempotent against its `offsets` Map. Must stay inside feed.ts, first line of the function.
- `recordUserPrompt()` — `/api/inject` and `#POST /hooks/user-prompt-submit`. Stays the only turn-boundary reset (`turnStartedAt`, `lastTokens=0`, `toolStarts.clear()`, `seenAssistantText.clear()`, `streamedThisTurn=false`) and the only `silent:true` delta read.
- `getFeed()`/`getActivity()` — `* /api/feed` and WS `init`. Same two keys in the init frame, same order.
- `forgetSession()` — `#POST /hooks/session-end` only, but now fans out to three modules (`forgetStates` → `setActivity(null)` → `pruneFeedForSession` → `stopPollIfIdle`). Order must stay as written: prune fires `feed_pruned` after the pill is cleared.

**Risks**
- **Long-answer regression (the one that matters).** `recordTurnEnd`'s retry depends on `readTranscriptDelta` returning the count of *non-silent* emits and on `s.streamedThisTurn = true` being set **inside** the reader. If the move drops the return type to `void`, or lifts the `streamedThisTurn` flip into activity.ts, the 250 ms × 4 s loop silently no-ops and long closing answers vanish again (memory: companion known bugs, "Long answers never reached phone"). Mitigation: return type is named in the files table, step 5's test pins it, and Verify 5 exercises it end to end.
- Type-only import cycle if `PathState` were left in activity.ts. Mitigation: `PathState`/`SessionMeta` move with the states Map; grep guard in Verify 6.
- Module-eval side effects: none of the three new files may start a timer at import. `pollTimer` stays lazy (first `recordToolStart`/`recordUserPrompt`). Guard: `grep -n "setInterval" server/lib/{feed,transcript,tool-format}.ts` → empty.
- `clampLong` has two callers after the split (transcript `assistant_text`, activity `user_prompt` + `turn_end`) with different caps (64 000 / 16 000 / 64 000). Copy the call sites, not the constant.
- Map blind spot: archmap's `state:` column attributes module-level state per file; after the move re-read the server table and confirm `feed`/`states`/`activity`/`pollTimer` are each listed under exactly one module. If a Set/Map shows under two, that's a duplicated declaration, not an adapter bug.

**Verify**
1. `bun test` → 51 pass / 0 fail / 208 expects / 8 files (baseline today), after every step. After step 5: 54 pass / 9 files.
2. `bunx tsc --noEmit -p tsconfig.json 2>&1 | grep -E '^server/'` → only the pre-existing `keyboard-inject.ts:385` error (baseline), nothing new.
3. `wc -l server/lib/*.ts server/routes/*.ts server/wiring/*.ts server/*.ts | sort -n | tail -3` → max < 600; `bun run ~/.claude/tools/archmap/cli.ts . --quiet` → **server section has no ⚠**, and still 19 frames / 30 endpoints / 7 hook routes.
4. Route + WS + stderr smoke, same fixture as the split-companion-server plan (port 4299, scratch `COMPANION_DB_PATH`), captured BEFORE step 1: `/api/feed` (`{feed:[],activity:null}`), `/api/status`, hooks `user-prompt-submit` → `user_prompt` frame, `post-tool-use`, `session-end`; WS `init` key set. `diff before.out after.out` and `diff before.err after.err` empty after every step.
5. **Long-answer regression, scripted (no phone needed):** on the test port, POST `user-prompt-submit` with a `transcript_path` pointing at a scratch JSONL; append one assistant text block, wait ~2 s so the 1.5 s poll emits it (`streamedThisTurn = true`); POST `/hooks/stop` with `finalText` empty and the same transcript path; **then**, ~1 s later, append a second 3 500-char assistant block. `GET /api/feed` within 5 s must contain that block as `kind:"assistant_text"` with full length, and exactly one `turn_end` with no `text`. Run it against `main` first — it must pass before and after.
6. Grep guards: `grep -rn "from \"./activity\"" server/lib` → empty; `grep -rn "let activity\|const feed\b\|const states" server` → one hit each, in the owning module.
7. Real e2e on the Mac after merge: one long tool-heavy turn (≥3 000-char closing answer) in a live session → the closing block lands on the phone; one `/api/inject` prompt → `user_prompt` row; one session close → `feed_pruned` drops only that session's rows.

**Out of scope:** `client/app.tsx` (906) and the iOS over-cap files; any change to the feed cap, poll interval, retry window, dedupe policy or clamp sizes; merging codex-feed's `summarizeCodexTool` with `summarize`; persisting the feed; new route/frame/log lines; the duplicate `tool_start` on the PreToolUse+PermissionRequest pair (documented above, deliberately preserved).

### Change Plan — split-client-app (2026-09-07) — ✅ shipped (PR #14 via a builder in its own worktree: 12 moves + map; classNames 103/103, CSS byte-identical, served bundle checked)
**Request:** Split `client/src/app.tsx` (906 lines: layout, session picker, feed rendering, approval card, tool-call summaries, composer, spawn-session form, sound toggle) into components under the 600 cap. No behaviour or visual change: same WS frames (via `hooks/use-companion.ts`, untouched), same `/api/spawn-session` call, same DOM/classes. Mechanical move, no new deps.
**Done when:**
- every `client/src/**` module < 600 lines; archmap client target shows no ⚠
- `bun run build` (client, = `vite build`) green + `bunx tsc -b` clean; built `dist/` loads through the server's static handler on an isolated port
- className inventory and `dist/index.html` (modulo asset hashes) identical before/after

**State decisions**
- All shared state stays the `useCompanion()` return value, called **exactly once, in `App`**, passed down as props. No context, no second call — the hook opens the `/ws` socket in a mount effect, so a second call = a second WebSocket. Persistence: none (hook-internal `localStorage` untouched).
- `picking` (picker open) stays **lifted in `app.tsx`**: `TargetBar` renders the picker, `Composer`'s input `onFocus` closes it. Passed as `picking` + `onTogglePick`/`onFocusInput`.
- Pushed **down** with their only consumer (nothing else reads them today): `text`/`listening`/`history`/`suggestionsOpen`/`recognitionRef` → `Composer`; `pinned`/`scrollRef` → `TerminalFeed`; `now` → `ActivityPill`; `spawning`/`spawnCwd`/`spawnBusy`/`spawnError` → `SpawnSession` (one level down from `TargetBar`). Reset-on-close behaviour is preserved because the whole `{picking && …}` subtree still unmounts.
- `companion.history` localStorage key + shape unchanged, owner moves to `Composer`.

**Contracts touched** (from architecture.md) — no shape changes anywhere
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `sessions` `activity` `event` `feed_pruned` `approval` `resolved` `waiting_input` `inject_error` `init` `pong` | frame | none — `hooks/use-companion.ts` is not edited | client/hooks/use-companion.ts, ios/WSFrame.swift | identical |
| `POST /api/spawn-session` | endpoint | same request/response; **caller file moves** `client/app.tsx` → `client/components/spawn-session.tsx` (map row will change) | server/routes/api.ts, ios/CompanionClient.swift | identical |
| `App` named export at `client/src/app.tsx` | export | must keep name + path — `main.tsx` does `import { App } from "./app"` | client/main.tsx | identical |
| `unlockAudio()` from `lib/alert-sound.ts` | export | fan-out grows: called from `Composer`, `StatusBar`, and `app.tsx` approve/deny | client/lib/alert-sound.ts | additive |

**Files — one owner each** (all builder, sequential; no parallel workstreams — every step edits `app.tsx`)
| file | change | lines now → after cap check |
|---|---|---|
| `client/src/lib/format.ts` | NEW: `hashHue`, `shortKey`, `formatTime`, `formatElapsed`, `formatDuration`, `formatTokens`, `truncate` | 0 → ~50 ✓ |
| `client/src/lib/tool-summary.ts` | NEW: `TOOL_ICONS` + `getToolSummary` (fan-in: ApprovalCard + FeedLine) | 0 → ~45 ✓ |
| `client/src/components/session-badge.tsx` | NEW: `SessionDot` + `SessionBadge` (used by pill, feed, approval) | 0 → ~80 ✓ |
| `client/src/components/activity-pill.tsx` | NEW: `ActivityPill` | 0 → ~50 ✓ |
| `client/src/components/feed-line.tsx` | NEW: `FeedLine` + `VerdictBadge` (the 5 `ev.kind` branches verbatim) | 0 → ~120 ✓ |
| `client/src/components/terminal-feed.tsx` | NEW: `TerminalFeed` (scroll pin + "Latest" + empty state) | 0 → ~65 ✓ |
| `client/src/components/approval-card.tsx` | NEW: `ApprovalCard` | 0 → ~65 ✓ |
| `client/src/components/spawn-session.tsx` | NEW: `DEFAULT_SPAWN_CWDS`, `spawnClaudeSession()`, `SpawnSession` — returns a **fragment** (the "+ New Claude session" button then `{spawning && form}`), same two adjacent siblings in the same parent → identical DOM. Derives `spawnSuggestions` from `sessions` prop | 0 → ~90 ✓ |
| `client/src/components/target-bar.tsx` | NEW: `TargetBar` minus the spawn block; zero hooks after the move, so the `return null` early exit is safe | 0 → ~130 ✓ |
| `client/src/components/composer.tsx` | NEW: `Composer` — history + suggestion chips + speech recognition + input row + send; carries the `declare global { interface Window { SpeechRecognition… } }` block with it | 0 → ~155 ✓ |
| `client/src/components/status-bar.tsx` | NEW: `StatusBar` — connection dot, status word, "N queued", sound toggle (the only settings affordance) | 0 → ~40 ✓ |
| `client/src/app.tsx` | keeps: `useCompanion()` call, `picking`, the inject-error banner (13 lines, stays inline), layout + composition | 906 → ~95 ✓ |
| `client/src/hooks/use-companion.ts` | untouched | 399 ✓ |

**Move order** (build green between every step; imports use the existing `@/` alias from vite.config.ts + tsconfig.app.json)
1. `lib/format.ts` → 2. `lib/tool-summary.ts` → 3. `session-badge` → 4. `activity-pill` → 5. `feed-line` → 6. `terminal-feed` → 7. `approval-card` → 8. `spawn-session` → 9. `target-bar` → 10. `composer` → 11. `status-bar` → 12. final `app.tsx` cleanup (dead imports).
Leaves first, composites after; each step is cut → import back → `bun run build` + `bunx tsc -b`. One commit per step so a visual regression bisects to a single component.

**Fan-in paths to guard**
- `App` is reached only from `client/src/main.tsx` — name and path are frozen.
- `TOOL_ICONS` is reached from `FeedLine` (tool_start) and `ApprovalCard`; `getToolSummary` only from `ApprovalCard`. One owner: `lib/tool-summary.ts` — do not duplicate the icon map.
- `SessionBadge` has three call sites with different affordances (`onClick` present = 44px button, absent = compact span). Keep the prop optional; passing `onClick` unconditionally silently changes ActivityPill/ApprovalCard markup.
- `hashHue`/`shortKey` are reached from `TargetBar`, `SessionDot`, `SessionBadge` — single owner `lib/format.ts`.

**Risks**
- `bun run build` is bare `vite build` — **it does not typecheck**. A broken prop type ships silently. → run `bunx tsc -b` in `client/` at every step, not just at the end.
- Tailwind v4 scans source files; classes now live in new paths. A missed file = missing styles with a green build. → diff the built CSS selector set before/after (verify 3).
- The spawn form's fragment shape is the one place where a wrapper `<div>` would change layout (it sits inside the picker's `space-y-0.5` flow). → assert no extra wrapper element.
- A second server instance on the isolated port shares the real hook/watcher singletons (activity poller, dialog watcher, APNs fan-out). → keep the test window to seconds and kill it; do not run it while a live session is ending.
- No client tests exist — the only regression net is the build + the two diffs below. Accepted for a mechanical move; not a place to also "improve" anything.
- Map blind spot: none found for this change. The archmap react-client adapter does record client `fetch` call sites (it caught `/api/spawn-session`), and `use-companion.ts` uses WS only — the `calls:` gap on it is correct, not a miss.

**Verify**
1. Baseline before touching anything: `cd client && bun run build && cp -R dist /tmp/dist-before` → note the `assets/*.js|css` names.
2. After each step: `cd client && bun run build && bunx tsc -b` → both exit 0.
3. Final CSS/class proof: `grep -ohE 'className=(\"[^\"]*\"|\{`[^`]*`\})' <old app.tsx from git> | sort -u` vs the same over `src/app.tsx src/components/*.tsx` → empty diff; and sorted CSS selectors of `/tmp/dist-before/assets/*.css` vs the new one → empty diff.
4. Served-bundle load on an isolated port: `bun -e 'const m = await import("/Users/jeremieaubut/claude-companion/server/companion-server.ts"); m.createCompanionServer(4299)'` then `curl -s localhost:4299/ -o /tmp/index-after.html` → 200 HTML; `diff /tmp/dist-before/index.html /tmp/index-after.html` differs only in asset hashes; `curl -sI localhost:4299/assets/<new-hash>.js` → 200 + `Cache-Control: public, max-age=31536000, immutable`; `curl -s localhost:4299/nope` → SPA fallback HTML. Kill the process.
5. `bun test` at repo root still 50/50 (server untouched — regression guard only).
6. `bun run ~/.claude/tools/archmap/cli.ts . --quiet` → client target lists 13 modules, no ⚠, and `/api/spawn-session` now shows `client/components/spawn-session.tsx` as caller.

**Out of scope:** `hooks/use-companion.ts` (not edited, not split), any frame/endpoint shape change, the iOS app, `server/lib/activity.ts` (681, pre-existing ⚠), adding client tests, any styling/UX/mobile change, new deps, PWA/manifest/service-worker work.

### Change Plan — split-companion-server (2026-09-07) — ✅ shipped (branch refactor/split-companion-server, 10 commits)
**Request:** Split `server/companion-server.ts` (1714 lines: all HTTP routes, hook endpoints, WS upgrade/init/message, orchestrator wiring, dialog-mirror wiring) into route/wiring modules, no server file over 600 lines, every contract unchanged (WS frame names/shapes, endpoints + methods, hook responses, auth gate, log lines). iOS TestFlight build 4 + React client untouched. Mechanical move — the only dedupe is the AskUserQuestion fast path shared by PreToolUse and PermissionRequest.
**Done when:**
- every `server/**/*.ts` < 600 lines except pre-existing `lib/activity.ts` (681, out of scope); archmap shows only that ⚠ under server
- `bun test` 50/50; before/after route + WS + stderr smoke diff empty; 3 real e2e green (Linux host dispatch, phone AskUserQuestion, /model mirror)

**State decisions**
- `clients` Set, `broadcast()`, `HOST_INFO`, `WsData`: live in `server/state.ts` (new; imports nothing from server/ → no cycles). `clients` mutated only by `ws.ts` open/close.
- `waitingForInput/waitingCwd/waitingKey`: `server/state.ts`, module `let`s behind `getWaiting()`, `setWaiting(cwd, key)`, `clearWaiting()`. Setters are forced, not a redesign — an imported `let` is read-only. Setters only assign; the `broadcast({type:"waiting_input", waiting:false})` line stays verbatim at its 3 sites (pre-tool-use guarded by `if (getWaiting().active)`, `/api/inject`, WS `input`); the stop hook keeps its richer `waiting_input` frame + push inline. Persistence: none.
- Sharing = **module imports, not a context object**: every side effect runs at import time today (listeners, `dialogWatcher.start()`, queue tick, `workerTail.resumeAll`, boot drain) before `createCompanionServer()` is called; a ctx object would force factories = redesign. Libs already are module singletons (sessions.ts, questions.ts, pty-manager.ts).
- One `dialogWatcher` instance in `wiring/dialogs.ts` (3 consumers: routes/dialogs, `/api/status`, WS `init`). One `onSessions` listener in `wiring/events.ts` doing `sessions` frame THEN `reconcileDispatch` — two listeners could reorder `sessions` vs `orchestrator_task`.

**Contracts touched** (from architecture.md) — no shape changes; only the emitting/handling file moves
| contract | kind | change | consumers / callers | compat |
|---|---|---|---|---|
| `approval` `question` `resolved`(expired) `event` `feed_pruned` `activity` `sessions` | frame | emitter → `wiring/events.ts` | client/hooks/use-companion.ts, ios/WSFrame.swift | identical |
| `orchestrator` `orchestrator_task` `orchestrator_channel` `orchestrator_worker_output` / `dialog` `dialog_closed` | frame | emitter → `wiring/orchestrator.ts` / `wiring/dialogs.ts` | ios/WSFrame.swift | identical |
| `init` `pong` `inject_error` + `resolved` `waiting_input` `user_prompt` `super_auto` | frame | emitter → `ws.ts` / `routes/hooks.ts` / `routes/api.ts` | client/hooks/use-companion.ts, ios/WSFrame.swift, ios/AppState.swift | identical |
| 7 `POST /hooks/*` | hook endpoint | handler → `routes/hooks.ts`; `hookDecisionResponse` (incl. Codex empty-body branch) moves verbatim | Claude Code / Codex hook scripts | identical |
| 21 `/api/*` + `/api/status` `/api/feed` / 8 `/api/orchestrator/*` / `/api/dialog/{key,pick}` | endpoint | handler → `routes/api.ts` / `routes/orchestrator.ts` / `routes/dialogs.ts` | client/app.tsx (`/api/spawn-session`), ios/CompanionClient.swift | identical |
| auth gate, `/health`, `/ws` upgrade, static + SPA | — | stay in `companion-server.ts` (gate runs before any route module; `import.meta.dir/../client/dist` only resolves from `server/`) | all | identical |

**Files — one owner each** (all builder; cli.ts untouched — `createCompanionServer` name/signature kept)
| file | change | lines now → after cap check |
|---|---|---|
| `server/state.ts` | NEW: `WsData`, `clients`, `broadcast`, `HOST_INFO`, waiting `let`s + `getWaiting/setWaiting/clearWaiting` | 0 → ~55 ✓ |
| `server/lib/hook-common.ts` | NEW, pure moves: `agentFromHeaders`, `agentTitle`, `cwdFromPayload`, `hookDecisionResponse`, `projectLabelFor`, `subtitleFor` (fan-in: routes/hooks + wiring/events) | 0 → ~80 ✓ |
| `server/lib/tmux-pane.ts` | NEW, moves: `capturePane`, `paneInputReady`, `paneHasDialog` (fan-in: wiring/dialogs + wiring/orchestrator) | 0 → ~30 ✓ |
| `server/wiring/dialogs.ts` | `readSessionStatus`, `dialogWatcher = createDialogWatcher({listSessions, capturePane, getPendingQuestions, broadcast, setSessionStatus})` + `.start()`; exports `dialogWatcher` | 0 → ~45 ✓ |
| `server/wiring/orchestrator.ts` | `orchEmit`, `emitTask`, `emitChannel`, `WIP_CAP`, `workerQueue` (+30 s tick), `workerTail` (+`resumeAll`, boot drain), `sendToTmux`, `reconcileDispatch`, `candidateCwds`, `executeDispatch`, `runBrain`. Exports orchEmit/emitTask/emitChannel/WIP_CAP/workerQueue/runBrain/reconcileDispatch. Needs `broadcast`, tmux-pane, orchestrator-chat/-brain/-queue, worker-tail, spawn-session, listSessions | 0 → ~240 ✓ |
| `server/wiring/events.ts` | lib-event → frame/push bridge: `onApprovalRequest/Expired`, `onQuestionRequest/Expired`, `onFeed`, `onFeedReset`, `onActivity`, `onSessions` (+`reconcileDispatch`), `setTitleResolver`. Needs state, hook-common labels, wiring/orchestrator, pty-manager, questions, activity, sessions, session-titles, apns, push | 0 → ~110 ✓ |
| `server/routes/hooks.ts` | `handleHookRoute(req, url): Promise<Response \| null>`: 7 hooks + `driveAnswer`, `questionInjectTarget`, `hasQuestionInjectTarget`, `readAssistantAfterLastUser`, `extractLastAssistantMessage`, NEW private `questionFastPath`. Needs state (waiting setters, broadcast), hook-common, wiring/orchestrator (emitTask, orchEmit, workerQueue), libs | 0 → ~540 ✓ (relief valve if Phase 8 worker-identity headers push it over: move the 2 transcript readers to `lib/transcript.ts`) |
| `server/routes/api.ts` | `handleApiRoute`: resolve, answer, register-token ×2, push/{tokens,test,broadcast}, inject, learned ×3, super-auto ×2, spawn-session, status, feed. Needs state (`clients.size`, getWaiting, clearWaiting, broadcast, HOST_INFO), `dialogWatcher.current()`, libs | 0 → ~330 ✓ |
| `server/routes/orchestrator.ts` | `handleOrchestratorRoute`: channels GET/POST, channels/<id>/auto, thread, send, dispatch, task/<id>/cancel, proposal/<id>/{approve,reject}; private `resolveChannel`. Needs wiring/orchestrator exports, orchestrator-chat | 0 → ~170 ✓ |
| `server/routes/dialogs.ts` | `handleDialogRoute`: dialog/key, dialog/pick. Needs `dialogWatcher`, resolveSession, pickKeys | 0 → ~65 ✓ |
| `server/ws.ts` | exported `websocket` handlers: open (replay pending + `init`), message (approve/deny/answer/input/ping), close. Needs state, `dialogWatcher`, pty-manager, questions, activity, sessions, super-auto, keyboard-inject | 0 → ~145 ✓ |
| `server/companion-server.ts` | keeps `createCompanionServer`: auth gate, `/health`, `/ws`, then `for (h of [handleHookRoute, handleApiRoute, handleOrchestratorRoute, handleDialogRoute])` first non-null wins, then static/SPA. Ordered side-effect imports: state → wiring/dialogs → wiring/orchestrator → wiring/events → routes → ws | 1714 → ~95 ✓ |

**Move order** (server boots + `bun test` + smoke diff after every step; one commit per step)
1. `state.ts` — extract clients/broadcast/HOST_INFO/waiting; replace the 3 clear blocks with `clearWaiting()` and stop's with `setWaiting(cwd, key)`.
2. `lib/hook-common.ts` + `lib/tmux-pane.ts` — pure moves.
3. `wiring/dialogs.ts` → `wiring/orchestrator.ts` → `wiring/events.ts` (events imports reconcileDispatch, so orchestrator first).
4. `routes/orchestrator.ts` → `routes/dialogs.ts` → `routes/api.ts` → `routes/hooks.ts` (largest, last; the `questionFastPath` dedupe is its own commit inside this step).
5. `ws.ts`; companion-server.ts is now the ~95-line host. Regenerate archmap.

**Shared helper (the one dedupe):** `questionFastPath({ agent, eventName, tool, input, sessionId, cwd, tty, session, headerMeta }): Promise<Response | null>` in `routes/hooks.ts`. Body = today's PreToolUse block verbatim; `eventName` feeds `hookDecisionResponse` and the `question already answered — allow (<eventName>)` log suffix; returns null after the `question fallback` log line so the caller continues to its generic approval path. Callers: `POST /hooks/pre-tool-use` (after the waiting-input reset) and `POST /hooks/permission-request` (right after `recordSession`). `wasQuestionAnswered(dedupeKey)` stays the first check inside — idempotency across the PreToolUse+PermissionRequest pair (STATE learning). NOT deduped: the two generic approval paths (super-auto + branch-guard exist only in PreToolUse; `← phone` vs `← permission` log suffixes differ).

**Fan-in paths to guard**
- `recordSession()` (6 hooks + discover + rehydrate) fires `onSessions` → exactly one listener: `sessions` frame, then `reconcileDispatch` (bind → `emitTask` → `sendToTmux`); idempotent via `matchUnboundTaskByCwd`.
- `setTaskStatus()`/`getTask()` from stop hook, orchestrator routes, wiring — every flip is followed by `emitTask()`; all three import the one `emitTask` from wiring/orchestrator.
- `resolveApproval()`/`resolveQuestion()` from HTTP (`routes/api.ts`) and WS (`ws.ts`) — both keep broadcasting `resolved`; HTTP validates + returns `{ok}`, WS is fire-and-forget.
- `injectText()` + `recordUserPrompt()` — `/api/inject` records `user_prompt` on success (issue #8), WS `input` does not. Keep the asymmetry.
- `workerQueue.drain()` from stop hook, cancel route, `setTaskDead`, boot, 30 s tick — re-entrancy lives inside the queue; callers stay `void drain()`.
- `dialogWatcher`: `/api/dialog/*` call `.refresh(key)` at +350 ms; `/api/status` and `init` read `.current()`.

**Risks**
- Cross-module `let` assignment → tsc error (good); `grep -rn "let waiting" server` must hit state.ts only.
- Import cycle → forbid: nothing under `lib/`, `wiring/`, `state.ts` imports `companion-server.ts`, `ws.ts`, or `routes/*` (grep guard in Verify).
- Module-eval order shifts (listeners now register after `dialogWatcher.start()` + boot drain). Safe: every emitter is async (2 s poll, timers, promises) and cannot fire during synchronous import — confirm boot-log line order on the test port.
- Route order: hooks → api → orchestrator → dialogs. All matches are exact path(+method) or disjoint prefixes; the prefix pairs (`/api/learned` vs `/api/learned/`, `channels` vs `channels/`) stay inside one module in today's order; `/api/status`, `/api/feed` keep matching any method.
- Map blind spot: archmap attributes frames/routes by literal `broadcast({type})` / `url.pathname` per file — after the split confirm 19 frames + 30 endpoints + 7 hooks still listed; if not, it's an adapter bug to file, never a code change.
- Log lines: every `process.stderr.write` and per-handler ANSI const block moves verbatim (consolidating colors = redesign); stderr diff proves it.

**Verify**
1. `bun test` → 50 pass / 0 fail (baseline 2026-09-07: 50 pass, 204 expects, 8 files).
2. `bunx tsc --noEmit -p tsconfig.json 2>&1 | grep -E '^server/|^cli\.ts'` → empty (baseline today: empty; `client/` errors pre-existing, unrelated).
3. `wc -l server/*.ts server/routes/*.ts server/wiring/*.ts server/lib/*.ts | sort -n | tail -3` → only `lib/activity.ts` ≥ 600; `bun run ~/.claude/tools/archmap/cli.ts . --quiet` → server ⚠ = activity.ts only.
4. Route smoke diff — BEFORE step 1: `COMPANION_PORT=4299 COMPANION_DB_PATH=<scratch>/smoke.db bun cli.ts 2><scratch>/before.err`, fixed curl set → `before.out`: `/health`; `/api/status` no token → 401, with token → 200 (keys pending/clients/waitingForInput/waitingCwd/waitingKey/sessions/dialogs/host); `/api/feed`; `GET /api/learned`; `GET /api/super-auto`; `GET /api/orchestrator/channels` + `/thread`; 400s: `POST /api/resolve {}`, `/api/answer {}`, `/api/inject {}`, `/api/spawn-session {}`, `/api/orchestrator/send {}`, `/api/push/broadcast {}`; 404s: `/api/dialog/key {}`, `/api/dialog/pick {}`, `/api/orchestrator/proposal/x/approve`, `/api/orchestrator/task/x/cancel`; hooks `post-tool-use`, `session-start`, `session-end`, `user-prompt-submit` synthetic → `{}`/`{ok:true}`; `pre-tool-use` with super-auto ON + tool Read → `hookSpecificOutput.permissionDecision:"allow"`, same with `x-companion-agent: codex` → empty body; `/nope` → SPA index. After every move step: rerun, `diff before.out after.out` and `diff before.err after.err` (boot banner stripped) both empty.
5. WS smoke (`bun -e`, `ws://127.0.0.1:4299/ws?token=…`): `init` key set == {type,pending,waitingForInput,waitingCwd,waitingKey,activity,feed,sessions,superAuto,dialogs,host}; `ping`→`pong`; `input` key "nope" → `inject_error target_gone`; `POST /hooks/user-prompt-submit` → `user_prompt` frame {text,key,cwd,sessionId}.
6. Grep guards: `grep -rn "companion-server\|from \"\.\./ws\"\|from \"\.\./routes/" server/lib server/wiring server/state.ts` → empty.
7. Real e2e after PR merge with Linux host on `main` (STATE rule): (a) `POST /api/orchestrator/dispatch` → `orchestrator_task` dispatched→running→done with `logTail`, worker reply in thread; (b) AskUserQuestion from the phone → one card, `question already answered — allow (PermissionRequest)` on the duplicate, `picker driven`, transcript "User answered"; (c) `/model` in a tmux session → `dialog` frame, `/api/dialog/pick` → `dialog_closed`. Mac: PermissionRequest-only question path.
8. iOS build 4 + React client: zero code change; steps 4/5/7 are the proof.

**Out of scope:** `lib/activity.ts` (681), `client/app.tsx` (906), iOS over-cap files; unifying `capturePane` with keyboard-inject.ts's private tmux capture (l.503) or `readSessionStatus` with discover.ts's session-file reader; ANSI const consolidation; new test files (route tests need the one-sqlite-module-per-test-file rule — separate task); any frame/route/log change; deploy units (entry `bun cli.ts` unchanged).

## Progress

### v0.2 — consolidation (2026-09-05)
- [x] Merged PR #4 (server channels) + iOS PR #2 (channel picker) — both sat open since 2026-07-19
- [x] Ported from Linux host's `feat/orchestrator-phase6-channels` + `feat/kimi-agent` onto the sidebar base: brain-retry (3 attempts, backoff), kimi agent spawn (`km-` tmux prefix, env at ~/.config/kimi/kimi.env), worker-tail (live tmux tail → `orchestrator_worker_output` frame, `log_tail` persisted on finish, pane-vanished → task `error`), brain `channelCwd` anchor line. 12 bun tests, server tsc clean, route smoke on isolated port + DB
- [x] Deployed to both hosts, real dispatch e2e on the Linux host green (PONG in 15s, logTail persisted), PR #5 merged, Mac + Linux host on `main` — 2026-09-05

### AskUserQuestion from the phone (fix/askuserquestion-driver, PR #7)
- [x] Root-caused live on the Linux host: both PreToolUse (matcher `*`) and PermissionRequest fired per question → two phone cards, two keystroke drivers into one picker; and the driver targeted the pre-2.1 picker. Fixed with hook dedupe + a pane-driven driver for the numbered-row/Submit-tab picker. Verified: 31 tests; e2e Linux host (single→multi, multi→single with free text) and Mac (PermissionRequest-only path) — one card, "question already answered — allow" on the duplicate, "picker driven", transcript shows "User answered" — 2026-09-05

### Phase 7 — autonomy
- [x] Server (PR #6): `orchestrator-queue.ts` admission + FIFO drain (on worker exit, boot, 30s tick); `auto_dispatch` on channels + `channelTrust`; `POST /task/<id>/cancel` (kills tmux, flips auto off); `POST /channels/<id>/auto`; `/thread` returns `queue {cap, live, queued}`; statuses `queued` + `cancelled`. 22 bun tests, route smoke, two real e2e on the Linux host: 4 dispatches at cap 3 → 1 queued → cancel freed the slot and the queued task started in <5s; natural finish → drain → all 4 DONE with log tails; dead-pane backstop had flipped the killed workers to `error` — 2026-09-05
- [x] iOS (iOS repo PR #3, merged): control-room Tasks panel (queue summary, Auto-dispatch toggle + trust line, rows live → queued #N → finished, stop/remove behind a confirmation, watch), live worker tail cards + collapsed `logTail`, ramp hint, `auto` header badge. xcodebuild green; mobile-ux-auditor 5.5 → 9.5 after fixes, residual closed. Not yet on a device — needs a TestFlight build — 2026-09-05

### Phase 12 — /rc parity (gate: teardown + signed gap table)
- [x] **Gating experiment GREEN** — `/model <id>` injected as plain text through `tmux send-keys` (the `injectText` path) sets the model with **no picker**, on Claude Code 2.1.270. `/model bogus-model-xyz` → `Model 'bogus-model-xyz' not found`, refused not stored. Model parity is UI work, not a screen-scrape problem — 2026-09-13
- [x] `docs/rc-teardown.md` — desk half, from the official docs (code.claude.com/docs/en/remote-control, fetched 2026-09-13, quoted verbatim) plus the live experiment. Device half left explicitly open as 7 named items — 2026-09-13
- [x] `docs/rc-gap-table.md` — 14 grounded rows (adopt/skip/already-ours) + 7 rows blocked on the device half + a proposed Phase 13-15. **UNSIGNED** — 2026-09-13
- [x] **Jeremie signed 2026-09-13 — ADOPT ALL.** Goal restated by him: "I want the same experience as on claude.ai rc." The draft's `skip` default was scoped to pain already felt, which is the wrong test for a parity goal. All 14 rows adopt; A11 (dialog expiry) and A12 (push relay) ship **behind a toggle, default off**, so "reverse it if unnecessary" is a switch rather than a revert. Phase order 13→21 in `docs/rc-gap-table.md` §C. **Phase 12 CLOSED**
- [ ] Device half: 7 items, needs the Claude app on a real phone — **now ordered BEFORE phase 14**, since it is the cheapest input and the only one that can reorder the rest (composer + history gaps, if real, outrank model control)
- **Note correction:** the project note claimed this doc was written and committed on 2026-09-12. It was not — no file, branch, or commit existed on either host. This is its first version.

### FeedEvent wire contract
- [x] Server half: `FEED_EVENT_KINDS` const tuple in `lib/feed.ts` (union derived from it), 17 fixtures in `contracts/feed-events/` (full + `.minimal` per kind + `unknown-kind`), `feed-contract.test.ts` (parse / kind list / feed round-trip / unknown rejected / byte drift vs iOS copy, skipped loudly when absent), `bun run contracts:sync` → synced into the iOS repo (uncommitted there, for the iOS task). 435 tests, tsc clean — 2026-09-24



- [x] Phase 0: memory-proof gate (kb-memory-proof suite, 5/5) — 2026-06-22
- [x] Phase 1: orchestrator-chat.ts (SQLite thread + tasks) — 2026-06-22
- [x] Phase 1: endpoints /api/orchestrator/{send,dispatch,thread} (Bearer) — 2026-06-22
- [x] Phase 1: worker bind on session-start + reply capture on stop, tagged by task — 2026-06-22
- [x] Phase 1: verified — send/thread/auth + dispatch state machine via simulated hooks; persistence across restart
- [x] Phase 1: real-worker e2e GREEN — dispatch spawns a real Claude worker, prompt delivered, reply lands tagged in 15s, fully automated (2026-06-22, after dispatch-delivery fix)
- [x] Phase 2: propose-confirm dispatch — brain (claude -p, tools disabled) classifies chat vs task; task → proposal with reasoning; approve → spawn+deliver; reject → drop. Real e2e green, fully automated (2026-06-22)
- [x] Phase 3: model tiers — Haiku gates+chats in one cheap call; Opus composes only on a task. Brain runs in a bare cwd (no project MCP). chat ~10s, task ~22s on prod (2026-06-23)
- [x] Phase 4: native iOS UI — OrchestratorView (thread + proposal cards + input) in the SwiftUI app, reachable from the top-bar sparkles button. Compiles (BUILD SUCCEEDED via xcodebuild), mobile-ux-auditor pass + fixes applied (2026-06-23)
- [x] Phase 5: Tasks panel — live dispatched-work status (running/done/error), tap-to-watch a worker. Server emitTask broadcasts + iOS TasksView. Deployed to Linux host (2026-06-23)
- [x] Phase 6a (server): per-project channels — activate thread_id as user-created channels (canvas IDE-GMH1 rail). General seed + `main→general` backfill; channel CRUD; scoped thread/tasks/brain; `/api/orchestrator/channels` + `?channel=` on thread/send/dispatch; `orchestrator_channel` WS frame; first bun tests + `COMPANION_DB_PATH` seam. Branch `feat/orchestrator-sidebar`. Verified: 4 tests + route smoke + tsc clean on touched files (2026-07-19)
- [x] Phase 6b (iOS): channel model + header picker Menu + NewChannelSheet + per-channel turn/task filter + activity badges; handle `orchestrator_channel` frame. xcodebuild BUILD SUCCEEDED; mobile-ux-auditor 8/10 → HIGH+MEDIUM fixed (iOS repo `feat/orchestrator-sidebar`: d3c39ec + 94d8c3f) — 2026-07-19

## Learnings

- **First `/change` run (2026-09-07):** the split shipped as 10 commits, `bun test` 50/50 + server tsc + a fixed route/WS/stderr smoke diffed against the pre-split baseline after every one. Both cross-module contract checks that the plan named paid off: the mechanical route extractor moved a section's *neighbours* along with it when an earlier extraction had removed the marker between them, so three chain calls ended up nested inside other route modules — every behavioural check stayed green (identical responses) and only the **import-boundary guard** ("no module imports routes or the host") exposed it. That is the boundary lint's job; wire it into CI (PRJ-LGDV Phase 4).
- Layout after the split: `state.ts` (clients, broadcast, host, waiting flag) · `lib/hook-common.ts` + `lib/tmux-pane.ts` (shared helpers) · `wiring/{orchestrator,dialogs,events}.ts` (singletons + listeners, side effects at import) · `routes/{hooks,api,orchestrator,dialogs}.ts` (each returns null for other paths) · `ws.ts` · host = auth gate, health, upgrade, route chain, static. Add a route to the matching `routes/` file, never to the host; new always-on state goes in `wiring/`.
- **Dialog mirror (PR #9, 2026-09-05):** a session parked on /model, /mcp, trust or MCP-enable looks dead from the phone — hooks don't fire while a dialog is up. `~/.claude/sessions/<pid>.json` says `status: waiting, waitingFor: "dialog open"`; that gates a 2s tmux capture, `dialogs.ts` parses the Ink dialog (cursor row + hint footer; numbered pickers and plain lists), and the phone gets `dialog` / `dialog_closed` frames plus `/api/dialog/key` and `/api/dialog/pick`. Row picks use Up/Down deltas: digits only work in the question picker, /model ignores them. Fixtures came from real captures — recapture if Claude Code restyles its pickers.
- **`~/.claude/sessions/<pid>.json` is the exact pid → session map** (Claude Code ≥ 2.1, found 2026-09-05): sessionId, cwd, startedAt, tmux pane, Claude's own derived name, status. Discovery now reads it instead of guessing the newest transcript in the cwd — the guess gave every $HOME peer the same id (and, once titles existed, the same name). Guessed ids are marked unconfirmed and never name a chat.
- **Chat titles = first real prompt**, persisted by session id, recovered from the transcript (any project dir) on restart; injected XML is stripped first. Picker sorts on creation time (process start), not last activity — activity-sorted menus reshuffle on every hook fire.
- **AskUserQuestion picker grammar (Claude Code 2.1.x, mapped live 2026-09-05):** tab bar `← ☐ Q1 ☐ Q2 ✔ Submit →`; digit N picks row N (single-select auto-advances, multi-select toggles); row `options+1` is "Type something" (free text, Enter confirms); Tab reaches "Review your answers", Enter submits; transcript then prints "User answered Claude's questions". Down/Space/Enter no longer apply. Drive it from the pane (`server/lib/question-driver.ts`), never from a timer.
- **Claude Code fires PreToolUse AND PermissionRequest for one AskUserQuestion** when both hooks match `*` (Linux host). Anything a hook does per question must be idempotent across the pair — `questions.ts` keeps a 180s answered-key record. Mac's PreToolUse matches only `Bash`, so only PermissionRequest fires there; both shapes verified. Companion's stderr goes to `~/.claude-companion/companion.log` on the Linux host too, not the journal.
- **Bun test shares the module cache across files** (2026-09-05): a second test file that sets `COMPANION_DB_PATH` and imports `orchestrator-chat` either gets ignored or steals the sqlite binding from the legacy-seed fixture, depending on run order. Rule: one test file per sqlite-bound module; DI'd modules (worker-tail, queue policy) can test anywhere.
- **Phase 11 shipped (2026-09-10, PR #23):** waiting is a reason list on `Session` (`waitingReasons: {kind,since,ref}[]`, Kubernetes `status.conditions[]` shape), one writer per reason (Stop → turn-end, pty-manager → approval, questions → question, dialog watcher → dialog), projected to `waitingKind`/`waitingSince`/`waitingRef` on every mutation (STORED, never getters — `listSessions()` is spread raw into four contracts). Precedence `dialog > approval > question > turn-end`, oldest within a kind; approval outranks question because an expired approval resolves *allow* and an expired question denies. `wiring/waiting.ts` is the ONLY `waiting_input` writer; a clear that leaves a reason sends `waiting:true` with the survivor. Inject answers turn-end only and its ambiguity count reads RAW reason lists (a session can hold turn-end + approval). `unmarkWaiting` falls back to `(kind, ref)` when the key is stale after a collapse — never for turn-end, whose ref is `""` everywhere. PWA: one `ANSWERS_TURN` predicate gates header text, auto-follow and the alert, or a background session's dialog would move the composer's target. **`COMPANION_DB_PATH` is not honoured by every sqlite writer** (`learned-allow.ts` builds its own path) — isolated runs can still touch prod. macOS has no `timeout`; `codex exec` needs `< /dev/null` when backgrounded.
- **Phase 10 shipped (2026-09-10, PR #22):** the activity pill lives on `PathState` in `lib/transcript.ts` (`activity`, `lastEventAt`) — the per-session record that already migrates weak→strong identity IN PLACE (a refactor to a spread copy would silently drop the pill). `getActivity()` is the derived rollup ordered on `lastEventAt` (real events only: tool start / prompt / tool end); the heartbeat bumps `lastBeatAt` only, else the rollup would flip every 1.5 s. One frame per tick regardless of N. `reconcileActivityLiveness` rides the single `onSessions` listener and compares `activity.key` (a `Session.key`) against live session keys — never the states-map key (`path:`/`tty:`/`sid:`/`cwd:`, a different keyspace). `getState` creates on miss: never call it after `forgetStates`, which now returns the deleted records. The last host-wide singleton is gone; `state.ts` and `activity.ts` both hold per-session or derived state only.
- **Phase 9 shipped (2026-09-10, PR #21):** waiting lives on the `Session` record (`waitingSince`/`waitingKind`), rollup derived by `waitingSummary()`, `state.ts` is transport only. Clear frames always carry `key`+`cwd` — that alone fixed TestFlight build 4, which stored waiting per conversation but blanked the on-screen one on a bare clear. Inject clears only the caller's EXPLICIT target (captured before the frontmost fallback in api.ts) and refuses when >1 waits; delivery is untouched. The identity-collapse branch in `recordSession` deletes the weaker record and inherits nothing — waiting is the only field with no re-derivation path, so it alone is carried. The bun-server archmap adapter misses spread-position calls (`...fn()`), so `waitingSummary()` shows no fan-in; `mac/` is not a target. Three archmap follow-ups now sit on PRJ-LGDV.
- **Phase 8 shipped (2026-09-09, PR #20):** identity is `COMPANION_TASK_ID` exported *first* in the tmux launch command (`export K=V; cd … && claude` — a bare `K=V cd …` prefix scopes to `cd` only), echoed as `X-Companion-Task-Id`, resolved by the pure 4-tier `lib/worker-identity.ts`. `meaningfulChange` must include `taskId`/`tmuxPane` or discovery-first workers never re-reconcile. **Two copies of the hook scripts exist**: repo `hooks/` is the `init` install source, `~/.claude/hooks/` (claude-config) is the deploy target — edit both in one change or the next `init` reverts the live ones (they had drifted since April). Linux host has no `sqlite3` CLI; inspect tasks via `/api/orchestrator/thread`.
- **Same-cwd fan-out cross-matches tasks** (2026-09-05): worker binding and stop-hook matching are by cwd (Phase 1 design), so N workers in one cwd can close each other's tasks. The e2e used 4 distinct cwds. Fix = per-worker identity in hook headers (tmux session name) — Phase 8 candidate.
- Linux host companion's previous 2.6-day run peaked at 6.7G RSS + 1.4G swap (journal, pre-v0.2 code). Cause unmeasured; watch it now that worker-tail adds a 1.5s poll per live task.

- **Pinned bottom chrome needs one shared height budget** (2026-09-05, mobile-ux CRITICAL): ramp hint + live tails + proposals + input all rode one `.safeAreaInset(edge: .bottom)` and only proposals self-capped, so two workers + a hint + a proposal could push the thread off an SE screen. Pattern now: one `budget` (42% of height) split between the scrolling panels, fixed rows line-limited, compose field capped at 3 lines when crowded. Also: a `Menu`'s `.accessibilityLabel` overrides its children — badge state must be spoken on the container.
- **Phase 6 got built twice** (2026-09-05 post-mortem): Linux host session shipped channels + worker-tail on 2026-07-02 to a branch with no PR; the Mac session redid channels on 2026-07-19 without checking `git branch -r`. Linux host prod then ran a local-only branch (`feat/kimi-agent`) for 7 weeks. Rules: `git fetch --prune && git branch -r && gh pr list` before starting any phase; Linux host runs `main`, never a feature branch; a phase isn't done until its PR is merged.
- Kept the Mac sidebar channel model (user-created rows in `orchestrator_channels`) over Linux host's cwd-basename channels — Jeremie's call from Phase 6a. Only the brain's explicit "this channel is the project at X" prompt line was worth taking from the Linux host version; cwd ordering alone is a weaker hint.
- worker-tail's pane-vanished → `error` path is the herdr "hook-independent liveness" backstop (docs/herdr-teardown.md) at the task level. Session-level liveness is still hooks + ps-discovery.
- `worker-tail` takes `pollMs` in deps so tests run on a 10ms poll against fake pane/task seams — the same DI shape as `COMPANION_DB_PATH` for sqlite. Real timers, no mocks.

- `broadcast()` is `Record<string, unknown>` — no WsMessage union to extend; new `{type:"orchestrator"}` events just work (2026-06-22).
- Worker→thread linkage: cwd is the only signal shared between /dispatch (we pick cwd) and the session-start hook before the session key exists. Bind oldest unbound task for that cwd, then match turn-ends by the bound session key (2026-06-22).
- injectText falls back to macOS frontmost-paste when the target has no tty/tmuxPane — always guard inject on `tmuxPane || tty` (the /api/inject endpoint already does) (2026-06-22).
- A true dispatch e2e can't run on a test port: companion hooks in ~/.claude/settings.json globally target prod :4245, so a spawned worker reports there, not to a test server (2026-06-22).
- keyboard-inject.ts:385 has a pre-existing tsc error on main (string|undefined vs string|null) — not from this work.
- **The real e2e found 3 bugs the simulated-hook test masked** (2026-06-22):
  1. Binding only ran in the session-start hook — but spawned workers often surface via ps-discovery first, so the hook never fired and the task never bound. Fix: reconcile binding off `onSessions` (any registration path).
  2. A tmux-wrapped worker discovered via ps has empty `tmuxPane`, and its client tty has no Terminal tab → AppleScript/tty inject fails ("no tab for tty"). Fix: capture the worker's tmux session name at spawn (Mac Terminal/iTerm paths weren't returning `sessionName` — only Linux was) and deliver via `tmux send-keys -t <session>`.
  3. Inside tmux the worker's pty ≠ the ps-discovered key, so stop-hook reply matching by session key missed. Fix: match by cwd — the only identifier present in every hook payload.
- Send-keys before Claude's TUI renders is silently dropped; ps-discovery sees the process seconds before the input box is ready. Gate the send on a pane-content readiness poll (Welcome/auto-mode/shortcuts markers) (2026-06-22).
- Lesson: simulated-hook tests prove the state machine but hide the real spawn/registration/inject environment. A real-worker e2e is mandatory before declaring dispatch done.
- **Phase 2 brain runs via `claude -p` (Max OAuth, no API key)** — but `claude -p` is a full agent WITH tools, so left unconstrained it DOES the task instead of classifying it. Must pass `--disallowed-tools <work tools>` + `--append-system-prompt` pinning classifier-only behavior. Use only valid tool names (an unknown name prints a warning to stdout that corrupts JSON parsing) and parse the wrapper from the first `{"type"` (2026-06-22).
- Launchd service PATH excludes ~/.local/bin where claude installs — the brain must resolve the claude binary to an absolute path, not rely on `claude` in PATH (2026-06-22).
- **Dispatched workers wedge on project onboarding dialogs** (new-MCP-server enable, folder-trust) that overlay the input box AFTER the welcome/footer renders — so the `auto mode` readiness marker is fooled and the prompt lands on the dialog. Mitigation: detect dialog markers in the pane and send Escape to dismiss before delivering. `ensureFolderTrusted` handles trust pre-seed but not MCP-enable (2026-06-22).
- A proposal is a task in `proposed` state; reconcileDispatch ignores it (only acts on `dispatched`+unbound), so approve must spawn FIRST then `setTaskSpawn` flips it to dispatched+tmux — never bind a worker before we know its tmux session (2026-06-22).
- **Phase 3 model tiers, shaped by `claude -p` reality** (2026-06-23):
  - Each `claude -p` carries a ~11s process-startup floor (no API-key path on Max to avoid it). So the literal 3-tier (Haiku gate → Sonnet chat → Opus compose) would add a whole extra call's latency to chat for marginal gain. Folded gate+chat into ONE Haiku call; only a task escalates to a second (Opus) call.
  - Running brain calls in the project cwd makes claude -p load that project's MCP servers every time (~+5s). Run them in a bare cwd (`~/.claude-companion`, no .mcp.json) instead. Measured: 9s→4s api, 20s→15s wall.
  - Net on prod: chat ~10s (1 Haiku call), task ~22s (Haiku gate + Opus compose). The ~10s floor is inherent to claude -p; true-instant would need API access.
  - The brain's headless `claude -p` sub-sessions trigger the companion's OWN user-prompt hook (they show as `tty=?` user-prompts in the log/feed). Minor noise; could suppress later by tagging brain sessions.
  - Tradeoff: tasks pay a small Haiku gate tax vs Phase 2's single-Opus, but the common case (chat) drops from Opus to Haiku — the right call for an always-on orchestrator where chat dominates.
- **Phase 4 native iOS UI** lives in `~/apps/claude companion/` (separate Xcode project, fully native SwiftUI — NOT the React PWA in claude-companion/client). Integration points: WSFrame.swift (2 new frame cases), CompanionSocket.swift (SocketEvent + emit), AppState.swift (@Published orchestratorTurns/Proposals + apply cases + 4 methods), CompanionClient.swift (4 HTTP methods, withFailover pattern), Models.swift (OrchestratorTurn/Task structs), OrchestratorView.swift (new), ContentView.swift (top-bar button + sheet) (2026-06-23).
  - The socket GROUP's `default:` case forwards unknown SocketEvents unchanged → new event cases auto-propagate. But WSFrame.emit() and AppState.apply() are exhaustive switches (no default) → new enum cases MUST be handled there or it won't compile.
  - SourceKit single-file diagnostics report every cross-file type as "Cannot find type X in scope" (it can't see other files in the module) — these are noise. The real check is `xcodebuild -scheme "claude companion" -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' build CODE_SIGNING_ALLOWED=NO` — it compiled clean here, so the loop is closable without Xcode/a device.
  - The mobile-ux gate (frontend-mobile.md) applies to native SwiftUI too (STATIC mode). Found + fixed: input bar needs `.safeAreaInset(edge:.bottom)` not fixed padding; bar buttons need 44pt hit area even if visually smaller (`.frame(44).contentShape(Rectangle())`); TextField ≥16pt to avoid iOS auto-zoom; never `focused=true` during sheet entrance animation.
- **Phase 6a channels** (2026-07-19): `thread_id` was designed non-breaking (default `'main'`) so activating it was mostly plumbing the existing param through callers + a one-time `main→general` backfill. The one real bug class: a task's status/worker turns silently defaulted to General because `appendTurn`'s `threadId` defaults — every `orchAppendTurn` carrying a `taskId` must pass `task.threadId`. Test the real sqlite via `COMPANION_DB_PATH` (isolated file), never a mock. Channels are USER-CREATED (not auto-from-cwd) per Jeremie; dispatch falls back to the channel's bound cwd.
- **Phase 6b channels (iOS)** (2026-07-19): keep the flat `orchestratorTurns`/`orchestratorTasks` stores global and filter by `activeChannelId` in computed slices — but `loadOrchestratorThread` must MERGE (upsert by id), not replace, or switching channels drops the other channels' already-loaded history (the thread response only carries the active channel). Menu row selection: use `Toggle`, not `Button`+SF-symbol — the symbol swap is invisible to VoiceOver; Toggle gives the native checkmark + spoken "selected" for free (mobile-ux HIGH). SourceKit still cross-file-blind ("Cannot find type AppState/Theme…") — xcodebuild is the only real check, compiled clean.

- **`/model <id>` as text is picker-free, but always writes the new-session default** (2026-09-13, Claude Code 2.1.270, measured not recalled). Every successful set replies "and saved as your default for new sessions". Session-only scope lives exclusively behind the picker's `s to use this session only` hint — which `/api/dialog/key` already supports (it takes one literal char). So a phone model control has two branches, not one, and choosing the text form silently rewrites Jeremie's default. Model IDs accept both `opus` and `claude-opus-5[1m]`/`opus[1m]`; the `[1m]` suffix survives the short form.
- **`/effort <level>` is NOT unconditionally picker-free** (2026-09-13): when the conversation is cached for the current level it opens a "Change effort level?" yes/no confirm. Effort parity needs the dialog mirror as a fallback; model parity does not.
- **An open dialog eats the next injected line** (2026-09-13, found by accident during the Phase 12 experiment): with that effort confirm on screen, an injected `/model opus` landed in the picker and Enter confirmed the cursor row — the command never ran. `/api/inject` (`server/routes/api.ts:159`) checks registration and tty, clears the turn-end reason, and injects blind; `dialogWatcher.current()` already knows a dialog is open for that session key and is never consulted. Every phone-sent prompt arriving during a dialog silently answers the dialog. Filed on PRJ-OR1T; must land before Phase 12 sends more commands.

- **A fixed sleep after a synthetic keystroke is always a guess** (2026-09-13, Phase 14a). Three bugs in two days were the same shape: inject reading the pane before the redraw (Phase 13's accepted race), `/api/model/cancel` reporting `closed:false` on a cancel that worked, and `/api/model/open` returning `not_a_picker` with the picker on screen. The last one only appeared in **prod** — the isolated run passed — because `dialog-watch.ts` gates its pane capture on Claude Code's `~/.claude/sessions/<pid>.json` saying status `waiting`, and that file has its own cadence independent of the pane. Poll until the pane agrees (`settle()`, 250ms × 3s, both directions) and return what the last read actually saw. Never assert success from a timer.
- **`"<synthetic>"` is not a model** (2026-09-13). Claude Code writes it as `message.model` on messages it generated itself — a usage-limit notice, an interrupted turn. Found live on a session that had hit its Fable limit, where it was flowing into `Session.model` as if it were a real model id. Any reader of `message.model` must filter it.
- **An empty Claude Code input box is not blank** (2026-09-14): it renders a rotating placeholder, `Try "write a test for <filepath>"`. Anything reading the prompt line must treat that as empty — `lib/dialogs.ts` and now `lib/command-menu.ts` both do. Caught in prod after an isolated run passed, because the isolated session had already been typed into and a fresh one had not.
- **Escape does not clear Claude Code's input line** (2026-09-14): it closes whatever menu is open and leaves the text. `C-u` is the kill-line. An early attempt at command suggestions typed `/` on top of an existing `/` and got `//`, which matches nothing.
- **Claude Code's slash matching is fuzzy and ranked, not prefix-only** (2026-09-14): `/eff` → `/effort`, `/caveman:caveman`, `/marketing-psychology`. Mirror the ranking, never re-sort it — the ranking is the product.
- **`/help` enumerates; the `/` menu cannot** (2026-09-16): the menu renders a 2–5 row window, `/help`'s command tabs ~17 rows/page and scrollable. Three quirks to build around: Tab stops switching tabs once the list has focus (open `/help` fresh per tab); a batched 17-Down `send-keys` drops keys mid-repaint (press one at a time); the cursor walks to the bottom before the list scrolls (end on TWO unchanged pages, not one).
- **`@/absolute/path` in a prompt attaches a file, images included** (2026-09-16): Claude Code Reads it as part of the turn. Upload to the session's host, mention the path — no clipboard, no paste, works on Linux too.
- **The pane size is part of the protocol** (2026-09-18, Phase 16b bug on the Linux host): `spawnInTmuxDetached` created sessions with no client attached, so tmux sized them from `default-size` — 80x24. Claude Code sizes its dialogs to the pane, so `/help` listed **5 rows per page instead of ~17**, and the full-list scrape stepped a hardcoded `PAGE_ROWS = 17` Downs per page: 12 of every 17 commands were never rendered. Measured `208 in 111.5s` and `191 in 110.9s` against a real count of 356; `set -g default-size 220x60` in the host's tmux.conf alone took it to `356 in 42.4s`. Three rules out of it: (1) a detached spawn passes `-x/-y` itself, never inherits a machine's tmux.conf; (2) anything that pages a TUI steps by the rows it can COUNT on screen (`parseHelpPage(text).length`), never by a constant read off one terminal — a constant is a guess about someone else's window, the same family as "a fixed sleep is a guess about a redraw"; (3) **a dialog the companion opened is never the user's problem**: the /help overlay was mirrored to the phone as a dialog, marked the session waiting-on-a-dialog, and made every inject refuse "has a dialog open" for the two minutes the scrape ran — which reads, from the phone, as "cannot spawn a session". The in-flight scrape is now a process fact (`lib/command-scrape.ts`): the watcher skips it, and an inject aborts it (Escape + C-u, bounded wait) then delivers.
- **`/api/command/list` is a long request and the client's timeout is part of its contract** (2026-09-18): iOS `modelPost` times out at 60s, the server's worst case was ~112s, so the warm never landed and the phone re-fired it on every session activation — each retry driving the pane again. Server side now logs `rows/page` so a cramped pane shows up before the stopwatch does. iOS side (separate ship): raise that timeout above the server's worst case, or have the server answer `{warming:true}` immediately and push the list over the WS.
- **A bounded wait needs an answer, not just a log** (2026-09-18, review of the fix above): the first cut of `yieldPaneForInject` aborted the scrape, logged "(timed out)" and returned void. On timeout the flow was still held — and because the watcher skips a scraping session, `openDialogFor()` answered null, the `dialog_open` check passed, and the user's line was typed into the open /help modal. The very failure the abort existed to prevent, reached through the abort's own failure path. Three rules: a "get out of the way" call returns **whether it worked** (`busy_flow`, 409, on both inject paths — recoverable; typing into a modal is not); a guard that another subsystem suppresses (`dialog`) must be **outranked** by the fact that suppressed it, never fall through it; and the cleanup that releases a pane **verifies the pane** — poll until the overlay is actually on screen before Escaping it (an abort can beat the dialog's first paint, and an Escape into nothing lets the modal open behind the release), then confirm the input line is empty.
- **A cap in the wrong unit is the same bug as a step in the wrong unit** (2026-09-18): fixing `PAGE_ROWS = 17` → "count the rows on screen" left `MAX_PAGES = 40` next to it, which is ten screens on a Mac and a third of the list at 5 rows/page — 196 of 356, returned as a success and cached for an hour. A budget has to be expressed in the thing being counted (commands) and divided by what the pane can show, with a hard ceiling for the degenerate pane; and when the budget runs out the result says `incomplete` so nothing caches a prefix. Same shape one layer up: `isScraping` checked once at the top of `dialog-watch`'s `check()` still published a card for a scrape that started during either of its two awaits — a fact read before an await is a fact about the past.
- **A release with no verdict is an assertion nobody made** (2026-09-18, third review of the /help scrape): `closeHelpOverlay()` could answer `clean:false` — the overlay never came down — and the route's `finally { endFlow(key) }` released the claim anyway. `endFlow` carried no verdict, so every waiter resolved `freed:true`, `yieldPane` reported the pane free, and the inject typed into the modal that was still on screen. The check existed, ran, failed, was logged, and changed nothing. A cleanup that can fail must **hand its verdict to whoever is waiting** (`endFlow(key, {clean})` → `waitForFlow`/`abortScrape` resolve it; a timeout is still false), and the waiter treats a dirty release exactly like a timeout: `busy_flow`, 409.
- **Detect the overlay by the thing that is on EVERY tab** (2026-09-18): the /help overlay was detected with `helpTab()`, which matches `Browse default|custom commands`. But **/help opens on the General tab**, whose page is Shortcuts text with no such line — so for the whole ~2s open window (exactly where an abort lands) the detector was blind: the wait for the paint fell through, the Escape hit nothing, and the clean-check `!helpTab(text)` passed with Help up. Match the dialog's title row (`Help  General  Commands  Custom commands`) instead, which every tab renders. Same bullet, second half: **clean is a positive statement, never an absence of evidence** — no overlay AND a prompt line present AND empty. Reading "no text on the prompt line" as clean made a mid-repaint blank capture (which has no prompt line at all) a green light.
- **Every way a step can fail must reach the caching decision** (2026-09-18): `wrongTab` — a tab that bailed because its first page was not the tab we asked for, contributing zero commands — was excluded from the `incomplete` test, so a run where the custom tab never opened cached a **default-only list for an hour**: no skills, no project commands, on every phone pointed at that host. Partial is partial whatever made it partial.

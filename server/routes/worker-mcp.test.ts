import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearHookSecret, generateHookSecret, registerHookSecret, reloadPersistedHookSecrets, setLeadHookSecretsStore } from "../lib/agent-sandbox"
import { recordPeer } from "../lib/vault-guard"
import { createWorkerMcpHandler, relayWorkerReceipts } from "../lib/worker-mcp"
import { createWorkerSupervisor } from "../lib/worker-supervisor"
import { supervisorStateFile, syncWorkerTaskToSqld } from "../wiring/worker-mcp"
import { createWorkerMcpRoute } from "./worker-mcp"

describe("worker-mcp route and JSON-RPC 2.0 handler", () => {
  test("enforces loopback + brain/lead pid auth on /hooks/brain/workers-mcp, serves MCP tools, and forwards remote host calls", async () => {
    const home = join(tmpdir(), `worker-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    const repoDir = join(home, "claude-companion")
    mkdirSync(join(repoDir, ".git"), { recursive: true })

    const sup = createWorkerSupervisor({
      host: "zettlab",
      home,
      now: () => 1700000000000,
      uuid: () => "22222222-3333-4444-8555-666666666666",
      trust: () => {},
      reportJob: () => {},
      sh: async (_cmd, args) => {
        if (args.includes("worktree") && args.includes("add")) {
          const wtPath = args[args.indexOf("add") + (args.includes("-b") ? 4 : 2)]!
          mkdirSync(wtPath, { recursive: true })
        }
        return { ok: true, out: "origin/main\n", err: "", code: 0 }
      },
      spawnWorker(opts) {
        queueMicrotask(() => {
          opts.onStdoutLine(JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "DONE https://github.com/jaubut/claude-companion/pull/311",
          }))
          opts.onExit(0, null)
        })
        return { pid: 5151, kill() {} }
      },
    })

    const forwarded: Array<{ url: string; auth: string | null; body: unknown }> = []
    const mcp = createWorkerMcpHandler({
      supervisor: sup,
      localHost: "zettlab",
      resolvePeer(host) {
        if (host === "mac") return { url: "http://100.64.0.2:4245", token: "mac-peer-token" }
        return null
      },
      fetchPeer: (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input)
        const headers = new Headers(init?.headers)
        const parsed = JSON.parse(String(init?.body ?? "{}"))
        forwarded.push({ url: u, auth: headers.get("authorization"), body: parsed })
        return Response.json({
          jsonrpc: "2.0",
          id: parsed.id ?? 1,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, host: "mac", tasks: [] }) }],
            structuredContent: { ok: true, host: "mac", tasks: [] },
          },
        })
      }) as typeof fetch,
    })

    let enabled = true
    const route = createWorkerMcpRoute({
      mcp,
      enabled: () => enabled,
      wiring: {
        status: () => ({
          state: "up",
          sessionKey: "brain-key",
          since: 1,
          restarts: 0,
          host: "zettlab",
          activity: null,
        }),
      },
      sessions: () => [
        {
          key: "brain-key",
          sessionId: "brain-sid",
          pid: "9001",
          cwd: "/home/aubut/claude-companion/brain",
          taskId: "brain",
          startedAt: 1,
          lastSeenAt: 1,
        },
        {
          key: "lead-key",
          sessionId: "lead-sid",
          pid: "9002",
          cwd: "/home/aubut/leads/claude-companion",
          taskId: "lead-claude-companion",
          startedAt: 1,
          lastSeenAt: 1,
        },
      ],
    })

    function makeHookReq(body: unknown, headers: Record<string, string>, ip = "127.0.0.1"): Request {
      const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      })
      recordPeer(req, ip)
      return req
    }

    try {
      // Non-loopback peer is refused (403)
      const nonLoop = await route(
        makeHookReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9001" }, "100.64.0.9"),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(nonLoop?.status).toBe(403)

      // Refused when brainEnabled() is false (403 brain_disabled)
      enabled = false
      const disabledRes = await route(
        makeHookReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9001" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(disabledRes?.status).toBe(403)
      enabled = true

      // Wrong pid is refused (403)
      const wrongPid = await route(
        makeHookReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9999" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(wrongPid?.status).toBe(403)

      // Verified brain session lists all 4 Inverted MCP tools
      const listRes = await route(
        makeHookReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9001" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(listRes?.status).toBe(200)
      const listJson = await listRes!.json() as { result: { tools: Array<{ name: string }> } }
      expect(listJson.result.tools.map((t) => t.name)).toEqual([
        "dispatch_task",
        "await_task",
        "interrupt_task",
        "get_task",
        "list_tasks",
      ])

      // Verified repo lead session (`lead-claude-companion`) can dispatch_task and await_task
      const dispRes = await route(
        makeHookReq({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "dispatch_task",
            arguments: {
              task_id: "task-mcp-1",
              repo: "claude-companion",
              prompt: "Ship worker mcp",
            },
          },
        }, { "X-Companion-Task-Id": "lead-claude-companion", "X-Companion-Pid": "9002" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(dispRes?.status).toBe(200)

      const awaitRes = await route(
        makeHookReq({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "await_task",
            arguments: {
              task_id: "task-mcp-1",
              wait_ms: 5000,
            },
          },
        }, { "X-Companion-Task-Id": "lead-claude-companion", "X-Companion-Pid": "9002" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(awaitRes?.status).toBe(200)
      const awaitJson = await awaitRes!.json() as { result: { structuredContent: { ok: boolean; task: { status: string; prUrl: string } } } }
      expect(awaitJson.result.structuredContent.ok).toBe(true)
      expect(awaitJson.result.structuredContent.task.status).toBe("completed")
      expect(awaitJson.result.structuredContent.task.prUrl).toBe("https://github.com/jaubut/claude-companion/pull/311")

      // Remote host delegation (`host: "mac"`) forwards to peer `/api/mcp/workers` with Bearer token
      const remoteRes = await route(
        makeHookReq({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "list_tasks",
            arguments: { host: "mac" },
          },
        }, { "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9001" }),
        new URL("http://127.0.0.1:4245/hooks/brain/workers-mcp"),
      )
      expect(remoteRes?.status).toBe(200)
      expect(forwarded).toHaveLength(1)
      expect(forwarded[0]!.url).toBe("http://100.64.0.2:4245/api/mcp/workers")
      expect(forwarded[0]!.auth).toBe("Bearer mac-peer-token")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("dispatch_task carries the claim to the supervisor and to a peer, and answers its status, never the claim", async () => {
    const CLAIM = "hc1.0123abcd.turn-1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    const got: Array<Record<string, unknown>> = []
    const supervisor = {
      dispatchTask: async (input: Record<string, unknown>) => { got.push(input); return { ok: true, task: { taskId: input.taskId }, claim: "verified" } },
    } as unknown as Parameters<typeof createWorkerMcpHandler>[0]["supervisor"]
    const forwarded: unknown[] = []
    const mcp = createWorkerMcpHandler({
      supervisor, localHost: "zettlab",
      resolvePeer: (host) => host === "mac" ? { url: "http://100.64.0.2:4245", token: "t" } : null,
      fetchPeer: (async (_u: string | URL | Request, init?: RequestInit) => {
        forwarded.push(JSON.parse(String(init?.body)))
        return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ok: true } } })
      }) as typeof fetch,
    })
    const args = { task_id: "t-1", repo: "claude-companion", prompt: "P", claim: CLAIM }
    const local = await mcp.callTool(1, "dispatch_task", args) as { result: { structuredContent: Record<string, unknown> } }
    expect(got[0]).toMatchObject({ taskId: "t-1", repo: "claude-companion", claim: CLAIM })
    // the stored-claim flag is server-only (routes/api.ts): a tool call can't set it
    await mcp.callTool(3, "dispatch_task", { task_id: "t-2", repo: "claude-companion", prompt: "P", inheritClaim: true, inherit_claim: true })
    expect(got[1]).not.toHaveProperty("inheritClaim")
    expect(local.result.structuredContent).toMatchObject({ ok: true, claim: "verified" })
    expect(JSON.stringify(local)).not.toContain(CLAIM)
    await mcp.callTool(2, "dispatch_task", { ...args, host: "mac" })
    expect(forwarded[0]).toMatchObject({ params: { name: "dispatch_task", arguments: { ...args, host: "local" } } })
  })

  test("syncWorkerTaskToSqld: a claim-bound worker syncs dispatch_status; the PR url is left to the claim-checked link; an unbound one writes nothing", async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = []
    const exec = async (sql: string, args: unknown[] = []) => {
      calls.push({ sql, args })
      return { rows: [], affected: 1 }
    }
    const pr = "https://github.com/jaubut/le-brouemont-maquette/pull/8"
    // a dispatch under a borrowed id (no verified claim) never touches that row
    const borrowed = "79b0c0ac1e6f866189c3dbd821fb8f85"
    for (const status of ["running", "completed", "failed"] as const) await syncWorkerTaskToSqld({ taskId: borrowed, status, prUrl: pr, error: "x" }, false, exec)
    expect(calls).toEqual([])

    const taskId = "89b0c0ac1e6f866189c3dbd821fb8f85"
    await syncWorkerTaskToSqld({ taskId, status: "running", prUrl: null, error: null }, true, exec)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain("dispatch_status = 'running'")
    await syncWorkerTaskToSqld({ taskId, status: "running", prUrl: pr, error: null }, true, exec)
    await syncWorkerTaskToSqld({ taskId, status: "completed", prUrl: pr, error: null }, true, exec)
    expect(calls.at(-1)!.sql).toContain("dispatch_status = 'completed'")
    for (const c of calls) {
      expect(c.sql).not.toContain("dispatch_pr_url")
      expect(c.args).not.toContain(pr)
    }
  })


  test("a Mac worker's receipt survives a Mac restart and a brain outage, and posts exactly once (742990dd, fd0fea0d)", async () => {
    const macHome = join(tmpdir(), `worker-receipt-mac-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    const brainHome = join(tmpdir(), `worker-receipt-brain-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(join(macHome, "claude-companion", ".git"), { recursive: true })
    mkdirSync(join(brainHome, "claude-companion", ".git"), { recursive: true })
    const spawned: Array<Parameters<NonNullable<Parameters<typeof createWorkerSupervisor>[0]["spawnWorker"]>>[0]> = []
    const supOn = (home: string) => createWorkerSupervisor({
      host: "mac", home, now: () => 1700000000000, uuid: () => "aaaa1111-2222-4333-8444-555555555555", trust: () => {}, reportJob: () => {},
      sh: async (_cmd, args) => {
        if (args.includes("worktree") && args.includes("add")) mkdirSync(args[args.indexOf("add") + (args.includes("-b") ? 4 : 2)]!, { recursive: true })
        return { ok: true, out: "origin/main\n", err: "", code: 0 }
      },
      spawnWorker: (opts) => { spawned.push(opts); return { pid: 0, kill() {} } },
    })
    const result = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text })
    try {
      // Mac: no brain here. One turn finishes, one has reported but not exited, one is mid-work, then Companion restarts.
      const mac1 = supOn(macHome)
      await mac1.dispatchTask({ taskId: "742990dd", repo: "claude-companion", prompt: "Granby v6" })
      spawned[0]!.onStdoutLine(result("v6 ready: https://frame.io/v6"))
      spawned[0]!.onExit(0, null)
      await mac1.dispatchTask({ taskId: "fd0fea0d", repo: "claude-companion", prompt: "Granby v8" })
      spawned[1]!.onStdoutLine(result("v8 ready: https://frame.io/v8"))
      await mac1.dispatchTask({ taskId: "256a637a", repo: "claude-companion", prompt: "Cold rounds" })
      expect(mac1.pendingReceipts().map((r) => r.task.taskId)).toEqual(["742990dd"])

      const mac2 = supOn(macHome) // restart
      expect(mac2.pendingReceipts().map((r) => [r.task.taskId, r.task.status])).toEqual([
        ["742990dd", "completed"], ["fd0fea0d", "completed"], ["256a637a", "interrupted"],
      ])
      expect(supOn(macHome).pendingReceipts()).toHaveLength(3) // a reload never enqueues twice

      // Brain host (Zettlab) pulls the Mac outbox over the peer link.
      const macMcp = createWorkerMcpHandler({ supervisor: mac2, localHost: "mac" })
      let peerDown = true
      let dropAck = false
      const brainMcp = createWorkerMcpHandler({
        supervisor: supOn(brainHome), localHost: "zettlab",
        resolvePeer: (h) => h === "mac" ? { url: "http://100.64.0.2:4245", token: "t" } : null,
        fetchPeer: (async (_u: string | URL | Request, init?: RequestInit) => {
          if (peerDown) throw new Error("connect ECONNREFUSED")
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          if (dropAck && (body.params as { name: string }).name === "ack_receipts") { dropAck = false; return new Response("", { status: 502 }) }
          return Response.json(await macMcp.handleRpc(body))
        }) as typeof fetch,
      })
      const thread: string[] = []
      const keys = new Set<string>()
      const relay = () => relayWorkerReceipts({
        mcp: brainMcp, hosts: ["local", "mac"], delivered: { has: (k) => keys.has(k), add: (k) => { keys.add(k) } },
        deliver: async (text) => { thread.push(text); return true },
      })

      expect(await relay()).toBe(0) // Mac unreachable: kept
      expect(mac2.pendingReceipts()).toHaveLength(3)
      peerDown = false
      dropAck = true
      expect(await relay()).toBe(3) // posted, but the ack is lost
      expect(mac2.pendingReceipts()).toHaveLength(3)
      expect(await relay()).toBe(0) // no double post; acked now
      expect(mac2.pendingReceipts()).toEqual([])
      expect(supOn(macHome).pendingReceipts()).toEqual([]) // the ack is on disk
      expect(thread).toHaveLength(3)
      expect(thread[0]).toStartWith("completed [742990dd]")
      expect(thread[0]).toContain("bin/worker get --task 742990dd --host mac")
      expect(thread[1]).toContain("v8 ready: https://frame.io/v8")
      expect(thread[2]).toStartWith("blocked [256a637a]")
      expect(thread[2]).toContain("server restarted while task was running")
    } finally {
      rmSync(macHome, { recursive: true, force: true })
      rmSync(brainHome, { recursive: true, force: true })
    }
  })

  test("a peer receipt with a non-string field is skipped, never stalls the relay", async () => {
    const good = { id: "ok#1@1", at: 1, latest: null, note: "No PR, and 2 uncommitted change(s) left in /wt: worktree kept.", task: { taskId: "aaaa1111", repo: "claude-companion", title: "T", status: "completed", step: null, prUrl: null, result: "done", error: null } }
    const bad = { ...good, id: "bad#1@1", task: { ...good.task, result: 42 } }
    const mcp = { callTool: async (_t: unknown, name: string) => ({ result: name === "pending_receipts" ? { structuredContent: { ok: true, receipts: [bad, good] } } : {} }) }
    const thread: string[] = []
    const posted = await relayWorkerReceipts({
      mcp: mcp as unknown as Parameters<typeof relayWorkerReceipts>[0]["mcp"], hosts: ["mac"],
      delivered: { has: () => false, add: () => {} }, deliver: async (text) => { thread.push(text); return true },
    })
    expect(posted).toBe(1)
    expect(thread[0]).toStartWith("completed [aaaa1111]")
    expect(thread[0]).toContain("worktree kept") // the worker host's note reaches the brain
  })

  test("the brain/lead hook route refuses the receipt relay's tools", async () => {
    const route = createWorkerMcpRoute({
      mcp: { handleRpc: async () => { throw new Error("must not reach the handler") } } as unknown as NonNullable<Parameters<typeof createWorkerMcpRoute>[0]>["mcp"],
      enabled: () => true,
      wiring: { status: () => ({ state: "up", sessionKey: "k", since: 1, restarts: 0, host: "zettlab", activity: null }) },
      sessions: () => [{ key: "k", sessionId: "s", pid: "9001", cwd: "/b", taskId: "brain", startedAt: 1, lastSeenAt: 1 }],
    })
    const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Companion-Task-Id": "brain", "X-Companion-Pid": "9001" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ack_receipts", arguments: { ids: ["x"] } } }),
    })
    recordPeer(req, "127.0.0.1")
    expect((await route(req, new URL(req.url)))?.status).toBe(403)
  })

  test("brain guard accepts a caller pid descending from the registered wrapper pid (systemd-run scope)", async () => {
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" })
    try {
      const route = createWorkerMcpRoute({
        mcp: { handleRpc: async () => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } } }) } as unknown as Parameters<typeof createWorkerMcpRoute>[0] extends { mcp?: infer M } ? M : never,
        enabled: () => true,
        wiring: { status: () => ({ state: "up", sessionKey: "brain-key", since: 1, restarts: 0, host: "zettlab", activity: null }) },
        // The registered pid stands in for the systemd-run wrapper; the spawned child plays the turn's agent process.
        sessions: () => [{ key: "brain-key", sessionId: "brain-sid", pid: String(process.pid), cwd: "/b", taskId: "brain", startedAt: 1, lastSeenAt: 1 }],
      })
      const call = (pid: string) => {
        const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Companion-Task-Id": "brain", "X-Companion-Pid": pid },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } }),
        })
        recordPeer(req, "127.0.0.1")
        return route(req, new URL(req.url))
      }
      expect((await call(String(child.pid)))?.status).toBe(200)
      expect((await call("1"))?.status).toBe(403)
    } finally {
      child.kill()
    }
  })

  test("hook guard rejects X-Companion-Sandbox: 1 spoofing (403) and authenticates brain + lead callers with X-Companion-Hook-Secret", async () => {
    const brainSecret = generateHookSecret()
    const leadSecret = generateHookSecret()
    registerHookSecret("brain", brainSecret, "brain-sid")
    registerHookSecret("lead-claude-companion", leadSecret)
    try {
      const route = createWorkerMcpRoute({
        mcp: { handleRpc: async () => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } } }) } as unknown as Parameters<typeof createWorkerMcpRoute>[0] extends { mcp?: infer M } ? M : never,
        enabled: () => true,
        wiring: { status: () => ({ state: "up", sessionKey: "brain-key", since: 1, restarts: 0, host: "zettlab", activity: null }) },
        sessions: () => [
          { key: "brain-key", sessionId: "brain-sid", pid: String(process.pid), cwd: "/b", taskId: "brain", startedAt: 1, lastSeenAt: 1 },
          { key: "lead-key", sessionId: "lead-sid", pid: "9002", cwd: "/l", taskId: "lead-claude-companion", startedAt: 1, lastSeenAt: 1 },
        ],
      })
      const call = (headers: Record<string, string>) => {
        const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } }),
        })
        recordPeer(req, "127.0.0.1")
        return route(req, new URL(req.url))
      }
      // Spoofing brain + pid 1 + X-Companion-Sandbox: 1 without valid secret MUST return 403
      expect((await call({ "X-Companion-Task-Id": "brain", "X-Companion-Pid": "1", "X-Companion-Sandbox": "1" }))?.status).toBe(403)
      // Matching OS pid alone is refused when an active hook secret is registered
      expect((await call({ "X-Companion-Task-Id": "brain", "X-Companion-Pid": String(process.pid) }))?.status).toBe(403)
      // Wrong secret is refused
      expect((await call({ "X-Companion-Task-Id": "brain", "X-Companion-Pid": "2", "X-Companion-Hook-Secret": "bad-secret" }))?.status).toBe(403)
      // Valid secret succeeds even with namespace pid 2
      expect((await call({ "X-Companion-Task-Id": "brain", "X-Companion-Pid": "2", "X-Companion-Hook-Secret": brainSecret }))?.status).toBe(200)

      // Lead spoofing with X-Companion-Sandbox: 1 returns 403; valid lead secret succeeds
      expect((await call({ "X-Companion-Task-Id": "lead-claude-companion", "X-Companion-Pid": "1", "X-Companion-Sandbox": "1" }))?.status).toBe(403)
      expect((await call({ "X-Companion-Task-Id": "lead-claude-companion", "X-Companion-Pid": "2", "X-Companion-Hook-Secret": brainSecret }))?.status).toBe(403)
      expect((await call({ "X-Companion-Task-Id": "lead-claude-companion", "X-Companion-Pid": "2", "X-Companion-Hook-Secret": leadSecret }))?.status).toBe(200)
    } finally {
      clearHookSecret("brain", { sessionId: "brain-sid", secret: brainSecret })
      clearHookSecret("lead-claude-companion", { secret: leadSecret })
    }
  })

  test("hook guard without a registered secret still rejects X-Companion-Sandbox: 1 spoofing with pid 1", async () => {
    const route = createWorkerMcpRoute({
      mcp: { handleRpc: async () => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } } }) } as unknown as Parameters<typeof createWorkerMcpRoute>[0] extends { mcp?: infer M } ? M : never,
      enabled: () => true,
      wiring: { status: () => ({ state: "up", sessionKey: "brain-key", since: 1, restarts: 0, host: "zettlab", activity: null }) },
      sessions: () => [{ key: "brain-key", sessionId: "brain-sid-no-secret", pid: String(process.pid), cwd: "/b", taskId: "brain", startedAt: 1, lastSeenAt: 1 }],
    })
    const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Companion-Task-Id": "brain", "X-Companion-Pid": "1", "X-Companion-Sandbox": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } }),
    })
    recordPeer(req, "127.0.0.1")
    expect((await route(req, new URL(req.url)))?.status).toBe(403)
  })

  test("surviving detached lead-<repo> remains authorized on /hooks/brain/workers-mcp after Companion restart via persisted 0600 secret store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-lead-restart-"))
    const storeFile = join(dir, "lead-hook-secrets.json")
    const leadSecret = generateHookSecret()
    setLeadHookSecretsStore(storeFile)
    try {
      registerHookSecret("lead-claude-companion", leadSecret)

      // Simulate Companion restart: wipe in-memory map, then re-point at persisted store
      reloadPersistedHookSecrets(null)
      setLeadHookSecretsStore(storeFile)

      const route = createWorkerMcpRoute({
        mcp: { handleRpc: async () => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } } }) } as unknown as Parameters<typeof createWorkerMcpRoute>[0] extends { mcp?: infer M } ? M : never,
        enabled: () => true,
        wiring: { status: () => ({ state: "up", sessionKey: "brain-key", since: 1, restarts: 0, host: "zettlab", activity: null }) },
        sessions: () => [
          { key: "lead-key", sessionId: "lead-sid", pid: "9002", cwd: "/l", taskId: "lead-claude-companion", startedAt: 1, lastSeenAt: 1 },
        ],
      })
      const call = (secret: string) => {
        const req = new Request("http://127.0.0.1:4245/hooks/brain/workers-mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Companion-Task-Id": "lead-claude-companion",
            "X-Companion-Pid": "2",
            "X-Companion-Hook-Secret": secret,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } }),
        })
        recordPeer(req, "127.0.0.1")
        return route(req, new URL(req.url))
      }

      // Surviving detached lead succeeds across restart with its original hook secret
      expect((await call(leadSecret))?.status).toBe(200)
      expect((await call("wrong"))?.status).toBe(403)

      // Once cleared (lead stopped/reaped), its old hook secret is rejected
      clearHookSecret("lead-claude-companion")
      expect((await call(leadSecret))?.status).toBe(403)
    } finally {
      setLeadHookSecretsStore(undefined)
      reloadPersistedHookSecrets(null)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test("only the live server loads the real worker state file (a worker's own test run must not SIGTERM workers)", () => {
  const real = join("/h", ".claude", "state", "companion-worker-tasks.json")
  expect(supervisorStateFile({}, "/h")).toBe(real)
  expect(supervisorStateFile({ NODE_ENV: "test" }, "/h")).not.toBe(real)
  expect(supervisorStateFile({ DISPATCH_WORKER: "1" }, "/h")).not.toBe(real)
})

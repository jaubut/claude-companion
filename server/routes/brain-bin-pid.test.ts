import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const BRAIN_BIN_DIR = join(import.meta.dir, "../../brain/bin")

const SAMPLE_ARGS: Record<string, string[]> = {
  deploy: ["--repo", "claude-config", "--reason", "pid walk test"],
  dispatch: ["--turn", "t1", "--note", "projects/dash", "--repo", "claude-companion", "--prompt", "test"],
  lead: ["claude-companion"],
  "load-skill": ["cso"],
  media: ["https://example.com/demo"],
  "pr-close": ["--repo", "jaubut/claude-companion", "--pr", "1", "--reason", "dead"],
  "pr-merge": ["--repo", "jaubut/claude-companion", "--pr", "1", "--reason", "routine"],
  "pr-update-branch": ["--repo", "jaubut/claude-companion", "--pr", "1", "--reason", "behind main"],
  propose: ["--turn", "t1", "--note", "projects/dash", "--prompt", "test"],
  sessions: ["list"],
  "task-cancel": ["--task", "goodtask", "--reason", "obsolete"],
  thread: ["ping"],
  todo: ["--turn", "t1", "--note", "PRJ-TEST", "--text", "follow up"],
  ui: ["custom", "--json", "{}"],
  worker: ["list"],
}

function listBrainBinExecutables(): string[] {
  return readdirSync(BRAIN_BIN_DIR)
    .filter((name) => {
      const st = statSync(join(BRAIN_BIN_DIR, name))
      return st.isFile() && (st.mode & 0o111) !== 0
    })
    .sort()
}

describe("brain/bin/* caller PID walk", () => {
  let shimDir = ""
  let server: ReturnType<typeof Bun.serve>
  const receivedHeaders = new Map<string, Headers>()
  const midPid = process.pid === 41000 ? "41001" : "41000"
  const agyPid = process.pid === 77777 ? "77778" : "77777"

  beforeAll(() => {
    shimDir = mkdtempSync(join(tmpdir(), "cc-brain-bin-ps-"))
    const psPath = join(shimDir, "ps")
    writeFileSync(
      psPath,
      `#!/bin/sh
field=""
target=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) field="$2"; shift 2 ;;
    -p) target="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$field:$target" in
  comm=:"$FAKE_SHELL_PID") echo "bash" ;;
  ppid=:"$FAKE_SHELL_PID") echo "$FAKE_MID_PID" ;;
  comm=:"$FAKE_MID_PID") echo "node" ;;
  ppid=:"$FAKE_MID_PID") echo "$FAKE_AGENT_PID" ;;
  comm=:"$FAKE_AGENT_PID") echo "$FAKE_AGENT_COMM" ;;
  ppid=:"$FAKE_AGENT_PID") echo "1" ;;
  *) exit 1 ;;
esac
`,
    )
    chmodSync(psPath, 0o755)

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const tag = req.headers.get("x-test-bin") ?? new URL(req.url).pathname
        receivedHeaders.set(tag, req.headers)
        await req.text()
        return Response.json({ ok: true })
      },
    })
  })

  afterAll(() => {
    server.stop(true)
    if (shimDir) rmSync(shimDir, { recursive: true, force: true })
  })

  test("every file in brain/bin/ is executable and matches *claude*|*codex*|*gemini*|*agy* in its PID walk", () => {
    const allEntries = readdirSync(BRAIN_BIN_DIR)
      .filter((name) => statSync(join(BRAIN_BIN_DIR, name)).isFile())
      .sort()
    const executables = listBrainBinExecutables()
    expect(executables).toEqual(allEntries)
    expect(executables.length).toBeGreaterThanOrEqual(15)

    const pidFnRe =
      /^\s*(?:claude_pid|caller_pid)\(\)\s*\{[\s\S]*?case\s+"\$comm"\s+in[\s\S]*?\*claude\*\|\*codex\*\|\*gemini\*\|\*agy\*\)[\s\S]*?\n\}/m

    for (const name of executables) {
      const src = readFileSync(join(BRAIN_BIN_DIR, name), "utf8")
      expect(src).toMatch(pidFnRe)
      expect(src).toMatch(/X-Companion-Pid:\s*\$\((?:claude_pid|caller_pid)\)/)
      expect(src).toContain("X-Companion-Hook-Secret:")
      expect(src).not.toContain("X-Companion-Sandbox")
    }
  })

  test("every executable in brain/bin/ resolves an agy ancestor PID instead of bash PPID over loopback HTTP", async () => {
    const executables = listBrainBinExecutables()
    expect(Object.keys(SAMPLE_ARGS).sort()).toEqual(executables)

    await Promise.all(
      executables.map(async (name) => {
        const args = SAMPLE_ARGS[name]
        expect(args).toBeDefined()
        const proc = Bun.spawn([join(BRAIN_BIN_DIR, name), ...(args ?? [])], {
          env: {
            ...process.env,
            PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            COMPANION_URL: `http://127.0.0.1:${server.port}/${name}`,
            COMPANION_TASK_ID: "",
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
            FAKE_SHELL_PID: String(process.pid),
            FAKE_MID_PID: midPid,
            FAKE_AGENT_PID: agyPid,
            FAKE_AGENT_COMM: "agy",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        if (code !== 0) {
          throw new Error(`brain/bin/${name} exited with ${code}: stdout=${out} stderr=${err}`)
        }
      }),
    )

    for (const name of executables) {
      const matchedEntry = [...receivedHeaders.entries()].find(([pathname]) => pathname.startsWith(`/${name}/hooks/brain/`))
      expect(matchedEntry).toBeDefined()
      const headers = matchedEntry?.[1]
      expect(headers?.get("x-companion-pid")).toBe(agyPid)
      expect(headers?.get("x-companion-pid")).not.toBe(String(process.pid))
      expect(headers?.get("x-companion-task-id")).toBe("brain")
    }
  })

  test("falls back to immediate PPID when no claude/codex/gemini/agy ancestor is present", async () => {
    receivedHeaders.clear()
    const proc = Bun.spawn([join(BRAIN_BIN_DIR, "thread"), "ping"], {
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        COMPANION_URL: `http://127.0.0.1:${server.port}/fallback`,
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
        FAKE_SHELL_PID: String(process.pid),
        FAKE_MID_PID: midPid,
        FAKE_AGENT_PID: agyPid,
        FAKE_AGENT_COMM: "zsh",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await proc.exited).toBe(0)
    const headers = receivedHeaders.get("/fallback/hooks/brain/thread")
    expect(headers?.get("x-companion-pid")).toBe(String(process.pid))
  })

  test("every executable in brain/bin/ forwards COMPANION_HOOK_SECRET as X-Companion-Hook-Secret and never sends X-Companion-Sandbox", async () => {
    receivedHeaders.clear()
    const secret = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
    const executables = listBrainBinExecutables()
    await Promise.all(
      executables.map(async (name) => {
        const proc = Bun.spawn([join(BRAIN_BIN_DIR, name), ...(SAMPLE_ARGS[name] ?? [])], {
          env: {
            ...process.env,
            PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            COMPANION_URL: `http://127.0.0.1:${server.port}/sec-${name}`,
            COMPANION_TASK_ID: "",
            COMPANION_HOOK_SECRET: secret,
            SANDBOX_RUNTIME: "1",
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
            FAKE_SHELL_PID: String(process.pid),
            FAKE_MID_PID: midPid,
            FAKE_AGENT_PID: agyPid,
            FAKE_AGENT_COMM: "agy",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(await proc.exited).toBe(0)
      }),
    )

    for (const name of executables) {
      const matchedEntry = [...receivedHeaders.entries()].find(([pathname]) => pathname.startsWith(`/sec-${name}/hooks/brain/`))
      expect(matchedEntry).toBeDefined()
      expect(matchedEntry?.[1].get("x-companion-hook-secret")).toBe(secret)
      expect(matchedEntry?.[1].get("x-companion-sandbox")).toBeNull()
    }
  })
})

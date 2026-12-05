import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TlsSqldUnreachable, sqldExec, sqldQuery, tlsSqldEnv } from "./tls-sqld"

// sqldExec (P2 guarded writes) reads affected_row_count; errors stay generic.

const realFetch = globalThis.fetch
const ENV_KEYS = ["TLS_SQLD_AUTH_TOKEN", "TURSO_AUTH_TOKEN", "TLS_SQLD_DATABASE_URL", "TURSO_DATABASE_URL", "HOME"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

beforeEach(() => {
  // No test in this file may read the real ~/.config/tls-agent: HOME is always an empty temp dir
  // unless a test points it at its own fixture via agentHome().
  process.env.HOME = mkdtempSync(join(tmpdir(), "cc-sqld-nohome-"))
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const k of ENV_KEYS) {
    const v = savedEnv[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function respond(body: unknown, status = 200): void {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
}

const OK_BODY = { results: [{ type: "ok", response: { result: { cols: [], rows: [], affected_row_count: 0 } } }, { type: "ok" }] }

test("sqldExec returns rows and the affected row count", async () => {
  process.env.TLS_SQLD_AUTH_TOKEN = "test-token"
  respond({ results: [{ type: "ok", response: { result: { cols: [], rows: [], affected_row_count: 1 } } }, { type: "ok" }] })
  expect(await sqldExec("UPDATE tasks SET x = ? WHERE id = ?", ["a", "b"])).toEqual({ rows: [], affected: 1 })
  respond({ results: [{ type: "ok", response: { result: { cols: [{ name: "n" }], rows: [[{ type: "integer", value: "3" }]] } } }] })
  expect(await sqldQuery("SELECT 3 AS n", [])).toEqual([{ n: 3 }])
})

test("a failed statement or HTTP error is a generic TlsSqldUnreachable (no SQL in the message)", async () => {
  process.env.TLS_SQLD_AUTH_TOKEN = "test-token"
  respond({ results: [{ type: "error", error: { message: "no such table" } }] })
  const err = await sqldExec("UPDATE secret_sql", []).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(TlsSqldUnreachable)
  expect((err as Error).message).not.toContain("secret_sql")
  respond({}, 500)
  expect(await sqldExec("UPDATE x", []).catch((e: unknown) => (e as Error).message)).toBe("tls-sqld unreachable: http 500")
})

test("tlsSqldEnv: the new name wins, the legacy name still works, unset falls through", () => {
  process.env.TLS_SQLD_DATABASE_URL = "https://new-name"
  process.env.TURSO_DATABASE_URL = "https://old-name"
  expect(tlsSqldEnv("url")).toBe("https://new-name")
  delete process.env.TLS_SQLD_DATABASE_URL
  expect(tlsSqldEnv("url")).toBe("https://old-name")
  delete process.env.TURSO_DATABASE_URL
  expect(tlsSqldEnv("url")).toBeUndefined()
  process.env.TLS_SQLD_TEST_REQUIRED = "1"
  expect(tlsSqldEnv("testRequired")).toBe("1")
  delete process.env.TLS_SQLD_TEST_REQUIRED
  process.env.TURSO_TEST_REQUIRED = "yes"
  expect(tlsSqldEnv("testRequired")).toBe("yes")
  delete process.env.TURSO_TEST_REQUIRED
})

// The token chain is env:TLS_SQLD → file:TLS_SQLD → env:TURSO → file:TURSO. The agent-file cache is
// module state, so every case below first forces a 401 re-read under its own HOME (the only reset),
// then asserts the Bearer that goes out. HOME is always a temp dir: the real agent file is never read.
function agentHome(files: Record<string, string>): void {
  const home = mkdtempSync(join(tmpdir(), "cc-sqld-home-"))
  mkdirSync(join(home, ".config", "tls-agent"), { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(home, ".config", "tls-agent", name), body)
  process.env.HOME = home
}

async function primeAgentCache(): Promise<void> {
  process.env.TLS_SQLD_AUTH_TOKEN = "prime"
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch
  await sqldExec("SELECT 1", []).catch(() => {}) // the 401 drops and re-reads the agent-file cache under this HOME
  delete process.env.TLS_SQLD_AUTH_TOKEN
}

function captureBearer(seen: string[], status = 401): void {
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization") ?? "")
    return new Response("{}", { status })
  }) as unknown as typeof fetch
}

test("token: legacy env alone still authenticates", async () => {
  agentHome({})
  await primeAgentCache()
  process.env.TURSO_AUTH_TOKEN = "legacy-env"
  const seen: string[] = []
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization") ?? "")
    return new Response(JSON.stringify(OK_BODY), { status: 200 })
  }) as unknown as typeof fetch
  await sqldExec("SELECT 1", [])
  expect(seen).toEqual(["Bearer legacy-env"])
})

test("token: a fresh TLS_SQLD_* in the agent file beats a stale legacy env export (H2)", async () => {
  agentHome({ "secrets.env": "TLS_SQLD_AUTH_TOKEN=file-new\n" })
  await primeAgentCache()
  process.env.TURSO_AUTH_TOKEN = "stale-legacy-env"
  const seen: string[] = []
  captureBearer(seen)
  await sqldExec("SELECT 1", []).catch(() => {})
  expect(seen).toEqual(["Bearer file-new"]) // never the stale legacy env value, no hard-401 loop
})

test("token: the new env name beats a legacy agent-file token", async () => {
  agentHome({ env: "TURSO_AUTH_TOKEN=file-old\n" })
  await primeAgentCache()
  process.env.TLS_SQLD_AUTH_TOKEN = "env-new"
  const seen: string[] = []
  captureBearer(seen)
  const err = await sqldExec("SELECT 1", []).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(TlsSqldUnreachable) // no fresher token on the re-read: no retry
  expect(seen).toEqual(["Bearer env-new"])
})

test("token: with both names in the agent files the new name wins in any order, any file (H1)", async () => {
  for (const files of [
    { env: "TURSO_AUTH_TOKEN=old\nTLS_SQLD_AUTH_TOKEN=new\n" },
    { env: "TLS_SQLD_AUTH_TOKEN=new\nTURSO_AUTH_TOKEN=old\n" },
    { env: "TURSO_AUTH_TOKEN=old\n", "secrets.env": "TLS_SQLD_AUTH_TOKEN=new\n" },
    { env: "TLS_SQLD_AUTH_TOKEN=new\n", "secrets.env": "TURSO_AUTH_TOKEN=old\n" },
  ] as Record<string, string>[]) {
    agentHome(files)
    await primeAgentCache()
    const seen: string[] = []
    captureBearer(seen)
    await sqldExec("SELECT 1", []).catch(() => {})
    expect(seen).toEqual(["Bearer new"])
  }
})

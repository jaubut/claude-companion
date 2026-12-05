import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { schemaDb, schemaGaps, testDbConfigured } from "./tls-sqld-test-db.test-util"
import { TEST_HOST, guardFetch, testDbUrl } from "./tls-sqld-test-guard.test-util"
import { sqldExec } from "./tls-sqld"

// The wall in front of production: the allowlist, the fetch wrap, and the bunfig preload that installs both.
// No case here opens a socket to a real host: the fake URLs stop at the guard, the spy stands in for the network.

const LEGACY_PROD = "tls-dashboard-jaubut.aws-us-east-1.turso.io"
const SQD_PROD = "tls-sqld-1016439101738.northamerica-northeast1.run.app"

describe("testDbUrl: only the tls-test host or loopback sqld passes", () => {
  for (const ok of [`libsql://${TEST_HOST}`, `https://${TEST_HOST}`, `https://${TEST_HOST}/`]) {
    test(`takes ${ok}`, () => expect(testDbUrl(ok)).toBe(`https://${TEST_HOST}`))
  }
  for (const ok of ["http://127.0.0.1:18080", "http://127.0.0.1:18080/"]) {
    test(`takes loopback ${ok}`, () => expect(testDbUrl(ok)).toBe("http://127.0.0.1:18080"))
  }
  for (const bad of [
    `libsql://${LEGACY_PROD}`, `https://${LEGACY_PROD}`, `https://${SQD_PROD}`, `libsql://${SQD_PROD}`,
    "https://other-jaubut.aws-us-east-1.turso.io", "https://cherrypik-sqld-1016439101738.northamerica-northeast1.run.app",
    `https://${TEST_HOST}.evil.example`, `https://evil.example/${TEST_HOST}`, `https://${TEST_HOST}@evil.example`,
    `https://user:pw@${TEST_HOST}`, `http://${TEST_HOST}`, `https://${TEST_HOST}:8080`, `https://${TEST_HOST}/v2/pipeline`,
    `libsql://${TEST_HOST}?authToken=abc`, "http://127.0.0.1", "https://127.0.0.1:18080", "http://localhost:18080",
    "http://127.0.0.1:18080/v2/pipeline", "http://127.0.0.1:18080?authToken=abc", "http://127.0.0.1:0", "http://127.0.0.1:65536",
    "file:local.db", "not a url", "", undefined,
  ]) {
    test(`refuses ${bad}`, () => expect(() => testDbUrl(bad)).toThrow("refused"))
  }

  test("a refusal never repeats what it was given: a libsql URL can carry its token", () => {
    const secret = "ey-not-a-real-token"
    let msg = ""
    try { testDbUrl(`libsql://${LEGACY_PROD}?authToken=${secret}`) } catch (e) { msg = (e as Error).message }
    expect(msg).toContain("refused")
    expect(msg).not.toContain(secret)
    expect(msg).not.toContain(LEGACY_PROD)
  })
})

describe("guardFetch", () => {
  const realFetch = globalThis.fetch
  const ENV_KEYS = ["HOME", "TLS_SQLD_AUTH_TOKEN", "TURSO_AUTH_TOKEN", "TLS_SQLD_DATABASE_URL", "TURSO_DATABASE_URL"] as const
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  const seen: { url: string; auth: string | null }[] = []
  const spy = (async (input: Request | string | URL, init?: RequestInit) => {
    seen.push({ url: String(input instanceof Request ? input.url : input), auth: new Headers(init?.headers).get("authorization") })
    return new Response("{}", { status: 401 })
  }) as unknown as typeof fetch

  beforeEach(() => { seen.length = 0 })
  afterEach(() => {
    globalThis.fetch = realFetch
    for (const k of ENV_KEYS) {
      const v = saved[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  test("a Turso or Cloud Run host other than tls-test never reaches the network, in any input form", async () => {
    const f = guardFetch(spy)
    for (const host of [LEGACY_PROD, SQD_PROD]) {
      for (const input of [`https://${host}/v2/pipeline`, `https://${host}./v2/pipeline`, new URL(`https://${host}/v2/pipeline`), new Request(`https://${host}/v2/pipeline`)]) {
        await expect(f(input)).rejects.toThrow("refused")
      }
    }
    expect(seen).toHaveLength(0)
  })

  test("the preload wrapped fetch, and tls-sqld.ts has no transport around it", async () => {
    await expect(fetch(`https://${LEGACY_PROD}/v2/pipeline`)).rejects.toThrow("refused")
    await expect(fetch(`https://${SQD_PROD}/v2/pipeline`)).rejects.toThrow("refused")
    const src = await Bun.file(join(import.meta.dir, "tls-sqld.ts")).text()
    expect(src).toContain("await fetch(")
    expect(src).not.toMatch(/Bun\.fetch|node:https?|node:net|node:tls|Bun\.connect|new WebSocket/)
  })

  test("tls-test and loopback hosts pass", async () => {
    const f = guardFetch(spy)
    await f(`https://${TEST_HOST}/v2/pipeline`)
    await f("http://127.0.0.1:9/x")
    expect(seen.map((s) => s.url)).toEqual([`https://${TEST_HOST}/v2/pipeline`, "http://127.0.0.1:9/x"])
  })

  test("the production client, with no URL set, stops at the guard: its default URL is production's", async () => {
    globalThis.fetch = guardFetch(spy)
    delete process.env.TLS_SQLD_DATABASE_URL
    delete process.env.TURSO_DATABASE_URL
    process.env.TLS_SQLD_AUTH_TOKEN = "dummy"
    await expect(sqldExec("SELECT 1", [])).rejects.toThrow("network")
    expect(seen).toHaveLength(0)
  })

  test("a 401 on tls-test never swaps in the agent token file, under either name", async () => {
    for (const fileBody of ["TURSO_AUTH_TOKEN=from-the-agent-file\n", "TLS_SQLD_AUTH_TOKEN=from-the-agent-file\n"]) {
      seen.length = 0
      const home = mkdtempSync(join(tmpdir(), "cc-guard-home-"))
      mkdirSync(join(home, ".config", "tls-agent"), { recursive: true })
      writeFileSync(join(home, ".config", "tls-agent", "env"), fileBody)
      process.env.HOME = home
      delete process.env.TURSO_DATABASE_URL
      process.env.TLS_SQLD_DATABASE_URL = `https://${TEST_HOST}`
      globalThis.fetch = guardFetch(spy)
      await expect(sqldExec("SELECT 1", [])).rejects.toThrow("http 401")
      expect(seen.map((s) => s.auth)).toEqual(["Bearer test-token"])
    }
  })
})

describe("testDbConfigured: dual-name, so a legacy-only CI still runs the integration cases (H4)", () => {
  const KEYS = ["TLS_SQLD_TEST_URL", "TURSO_TEST_URL", "TLS_SQLD_TEST_AUTH_TOKEN", "TURSO_TEST_AUTH_TOKEN"] as const
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  afterEach(() => {
    for (const k of KEYS) {
      const v = saved[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  const clear = () => { for (const k of KEYS) delete process.env[k] }

  test("legacy names only → configured", () => {
    clear()
    process.env.TURSO_TEST_URL = `https://${TEST_HOST}`
    process.env.TURSO_TEST_AUTH_TOKEN = "tok"
    expect(testDbConfigured()).toBe(true)
  })
  test("new names only → configured", () => {
    clear()
    process.env.TLS_SQLD_TEST_URL = `https://${TEST_HOST}`
    process.env.TLS_SQLD_TEST_AUTH_TOKEN = "tok"
    expect(testDbConfigured()).toBe(true)
  })
  test("neither set → not configured", () => {
    clear()
    expect(testDbConfigured()).toBe(false)
  })
})

describe("schemaGaps: a behind tls-test fails by name", () => {
  const want = { cols: [{ tbl: "tasks", col: "origin" }], objs: [{ type: "trigger", name: "g", sql: "CREATE TRIGGER g  x" }] }

  test("whitespace aside, in step; extra columns pass, so a bump doesn't fail other branches", () => {
    const have = { cols: [{ tbl: "tasks", col: "origin" }, { tbl: "tasks", col: "newer" }], objs: [{ type: "trigger", name: "g", sql: "CREATE TRIGGER g\nx" }] }
    expect(schemaGaps(want, have)).toEqual([])
  })

  test("a missing column and a changed trigger are each named", () => {
    expect(schemaGaps(want, { cols: [], objs: [{ type: "trigger", name: "g", sql: "CREATE TRIGGER g y" }] }))
      .toEqual(["column tasks.origin is missing", "trigger g is missing or differs"])
  })

  test("the committed subset loads, with the task guards and no FTS", () => {
    const names = (schemaDb().query("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]).map((r) => r.name)
    expect(names.sort()).toEqual(["tasks_origin_immutable", "tasks_queue_guard_ins", "tasks_queue_guard_upd"])
  })
})

describe("the bunfig preload", () => {
  const ROOT = join(import.meta.dir, "../..")
  const dir = mkdtempSync(join(tmpdir(), "cc-guard-fixture-"))
  const FIXTURE = join(dir, "fixture.test.ts")
  writeFileSync(FIXTURE, `console.log("FIXTURE-LOADED")\nimport { test } from "bun:test"\ntest("x", () => { console.log("REAL-FETCH", String(process.env.TLS_SQLD_AUTH_TOKEN), String(process.env.TLS_SQLD_DATABASE_URL), String(process.env.TURSO_AUTH_TOKEN), String(process.env.TURSO_DATABASE_URL)) })\n`)

  const run = async (env: Record<string, string>) => {
    const {
      TLS_SQLD_TEST_URL: _nu, TURSO_TEST_URL: _u,
      TLS_SQLD_TEST_AUTH_TOKEN: _nt, TURSO_TEST_AUTH_TOKEN: _t,
      TLS_SQLD_TEST_REQUIRED: _nr, TURSO_TEST_REQUIRED: _r,
      ...rest
    } = process.env
    const p = Bun.spawn(["bun", "test", "--isolate", FIXTURE], { cwd: ROOT, env: { ...rest, ...env }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { all: out + err, code }
  }

  test("production's URL: refused before any test file loads, under either name set", async () => {
    for (const url of [`libsql://${LEGACY_PROD}`, `https://${SQD_PROD}`]) {
      for (const env of [
        { TURSO_TEST_URL: url, TURSO_TEST_AUTH_TOKEN: "dummy" },
        { TLS_SQLD_TEST_URL: url, TLS_SQLD_TEST_AUTH_TOKEN: "dummy" },
      ] as Record<string, string>[]) {
        const r = await run(env)
        expect(r.code).not.toBe(0)
        expect(r.all).toContain("refused")
        expect(r.all).not.toContain("FIXTURE-LOADED")
      }
    }
  }, 30_000)

  test("TEST_REQUIRED with the vars missing: refused the same way under either name, any non-empty value (H7)", async () => {
    for (const env of [
      { TURSO_TEST_REQUIRED: "1" },
      { TLS_SQLD_TEST_REQUIRED: "1" },
      { TURSO_TEST_REQUIRED: "0" }, // truthiness, not =="1": preserved from the legacy check
      { TLS_SQLD_TEST_REQUIRED: "yes" },
    ] as Record<string, string>[]) {
      const r = await run(env)
      expect(r.code).not.toBe(0)
      expect(r.all).toContain("TLS_SQLD_TEST_URL")
      expect(r.all).toContain("TURSO_TEST_URL")
      expect(r.all).not.toContain("FIXTURE-LOADED")
    }
  }, 30_000)

  test("a configured tls-test passes the preload under either name set", async () => {
    for (const env of [
      { TURSO_TEST_URL: `https://${TEST_HOST}`, TURSO_TEST_AUTH_TOKEN: "dummy" },
      { TLS_SQLD_TEST_URL: `https://${TEST_HOST}`, TLS_SQLD_TEST_AUTH_TOKEN: "dummy" },
    ] as Record<string, string>[]) {
      const r = await run(env)
      expect(r.code).toBe(0)
      expect(r.all).toContain("FIXTURE-LOADED")
    }
  }, 30_000)

  test("nothing set, not required: the suite runs, with production's env replaced under BOTH names (H5)", async () => {
    const r = await run({
      TLS_SQLD_AUTH_TOKEN: "looks-like-production",
      TURSO_AUTH_TOKEN: "looks-like-production",
      TLS_SQLD_DATABASE_URL: `libsql://${LEGACY_PROD}`,
      TURSO_DATABASE_URL: `libsql://${LEGACY_PROD}`,
    })
    expect(r.code).toBe(0)
    expect(r.all).toContain("FIXTURE-LOADED")
    expect(r.all).toContain("REAL-FETCH test-token undefined undefined undefined")
    expect(r.all).not.toContain("looks-like-production")
  }, 20_000)
})

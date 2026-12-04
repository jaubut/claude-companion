import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { guardFetch, testDbUrl } from "./turso-test-guard.test-util"

// bunfig.toml [test] preload: runs before any test file evaluates, for every file under --isolate. A throw
// here fails the run with no test file loaded. Bypass ceiling: the wrap covers globalThis.fetch, the only
// transport turso.ts uses (pinned by a test). Bun.fetch is read-only, so it can't be wrapped; it, node:https
// or a spawned curl would go around this, and CI holds no production credential.

const { TURSO_TEST_URL: url, TURSO_TEST_AUTH_TOKEN: token, TURSO_TEST_REQUIRED: required } = process.env
if (url) testDbUrl(url)
if (required && (!url || !token)) throw new Error("refused: TURSO_TEST_URL and TURSO_TEST_AUTH_TOKEN are missing; the PR that added the integration job has the commands that set them")

// Production's env never reaches a test or its children, and a set token keeps turso.ts off the agent token file.
process.env.TURSO_AUTH_TOKEN = "test-token"
delete process.env.TURSO_DATABASE_URL
globalThis.fetch = guardFetch(globalThis.fetch)

// lib/auth.ts caches the first COMPANION_AUTH_TOKEN it sees, and test files load in
// filesystem order: pin one token here so the first cache write is the same under any
// load order (the vault route tests hardcode this value).
process.env.COMPANION_AUTH_TOKEN = "vault-test-token-0123456789"

// One sqlite for the whole run, pinned before any test file loads: every module-scope
// store (orchestrator-db, push-tokens, learned-allow…) binds companionDbPath() at
// first import, and test files load in filesystem order — a per-file override used
// to win by load order. The file starts as a legacy (pre-Phase-6) orchestrator db —
// 'main'-thread rows, no channels table, no log_tail — so the first import of
// orchestrator-db migrates it and orchestrator-chat.test.ts's legacy assertions
// hold no matter which file imports the module first.
const dbPath = join(mkdtempSync(join(tmpdir(), "cc-test-db-")), "test.db")
{
  const seed = new Database(dbPath)
  seed.exec(`
    CREATE TABLE orchestrator_turns (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL DEFAULT 'main', role TEXT NOT NULL,
      text TEXT NOT NULL, task_id TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE orchestrator_tasks (
      task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL DEFAULT 'main', prompt TEXT NOT NULL,
      cwd TEXT NOT NULL, session_key TEXT, tmux_session TEXT, reasoning TEXT,
      status TEXT NOT NULL DEFAULT 'dispatched', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  `)
  seed.query("INSERT INTO orchestrator_turns (id, thread_id, role, text, task_id, created_at) VALUES ('t1','main','user','legacy hello',NULL,1)").run()
  seed.query("INSERT INTO orchestrator_tasks (task_id, thread_id, prompt, cwd, status, created_at, updated_at) VALUES ('k1','main','legacy task','/x','done',1,1)").run()
  seed.close()
}
process.env.COMPANION_DB_PATH = dbPath

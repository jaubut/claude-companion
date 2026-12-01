import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resolveToolPath } from "./agents-home"
import { writeLimiter } from "./vault-guard"
import { forwardVault, vaultUpstream } from "./vault-upstream"

// Companion Vault: list / add / rotate / change hosts / delete the agent
// secrets — values are WRITE-ONLY.
//
// Where sessions read them: tls-agent-env → `tls-secrets.py env`, which reads
// the 1Password vault Agents-Zettlab when ~/.config/tls-agent/op-token exists
// and falls back to secrets.env when op fails. So every write goes to
// 1Password first (`op` with that token, same item shape as tls-secrets.py:
// title = NAME, field `credential`, tags `host:<h>`; the value only ever on
// op's stdin), then to secrets.env (the fallback, and the name list), then
// the legacy env file when present (mirrorEnvFiles). op down → a new name goes
// to secrets.env only and the reply says so; a rotate / retag / delete is
// refused (503). No op-token → secrets.env only (pre-1Password hosts).
//
// Store format and masking are owned by ~/.claude/tools/tls-secrets.py:
// one line per key, `NAME='value'  # host [host ...] [scripts|plain]`. Every
// write here touches one line only (every other line and comment stays
// byte-identical), is atomic + 0600, then runs `tls-secrets.py sync` so the
// key is masked in the Claude sandbox. If sync fails the store is rolled
// back: an unmasked key would be exported in clear into every new session.
// Each successful write appends {ts, action, name, hosts, device_claimed,
// transport, peer} to vault-audit.jsonl — never the value. `device_claimed`
// is the client's own x-companion-device header (spoofable, informative only);
// transport + peer come from the server's view of the connection. No value is
// ever logged or broadcast by this module, and only `revealSecret` (the
// POST /api/vault/:name/reveal route, Face ID-gated on iOS) returns one.
//
// No sync tool on this host (tls-secrets.py absent) → every mutation is a 501
// `vault_unavailable` before secrets.env is read or written; listing still works.
//
// The `/key NAME value [--hosts a,b]` chat command (session inject, WS input,
// orchestrator) goes through the same upsert: every chat entry point calls
// `handleKeyCommand` FIRST so the value never reaches a pane or transcript.
//
// COMPANION_VAULT_UPSTREAM set → `saveSecret` (and the HTTP route) forward to
// another Companion's vault instead of this file; see lib/vault-upstream.ts.

const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/
// example.com, *.example.com, optional :port.
const HOST_RE = /^(\*\.)?([A-Za-z0-9-]+\.)+[A-Za-z0-9-]+(:\d{1,5})?$/
const MAX_HOSTS = 5
// Mirrors tls-secrets.py LINE_RE: 1 = NAME=value (raw), 2 = name, 3 = tags.
const LINE_RE = /^(\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(?:'[^']*'|"[^"]*"|\S*))\s*(?:#\s*(.*))?$/
// Non-host tags tls-secrets.py understands; kept across rotate / host changes.
const FLAGS = new Set(["scripts", "plain"])
const HEADER = "# Agent secrets. NAME='value'  # hosts [scripts]   — see ~/.claude/tools/tls-secrets.py"

export type SyncFn = () => Promise<{ ok: boolean; detail: string }>
/** Runs `op` with the service-account token in the child's env only. */
export type OpFn = (args: string[], stdin?: string) => Promise<{ ok: boolean; out: string }>
export type VaultAction = "created" | "updated" | "hosts" | "deleted"

/** Who asked for a write, as recorded in the audit log. */
export interface AuditOrigin { device_claimed: string; transport: string; peer: string }

export interface VaultEntry { name: string; hosts: string[]; scripts: boolean; updated_at: string | null }
export interface VaultResult {
  ok: boolean
  status: number
  name?: string
  hosts?: string[]
  action?: VaultAction
  error?: string
  message: string
  /** Seconds, set on 429 rate_limited. */
  retry_after?: number
}

// Test seam: tests swap `sync` / `op` for mocks instead of spawning python / op.
export const vaultDeps: { sync: SyncFn; op: OpFn } = { sync: runSync, op: runOp }

const OP_VAULT = "Agents-Zettlab"

export function storePath(): string {
  return process.env.TLS_SECRETS_FILE ?? join(homedir(), ".config", "tls-agent", "secrets.env")
}

export function syncToolPath(): string {
  return process.env.TLS_SECRETS_TOOL ?? resolveToolPath("tls-secrets.py")
}

/** Writes are only possible where the masking sync tool exists. */
export function vaultWritable(): boolean {
  return existsSync(syncToolPath())
}

/** tls-secrets.py's 1Password token: present = 1Password is the session source. */
export function opTokenPath(): string {
  return join(dirname(storePath()), "op-token")
}

export function auditPath(): string {
  return process.env.TLS_VAULT_AUDIT_FILE ?? join(homedir(), ".config", "tls-agent", "vault-audit.jsonl")
}

// ── Validation (errors never echo the value) ──

export function validName(name: unknown): name is string {
  return typeof name === "string" && NAME_RE.test(name)
}

export function validValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 8192 && !/['"\x00-\x1f\x7f]/.test(value)
}

export function validHosts(hosts: unknown): hosts is string[] {
  return Array.isArray(hosts) && hosts.length <= MAX_HOSTS && hosts.every((h) => typeof h === "string" && h.length <= 253 && HOST_RE.test(h))
}

// ── Pure line editing ──

interface Parsed { index: number; raw: string; name: string; tags: string[] }

function parseLines(content: string): { lines: string[]; entries: Parsed[] } {
  const lines = content.split("\n")
  const entries: Parsed[] = []
  lines.forEach((line, index) => {
    const m = LINE_RE.exec(line)
    if (!m || line.trimStart().startsWith("#")) return
    entries.push({ index, raw: m[1]!.trim(), name: m[2]!, tags: (m[3] ?? "").split(/\s+/).filter(Boolean) })
  })
  return { lines, entries }
}

function withTags(assign: string, tags: string[]): string {
  return assign + (tags.length ? `  # ${tags.join(" ")}` : "")
}

/** Names + tags per key, first occurrence wins. Never exposes a value. */
export function listNames(content: string): { name: string; hosts: string[]; scripts: boolean }[] {
  const seen = new Set<string>()
  const out: { name: string; hosts: string[]; scripts: boolean }[] = []
  for (const e of parseLines(content).entries) {
    if (seen.has(e.name)) continue
    seen.add(e.name)
    out.push({ name: e.name, hosts: e.tags.filter((t) => !FLAGS.has(t)), scripts: e.tags.includes("scripts") })
  }
  return out
}

/**
 * Rewrite NAME's line in place: `value` given → new value (flags kept),
 * `value` undefined → value untouched, only hosts change. Later duplicate
 * lines for NAME are dropped. `null` remove → delete. Returns null if NAME
 * is absent and there is nothing to create.
 */
export function editLine(content: string, name: string, change: { value?: string; hosts?: string[]; remove?: boolean }): string | null {
  const { lines, entries } = parseLines(content)
  const own = entries.filter((e) => e.name === name)
  const first = own[0]
  if (!first && (change.remove || change.value === undefined)) return null

  const flags = first ? first.tags.filter((t) => FLAGS.has(t)) : []
  const hosts = change.hosts ?? (first ? first.tags.filter((t) => !FLAGS.has(t)) : [])
  const assign = change.value !== undefined ? `${name}='${change.value}'` : first!.raw
  const line = withTags(assign, [...hosts, ...flags])

  if (!first) {
    const body = content === "" ? [HEADER] : lines.slice(0, content.endsWith("\n") ? -1 : undefined)
    return [...body, line].join("\n") + "\n"
  }
  const drop = new Set(own.slice(1).map((e) => e.index))
  if (change.remove) drop.add(first.index)
  else lines[first.index] = line
  return lines.filter((_, i) => !drop.has(i)).join("\n")
}

// ── IO ──

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

function readStore(): string | null {
  const path = storePath()
  return existsSync(path) ? readFileSync(path, "utf8") : null
}

async function runSync(): Promise<{ ok: boolean; detail: string }> {
  const script = syncToolPath()
  if (!existsSync(script)) return { ok: false, detail: "tls-secrets.py introuvable" }
  const proc = Bun.spawn(["python3", script, "sync"], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const timer = setTimeout(() => proc.kill(), 30_000)
  const code = await proc.exited
  clearTimeout(timer)
  const out = (await new Response(code === 0 ? proc.stdout : proc.stderr).text()).trim()
  return { ok: code === 0, detail: out.slice(-200) }
}

async function runOp(args: string[], stdin?: string): Promise<{ ok: boolean; out: string }> {
  const token = readFileSync(opTokenPath(), "utf8").trim()
  if (!token) return { ok: false, out: "op-token vide" }
  const bin = Bun.which("op") ?? join(homedir(), ".local", "bin", "op")
  const proc = Bun.spawn([bin, ...args], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token },
  })
  const timer = setTimeout(() => proc.kill(), 30_000)
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  clearTimeout(timer)
  // op's error text never carries the token (an invalid one is quoted by nothing, but be sure).
  return { ok: code === 0, out: (code === 0 ? out : err.split(token).join("•••")).trim() }
}

/** touched = 1Password changed; id = the item (a create's own id, for its undo). */
type OpWrite = { ok: true; touched: boolean; created: boolean; id: string } | { ok: false; detail: string }

function createdId(out: string): string | undefined {
  try {
    const id = (JSON.parse(out) as { id?: unknown }).id
    return typeof id === "string" && id ? id : undefined
  } catch { return undefined }
}

/** Apply one vault change to 1Password, as tls-secrets.py add / tag would. */
async function opWrite(action: VaultAction, name: string, hosts: string[], value?: string): Promise<OpWrite> {
  try {
    const list = await vaultDeps.op(["item", "list", "--vault", OP_VAULT, "--format", "json"])
    if (!list.ok) return { ok: false, detail: list.out }
    const item = (JSON.parse(list.out || "[]") as { id: string; title?: string; tags?: string[] }[]).find((i) => i.title === name)
    // Absent from 1Password: nothing to delete or retag there.
    if (!item && value === undefined) return { ok: true, touched: false, created: false, id: "" }
    const tags = [...hosts.map((h) => `host:${h}`), ...(item?.tags ?? []).filter((t) => !t.startsWith("host:"))]
    const args = action === "deleted" ? ["item", "delete", item!.id, "--vault", OP_VAULT]
      : value === undefined ? ["item", "edit", item!.id, "--vault", OP_VAULT, "--tags", tags.join(",")]
      : item ? ["item", "edit", item.id, "--vault", OP_VAULT] : ["item", "create", "--vault", OP_VAULT, "--format", "json", "-"]
    const template = value === undefined ? undefined
      : JSON.stringify({ title: name, category: "API_CREDENTIAL", tags, fields: [{ id: "credential", label: "credential", type: "CONCEALED", value }] })
    const r = await vaultDeps.op(args, template)
    if (!r.ok) return { ok: false, detail: r.out }
    return { ok: true, touched: true, created: !item, id: item?.id ?? createdId(r.out) ?? name }
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) }
  }
}

function toOrigin(o: string | Partial<AuditOrigin>): AuditOrigin {
  const raw = typeof o === "string" ? { device_claimed: o } : o
  return { device_claimed: raw.device_claimed ?? "unknown", transport: raw.transport ?? "unknown", peer: raw.peer ?? "unknown" }
}

function audit(action: VaultAction, name: string, hosts: string[], origin: AuditOrigin, store: string): void {
  const path = auditPath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), action, name, hosts, store, ...origin }) + "\n", { mode: 0o600 })
}

function lastAuditTimes(): Map<string, string> {
  const out = new Map<string, string>()
  const path = auditPath()
  if (!existsSync(path)) return out
  for (const line of readFileSync(path, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as { ts?: unknown; name?: unknown; action?: unknown }
      // A reveal reads the value; it does not change it.
      if (e.action === "revealed") continue
      if (typeof e.name === "string" && typeof e.ts === "string") out.set(e.name, e.ts)
    } catch { /* skip torn / blank lines */ }
  }
  return out
}

// ponytail: one global write lock — the store is one small file edited by hand-rare writes.
let lock: Promise<unknown> = Promise.resolve()
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn)
  lock = run.catch(() => undefined)
  return run
}

// Keep the legacy ~/.config/tls-agent/env in step when it exists: perplexity-mcp,
// scout-nightly, jev, tg-signals and calendar-sync read it directly, not via
// tls-agent-env. No .env copy: its one reader (calendar-sync) reads env first,
// so where env exists the old .env (frozen plaintext, rotated + deleted keys
// included) is removed.
export function mirrorEnvFiles(storeFile: string, action: VaultAction, name: string, hosts: string[], secret?: string): void {
  const legacyEnvPath = join(dirname(storeFile), "env")
  const change = action === "deleted"
    ? { remove: true }
    : secret !== undefined
      ? { value: secret, hosts }
      : { hosts }
  try {
    if (existsSync(legacyEnvPath)) {
      const nextEnv = editLine(readFileSync(legacyEnvPath, "utf8"), name, change)
      if (nextEnv !== null) atomicWrite(legacyEnvPath, nextEnv)
      rmSync(join(dirname(storeFile), ".env"), { force: true })
    }
  } catch { /* best-effort mirror */ }
}

async function commit(before: string | null, after: string, action: VaultAction, name: string, hosts: string[], origin: AuditOrigin, secret?: string): Promise<VaultResult> {
  const path = storePath()
  const redact = (s: string): string => (secret ? s.split(secret).join("•••") : s).slice(0, 200)
  const op = existsSync(opTokenPath()) ? await opWrite(action, name, hosts, secret) : null
  // 1Password down: only a new name falls back to secrets.env. A rotate / retag /
  // delete there would be undone (old value, old hosts, deleted key back) as soon
  // as 1Password answers again, since sessions read it first — fail closed.
  if (op && !op.ok && action !== "created") {
    return { ok: false, status: 503, name, error: "op_unavailable", message: `${name} NON modifié — 1Password injoignable (${redact(op.detail)}). Rien n'a changé; réessaie quand 1Password répond.` }
  }
  const inOp = op?.ok && op.touched ? op : null
  const store = inOp ? "1password" : "secrets.env"
  atomicWrite(path, after)
  // Masks every name tls-secrets.py env exports (1Password included).
  const synced = await vaultDeps.sync().catch((e: unknown) => ({ ok: false, detail: String(e) }))
  if (!synced.ok) {
    const detail = redact(synced.detail)
    // ponytail: only a 1Password create is undone (a new name would go out unmasked);
    // a rotate / retag / delete keeps its stale mask by name, so it stays — and is recorded.
    if (inOp && !inOp.created) {
      mirrorEnvFiles(path, action, name, hosts, secret)
      audit(action, name, hosts, origin, store)
      return { ok: false, status: 500, name, error: "sync_failed", message: `${name} modifié dans 1Password, mais masquage échoué (${detail}) — relance tls-secrets.py sync.` }
    }
    const undone = inOp ? await vaultDeps.op(["item", "delete", inOp.id, "--vault", OP_VAULT]).catch((e: unknown) => ({ ok: false, out: String(e) })) : { ok: true, out: "" }
    // No file before = remove it: an empty secrets.env would make
    // tls-agent-env switch to it and drop every other key.
    if (before === null) unlinkSync(path)
    else atomicWrite(path, before)
    const tail = undone.ok ? " Rien n'a changé."
      : ` ⚠️ ${name} reste dans 1Password SANS masque (suppression échouée: ${redact(undone.out)}) — supprime l'item ${inOp!.id} du coffre ${OP_VAULT}.`
    return { ok: false, status: 500, name, error: "sync_failed", message: `${name} NON enregistré — masquage échoué (${detail}).${tail}` }
  }
  mirrorEnvFiles(path, action, name, hosts, secret)
  audit(action, name, hosts, origin, store)
  const file = path.replace(homedir(), "~")
  const dest = inOp ? `1Password (coffre ${OP_VAULT})` : file
  const warn = op && !op.ok
    ? ` ⚠️ 1Password injoignable (${redact(op.detail)}): ${file} est le repli que les sessions lisent tant que 1Password ne répond pas. Une fois 1Password rétabli, réenregistre ${name}, sinon les sessions ne l'auront plus.`
    : ""
  return { ok: true, status: 200, name, hosts, action, message: messageFor(action, name, hosts, dest) + warn }
}

function messageFor(action: VaultAction, name: string, hosts: string[], dest: string): string {
  const after = "Les nouvelles sessions l'auront; les sessions ouvertes gardent l'ancienne valeur jusqu'au redémarrage."
  if (action === "deleted") return `${name} supprimé de ${dest}. ${after}`
  const where = hosts.length ? hosts.join(" ") : "aucun hôte: jamais envoyé"
  return `🔑 ${name} ${action === "hosts" ? "→" : "enregistré"} (${where}) dans ${dest}. ${after}`
}

function bad(error: string, message: string, status = 400): VaultResult {
  return { ok: false, status, error, message }
}

const UNAVAILABLE = (): VaultResult => bad("vault_unavailable", "Coffre en lecture seule sur cet hôte (tls-secrets.py absent) — rien n'a changé.", 501)

// ── Vault operations ──

export function listSecrets(): VaultEntry[] {
  const times = lastAuditTimes()
  return listNames(readStore() ?? "").map((e) => ({ ...e, updated_at: times.get(e.name) ?? null }))
}

/** Create or replace a value (rotate). */
export function upsertSecret(input: { name?: unknown; value?: unknown; hosts?: unknown }, origin: string | Partial<AuditOrigin> = "unknown"): Promise<VaultResult> {
  if (!vaultWritable()) return Promise.resolve(UNAVAILABLE())
  const hosts = input.hosts ?? []
  if (!validName(input.name)) return Promise.resolve(bad("bad_name", "NOM en MAJUSCULES_ET_CHIFFRES (2–64)"))
  if (!validValue(input.value)) return Promise.resolve(bad("bad_value", `valeur de ${input.name} refusée (vide, guillemet ou retour de ligne)`))
  if (!validHosts(hosts)) return Promise.resolve(bad("bad_hosts", `hôtes invalides (max ${MAX_HOSTS}, ex. api.example.com ou *.example.com)`))
  const { name, value } = input
  return serialized(async () => {
    const before = readStore()
    const existed = listNames(before ?? "").some((e) => e.name === name)
    const after = editLine(before ?? "", name, { value, hosts })!
    return commit(before, after, existed ? "updated" : "created", name, hosts, toOrigin(origin), value)
  })
}

/** Change where the value may be injected; value untouched. */
export function setSecretHosts(name: string, hosts: unknown, origin: string | Partial<AuditOrigin> = "unknown"): Promise<VaultResult> {
  if (!vaultWritable()) return Promise.resolve(UNAVAILABLE())
  if (!validName(name)) return Promise.resolve(bad("bad_name", "NOM en MAJUSCULES_ET_CHIFFRES (2–64)"))
  if (!validHosts(hosts)) return Promise.resolve(bad("bad_hosts", `hôtes invalides (max ${MAX_HOSTS}, ex. api.example.com ou *.example.com)`))
  return serialized(async () => {
    const before = readStore()
    const after = editLine(before ?? "", name, { hosts })
    if (after === null) return bad("not_found", `${name} introuvable`, 404)
    return commit(before, after, "hosts", name, hosts, toOrigin(origin))
  })
}

export function deleteSecret(name: string, origin: string | Partial<AuditOrigin> = "unknown"): Promise<VaultResult> {
  if (!vaultWritable()) return Promise.resolve(UNAVAILABLE())
  if (!validName(name)) return Promise.resolve(bad("bad_name", "NOM en MAJUSCULES_ET_CHIFFRES (2–64)"))
  return serialized(async () => {
    const before = readStore()
    const after = editLine(before ?? "", name, { remove: true })
    if (after === null) return bad("not_found", `${name} introuvable`, 404)
    return commit(before, after, "deleted", name, [], toOrigin(origin))
  })
}

// ── Reveal (POST /api/vault/:name/reveal) ──
// The ONE place a value leaves the store: returned to the route, which puts it
// in that single HTTP response body. Never logged, broadcast or audited here.

/** The vault's own bootstrap credentials: never revealed, even to a valid caller. */
export const REVEAL_FORBIDDEN: readonly string[] = ["PHASE_SERVICE_TOKEN", "PHASE_HOST"]

export type RevealResult =
  | { ok: true; status: 200; name: string; value: string }
  | { ok: false; status: 400 | 403 | 404 | 500; error: "bad_name" | "reveal_forbidden" | "not_found" | "audit_failed"; message: string }

/** `NAME='v'`, `NAME="v"`, `export NAME=v` → v (first occurrence, as listNames). */
function valueOf(raw: string): string {
  const v = raw.slice(raw.indexOf("=") + 1)
  const q = v[0]
  return (q === "'" || q === '"') && v.length >= 2 && v.endsWith(q) ? v.slice(1, -1) : v
}

/**
 * Server-internal read of one value (e.g. TLS_DASHBOARD_API_KEY for the
 * capture routes). Never returned to a client, so no `revealed` audit line.
 * A trailing CR (Windows-edited line) is stripped. null = absent or empty.
 */
export function readSecretValue(name: string): string | null {
  if (!validName(name)) return null
  const entry = parseLines(readStore() ?? "").entries.find((e) => e.name === name)
  const value = entry ? valueOf(entry.raw.replace(/\r$/, "")).replace(/\r$/, "").trim() : ""
  return value || null
}

/** Read one value + append a `revealed` audit line (no value) on success. */
export function revealSecret(name: string, origin: Partial<AuditOrigin>): RevealResult {
  if (!validName(name)) return { ok: false, status: 400, error: "bad_name", message: "NOM en MAJUSCULES_ET_CHIFFRES (2–64)" }
  if (REVEAL_FORBIDDEN.includes(name)) return { ok: false, status: 403, error: "reveal_forbidden", message: `${name} ne peut pas être affiché.` }
  const entry = parseLines(readStore() ?? "").entries.find((e) => e.name === name)
  if (!entry) return { ok: false, status: 404, error: "not_found", message: `${name} introuvable` }
  try {
    const path = auditPath()
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), action: "revealed", name, ...toOrigin(origin) }) + "\n", { mode: 0o600 })
  } catch {
    // No audit line, no value.
    return { ok: false, status: 500, error: "audit_failed", message: `${name} non affiché — journal d'audit illisible.` }
  }
  return { ok: true, status: 200, name, value: valueOf(entry.raw) }
}

/**
 * Store abstraction for a create/rotate: the upstream Companion's vault when
 * COMPANION_VAULT_UPSTREAM is set (its status + body mapped through), else
 * this host's vault (1Password, then secrets.env) via upsertSecret (incl. its 501 check).
 */
export async function saveSecret(input: { name: string; value: string; hosts: string[] }, origin: Partial<AuditOrigin>): Promise<VaultResult> {
  const up = vaultUpstream()
  if (!up) return upsertSecret(input, origin)
  const r = await forwardVault(up, "POST", "/api/vault", origin.device_claimed ?? "chat", { ...input })
  if (r.status >= 200 && r.status < 300 && !process.env.TLS_SECRETS_FILE && validName(input.name) && validValue(input.value) && validHosts(input.hosts)) {
    mirrorEnvFiles(storePath(), "updated", input.name, input.hosts, input.value)
  }
  const body = r.json ?? { ok: false, error: r.status === 401 ? "upstream_unauthorized" : "upstream_error", message: `Coffre distant: HTTP ${r.status} — rien n'a changé.` }
  const retry = Number(r.retryAfter)
  return { ...(body as Partial<VaultResult>), ok: r.status >= 200 && r.status < 300 && body.ok === true, status: r.status, message: String(body.message ?? ""), ...(Number.isFinite(retry) && r.retryAfter ? { retry_after: retry } : {}) }
}

// ── `/key` chat command ──

const CMD_RE = /^\/key(?:\s|$)/i

export function isKeyCommand(text: string): boolean {
  return CMD_RE.test(text.trim())
}

const KEY_USAGE = "usage: /key NOM valeur [--hosts a.io,b.io] — valeur en UN seul mot (espace → écran Vault)"

/**
 * Grammar: `/key NAME VALUE` or `/key NAME VALUE --hosts h1,h2`. Anything else
 * (a value with a space, a bare trailing host) is rejected — never guessed —
 * so half a value can't be silently stored and the rest treated as hosts.
 * Errors never echo the value.
 */
export function parseKeyCommand(text: string): { name: string; value: string; hosts: string[] } | { error: string } {
  const [, name = "", value = "", ...rest] = text.trim().split(/\s+/)
  if (!validName(name)) return { error: `${KEY_USAGE} — NOM en MAJUSCULES_ET_CHIFFRES` }
  if (!value || value === "--hosts") return { error: `${KEY_USAGE} — valeur manquante` }
  if (rest.length === 0) return { name, value, hosts: [] }
  if (rest.length === 2 && rest[0] === "--hosts") return { name, value, hosts: rest[1]!.split(",").filter(Boolean) }
  return { error: `${KEY_USAGE} — texte en trop après la valeur: rien enregistré` }
}

/** `/key NAME value [--hosts a,b]` → vault upsert. null = not a /key message. */
export async function handleKeyCommand(text: string, origin: Partial<AuditOrigin> = {}): Promise<VaultResult | null> {
  if (!isKeyCommand(text)) return null
  const wait = writeLimiter.take()
  if (wait !== null) return { ...bad("rate_limited", `Trop d'écritures au coffre — réessaie dans ${wait}s.`, 429), retry_after: wait }
  const parsed = parseKeyCommand(text)
  if ("error" in parsed) return bad("bad_key_command", parsed.error)
  return saveSecret(parsed, { device_claimed: "chat", transport: "chat", ...origin })
}

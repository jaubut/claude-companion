import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { JevOutcome } from "./jev"
import {
  decideBrainTurnModel,
  decideWorkerModel,
  isKimiSkipped,
  pickBrainTurnModelFromOutcome,
  pickWorkerModelFromOutcome,
} from "./jev-model-router"

function workerJev(
  scope: "single_spot" | "focused_feature" | "cross_module",
  scopeProb: number,
  secNoul: number,
  moneyNoul: number,
  specNoul?: number,
): JevOutcome {
  return {
    ok: true,
    model: "jev-latest",
    latencyMs: 165,
    answers: {
      scope: {
        type: "choice",
        choice: scope,
        probabilities: { [scope]: scopeProb },
        confidence: scopeProb,
      },
      security_or_auth: { type: "noul", noul: secNoul },
      money_or_data_integrity: { type: "noul", noul: moneyNoul },
      ...(specNoul === undefined ? {} : { spec_explicit: { type: "noul" as const, noul: specNoul } }),
    },
  }
}

function brainJev(deepPlanning: number, routineMergeOrAck: number): JevOutcome {
  return {
    ok: true,
    model: "jev-latest",
    latencyMs: 140,
    answers: {
      needs_deep_planning: { type: "noul", noul: deepPlanning },
      is_routine_merge_or_ack: { type: "noul", noul: routineMergeOrAck },
    },
  }
}

describe("Jev worker model router", () => {
  test("routes tiny edits to Gemini Hydrogen and focused implementation to Kimi", () => {
    const single = pickWorkerModelFromOutcome(workerJev("single_spot", 0.92, 0.05, 0.02), {
      repo: "tls-dashboard-v2",
      title: "Fix invoice badge color",
      prompt: "Change badge text in InvoiceRow.vue from gray to emerald.",
    })
    expect(single).toMatchObject({
      model: "gemini-4-hydrogen-low",
      family: "gemini",
      reason: "single_spot",
      source: "jev",
    })

    const focused = pickWorkerModelFromOutcome(workerJev("focused_feature", 0.84, 0.12, 0.08), {
      repo: "tls-dashboard-v2",
      title: "Add date filter to trips page",
      prompt: "Add a 30-day filter dropdown to TripsView.vue and update TripsView.test.ts.",
    })
    expect(focused).toMatchObject({
      model: "kimi-code/k3.1-pro-highspeed",
      family: "kimi",
      reason: "focused_feature",
      source: "jev",
    })
  })

  test("escalates security, money, and vague cross-module tasks to Gemini Neon", () => {
    const sec = pickWorkerModelFromOutcome(workerJev("focused_feature", 0.8, 0.88, 0.1), {
      repo: "claude-companion",
      title: "Harden bwrap sandbox rules",
      prompt: "Update leadSettings in brain-lead.ts to block unsandboxed token reads.",
    })
    expect(sec).toMatchObject({
      model: "gemini-4-neon-high",
      family: "gemini",
      reason: "security_or_auth",
      source: "jev",
    })

    const money = pickWorkerModelFromOutcome(workerJev("focused_feature", 0.78, 0.1, 0.91), {
      repo: "tls-dashboard-v2",
      title: "Reconcile Q3 GST/QST ledger entries",
      prompt: "Fix tax rounding on multi-invoice Stripe payouts and add a migration.",
    })
    expect(money).toMatchObject({
      model: "gemini-4-neon-high",
      family: "gemini",
      reason: "money_or_data_integrity",
      source: "jev",
    })

    const cross = pickWorkerModelFromOutcome(workerJev("cross_module", 0.76, 0.15, 0.1), {
      repo: "claude-companion",
      title: "Refactor WebSocket session sync across server and iOS",
      prompt: "Update server/wiring/orchestrator.ts, server/lib/sessions.ts, and CompanionClient.swift.",
    })
    expect(cross).toMatchObject({
      model: "gemini-4-neon-high",
      family: "gemini",
      reason: "cross_module",
      source: "jev",
    })

    const borderlineCross = pickWorkerModelFromOutcome(workerJev("cross_module", 0.62, 0.1, 0.1), {
      repo: "tls-dashboard-v2",
      title: "Add badge to 3 cards",
      prompt: "Update CardA.vue, CardB.vue, and CardC.vue.",
    })
    expect(borderlineCross).toMatchObject({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "fallback",
      source: "code",
    })
  })

  test("routes an explicit cross-module spec to Kimi and vague or risky work to Gemini Neon", () => {
    const input = { repo: "claude-companion", title: "Wire resolver", prompt: "Edit a.ts, b.ts, c.ts; verify with bun test." }
    const explicit = pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.1, 0.1, 0.85), input)
    expect(explicit).toMatchObject({ model: "kimi-code/k3.1-pro-highspeed", family: "kimi", reason: "spec_explicit", source: "jev" })
    expect(explicit.judgments?.specExplicit).toBe(0.85)

    const vague = pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.1, 0.1, 0.3), input)
    expect(vague).toMatchObject({ model: "gemini-4-neon-high", family: "gemini", reason: "cross_module" })

    const missing = pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.1, 0.1), input)
    expect(missing).toMatchObject({ model: "gemini-4-neon-high", family: "gemini", reason: "cross_module" })
    expect(missing.judgments?.specExplicit).toBeNull()

    const sec = pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.9, 0.1, 0.95), input)
    expect(sec).toMatchObject({ model: "gemini-4-neon-high", family: "gemini", reason: "security_or_auth" })
  })

  test("follow-ups reroute, explicit pins stay, and turn 4 enters Gemini's high tier without another Jev call", async () => {
    let called = 0
    const failing = (async () => {
      called++
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const base = { repo: "r", title: "t", prompt: "Fix the review comment in a.ts" }

    const pinned = await decideWorkerModel(
      { ...base, turnCount: 2, explicitModel: "claude-opus-5-5", existingModel: "claude-opus-5-5" },
      { enabled: true, jev: { key: "k", fetch: failing } },
    )
    expect(pinned).toEqual({ model: "claude-opus-5-5", family: "claude", reason: "explicit", source: "code", jevMs: 0 })
    expect(called).toBe(0)

    for (const turnCount of [2, 3]) {
      const d = await decideWorkerModel(
        { ...base, turnCount, existingModel: "claude-opus-5-5" },
        { enabled: true, jev: { key: "k", fetch: failing } },
      )
      expect(d).toMatchObject({ model: "gemini-4-carbon-high", family: "gemini", reason: "fallback" })
    }
    expect(called).toBe(2)

    const off = await decideWorkerModel({ ...base, turnCount: 2, existingModel: "claude-opus-5-5" }, { enabled: false })
    expect(off).toEqual({ model: "gemini-4-carbon-high", family: "gemini", reason: "followup_default", source: "code", jevMs: 0 })

    const retry4 = await decideWorkerModel(
      { ...base, turnCount: 4, existingModel: "claude-sonnet-5-5" },
      { enabled: true, jev: { key: "k", fetch: failing } },
    )
    expect(retry4).toEqual({ model: "gemini-4-neon-high", family: "gemini", reason: "retry_escalation", source: "code", jevMs: 0 })
    expect(called).toBe(2)
  })

  test("high-risk follow-ups keep their family but not a lower tier; other prior reasons reroute", async () => {
    const base = {
      repo: "r", title: "t", prompt: "Fix the review comment in a.ts", existingModel: "kimi-code/k3.1-pro-highspeed",
      family: "kimi" as const, allowFamilyChange: false,
    }
    for (const priorReason of ["security_or_auth", "money_or_data_integrity"] as const) {
      for (const turnCount of [2, 3]) {
        for (const enabled of [true, false]) {
          const d = await decideWorkerModel({ ...base, turnCount, priorReason }, { enabled, jev: { key: "k", fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch } })
          expect(d).toEqual({ model: "kimi-code/k3.1-pro", family: "kimi", reason: priorReason, source: "code", jevMs: 0 })
        }
      }
    }
    expect((await decideWorkerModel({ ...base, turnCount: 2, priorReason: "cross_module" }, { enabled: false })).model).toBe("kimi-code/k3.1-pro-highspeed")
    expect((await decideWorkerModel({ ...base, turnCount: 1, priorReason: "security_or_auth" }, { enabled: false })).model).toBe("kimi-code/k3.1-pro-highspeed")
  })

  test("localized fixes stay low tier, security enters high tier, and existing families stay sticky", () => {
    const input = { repo: "r", title: "t", prompt: "Fix review comment", turnCount: 2, existingModel: "claude-opus-5-5" }
    expect(pickWorkerModelFromOutcome(workerJev("single_spot", 0.9, 0.05, 0.02), input)).toMatchObject({
      model: "gemini-4-hydrogen-low", family: "gemini", reason: "single_spot",
    })
    expect(pickWorkerModelFromOutcome(workerJev("single_spot", 0.9, 0.9, 0.02), input)).toMatchObject({
      model: "gemini-4-neon-high", family: "gemini", reason: "security_or_auth",
    })
    expect(pickWorkerModelFromOutcome(workerJev("single_spot", 0.9, 0.05, 0.02), { ...input, turnCount: 4 })).toMatchObject({
      model: "gemini-4-neon-high", family: "gemini", reason: "retry_escalation",
    })
    expect(pickWorkerModelFromOutcome(workerJev("single_spot", 0.9, 0.05, 0.02), {
      ...input, family: "kimi", allowFamilyChange: false,
    })).toMatchObject({ model: "kimi-code/kimi-for-coding", family: "kimi" })
  })

  test("falls back cleanly to Gemini Carbon when Jev is unreachable", () => {
    const out = pickWorkerModelFromOutcome({ ok: false, error: "timeout", latencyMs: 1200 }, {
      repo: "r",
      title: "t",
      prompt: "p",
    })
    expect(out).toEqual({ model: "gemini-4-carbon-high", family: "gemini", reason: "fallback", source: "code", jevMs: 1200 })
  })

  test("isKimiSkipped dynamically checks SKIP_KIMI, COMPANION_SKIP_KIMI, and state files without caching", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "kimi-skip-"))
    try {
      expect(isKimiSkipped({}, tmpHome)).toBe(false)
      expect(isKimiSkipped({ SKIP_KIMI: "0", COMPANION_SKIP_KIMI: "false" }, tmpHome)).toBe(false)
      expect(isKimiSkipped({ SKIP_KIMI: "no" }, tmpHome)).toBe(false)

      for (const truthy of ["1", "true", "TRUE", "yes", " YES "]) {
        expect(isKimiSkipped({ SKIP_KIMI: truthy }, tmpHome)).toBe(true)
        expect(isKimiSkipped({ COMPANION_SKIP_KIMI: truthy }, tmpHome)).toBe(true)
      }

      const agentsFlag = join(tmpHome, ".agents", "state", "kimi-skip")
      mkdirSync(join(tmpHome, ".agents", "state"), { recursive: true })
      writeFileSync(agentsFlag, "1\n")
      expect(isKimiSkipped({}, tmpHome)).toBe(true)

      const dynamicInput = { repo: "r", title: "t", prompt: "p", family: "kimi" as const, allowFamilyChange: false, turnCount: 2 }
      expect(await decideWorkerModel(dynamicInput, { enabled: false, env: {}, homeDir: tmpHome })).toMatchObject({
        family: "gemini",
        model: "gemini-4-carbon-high",
      })

      unlinkSync(agentsFlag)
      expect(isKimiSkipped({}, tmpHome)).toBe(false)
      expect(await decideWorkerModel(dynamicInput, { enabled: false, env: {}, homeDir: tmpHome })).toMatchObject({
        family: "kimi",
        model: "kimi-code/k3.1-pro-highspeed",
      })

      const claudeFlag = join(tmpHome, ".claude", "state", "kimi-skip")
      mkdirSync(join(tmpHome, ".claude", "state"), { recursive: true })
      writeFileSync(claudeFlag, "")
      expect(isKimiSkipped({}, tmpHome)).toBe(true)

      unlinkSync(claudeFlag)
      expect(isKimiSkipped({}, tmpHome)).toBe(false)
    } finally {
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test("kimiSkipped maps spec_explicit and focused_feature to Gemini Carbon while preserving Kimi when false", () => {
    const focusedInput = {
      repo: "tls-dashboard-v2",
      title: "Add date filter to trips page",
      prompt: "Add a 30-day filter dropdown to TripsView.vue and update TripsView.test.ts.",
    }
    expect(pickWorkerModelFromOutcome(workerJev("focused_feature", 0.84, 0.12, 0.08), focusedInput, { kimiSkipped: true })).toMatchObject({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "focused_feature",
      source: "jev",
    })
    expect(pickWorkerModelFromOutcome(workerJev("focused_feature", 0.84, 0.12, 0.08), focusedInput, { kimiSkipped: false })).toMatchObject({
      model: "kimi-code/k3.1-pro-highspeed",
      family: "kimi",
      reason: "focused_feature",
      source: "jev",
    })

    const specInput = {
      repo: "claude-companion",
      title: "Wire resolver",
      prompt: "Edit a.ts, b.ts, c.ts; verify with bun test.",
    }
    expect(pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.1, 0.1, 0.85), specInput, { kimiSkipped: true })).toMatchObject({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "spec_explicit",
      source: "jev",
    })
    expect(pickWorkerModelFromOutcome(workerJev("cross_module", 0.9, 0.1, 0.1, 0.85), specInput, { kimiSkipped: false })).toMatchObject({
      model: "kimi-code/k3.1-pro-highspeed",
      family: "kimi",
      reason: "spec_explicit",
      source: "jev",
    })
  })

  test("kimiSkipped switches Kimi follow-up turns to Gemini at the matching tier while preserving non-Kimi families", async () => {
    const followup = {
      repo: "r",
      title: "t",
      prompt: "Fix review comment in router",
      turnCount: 2,
      existingModel: "kimi-code/k3.1-pro-highspeed",
      family: "kimi" as const,
      allowFamilyChange: false,
    }

    expect(pickWorkerModelFromOutcome(workerJev("single_spot", 0.91, 0.05, 0.02), followup, { kimiSkipped: true })).toMatchObject({
      model: "gemini-4-hydrogen-low",
      family: "gemini",
      reason: "single_spot",
    })
    expect(pickWorkerModelFromOutcome(workerJev("focused_feature", 0.85, 0.05, 0.02), followup, { kimiSkipped: true })).toMatchObject({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "focused_feature",
    })
    expect(await decideWorkerModel(followup, { enabled: false, kimiSkipped: true })).toEqual({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "followup_default",
      source: "code",
      jevMs: 0,
    })
    expect(await decideWorkerModel({ ...followup, priorReason: "security_or_auth" }, { enabled: false, kimiSkipped: true })).toEqual({
      model: "gemini-4-neon-high",
      family: "gemini",
      reason: "security_or_auth",
      source: "code",
      jevMs: 0,
    })
    expect(await decideWorkerModel({ ...followup, turnCount: 4 }, { enabled: true, kimiSkipped: true })).toEqual({
      model: "gemini-4-neon-high",
      family: "gemini",
      reason: "retry_escalation",
      source: "code",
      jevMs: 0,
    })

    // Non-Kimi sticky follow-up remains untouched when kimiSkipped is true
    expect(await decideWorkerModel(
      { ...followup, family: "claude", existingModel: "claude-sonnet-5-5" },
      { enabled: false, kimiSkipped: true },
    )).toEqual({
      model: "claude-sonnet-5-5",
      family: "claude",
      reason: "followup_default",
      source: "code",
      jevMs: 0,
    })
  })

  test("kimiSkipped still honors explicit Kimi pins in explicitModel while auto falls back to Gemini", async () => {
    const base = {
      repo: "r",
      title: "t",
      prompt: "Implement feature",
      turnCount: 2,
      family: "kimi" as const,
      existingModel: "kimi-code/k3.1-pro-highspeed",
      allowFamilyChange: false,
    }
    expect(await decideWorkerModel(
      { ...base, explicitModel: "kimi-code/k3.1-pro" },
      { enabled: false, kimiSkipped: true },
    )).toEqual({
      model: "kimi-code/k3.1-pro",
      family: "kimi",
      reason: "explicit",
      source: "code",
      jevMs: 0,
    })
    expect(pickWorkerModelFromOutcome(
      workerJev("focused_feature", 0.88, 0.1, 0.05),
      { ...base, explicitModel: "kimi-code/k3.1-pro-highspeed" },
      { kimiSkipped: true },
    )).toEqual({
      model: "kimi-code/k3.1-pro-highspeed",
      family: "kimi",
      reason: "explicit",
      source: "code",
      jevMs: 0,
    })
    expect(await decideWorkerModel(
      { ...base, explicitModel: "auto" },
      { enabled: false, kimiSkipped: true },
    )).toEqual({
      model: "gemini-4-carbon-high",
      family: "gemini",
      reason: "followup_default",
      source: "code",
      jevMs: 0,
    })
  })
})

describe("Jev brain per-turn model router", () => {
  test("fast-paths [flush] and [rollover] control turns to gemini-4-carbon-low in 0ms", async () => {
    const flush = await decideBrainTurnModel("[flush] Save memory to STATE.md before compact.", "claude-opus-5-5", { enabled: true })
    expect(flush).toEqual({ model: "gemini-4-carbon-low", reason: "control_turn", source: "code", jevMs: 0 })

    const rollover = await decideBrainTurnModel("[rollover] Summarize open work.", "auto", { enabled: true })
    expect(rollover).toEqual({ model: "gemini-4-carbon-low", reason: "control_turn", source: "code", jevMs: 0 })
  })

  test("honors explicit flagship & custom pins (gemini-4-neon-xhigh, gemini-helium-xhigh, kimi-code/k3.1-pro) without calling Jev or downgrading", async () => {
    const helium = await decideBrainTurnModel("Design a new architecture", "gemini-helium-xhigh", { enabled: true })
    expect(helium).toEqual({ model: "gemini-helium-xhigh", reason: "pinned_custom", source: "code", jevMs: 0 })

    // Explicit flagship Neon pin must never downgrade to carbon-low when Jev is enabled or disabled
    const neonEnabled = await decideBrainTurnModel("yes", "gemini-4-neon-xhigh", { enabled: true })
    expect(neonEnabled).toEqual({ model: "gemini-4-neon-xhigh", reason: "pinned_custom", source: "code", jevMs: 0 })

    const neonDisabled = await decideBrainTurnModel("yes", "gemini-4-neon-xhigh", { enabled: false })
    expect(neonDisabled).toEqual({ model: "gemini-4-neon-xhigh", reason: "pinned_custom", source: "code", jevMs: 0 })

    const explicitCarbon = await decideBrainTurnModel("Design a new architecture", "gemini-4-carbon-low", { enabled: true, pinned: true })
    expect(explicitCarbon).toEqual({ model: "gemini-4-carbon-low", reason: "pinned_custom", source: "code", jevMs: 0 })
  })

  test("unpinned default Brain (auto, legacy claude, or default gemini-4-carbon-low) routes through Jev and upgrades planning turns to gemini-4-neon-xhigh", async () => {
    const mockJev = {
      key: "test-key",
      fetch: (async () =>
        new Response(JSON.stringify({
          answers: {
            needs_deep_planning: { type: "noul", noul: 0.92, reasoning: "needs architecture planning" },
            is_routine_merge_or_ack: { type: "noul", noul: 0.05, reasoning: "not routine" },
          },
        }), { status: 200 })) as unknown as typeof fetch,
    }
    for (const unpinned of ["auto", "claude-opus-5-5", "gemini-4-carbon-low", ""]) {
      const dec = await decideBrainTurnModel("Design a new architecture for PR shepherd", unpinned, { enabled: true, jev: mockJev })
      expect(dec.model).toBe("gemini-4-neon-xhigh")
      expect(dec.reason).toBe("planning_turn")
      expect(dec.source).toBe("jev")
    }

    // When KV explicitly pins DEFAULT_GEMINI_BRAIN_MODEL, omitting opts.pinned respects isBrainModelPinned()
    const { setKv } = await import("./brain-store")
    setKv("brain_model", "gemini-4-carbon-low")
    setKv("brain_model_explicit_pin", "1")
    try {
      const pinnedFromKv = await decideBrainTurnModel("Design a new architecture", "gemini-4-carbon-low", { enabled: true, jev: mockJev })
      expect(pinnedFromKv).toEqual({ model: "gemini-4-carbon-low", reason: "pinned_custom", source: "code", jevMs: 0 })
    } finally {
      setKv("brain_model", "auto")
      setKv("brain_model_explicit_pin", "")
    }
  })

  test("routes routine merge requests and short confirmations to gemini-4-carbon-low, and planning turns to gemini-4-neon-xhigh", () => {
    const mergeTurn = pickBrainTurnModelFromOutcome(brainJev(0.08, 0.94), "gemini-4-carbon-low")
    expect(mergeTurn).toEqual({
      model: "gemini-4-carbon-low",
      reason: "routine_turn",
      source: "jev",
      jevMs: 140,
    })

    const planTurn = pickBrainTurnModelFromOutcome(brainJev(0.89, 0.05), "gemini-4-carbon-low")
    expect(planTurn).toEqual({
      model: "gemini-4-neon-xhigh",
      reason: "planning_turn",
      source: "jev",
      jevMs: 140,
    })
  })

  test("avoids unpinned Kimi in Brain auto-routing when kimiSkipped is true while honoring explicit Kimi pins", async () => {
    expect(await decideBrainTurnModel("Scope a new feature", "kimi-code/k3.1-pro", {
      enabled: false,
      kimiSkipped: true,
    })).toEqual({
      model: "gemini-4-carbon-low",
      reason: "fallback",
      source: "code",
      jevMs: 0,
    })

    expect(pickBrainTurnModelFromOutcome(
      { ok: false, error: "timeout", latencyMs: 800 },
      "kimi-code/k3.1-pro",
      { kimiSkipped: true },
    )).toEqual({
      model: "gemini-4-carbon-low",
      reason: "fallback",
      source: "code",
      jevMs: 800,
    })

    expect(await decideBrainTurnModel("Scope a new feature", "kimi-code/k3.1-pro", {
      enabled: false,
      pinned: true,
      kimiSkipped: true,
    })).toEqual({
      model: "kimi-code/k3.1-pro",
      reason: "pinned_custom",
      source: "code",
      jevMs: 0,
    })
  })
})

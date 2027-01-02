/**
 * End-to-end demo of /goal mode against the real GoalManager, MemoryStore and
 * SessionWakes delivery: a scripted agent works a goal across server wakeups,
 * survives a crashed turn via the watchdog, gets blocked, is resumed by the
 * owner, and completes once its acceptance criteria pass.
 *
 *   npx tsx scripts/demo-goal-mode.ts
 */
import { randomUUID } from "node:crypto"
import { MemoryStore } from "../packages/server/src/db/store.js"
import { GoalManager } from "../packages/server/src/runtime/goals.js"
import { goalStore } from "../packages/server/src/plugins/goals/store.js"
import { SessionWakes } from "../packages/server/src/runtime/session-wakes.js"
import { loadConfig } from "../packages/server/src/config.js"
import { SessionOrchestrator } from "../packages/server/src/runtime/lifecycle.js"
import { WarmEndpointPoolProvider } from "../packages/server/src/runtime/opensandbox.js"
import { createCheckpointStorage } from "../packages/server/src/runtime/storage.js"
import { LiteLLMGateway } from "../packages/server/src/gateway/litellm.js"
import type { Run } from "@moyai/shared"

let now = new Date("2026-12-17T10:00:00Z")
const clock = () => now
const minutes = (count: number) => { now = new Date(now.getTime() + count * 60_000) }
const stamp = () => now.toISOString().slice(11, 16)
const say = (who: string, text: string) => console.log(`${stamp()}  ${who.padEnd(9)} ${text}`)

const store = new MemoryStore()
const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" })
const orchestrator = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
  createCheckpointStorage(config), new LiteLLMGateway(config))
const goals = new GoalManager(store, { now: clock })

// CI state the goal's acceptance criterion points at: external truth, not agent memory.
const ci = { green: false, approved: false }

const session = await orchestrator.createSession({ userId: randomUUID() })
let turn = 0
async function startRun(prompt: string): Promise<Run> {
  turn += 1
  return store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: `demo-${turn}`, status: "running",
    prompt, harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: now.toISOString(), finishedAt: null,
  })
}
const finishRun = (run: Run) => store.updateRun(run.id, { finishedAt: now.toISOString(), status: "completed" })

// The real wake delivery path: SessionWakes polls due rows and enqueues a turn.
let delivered: string | null = null
const wakes = new SessionWakes(store, { async sessionPullRequestDetails() { throw new Error() } },
  async (_tx, _session, wake) => { delivered = wake.prompt; return () => {} })

async function tickScheduler(label: string) {
  delivered = null
  await wakes.tick(now)
  if (delivered) say("server", `wake fired → new turn for the agent (${label})`)
  return delivered
}

console.log("=== /goal demo: 'keep main green' — persistent until completion ===\n")

// ── Turn 1: the owner's /goal message becomes a turn; the agent creates the goal.
say("owner", "@Moyai /goal keep main green: fix the failing CI and get the release approved")
let run = await startRun("/goal keep main green")
const created = await goals.create(session, run, {
  objective: "Fix failing CI on main and get the release approved",
  criteria: ["CI on main is green", "release PR is approved"],
  intervalSeconds: 600,
})
say("agent", `goal_create → state=${created.state}, budget ${created.maxTicks} turns`)
say("agent", "worked turn 1: found the flaky test, pushed a fix, CI still running")
let update = await goals.update(session, run, { status: "continue", note: "fix pushed, CI running", nextCheckSeconds: 600 })
say("server", `goal_update(continue) → next check at ${"nextCheckAt" in update ? update.nextCheckAt : "?"}`)
await finishRun(run)

// ── Turn 2 fires from the scheduled wake.
minutes(10)
await tickScheduler("tick 2")
run = await startRun("goal tick")
ci.green = true
say("agent", "worked turn 2: CI is green now, but the release PR has no approval")
update = await goals.update(session, run, { status: "continue", note: "CI green; waiting on approval", nextCheckSeconds: 600 })
await finishRun(run)

// ── Turn 3 crashes before it can call goal_update: the watchdog recovers it.
minutes(10)
await tickScheduler("tick 3")
run = await startRun("goal tick")
say("agent", "worked turn 3: sandbox crashed mid-turn — no goal_update, no wake scheduled ✗")
await finishRun(run)
minutes(9)
await goals.sweep(now)
say("server", `watchdog sweep inside grace period → nothing to do (${(await store.sessionWakes({ sessionId: session.id })).length} wakes)`)
minutes(12)
await goals.sweep(now)
say("server", "watchdog sweep past grace period → re-armed the goal tick ✓")
await tickScheduler("recovered tick 4")

// ── Turn 4: blocked on a human.
run = await startRun("goal tick")
say("agent", "worked turn 4: approval needs a release manager — that's a human")
update = await goals.update(session, run, { status: "blocked", note: "need release manager approval on PR #41" })
say("server", `goal_update(blocked) → state=${update.state}, daily recheck parked`)
await finishRun(run)

// ── The owner unblocks and resumes.
minutes(45)
ci.approved = true
say("owner", "approved PR #41 — /goal resume")
await goals.resume(session)
await tickScheduler("resumed tick 5")

// ── Final turn: criteria verify, goal completes.
run = await startRun("goal tick")
say("agent", `worked turn 5: verified criteria → CI green=${ci.green}, approved=${ci.approved}`)
update = await goals.update(session, run, {
  status: "done", note: "CI run 1832 green; PR #41 approved by release manager",
  criteria: [
    { index: 1, status: "passed", evidence: "CI run 1832 green" },
    { index: 2, status: "passed", evidence: "PR #41 approved by release manager" },
  ],
})
await finishRun(run)
say("server", `goal_update(done) → state=${update.state}; an independent verification turn is scheduled`)

// ── Verification turn: fresh eyes re-check every criterion before the goal closes.
await tickScheduler("verification turn")
run = await startRun("goal verification")
await goals.bindVerificationRun(store, run)
say("agent", "verification turn: re-ran CI check and re-read PR #41 approval from scratch — both hold")
update = await goals.update(session, run, {
  status: "done", note: "independently re-verified: CI run 1832 green; PR #41 approved",
  criteria: [
    { index: 1, status: "passed", evidence: "Rechecked CI run 1832 on main" },
    { index: 2, status: "passed", evidence: "Re-read the approval on PR #41" },
  ],
})
await finishRun(run)
say("server", `goal_update(done) from verification → state=${update.state}; pending wakes: ${(await store.sessionWakes({ sessionId: session.id })).length}`)

const final = await goalStore(store).sessionGoal(session.id)
console.log(`\n=== goal finished: state=${final?.state}, ${final?.ticks} working turns, evidence: "${final?.note}" ===`)
if (final?.state !== "done") process.exit(1)

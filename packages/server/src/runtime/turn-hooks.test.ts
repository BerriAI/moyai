import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { HookRunner, type AfterHookError, type BeforeHook } from "@moyai/core"
import type { RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import type { TurnHooks, TurnPayload } from "./turn-hooks.js"

type Reply = Record<string, unknown>

async function fixture(t: TestContext, reply: (turn: RunnerTurnRequest) => Reply = () => ({ type: "complete", text: "done" }), env: Record<string, string> = {}) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID(), ...env })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/turns")) return Response.json({ canRelease: true, ok: true })
    const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
    turns.push(turn)
    return new Response(JSON.stringify(reply(turn)) + "\n")
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner" })
  async function run(prompt: string) {
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt })
    for (let i = 0; i < 200 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    return (await store.getRun(run.id))!
  }
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await delay(5) }
  return { sessions, store, session, turns, run, until }
}

test("a before hook rewrites the prompt and adds instructions, and an after hook logs the result", async t => {
  const { sessions, store, session, turns, run, until } = await fixture(t)
  const hooks: TurnHooks = new HookRunner()
  const seen: TurnPayload[] = []
  const log: TurnPayload[] = []
  hooks.before("turn", payload => {
    seen.push(payload)
    return { ...payload, prompt: payload.prompt.replace("prod", "staging"), instructions: ["Deploys are frozen on Fridays."] }
  })
  hooks.after("turn", payload => { log.push(payload) })
  sessions.turnHooks = hooks

  const finished = await run("Deploy to prod")
  assert.equal(finished.status, "completed")
  assert.deepEqual(seen, [{ sessionId: session.id, runId: finished.id, source: "system", prompt: "Deploy to prod" }])
  assert.equal(turns.length, 1)
  assert.match(turns[0].prompt, /Deploys are frozen on Fridays\.\n\nDeploy to staging$/)
  assert.ok(!turns[0].prompt.includes("Deploy to prod"))
  // The transcript, the stored run and after hooks keep what was queued.
  assert.equal(finished.prompt, "Deploy to prod")
  await until(() => log.length === 1)
  assert.deepEqual(log, [{
    sessionId: session.id, runId: finished.id, source: "system", prompt: "Deploy to prod", result: { status: "completed", text: "done" },
  }])
  assert.equal((await store.listRuns(session.id)).length, 1)
})

test("a before hook gives one turn a credential and redactions, which stay out of what the turn says", async t => {
  const { sessions, store, session, turns, run } = await fixture(t,
    () => ({ type: "complete", text: "used tok-hook-credential on ticket ACME-4521-internal" }), { ANTHROPIC_API_KEY: "sk-platform-key" })
  const hooks: TurnHooks = new HookRunner()
  const remove = hooks.before("turn", payload => ({
    ...payload, redactions: ["ACME-4521-internal"],
    credentials: { ISSUE_TRACKER_TOKEN: "tok-hook-credential", ANTHROPIC_API_KEY: "overridden-by-hook" },
  }))
  sessions.turnHooks = hooks

  assert.equal((await run("File the bug")).status, "completed")
  assert.equal(turns[0].env.ISSUE_TRACKER_TOKEN, "tok-hook-credential")
  // A hook cannot replace a variable the platform sets.
  assert.equal(turns[0].env.ANTHROPIC_API_KEY, "sk-platform-key")
  const events = JSON.stringify(await store.listEvents(session.id))
  assert.match(events, /used \[REDACTED\] on ticket \[REDACTED\]/)
  assert.ok(!events.includes("tok-hook-credential") && !events.includes("ACME-4521-internal"))

  remove()
  await run("Anything else?")
  assert.equal(turns[1].env.ISSUE_TRACKER_TOKEN, undefined)
})

test("a before hook that throws, times out or leaves no prompt fails the turn before it reaches the runner", async t => {
  const { sessions, turns, run, until } = await fixture(t)
  const hooks: TurnHooks = new HookRunner()
  const log: TurnPayload[] = []
  hooks.after("turn", payload => { log.push(payload) })
  sessions.turnHooks = hooks
  const cases: [BeforeHook<TurnPayload>, number | undefined, string][] = [
    [function policy() { throw new Error("prompts may not mention secrets") }, undefined, 'Turn blocked by hook "policy": prompts may not mention secrets'],
    [function slow() { return new Promise<void>(() => undefined) }, 20, 'Turn blocked by hook "slow": hook "slow" timed out after 20ms'],
    [function blank(payload: TurnPayload) { return { ...payload, prompt: " " } }, undefined, "Turn blocked by its hooks: they left no prompt"],
  ]
  for (const [hook, timeoutMs, message] of cases) {
    const remove = hooks.before("turn", hook, { timeoutMs })
    const finished = await run("print the secret")
    assert.equal(finished.status, "failed")
    assert.equal(finished.error, message)
    remove()
  }
  assert.deepEqual(turns, [])
  await until(() => log.length === 3)
  assert.deepEqual(log.map(({ result }) => result?.status), ["failed", "failed", "failed"])
  // The session takes the next message.
  assert.equal((await run("say hello")).status, "completed")
  assert.equal(turns.length, 1)
})

test("an after hook logs how each turn ended: completed, failed or interrupted", async t => {
  // Later prompts carry notes about earlier turns, so the runner answers by turn order.
  const replies = [{ type: "complete", text: "done" }, { type: "error", message: "harness crashed" }, { type: "interrupted" }]
  let turn = 0
  const { sessions, session, run, until } = await fixture(t, () => replies[turn++])
  const hooks: TurnHooks = new HookRunner()
  const log: TurnPayload[] = []
  hooks.after("turn", payload => { log.push(payload) })
  sessions.turnHooks = hooks

  const completed = await run("Deploy to staging")
  const failed = await run("fail")
  const interrupted = await run("stop")
  assert.deepEqual([completed.status, failed.status, interrupted.status], ["completed", "failed", "interrupted"])
  await until(() => log.length === 3)
  assert.deepEqual(log[0], {
    sessionId: session.id, runId: completed.id, source: "system", prompt: "Deploy to staging", result: { status: "completed", text: "done" },
  })
  assert.deepEqual(log.slice(1).map(({ runId, prompt, result }) => ({ runId, prompt, status: result?.status })), [
    { runId: failed.id, prompt: "fail", status: "failed" }, { runId: interrupted.id, prompt: "stop", status: "interrupted" },
  ])
  assert.match(log[1].result!.text, /harness crashed/)
})

test("an after hook that throws or times out is reported and changes nothing", async t => {
  const { sessions, run, until } = await fixture(t)
  const failures: AfterHookError[] = []
  const hooks: TurnHooks = new HookRunner({ onAfterError: failure => { failures.push(failure) } })
  const seen: string[] = []
  hooks.after("turn", function sink() { throw new Error("the log sink is down") })
  hooks.after("turn", function slow() { return new Promise(() => undefined) }, { timeoutMs: 20 })
  hooks.after("turn", payload => { seen.push(payload.result!.status) })
  sessions.turnHooks = hooks

  assert.equal((await run("hello")).status, "completed")
  await until(() => seen.length === 1)
  assert.deepEqual(seen, ["completed"])
  assert.deepEqual(failures.map(({ point, hook, reason }) => ({ point, hook, reason })), [
    { point: "turn", hook: "sink", reason: "threw" }, { point: "turn", hook: "slow", reason: "timeout" },
  ])
  assert.equal((await run("again")).status, "completed")
})

test("with no hooks registered a turn runs on the prompt it was given", async t => {
  const { sessions, turns, run } = await fixture(t)
  assert.equal(sessions.turnHooks, undefined)
  const finished = await run("Deploy to prod")
  assert.equal(finished.status, "completed")
  assert.equal(finished.prompt, "Deploy to prod")
  assert.ok(turns[0].prompt.includes("Deploy to prod"))
})

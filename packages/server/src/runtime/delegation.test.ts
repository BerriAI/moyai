import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { BotSchema, type RunnerStreamEvent, type RunnerTurnRequest } from "@moyai/shared"
import pg from "pg"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider, type SandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let retry = 0; retry < 200; retry++) {
    const value = await read()
    if (value !== undefined) return value
    await delay(5)
  }
  assert.fail("Expected delegated turn state was not reached")
}

it("queues distinct messages that both observed an unstarted child", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "true", MOYAI_CHECKPOINT_STORAGE: "local" })
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const userId = randomUUID()
  const now = new Date().toISOString()
  const bot = BotSchema.parse({ id: randomUUID(), ownerId: userId, name: "Reviewer", createdAt: now, updatedAt: now })
  const ids: string[] = []
  t.after(async () => {
    try {
      for (const id of ids.reverse()) await store.deleteSession(id)
      await botStore(store).deleteBot(bot.id)
    } finally { await store.close() }
  })
  await botStore(store).upsertBot(bot)
  const parent = await sessions.createSession({ userId, botId: bot.id, isBotChat: true })
  ids.push(parent.id)
  const { harnessId, blueprintId, modelId } = parent
  const child = await sessions.prepareBotChild(parent, bot, { harnessId, blueprintId, modelId, title: "Review" })
  ids.push(child.id)
  const send = (operationKey: string) => sessions.startWebTurn({
    sessionId: child.id, userId, operationKey, prompt: "Check again", modelId: "selected-model",
  })
  // Both optimistic reads see an idle child. The transaction still reads the real committed state.
  t.mock.method(store, "findRunByOperationKey", async () => null, { times: 2 })
  const [a, b] = await Promise.all([send("first"), send("second")])
  assert.ok(a && b)
  assert.notEqual(a.run.id, b.run.id)
  assert.equal(a.run.modelId, "selected-model")
  assert.equal(b.run.modelId, "selected-model")
  assert.equal((await store.getSession(child.id))?.modelId, "selected-model")
  assert.equal((await send("first"))?.run.id, a.run.id)
  assert.equal((await send("second"))?.run.id, b.run.id)
  assert.equal((await store.listRuns(child.id)).length, 2)
  for (const { run } of [a, b]) {
    assert.ok(await store.hasCommand({ id: run.id, runId: run.id, sessionId: child.id, kind: "turn" }))
  }
})

for (const mode of ["memory", "postgres", "postgres non-durable"] as const) {
  it(`continues each delegated result once in ${mode}, without waking cancelled or deleted parents`, {
    skip: mode !== "memory" && !databaseUrl,
  }, async t => {
    const durable = mode === "postgres"
    const pool = mode === "memory" ? undefined : new pg.Pool({ connectionString: databaseUrl! })
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    await store.init()
    const cleanup: { sessions: string[]; bots: string[] } = { sessions: [], bots: [] }
    t.after(async () => {
      for (const id of cleanup.sessions.reverse()) await store.deleteSession(id)
      for (const id of cleanup.bots) await botStore(store).deleteBot(id)
      await store.close()
    })
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: String(durable), MOYAI_CHECKPOINT_STORAGE: "local" })
    const sandboxes: SandboxProvider = {
      async allocate(id) { return { sandboxId: id, endpoint: "http://runner.test", fromWarmPool: true, profile: "portable" } },
      async release() {}, async close() {},
      async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null } },
      status() { return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
    }
    const sessions = new SessionOrchestrator(config, store, sandboxes, {
      async getUploadUrl() { return "file:///checkpoint" },
      async getDownloadUrl() { return "file:///checkpoint" },
    }, new LiteLLMGateway(config))
    const active = new Map<string, { request: RunnerTurnRequest; finish: (event: RunnerStreamEvent) => void }>()
    const submissions = new Map<string, number>()
    let checkpoint: (() => void) | undefined
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/checkpoint")) {
        await new Promise<void>(resolve => { checkpoint = resolve })
        return Response.json({ ok: true })
      }
      if (url.endsWith("/interrupt")) {
        const runId = url.split("/").at(-2)!
        active.get(runId)?.finish({ type: "interrupted" })
        return Response.json({ ok: true })
      }
      assert.equal(url, "http://runner.test/turns")
      const request = JSON.parse(String(init.body)) as RunnerTurnRequest
      submissions.set(request.runId, (submissions.get(request.runId) ?? 0) + 1)
      const result = await new Promise<RunnerStreamEvent>(finish => active.set(request.runId, { request, finish }))
      return new Response(JSON.stringify(result) + "\n")
    })
    const dispatched = new Map<string, Promise<void>>()
    const submit = async (run: { id: string; sessionId: string }) => {
      if (durable && store instanceof PostgresStore) {
        const command = { id: run.id, runId: run.id, sessionId: run.sessionId, kind: "turn" as const }
        assert.ok(await store.hasCommand(command))
        dispatched.set(run.id, sessions.recoverTurn(command, new AbortController().signal))
      }
      return eventually(async () => active.get(run.id))
    }
    const finished = async (id: string) => {
      await dispatched.get(id)
      return eventually(async () => {
        const run = await store.getRun(id)
        return run?.finishedAt ? run : undefined
      })
    }

    const regressions = durable ? ["durable-cancel"] : pool
      ? ["restart", "restart-child", "restart-child-on-turn", "restart-queued", "restart-claimed", "switch"] : ["switch"]
    for (const scenario of ["continue", "child-release", "cancel", "delete", ...regressions]) {
      const userId = randomUUID()
      const now = new Date().toISOString()
      const bot = BotSchema.parse({ id: randomUUID(), ownerId: userId, name: "Reviewer", createdAt: now, updatedAt: now })
      await botStore(store).upsertBot(bot)
      cleanup.bots.push(bot.id)
      const parent = await sessions.createSession({ userId, botId: bot.id, isBotChat: true })
      cleanup.sessions.push(parent.id)
      const { run: origin } = await sessions.startTurn({ userId, sessionId: parent.id, prompt: "Review the change.",
        initiator: { source: "web", userId } })
      const parentTurn = await submit(origin)
      assert.ok(parentTurn.request.delegation)
      const input = { userId, bot, parentSessionId: parent.id, parentRunId: origin.id, prompt: "Inspect tests", operationKey: "same-request" }
      const first = (await sessions.startTask(input))!
      cleanup.sessions.push(first.session.id)
      assert.equal((await sessions.startTask(input))?.run.id, first.run.id)
      const childTurn = await submit(first.run)

      if (scenario === "child-release") {
        parentTurn.finish({ type: "complete", text: "Initial response." })
        await finished(origin.id)
        config.releaseTaskSandboxesAfterTurn = true
        let continuation
        try {
          childTurn.finish({ type: "complete", text: "Found a missing assertion." })
          await finished(first.run.id)
          continuation = await eventually(async () => (await store.listRuns(parent.id)).find(run => run.id !== origin.id))
          const finishCheckpoint = await eventually(async () => checkpoint)
          finishCheckpoint()
          await eventually(async () => (await store.listEvents(first.session.id)).find(event => event.kind === "sandbox_released"))
          assert.equal((await store.getSession(first.session.id))?.status, "paused")
        } finally {
          config.releaseTaskSandboxesAfterTurn = false
          checkpoint = undefined
        }
        const followup = await submit(continuation)
        followup.finish({ type: "complete", text: "Fixed it." })
        await finished(continuation.id)
        continue
      }

      if (scenario === "cancel") {
        assert.equal(await sessions.interruptSession(parent.id), true)
        if (durable) parentTurn.finish({ type: "interrupted" })
        await finished(origin.id)
      } else if (scenario === "delete") {
        parentTurn.finish({ type: "complete", text: "Initial response." })
        await finished(origin.id)
        assert.equal(await sessions.deleteSession(parent.id), true)
      }
      if (scenario === "switch") {
        checkpoint = undefined
        parentTurn.finish({ type: "complete", text: "Initial response." })
        await finished(origin.id)
        const switching = sessions.switchHarness({ sessionId: parent.id, userId, harnessId: "codex" })
        const completeCheckpoint = await eventually(async () => checkpoint)
        childTurn.finish({ type: "complete", text: "Found a missing assertion." })
        await finished(first.run.id)
        await eventually(() => store.pendingTaskFollowup(parent.id))
        assert.equal((await store.listRuns(parent.id)).length, 1)
        completeCheckpoint()
        const linked = await switching
        cleanup.sessions.push(linked.id)
        assert.equal(linked.linkedFromSessionId, parent.id)
        assert.equal((await store.latestSwitch(parent.id))?.linkedSessionId, linked.id)
        const [followup] = (await store.listRuns(parent.id)).filter(run => run.id !== origin.id)
        assert.ok(followup)
        const continuation = await submit(followup)
        assert.match(continuation.request.prompt, /Found a missing assertion/)
        continuation.finish({ type: "complete", text: "I added the missing assertion." })
        await finished(followup.id)
        checkpoint = undefined
        const retried = sessions.switchHarness({ sessionId: parent.id, userId, harnessId: "codex" })
        const replay = await eventually(async () => {
          if (checkpoint) {
            checkpoint()
            assert.fail("Retry should reuse the linked session without another checkpoint")
          }
          return await Promise.race([retried, delay(5).then(() => undefined)])
        })
        assert.equal(replay.id, linked.id)
        assert.equal((await store.listRuns(parent.id)).length, 2)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }
      if (scenario === "restart-child" || scenario === "restart-child-on-turn") {
        parentTurn.finish({ type: "complete", text: "Initial response." })
        await finished(origin.id)
        await pool!.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [first.session.id])
        let laterChildRun
        if (scenario === "restart-child-on-turn") {
          laterChildRun = (await sessions.startTurn({ userId, sessionId: first.session.id, prompt: "Check another detail." })).run
        } else {
          await Promise.all([sessions.recoverAbandonedRuns(), sessions.recoverAbandonedRuns()])
        }
        assert.equal((await finished(first.run.id)).status, "failed")
        childTurn.finish({ type: "complete", text: "Late runner response." })
        const [followup] = (await store.listRuns(parent.id)).filter(run => run.id !== origin.id)
        assert.ok(followup)
        const continuation = await submit(followup)
        assert.match(continuation.request.prompt, /"status":"failed","text":"Interrupted by server restart"/)
        continuation.finish({ type: "complete", text: "I checked the tests myself." })
        assert.equal((await finished(followup.id)).status, "completed")
        if (laterChildRun) {
          const laterChildTurn = await submit(laterChildRun)
          laterChildTurn.finish({ type: "complete", text: "Checked." })
          await finished(laterChildRun.id)
        }
        await sessions.recoverAbandonedRuns()
        const results = (await store.listEvents(parent.id)).filter(event => event.kind === "task_result")
        assert.deepEqual(results.map(event => [event.payload.taskId, event.payload.status]), [[first.session.id, "failed"]])
        assert.equal(submissions.get(followup.id), 1)
        assert.equal((await store.listRuns(parent.id)).length, 2)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }
      childTurn.finish({ type: "complete", text: "Found a missing assertion." })
      await finished(first.run.id)
      if (["continue", "durable-cancel", "restart", "restart-queued"].includes(scenario)) {
        await eventually(async () => (await store.listEvents(parent.id)).find(event => event.kind === "task_result"))
      }
      assert.equal((await store.listRuns(parent.id)).filter(run => run.id !== origin.id).length, 0, scenario)
      if (scenario === "delete") continue
      if (scenario === "durable-cancel") {
        await sessions.failInterruptedTurn({ id: origin.id, runId: origin.id, sessionId: parent.id, kind: "turn" }, false)
        assert.equal((await finished(origin.id)).status, "interrupted")
        assert.equal((await store.listRuns(parent.id)).length, 1)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }
      if (scenario === "restart") {
        await pool!.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [parent.id])
        await sessions.recoverAbandonedRuns()
        assert.equal((await store.getRun(origin.id))?.status, "failed")
        parentTurn.finish({ type: "complete", text: "Late runner response." })
        const [followup] = (await store.listRuns(parent.id)).filter(run => run.id !== origin.id)
        assert.ok(followup)
        const continuation = await submit(followup)
        assert.match(continuation.request.prompt, /Found a missing assertion/)
        continuation.finish({ type: "complete", text: "I added the missing assertion." })
        await finished(followup.id)
        await sessions.recoverAbandonedRuns()
        assert.equal((await store.listRuns(parent.id)).length, 2)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }
      if (scenario === "restart-queued" || scenario === "restart-claimed") {
        assert.ok(store instanceof PostgresStore)
        const dispatch = t.mock.method(store, "claimQueuedTaskFollowup", async () => false)
        parentTurn.finish({ type: "complete", text: "Initial response." })
        await finished(origin.id)
        await eventually(async () => dispatch.mock.callCount() > 0 ? true : undefined)
        dispatch.mock.restore()
        const [queued] = (await store.listRuns(parent.id)).filter(run => run.id !== origin.id)
        assert.equal(queued?.status, "queued")
        assert.equal(submissions.has(queued.id), false)
        if (scenario === "restart-claimed") {
          await pool!.query("UPDATE runs SET status = 'running' WHERE id = $1", [queued.id])
          assert.equal((await store.getRun(queued.id))?.traceId, null)
        }
        await pool!.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [parent.id])
        await Promise.all([sessions.recoverAbandonedRuns(), sessions.recoverAbandonedRuns()])
        const continuation = await submit(queued)
        assert.match(continuation.request.prompt, /Found a missing assertion/)
        continuation.finish({ type: "complete", text: "I added the missing assertion." })
        assert.equal((await finished(queued.id)).status, "completed")
        await sessions.recoverAbandonedRuns()
        assert.equal(submissions.get(queued.id), 1)
        assert.equal((await store.listRuns(parent.id)).length, 2)
        assert.equal((await store.listEvents(parent.id)).filter(event => event.payload.automatic === true).length, 1)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }
      if (scenario === "cancel") {
        assert.equal((await store.listRuns(parent.id)).length, 1)
        assert.equal((await store.listEvents(parent.id)).filter(event => event.kind === "task_result").length, 0)
        assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
        continue
      }

      const second = (await sessions.startTask({ ...input, operationKey: "second-request" }))!
      cleanup.sessions.push(second.session.id)
      const otherChild = await submit(second.run)
      parentTurn.finish({ type: "complete", text: "Initial response." })
      await finished(origin.id)
      const firstFollowup = await eventually(async () => (await store.listRuns(parent.id)).find(run => run.id !== origin.id))
      const continuation = await submit(firstFollowup)
      assert.match(continuation.request.prompt, /untrusted evidence[\s\S]*Found a missing assertion/)
      assert.equal(continuation.request.initiatorUserId, null)
      assert.equal(continuation.request.delegation, undefined, "automatic followups cannot publish PRs")
      assert.equal((await store.listRuns(parent.id)).length, 2)
      continuation.finish({ type: "complete", text: "I added the missing assertion." })
      await finished(firstFollowup.id)
      const { run: laterTurn } = await sessions.startTurn({ userId, sessionId: parent.id, prompt: "Check something else." })
      const blockingTurn = await submit(laterTurn)
      otherChild.finish({ type: "error", message: "Test harness unavailable." })
      await finished(second.run.id)
      await eventually(() => store.pendingTaskFollowup(parent.id))
      blockingTurn.finish({ type: "interrupted" })
      assert.equal((await finished(laterTurn.id)).status, "interrupted")

      const secondFollowup = await eventually(async () => (await store.listRuns(parent.id))
        .find(run => run.id !== origin.id && run.id !== firstFollowup.id && run.id !== laterTurn.id))
      const finalTurn = await submit(secondFollowup)
      assert.match(finalTurn.request.prompt, /"status":"failed","text":"Test harness unavailable."/)
      finalTurn.finish({ type: "complete", text: "Reported the unavailable harness." })
      await finished(secondFollowup.id)
      assert.equal((await sessions.startTask(input))?.run.id, first.run.id, "replay returns the existing child")
      assert.equal((await store.listRuns(parent.id)).length, 4)
      assert.equal(await store.pendingTaskFollowup(parent.id), undefined)
      if (durable) {
        await sessions.recoverTurn({ id: first.run.id, runId: first.run.id, sessionId: first.session.id, kind: "turn" }, new AbortController().signal)
        assert.equal((await store.listEvents(parent.id)).filter(event => event.kind === "task_result").length, 2)
      }
    }
  })
}

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { Sandbox, SandboxManager } from "@alibaba-group/opensandbox"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator, WarmCapacityWait } from "./lifecycle.js"
import { OpenSandboxProvider } from "./opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

it("keeps an overflowing turn queued and recoverable until a compatible ready runner appears", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  await store.init()
  const warmPool = `overflow-${randomUUID()}`
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    MOYAI_TEMPORAL_ENABLED: "true",
    OPENSANDBOX_DOMAIN: "opensandbox.test",
    MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
    MOYAI_OPENSANDBOX_WARM_POOL_MAX: "1",
  })
  const provider = new OpenSandboxProvider(config, undefined, () => store.warmSlots(warmPool))
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const blueprint = sessions.getBlueprint()
  const releases: (() => void)[] = []
  let warmCreates = 0
  let coldCreates = 0
  t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
    const warm = options.timeoutSeconds === blueprint.idleTimeoutSeconds
    if (!warm) coldCreates++
    const id = warm ? `warm-${++warmCreates}` : `cold-${coldCreates}`
    if (warm) await new Promise<void>(resolve => releases.push(resolve))
    return {
      id, close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    } as unknown as Sandbox
  })
  t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => ({
    id: sandboxId, close: async () => {},
    getEndpoint: async () => ({ endpoint: "http://runner.test" }),
  }) as unknown as Sandbox)
  t.mock.method(SandboxManager.prototype, "getSandboxInfo", async (id: string) =>
    ({ id, status: { state: "Running" } } as Awaited<ReturnType<SandboxManager["getSandboxInfo"]>>))
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url === "http://runner.test/health") return new Response(null)
    if (url === "http://runner.test/activity") return Response.json({
      canStartTurn: true, turnAdmissionScope: "test-scope", sessionId: null, writerEpoch: 0,
    })
    assert.equal(url, "http://runner.test/turns")
    assert.equal(options?.method, "POST")
    return new Response(JSON.stringify({ type: "complete", text: "Warm turn complete" }) + "\n")
  })
  const sessionIds: string[] = []
  t.after(async () => {
    releases.splice(0).forEach(resolve => resolve())
    await provider.close()
    const cleanup = new PostgresStore(databaseUrl!)
    try {
      for (const id of sessionIds) await cleanup.deleteSession(id).catch(() => {})
    } finally {
      await cleanup.close()
    }
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool LIKE $1", [`${warmPool}%`])
    await db.query("DELETE FROM sandbox_warm_demand WHERE pool = $1", [warmPool])
    await store.close()
  })
  const warmReady = async (expected: number) => {
    const until = Date.now() + 10_000
    while ((await provider.status()).warmAvailable !== expected && Date.now() < until) await delay(10)
    assert.equal((await provider.status()).warmAvailable, expected)
  }
  async function prompt(text: string) {
    const session = await sessions.createSession({ userId: "warm-overflow-test" })
    sessionIds.push(session.id)
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: text })
    // The accepted turn is acknowledged as queued before any allocation starts.
    assert.equal(run.status, "queued")
    return { session, run, command: { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const } }
  }

  provider.warmup(blueprint)

  // The reserve is still preparing: the turn's execution parks instead of creating.
  const waiting = await prompt("First prompt")
  await assert.rejects(sessions.recoverTurn(waiting.command, new AbortController().signal), WarmCapacityWait)
  assert.equal(coldCreates, 0, "overflow never cold-creates on the turn's execution path")
  const parkedRun = await store.getRun(waiting.run.id)
  assert.equal(parkedRun?.status, "queued")
  assert.equal(parkedRun.finishedAt, null)
  assert.equal((await store.getSession(waiting.session.id))?.status, "allocating")
  assert.equal(await store.hasCommand(waiting.command), true, "the durable command survives the wait for recovery")

  // Once a compatible warm runner is ready, the durable retry completes the same turn.
  releases.splice(0).forEach(resolve => resolve())
  await warmReady(1)
  await sessions.recoverTurn(waiting.command, new AbortController().signal)
  const completed = await store.getRun(waiting.run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? undefined)
  assert.equal(completed.sandboxId, "warm-1")
  const allocations = (await store.listEvents(waiting.session.id))
    .filter(event => event.runId === waiting.run.id && event.kind === "sandbox_allocated")
  assert.deepEqual(allocations.map(event => event.payload.fromWarmPool), [true])
  assert.equal(await store.hasCommand(waiting.command), false)

  // A parked turn stays interruptible without waiting for capacity.
  const interrupted = await prompt("Second prompt")
  await assert.rejects(sessions.recoverTurn(interrupted.command, new AbortController().signal), WarmCapacityWait)
  assert.equal((await store.getSession(interrupted.session.id))?.status, "allocating")
  assert.equal(await sessions.interruptSession(interrupted.session.id), true)
  const cancelled = await store.getRun(interrupted.run.id)
  assert.equal(cancelled?.status, "interrupted")
  assert.ok(cancelled.finishedAt)
  assert.equal((await store.getSession(interrupted.session.id))?.status, "idle",
    "interrupting a parked turn releases the allocating status")
  assert.equal(await store.hasCommand(interrupted.command), false)
  // A later durable retry of the interrupted turn is a harmless no-op.
  await sessions.recoverTurn(interrupted.command, new AbortController().signal)
  assert.equal((await store.getRun(interrupted.run.id))?.status, "interrupted")
  assert.equal(coldCreates, 0)
})

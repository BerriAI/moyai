import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Sandbox, SandboxApiException, SandboxManager, type SandboxInfo } from "@alibaba-group/opensandbox"
import { RUNNER_BOOT_ID_HEADER, RUNNER_SANDBOX_ID_HEADER, RUNNER_TURN_SCOPE_HEADER } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { checkpointAbandonedAfterMs } from "./checkpoint-policy.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { OpenSandboxProvider, WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { LocalWarmSlots } from "./warm-slots.js"

test("connect consults authoritative state and rejects a Failed sandbox despite 200 lookups", async t => {
  let host!: string
  const states: Record<string, string[]> = {
    "sb-failed": ["Failed"], "sb-live": ["Pending", "Running"],
    "sb-stopping": ["Stopping", "Terminated"], "sb-stalled": ["Pending"],
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url!, `http://${host}`)
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
    const match = /^\/v1\/sandboxes\/([^/]+)(\/endpoints\/\d+)?$/.exec(url.pathname)
    if (req.method === "GET" && match && states[match[1]]) {
      // The control plane keeps answering HTTP 200 for a Failed sandbox, and
      // its recorded pod IP may already front another live sandbox.
      if (match[2]) return json(200, { endpoint: host })
      const sequence = states[match[1]]
      const state = sequence.length > 1 ? sequence.shift() : sequence[0]
      return json(200, {
        id: match[1], entrypoint: [], metadata: {}, createdAt: new Date().toISOString(),
        expiresAt: null, status: { state },
      })
    }
    return json(404, { code: "NOT_FOUND", message: "no such sandbox" })
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address === "object")
  host = `127.0.0.1:${address.port}`
  const provider = new OpenSandboxProvider({
    ...loadConfig({
      OPENSANDBOX_DOMAIN: host,
      OPENSANDBOX_PROTOCOL: "http",
    }),
    openSandboxWarmPoolMin: 0,
    openSandboxWarmPoolMax: 0,
    openSandboxReadyTimeoutSeconds: 2,
  })
  t.after(() => provider.close())
  assert.equal((await provider.connect("sb-live")).endpoint, `http://${host}`)
  await assert.rejects(provider.connect("sb-failed"), /Failed/)
  await assert.rejects(provider.connect("sb-stopping"), /Terminated/)
  await assert.rejects(provider.connect("sb-stalled", AbortSignal.timeout(200)), /not ready \(state: Pending\)/)
})

interface PodRunner {
  activity: Record<string, unknown>
  turns: string[]
  eventLookups?: string[]
  complete: boolean
}

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

async function incidentFixture(t: TestContext, durable = false, warmEndpoints = false) {
  const config = {
    ...loadConfig({
      OPENSANDBOX_DOMAIN: warmEndpoints ? undefined : "opensandbox.example.internal",
      MOYAI_SANDBOX_ENDPOINTS: warmEndpoints ? "http://pod-1.test" : undefined,
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_TEMPORAL_ENABLED: String(durable),
      DATABASE_URL: durable ? databaseUrl : undefined,
      MOYAI_SESSION_SECRET: randomUUID(),
    }),
    openSandboxWarmPoolMin: 0,
    openSandboxWarmPoolMax: 0,
  }
  const store = durable ? new PostgresStore(databaseUrl!) : new MemoryStore()
  await store.init()
  const slots = store instanceof PostgresStore ? store.warmSlots(config.internalUrl) : new LocalWarmSlots()
  const provider = new OpenSandboxProvider(config, undefined, slots)
  t.after(() => provider.close())
  const states = new Map<string, string>()
  const podBySandbox = new Map<string, string>()
  let created = 0
  const fake = (id: string) => ({
    id,
    close: async () => {},
    getEndpoint: async () => ({ endpoint: podBySandbox.get(id)! }),
  }) as unknown as Sandbox
  t.mock.method(Sandbox, "create", async () => {
    const id = `sandbox-${++created}`
    podBySandbox.set(id, `http://pod-${created}.test`)
    states.set(id, "Running")
    return fake(id)
  })
  t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => fake(sandboxId))
  t.mock.method(SandboxManager.prototype, "getSandboxInfo", async (id: string) => ({
    id, status: { state: states.get(id) ?? "Running" },
  }) as unknown as SandboxInfo)
  const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  // Each pod IP serves whatever runner currently sits behind it.
  const pods = new Map<string, PodRunner>()
  const healthy = (sandboxId: string, sessionId: string | null = null, writerEpoch = 0): PodRunner => ({
    activity: { activeTurns: 0, backgroundProcesses: 0, canRelease: true, sessionId, writerEpoch, sandboxId,
      turnAdmissionScope: randomUUID() },
    turns: [],
    complete: true,
  })
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const pod = pods.get(url.origin)
    if (!pod) throw new Error(`No pod serves ${url.origin}`)
    if (url.pathname === "/health") return new Response(null, { status: 200 })
    if (url.pathname === "/activity") return Response.json(pod.activity)
    if (/^\/turns\/[^/]+\/events$/.test(url.pathname) && pod.eventLookups) {
      const scope = new Headers(init?.headers).get(RUNNER_TURN_SCOPE_HEADER)
      assert.equal(scope, pod.activity.turnAdmissionScope)
      pod.eventLookups.push(url.pathname)
      return new Response(null, { status: 404 })
    }
    if (url.pathname === "/turns" && init?.method === "POST") {
      if (pod.eventLookups) assert.equal(new Headers(init.headers).get(RUNNER_TURN_SCOPE_HEADER), pod.activity.turnAdmissionScope)
      const { prompt } = JSON.parse(String(init.body)) as { prompt: string }
      pod.turns.push(prompt.replace("User request:\n", ""))
      if (!pod.complete) {
        return Response.json({ error: "Sandbox bound to another session", code: "STALE_WRITER" }, { status: 409 })
      }
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    }
    if (/^\/turns\/[^/]+\/interrupt$/.test(url.pathname)) return Response.json({ ok: true })
    throw new Error(`Unexpected request ${url}`)
  })
  const storage = createCheckpointStorage(config)
  const sandboxes = warmEndpoints ? new WarmEndpointPoolProvider(["http://pod-1.test"]) : provider
  const sessions = new SessionOrchestrator(config, store, sandboxes, storage, new LiteLLMGateway(config))
  const userId = "owner"
  const session = await sessions.createSession({ userId })
  const beforeStoreClose: Array<() => Promise<unknown>> = []
  t.after(async () => {
    try {
      for (const cleanup of beforeStoreClose) await cleanup()
      await store.deleteSession(session.id)
    } finally { await store.close() }
  })
  async function turn(prompt: string) {
    const { run } = await sessions.startTurn({ sessionId: session.id, userId, prompt, initiator: { source: "web", userId } })
    for (let i = 0; i < 400 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    const finished = await store.getRun(run.id)
    assert.ok(finished?.finishedAt, "turn did not finish")
    return finished
  }
  return { store, storage, slots, sessions, session, states, podBySandbox, pods, healthy, turn, renew, kill, beforeStoreClose, allocations: () => created }
}

test("retries a transient non-durable activity probe without sending an unfenced prompt", async t => {
  const f = await incidentFixture(t)
  const pod = f.healthy("sandbox-1")
  f.pods.set("http://pod-1.test", pod)
  const fetch = globalThis.fetch
  let probes = 0
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/activity") && ++probes === 1) return new Response(null, { status: 503 })
    if (String(input).endsWith("/turns")) {
      assert.equal(new Headers(init?.headers).get(RUNNER_TURN_SCOPE_HEADER), pod.activity.turnAdmissionScope)
    }
    return fetch(input, init)
  })

  const run = await f.turn("Retry the probe")
  assert.equal(run.status, "completed", run.error ?? undefined)
  assert.equal(probes, 2)
  assert.deepEqual(pod.turns, ["Retry the probe"])
})

for (const hasCheckpoint of [true, false]) {
  test(`recovers from an in-place runner restart ${hasCheckpoint ? "with" : "without"} a checkpoint`, async t => {
    const f = await incidentFixture(t)
    const original = f.healthy("sandbox-1")
    const restarted = f.healthy("sandbox-1")
    const replacement = f.healthy("sandbox-2")
    for (const pod of [original, restarted, replacement]) pod.activity.bootId = randomUUID()
    f.pods.set("http://pod-1.test", original)
    f.pods.set("http://pod-2.test", replacement)
    assert.equal((await f.turn("First turn")).status, "completed")
    const checkpointKey = hasCheckpoint ? "checkpoints/restarted/epoch-1.tar.gz" : null
    await f.store.updateSession(f.session.id, {
      latestCheckpointKey: checkpointKey,
      nativeSessionId: "working-native-session",
      checkpointNativeSessionId: hasCheckpoint ? "saved-native-session" : null,
    })
    const submissions: Array<{ restoreUrl?: string | null; nativeSessionId?: string | null }> = []
    const fetchImpl = globalThis.fetch
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/turns") && init?.method === "POST") submissions.push(JSON.parse(String(init.body)))
      return fetchImpl(input, init)
    })
    f.pods.set("http://pod-1.test", restarted)

    const run = await f.turn("After restart")
    assert.equal(run.status, "completed", run.error ?? undefined)
    assert.deepEqual(restarted.turns, [], "the restarted runner cannot serve the old workspace")
    assert.equal(replacement.turns.length, 1)
    assert.match(replacement.turns[0], /The sandbox restarted.*\n\nAfter restart$/)
    assert.equal(submissions.length, 1)
    if (checkpointKey) {
      const expected = new URL(await f.storage.getDownloadUrl(checkpointKey))
      const actual = new URL(submissions[0].restoreUrl!)
      assert.equal(actual.origin + actual.pathname, expected.origin + expected.pathname)
    } else {
      assert.equal(submissions[0].restoreUrl ?? null, null)
    }
    assert.equal(submissions[0].nativeSessionId ?? null, hasCheckpoint ? "saved-native-session" : null)
    const events = (await f.store.listEvents(f.session.id))
      .filter(event => event.kind === "status" && event.payload.code === "sandbox_restarted")
    assert.equal(events.length, 1)
    assert.match(String(events[0].payload.message), hasCheckpoint ? /last checkpoint/ : /workspace was lost/i)
    assert.equal((await f.store.getSession(f.session.id))?.sandboxBootId, replacement.activity.bootId)

    assert.equal((await f.turn("Follow-up")).status, "completed")
    assert.equal(f.allocations(), 2)
    assert.equal(submissions[1].restoreUrl ?? null, null)
  })
}

test("does not checkpoint an idle workspace after an in-place runner restart", async t => {
  const f = await incidentFixture(t)
  const original = f.healthy("sandbox-1")
  const restarted = f.healthy("sandbox-1")
  original.activity.bootId = randomUUID()
  restarted.activity.bootId = randomUUID()
  f.pods.set("http://pod-1.test", original)
  assert.equal((await f.turn("First turn")).status, "completed")
  const checkpointKey = "checkpoints/restarted/epoch-1.tar.gz"
  await f.store.updateSession(f.session.id, { latestCheckpointKey: checkpointKey, lastActiveAt: new Date(0).toISOString() })
  f.pods.set("http://pod-1.test", restarted)
  const fetchImpl = globalThis.fetch
  let checkpoints = 0
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/checkpoint")) {
      checkpoints++
      return Response.json({ ok: true })
    }
    return fetchImpl(input, init)
  })

  await f.sessions.reapIdleSessions()

  assert.equal(checkpoints, 0, "an empty workspace must not overwrite the last good checkpoint")
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.latestCheckpointKey, checkpointKey)
  assert.equal(session?.sandboxId, null)
  assert.ok((await f.store.listEvents(f.session.id)).some(event => event.kind === "status" &&
    event.payload.code === "sandbox_restarted"))

  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-2.test", replacement)
  assert.equal((await f.turn("Resume after idle reaping")).status, "completed")
  assert.match(replacement.turns[0], /The sandbox restarted.*\n\nResume after idle reaping$/)
  assert.equal((await f.turn("Follow-up")).status, "completed")
  assert.equal(replacement.turns[1], "Follow-up")
})

test("detects an in-place restart on a non-durable warm endpoint without a checkpoint", async t => {
  const f = await incidentFixture(t, false, true)
  const original = f.healthy("sandbox-1")
  const restarted = f.healthy("sandbox-1")
  original.activity.bootId = randomUUID()
  restarted.activity.bootId = randomUUID()
  f.pods.set("http://pod-1.test", original)
  const fetchImpl = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/reset")) return Response.json({ ok: true })
    const response = await fetchImpl(input, init)
    if (String(input).endsWith("/turns")) {
      response.headers.set(RUNNER_BOOT_ID_HEADER, String(f.pods.get("http://pod-1.test")?.activity.bootId))
    }
    return response
  })

  assert.equal((await f.turn("First warm turn")).status, "completed")
  assert.equal((await f.store.getSession(f.session.id))?.sandboxBootId, original.activity.bootId)
  f.pods.set("http://pod-1.test", restarted)
  assert.equal((await f.turn("Turn after warm restart")).status, "completed")
  assert.match(restarted.turns[0], /The workspace was lost.*\n\nTurn after warm restart$/)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxBootId, restarted.activity.bootId)
  assert.equal((await f.turn("Follow-up on warm endpoint")).status, "completed")
  assert.equal(restarted.turns[1], "Follow-up on warm endpoint")
})

test("reports an in-place runner restart between the activity probe and turn admission", async t => {
  const f = await incidentFixture(t)
  const original = f.healthy("sandbox-1")
  const restarted = f.healthy("sandbox-1")
  original.activity.bootId = randomUUID()
  restarted.activity.bootId = randomUUID()
  f.pods.set("http://pod-1.test", original)
  assert.equal((await f.turn("First turn")).status, "completed")
  const fetchImpl = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "http://pod-1.test/turns" && init?.method === "POST") {
      assert.equal(new Headers(init.headers).get(RUNNER_TURN_SCOPE_HEADER), original.activity.turnAdmissionScope)
      f.pods.set("http://pod-1.test", restarted)
      return Response.json({ code: "STALE_WRITER" }, { status: 409 })
    }
    return fetchImpl(input, init)
  })

  const run = await f.turn("Race the restart")
  assert.equal(run.status, "failed")
  assert.match(run.error ?? "", /the workspace was lost/i)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, null)
  assert.deepEqual(restarted.turns, [])
  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-2.test", replacement)
  assert.equal((await f.turn("Retry after the restart race")).status, "completed")
  assert.match(replacement.turns[0], /The workspace was lost.*\n\nRetry after the restart race$/)
})

test("replaces a Paused sandbox before admitting a new turn", async t => {
  const f = await incidentFixture(t)
  const paused = f.healthy("sandbox-1")
  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-1.test", paused)
  f.pods.set("http://pod-2.test", replacement)
  assert.equal((await f.turn("First turn")).status, "completed")
  f.states.set("sandbox-1", "Paused")

  const run = await f.turn("After pause")
  assert.equal(run.status, "completed", run.error ?? undefined)
  assert.deepEqual(paused.turns, ["First turn"])
  assert.deepEqual(replacement.turns, ["After pause"])
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, "sandbox-2")
})

test("admits a legacy runner on first bind but rejects an unbound legacy runner on reconnect", async t => {
  const f = await incidentFixture(t)
  const legacy = f.healthy("sandbox-1")
  delete legacy.activity.sandboxId
  f.pods.set("http://pod-1.test", legacy)
  const first = await f.turn("First bind")
  assert.equal(first.status, "completed", first.error ?? undefined)
  assert.equal(f.allocations(), 1)
  assert.deepEqual(legacy.turns, ["First bind"])

  legacy.activity.sessionId = f.session.id
  legacy.activity.writerEpoch = (await f.store.getSession(f.session.id))!.writerEpoch
  const second = await f.turn("Same binding")
  assert.equal(second.status, "completed", second.error ?? undefined)
  assert.equal(f.allocations(), 1)

  const unbound = f.healthy("other-sandbox")
  delete unbound.activity.sandboxId
  f.pods.set("http://pod-1.test", unbound)
  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-2.test", replacement)
  const third = await f.turn("After reconnect")
  assert.equal(third.status, "completed", third.error ?? undefined)
  assert.deepEqual(unbound.turns, [])
  assert.deepEqual(replacement.turns, ["After reconnect"])
})

test("a Failed sandbox binding is invalidated instead of reaching a reused pod IP", async t => {
  const f = await incidentFixture(t)
  f.pods.set("http://pod-1.test", f.healthy("sandbox-1"))
  const first = await f.turn("First turn")
  assert.equal(first.status, "completed", first.error ?? undefined)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, "sandbox-1")

  // The pod backing sandbox-1 fails. OpenSandbox marks the sandbox Failed but
  // its lookup still resolves the recorded pod IP, which now fronts another
  // live sandbox whose runner serves a different session.
  f.states.set("sandbox-1", "Failed")
  const intruder = { ...f.healthy("different-sandbox", "sess-other", 7), complete: false }
  f.pods.set("http://pod-1.test", intruder)
  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-2.test", replacement)

  const retry = await f.turn("Retry on the failed binding")
  assert.equal(retry.status, "completed", retry.error ?? undefined)
  assert.deepEqual(intruder.turns, [], "a retry must never reach another sandbox's runner")
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, "sandbox-2")
  assert.deepEqual(replacement.turns, ["Retry on the failed binding"])
})

test("the idle reaper forgets a Terminated sandbox without renewing it", async t => {
  const f = await incidentFixture(t)
  f.states.set("sandbox-1", "Terminated")
  await f.store.updateSession(f.session.id, {
    sandboxId: "sandbox-1", sandboxEndpoint: "http://pod-1.test", status: "idle",
    lastActiveAt: new Date(0).toISOString(),
  })
  await f.sessions.reapIdleSessions()
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, null)
  assert.equal(session?.sandboxEndpoint, null)
  assert.equal(f.renew.mock.callCount(), 0)
})

test("expiry of an uncheckpointed sandbox does not fail a completed session", async t => {
  const f = await incidentFixture(t)
  f.pods.set("http://pod-1.test", f.healthy("sandbox-1"))
  const run = await f.turn("First turn")
  assert.equal(run.status, "completed")
  await f.store.updateSession(f.session.id, { lastActiveAt: new Date(0).toISOString() })
  t.mock.method(SandboxManager.prototype, "getSandboxInfo", async () => {
    throw new SandboxApiException({ statusCode: 404 })
  }, { times: 1 })

  await f.sessions.reapIdleSessions()

  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, null)
  assert.equal(session?.status, "idle")
  assert.equal((await f.store.getRun(run.id))?.status, "completed")

  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-2.test", replacement)
  assert.equal((await f.turn("Follow-up after expiry")).status, "completed")
  assert.deepEqual(replacement.turns, ["Follow-up after expiry"])
})

test("the idle reaper clears a legacy sandbox binding without checkpointing, killing, or renewing it", async t => {
  const f = await incidentFixture(t)
  f.podBySandbox.set("sandbox-1", "http://pod-1.test")
  const runner = f.healthy("sandbox-1", "sess-previous-owner", 1)
  delete runner.activity.sandboxId
  f.pods.set("http://pod-1.test", runner)
  await f.store.updateSession(f.session.id, {
    status: "failed", sandboxId: "sandbox-1", sandboxEndpoint: "http://pod-1.test",
    writerEpoch: 1, lastActiveAt: new Date(0).toISOString(),
  })
  let checkpoints = 0
  const fetchImpl = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).endsWith("/checkpoint")) {
      checkpoints++
      return Response.json({ code: "STALE_WRITER" }, { status: 409 })
    }
    return fetchImpl(...args)
  })
  await f.sessions.reapIdleSessions()
  await f.sessions.reapIdleSessions()

  assert.equal(checkpoints, 0)
  assert.equal(f.renew.mock.callCount(), 0)
  assert.equal(f.kill.mock.callCount(), 0)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, null)
})

for (const durable of [false, true]) {
  for (const owner of ["another session", "a warm slot", "a warm claim awaiting its session binding"]) {
    test(`the idle reaper preserves a stale sandbox still held by ${owner} (${durable ? "postgres" : "memory"})`, {
      skip: durable && !databaseUrl,
    }, async t => {
      const f = await incidentFixture(t, durable)
      const sandboxId = randomUUID()
      const endpoint = "http://pod-1.test"
      const other = await f.sessions.createSession({ userId: "other-owner" })
      f.beforeStoreClose.push(() => f.store.deleteSession(other.id))
      f.podBySandbox.set(sandboxId, endpoint)
      f.pods.set(endpoint, f.healthy(sandboxId, other.id, 1))
      await f.store.updateSession(f.session.id, {
        status: "failed", sandboxId, sandboxEndpoint: endpoint,
        writerEpoch: 1, lastActiveAt: new Date(0).toISOString(),
      })
      if (owner === "another session") {
        await f.store.updateSession(other.id, {
          status: "running", sandboxId, sandboxEndpoint: endpoint, writerEpoch: 1,
        })
        f.pods.get(endpoint)!.activity.canRelease = false
      } else {
        const slots = f.store instanceof PostgresStore ? f.store.warmSlots(randomUUID()) : f.slots
        const reserved = await slots.reserve(1, 60_000)
        assert.ok(reserved)
        const entry = { ...reserved, sandboxId }
        assert.equal(await slots.record(entry), true)
        f.beforeStoreClose.push(() => slots.free(reserved))
        if (owner === "a warm claim awaiting its session binding") {
          assert.equal(await slots.publish(entry, 30_000), true)
          assert.deepEqual(await slots.take(1), entry)
        }
      }

      await f.sessions.reapIdleSessions()
      await f.sessions.reapIdleSessions()

      const session = await f.store.getSession(f.session.id)
      assert.equal(session?.sandboxId, null)
      assert.equal(session?.sandboxEndpoint, null)
      assert.equal(f.kill.mock.callCount(), 0)
      assert.equal(f.renew.mock.callCount(), 0)
      if (owner === "another session") assert.equal((await f.store.getSession(other.id))?.sandboxId, sandboxId)
    })
  }
}

for (const [description, sandboxId, sessionId] of [
  ["another unbound sandbox", "wrong-sandbox", null],
  ["another session", "sandbox-1", "sess-other"],
] as const) {
  test(`rejects a Running binding whose endpoint serves ${description}`, async t => {
    const f = await incidentFixture(t)
    f.pods.set("http://pod-1.test", f.healthy("sandbox-1"))
    const first = await f.turn("First turn")
    assert.equal(first.status, "completed", first.error ?? undefined)

    const intruder = f.healthy(sandboxId, sessionId)
    f.pods.set("http://pod-1.test", intruder)
    const replacement = f.healthy("sandbox-2")
    f.pods.set("http://pod-2.test", replacement)
    const retry = await f.turn("Retry against the wrong runner")
    assert.equal(retry.status, "completed", retry.error ?? undefined)
    assert.deepEqual(intruder.turns, [])
    assert.deepEqual(replacement.turns, ["Retry against the wrong runner"])
    assert.equal(f.kill.mock.callCount(), 0)
  })
}

test("replaces a sandbox when its endpoint rejects the addressed sandbox ID", async t => {
  const f = await incidentFixture(t)
  const wrong = f.healthy("wrong-sandbox")
  const replacement = f.healthy("sandbox-2")
  f.pods.set("http://pod-1.test", wrong)
  f.pods.set("http://pod-2.test", replacement)
  const fetch = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const [input, init] = args
    if (String(input).endsWith("/activity")) {
      const target = new Headers(init?.headers).get(RUNNER_SANDBOX_ID_HEADER)
      if (String(input).startsWith("http://pod-1.test/")) {
        assert.equal(target, "sandbox-1")
        return Response.json({ code: "STALE_WRITER" }, { status: 409 })
      }
      assert.equal(target, "sandbox-2")
    }
    return fetch(...args)
  })

  const turn = await f.turn("Use the replacement")
  assert.equal(turn.status, "completed", turn.error ?? undefined)
  assert.deepEqual(wrong.turns, [])
  assert.deepEqual(replacement.turns, ["Use the replacement"])
  assert.equal(f.kill.mock.callCount(), 0)
})

test("fails without submitting if the replacement runner is also invalid", async t => {
  const f = await incidentFixture(t)
  const wrongRunner = f.healthy("wrong-sandbox")
  f.pods.set("http://pod-1.test", wrongRunner)
  f.pods.set("http://pod-2.test", wrongRunner)
  const run = await f.turn("Must not be submitted")
  assert.equal(run.status, "failed")
  assert.match(run.error ?? "", /no prompt was submitted/i)
  assert.equal(f.allocations(), 2)
  assert.deepEqual(wrongRunner.turns, [])
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, null)
  assert.equal(f.kill.mock.callCount(), 0)
})

test("re-restores the checkpoint when a pre-submit failure strands a fresh binding", async t => {
  const f = await incidentFixture(t)
  f.pods.set("http://pod-1.test", f.healthy("sandbox-1"))
  f.pods.set("http://pod-2.test", f.healthy("sandbox-2"))
  await f.store.updateSession(f.session.id, {
    status: "paused",
    latestCheckpointKey: "checkpoints/stranded/epoch-1.tar.gz",
    nativeSessionId: "native-after-checkpoint",
    checkpointNativeSessionId: "native-at-checkpoint",
  })
  // GitHub workspace context fails once: after allocation persists the fresh binding,
  // while the request is still being built, before any POST /turns reaches the runner.
  const { github } = f.sessions as unknown as { github: { workspaceContext(userId: string): Promise<unknown> } }
  let githubCalls = 0
  t.mock.method(github, "workspaceContext", async () => {
    if (++githubCalls === 1) throw new Error("GitHub repository catalog timed out")
    return { promptPrefix: "", env: {}, workspaceFiles: {} }
  })
  const submissions: Array<{ restoreUrl: string | null; nativeSessionId: string | null }> = []
  const fetchImpl = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/turns") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { restoreUrl?: string; nativeSessionId?: string }
      submissions.push({ restoreUrl: body.restoreUrl ?? null, nativeSessionId: body.nativeSessionId ?? null })
    }
    return fetchImpl(input, init)
  })

  const reopen = await f.turn("First reopen")
  assert.equal(reopen.status, "failed")
  assert.match(reopen.error ?? "", /catalog timed out/)
  assert.equal(submissions.length, 0, "no prompt may reach the runner when the request cannot be built")
  // The binding never received the checkpoint, so it must be rolled back rather than
  // leave the next turn to adopt an empty workspace without restoring.
  const stranded = await f.store.getSession(f.session.id)
  assert.equal(stranded?.sandboxId, null, "the unused binding must not survive the pre-submit failure")
  assert.equal(stranded?.latestCheckpointKey, "checkpoints/stranded/epoch-1.tar.gz")
  assert.equal(stranded?.nativeSessionId, "native-at-checkpoint")

  const retry = await f.turn("Same prompt retry")
  assert.equal(retry.status, "completed", retry.error ?? undefined)
  assert.equal(submissions.length, 1)
  assert.match(submissions[0].restoreUrl ?? "", /checkpoints%2Fstranded%2Fepoch-1\.tar\.gz/,
    "the retried turn must carry the checkpoint restore")
  assert.equal(submissions[0].nativeSessionId, "native-at-checkpoint")

  const followup = await f.turn("After success")
  assert.equal(followup.status, "completed", followup.error ?? undefined)
  assert.equal(submissions.length, 2)
  assert.equal(submissions[1].restoreUrl, null, "a live workspace must not re-apply the checkpoint")
  const bound = await f.store.getSession(f.session.id)
  assert.equal(bound?.sandboxId, (await f.store.getRun(retry.id))?.sandboxId, "the follow-up reuses the restored workspace")
})

test("rolls back a fresh binding when generating the checkpoint download URL fails", async t => {
  const f = await incidentFixture(t)
  const firstPod = f.healthy("sandbox-1")
  f.pods.set("http://pod-1.test", firstPod)
  f.pods.set("http://pod-2.test", f.healthy("sandbox-2"))
  const latestCheckpointKey = "checkpoints/download/epoch-1.tar.gz"
  await f.store.updateSession(f.session.id, {
    status: "paused",
    latestCheckpointKey,
    nativeSessionId: "native-after-checkpoint",
    checkpointNativeSessionId: "native-at-checkpoint",
  })
  const signDownload = f.storage.getDownloadUrl
  let downloadRequests = 0
  const getDownloadUrl = t.mock.method(f.storage, "getDownloadUrl", async (key: string) => {
    if (++downloadRequests === 1) throw new Error("Could not sign checkpoint download")
    return signDownload(key)
  })

  const failed = await f.turn("Reopen")
  assert.equal(failed.status, "failed")
  assert.match(failed.error ?? "", /Could not sign checkpoint download/)
  assert.deepEqual(firstPod.turns, [])
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, null)
  assert.equal(session?.latestCheckpointKey, latestCheckpointKey)
  assert.equal(session?.nativeSessionId, "native-at-checkpoint")
  assert.ok(f.kill.mock.calls.some(call => call.arguments[0] === "sandbox-1"))

  const retry = await f.turn("Retry")
  assert.equal(retry.status, "completed", retry.error ?? undefined)
  assert.equal(retry.sandboxId, "sandbox-2")
  assert.deepEqual(getDownloadUrl.mock.calls.map(call => call.arguments[0]), [latestCheckpointKey, latestCheckpointKey])
})

for (const sameScope of [true, false]) test(
  sameScope ? "recovers an unsent prompt on the original legacy runner" : "does not resend an unsent prompt on a replacement legacy runner",
  { skip: !databaseUrl }, async t => {
    const f = await incidentFixture(t, true)
    assert.ok(f.store instanceof PostgresStore)
    const binding = { sandboxId: "sandbox-1", writerEpoch: 1 }
    const pod = f.healthy(binding.sandboxId)
    delete pod.activity.sandboxId
    pod.eventLookups = []
    f.podBySandbox.set(binding.sandboxId, "http://pod-1.test")
    f.pods.set("http://pod-1.test", pod)
    await f.store.updateSession(f.session.id, { ...binding, sandboxEndpoint: "http://pod-1.test" })
    const { run } = await f.sessions.startTurn({
      sessionId: f.session.id, userId: f.session.userId, prompt: "Unsent",
      initiator: { source: "web", userId: f.session.userId },
    })
    await f.store.updateRun(run.id, binding)
    const scope = pod.activity.turnAdmissionScope
    assert.ok(typeof scope === "string")
    await f.store.markSubmitted(run.id, sameScope ? scope : randomUUID(), false)

    await f.sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" }, new AbortController().signal)

    const result = await f.store.getRun(run.id)
    assert.equal(result?.status, sameScope ? "completed" : "failed", result?.error ?? undefined)
    assert.deepEqual(pod.eventLookups, sameScope ? [`/turns/${run.id}/events`] : [])
    assert.deepEqual(pod.turns, sameScope ? ["Unsent"] : [])
    assert.equal(f.allocations(), 0)
  },
)

test("clears a failed submitted binding without allocating or replaying", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  assert.ok(f.store instanceof PostgresStore)
  const binding = { sandboxId: "failed", writerEpoch: 1 }
  await f.store.updateSession(f.session.id, { ...binding, sandboxEndpoint: "http://pod-1.test" })
  f.states.set("failed", "Failed")
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Already submitted" })
  await f.store.updateRun(run.id, binding)
  await f.store.markSubmitted(run.id, randomUUID(), false)
  await f.sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" }, new AbortController().signal)
  assert.equal((await f.store.getRun(run.id))?.status, "failed")
  assert.match((await f.store.getRun(run.id))?.error ?? "", /sandbox was reclaimed/i)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, null)
  assert.equal(f.allocations(), 0)
})

test("informs the next durable turn when a restart invalidates a submitted turn", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  assert.ok(f.store instanceof PostgresStore)
  const binding = { sandboxId: "old-sandbox", writerEpoch: 1 }
  const restarted = f.healthy(binding.sandboxId)
  restarted.activity.bootId = randomUUID()
  f.podBySandbox.set(binding.sandboxId, "http://old-pod.test")
  f.pods.set("http://old-pod.test", restarted)
  await f.store.updateSession(f.session.id, {
    ...binding, sandboxEndpoint: "http://old-pod.test", sandboxBootId: randomUUID(),
    latestCheckpointKey: "checkpoints/durable/epoch-1.tar.gz",
  })
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Already submitted" })
  await f.store.updateRun(run.id, binding)
  await f.store.markSubmitted(run.id, randomUUID(), false)
  const signal = new AbortController().signal
  await f.sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" }, signal)
  assert.equal((await f.store.getRun(run.id))?.status, "failed")
  assert.deepEqual(restarted.turns, [])
  assert.equal(f.allocations(), 0)

  const replacement = f.healthy("sandbox-1")
  f.pods.set("http://pod-1.test", replacement)
  const { run: next } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Resume checkpoint" })
  await f.sessions.recoverTurn({ id: next.id, runId: next.id, sessionId: f.session.id, kind: "turn" }, signal)
  assert.equal((await f.store.getRun(next.id))?.status, "completed")
  assert.match(replacement.turns[0], /changes since the last checkpoint were lost.*\n\nResume checkpoint$/)
})

test("resumes a durable session left checkpointing after the checkpoint owner disappears", { skip: !databaseUrl, timeout: 5000 }, async t => {
  const f = await incidentFixture(t, true)
  const oldSandbox = "expired-sandbox"
  const checkpointKey = "checkpoints/durable/epoch-1.tar.gz"
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  await f.store.updateSession(f.session.id, {
    status: "checkpointing", sandboxId: oldSandbox, sandboxEndpoint: "http://old-pod.test",
    writerEpoch: 1, latestCheckpointKey: checkpointKey, checkpointNativeSessionId: "saved-conversation",
  })
  f.states.set(oldSandbox, "Terminated")
  assert.equal((await f.store.getSession(f.session.id))?.checkpointStartedAt, null)
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.status, "checkpointing", "a live checkpoint must not be disturbed")

  const beforeRecovery = (await f.store.getSession(f.session.id))!
  assert.equal(beforeRecovery.checkpointStartedAt, new Date().toISOString())
  const recoveryEvent = new Promise<unknown>((resolve, reject) => {
    t.after(f.sessions.watchEvents(f.session.id, beforeRecovery.latestEventSeq, event => {
      resolve({ kind: event.kind, runId: event.runId, payload: event.payload })
    }, reject))
  })
  t.mock.timers.tick(24 * 60 * 60_000)
  await f.store.updateSession(f.session.id, { title: "Edited a legacy checkpoint" })
  await f.sessions.reapIdleSessions()
  const recovered = await f.store.getSession(f.session.id)
  assert.equal(recovered?.status, "idle")
  assert.equal(recovered.latestCheckpointKey, checkpointKey)
  assert.equal(recovered.lastActiveAt, beforeRecovery.lastActiveAt)
  assert.deepEqual(await recoveryEvent, {
    kind: "status", runId: null, payload: { status: "idle", code: "checkpoint_abandoned" },
  })
  assert.equal(f.kill.mock.callCount(), 0)

  const replacement = f.healthy("sandbox-1")
  f.pods.set("http://pod-1.test", replacement)
  const submissions: Array<{ restoreUrl?: string | null; nativeSessionId?: string | null }> = []
  const fetch = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/turns")) submissions.push(JSON.parse(String(init?.body)))
    return fetch(input, init)
  })
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Resume" })
  await f.sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" }, new AbortController().signal)
  assert.equal((await f.store.getRun(run.id))?.status, "completed")
  assert.equal(submissions.length, 1)
  assert.ok(submissions[0].restoreUrl)
  assert.equal(submissions[0].nativeSessionId, "saved-conversation")
})

test("gives each legacy checkpoint a full window even on a long-running replica", { skip: !databaseUrl }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const f = await incidentFixture(t, true)
  const checkpointWindow = checkpointAbandonedAfterMs(f.storage, true)
  t.mock.timers.tick(2 * checkpointWindow)

  await f.store.updateSession(f.session.id, { status: "checkpointing" })
  const observed = new Date().toISOString()
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.checkpointStartedAt, observed)
  t.mock.timers.tick(checkpointWindow - 1)
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.status, "checkpointing")

  // A pre-upgrade worker does not know to clear the timestamp it never wrote.
  await f.store.updateSession(f.session.id, { status: "idle" })
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Resume" })
  await f.store.updateSession(f.session.id, { status: "checkpointing" })
  assert.equal((await f.store.getSession(f.session.id))?.checkpointStartedAt, null)
  const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }
  await assert.rejects(f.sessions.recoverTurn(command, new AbortController().signal), /Checkpoint in progress/)
  const secondObserved = new Date().toISOString()
  assert.equal((await f.store.getSession(f.session.id))?.checkpointStartedAt, secondObserved)

  t.mock.timers.tick(checkpointWindow - 1)
  await f.store.updateSession(f.session.id, { title: "Edited while waiting" })
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.checkpointStartedAt, secondObserved)
  t.mock.timers.tick(1)
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.status, "idle")
})

test("recovers a checkpoint after unrelated updates and rejects its late completion", { skip: !databaseUrl, timeout: 5000 }, async t => {
  const f = await incidentFixture(t, true)
  const sandboxId = "checkpointing-sandbox"
  const endpoint = "http://checkpointing-pod.test"
  f.podBySandbox.set(sandboxId, endpoint)
  f.pods.set(endpoint, f.healthy(sandboxId, f.session.id, 1))
  await f.store.updateSession(f.session.id, { sandboxId, sandboxEndpoint: endpoint, writerEpoch: 1 })

  t.mock.timers.enable({ apis: ["Date"] })
  function gate<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
  }
  const first = gate<Response>()
  const second = gate<Response>()
  const firstRequested = gate<void>()
  const secondRequested = gate<void>()
  const fetch = globalThis.fetch
  let calls = 0
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).endsWith("/checkpoint")) return fetch(input, init)
    if (++calls === 1) {
      firstRequested.resolve()
      return first.promise
    }
    secondRequested.resolve()
    return second.promise
  })

  const abandoned = f.sessions.checkpointAndRelease(f.session.id)
  void abandoned.catch(() => {})
  await Promise.race([firstRequested.promise, abandoned])
  await f.sessions.reapIdleSessions()
  assert.equal((await f.store.getSession(f.session.id))?.status, "checkpointing")

  t.mock.timers.tick(24 * 60 * 60_000)
  await f.store.updateSession(f.session.id, { title: "Updated while checkpointing" })
  await f.sessions.reapIdleSessions()
  const recovered = await f.store.getSession(f.session.id)
  assert.equal(recovered?.status, "idle")
  assert.equal(recovered.sandboxId, sandboxId)

  const replacement = f.sessions.checkpointAndRelease(f.session.id)
  void replacement.catch(() => {})
  await Promise.race([secondRequested.promise, replacement])
  first.resolve(new Response(null, { status: 200 }))
  await assert.rejects(abandoned, (error: Error) => error.constructor.name === "LostOwnership")
  assert.equal((await f.store.getSession(f.session.id))?.status, "checkpointing")
  assert.equal(f.kill.mock.callCount(), 0)

  second.resolve(new Response(null, { status: 200 }))
  const { checkpointKey } = await replacement
  const checkpointed = await f.store.getSession(f.session.id)
  assert.equal(checkpointed?.status, "paused")
  assert.equal(checkpointed.latestCheckpointKey, checkpointKey)
  assert.equal(checkpointed.checkpointStartedAt, null)
})

test("ends durable admission retries after four busy probes, not counting checkpoint waits", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  const pod = f.healthy("sandbox-1")
  pod.activity.canRelease = false
  pod.activity.sessionId = f.session.id
  pod.activity.writerEpoch = 1
  f.pods.set("http://pod-1.test", pod)
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Not submitted" })
  const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }
  const signal = new AbortController().signal
  await f.store.updateSession(f.session.id, { status: "checkpointing" })
  for (let attempt = 0; attempt < 4; attempt++) {
    await assert.rejects(f.sessions.recoverTurn(command, signal), /Checkpoint in progress/)
  }
  await f.store.updateSession(f.session.id, { status: "idle" })
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(f.sessions.recoverTurn(command, signal))
    assert.equal((await f.store.getRun(run.id))?.status, "running")
  }
  await f.sessions.recoverTurn(command, signal)
  const failed = await f.store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed?.error ?? "", /no prompt was submitted/i)
  assert.equal(f.allocations(), 1)
  assert.deepEqual(pod.turns, [])
})

test("rolls back a fresh binding owing a restore when durable admission retries end", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  await f.store.updateSession(f.session.id, {
    status: "paused",
    latestCheckpointKey: "checkpoints/durable/epoch-1.tar.gz",
    nativeSessionId: "native-after-checkpoint",
    checkpointNativeSessionId: "native-at-checkpoint",
  })
  const pod = f.healthy("sandbox-1")
  pod.activity.canRelease = false
  pod.activity.reason = "Active work in progress (1 turns, 0 background processes)"
  f.pods.set("http://pod-1.test", pod)
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Reopen" })
  const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }
  const signal = new AbortController().signal
  // The first attempt allocates and persists the restore obligation on the run; the
  // runner stays busy, so attempts keep failing until the admission budget runs out.
  pod.activity.sessionId = f.session.id
  pod.activity.writerEpoch = 1
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(f.sessions.recoverTurn(command, signal))
    assert.equal((await f.store.getRun(run.id))?.status, "running")
  }
  await f.sessions.recoverTurn(command, signal)
  const failed = await f.store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed?.error ?? "", /no prompt was submitted/i)
  assert.deepEqual(pod.turns, [])
  // The binding never received the checkpoint: it must not be left for the next turn.
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, null)
  assert.equal(session?.latestCheckpointKey, "checkpoints/durable/epoch-1.tar.gz")
  assert.equal(session?.nativeSessionId, "native-at-checkpoint")
  assert.ok(f.kill.mock.calls.some(call => call.arguments[0] === "sandbox-1"))
})

test("rolls back an unrestored binding when durable recovery cannot reconnect", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  const latestCheckpointKey = "checkpoints/reconnect/epoch-1.tar.gz"
  await f.store.updateSession(f.session.id, {
    status: "paused",
    latestCheckpointKey,
    nativeSessionId: "native-after-checkpoint",
    checkpointNativeSessionId: "native-at-checkpoint",
  })
  const pod = f.healthy("sandbox-1", f.session.id, 1)
  pod.activity.canRelease = false
  f.pods.set("http://pod-1.test", pod)
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Reopen" })
  const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }
  const signal = new AbortController().signal
  await assert.rejects(f.sessions.recoverTurn(command, signal), /Runner is still busy/)
  assert.equal((await f.store.getSession(f.session.id))?.sandboxId, "sandbox-1")
  assert.equal((await f.store.getRun(run.id))?.status, "running")

  f.states.set("sandbox-1", "Unknown")
  await f.sessions.recoverTurn(command, signal)
  const failed = await f.store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed?.error ?? "", /no prompt was submitted/i)
  assert.deepEqual(pod.turns, [])
  assert.equal(f.allocations(), 1)
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, null)
  assert.equal(session?.latestCheckpointKey, latestCheckpointKey)
  assert.equal(session?.nativeSessionId, "native-at-checkpoint")
  assert.ok(f.kill.mock.calls.some(call => call.arguments[0] === "sandbox-1"))
})

test("keeps an existing binding with no pending restore when durable recovery cannot reconnect", { skip: !databaseUrl }, async t => {
  const f = await incidentFixture(t, true)
  await f.store.updateSession(f.session.id, {
    sandboxId: "existing-sandbox",
    sandboxEndpoint: "http://existing-pod.test",
    writerEpoch: 1,
    latestCheckpointKey: "checkpoints/existing/epoch-1.tar.gz",
    nativeSessionId: "live-native-session",
  })
  f.states.set("existing-sandbox", "Unknown")
  const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Continue" })
  const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }

  await f.sessions.recoverTurn(command, new AbortController().signal)
  assert.equal((await f.store.getRun(run.id))?.status, "failed")
  const session = await f.store.getSession(f.session.id)
  assert.equal(session?.sandboxId, "existing-sandbox")
  assert.equal(session?.nativeSessionId, "live-native-session")
  assert.equal(f.kill.mock.callCount(), 0)
})

for (const needsRestore of [true, false]) test(
  `rejects an unbound busy runner and ${needsRestore ? "rolls back an unrestored binding" : "keeps a binding without a checkpoint"}`,
  { skip: !databaseUrl }, async t => {
    const f = await incidentFixture(t, true)
    const latestCheckpointKey = needsRestore ? "checkpoints/busy/epoch-1.tar.gz" : null
    if (needsRestore) {
      await f.store.updateSession(f.session.id, {
        status: "paused",
        latestCheckpointKey,
        nativeSessionId: "native-after-checkpoint",
        checkpointNativeSessionId: "native-at-checkpoint",
      })
    }
    const pod = f.healthy("sandbox-1")
    pod.activity.canRelease = false
    pod.activity.backgroundProcesses = 1
    f.pods.set("http://pod-1.test", pod)
    const { run } = await f.sessions.startTurn({ sessionId: f.session.id, userId: f.session.userId, prompt: "Reopen" })
    const command = { id: run.id, runId: run.id, sessionId: f.session.id, kind: "turn" as const }

    await f.sessions.recoverTurn(command, new AbortController().signal)
    const failed = await f.store.getRun(run.id)
    assert.equal(failed?.status, "failed")
    assert.match(failed?.error ?? "", /no prompt was submitted/i)
    assert.deepEqual(pod.turns, [])
    assert.equal(f.allocations(), 1)
    const session = await f.store.getSession(f.session.id)
    assert.equal(session?.sandboxId, needsRestore ? null : "sandbox-1")
    assert.equal(session?.latestCheckpointKey, latestCheckpointKey)
    assert.equal(session?.nativeSessionId, needsRestore ? "native-at-checkpoint" : null)
    assert.equal(f.kill.mock.calls.some(call => call.arguments[0] === "sandbox-1"), needsRestore)
  },
)

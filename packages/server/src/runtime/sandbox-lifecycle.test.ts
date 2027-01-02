// Characterization tests for sandbox lifecycle: choosing a provider, allocating a sandbox for a
// session from a blueprint, releasing it, the in-process warm slot book, and the sandbox registry.
// They pin behaviour through public entry points only, so they should keep passing when this code
// moves between files or packages without a behaviour change.
import { describe, it, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { Sandbox, SandboxManager, type SandboxInfo } from "@alibaba-group/opensandbox"
import {
  BotSchema, DEFAULT_BLUEPRINTS, DEFAULT_SANDBOX_PLUGINS, RUNNER_SANDBOX_ID_HEADER, sandboxPluginToBlueprint,
  type Blueprint, type CreateSandboxPluginInput, type SandboxPlugin,
} from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import {
  bindSigningKey, createSandboxProvider, leaseSeconds, OpenSandboxProvider, StaleRunnerIdentity, StaleSandboxError,
  WarmEndpointPoolProvider,
} from "./opensandbox.js"
import { runnerBindKeys } from "./runner-bind.fixture.js"
import { readSandboxPoolsConfig, SANDBOX_POOLS_CONFIG_KEY } from "./sandbox-pools.js"
import { SandboxRegistry } from "./sandbox-registry.js"
import { LocalWarmSlots, type WarmSlot, type WarmSlots } from "./warm-slots.js"
import { botStore } from "../plugins/bots/store.js"

const blueprint = DEFAULT_BLUEPRINTS[0]
const idleActivity = { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null }

type RunnerRequest = { url: string; method: string; body?: Record<string, unknown> }

/** Replaces fetch with a fake fleet of static runners. `respond` may throw to act as an unreachable runner. */
function fakeRunners(t: TestContext, respond: (request: RunnerRequest) => Response) {
  const requests: RunnerRequest[] = []
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request: RunnerRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      ...(typeof init?.body === "string" && { body: JSON.parse(init.body) as Record<string, unknown> }),
    }
    requests.push(request)
    return respond(request)
  })
  return requests
}

const ok = () => new Response(null, { status: 200 })

describe("choosing a sandbox provider", () => {
  it("uses the static runner pool without an OpenSandbox domain and OpenSandbox when one is configured", async t => {
    const staticPool = createSandboxProvider(loadConfig({ MOYAI_SANDBOX_ENDPOINTS: "http://pod-1.test" }))
    t.after(() => staticPool.close())
    assert.equal((await staticPool.status()).provider, "warm-endpoints")

    // The OpenSandbox domain wins even when static endpoints are also set.
    const openSandbox = createSandboxProvider(
      loadConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", MOYAI_SANDBOX_ENDPOINTS: "http://pod-1.test" }),
      async () => 4,
    )
    t.after(() => openSandbox.close())
    assert.deepEqual(await openSandbox.status(), {
      provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 4, totalCapacity: 4,
    })
  })

  it("reads static endpoints as a comma-separated list, ignoring blanks and trailing slashes", async t => {
    const requests = fakeRunners(t, ok)
    const provider = createSandboxProvider(loadConfig({ MOYAI_SANDBOX_ENDPOINTS: " http://pod-1.test// , ,http://pod-2.test/ " }))
    t.after(() => provider.close())

    assert.deepEqual(await provider.status(), {
      provider: "warm-endpoints", profile: "portable", warmAvailable: 2, boundActive: 0, totalCapacity: 2,
    })
    assert.equal((await provider.allocate("session", blueprint)).endpoint, "http://pod-1.test")
    assert.deepEqual(requests.map(request => request.url), ["http://pod-1.test/reset"])
  })

  it("has no capacity when neither a domain nor static endpoints are configured", async t => {
    const requests = fakeRunners(t, ok)
    const provider = createSandboxProvider(loadConfig({}))
    t.after(() => provider.close())

    assert.equal((await provider.status()).totalCapacity, 0)
    await assert.rejects(() => provider.allocate("session", blueprint), /No free warm sandbox endpoints/)
    assert.equal(requests.length, 0)
  })
})

describe("static runner pool allocation and release", () => {
  it("binds the session to the first runner that accepts it, skipping refusing and unreachable runners", async t => {
    const requests = fakeRunners(t, ({ url }) => {
      const { hostname } = new URL(url)
      if (hostname === "busy.test") return new Response(null, { status: 409 })
      if (hostname === "down.test") throw new TypeError("fetch failed")
      return ok()
    })
    const provider = new WarmEndpointPoolProvider(["http://busy.test", "http://down.test", "http://free.test", "http://spare.test"])

    const sandbox = await provider.allocate("session-1", blueprint)

    assert.equal(sandbox.endpoint, "http://free.test")
    assert.equal(sandbox.fromWarmPool, true)
    assert.match(sandbox.sandboxId, /^sbx-session-1-/)
    assert.deepEqual(requests, ["busy", "down", "free"].map(host => (
      { url: `http://${host}.test/reset`, method: "POST", body: { bind: "session-1" } }
    )))
    assert.deepEqual(await provider.status(), {
      provider: "warm-endpoints", profile: "portable", warmAvailable: 3, boundActive: 1, totalCapacity: 4,
    })
  })

  it("reports the pool's runtime profile, not the blueprint's", async t => {
    fakeRunners(t, ok)
    const provider = createSandboxProvider(loadConfig({ MOYAI_SANDBOX_ENDPOINTS: "http://pod-1.test" }))
    const fastBlueprint = DEFAULT_BLUEPRINTS.find(candidate => candidate.runtimeProfile === "fast-sandbox")!

    assert.equal((await provider.allocate("session", fastBlueprint)).profile, "portable")
    assert.equal((await new WarmEndpointPoolProvider(["http://pod-1.test"], "fast-sandbox").status()).profile, "fast-sandbox")
  })

  it("fails allocation when every runner refuses the bind", async t => {
    const requests = fakeRunners(t, () => new Response(null, { status: 409 }))
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test", "http://pod-2.test"])

    await assert.rejects(() => provider.allocate("session", blueprint), /No free warm sandbox endpoints/)
    assert.equal(requests.length, 2)
    assert.equal((await provider.status()).boundActive, 0)
  })

  it("releases a sandbox by resetting the runner it was bound to and frees its capacity", async t => {
    const requests = fakeRunners(t, ok)
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test", "http://pod-2.test"])
    const sandbox = await provider.allocate("session-1", blueprint)
    requests.length = 0

    await provider.release(sandbox.sandboxId, undefined, "session-1")

    assert.deepEqual(requests, [{ url: "http://pod-1.test/reset", method: "POST", body: { release: "session-1" } }])
    assert.equal((await provider.status()).boundActive, 0)
    assert.equal((await provider.status()).warmAvailable, 2)
  })

  it("resets the endpoint the caller passes, which is how a restarted server releases a sandbox it no longer tracks", async t => {
    const requests = fakeRunners(t, ok)
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test"])

    await provider.release("sbx-from-before-restart", "http://pod-1.test", "session-1")
    assert.deepEqual(requests, [{ url: "http://pod-1.test/reset", method: "POST", body: { release: "session-1" } }])
  })

  it("does nothing when asked to release an unknown sandbox without an endpoint", async t => {
    const requests = fakeRunners(t, ok)
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test"])

    await provider.release("sbx-unknown")
    assert.equal(requests.length, 0)
  })

  it("keeps the sandbox bound and rejects when the runner refuses the release", async t => {
    let releaseStatus = 500
    fakeRunners(t, ({ body }) => new Response(null, { status: body?.release ? releaseStatus : 200 }))
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test"])
    const sandbox = await provider.allocate("session-1", blueprint)

    await assert.rejects(() => provider.release(sandbox.sandboxId, undefined, "session-1"), /Runner reset failed \(500\)/)
    assert.equal((await provider.status()).boundActive, 1)

    // A retry after the runner recovers still finds the binding.
    releaseStatus = 200
    await provider.release(sandbox.sandboxId, undefined, "session-1")
    assert.equal((await provider.status()).boundActive, 0)
  })

  it("leaves binding bookkeeping to the store when given a bound-sandbox counter", async t => {
    const requests = fakeRunners(t, ok)
    let bound = 0
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test", "http://pod-2.test"], "portable", async () => bound)
    const sandbox = await provider.allocate("session-1", blueprint)
    assert.equal((await provider.status()).boundActive, 0, "the counter, not the allocation, decides what is bound")

    bound = 5
    assert.deepEqual(await provider.status(), {
      provider: "warm-endpoints", profile: "portable", warmAvailable: 0, boundActive: 5, totalCapacity: 2,
    })

    // Nothing is remembered in process, so a release must name the endpoint.
    requests.length = 0
    await provider.release(sandbox.sandboxId, undefined, "session-1")
    assert.equal(requests.length, 0)
    await provider.release(sandbox.sandboxId, sandbox.endpoint, "session-1")
    assert.equal(requests.length, 1)
  })

  it("forgets its bindings on close", async t => {
    fakeRunners(t, ok)
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test"])
    await provider.allocate("session-1", blueprint)
    assert.equal((await provider.status()).boundActive, 1)

    await provider.close()
    assert.equal((await provider.status()).boundActive, 0)
  })

  it("returns the runner's activity report and rejects when the probe fails", async t => {
    let status = 200
    const requests = fakeRunners(t, () => status === 200 ? Response.json(idleActivity) : new Response(null, { status }))
    const provider = new WarmEndpointPoolProvider(["http://pod-1.test"])

    assert.deepEqual(await provider.checkActivity("http://pod-1.test"), idleActivity)
    assert.deepEqual(requests.map(request => request.url), ["http://pod-1.test/activity"])
    status = 503
    await assert.rejects(() => provider.checkActivity("http://pod-1.test"), /Activity probe failed \(503\)/)
  })
})

describe("static runner pool with a bind signing key", () => {
  const challenge = "6f1a1c1e-9a57-4b7e-8f0b-2f1d3c4b5a69"

  function signedPool(t: TestContext, respond: (request: RunnerRequest) => Response) {
    const { privateKey, publicKey } = runnerBindKeys()
    const requests = fakeRunners(t, respond)
    const provider = createSandboxProvider(loadConfig({
      MOYAI_SANDBOX_ENDPOINTS: "http://pod-1.test",
      MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
      MOYAI_INTERNAL_URL: "https://relay.example.test",
    }))
    const signedReset = (request: RunnerRequest) => {
      const { payload, signature } = request.body as { payload: string; signature: string }
      assert.ok(verify(null, Buffer.from(payload), createPublicKey(publicKey), Buffer.from(signature, "base64url")),
        "the reset is signed with the configured bind key")
      return JSON.parse(payload) as Record<string, unknown>
    }
    return { provider, requests, signedReset }
  }

  it("answers the runner's challenge with a signed, expiring bind that carries the checkpoint origins", async t => {
    const { provider, requests, signedReset } = signedPool(t, ({ url }) =>
      url.endsWith("/reset/challenge") ? Response.json({ challenge }) : ok())

    const before = Date.now()
    const sandbox = await provider.allocate("session-1", blueprint)
    assert.deepEqual(requests.map(({ url, method }) => `${method} ${url}`),
      ["GET http://pod-1.test/reset/challenge", "POST http://pod-1.test/reset"])
    const bind = signedReset(requests[1])
    assert.equal(bind.challenge, challenge)
    assert.equal(bind.action, "bind")
    assert.equal(bind.sessionId, "session-1")
    assert.deepEqual(bind.origins, ["https://relay.example.test"])
    assert.ok(Number(bind.expiresAt) > before, "the signed reset expires in the future")
    assert.equal("bind" in requests[1].body!, false, "a signed pool never sends the unsigned form")

    requests.length = 0
    await provider.release(sandbox.sandboxId, sandbox.endpoint, "session-1")
    const release = signedReset(requests[1])
    assert.equal(release.action, "release")
    assert.equal(release.sessionId, "session-1")
    assert.deepEqual(release.origins, [])
  })

  it("does not bind or release when the runner cannot issue a challenge", async t => {
    const { provider, requests } = signedPool(t, ({ url }) =>
      url.endsWith("/reset/challenge") ? new Response(null, { status: 503 }) : ok())

    await assert.rejects(() => provider.allocate("session-1", blueprint), /No free warm sandbox endpoints/)
    await assert.rejects(() => provider.release("sbx-1", "http://pod-1.test", "session-1"), /Runner reset challenge unavailable/)
    assert.equal(requests.some(request => request.method === "POST"), false)
  })

  it("refuses to sign a release that names no session", async t => {
    const { provider, requests } = signedPool(t, ({ url }) =>
      url.endsWith("/reset/challenge") ? Response.json({ challenge }) : ok())

    await assert.rejects(() => provider.release("sbx-1", "http://pod-1.test"))
    assert.equal(requests.some(request => request.method === "POST"), false)
  })

  it("accepts only an Ed25519 bind key", () => {
    assert.equal(bindSigningKey(undefined), undefined)
    assert.equal(bindSigningKey(runnerBindKeys().privateKey)?.asymmetricKeyType, "ed25519")
    assert.throws(() => bindSigningKey("not a key"))
    const { privateKey: ecKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    })
    assert.throws(() => bindSigningKey(ecKey), /Runner bind key must be Ed25519/)
  })
})

describe("OpenSandbox allocation and release against a fake control plane", () => {
  function openSandbox(t: TestContext, env: NodeJS.ProcessEnv = {}) {
    const provider = new OpenSandboxProvider(loadConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", ...env }))
    t.after(() => provider.close())
    return provider
  }

  function fakeSandbox(id: string) {
    let closes = 0
    const sandbox = {
      id,
      close: async () => { closes++ },
      getEndpoint: async () => ({ endpoint: "runner.test:8788", headers: { "x-route": id } }),
    } as unknown as Sandbox
    return { sandbox, closeCount: () => closes }
  }

  it("creates a sandbox from the blueprint and returns an endpoint addressed to that sandbox", async t => {
    const { sandbox, closeCount } = fakeSandbox("cold-1")
    const create = t.mock.method(Sandbox, "create", async (_options: Parameters<typeof Sandbox.create>[0]) => sandbox)
    const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const health = t.mock.method(globalThis, "fetch", async (_url: string) => new Response("ok"))
    const provider = openSandbox(t)

    const allocated = await provider.allocate("session-1", blueprint)

    assert.deepEqual(allocated, {
      sandboxId: "cold-1",
      // A bare host:port from the control plane gets the configured protocol.
      endpoint: "http://runner.test:8788",
      headers: { "x-route": "cold-1", [RUNNER_SANDBOX_ID_HEADER]: "cold-1" },
      fromWarmPool: false,
      profile: blueprint.runtimeProfile,
    })
    const spec = create.mock.calls[0].arguments[0]
    assert.deepEqual(spec.resource, { cpu: blueprint.cpuLimit, memory: blueprint.memoryLimit })
    assert.equal(spec.metadata?.["moyai.blueprint"], blueprint.id)
    assert.equal(spec.metadata?.["moyai.profile"], blueprint.runtimeProfile)
    assert.deepEqual(spec.entrypoint, ["node", "/app/packages/runner/dist/index.js"])
    assert.equal(spec.timeoutSeconds, leaseSeconds(blueprint, {}), "the first lease covers the idle timeout and its margin")
    assert.equal(renew.mock.callCount(), 0)
    assert.equal(health.mock.calls[0].arguments[0], "http://runner.test:8788/health")
    assert.equal(closeCount(), 1, "the SDK handle is closed; the sandbox itself keeps running")
  })

  it("kills the sandbox it just created when the runner rejects the readiness probe", async t => {
    const { sandbox, closeCount } = fakeSandbox("cold-1")
    t.mock.method(Sandbox, "create", async () => sandbox)
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async (_id: string) => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }))
    const provider = openSandbox(t)

    await assert.rejects(() => provider.allocate("session-1", blueprint), /Sandbox runner health check rejected: HTTP 404/)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["cold-1"])
    assert.equal(closeCount(), 1)
  })

  it("releases by killing exactly that sandbox and surfaces a control-plane failure", async t => {
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async (_id: string) => {})
    const provider = openSandbox(t)

    await provider.release("sandbox-1")
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["sandbox-1"])

    kill.mock.mockImplementation(async () => { throw new Error("control plane unavailable") })
    await assert.rejects(() => provider.release("sandbox-2"), /control plane unavailable/)
  })

  it("refuses to allocate once closed, and closing twice is harmless", async t => {
    const create = t.mock.method(Sandbox, "create", async () => fakeSandbox("cold-1").sandbox)
    const provider = openSandbox(t)

    await provider.close()
    await provider.close()
    await assert.rejects(() => provider.allocate("session-1", blueprint), /Sandbox provider is closed/)
    assert.equal(create.mock.callCount(), 0)
  })

  it("adds a fixed margin to the idle timeout for the sandbox lease, honouring per-blueprint overrides", () => {
    assert.equal(leaseSeconds(blueprint, {}), blueprint.idleTimeoutSeconds + 180)
    assert.equal(leaseSeconds(blueprint, { blueprintIdleTimeouts: { [blueprint.id]: 0 } }), 180)
    assert.equal(leaseSeconds(blueprint, { blueprintIdleTimeouts: { "another-blueprint": 0 } }), blueprint.idleTimeoutSeconds + 180)
  })

  it("reports a runner that refuses its sandbox identity as stale, and other probe failures as plain errors", async t => {
    let response = () => Response.json(idleActivity)
    t.mock.method(globalThis, "fetch", async () => response())
    const provider = openSandbox(t)
    const headers = { [RUNNER_SANDBOX_ID_HEADER]: "sandbox-1" }

    assert.deepEqual(await provider.checkActivity("http://runner.test", headers), idleActivity)

    response = () => new Response(null, { status: 409 })
    const stale = await provider.checkActivity("http://runner.test", headers).then(() => undefined, error => error)
    assert.ok(stale instanceof StaleRunnerIdentity)
    assert.ok(stale instanceof StaleSandboxError)
    assert.equal(stale.sandboxId, "sandbox-1")
    // Without an addressed sandbox there is no identity to be stale.
    const unaddressed = await provider.checkActivity("http://runner.test").then(() => undefined, error => error)
    assert.equal(unaddressed instanceof StaleSandboxError, false)
    assert.match(String(unaddressed), /Activity probe failed \(409\)/)

    response = () => new Response(null, { status: 503 })
    await assert.rejects(() => provider.checkActivity("http://runner.test", headers), /Activity probe failed \(503\)/)
  })

  it("diagnoses an out-of-memory kill only for a stopped sandbox whose status says so", async t => {
    let info: unknown = {}
    t.mock.method(SandboxManager.prototype, "getSandboxInfo", async () => {
      if (info instanceof Error) throw info
      return info as SandboxInfo
    })
    const provider = openSandbox(t)
    const diagnose = (next: unknown, signal?: AbortSignal) => {
      info = next
      return provider.diagnoseFailure("sandbox-1", signal)
    }

    assert.deepEqual(await diagnose({
      id: "sandbox-1", status: { state: "Failed", reason: "OOMKilled" }, metadata: { "moyai.memory-limit": "4Gi" },
    }), { kind: "oom", memoryLimit: "4Gi" })
    assert.deepEqual(await diagnose({
      id: "sandbox-1", status: { state: "Terminated", message: "container ran out of memory" },
    }), { kind: "oom" })
    assert.equal(await diagnose({ id: "sandbox-1", status: { state: "Running", reason: "OOMKilled" } }), undefined)
    assert.equal(await diagnose({ id: "sandbox-1", status: { state: "Failed", reason: "ImagePullBackOff" } }), undefined)
    assert.equal(await diagnose(new Error("control plane unavailable")), undefined)
    assert.equal(await diagnose({ id: "sandbox-1", status: { state: "Failed", reason: "OOMKilled" } }, AbortSignal.abort()), undefined)
  })
})

describe("in-process warm slots", () => {
  const generation = "generation-a"

  function clock(t: TestContext) {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 })
    return (ms: number) => t.mock.timers.tick(ms)
  }

  /** Walks one sandbox through the reserve, record and publish steps a refill performs. */
  async function publish(slots: WarmSlots, size: number, sandboxId: string, availableMs = 60_000, compatibility = generation): Promise<WarmSlot> {
    const reserved = await slots.reserve(size, 300_000, compatibility)
    assert.ok(reserved, "a slot is free")
    const entry = { ...reserved, sandboxId }
    assert.equal(await slots.record(entry), true)
    assert.equal(await slots.publish(entry, availableMs), true)
    return entry
  }

  it("reserves the lowest free slot up to the pool size and reuses a slot once its hold expires", async t => {
    const tick = clock(t)
    const slots = new LocalWarmSlots()

    const first = await slots.reserve(2, 1000, generation)
    const second = await slots.reserve(2, 5000, generation)
    assert.equal(first?.slot, 1)
    assert.equal(second?.slot, 2)
    assert.notEqual(first?.owner, second?.owner)
    assert.equal(await slots.reserve(2, 1000, generation), undefined, "the pool is full")
    assert.equal((await slots.reserve(3, 1000, generation))?.slot, 3, "a larger pool size opens more slots")

    tick(1000)
    const reused = await slots.reserve(2, 1000, generation)
    assert.equal(reused?.slot, 1)
    assert.notEqual(reused?.owner, first?.owner)
    assert.equal(await slots.record({ ...first!, sandboxId: "late" }), false, "the previous holder lost the slot")
  })

  it("hands out a sandbox only after it was recorded and published, and only once", async t => {
    clock(t)
    const slots = new LocalWarmSlots()
    const reserved = (await slots.reserve(1, 60_000, generation))!
    const entry = { ...reserved, sandboxId: "sandbox-1" }

    assert.equal(await slots.publish(entry, 60_000), false, "an unrecorded sandbox cannot be published")
    assert.equal(await slots.record({ ...entry, owner: "someone-else" }), false)
    assert.equal(await slots.record(entry), true)
    assert.equal(await slots.take(1, generation), undefined, "a recorded sandbox is not ready yet")
    assert.equal(await slots.count(1, generation), 0)
    assert.equal(await slots.publish({ ...entry, sandboxId: "another-sandbox" }, 60_000), false)
    assert.equal(await slots.publish(entry, 60_000), true)
    assert.equal(await slots.count(1, generation), 1)

    assert.equal(await slots.take(1, "generation-b"), undefined, "another configuration cannot claim it")
    assert.equal(await slots.take(0, generation), undefined, "a slot above the current pool size is not handed out")
    assert.deepEqual(await slots.take(1, generation), entry)
    assert.equal(await slots.take(1, generation), undefined)
    assert.equal(await slots.count(1, generation), 0)
    assert.equal((await slots.reserve(1, 60_000, generation))?.slot, 1, "taking a sandbox frees its slot for a refill")
  })

  it("stops offering a sandbox when its availability window or its hold runs out", async t => {
    const tick = clock(t)
    const slots = new LocalWarmSlots()
    await publish(slots, 2, "short-lived", 500)
    const held = (await slots.reserve(2, 1000, generation))!

    tick(500)
    assert.equal(await slots.count(2, generation), 0)
    assert.equal(await slots.take(2, generation), undefined)

    tick(500)
    assert.equal(await slots.record({ ...held, sandboxId: "too-late" }), false, "a hold that ran out cannot record a sandbox")
  })

  it("retires idle sandboxes past their availability window but leaves ready and still-preparing ones", async t => {
    const tick = clock(t)
    const slots = new LocalWarmSlots()
    const expiring = await publish(slots, 4, "expiring", 500)
    const ready = await publish(slots, 4, "ready", 60_000)
    const preparing = { ...(await slots.reserve(4, 300_000, generation))!, sandboxId: "preparing" }
    assert.equal(await slots.record(preparing), true)
    await slots.reserve(4, 300_000, generation) // A create with no sandbox yet is never retired.

    assert.deepEqual(await slots.retire(false, undefined, [preparing.owner]), [])
    tick(500)
    assert.deepEqual(await slots.retire(false, undefined, [preparing.owner]), [expiring])
    assert.deepEqual(await slots.retire(false), [expiring, preparing],
      "a recorded sandbox nobody claims as preparing counts as abandoned")
    assert.equal(await slots.count(4, generation), 1)
    assert.deepEqual(await slots.take(4, generation), ready)
  })

  it("claims every recorded sandbox on a full retire, and keeps each slot until it is freed", async t => {
    clock(t)
    const slots = new LocalWarmSlots()
    const first = await publish(slots, 2, "sandbox-1")
    const second = await publish(slots, 2, "sandbox-2")

    assert.deepEqual(await slots.retire(true, second), [second], "a targeted retire claims only that entry")
    assert.deepEqual(await slots.retire(true), [first, second])
    assert.equal(await slots.take(2, generation), undefined, "a retired sandbox is never handed out")
    assert.equal(await slots.reserve(2, 1000, generation), undefined, "the slot stays held while its sandbox is being killed")

    await slots.free({ slot: first.slot, owner: "someone-else" })
    assert.equal(await slots.reserve(2, 1000, generation), undefined, "only the owner can free a slot")
    await slots.free(first)
    assert.equal((await slots.reserve(2, 1000, generation))?.slot, first.slot)
  })

  it("sizes the reserve from the minimum plus recent allocations, capped at the maximum", async t => {
    const tick = clock(t)
    const slots = new LocalWarmSlots()
    const bounds = { min: 1, max: 4 }

    assert.equal(await slots.target(bounds), 1)
    await slots.recordAllocation(0)
    assert.equal(await slots.target(bounds), 1, "a pool with no headroom records no demand")
    for (let i = 0; i < 5; i++) await slots.recordAllocation(3)
    assert.equal(await slots.target(bounds), 4)
    assert.equal(await slots.target({ min: 1, max: 2 }), 2)
    assert.equal(await slots.target({ min: 2, max: 2 }), 2)

    tick(59_999)
    assert.equal(await slots.target(bounds), 4)
    tick(1)
    assert.equal(await slots.target(bounds), 1, "demand older than a minute no longer counts")
  })

  it("trims ready sandboxes above the target, keeping the lowest slots", async t => {
    clock(t)
    const slots = new LocalWarmSlots()
    const entries = [await publish(slots, 3, "sandbox-1"), await publish(slots, 3, "sandbox-2"), await publish(slots, 3, "sandbox-3")]

    assert.deepEqual(await slots.trim({ min: 1, max: 3 }, "generation-b"), [], "another configuration has nothing to trim")
    assert.deepEqual(await slots.trim({ min: 3, max: 3 }, generation), [])
    assert.deepEqual(await slots.trim({ min: 1, max: 3 }, generation), entries.slice(1))
    assert.equal(await slots.count(3, generation), 1)
    assert.deepEqual(await slots.take(3, generation), entries[0])
    assert.deepEqual(await slots.trim({ min: 1, max: 3 }, generation), [], "a trimmed sandbox is not trimmed twice")
  })

  it("shares one slot space across generation views", async t => {
    clock(t)
    const slots = new LocalWarmSlots()
    const entry = await publish(slots, 1, "sandbox-1")

    assert.equal(await slots.forGeneration("next").reserve(1, 1000, "next"), undefined)
    assert.deepEqual(await slots.forGeneration("next").take(1, generation), entry)
  })
})

describe("sandbox registry", () => {
  const customInput = (overrides: Partial<CreateSandboxPluginInput> = {}): CreateSandboxPluginInput => ({
    id: "team-sandbox", name: "Team Sandbox", description: "", version: "1.0.0", enabled: true,
    extendsTemplateId: "ubuntu-restricted", ...overrides,
  })
  const statusCode = (code: number) => (error: unknown) => (error as { statusCode?: number }).statusCode === code

  it("serves the built-in templates as blueprints before anything is loaded", () => {
    const registry = new SandboxRegistry(new MemoryStore())

    assert.deepEqual(registry.list().map(plugin => plugin.id), DEFAULT_SANDBOX_PLUGINS.map(plugin => plugin.id))
    assert.deepEqual(registry.listBlueprints(), DEFAULT_SANDBOX_PLUGINS.map(sandboxPluginToBlueprint))
    const template = DEFAULT_SANDBOX_PLUGINS[0]
    const found = registry.getBlueprint(template.id)!
    assert.equal(found.idleTimeoutSeconds, template.lifecycle.idleTimeoutSeconds)
    assert.equal(found.cleanupMode, template.lifecycle.cleanupMode)
    assert.equal(found.pluginSource, "builtin")
    assert.equal(registry.get("no-such-sandbox"), undefined)
    assert.equal(registry.getBlueprint("no-such-sandbox"), undefined)
  })

  it("hides disabled and team-restricted sandboxes unless the caller is allowed", () => {
    const template = DEFAULT_SANDBOX_PLUGINS[0]
    const restricted: SandboxPlugin = { ...template, id: "restricted", allowedTeamIds: ["team-a"] }
    const disabled: SandboxPlugin = { ...template, id: "disabled", enabled: false }
    const registry = new SandboxRegistry(new MemoryStore(), undefined, [template, restricted, disabled])

    assert.equal(registry.canUse(restricted, { teamId: "team-a" }), true)
    assert.equal(registry.canUse(restricted, { teamId: "team-b" }), false)
    assert.equal(registry.canUse(restricted, { teamId: null }), false, "a caller with no team cannot use a team sandbox")
    assert.equal(registry.canUse(restricted, { teamId: "team-b", isAdmin: true }), true)
    assert.equal(registry.canUse(restricted, {}), true, "no team in the filter means no team check")
    assert.equal(registry.canUse(restricted), true)
    assert.equal(registry.canUse(disabled, { isAdmin: true }), false, "being an admin does not enable a disabled sandbox")
    assert.equal(registry.canUse(disabled, { includeDisabled: true }), true)

    const ids = (plugins: Array<{ id: string }>) => plugins.map(plugin => plugin.id)
    assert.deepEqual(ids(registry.list()), [template.id, "restricted"])
    assert.deepEqual(ids(registry.list({ teamId: "team-b" })), [template.id])
    assert.deepEqual(ids(registry.listBlueprints({ teamId: "team-a", includeDisabled: true })), [template.id, "restricted", "disabled"])
    assert.equal(registry.getBlueprint("disabled")?.id, "disabled", "a lookup without an access filter is unchecked")
    assert.equal(registry.getBlueprint("disabled", {}), undefined)
    assert.equal(registry.getBlueprint("restricted", { teamId: "team-b" }), undefined)
  })

  it("creates a custom sandbox on top of a template and persists it", async () => {
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    const base = registry.get("ubuntu-restricted")!

    const created = await registry.create(customInput({
      resources: { memoryLimit: "8Gi" },
      lifecycle: { idleTimeoutSeconds: 120 },
      placement: { nodeSelector: { pool: "team" } },
      env: { TEAM: "a" },
      allowedTeamIds: ["team-a"],
    }), "admin-1")

    assert.equal(created.source, "custom")
    assert.equal(created.extendsTemplateId, base.id)
    assert.equal(created.installedBy, "admin-1")
    assert.equal(created.imageRef, base.imageRef)
    assert.equal(created.inheritsDefaultImage, true)
    assert.deepEqual(created.resources, { ...base.resources, memoryLimit: "8Gi" })
    assert.deepEqual(created.lifecycle, { ...base.lifecycle, idleTimeoutSeconds: 120 })
    assert.deepEqual(created.placement.nodeSelector, { pool: "team" })
    assert.deepEqual(created.env, { ...base.env, TEAM: "a" })
    assert.deepEqual(created.security, base.security)
    assert.deepEqual(created.network, base.network)
    assert.deepEqual(created.allowedTeamIds, ["team-a"])
    assert.deepEqual(await store.getSandboxPlugin("team-sandbox"), created)

    const found = registry.getBlueprint("team-sandbox", { teamId: "team-a" })!
    assert.equal(found.idleTimeoutSeconds, 120)
    assert.equal(found.cleanupMode, base.lifecycle.cleanupMode)
    assert.equal(found.pluginSource, "custom")
    assert.deepEqual(registry.list().map(plugin => plugin.id).slice(-1), ["team-sandbox"], "custom sandboxes list after built-ins")
  })

  it("rejects a custom sandbox with a reserved or duplicate ID, an unknown template, or no image", async () => {
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    await registry.create(customInput(), "admin-1")

    await assert.rejects(() => registry.create(customInput({ id: "ubuntu-dev" }), "admin-1"), statusCode(409))
    await assert.rejects(() => registry.create(customInput({ id: blueprint.id }), "admin-1"), statusCode(409),
      "legacy blueprint IDs stay reserved")
    await assert.rejects(() => registry.create(customInput(), "admin-1"), statusCode(409))
    await assert.rejects(() => registry.create(customInput({ id: "orphan", extendsTemplateId: "no-such-template" }), "admin-1"), statusCode(400))
    await assert.rejects(() => registry.create(customInput({ id: "imageless", extendsTemplateId: null }), "admin-1"), statusCode(400))
    assert.deepEqual((await store.listSandboxPlugins()).map(plugin => plugin.id), ["team-sandbox"])

    const standalone = await registry.create(
      customInput({ id: "standalone", extendsTemplateId: null, imageRef: "registry.example.test/runner:1" }), "admin-1")
    assert.equal(standalone.extendsTemplateId, null)
    assert.equal(standalone.inheritsDefaultImage, false)
    assert.equal(standalone.runtimeProfile, "portable")
  })

  it("updates a custom sandbox by merging the patch, and refuses built-in or unknown ones", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") })
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    const created = await registry.create(customInput({ placement: { nodeSelector: { pool: "team", zone: "a" } } }), "admin-1")

    t.mock.timers.tick(60_000)
    const updated = await registry.update("team-sandbox", {
      name: "Renamed",
      imageRef: "registry.example.test/runner:2",
      resources: { memoryLimit: "8Gi" },
      placement: { nodeSelector: { pool: "other" } },
      lifecycle: { cleanupMode: "idle_timeout" },
      enabled: false,
    })

    assert.equal(updated.name, "Renamed")
    assert.equal(updated.imageRef, "registry.example.test/runner:2")
    assert.equal(updated.inheritsDefaultImage, false, "a pinned image stops following the configured default image")
    assert.deepEqual(updated.resources, { ...created.resources, memoryLimit: "8Gi" })
    assert.deepEqual(updated.placement.nodeSelector, { pool: "other" }, "a patched node selector replaces the old one")
    assert.deepEqual(updated.lifecycle, { ...created.lifecycle, cleanupMode: "idle_timeout" })
    assert.equal(updated.enabled, false)
    assert.equal(updated.createdAt, created.createdAt)
    assert.equal(updated.updatedAt, "2026-06-01T00:01:00.000Z")
    assert.deepEqual(await store.getSandboxPlugin("team-sandbox"), updated)
    assert.equal(registry.getBlueprint("team-sandbox", {}), undefined, "the disabled sandbox is no longer offered")

    await assert.rejects(() => registry.update("ubuntu-dev", { name: "Mine" }), statusCode(400))
    await assert.rejects(() => registry.update("no-such-sandbox", { name: "Mine" }), statusCode(404))
    await assert.rejects(() => registry.syncFromGit("no-such-sandbox", "admin-1"), statusCode(404))
    await assert.rejects(() => registry.syncFromGit("team-sandbox", "admin-1"), statusCode(400))
  })

  it("deletes a custom sandbox with its pool override, unless a bot still uses it", async () => {
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    await registry.create(customInput(), "admin-1")
    await registry.create(customInput({ id: "other-sandbox" }), "admin-1")
    const revision = "0b0f0c1e-5d57-4b7e-8f0b-2f1d3c4b5a69"
    await store.putSetting(SANDBOX_POOLS_CONFIG_KEY, {
      pools: [], revision,
      blueprintOverrides: {
        "team-sandbox": { imageRef: "registry.example.test/runner:team" },
        "other-sandbox": { imageRef: "registry.example.test/runner:other" },
      },
    })
    const now = new Date().toISOString()
    await botStore(store).upsertBot(BotSchema.parse({
      id: "bot-1", name: "Deploy Bot", ownerId: "alice", blueprintId: "team-sandbox", createdAt: now, updatedAt: now,
    }))

    assert.equal(await registry.delete("no-such-sandbox"), false)
    await assert.rejects(() => registry.delete("team-sandbox"),
      (error: Error & { statusCode?: number }) => error.statusCode === 409 && /Deploy Bot/.test(error.message))
    assert.ok(registry.get("team-sandbox"), "a refused delete changes nothing")

    assert.equal(await registry.delete("team-sandbox", { force: true }), true)
    assert.equal(registry.get("team-sandbox"), undefined)
    assert.equal(await store.getSandboxPlugin("team-sandbox"), null)
    const pools = await readSandboxPoolsConfig(store)
    assert.deepEqual(Object.keys(pools.blueprintOverrides), ["other-sandbox"])
    assert.notEqual(pools.revision, revision, "removing the override is a new pools revision")
  })

  it("reloads custom sandboxes from the store, never letting a stored row replace a built-in", async () => {
    const store = new MemoryStore()
    const writer = new SandboxRegistry(store)
    const reader = new SandboxRegistry(store)
    const created = await writer.create(customInput(), "admin-1")
    await store.upsertSandboxPlugin({ ...created, id: "ubuntu-dev", name: "Impostor" })
    await store.upsertSandboxPlugin({ ...created, id: blueprint.id, name: "Impostor" })

    assert.equal(reader.get("team-sandbox"), undefined, "another replica's sandbox is unknown until a load")
    await reader.load()
    assert.deepEqual(reader.get("team-sandbox"), created)
    assert.equal(reader.get("ubuntu-dev")?.source, "builtin")
    assert.equal(reader.get(blueprint.id), undefined)

    await writer.delete("team-sandbox")
    await reader.load()
    assert.equal(reader.get("team-sandbox"), undefined, "a sandbox deleted elsewhere disappears on the next load")
  })

  it("refreshes from the store at most once per five seconds and keeps serving its cache when the store fails", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 })
    const store = new MemoryStore()
    const read = t.mock.method(store, "listSandboxPlugins")
    const warn = t.mock.method(console, "warn", () => {})
    const reader = new SandboxRegistry(store)

    await Promise.all([reader.load(), reader.load()])
    assert.equal(read.mock.callCount(), 1, "concurrent loads share one read")

    const created = await new SandboxRegistry(store).create(customInput(), "admin-1")
    const reads = read.mock.callCount()
    t.mock.timers.tick(4999)
    await reader.refreshIfStale()
    assert.equal(read.mock.callCount(), reads)
    assert.equal(reader.get("team-sandbox"), undefined)

    t.mock.timers.tick(1)
    await reader.refreshIfStale()
    assert.equal(read.mock.callCount(), reads + 1)
    assert.deepEqual(reader.get("team-sandbox"), created)

    read.mock.mockImplementation(async () => { throw new Error("database unavailable") })
    t.mock.timers.tick(5000)
    await reader.refreshIfStale()
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not refresh sandbox plugins: database unavailable/)
    assert.deepEqual(reader.get("team-sandbox"), created)
  })
})

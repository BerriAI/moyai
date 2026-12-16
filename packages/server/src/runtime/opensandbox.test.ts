import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { Sandbox, SandboxManager } from "@alibaba-group/opensandbox"
import { DEFAULT_BLUEPRINTS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { OpenSandboxProvider } from "./opensandbox.js"
import { LocalWarmSlots } from "./warm-slots.js"

describe("OpenSandbox ready timeout configuration", () => {
  it("defaults openSandboxReadyTimeoutSeconds to 180 and validates overrides", () => {
    assert.equal(loadConfig({}).openSandboxReadyTimeoutSeconds, 180)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "" }).openSandboxReadyTimeoutSeconds, 180)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "240" }).openSandboxReadyTimeoutSeconds, 240)
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "0" }))
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "-5" }))
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "abc" }))
  })

  it("propagates openSandboxReadyTimeoutSeconds to ConnectionConfig and Sandbox.create", async (t) => {
    let capturedCreateOptions: Parameters<typeof Sandbox.create>[0] | undefined

    const fakeSandbox = {
      id: "sb-test-1",
      getEndpoint: async () => ({ endpoint: "http://127.0.0.1:8788", headers: {} }),
      close: async () => {},
      kill: async () => {},
    } as unknown as Sandbox

    t.mock.method(Sandbox, "create", async (opts: Parameters<typeof Sandbox.create>[0]) => {
      capturedCreateOptions = opts
      return fakeSandbox
    })
    t.mock.method(globalThis, "fetch", async () => new Response("ok", { status: 200 }))

    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "210",
      MOYAI_INTERNAL_URL: "https://callbacks.example.test",
      MOYAI_PUBLIC_URL: "https://app.example.test",
    })
    const provider = new OpenSandboxProvider(config)
    await provider.allocate("sess-1", DEFAULT_BLUEPRINTS[0])
    await provider.close()

    assert.equal(
      capturedCreateOptions?.connectionConfig?.requestTimeoutSeconds,
      210,
    )
    assert.equal(capturedCreateOptions?.readyTimeoutSeconds, 210)
    assert.equal(capturedCreateOptions?.env?.MOYAI_INTERNAL_URL, config.internalUrl)
    assert.equal(capturedCreateOptions?.env?.MOYAI_PUBLIC_URL, config.publicUrl)

  })
})

describe("OpenSandbox warm capacity", () => {
  it("defaults to two, permits disabling, and rejects unbounded capacity", () => {
    assert.equal(loadConfig({}).openSandboxWarmPoolMin, 2)
    assert.equal(loadConfig({}).openSandboxWarmPoolMax, 10)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0" }).openSandboxWarmPoolMin, 0)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0" }).openSandboxWarmPoolMax, 0)
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "11" }))
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "3" }).openSandboxWarmPoolMin, 3)
    assert.equal(loadConfig({
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "3", MOYAI_OPENSANDBOX_WARM_POOL_MIN: "0",
    }).openSandboxWarmPoolMin, 0)
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_MIN: "4", MOYAI_OPENSANDBOX_WARM_POOL_MAX: "3" }))
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "0" }))
  })

  it("refills after taking an idle sandbox and releases only idle sandboxes on close", async t => {
    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "1",
      MOYAI_AUTH_MODE: "accounts",
    })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(config, undefined, slots)
    t.after(() => provider.close())
    const blueprint = DEFAULT_BLUEPRINTS[0]
    const sandbox = (id: string) => ({
      id, close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox
    let created = 0
    const create = t.mock.method(Sandbox, "create", async (_spec: Parameters<typeof Sandbox.create>[0]) => sandbox(`sandbox-${++created}`))
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
    const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    const fetch = t.mock.method(globalThis, "fetch", async (url: string) =>
      new Response(null, { status: url.endsWith("/acp/prewarm") ? 503 : 200 }))

    async function ready() {
      const end = Date.now() + 500
      while ((await provider.status()).warmAvailable < 1 && Date.now() < end) await delay(5)
      assert.equal((await provider.status()).warmAvailable, 1)
    }
    provider.warmup(blueprint)
    await ready()
    assert.equal(create.mock.calls[0]?.arguments[0]?.env?.MOYAI_ACP_PREWARM, "true")
    assert.deepEqual(fetch.mock.calls.slice(0, 2).map(call => call.arguments[0]),
      ["http://runner.test/health", "http://runner.test/acp/prewarm"])
    const first = await provider.allocate("session-first", blueprint)
    assert.equal(first.fromWarmPool, true)
    assert.equal(first.sandboxId, "sandbox-1")
    assert.equal(renew.mock.callCount(), 1)
    await ready()

    const other = await provider.allocate("session-other", DEFAULT_BLUEPRINTS[1])
    assert.equal(other.fromWarmPool, false)
    assert.equal(other.sandboxId, "sandbox-3")
    await provider.close()
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["sandbox-2"])
  })

  it("fills for concurrent misses without waiting for the first preparation, then returns to minimum", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "3",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "2",
    })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(config, undefined, slots)
    const finish: (() => void)[] = []
    t.after(async () => {
      finish.splice(0).forEach(resolve => resolve())
      await provider.close()
    })
    const blueprint = DEFAULT_BLUEPRINTS[0]
    const sandbox = (id: string) => ({
      id, close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox
    let warmCreates = 0
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (!options.signal) return sandbox(`cold-${++coldCreates}`)
      const id = `warm-${++warmCreates}`
      await new Promise<void>(resolve => finish.push(resolve))
      return sandbox(id)
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))

    provider.warmup(blueprint)
    await flush()
    assert.equal(warmCreates, 1)
    await Promise.all(Array.from({ length: 5 }, (_, i) => provider.allocate(`session-${i}`, blueprint)))
    await flush()
    assert.equal(warmCreates, 2)
    finish.shift()!()
    await flush()
    assert.equal(warmCreates, 3)
    finish.splice(0).forEach(resolve => resolve())
    await flush()
    assert.equal((await provider.status()).warmAvailable, 3)
    t.mock.timers.tick(61_000)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.equal(warmCreates, 3)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]).sort(), ["warm-2", "warm-3"])
    await provider.close()
  })

  it("keeps escalating refill backoff when a preparation predates a failure", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "2",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "2",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "2",
    })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(config, undefined, slots)
    let ready!: () => void
    const first = new Promise<void>(resolve => { ready = resolve })
    t.after(async () => {
      ready()
      await provider.close()
    })
    const record = slots.record.bind(slots)
    t.mock.method(slots, "record", async (entry: Parameters<typeof record>[0]) =>
      ["warm-2", "warm-3"].includes(entry.sandboxId) ? false : record(entry))
    const create = t.mock.method(Sandbox, "create", async () => {
      const id = `warm-${create.mock.callCount() + 1}`
      if (id === "warm-1") await first
      return { id, close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }) } as unknown as Sandbox
    })
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(console, "warn", () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))

    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal(create.mock.callCount(), 2)

    t.mock.timers.tick(1_000)
    ready()
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.equal(create.mock.callCount(), 3)

    t.mock.timers.tick(1_000)
    await flush()
    assert.equal(create.mock.callCount(), 3)
    t.mock.timers.tick(1_000)
    await flush()
    assert.equal(create.mock.callCount(), 4)
  })

  it("retains a higher-numbered ready sandbox while the minimum slot is still preparing", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "2",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "2",
    })
    const provider = new OpenSandboxProvider(config)
    let ready!: () => void
    const waitForReady = new Promise<void>(resolve => { ready = resolve })
    t.after(async () => {
      ready()
      await provider.close()
    })
    let warmCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      const id = options.signal ? `warm-${++warmCreates}` : "cold"
      if (id === "warm-1") await waitForReady
      return { id, close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }) } as unknown as Sandbox
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))
    const blueprint = DEFAULT_BLUEPRINTS[0]
    provider.warmup(blueprint)
    await flush()
    await provider.allocate("session", blueprint)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)

    t.mock.timers.tick(61_000)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.equal(kill.mock.callCount(), 0)
    ready()
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["warm-2"])
  })

  it("retires expired surplus without killing a sandbox still waiting for runner readiness", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const slots = new LocalWarmSlots()
    const minimum = (await slots.reserve(1, 120_000))!
    const surplus = { ...(await slots.reserve(2, 120_000))!, sandboxId: "surplus" }
    await slots.record(surplus)
    await slots.publish(surplus, 1000)
    await slots.free(minimum)

    const provider = new OpenSandboxProvider(loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
    }), undefined, slots)
    let ready!: () => void
    const waitForReady = new Promise<void>(resolve => { ready = resolve })
    t.after(async () => {
      ready()
      await provider.close()
    })
    t.mock.method(Sandbox, "create", async () => ({
      id: "preparing", close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox)
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    const health = t.mock.method(globalThis, "fetch", async () => {
      await waitForReady
      return new Response(null, { status: 200 })
    })
    const flush = () => new Promise(resolve => setImmediate(resolve))
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal(health.mock.callCount(), 1)

    t.mock.timers.tick(1000)
    await flush()
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["surplus"])
    ready()
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
  })

  it("backs off failed refills and recovers without an allocation request", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = loadConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1" })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(config, undefined, slots)
    t.after(() => provider.close())
    const reserve = t.mock.method(slots, "reserve", async () => {
      if (reserve.mock.callCount() <= 2) throw new Error("store unavailable")
      return undefined
    })
    const flush = () => new Promise(resolve => setImmediate(resolve))
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal(reserve.mock.callCount(), 1)
    t.mock.timers.tick(1000)
    await flush()
    assert.equal(reserve.mock.callCount(), 2)
    t.mock.timers.tick(1000)
    await flush()
    assert.equal(reserve.mock.callCount(), 2)
    t.mock.timers.tick(1000)
    await flush()
    assert.equal(reserve.mock.callCount(), 3)
  })
})

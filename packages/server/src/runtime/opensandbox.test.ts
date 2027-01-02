import { describe, it, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Sandbox, SandboxApiException, SandboxManager, type SandboxInfo } from "@alibaba-group/opensandbox"
import { DEFAULT_BLUEPRINTS, DEFAULT_SANDBOX_PLUGINS, RUNNER_SANDBOX_ID_HEADER, sandboxPluginToBlueprint, type SandboxPoolsConfig } from "@moyai/shared"
import { createRunnerApp } from "@moyai/runner"
import { context, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import pg from "pg"
import { loadConfig, type AppConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import {
  createSandboxProvider, OpenSandboxProvider, waitForSandboxController, WarmPoolExhausted, type SandboxProvider,
} from "./opensandbox.js"
import { runnerBindKeys } from "./runner-bind.fixture.js"
import { RuntimeSettings } from "./runtime-settings.js"
import { LocalWarmSlots } from "./warm-slots.js"

const idleActivity = { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null }

function testConfig(env: NodeJS.ProcessEnv): AppConfig {
  const base = loadConfig(env)
  const warmSize = env.MOYAI_OPENSANDBOX_WARM_POOL_SIZE !== undefined ? Number(env.MOYAI_OPENSANDBOX_WARM_POOL_SIZE) : undefined
  const warmMin = env.MOYAI_OPENSANDBOX_WARM_POOL_MIN !== undefined ? Number(env.MOYAI_OPENSANDBOX_WARM_POOL_MIN) : warmSize
  const warmMax = env.MOYAI_OPENSANDBOX_WARM_POOL_MAX !== undefined
    ? Number(env.MOYAI_OPENSANDBOX_WARM_POOL_MAX)
    : (env.MOYAI_OPENSANDBOX_WARM_POOL_MIN === undefined && warmSize !== undefined && (warmSize === 0 || warmSize > 10) ? warmSize : undefined)
  return {
    ...base,
    ...(env.MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS !== undefined ? { openSandboxReadyTimeoutSeconds: Number(env.MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS) } : {}),
    ...(warmMin !== undefined ? { openSandboxWarmPoolMin: warmMin } : {}),
    ...(warmMax !== undefined ? { openSandboxWarmPoolMax: warmMax } : {}),
    ...(env.MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES !== undefined ? { openSandboxWarmPoolMaxConcurrentCreates: Number(env.MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES) } : {}),
    ...(env.MOYAI_OPENSANDBOX_WARM_POOL_OVERFLOW !== undefined ? { openSandboxWarmPoolOverflow: env.MOYAI_OPENSANDBOX_WARM_POOL_OVERFLOW as AppConfig["openSandboxWarmPoolOverflow"] } : {}),
    ...(env.MOYAI_BLUEPRINT_IDLE_TIMEOUTS !== undefined ? { blueprintIdleTimeouts: JSON.parse(env.MOYAI_BLUEPRINT_IDLE_TIMEOUTS) } : {}),
  }
}

describe("OpenSandbox ready timeout configuration", () => {
  it("defaults openSandboxReadyTimeoutSeconds to 180 and validates overrides via RuntimeSettings", async () => {
    assert.equal(loadConfig({}).openSandboxReadyTimeoutSeconds, 180)
    const settings = new RuntimeSettings(loadConfig({}), new MemoryStore())
    assert.equal((await settings.save({ openSandboxReadyTimeoutSeconds: 240 })).openSandboxReadyTimeoutSeconds, 240)
    await assert.rejects(() => settings.save({ openSandboxReadyTimeoutSeconds: 0 }))
    await assert.rejects(() => settings.save({ openSandboxReadyTimeoutSeconds: -5 }))
    await assert.rejects(() => settings.save({ openSandboxReadyTimeoutSeconds: Number.NaN }))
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

    const { privateKey, publicKey } = runnerBindKeys()
    const config = testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "210",
      MOYAI_INTERNAL_URL: "https://callbacks.example.test",
      MOYAI_PUBLIC_URL: "https://app.example.test",
      MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
      MOYAI_S3_BUCKET: "moyai-test-checkpoints",
      MOYAI_S3_REGION: "us-west-2",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example.internal:4318",
      MOYAI_VOICE_MODEL: "openai/tts-1-hd",
      MOYAI_VOICE: " sage ",
      MOYAI_VOICE_STYLE: " ",
    })
    const provider = new OpenSandboxProvider(config)
    await provider.allocate("sess-1", DEFAULT_BLUEPRINTS[0])
    await provider.close()

    assert.equal(
      capturedCreateOptions?.connectionConfig?.requestTimeoutSeconds,
      210,
    )
    assert.equal(capturedCreateOptions?.readyTimeoutSeconds, 210)
    assert.equal(capturedCreateOptions?.metadata?.["moyai.memory-limit"], DEFAULT_BLUEPRINTS[0].memoryLimit)
    assert.equal(capturedCreateOptions?.env?.MOYAI_INTERNAL_URL, config.internalUrl)
    assert.equal(capturedCreateOptions?.env?.MOYAI_PUBLIC_URL, config.publicUrl)
    assert.equal(capturedCreateOptions?.env?.MOYAI_RUNNER_BIND_PUBLIC_KEY, publicKey)
    assert.equal(capturedCreateOptions?.env?.MOYAI_ALLOWED_CHECKPOINT_ORIGINS,
      "https://callbacks.example.test,https://moyai-test-checkpoints.s3.us-west-2.amazonaws.com")
    assert.equal(Object.values(capturedCreateOptions!.env!).includes(privateKey), false)
    assert.equal(capturedCreateOptions?.env?.OTEL_EXPORTER_OTLP_ENDPOINT, config.otelEndpoint)
    assert.equal(capturedCreateOptions?.env?.OTEL_METRICS_EXPORTER, "none")
    assert.equal(capturedCreateOptions?.env?.MOYAI_VOICE_MODEL, "openai/tts-1-hd")
    assert.equal(capturedCreateOptions?.env?.MOYAI_VOICE, "sage")
    assert.equal("MOYAI_VOICE_STYLE" in capturedCreateOptions!.env!, false, "an unset voice setting keeps the runner default")

  })

  it("always addresses requests by sandbox ID but stages strict runner enforcement", async t => {
    const create = t.mock.method(Sandbox, "create", async (_opts: Parameters<typeof Sandbox.create>[0]) => ({
      id: "cold-sandbox",
      close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox)
    t.mock.method(globalThis, "fetch", async () => new Response("ok"))

    for (const setting of [undefined, "true"]) {
      const provider = new OpenSandboxProvider(testConfig({
        OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
        MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID: setting,
      }))
      t.after(() => provider.close())
      const runner = await provider.allocate("session", DEFAULT_BLUEPRINTS[0])
      assert.equal(runner.headers?.[RUNNER_SANDBOX_ID_HEADER], "cold-sandbox")
      assert.equal(create.mock.calls.at(-1)?.arguments[0].env?.MOYAI_RUNNER_REQUIRE_SANDBOX_ID, setting ?? "false")
    }
  })

  it("applies live blueprint images and placement without claiming a warm runner from the previous configuration", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    let settings: SandboxPoolsConfig = { pools: [], blueprintOverrides: {} }
    const config = loadConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:default",
    })
    const runtimeSettings = new RuntimeSettings(config, new MemoryStore())
    await runtimeSettings.save({ openSandboxWarmPoolMin: 1, openSandboxWarmPoolMax: 1 })
    const provider = new OpenSandboxProvider(config, undefined, undefined, runtimeSettings, async () => settings)
    t.after(() => provider.close())
    const create = t.mock.method(Sandbox, "create", async (_options: Parameters<typeof Sandbox.create>[0]) => ({
      id: `runner-${create.mock.callCount() + 1}`,
      close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox)
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async (_sandboxId: string) => {})
    const connect = t.mock.method(provider, "connect", async () => ({ endpoint: "http://runner.test" }))
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))
    const blueprint = {
      ...DEFAULT_BLUEPRINTS[0],
      placement: { nodeSelector: { retained: "yes", replaced: "old" }, tolerations: [] },
    }
    provider.warmup(blueprint)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.equal(create.mock.calls[0].arguments[0].image, "registry.example.test/runner:default")

    settings = {
      pools: [{
        id: "fast", name: "Fast", nodePool: "fast-workers", runtimeClassName: "gvisor",
        nodeSelector: { replaced: "new" }, tolerations: [{ key: "fast", operator: "Exists" }],
      }],
      blueprintOverrides: { [blueprint.id]: { poolId: "fast", imageRef: "registry.example.test/runner:fast" } },
    }
    await assert.rejects(
      provider.allocate("durable-session", blueprint, undefined, { queueOnOverflow: true }),
      (error: unknown) => error instanceof WarmPoolExhausted && error.reason === "configuration_changed",
    )
    assert.ok(create.mock.calls.every(({ arguments: [options] }) => options.timeoutSeconds === blueprint.idleTimeoutSeconds))
    const fresh = await provider.allocate("session", blueprint)
    assert.equal(fresh.fromWarmPool, false)
    assert.equal(connect.mock.callCount(), 0)
    const current = create.mock.calls.at(-1)!.arguments[0]
    assert.equal(current.image, "registry.example.test/runner:fast")
    assert.equal(current.extensions?.["moyai.nodePool"], "fast-workers")
    assert.equal(current.extensions?.["moyai.runtimeClassName"], "gvisor")
    assert.deepEqual(JSON.parse(current.extensions!["moyai.nodeSelector"]), { retained: "yes", replaced: "new" })
    assert.deepEqual(JSON.parse(current.extensions!["moyai.tolerations"]), [{ key: "fast", operator: "Exists" }])

    t.mock.timers.tick(1_000)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.equal(kill.mock.calls[0]?.arguments[0], "runner-1")
    assert.equal(create.mock.calls.at(-1)?.arguments[0].image, "registry.example.test/runner:fast")

    settings.pools[0] = { ...settings.pools[0], nodePool: "new-workers" }
    assert.equal((await provider.allocate("placement-only-change", blueprint)).fromWarmPool, false)
    assert.equal(connect.mock.callCount(), 0)
    assert.equal(create.mock.calls.at(-1)?.arguments[0].extensions?.["moyai.nodePool"], "new-workers")

    const plugin = { ...DEFAULT_BLUEPRINTS[1], pluginSource: "custom" as const, imageRef: "registry.example.test/runner:plugin" }
    await provider.allocate("plugin-default", plugin)
    assert.equal(create.mock.calls.at(-1)?.arguments[0].image, plugin.imageRef)
    settings.blueprintOverrides[plugin.id] = { imageRef: "registry.example.test/runner:plugin-override" }
    await provider.allocate("plugin-override", plugin)
    assert.equal(create.mock.calls.at(-1)?.arguments[0].image, "registry.example.test/runner:plugin-override")

    const builtin = sandboxPluginToBlueprint(DEFAULT_SANDBOX_PLUGINS.find(({ id }) => id === "ubuntu-dev")!)
    const cold = await provider.allocate("builtin-default", builtin)
    assert.equal(cold.fromWarmPool, false)
    assert.ok(create.mock.calls.at(-1)?.arguments[0].image === config.sandboxImage,
      "cold allocation of ubuntu-dev should create with the configured sandbox image")
  })

  it("covers cold readiness with the initial lease before applying a zero idle timeout", async t => {
    const calls: string[] = []
    const create = t.mock.method(Sandbox, "create", async (_opts: Parameters<typeof Sandbox.create>[0]) => {
      calls.push("create")
      return {
        id: "cold-sandbox",
        getEndpoint: async () => ({ endpoint: "http://127.0.0.1:8788", headers: {} }),
        close: async () => {},
      } as unknown as Sandbox
    })
    t.mock.method(globalThis, "fetch", async () => {
      calls.push("ready")
      return new Response("ok")
    })
    const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async (_id: string, _seconds: number) => {
      calls.push("renew")
    })
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "300",
      MOYAI_BLUEPRINT_IDLE_TIMEOUTS: JSON.stringify({ "portable-default": 0 }),
    }))
    t.after(() => provider.close())

    await provider.allocate("session", DEFAULT_BLUEPRINTS[0])
    assert.equal(create.mock.calls[0]?.arguments[0].timeoutSeconds, 480)
    assert.deepEqual(renew.mock.calls[0]?.arguments, ["cold-sandbox", 180])
    assert.deepEqual(calls, ["create", "ready", "renew"])
  })

  it("keeps a ready cold sandbox when shortening its startup lease fails", async t => {
    const close = t.mock.fn(async () => {})
    const create = t.mock.method(Sandbox, "create", async (_opts: Parameters<typeof Sandbox.create>[0]) => ({
      id: "cold-sandbox",
      getEndpoint: async () => ({ endpoint: "http://127.0.0.1:8788", headers: {} }),
      close,
    }) as unknown as Sandbox)
    t.mock.method(globalThis, "fetch", async () => new Response("ok"))
    const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {
      throw new Error("Lease service unavailable")
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    const warn = t.mock.method(console, "warn", () => {})
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_BLUEPRINT_IDLE_TIMEOUTS: JSON.stringify({ "portable-default": 0 }),
    }))
    t.after(() => provider.close())

    const allocation = await provider.allocate("session", DEFAULT_BLUEPRINTS[0])
    assert.equal(allocation.sandboxId, "cold-sandbox")
    assert.equal(create.mock.calls[0]?.arguments[0].timeoutSeconds, 360)
    assert.equal(renew.mock.callCount(), 1)
    assert.equal(kill.mock.callCount(), 0)
    assert.equal(close.mock.callCount(), 1)
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not shorten the startup lease/)
  })
})

it("cancels the OpenSandbox checkpoint lease renewal request", { timeout: 5000 }, async t => {
  let received!: () => void
  const requested = new Promise<void>(resolve => { received = resolve })
  let disconnected!: () => void
  const closed = new Promise<void>(resolve => { disconnected = resolve })
  const api = createServer((req, res) => {
    assert.match(req.url ?? "", /\/sandboxes\/sandbox-1\/renew-expiration$/)
    res.once("close", disconnected)
    received()
  })
  api.listen(0, "127.0.0.1")
  await once(api, "listening")
  t.after(() => { api.close(); api.closeAllConnections() })
  const address = api.address()
  assert.ok(address && typeof address !== "string")
  const provider = new OpenSandboxProvider(testConfig({ OPENSANDBOX_DOMAIN: `127.0.0.1:${address.port}` }))
  t.after(() => provider.close())

  const abort = new AbortController()
  const renewal = assert.rejects(provider.renew("sandbox-1", 450, abort.signal))
  await requested
  abort.abort()
  await renewal
  await closed
})

it("provisions relay and S3 origins when binding a static runner", async t => {
  const { privateKey, publicKey } = runnerBindKeys()
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-bind-test-"))
  const runner = createRunnerApp({ workspaceDir, bindPublicKey: publicKey, computer: false })
  const uploads: string[] = []
  const storage = createServer(async (req, res) => {
    if (req.method === "PUT") uploads.push(req.url!)
    for await (const _chunk of req) { /* drain the checkpoint body */ }
    res.end()
  })
  storage.listen(0, "127.0.0.1")
  await once(storage, "listening")
  t.after(() => new Promise<void>(resolve => storage.close(() => resolve())))
  const storageAddress = storage.address() as { port: number }
  const storageOrigin = `http://127.0.0.1:${storageAddress.port}`
  t.after(async () => {
    await runner.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  const url = await runner.listen({ host: "127.0.0.1", port: 0 })
  const provider = createSandboxProvider(testConfig({
    MOYAI_SANDBOX_ENDPOINTS: url, MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
    MOYAI_INTERNAL_URL: "https://relay.example.test", MOYAI_S3_BUCKET: "moyai-checkpoints",
    MOYAI_S3_ENDPOINT: storageOrigin + "/checkpoints",
  }))
  t.after(() => provider.close())
  const sandbox = await provider.allocate("session", DEFAULT_BLUEPRINTS[0])
  assert.equal((await provider.checkActivity(sandbox.endpoint)).sessionId, "session")
  const checkpoint = (uploadUrl: string) => runner.inject({
    method: "POST", url: "/checkpoint", payload: { sessionId: "session", writerEpoch: 1, uploadUrl },
  })
  assert.equal((await checkpoint(storageOrigin + "/checkpoints/archive")).statusCode, 200)
  assert.match((await checkpoint(url + "/unrelated")).body, /Checkpoint origin is not allowed/)
  assert.deepEqual(uploads, ["/checkpoints/archive"])
  await provider.release(sandbox.sandboxId, sandbox.endpoint, "session")
  assert.equal((await provider.checkActivity(sandbox.endpoint)).sessionId, null)
})

describe("OpenSandbox rollout recovery", () => {
  it("rejects a failed sandbox before resolving its stale runner endpoint", async t => {
    const requests: string[] = []
    const controlPlane = createServer((req, res) => {
      requests.push(req.url!)
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(req.url === "/v1/sandboxes/failed-sandbox" ? {
        id: "failed-sandbox", entrypoint: [], status: { state: "Failed", reason: "OOMKilled" },
        createdAt: new Date().toISOString(),
      } : { endpoint: "127.0.0.1:8788", origin: "template" }))
    })
    controlPlane.listen(0, "127.0.0.1")
    await once(controlPlane, "listening")
    t.after(() => new Promise<void>(resolve => controlPlane.close(() => resolve())))
    const address = controlPlane.address() as { port: number }
    const provider = new OpenSandboxProvider(testConfig({ OPENSANDBOX_DOMAIN: `127.0.0.1:${address.port}` }))
    t.after(() => provider.close())

    await assert.rejects(provider.connect("failed-sandbox"), /failed/i)
    assert.deepEqual(requests, ["/v1/sandboxes/failed-sandbox"])
  })

  for (const failure of ["refused", "reset", "reset-without-match", "unavailable", "unavailable-without-match", "invalid"] as const) {
    it(`handles ${failure} on create without posting twice`, { timeout: 8000 }, async t => {
      const withoutMatch = failure === "unavailable-without-match" || failure === "reset-without-match"
      const exporter = new InMemorySpanExporter()
      if (failure === "reset" || failure === "reset-without-match") {
        const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
        tracer.register()
        t.after(async () => {
          trace.disable()
          context.disable()
          await tracer.shutdown()
        })
      }
      let sandbox: Record<string, unknown> | undefined
      let creates = 0
      let lists = 0
      let endpointFailures = 0
      let host: string
      const server = createServer(async (req, res) => {
        const url = new URL(req.url!, `http://${host}`)
        function json(status: number, body: unknown) {
          res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
        }
        if (req.method === "POST" && url.pathname === "/v1/sandboxes") {
          creates++
          if (failure === "invalid") return json(400, { code: "INVALID_PARAMETER", message: "invalid sandbox" })
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const body = JSON.parse(Buffer.concat(chunks).toString())
          sandbox = {
            id: "sandbox-created", metadata: body.metadata, entrypoint: body.entrypoint,
            createdAt: new Date().toISOString(), expiresAt: null, status: { state: "Running" },
          }
          if (failure === "reset" || failure === "reset-without-match") return req.socket.destroy()
          if (failure === "unavailable" || failure === "unavailable-without-match") {
            return json(503, { code: "UNAVAILABLE" })
          }
          return json(202, sandbox)
        }
        if (req.method === "GET" && url.pathname === "/v1/sandboxes") {
          lists++
          assert.equal(new URLSearchParams(url.searchParams.get("metadata")!).get("moyai.create-id"),
            (sandbox?.metadata as Record<string, string>)["moyai.create-id"])
          return json(200, { items: withoutMatch ? [] : [sandbox] })
        }
        if (url.pathname.startsWith("/v1/sandboxes/sandbox-created/endpoints/")) {
          if (!endpointFailures++) return json(502, { code: "BAD_GATEWAY" })
          return json(200, { endpoint: host })
        }
        if (url.pathname === "/health") return res.writeHead(200).end()
        res.writeHead(404).end()
      })
      t.after(() => { server.closeAllConnections(); server.close() })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const address = server.address()
      assert.ok(address && typeof address === "object")
      host = `127.0.0.1:${address.port}`
      let refused = 0
      if (failure === "refused") {
        server.close()
        await once(server, "close")
        const fetch = globalThis.fetch
        t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
          try {
            return await fetch(...args)
          } catch (error) {
            assert.equal((error as Error).cause && ((error as Error).cause as NodeJS.ErrnoException).code,
              "ECONNREFUSED")
            refused++
            server.listen(address.port, "127.0.0.1")
            await once(server, "listening")
            throw error
          }
        })
      }
      const provider = new OpenSandboxProvider(testConfig({
        OPENSANDBOX_DOMAIN: host,
        OPENSANDBOX_PROTOCOL: "http",
        MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
        MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: withoutMatch ? "1" : "5",
      }))
      t.after(() => provider.close())
      const started = performance.now()
      const allocation = provider.allocate("session", DEFAULT_BLUEPRINTS[0])
      if (failure === "invalid") {
        await assert.rejects(allocation, /invalid sandbox/)
      } else if (withoutMatch) {
        await assert.rejects(allocation, { name: "TimeoutError" })
        const elapsed = performance.now() - started
        assert.ok(elapsed < 2500, `1s deadline took ${elapsed}ms`)
        assert.ok(lists > 1, "expected repeated reconciliation lookups before the deadline")
      } else {
        assert.equal((await allocation).sandboxId, "sandbox-created")
        assert.ok(endpointFailures > 1)
      }
      assert.equal(creates, 1)
      if (!withoutMatch) {
        assert.equal(lists, Number(failure === "reset" || failure === "unavailable"))
      }
      assert.equal(refused, Number(failure === "refused"))
      if (failure === "reset" || failure === "reset-without-match") {
        const span = exporter.getFinishedSpans().find(span => span.name === "moyai.sandbox.control_plane_create")
        assert.ok(span)
        assert.equal(span.attributes["moyai.sandbox.transport_error_code"],
          withoutMatch ? "UND_ERR_SOCKET" : undefined)
      }
    })
  }
})

describe("OpenSandbox warm capacity", () => {
  it("does not publish or hand out a runner until ACP prewarm reports a prepared session", async t => {
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "1",
      MOYAI_AUTH_MODE: "accounts",
    }), undefined, slots)
    const sandbox = {
      id: "warm", close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    } as unknown as Sandbox
    t.mock.method(Sandbox, "create", async () => sandbox)
    const connect = t.mock.method(Sandbox, "connect", async () => sandbox)
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    let releasePrewarm!: () => void
    const pending = new Promise<void>(resolve => { releasePrewarm = resolve })
    let started!: () => void
    const called = new Promise<void>(resolve => { started = resolve })
    t.after(async () => { releasePrewarm(); await provider.close() })
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (!url.endsWith("/acp/prewarm")) return new Response(null, { status: 200 })
      started()
      await pending
      return Response.json({ prewarmed: false })
    })
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await called
    const claimSignal = new AbortController()
    const claim = provider.allocate("waiting-for-prewarm", DEFAULT_BLUEPRINTS[0], claimSignal.signal)
    const aborted = assert.rejects(claim, { name: "AbortError" })
    assert.equal((await provider.status()).warmAvailable, 0)
    releasePrewarm()
    const deadline = Date.now() + 500
    while (!(await provider.status()).warmRefillError && !(await provider.status()).warmAvailable && Date.now() < deadline) await delay(5)
    claimSignal.abort()
    await aborted
    assert.equal((await provider.status()).warmAvailable, 0)
    assert.equal(connect.mock.callCount(), 0)
  })

  it("fills a 17-runner reserve and waits for refill rather than cold-creating on overflow", async t => {
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
    }))
    const blueprint = DEFAULT_BLUEPRINTS[0]
    let yieldCreate!: () => void
    const allowRefill = new Promise<void>(resolve => { yieldCreate = resolve })
    t.after(async () => { yieldCreate(); await provider.close() })
    const sandbox = (id: string) => ({
      id, close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox
    let created = 0
    t.mock.method(Sandbox, "create", async () => {
      const id = ++created
      if (id > 17) await allowRefill
      return sandbox(`warm-${id}`)
    })
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))
    provider.warmup(blueprint)
    assert.equal((await provider.status()).warmAvailable, 0)
    const stop = Date.now() + 1000
    while ((await provider.status()).warmAvailable < 17 && Date.now() < stop) await delay(5)
    assert.equal((await provider.status()).warmAvailable, 17)
    const results = await Promise.all(Array.from({ length: 17 }, (_, i) => provider.allocate(`session-${i}`, blueprint)))
    assert.equal(new Set(results.map(result => result.sandboxId)).size, 17)
    assert.ok(results.every(result => result.fromWarmPool))
    assert.equal((await provider.status()).warmAvailable, 0)
    const cancellation = new AbortController()
    const cancelled = provider.allocate("cancelled", blueprint, cancellation.signal)
    cancellation.abort(new Error("cancelled overflow"))
    await assert.rejects(cancelled, { name: "AbortError", cause: cancellation.signal.reason })
    const overflow = provider.allocate("overflow", blueprint)
    assert.equal(await Promise.race([overflow.then(() => "claimed"), delay(25, "queued")]), "queued")
    yieldCreate()
    assert.equal((await overflow).fromWarmPool, true)
  })

  it("handles a failed warmup spec without an unhandled generation rejection", async t => {
    const config = testConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", MOYAI_OPENSANDBOX_READY_RESERVE: "17" })
    const provider = new OpenSandboxProvider({ ...config, internalUrl: "invalid URL" })
    t.after(() => provider.close())
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await delay(0)
    assert.equal((await provider.status()).warmRefillError, "prepare_failed")
    assert.equal(await provider.controllerReady(), false)
  })

  it("waits for the current reserve generation after a failed first refill and after a settings change", async t => {
    const blueprint = DEFAULT_BLUEPRINTS[0]
    let imageRef = "registry.example.test/runner:first"
    let reads = 0
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "5",
    }), undefined, undefined, undefined, async () => {
      if (++reads === 1) throw new Error("settings unavailable")
      return { pools: [], blueprintOverrides: { [blueprint.id]: { imageRef } } }
    })
    t.after(() => provider.close())
    const sandbox = (id: string) => ({
      id, close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox
    const create = t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) =>
      sandbox(`${options.image}-${create.mock.callCount()}`))
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))
    provider.warmup(blueprint)
    await assert.rejects(
      provider.allocate("queued", blueprint, undefined, { queueOnOverflow: true }),
      (error: unknown) => error instanceof WarmPoolExhausted && error.reason === "configuration_changed",
    )
    assert.equal(create.mock.callCount(), 0)
    const recovered = await provider.allocate("recovered", blueprint)
    assert.equal(recovered.fromWarmPool, true)
    assert.ok(recovered.sandboxId.startsWith(imageRef))

    imageRef = "registry.example.test/runner:second"
    const changed = await provider.allocate("changed", blueprint)
    assert.equal(changed.fromWarmPool, true)
    assert.ok(changed.sandboxId.startsWith(imageRef))
    assert.ok(create.mock.calls.every(({ arguments: [options] }) => options.timeoutSeconds === blueprint.idleTimeoutSeconds))
  })

  it("bounds a reserve allocation when a compatible generation cannot be refilled", async t => {
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "1",
    }))
    t.after(() => provider.close())
    const create = t.mock.method(Sandbox, "create", async (_options: Parameters<typeof Sandbox.create>[0]) => {
      throw new SandboxApiException({ statusCode: 403, message: "exceeded quota" })
    })
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await assert.rejects(provider.allocate("reserve-timeout", DEFAULT_BLUEPRINTS[0]), { name: "AbortError" })
    assert.ok(create.mock.callCount() > 0)
    assert.ok(create.mock.calls.every(({ arguments: [options] }) => options.timeoutSeconds === DEFAULT_BLUEPRINTS[0].idleTimeoutSeconds))
  })

  it("claims a compatible warm runner before the reserve fills without durable queueing", async t => {
    const blueprint = DEFAULT_BLUEPRINTS[0]
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "1",
    }))
    let resumeRefill!: () => void
    const refillBlocked = new Promise<void>(resolve => { resumeRefill = resolve })
    t.after(async () => { resumeRefill(); await provider.close() })
    const sandbox = {
      id: "first-warm", close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    } as unknown as Sandbox
    let created = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      assert.equal(options.timeoutSeconds, blueprint.idleTimeoutSeconds)
      if (++created > 1) await refillBlocked
      return sandbox
    })
    t.mock.method(Sandbox, "connect", async () => sandbox)
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))

    provider.warmup(blueprint)
    const stop = Date.now() + 1000
    while ((await provider.status()).warmAvailable < 1 && Date.now() < stop) await delay(5)
    assert.equal((await provider.status()).warmAvailable, 1)
    const allocated = await provider.allocate("session-before-full-reserve", blueprint, undefined, { queueOnOverflow: false })
    assert.equal(allocated.sandboxId, sandbox.id)
    assert.equal(allocated.fromWarmPool, true)
  })

  it("reports quota rejection while keeping the new generation unready", async t => {
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
    }))
    t.after(() => provider.close())
    t.mock.method(Sandbox, "create", async () => {
      throw new SandboxApiException({ statusCode: 403, message: "exceeded quota: devin" })
    })
    // The refill reports the rejection only after it has looked for a sandbox
    // the failed create may have left behind. Answer that lookup here so the
    // test does not wait on a DNS query for the control plane host.
    const lookup = t.mock.method(SandboxManager.prototype, "listSandboxInfos", async () => ({ items: [] }))
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    const stop = Date.now() + 1000
    while (!(await provider.status()).warmRefillError && Date.now() < stop) await delay(5)
    assert.equal((await provider.status()).warmRefillError, "quota_rejected")
    assert.equal((await provider.status()).warmAvailable, 0)
    assert.ok(lookup.mock.callCount() > 0)
  })

  it("reports the runner health deadline as a readiness timeout", async t => {
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "1",
    }))
    t.after(() => provider.close())
    t.mock.method(Sandbox, "create", async () => ({
      id: "unhealthy", close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox)
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }))
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    const stop = Date.now() + 2500
    while (!(await provider.status()).warmRefillError && Date.now() < stop) await delay(10)
    assert.equal((await provider.status()).warmRefillError, "readiness_timeout")
  })

  for (const cleanup of ["deleted", "already gone", "delete unavailable", "lost response", "not yet visible"] as const) {
    it(`reconciles a warm create that times out: ${cleanup}`, { timeout: 8000 }, async t => {
      t.mock.timers.enable({ apis: ["Date", "setInterval"] })
      t.mock.method(console, "warn", () => {})
      let creates = 0
      let deletes = 0
      let lookups = 0
      let firstSandbox: { id: string; metadata: Record<string, string> } | undefined
      const server = createServer(async (req, res) => {
        const url = new URL(req.url!, `http://${host}`)
        function json(status: number, body: unknown) {
          res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
        }
        if (req.method === "POST" && url.pathname === "/v1/sandboxes") {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const { metadata, entrypoint } = JSON.parse(Buffer.concat(chunks).toString())
          const sandbox = { id: `warm-${++creates}`, metadata, entrypoint, createdAt: new Date().toISOString(), status: { state: "Running" } }
          if (creates === 1) {
            if (cleanup !== "not yet visible") firstSandbox = sandbox
            if (cleanup === "lost response" || cleanup === "not yet visible") return
          }
          return json(202, sandbox)
        }
        if (req.method === "GET" && url.pathname === "/v1/sandboxes") {
          lookups++
          const createId = new URLSearchParams(url.searchParams.get("metadata")!).get("moyai.create-id")
          return json(200, { items: firstSandbox && createId === firstSandbox.metadata["moyai.create-id"] ? [firstSandbox] : [] })
        }
        if (req.method === "DELETE" && url.pathname === "/v1/sandboxes/warm-1") {
          deletes++
          if (cleanup === "already gone") {
            firstSandbox = undefined
            return json(404, { code: "NOT_FOUND" })
          }
          if (cleanup === "delete unavailable" || (deletes === 1 && cleanup === "deleted")) {
            return json(503, { code: "UNAVAILABLE" })
          }
          firstSandbox = undefined
          return res.writeHead(204).end()
        }
        if (url.pathname.startsWith("/v1/sandboxes/warm-1/endpoints/")) return
        if (url.pathname.startsWith("/v1/sandboxes/warm-2/endpoints/")) return json(200, { endpoint: host })
        if (url.pathname === "/health") return res.writeHead(200).end()
        if (req.method === "DELETE") return res.writeHead(204).end()
        res.writeHead(404).end()
      })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const address = server.address()
      assert.ok(address && typeof address !== "string")
      const host = `127.0.0.1:${address.port}`
      const slots = new LocalWarmSlots()
      const provider = new OpenSandboxProvider({
        ...testConfig({
          OPENSANDBOX_DOMAIN: host,
          OPENSANDBOX_PROTOCOL: "http",
          MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "1",
        }),
        openSandboxReadyReserve: 1,
      }, undefined, slots)
      t.after(async () => {
        await provider.close()
        server.closeAllConnections()
        server.close()
      })

      provider.warmup(DEFAULT_BLUEPRINTS[0])
      const stop = performance.now() + 3000
      while (!(await provider.status()).warmRefillError && performance.now() < stop) await delay(5)
      assert.equal((await provider.status()).warmRefillError, "readiness_timeout")
      t.mock.timers.tick(2000)
      if (cleanup === "delete unavailable" || cleanup === "not yet visible") {
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(creates, 1)
        assert.equal(await slots.reserve(1, 1000), undefined)
      } else {
        while (!(await provider.status()).warmAvailable && performance.now() < stop) await delay(5)
        assert.equal((await provider.status()).warmAvailable, 1, "refills before the failed reservation expires")
        assert.equal(creates, 2)
        assert.equal(firstSandbox, undefined)
      }
      if (cleanup === "lost response" || cleanup === "not yet visible") assert.equal(lookups, 1)
    })
  }

  it("clears the refill error when another replica has filled the generation reserve", async t => {
    const slots = new LocalWarmSlots()
    const unscopedSlots = new class extends LocalWarmSlots {
      override forGeneration() { return slots }
    }()
    const reserve = 17
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: String(reserve),
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "1",
    }), undefined, unscopedSlots)
    t.after(() => provider.close())
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    const reserveSlot = LocalWarmSlots.prototype.reserve.bind(slots)
    let publish!: () => Promise<void>
    t.mock.method(slots, "reserve", async (size: number, holdMs: number, compatibility: string) => {
      publish = async () => {
        for (let i = 0; i < size; i++) {
          const entry = { ...(await reserveSlot(size, holdMs, compatibility))!, sandboxId: `ready-${i}` }
          assert.equal(await slots.record(entry), true)
          assert.equal(await slots.publish(entry, 5000), true)
        }
      }
      if (await slots.count(size, compatibility) < size) throw new Error("slot store unavailable")
    })
    const create = t.mock.method(Sandbox, "create", async () => assert.fail("unexpected sandbox create"))
    provider.warmup(DEFAULT_BLUEPRINTS[0])
    const stop = Date.now() + 3500
    while (!(await provider.status()).warmRefillError && Date.now() < stop) await delay(10)
    assert.equal((await provider.status()).warmRefillError, "prepare_failed")
    await publish()
    assert.equal((await provider.status()).warmAvailable, reserve)
    assert.equal(await unscopedSlots.count(reserve), 0)
    while ((await provider.status()).warmRefillError && Date.now() < stop) await delay(10)
    assert.equal((await provider.status()).warmRefillError, undefined)
    assert.equal(create.mock.callCount(), 0)
  })

  it("defaults to two, permits disabling, and allows larger capacities via RuntimeSettings", async () => {
    assert.equal(loadConfig({}).openSandboxWarmPoolMin, 2)
    assert.equal(loadConfig({}).openSandboxWarmPoolMax, 10)
    const settings = new RuntimeSettings(loadConfig({}), new MemoryStore())
    const disabled = await settings.save({ openSandboxWarmPoolMin: 0, openSandboxWarmPoolMax: 0 })
    assert.equal(disabled.openSandboxWarmPoolMin, 0)
    assert.equal(disabled.openSandboxWarmPoolMax, 0)
    const large = await settings.save({
      openSandboxWarmPoolMin: 20, openSandboxWarmPoolMax: 20, openSandboxWarmPoolMaxConcurrentCreates: 16,
    })
    assert.equal(large.openSandboxWarmPoolMin, 20)
    assert.equal(large.openSandboxWarmPoolMax, 20)
    assert.equal(large.openSandboxWarmPoolMaxConcurrentCreates, 16)
    await assert.rejects(() => settings.save({ openSandboxWarmPoolMin: -1 }))
    await assert.rejects(() => settings.save({ openSandboxWarmPoolMin: 4, openSandboxWarmPoolMax: 3 }))
    await assert.rejects(() => settings.save({ openSandboxWarmPoolMaxConcurrentCreates: 0 }))
  })

  it("refills after taking an idle sandbox and releases only idle sandboxes on close", async t => {
    const config = testConfig({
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
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    const renew = t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    const fetch = t.mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith("/activity") ? Response.json(idleActivity)
        : url.endsWith("/acp/prewarm") ? Response.json({ prewarmed: true }) : new Response(null, { status: 200 }))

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
    assert.equal(first.leaseRenewed, true)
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
    const config = testConfig({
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
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) return sandbox(`cold-${++coldCreates}`)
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
    const config = testConfig({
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
    const config = testConfig({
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
    const blueprint = DEFAULT_BLUEPRINTS[0]
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      const id = options.timeoutSeconds === blueprint.idleTimeoutSeconds ? `warm-${++warmCreates}` : "cold"
      if (id === "warm-1") await waitForReady
      return { id, close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }) } as unknown as Sandbox
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))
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

    const provider = new OpenSandboxProvider(testConfig({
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

  it("refills free slots while retrying a failed idle sandbox retirement", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const slots = new LocalWarmSlots()
    const freeSlot = (await slots.reserve(2, 120_000))!
    const expired = { ...(await slots.reserve(2, 120_000))!, sandboxId: "expired" }
    await slots.record(expired)
    await slots.publish(expired, 1000)
    await slots.free(freeSlot)
    t.mock.timers.tick(1000)

    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "2",
    }), undefined, slots)
    t.after(() => provider.close())
    let killFails = true
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async (id: string) => {
      if (id === expired.sandboxId && killFails) throw new Error("kill failed")
    })
    const warn = t.mock.method(console, "warn", () => {})
    let created = 0
    t.mock.method(Sandbox, "create", async () => ({
      id: `warm-${++created}`, close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox)
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))

    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal(kill.mock.calls[0]?.arguments[0], expired.sandboxId)
    assert.equal((await provider.status()).warmAvailable, 1)
    assert.ok(warn.mock.callCount() > 0)
    assert.equal(await slots.reserve(2, 120_000), undefined)

    killFails = false
    t.mock.timers.tick(1000)
    await flush()
    assert.equal((await provider.status()).warmAvailable, 2)
  })

  for (const failure of ["connect", "probe", "renew", "all"] as const) {
    it(`retries warm attachments after ${failure} failure within the claim limit`, async t => {
      const provider = new OpenSandboxProvider(testConfig({
        OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
        MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "4",
      }))
      t.after(() => provider.close())
      const sandbox = (id: string) => ({
        id, close: async () => {},
        getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
      }) as unknown as Sandbox
      let created = 0
      t.mock.method(Sandbox, "create", async () => sandbox(`warm-${++created}`))
      const connect = t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => {
        if (failure === "all" || (failure === "connect" && sandboxId === "warm-1")) throw new Error("connect failed")
        return sandbox(sandboxId)
      })
      t.mock.method(SandboxManager.prototype, "getSandboxInfo",
        async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
      let allocating = false
      t.mock.method(globalThis, "fetch", async (url: string) =>
        url.endsWith("/activity") ? Response.json(idleActivity) : new Response(null, {
          status: failure === "probe" && allocating && url === "http://warm-1.test/health" ? 503 : 200,
        }))
      t.mock.method(SandboxManager.prototype, "renewSandbox", async (id: string) => {
        if (failure === "renew" && id === "warm-1") throw new Error("renew failed")
      })
      const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
      const blueprint = DEFAULT_BLUEPRINTS[0]

      provider.warmup(blueprint)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal((await provider.status()).warmAvailable, 4)
      allocating = true
      const result = await provider.allocate("session", blueprint)
      const failed = failure === "all" ? ["warm-1", "warm-2", "warm-3"] : ["warm-1"]
      assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), failed)
      assert.deepEqual(connect.mock.calls.map(call => call.arguments[0].sandboxId),
        failure === "all" ? failed : ["warm-1", "warm-2"])
      assert.equal(result.fromWarmPool, failure !== "all")
      if (failure !== "all") assert.equal(result.sandboxId, "warm-2")
    })
  }

  for (const hang of ["connect", "health", "activity", "renew"] as const) {
    it(`falls back to a cold create when a warm ${hang} stalls past the shared attach deadline`, async t => {
      const provider = new OpenSandboxProvider(testConfig({
        OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
        MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "3",
        MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "1",
      }))
      t.after(() => provider.close())
      const sandbox = (id: string) => ({
        id, close: async () => {},
        getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
      }) as unknown as Sandbox
      const stall = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => {
        const abort = () => reject(signal?.reason ?? new Error("stalled"))
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort, { once: true })
      })
      let warmCreates = 0
      const blueprint = DEFAULT_BLUEPRINTS[0]
      t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) =>
        sandbox(options.timeoutSeconds === blueprint.idleTimeoutSeconds ? `warm-${++warmCreates}` : "cold"))
      const connect = t.mock.method(Sandbox, "connect",
        ({ sandboxId, signal }: { sandboxId: string; signal?: AbortSignal }) =>
          hang === "connect" ? stall(signal) : Promise.resolve(sandbox(sandboxId)))
      t.mock.method(SandboxManager.prototype, "getSandboxInfo",
        async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
      let allocating = false
      t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
        allocating && url === `http://warm-1.test/${hang}`
          ? stall(init?.signal) : Promise.resolve(
            url.endsWith("/activity") ? Response.json(idleActivity) : new Response(null, { status: 200 })))
      t.mock.method(SandboxManager.prototype, "renewSandbox",
        () => hang === "renew" ? new Promise(() => {}) : Promise.resolve())
      const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})

      // AbortSignal.timeout timers are unref'ed and everything else is mocked,
      // so hold the event loop open while the attach deadline elapses.
      const keepAlive = setInterval(() => {}, 1000)
      t.after(() => clearInterval(keepAlive))

      provider.warmup(blueprint)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal((await provider.status()).warmAvailable, 3)
      allocating = true
      const started = performance.now()
      const result = await provider.allocate("session", blueprint)
      const elapsed = performance.now() - started
      assert.equal(result.fromWarmPool, false)
      assert.equal(result.sandboxId, "cold")
      assert.ok(elapsed < 2500, `shared 1s attach deadline took ${elapsed}ms`)
      assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ["warm-1"])
      if (hang === "connect") assert.equal(connect.mock.callCount(), 1)
    })
  }

  it("serves a warm hit without awaiting demand bookkeeping and refills once it lands", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "3",
    }), undefined, slots)
    let releaseDemand!: () => void
    const demandGate = new Promise<void>(resolve => { releaseDemand = resolve })
    t.after(async () => {
      releaseDemand()
      await provider.close()
    })
    const recordAllocation = slots.recordAllocation.bind(slots)
    t.mock.method(slots, "recordAllocation", async (limit: number) => {
      await demandGate
      return recordAllocation(limit)
    })
    const sandbox = (id: string) => ({
      id, close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://runner.test" }),
    }) as unknown as Sandbox
    let warmCreates = 0
    t.mock.method(Sandbox, "create", async () => sandbox(`warm-${++warmCreates}`))
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith("/activity") ? Response.json(idleActivity) : new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))

    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal((await provider.status()).warmAvailable, 1)

    const result = await provider.allocate("session", DEFAULT_BLUEPRINTS[0])
    assert.equal(result.fromWarmPool, true)
    await flush()
    assert.equal(warmCreates, 2)
    assert.equal((await provider.status()).warmAvailable, 1)

    releaseDemand()
    await flush()
    assert.equal(warmCreates, 3)
    assert.equal((await provider.status()).warmAvailable, 2)
  })

  it("preserves refill backoff while an ambiguous create holds the last reservation", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = testConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1" })
    const slots = new LocalWarmSlots()
    const provider = new OpenSandboxProvider(config, undefined, slots)
    t.after(() => provider.close())
    const reserve = slots.reserve.bind(slots)
    t.mock.method(slots, "reserve", (size: number, _holdMs: number, compatibility: string) =>
      reserve(size, 1500, compatibility))
    let attempts = 0
    t.mock.method(Sandbox, "create", async () => {
      if (++attempts <= 2) throw new Error("create outcome unknown")
      return { id: "warm", close: async () => {}, getEndpoint: async () => ({ endpoint: "http://runner.test" }) } as unknown as Sandbox
    })
    t.mock.method(console, "warn", () => {})
    t.mock.method(SandboxManager.prototype, "listSandboxInfos", async () => { throw new Error("control plane unavailable") })
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    const flush = () => new Promise(resolve => setImmediate(resolve))
    const tick = async () => {
      t.mock.timers.tick(1000)
      await flush()
    }

    provider.warmup(DEFAULT_BLUEPRINTS[0])
    await flush()
    assert.equal(attempts, 1)
    await tick()
    assert.equal(attempts, 1)
    await tick()
    assert.equal(attempts, 2)
    await tick()
    assert.equal(attempts, 2)
    await tick()
    assert.equal(attempts, 3)
    assert.equal((await provider.status()).warmAvailable, 1)
  })

  it("backs off failed refills and recovers without an allocation request", async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"] })
    const config = testConfig({ OPENSANDBOX_DOMAIN: "opensandbox.example.internal", MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1" })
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

describe("OpenSandbox durable overflow queue", () => {
  const blueprint = DEFAULT_BLUEPRINTS[0]
  const fakeWarmSandbox = (id: string) => ({
    id, close: async () => {},
    getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
  }) as unknown as Sandbox

  it("validates the overflow setting and defaults to queueing durable turns via RuntimeSettings", async () => {
    assert.equal(loadConfig({}).openSandboxWarmPoolOverflow, "queue")
    const settings = new RuntimeSettings(loadConfig({}), new MemoryStore())
    assert.equal((await settings.save({ openSandboxWarmPoolOverflow: "create" })).openSandboxWarmPoolOverflow, "create")
    assert.equal((await settings.save({ openSandboxWarmPoolOverflow: null })).openSandboxWarmPoolOverflow, "queue")
    await assert.rejects(() => settings.save({ openSandboxWarmPoolOverflow: "sometimes" as "queue" }))
  })

  it("parks a durable turn on overflow instead of waiting in process or creating, then retries onto a warm runner", async t => {
    const provider = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
    }))
    let yieldCreate!: () => void
    const allowRefill = new Promise<void>(resolve => { yieldCreate = resolve })
    t.after(async () => { yieldCreate(); await provider.close() })
    let created = 0
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) coldCreates++
      const id = ++created
      if (id > 17) await allowRefill
      return fakeWarmSandbox(`warm-${id}`)
    })
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => fakeWarmSandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))

    provider.warmup(blueprint)
    const stop = Date.now() + 2000
    while ((await provider.status()).warmAvailable < 17 && Date.now() < stop) await delay(5)
    assert.equal((await provider.status()).warmAvailable, 17)

    // A 17-session burst drains the whole reserve warm; refill is gated.
    const burst = await Promise.all(Array.from({ length: 17 }, (_, i) => provider.allocate(`session-${i}`, blueprint)))
    assert.equal(new Set(burst.map(result => result.sandboxId)).size, 17)
    assert.ok(burst.every(result => result.fromWarmPool))

    // A durable caller is parked promptly with the empty-pool miss instead of
    // holding the in-process wait, and nothing is created on its path.
    await assert.rejects(
      provider.allocate("session-overflow", blueprint, undefined, { queueOnOverflow: true }),
      (error: unknown) => error instanceof WarmPoolExhausted && error.reason === "empty")
    assert.equal(coldCreates, 0)
    assert.equal((await provider.status()).warmAvailable, 0)

    // Once the claimed slots refill, the durable retry lands on a warm runner.
    yieldCreate()
    const until = Date.now() + 2000
    while ((await provider.status()).warmAvailable < 1 && Date.now() < until) await delay(5)
    const retried = await provider.allocate("session-overflow", blueprint, undefined, { queueOnOverflow: true })
    assert.equal(retried.fromWarmPool, true)
    assert.equal(coldCreates, 0)
  })

  it("preserves the per-turn create fallback for disabled pools and the explicit create setting", async t => {
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => fakeWarmSandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }))
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) coldCreates++
      return fakeWarmSandbox(`sandbox-${coldCreates}`)
    })

    // An explicitly disabled pool always creates per turn, even for durable callers.
    const disabled = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
    }))
    t.after(() => disabled.close())
    const direct = await disabled.allocate("session-disabled", blueprint, undefined, { queueOnOverflow: true })
    assert.equal(direct.fromWarmPool, false)
    assert.equal(coldCreates, 1)

    // The explicit create setting restores the previous overflow fallback for
    // a legacy pool whose refill has not produced a ready sandbox yet.
    const createFallback = new OpenSandboxProvider(testConfig({
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_OVERFLOW: "create",
    }), undefined, new LocalWarmSlots())
    t.after(() => createFallback.close())
    createFallback.warmup(blueprint)
    const fallback = await createFallback.allocate("session-fallback", blueprint, undefined, { queueOnOverflow: true })
    assert.equal(fallback.fromWarmPool, false)
    assert.ok(coldCreates >= 2)
  })

  it("opens the worker gate when the pool controller is ready and stops waiting on shutdown", async () => {
    let verify!: (ready: boolean) => void
    const verified = new Promise<boolean>(resolve => { verify = resolve })
    const provider = { controllerReady: () => verified } as unknown as SandboxProvider
    const gate = new AbortController()
    const waited = waitForSandboxController(provider, gate.signal)
    verify(true)
    assert.equal(await waited, true)

    const aborting = new AbortController()
    let enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    let finishProbe!: (ready: boolean) => void
    const pending = new Promise<boolean>(resolve => { finishProbe = resolve })
    const blocked = {
      controllerReady: () => {
        enter()
        return pending
      },
    } as unknown as SandboxProvider
    const held = waitForSandboxController(blocked, aborting.signal)
    await entered
    aborting.abort()
    assert.equal(await held, false, "shutdown closes the gate even while the readiness probe is pending")
    finishProbe(true)

    assert.equal(await waitForSandboxController({} as SandboxProvider, new AbortController().signal), true,
      "providers without a ready gate are immediately ready")
  })
})

const rolloutDatabaseUrl = process.env.MOYAI_TEST_DATABASE_URL

function rolloutCleanup(t: TestContext, db: pg.Pool, store: PostgresStore, pool: string, release?: () => void) {
  const providers: OpenSandboxProvider[] = []
  t.after(async () => {
    try {
      release?.()
      for (const provider of providers.reverse()) await provider.close()
      await db.query("DELETE FROM sandbox_warm_slots WHERE pool LIKE $1", [`${pool}%`])
      await db.query("DELETE FROM sandbox_warm_generations WHERE pool LIKE $1", [`${pool}%`])
      await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
      await db.query("DELETE FROM sandbox_warm_demand WHERE pool = $1", [pool])
    } finally {
      await store.close()
    }
  })
  return providers
}

it("overlaps warm generations while the new reserve fills, queueing turns that arrive early",
  { skip: !rolloutDatabaseUrl, timeout: 30000 }, async t => {
    const db = new pg.Pool({ connectionString: rolloutDatabaseUrl, max: 4 })
    const store = new PostgresStore(db)
    const pool = `rollout-${randomUUID()}`
    const blueprint = DEFAULT_BLUEPRINTS[0]
    let releaseNext!: () => void
    let markNextStarted!: () => void
    const nextReleased = new Promise<void>(resolve => { releaseNext = resolve })
    const nextStarted = new Promise<void>(resolve => { markNextStarted = resolve })
    const providers = rolloutCleanup(t, db, store, pool, releaseNext)
    await store.init()
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) coldCreates++
      const generation = options.image === "registry.example.test/moyai:next" ? "next" : "previous"
      const id = `${generation}-${randomUUID().slice(0, 8)}`
      if (generation === "next") {
        markNextStarted()
        await nextReleased
      }
      return {
        id, close: async () => {},
        getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
      } as unknown as Sandbox
    })
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => ({
      id: sandboxId, close: async () => {},
      getEndpoint: async () => ({ endpoint: `http://${sandboxId}.test` }),
    }) as unknown as Sandbox)
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))
    const environment = {
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_READY_RESERVE: "17",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "10",
    }
    const previous = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:previous" }), undefined, store.warmSlots(pool))
    const next = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:next" }), undefined, store.warmSlots(pool))
    providers.push(previous, next)
    const settle = async (provider: OpenSandboxProvider, expected: number) => {
      const until = Date.now() + 15_000
      while ((await provider.status()).warmAvailable !== expected && Date.now() < until) await delay(10)
      assert.equal((await provider.status()).warmAvailable, expected)
    }

    // The previous generation fills its whole 17-slot reserve.
    previous.warmup(blueprint)
    await settle(previous, 17)

    // The new generation prewarms independently.
    next.warmup(blueprint)
    await nextStarted
    assert.equal((await next.status()).warmAvailable, 0)
    assert.equal((await previous.status()).warmAvailable, 17, "the serving generation keeps its ready reserve")

    // A durable turn reaching the new generation queues with an empty-pool
    // miss instead of claiming the previous generation's slots or creating.
    await assert.rejects(next.allocate("session-early", blueprint, undefined, { queueOnOverflow: true }),
      (error: unknown) => error instanceof WarmPoolExhausted && error.reason === "empty")
    assert.equal(coldCreates, 0)

    // Old leases stay undisturbed while the new generation fills.
    const served = await previous.allocate("session-serving", blueprint, undefined, { queueOnOverflow: true })
    assert.equal(served.fromWarmPool, true)
    assert.match(served.sandboxId, /^previous-/)

    releaseNext()
    await settle(next, 17)
    await settle(previous, 17)
    assert.equal(coldCreates, 0, "the overlapping rollout never created a sandbox on an allocation path")
    assert.ok(kill.mock.calls.every(call => !String(call.arguments[0]).startsWith("previous-")),
      "warming the next generation never retires the serving generation's sandboxes")
  })

it("isolates a legacy pool's holds per generation so a rollout prewarms without freeing the previous reserve",
  { skip: !rolloutDatabaseUrl }, async t => {
    const db = new pg.Pool({ connectionString: rolloutDatabaseUrl, max: 4 })
    const store = new PostgresStore(db)
    const pool = `legacy-${randomUUID()}`
    const blueprint = DEFAULT_BLUEPRINTS[0]
    const providers = rolloutCleanup(t, db, store, pool)
    await store.init()
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) coldCreates++
      const generation = options.image === "registry.example.test/moyai:next" ? "next" : "previous"
      const id = `${generation}-${randomUUID().slice(0, 8)}`
      return {
        id, close: async () => {},
        getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
      } as unknown as Sandbox
    })
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => ({
      id: sandboxId, close: async () => {},
      getEndpoint: async () => ({ endpoint: `http://${sandboxId}.test` }),
    }) as unknown as Sandbox)
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/activity")
      ? Response.json({ canStartTurn: true })
      : new Response(null, { status: 200 }))
    const environment = {
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "1",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "1",
    }
    const previous = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:previous" }), undefined, store.warmSlots(pool))
    const next = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:next" }), undefined, store.warmSlots(pool))
    providers.push(previous, next)
    const settle = async (provider: OpenSandboxProvider, expected: number) => {
      const until = Date.now() + 10_000
      while ((await provider.status()).warmAvailable !== expected && Date.now() < until) await delay(10)
      assert.equal((await provider.status()).warmAvailable, expected)
    }

    // Without a ready reserve configured, the next generation still prewarms
    // its own slot space while the previous generation's hold stays ready.
    previous.warmup(blueprint)
    await settle(previous, 1)
    next.warmup(blueprint)
    await settle(next, 1)
    assert.equal((await previous.status()).warmAvailable, 1, "the serving generation keeps its ready reserve")

    const served = await previous.allocate("session-serving", blueprint)
    assert.equal(served.fromWarmPool, true)
    assert.match(served.sandboxId, /^previous-/)
    await settle(previous, 1)
    await settle(next, 1)
    assert.equal(coldCreates, 0, "the legacy rollout never created a sandbox on an allocation path")
    assert.ok(kill.mock.calls.every(call => !String(call.arguments[0]).startsWith("previous-")),
      "warming the next generation never retires the serving generation's sandboxes")
  })

it("warms the next immutable generation's full minimum while the previous one serves every slot",
  { skip: !rolloutDatabaseUrl }, async t => {
    const db = new pg.Pool({ connectionString: rolloutDatabaseUrl, max: 4 })
    const store = new PostgresStore(db)
    const pool = `rollout-${randomUUID()}`
    const providers = rolloutCleanup(t, db, store, pool)
    await store.init()
    const blueprint = DEFAULT_BLUEPRINTS[0]
    let coldCreates = 0
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
      if (options.timeoutSeconds !== blueprint.idleTimeoutSeconds) coldCreates++
      const generation = options.image === "registry.example.test/moyai:next" ? "next" : "previous"
      return fakeRolloutSandbox(`${generation}-${randomUUID().slice(0, 8)}`)
    })
    t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => fakeRolloutSandbox(sandboxId))
    t.mock.method(SandboxManager.prototype, "getSandboxInfo",
      async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith("/activity") ? Response.json(idleActivity) : new Response(null, { status: 200 }))
    const environment = {
      OPENSANDBOX_DOMAIN: "opensandbox.example.internal",
      MOYAI_OPENSANDBOX_WARM_POOL_MIN: "2",
      MOYAI_OPENSANDBOX_WARM_POOL_MAX: "2",
    }
    const previous = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:previous" }), undefined, store.warmSlots(pool))
    const next = new OpenSandboxProvider(
      testConfig({ ...environment, MOYAI_SANDBOX_IMAGE: "registry.example.test/moyai:next" }), undefined, store.warmSlots(pool))
    providers.push(previous, next)
    const settle = async (provider: OpenSandboxProvider, expected: number) => {
      const until = Date.now() + 10_000
      while ((await provider.status()).warmAvailable !== expected && Date.now() < until) await delay(10)
      assert.equal((await provider.status()).warmAvailable, expected)
    }

    // The previous generation fills every slot of the configured minimum.
    previous.warmup(blueprint)
    await settle(previous, 2)

    // The next generation prewarms its whole minimum in the same pool without
    // claiming or evicting a single previous lease.
    next.warmup(blueprint)
    await settle(next, 2)
    assert.equal((await previous.status()).warmAvailable, 2, "the serving generation keeps its ready reserve")

    const served = await previous.allocate("session-serving", blueprint)
    assert.equal(served.fromWarmPool, true)
    assert.match(served.sandboxId, /^previous-/)
    await settle(previous, 2)
    await settle(next, 2)
    assert.equal(coldCreates, 0, "the overlapping rollout never created a sandbox on an allocation path")
    assert.ok(kill.mock.calls.every(call => !String(call.arguments[0]).startsWith("previous-")),
      "warming the next generation never retires the serving generation's sandboxes")
  })

function fakeRolloutSandbox(id: string) {
  return {
    id, close: async () => {},
    getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
  } as unknown as Sandbox
}

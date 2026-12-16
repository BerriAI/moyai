import { describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { Sandbox, SandboxPool, PooledSandboxCreateReason } from "@alibaba-group/opensandbox"
import { DEFAULT_BLUEPRINTS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { OpenSandboxProvider } from "./opensandbox.js"

describe("OpenSandbox ready timeout configuration", () => {
  it("defaults openSandboxReadyTimeoutSeconds to 180 and validates overrides", () => {
    assert.equal(loadConfig({}).openSandboxReadyTimeoutSeconds, 180)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "" }).openSandboxReadyTimeoutSeconds, 180)
    assert.equal(loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "240" }).openSandboxReadyTimeoutSeconds, 240)
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "0" }))
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "-5" }))
    assert.throws(() => loadConfig({ MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "abc" }))
  })

  it("propagates openSandboxReadyTimeoutSeconds to ConnectionConfig, SandboxPool, and Sandbox.create", async (t) => {
    let capturedPoolOptions: Parameters<typeof SandboxPool.create>[0] | undefined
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
    t.mock.method(SandboxPool, "create", (opts: Parameters<typeof SandboxPool.create>[0]) => {
      capturedPoolOptions = opts
      return {
        start: async () => {},
        acquire: async () => {
          await opts.sandboxCreator?.({
            poolName: opts.poolName,
            ownerId: opts.ownerId ?? "test",
            idleTimeoutSeconds: opts.idleTimeoutSeconds ?? 900,
            reason: PooledSandboxCreateReason.DIRECT_CREATE,
            readyTimeoutSeconds: opts.acquireReadyTimeoutSeconds ?? 30,
            healthCheckPollingIntervalMillis: 200,
            skipHealthCheck: true,
            connectionConfig: opts.connectionConfig as never,
            createConnectionConfig: opts.connectionConfig as never,
            creationSpec: opts.creationSpec!,
          })
          return fakeSandbox
        },
        snapshot: async () => ({ idleCount: 0 }),
        shutdown: async () => {},
      } as unknown as SandboxPool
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

    assert.equal(capturedPoolOptions?.acquireReadyTimeoutSeconds, 210)
    assert.equal(capturedPoolOptions?.warmupReadyTimeoutSeconds, 210)
    assert.equal(
      (capturedPoolOptions?.connectionConfig as { requestTimeoutSeconds?: number } | undefined)?.requestTimeoutSeconds,
      210,
    )
    assert.equal(capturedCreateOptions?.readyTimeoutSeconds, 210)
    assert.equal(capturedCreateOptions?.env?.MOYAI_INTERNAL_URL, config.internalUrl)
    assert.equal(capturedCreateOptions?.env?.MOYAI_PUBLIC_URL, config.publicUrl)

    mock.restoreAll()
  })
})

import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import type { CreateSandboxRequest, Sandbox, SandboxesOperations } from "@azure/containerapps-sandbox"
import { createRunnerApp } from "@moyai/runner"
import { DEFAULT_BLUEPRINTS, RUNNER_SANDBOX_ID_HEADER } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { AzureSandboxProvider } from "./azure-sandbox.js"
import type { RuntimeSettings } from "./runtime-settings.js"
import { createSandboxProvider, SandboxNotReady, StaleRunnerIdentity, StaleSandboxError } from "./opensandbox.js"
import { runnerBindKeys } from "./runner-bind.fixture.js"
import type { CheckpointStorage } from "./storage.js"

const keys = runnerBindKeys()
const env = {
  MOYAI_AZURE_SANDBOX_ENDPOINT: "https://management.westus.azuredevcompute.io",
  AZURE_SUBSCRIPTION_ID: "12345678-1234-4123-8123-123456789012",
  MOYAI_AZURE_RESOURCE_GROUP: "rg", MOYAI_AZURE_SANDBOX_GROUP: "group",
  MOYAI_AZURE_DISK_IMAGE_ID: "runner-image", MOYAI_AZURE_VNET_CONNECTION: "private",
  MOYAI_INTERNAL_URL: "https://internal.example.test", MOYAI_RUNNER_BIND_PRIVATE_KEY: keys.privateKey,
}
const config = loadConfig(env)
const blueprint = DEFAULT_BLUEPRINTS[0]!
const noopStorage: CheckpointStorage = {
  async getUploadUrl() {
    return "http://127.0.0.1/upload"
  },
  async getDownloadUrl() {
    return "http://127.0.0.1/download"
  },
}

it("requires explicit, complete and exclusive Azure configuration", async () => {
  assert.equal(loadConfig({ AZURE_SUBSCRIPTION_ID: env.AZURE_SUBSCRIPTION_ID }).azureSandbox, undefined)
  assert.throws(() => loadConfig({ ...env, MOYAI_AZURE_DISK_IMAGE_ID: "" }))
  assert.throws(() => loadConfig({ ...env, MOYAI_AZURE_SANDBOX_ENDPOINT: "http://example.test" }))
  assert.throws(() => loadConfig({ ...env, MOYAI_RUNNER_BIND_PRIVATE_KEY: undefined }))
  assert.throws(() => loadConfig({ ...env, OPENSANDBOX_DOMAIN: "other" }))
  assert.throws(() => loadConfig({ ...env, MOYAI_SANDBOX_ENDPOINTS: "http://other" }))
  const provider = createSandboxProvider(config)
  assert.equal((await provider.status()).provider, "azure")
  await assert.rejects(provider.allocate("s", DEFAULT_BLUEPRINTS[1]!), /portable-default/)
  await provider.close()
})

it("forwards real runner HTTP, recovers a lost create response and reconnects on another worker", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "azure-runner-"))
  const vms: Sandbox[] = []
  let creates = 0
  let port = 0
  const client = {
    async create(request: CreateSandboxRequest) {
      creates++
      assert.deepEqual(request.sourcesRef, { diskImage: { id: "runner-image", isPublic: false } })
      assert.equal(request.customerVnetConnectionName, "private")
      assert.equal(request.lifecycle?.autoDelete?.trigger, "AfterCreation")
      assert.equal(request.environment?.MOYAI_RUNNER_BIND_PUBLIC_KEY, keys.publicKey)
      assert.equal(request.environment?.MOYAI_ALLOWED_CHECKPOINT_ORIGINS, env.MOYAI_INTERNAL_URL)
      assert.equal(JSON.stringify(request).includes(JSON.stringify(keys.privateKey).slice(1, -1)), false)
      assert.equal(request.environment?.OPENSANDBOX_ID, request.labels?.moyai)
      const saved = process.env
      process.env = { ...saved, ...request.environment }
      const runner = (() => {
        try { return createRunnerApp({ workspaceDir, computer: false }) } finally { process.env = saved }
      })()
      t.after(async () => {
        await runner.close()
        await rm(workspaceDir, { recursive: true, force: true })
      })
      port = Number(new URL(await runner.listen({ host: "127.0.0.1", port: 0 })).port)
      vms.push({ id: "vm", labels: request.labels, state: "Running", sourcesRef: request.sourcesRef!, resources: request.resources! })
      throw new Error("create response lost")
    },
    async *list() { yield* vms },
    async startPortForward(id: string, target: number) {
      assert.equal(id, "vm")
      assert.equal(target, 8788)
      const socket = connect(port, "127.0.0.1")
      await once(socket, "connect")
      return {
        read: () => socket[Symbol.asyncIterator](),
        async write(chunk: Uint8Array) { socket.write(chunk) },
        async close() { socket.destroy() },
      }
    },
    async delete(id: string) { assert.equal(id, "vm"); vms.length = 0 },
  } as unknown as SandboxesOperations
  const worker = () => new AzureSandboxProvider(config, config.azureSandbox!, undefined, undefined, client)
  const first = worker()
  const next = worker()
  t.after(async () => { await first.close(); await next.close() })
  const bound = await first.allocate("s", blueprint, AbortSignal.timeout(5000))
  assert.equal(creates, 1)
  assert.match(bound.endpoint, /^http:\/\/127\.0\.0\.1:/)
  const clientSocket = connect(Number(new URL(bound.endpoint).port), "127.0.0.1")
  clientSocket.setTimeout(5000, () => clientSocket.destroy(new Error("half-close timeout")))
  clientSocket.end("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
  let reply = ""
  for await (const chunk of clientSocket) reply += chunk
  assert.match(reply, /"role":"moyai-runner"/)
  await first.close()
  const runner = await next.connect(bound.sandboxId)
  const activity = await next.checkActivity(runner.endpoint, runner.headers)
  assert.equal(activity.sandboxId, bound.sandboxId)
  assert.ok(activity.turnAdmissionScope)
  await assert.rejects(next.checkActivity(runner.endpoint, { [RUNNER_SANDBOX_ID_HEADER]: "wrong" }), StaleRunnerIdentity)
  vms[0]!.state = "Creating"
  await assert.rejects(next.connect(bound.sandboxId), SandboxNotReady)
  for (const state of ["Stopping", "StopFailed", "Stopped", "Failed", "Deleting"]) {
    vms[0]!.state = state as Sandbox["state"]
    await assert.rejects(next.connect(bound.sandboxId), StaleSandboxError)
  }
  await next.release(bound.sandboxId)
  await next.release(bound.sandboxId)
  await assert.rejects(next.connect(bound.sandboxId), StaleSandboxError)
})

it("deletes a failed allocation without waiting for the orphan timeout", async t => {
  const warn = t.mock.method(console, "warn", () => {})
  const removed: string[] = []
  const provider = new AzureSandboxProvider(config, config.azureSandbox!, undefined, undefined, {
    async create() { return { id: "dead", state: "Stopped", sourcesRef: {}, resources: { cpu: "1", memory: "4Gi" } } },
    async delete(id) { removed.push(id); throw new Error("private detail") },
    async get() { throw new Error("unexpected get") },
    list() { throw new Error("unexpected list") },
    async startPortForward() { throw new Error("unexpected port forward") },
  })
  await assert.rejects(provider.allocate("s", blueprint), /failed to start/)
  assert.deepEqual(removed, ["dead"])
  const warning = JSON.stringify(warn.mock.calls.map(call => call.arguments))
  assert.match(warning, /dead/)
  assert.doesNotMatch(warning, /private detail/)
  await provider.close()
})

it("uses the admin-configured ready timeout", async t => {
  // AbortSignal.timeout does not keep the process alive on its own.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const settings = { current: async () => ({ openSandboxReadyTimeoutSeconds: 1 }) } as unknown as RuntimeSettings
  const provider = new AzureSandboxProvider(config, config.azureSandbox!, undefined, settings, {
    async create(_request: unknown, options: { abortSignal: AbortSignal }) {
      await once(options.abortSignal, "abort")
      throw options.abortSignal.reason
    },
    async *list() {},
  } as unknown as SandboxesOperations)
  const started = performance.now()
  await assert.rejects(provider.allocate("s", blueprint), { name: "TimeoutError" })
  assert.ok(performance.now() - started < 10_000)
  await provider.close()
})

it("shows only what Azure supports and keeps saved Kubernetes placement for a switch back", async t => {
  const store = new MemoryStore()
  const saved = {
    revision: "12345678-1234-4123-8123-123456789012",
    pools: [{ id: "gpu", name: "GPU", nodePool: "gpu-workers" }],
    blueprintOverrides: { "portable-default": { poolId: "gpu", imageRef: "registry.example.test/runner:old" } },
  }
  await store.putSetting("sandbox_pools_config", saved)
  const requests: CreateSandboxRequest[] = []
  const sandboxes = new AzureSandboxProvider(config, config.azureSandbox!, undefined, undefined, {
    async create(request: CreateSandboxRequest) { requests.push(request); return { id: "vm", state: "Failed" } },
    async delete() {},
  } as unknown as SandboxesOperations)
  const server = await createServer({
    config: { ...config, authMode: "dev", temporalEnabled: false }, store, sandboxes, storage: noopStorage,
  })
  t.after(() => server.close())
  const url = "/api/admin/sandboxes/pools"
  const view = (await server.app.inject({ url })).json()
  assert.deepEqual(view, {
    azure: true, revision: saved.revision, pools: [], blueprintOverrides: {},
    blueprints: [{ id: "portable-default", name: "Azure Container Apps (Default)", defaultImageRef: "runner-image", imageRef: "runner-image" }],
  })
  const { pools, blueprintOverrides, revision } = view
  assert.equal((await server.app.inject({ method: "PUT", url, payload: { pools, blueprintOverrides, revision } })).statusCode, 400)
  assert.deepEqual((await store.getSetting("sandbox_pools_config"))?.value, saved)
  // The leftover override must not stop Azure from creating the VM.
  await server.app.inject({ method: "POST", url: "/api/admin/sandboxes/portable-default/test" })
  assert.deepEqual(requests.map(request => request.sourcesRef), [{ diskImage: { id: "runner-image", isPublic: false } }])
})

// Explicit opt-in: creates one billable VM in the configured group, then deletes it.
it("starts and releases a live Azure runner", {
  skip: process.env.MOYAI_TEST_LIVE_AZURE_SANDBOX !== "true", timeout: 240_000,
}, async () => {
  const live = loadConfig()
  assert.ok(live.azureSandbox)
  const provider = createSandboxProvider(live)
  try {
    const bound = await provider.allocate("smoke", blueprint)
    try {
      const runner = await provider.connect!(bound.sandboxId)
      const activity = await provider.checkActivity(runner.endpoint, runner.headers)
      assert.equal(activity.sandboxId, bound.sandboxId)
      assert.ok(activity.turnAdmissionScope)
    } finally {
      await provider.release(bound.sandboxId)
    }
  } finally {
    await provider.close()
  }
})

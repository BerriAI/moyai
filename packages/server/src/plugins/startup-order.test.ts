import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { NativeConnection } from "@temporalio/worker"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import type { CheckpointStorage } from "../runtime/storage.js"

const storage: CheckpointStorage = {
  async getUploadUrl() { return "http://127.0.0.1/upload" },
  async getDownloadUrl() { return "http://127.0.0.1/download" },
}

// Postgres and Temporal are not here, so this checks order only: a memory store that passes for the Postgres one,
// and fakes in place of the plugin load, the recovery pass and the Temporal connection.
function fakes(t: TestContext, env: Record<string, string>) {
  const order: string[] = []
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", ...env })
  const store = new Proxy(new MemoryStore(), { getPrototypeOf: () => PostgresStore.prototype }) as unknown as PostgresStore
  assert.ok(store instanceof PostgresStore)
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(PluginRegistry.prototype, "loadAll", async () => {
    // Slow on purpose: anything that did not wait for plugins would get in first.
    await delay(50)
    order.push("plugins loaded")
    return []
  })
  return { order, deps: { config, store, sandboxes, storage } }
}

test("abandoned-run recovery starts after installed plugins have loaded", async t => {
  const { order, deps } = fakes(t, { MOYAI_TEMPORAL_ENABLED: "false" })
  t.mock.method(SessionOrchestrator.prototype, "recoverAbandonedRuns", async () => { order.push("recovery") })
  const server = await createServer(deps)
  t.after(() => server.close())
  assert.deepEqual(order, ["plugins loaded", "recovery"])
})

test("the Temporal session worker starts after installed plugins have loaded", async t => {
  const { order, deps } = fakes(t, { MOYAI_TEMPORAL_ENABLED: "true" })
  const recovery = t.mock.method(SessionOrchestrator.prototype, "recoverAbandonedRuns", async () => {})
  // The worker's first step is its Temporal connection. There is no Temporal here, so the start stops at it.
  t.mock.method(NativeConnection, "connect", async () => {
    order.push("worker")
    throw new Error("no Temporal in this test")
  })
  await assert.rejects(createServer(deps), /no Temporal in this test/)
  assert.deepEqual(order, ["plugins loaded", "worker"])
  // With Temporal on, the worker owns recovery, so the timer-based pass does not run.
  assert.equal(recovery.mock.callCount(), 0)
})

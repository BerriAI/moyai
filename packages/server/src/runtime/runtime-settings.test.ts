import assert from "node:assert/strict"
import { createHash, generateKeyPairSync } from "node:crypto"
import { Readable } from "node:stream"
import test from "node:test"
import { DEFAULT_BLUEPRINTS, DEFAULT_CHECKPOINT_MAX_BYTES, DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { PostgresCheckpointStore } from "./checkpoint-postgres.js"
import type { SandboxProvider } from "./opensandbox.js"
import { RuntimeSettings, RuntimeSettingsError } from "./runtime-settings.js"
import type { CheckpointStorage } from "./storage.js"

const stubStorage: CheckpointStorage = {
  getUploadUrl: async () => "http://127.0.0.1/upload",
  getDownloadUrl: async () => "http://127.0.0.1/download",
}

const stubSandboxes: SandboxProvider = {
  allocate: async () => { throw new Error("not used") },
  release: async () => {},
  checkActivity: async () => { throw new Error("not used") },
  status: async () => ({ provider: "warm-endpoints", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 0 }),
  close: async () => {},
}

test("RuntimeSettings persists overrides across instances and resets back to defaults", async () => {
  const runnerKeys = generateKeyPairSync("ed25519")
  const config = loadConfig({
    MOYAI_AUTH_MODE: "dev",
    MOYAI_RUNNER_BIND_PRIVATE_KEY: runnerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  })
  const store = new MemoryStore()
  const settings = new RuntimeSettings(config, store)

  const initial = await settings.view()
  assert.equal(initial.updatedAt, null)
  assert.equal(initial.sandboxIdleTimeoutSeconds, DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS)
  assert.equal(initial.checkpointMaxBytes, DEFAULT_CHECKPOINT_MAX_BYTES)

  const saved = await settings.save({
    sandboxIdleTimeoutSeconds: 420,
    releaseTaskSandboxesAfterTurn: true,
    openSandboxWarmPoolMin: 1,
    openSandboxWarmPoolMax: 6,
    openSandboxWarmPoolMaxConcurrentCreates: 4,
    openSandboxWarmPoolOverflow: "create",
    openSandboxReadyTimeoutSeconds: 120,
    checkpointMaxBytes: 128 * 1024 * 1024,
    blueprints: {
      "portable-default": {
        cpu: "4",
        cpuRequest: "1000m",
        memory: "8Gi",
        idleTimeoutSeconds: 0,
        prepareCommands: ["npm ci"],
      },
    },
  })

  assert.ok(saved.updatedAt)
  assert.equal(saved.sandboxIdleTimeoutSeconds, 420)
  assert.equal(saved.defaults?.sandboxIdleTimeoutSeconds, DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS)
  assert.equal(saved.overrides?.sandboxIdleTimeoutSeconds, 420)
  assert.equal(saved.releaseTaskSandboxesAfterTurn, true)
  assert.equal(saved.openSandboxWarmPoolMin, 1)
  assert.equal(saved.openSandboxWarmPoolMax, 6)
  assert.equal(saved.openSandboxWarmPoolOverflow, "create")
  assert.equal(saved.checkpointMaxBytes, 128 * 1024 * 1024)

  // Clearing warm pool overrides leaves lifecycle and blueprint overrides intact.
  const partialReset = await settings.save({
    openSandboxWarmPoolMin: null,
    openSandboxWarmPoolMax: null,
    openSandboxWarmPoolMaxConcurrentCreates: null,
    openSandboxWarmPoolOverflow: null,
  })
  assert.equal(partialReset.overrides?.openSandboxWarmPoolMin, null)
  assert.equal(partialReset.overrides?.sandboxIdleTimeoutSeconds, 420)
  assert.equal(partialReset.blueprints.find(b => b.id === "portable-default")?.overrides.cpu, "4")
  const bp = saved.blueprints.find(b => b.id === "portable-default")!
  assert.equal(bp.effective.cpu, "4")
  assert.equal(bp.effective.cpuRequest, "1000m")
  assert.equal(bp.effective.memory, "8Gi")
  assert.equal(bp.effective.idleTimeoutSeconds, 0)
  assert.deepEqual(bp.effective.prepareCommands, ["npm ci"])

  const reloaded = new RuntimeSettings(config, store)
  let notified = 0
  reloaded.onChange(() => { notified++ })
  const effective = await reloaded.load()
  assert.equal(notified, 1)
  assert.equal(effective.sandboxIdleTimeoutSeconds, 420)
  assert.equal(effective.blueprints.get("portable-default")?.cpuLimit, "4")
  // Public Blueprint catalog does not expose admin prepareCommands.
  assert.deepEqual(effective.blueprints.get("portable-default")?.prepareCommands, [])
  assert.deepEqual(effective.blueprintPrepareCommands["portable-default"], ["npm ci"])
  assert.equal(effective.blueprintIdleTimeouts["portable-default"], 0)

  const reset = await reloaded.reset()
  assert.equal(reset.updatedAt, null)
  assert.equal(reset.sandboxIdleTimeoutSeconds, DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS)
  assert.equal(reset.blueprints.find(b => b.id === "portable-default")?.effective.cpu, DEFAULT_BLUEPRINTS[0]!.cpuLimit)
})

test("RuntimeSettings keeps the portable memory request when raising the limit and clamps it when lowering the limit", async () => {
  const settings = new RuntimeSettings(loadConfig({ MOYAI_AUTH_MODE: "dev" }), new MemoryStore())

  const raised = await settings.save({ blueprints: { "portable-default": { memory: "16Gi" } } })
  const portable = raised.blueprints.find(b => b.id === "portable-default")!
  assert.equal(portable.defaults.memoryRequest, "4Gi")
  assert.equal(portable.overrides.memoryRequest, null)
  assert.equal(portable.effective.memory, "16Gi")
  assert.equal(portable.effective.memoryRequest, "4Gi")

  const lowered = await settings.save({ blueprints: { "portable-default": { memory: "2Gi" } } })
  assert.equal(lowered.blueprints.find(b => b.id === "portable-default")?.effective.memoryRequest, "2Gi")
})

test("RuntimeSettings persists and clears explicit memory requests", async () => {
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
  const store = new MemoryStore()
  const settings = new RuntimeSettings(config, store)

  const saved = await settings.save({ blueprints: { "portable-default": { memory: "2Gi", memoryRequest: "2.1G" } } })
  assert.equal(saved.blueprints.find(b => b.id === "portable-default")?.overrides.memoryRequest, "2.1G")
  const reloaded = new RuntimeSettings(config, store)
  assert.equal((await reloaded.load()).blueprints.get("portable-default")?.memoryRequest, "2.1G")
  let notified = 0
  reloaded.onChange(() => { notified++ })

  const cleared = await reloaded.save({ blueprints: { "portable-default": { memoryRequest: null } } })
  assert.equal(cleared.blueprints.find(b => b.id === "portable-default")?.effective.memoryRequest, "2Gi")
  assert.equal(notified, 1)
})

test("RuntimeSettings rejects an explicit memory request above its limit", async () => {
  const settings = new RuntimeSettings(loadConfig({ MOYAI_AUTH_MODE: "dev" }), new MemoryStore())
  await assert.rejects(
    () => settings.save({ blueprints: { "portable-default": { memory: "2Gi", memoryRequest: "2.2G" } } }),
    { name: "Error", message: /Memory request .* must not exceed its memory limit \(2Gi\)/ },
  )
})

test("RuntimeSettings leaves ephemeral storage unset by default and persists, clamps, and clears overrides", async () => {
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
  const store = new MemoryStore()
  const settings = new RuntimeSettings(config, store)

  const initial = (await settings.view()).blueprints.find(b => b.id === "portable-default")!
  assert.equal(initial.effective.ephemeralStorageRequest, null)
  assert.equal(initial.effective.ephemeralStorageLimit, null)
  assert.equal((await settings.load()).blueprints.get("portable-default")?.ephemeralStorageRequest, undefined)

  const saved = await settings.save({
    blueprints: { "portable-default": { ephemeralStorageRequest: " 20Gi ", ephemeralStorageLimit: "40Gi" } },
  })
  const portable = saved.blueprints.find(b => b.id === "portable-default")!
  assert.equal(portable.overrides.ephemeralStorageRequest, "20Gi")
  assert.equal(portable.effective.ephemeralStorageLimit, "40Gi")
  const reloaded = new RuntimeSettings(config, store)
  const blueprint = (await reloaded.load()).blueprints.get("portable-default")
  assert.equal(blueprint?.ephemeralStorageRequest, "20Gi")
  assert.equal(blueprint?.ephemeralStorageLimit, "40Gi")

  let notified = 0
  reloaded.onChange(() => { notified++ })
  const cleared = await reloaded.save({
    blueprints: { "portable-default": { ephemeralStorageRequest: null, ephemeralStorageLimit: null } },
  })
  assert.equal(cleared.blueprints.find(b => b.id === "portable-default")?.effective.ephemeralStorageRequest, null)
  assert.equal(cleared.blueprints.find(b => b.id === "portable-default")?.overrides.ephemeralStorageLimit, null)
  assert.equal(notified, 1)

  const inherited = new RuntimeSettings({
    ...config,
    blueprintResources: { "portable-default": { ephemeralStorageRequest: "30Gi" } },
  }, new MemoryStore())
  assert.equal((await inherited.load()).blueprints.get("portable-default")?.ephemeralStorageRequest, "30Gi")
  const lowered = await inherited.save({ blueprints: { "portable-default": { ephemeralStorageLimit: "10Gi" } } })
  assert.equal(lowered.blueprints.find(b => b.id === "portable-default")?.effective.ephemeralStorageRequest, "10Gi")
})

test("RuntimeSettings rejects invalid ephemeral storage overrides", async () => {
  const settings = new RuntimeSettings(loadConfig({ MOYAI_AUTH_MODE: "dev" }), new MemoryStore())
  await assert.rejects(
    () => settings.save({ blueprints: { "portable-default": { ephemeralStorageRequest: "41Gi", ephemeralStorageLimit: "40Gi" } } }),
    { name: "Error", message: /Ephemeral storage request .* must not exceed its ephemeral storage limit \(40Gi\)/ },
  )
  await assert.rejects(() => settings.save({ blueprints: { "portable-default": { ephemeralStorageRequest: "20" } } }))
  await assert.rejects(() => settings.save({ blueprints: { "portable-default": { ephemeralStorageLimit: "0Gi" } } }))
})

test("RuntimeSettings rejects invalid warm pool bounds, CPU requests above limits, unknown blueprints, and oversized checkpoints", async () => {
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
  const settings = new RuntimeSettings(config, new MemoryStore())

  await assert.rejects(() => settings.save({ openSandboxWarmPoolMin: 8, openSandboxWarmPoolMax: 4 }), RuntimeSettingsError)
  await assert.rejects(() => settings.save({ blueprints: { "unknown-bp": { cpu: "2" } } }), RuntimeSettingsError)
  await assert.rejects(() => settings.save({ blueprints: { "portable-default": { cpu: "1", cpuRequest: "2" } } }), RuntimeSettingsError)
  await assert.rejects(() => settings.save({ blueprints: { "portable-default": { memory: "not-a-qty" } } }), RuntimeSettingsError)
  await assert.rejects(() => settings.save({ checkpointMaxBytes: DEFAULT_CHECKPOINT_MAX_BYTES + 1 }), RuntimeSettingsError)
  await assert.rejects(
    () => settings.save({ blueprints: { "portable-default": { prepareCommands: ["npm ci"] } } }),
    RuntimeSettingsError,
  )
})

test("PostgresCheckpointStore applies live checkpointMaxBytes changes", async () => {
  let limit = 10
  const checkpoints = new PostgresCheckpointStore({} as never, { maxBytes: () => limit })
  assert.equal(checkpoints.maxBytes, 10)
  assert.equal(checkpoints.routeBodyLimit, DEFAULT_CHECKPOINT_MAX_BYTES)
  await assert.rejects(
    () => checkpoints.put("checkpoints/s1/a.tar.gz", Readable.from(["01234567890"]), 11),
    /exceeds the relay limit of 10 bytes/,
  )
  limit = 20
  assert.equal(checkpoints.maxBytes, 20)
})

test("admin runtime settings routes require admin auth and update orchestrator blueprints live", async () => {
  const store = new MemoryStore()
  const config = loadConfig({
    MOYAI_AUTH_MODE: "accounts",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: createHash("sha256").update("runtime-settings-test-secret").digest("hex"),
    MOYAI_PUBLIC_URL: "http://127.0.0.1:4100",
  })
  const server = await createServer({ config, store, storage: stubStorage, sandboxes: stubSandboxes })
  try {
    const unauth = await server.app.inject({ method: "GET", url: "/api/admin/settings/runtime" })
    assert.equal(unauth.statusCode, 401)

    const setup = await server.app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { name: "Admin", email: "admin@example.com", password: "correct-horse-battery-staple" },
    })
    assert.equal(setup.statusCode, 200)
    const rawCookies = setup.headers["set-cookie"]
    assert.ok(rawCookies)
    const cookieHeader = (Array.isArray(rawCookies) ? rawCookies : [String(rawCookies)])
      .map(c => c.split(";")[0]!)
      .join("; ")

    // Create a member account and verify non-admins receive 403
    const memberCreate = await server.app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: { cookie: cookieHeader, origin: "http://127.0.0.1:4100" },
      payload: { name: "Member", email: "member@example.com", role: "member", password: "another-long-password-123" },
    })
    assert.equal(memberCreate.statusCode, 201)
    const memberSignIn = await server.app.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: { origin: "http://127.0.0.1:4100" },
      payload: { email: "member@example.com", password: "another-long-password-123" },
    })
    assert.equal(memberSignIn.statusCode, 200)
    const memberRaw = memberSignIn.headers["set-cookie"]
    const memberCookie = (Array.isArray(memberRaw) ? memberRaw : [String(memberRaw)])
      .map(c => c.split(";")[0]!)
      .join("; ")
    const forbidden = await server.app.inject({
      method: "GET",
      url: "/api/admin/settings/runtime",
      headers: { cookie: memberCookie },
    })
    assert.equal(forbidden.statusCode, 403)

    const getRes = await server.app.inject({
      method: "GET",
      url: "/api/admin/settings/runtime",
      headers: { cookie: cookieHeader },
    })
    assert.equal(getRes.statusCode, 200)
    assert.equal(getRes.json().updatedAt, null)

    const putRes = await server.app.inject({
      method: "PUT",
      url: "/api/admin/settings/runtime",
      headers: { cookie: cookieHeader, origin: "http://127.0.0.1:4100" },
      payload: {
        sandboxIdleTimeoutSeconds: 600,
        openSandboxWarmPoolMin: 1,
        openSandboxWarmPoolMax: 5,
        blueprints: {
          "portable-default": { cpu: "3", memory: "6Gi", idleTimeoutSeconds: 300 },
        },
      },
    })
    assert.equal(putRes.statusCode, 200)
    assert.equal(putRes.json().sandboxIdleTimeoutSeconds, 600)

    const bp = server.orchestrator.getBlueprint("portable-default")
    assert.equal(bp.cpuLimit, "3")
    assert.equal(bp.memoryLimit, "6Gi")
    assert.equal(bp.idleTimeoutSeconds, 300)

    const badRes = await server.app.inject({
      method: "PUT",
      url: "/api/admin/settings/runtime",
      headers: { cookie: cookieHeader, origin: "http://127.0.0.1:4100" },
      payload: { openSandboxWarmPoolMin: 10, openSandboxWarmPoolMax: 2 },
    })
    assert.equal(badRes.statusCode, 400)

    const delRes = await server.app.inject({
      method: "DELETE",
      url: "/api/admin/settings/runtime",
      headers: { cookie: cookieHeader, origin: "http://127.0.0.1:4100" },
    })
    assert.equal(delRes.statusCode, 200)
    assert.equal(delRes.json().updatedAt, null)
    assert.equal(server.orchestrator.getBlueprint("portable-default").cpuLimit, DEFAULT_BLUEPRINTS[0]!.cpuLimit)
  } finally {
    await server.close()
  }
})

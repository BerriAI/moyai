import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { gatewayIdentityHeaders } from "./identity.js"
import { GatewayAppOptions, GatewayOptionsError } from "./app-options.js"
import { HindsightSettings, HindsightSettingsError } from "../runtime/hindsight-settings.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { CheckpointStorage } from "../runtime/storage.js"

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

function testConfig() {
  return loadConfig({
    MOYAI_AUTH_MODE: "accounts",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: createHash("sha256").update("app-options-test-secret").digest("hex"),
    MOYAI_PUBLIC_URL: "http://127.0.0.1:4100",
  })
}

test("GatewayAppOptions persists tags and encrypts login registration", async () => {
  const config = testConfig()
  const store = new MemoryStore()
  const options = new GatewayAppOptions(config, store)

  const initial = await options.view()
  assert.equal(initial.requestTagsEnabled, true)
  assert.deepEqual(initial.extraRequestTags, [])
  assert.equal(initial.hasLoginRegistration, false)

  const regJson = JSON.stringify({
    gateway: "https://gw.example.com",
    issuer: "https://gw.example.com",
    authorize: "https://gw.example.com/authorize",
    client_id: "client-123",
    callback: "http://127.0.0.1:4100/auth/litellm/callback",
  })
  const saved = await options.save({
    requestTagsEnabled: true,
    extraRequestTags: ["team:core", "env:dev", "team:core"],
    loginRegistration: regJson,
  })
  assert.deepEqual(saved.extraRequestTags, ["team:core", "env:dev"])
  assert.equal(saved.hasLoginRegistration, true)
  assert.equal(saved.loginRegistrationSummary?.clientId, "client-123")

  // Verify raw registration is encrypted in storage
  const rawRow = await store.getSetting("gateway_options")
  assert.ok(rawRow)
  assert.ok(!JSON.stringify(rawRow.value).includes("client-123"))

  // Verify live gatewayIdentityHeaders uses saved tags
  const headers = gatewayIdentityHeaders(options.snapshot(), "claude-code")
  assert.equal(headers["x-litellm-tags"], "moyai,moyai-harness:claude-code,team:core,env:dev")

  // Disabling tags clears headers
  await options.save({ requestTagsEnabled: false })
  assert.deepEqual(gatewayIdentityHeaders(options.snapshot(), "claude-code"), {})

  // Invalid tags and registration JSON (including mismatched callback) are rejected
  await assert.rejects(() => options.save({ extraRequestTags: ["bad,tag"] }), GatewayOptionsError)
  await assert.rejects(() => options.save({ extraRequestTags: ["café"] }), GatewayOptionsError)
  await assert.rejects(() => options.save({ loginRegistration: "not-json" }), GatewayOptionsError)
  await assert.rejects(() => options.save({
    loginRegistration: JSON.stringify({
      gateway: "https://gw.example.com",
      issuer: "https://gw.example.com",
      authorize: "https://gw.example.com/authorize",
      client_id: "client-123",
      callback: "https://wrong.example.com/auth/litellm/callback",
    }),
  }), GatewayOptionsError)

  const reset = await options.reset()
  assert.equal(reset.requestTagsEnabled, true)
  assert.equal(reset.hasLoginRegistration, false)
})

test("HindsightSettings encrypts bearer tokens, validates bank URLs, and supports upsert/delete", async () => {
  const config = testConfig()
  const store = new MemoryStore()
  const hindsight = new HindsightSettings(config, store)
  const runtimeToken = ["tok", "hindsight", "value"].join("-")

  const saved = await hindsight.upsert({
    userId: "user-1",
    botId: "bot-1",
    url: "https://hindsight.example.com/mcp/team-bank",
    token: runtimeToken,
  })
  assert.equal(saved.entries.length, 1)
  assert.equal(saved.entries[0]!.url, "https://hindsight.example.com/mcp/team-bank/")
  assert.equal(saved.entries[0]!.hasToken, true)
  // View never exposes token
  assert.ok(!JSON.stringify(saved).includes(runtimeToken))
  // Storage never stores plaintext token
  const rawRow = await store.getSetting("hindsight_memory")
  assert.ok(rawRow)
  assert.ok(!JSON.stringify(rawRow.value).includes(runtimeToken))

  // Lookup returns decrypted token
  const lookedUp = await hindsight.lookup("user-1", "bot-1")
  assert.deepEqual(lookedUp, { url: "https://hindsight.example.com/mcp/team-bank/", token: runtimeToken })

  // Updating URL without token preserves existing token
  await hindsight.upsert({
    userId: "user-1",
    botId: "bot-1",
    url: "https://hindsight.example.com/mcp/new-bank",
  })
  assert.deepEqual(await hindsight.lookup("user-1", "bot-1"), {
    url: "https://hindsight.example.com/mcp/new-bank/",
    token: runtimeToken,
  })

  // Rejects non-bank URL and missing token on create
  await assert.rejects(
    () => hindsight.upsert({ userId: "user-2", botId: "bot-1", url: "https://hindsight.example.com/not-mcp", token: runtimeToken }),
    HindsightSettingsError,
  )
  await assert.rejects(
    () => hindsight.upsert({ userId: "user-2", botId: "bot-1", url: "https://hindsight.example.com/mcp/bank-2" }),
    HindsightSettingsError,
  )

  // Delete removes entry
  const afterDelete = await hindsight.remove("user-1", "bot-1")
  assert.equal(afterDelete.entries.length, 0)
  assert.equal(await hindsight.lookup("user-1", "bot-1"), undefined)
})

test("admin routes for gateway options and hindsight enforce admin auth", async () => {
  const store = new MemoryStore()
  const config = testConfig()
  const server = await createServer({ config, store, storage: stubStorage, sandboxes: stubSandboxes })
  try {
    assert.equal((await server.app.inject({ method: "GET", url: "/api/admin/settings/gateway-options" })).statusCode, 401)
    assert.equal((await server.app.inject({ method: "GET", url: "/api/admin/settings/hindsight" })).statusCode, 401)

    const setup = await server.app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { name: "Admin", email: "admin@example.com", password: "correct-horse-battery-staple" },
    })
    assert.equal(setup.statusCode, 200)
    const rawCookies = setup.headers["set-cookie"]!
    const cookie = (Array.isArray(rawCookies) ? rawCookies : [String(rawCookies)]).map(c => c.split(";")[0]!).join("; ")

    const gwPut = await server.app.inject({
      method: "PUT",
      url: "/api/admin/settings/gateway-options",
      headers: { cookie, origin: "http://127.0.0.1:4100" },
      payload: { requestTagsEnabled: true, extraRequestTags: ["env:product-dev"] },
    })
    assert.equal(gwPut.statusCode, 200)
    assert.deepEqual(gwPut.json().extraRequestTags, ["env:product-dev"])

    const hsPut = await server.app.inject({
      method: "PUT",
      url: "/api/admin/settings/hindsight",
      headers: { cookie, origin: "http://127.0.0.1:4100" },
      payload: {
        userId: "user-1",
        botId: "bot-1",
        url: "https://hindsight.example.com/mcp/main",
        token: ["runtime", "hs", "token"].join("-"),
      },
    })
    assert.equal(hsPut.statusCode, 200)
    assert.equal(hsPut.json().entries.length, 1)

    const hsDel = await server.app.inject({
      method: "DELETE",
      url: "/api/admin/settings/hindsight/user-1/bot-1",
      headers: { cookie, origin: "http://127.0.0.1:4100" },
    })
    assert.equal(hsDel.statusCode, 200)
    assert.equal(hsDel.json().entries.length, 0)
  } finally {
    await server.close()
  }
})

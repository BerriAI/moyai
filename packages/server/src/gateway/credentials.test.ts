import assert from "node:assert/strict"
import { createHash, generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { credentialGateway, scoped } from "./credentials.js"
import { GatewaySettings } from "./settings.js"

const env = { MOYAI_SESSION_SECRET: "unit-test-session-secret-32-bytes", MOYAI_PUBLIC_URL: "https://app.example.test" }

test("credentials use the configured LiteLLM sign-in gateway by default", async t => {
  const config = loadConfig({ ...env, MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test/v1" })
  const gateway = credentialGateway(config)
  assert.ok(gateway)
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ installation: "different", publicKey: "a".repeat(64) }))
  await assert.rejects(gateway.connection(), { statusCode: 503 })
  assert.equal(fetch.mock.calls[0].arguments[0], "https://gateway.example.test/credentials/public-key")
  assert.equal(credentialGateway(loadConfig({ MOYAI_AUTH_MODE: "dev" })), undefined)
})

test("credential writes cannot follow an admin gateway change, even across replicas", async t => {
  const config = loadConfig({ ...env, MOYAI_AUTH_MODE: "accounts" })
  const store = new MemoryStore()
  const admin = new GatewaySettings(config, store)
  const gateway = credentialGateway(config, new GatewaySettings(config, store))
  assert.ok(gateway)
  const installation = createHash("sha256").update(`${config.publicUrl}@${gateway.publicKey}`).digest("hex")
  const peer = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" })
  const publicKey = Buffer.from(peer.x!, "base64url").toString("hex")
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url)
    return Response.json({ installation, publicKey })
  })
  await assert.rejects(gateway.connection(), { statusCode: 503 })
  await admin.save({ url: "https://first.example.test/v1/", method: "token-exchange" })
  const original = await gateway.connection()
  assert.equal((await gateway.connection()).gatewayId, original.gatewayId)
  await admin.save({ url: "https://next.example.test", method: "token-exchange" })
  await assert.rejects(scoped(gateway, { user: "owner" }, { action: "rotate", value: "test" }, original.gatewayId), { statusCode: 409 })
  await admin.save({ url: "https://api.openai.com", method: "service-account", token: "unit-test" })
  await assert.rejects(gateway.connection(), { statusCode: 503 })
  assert.deepEqual(requests, ["https://first.example.test/credentials/public-key", "https://next.example.test/credentials/public-key"])
})

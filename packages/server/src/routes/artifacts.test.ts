import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"

const ARTIFACT_ID = "30cee653-60ee-447f-a5b5-4645b8487b0c"

it("resolves a gateway artifact id to the gateway-hosted page for signed-in viewers", async t => {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_PUBLIC_URL: "http://moyai.example.test",
    LITELLM_API_BASE: "https://gateway.example.test/v1",
    LITELLM_API_KEY: "<API_KEY>",
  })
  const server = await createServer({ config })
  t.after(() => server.close())

  const resolved = await server.app.inject({ url: `/api/artifacts/${ARTIFACT_ID}` })
  assert.equal(resolved.statusCode, 200, resolved.body)
  assert.equal(resolved.headers["cache-control"], "private, no-store")
  assert.deepEqual(resolved.json(), { url: `https://gateway.example.test/ui/artifact?id=${ARTIFACT_ID}` })

  // Uppercase ids resolve to the canonical lowercase page.
  const upper = await server.app.inject({ url: `/api/artifacts/${ARTIFACT_ID.toUpperCase()}` })
  assert.equal(upper.statusCode, 200)
  assert.deepEqual(upper.json(), { url: `https://gateway.example.test/ui/artifact?id=${ARTIFACT_ID}` })

  for (const invalid of ["..", "x", "not%20an%20id", "a".repeat(80), "-abc123-"]) {
    const res = await server.app.inject({ url: `/api/artifacts/${invalid}` })
    assert.equal(res.statusCode, 404, `expected 404 for ${invalid}`)
  }
})

it("refuses artifact lookups without a signed-in viewer or a gateway", async t => {
  const issuer = "https://gateway.example.test"
  const anonymous = await createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_AUTH_MODE: "litellm",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_SESSION_SECRET: "<SESSION_SECRET>".repeat(3),
      LITELLM_API_URL: issuer,
      LITELLM_API_KEY: "<API_KEY>",
      MOYAI_GATEWAY_LOGIN_REGISTRATION: JSON.stringify({
        issuer, gateway: issuer, callback: "https://moyai.example.test/auth/litellm/callback",
        authorize: `${issuer}/authorize`, client_id: "artifacts-client",
      }),
    }),
  })
  t.after(() => anonymous.close())
  const unauthenticated = await anonymous.app.inject({ url: `/api/artifacts/${ARTIFACT_ID}` })
  assert.equal(unauthenticated.statusCode, 401)

  const direct = await createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_PUBLIC_URL: "http://moyai.example.test",
      LITELLM_API_BASE: "https://api.anthropic.com/v1",
      LITELLM_API_KEY: "<API_KEY>",
    }),
  })
  t.after(() => direct.close())
  const unavailable = await direct.app.inject({ url: `/api/artifacts/${ARTIFACT_ID}` })
  assert.equal(unavailable.statusCode, 404)
})

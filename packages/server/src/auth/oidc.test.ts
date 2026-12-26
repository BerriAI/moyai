import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { AutomationSchema, BotSchema } from "@moyai/shared"
import { loadConfig, type AppConfig } from "../config.js"
import { automationCreator } from "../credentials/grants.js"
import { canUseBot } from "../runtime/bot-access.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer, type MoyaiServer } from "../index.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { GatewaySettings } from "../gateway/settings.js"
import { SkillsHub } from "../gateway/skills.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { SlackTools } from "../slack/access.js"
import { SecretBox, WorkspaceMessages } from "../workspace/messages.js"
import { AccountLogin } from "./account-login.js"
import { hashPassword } from "./accounts.js"
import { OidcLogin, type OidcOptions } from "./oidc.js"
import { SsoConfiguration, type SsoInput } from "./sso.js"

const idpIssuer = "https://idp.example.test"
const gatewayUrl = "https://gateway.example.test"
const publicUrl = "https://moyai.example.test"
const callback = `${publicUrl}/auth/oidc/callback`
const clientId = "moyai-web-client"
const testSecret = ["unit", "test", "oidc", "session", "secret", "32chars"].join("-")

const digest = (value: string) => createHash("sha256").update(value).digest("base64url")

function makeKeyPair(kind: "RS256" | "ES256", kid: string) {
  const pair = kind === "RS256"
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid, use: "sig", alg: kind }
  return { privateKey: pair.privateKey, jwk, alg: kind, kid }
}

function signJwt(
  key: { privateKey: KeyObject; alg: "RS256" | "ES256"; kid: string },
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url")
  const header = encode({ typ: "JWT", alg: key.alg, kid: key.kid, ...headerOverrides })
  const payload = encode(claims)
  const input = `${header}.${payload}`
  const sig = key.alg === "ES256"
    ? sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" })
    : sign("sha256", Buffer.from(input), key.privateKey)
  return `${input}.${sig.toString("base64url")}`
}

function baseClaims(nonce: string, nowSec: number, overrides: Record<string, unknown> = {}) {
  return {
    iss: idpIssuer,
    sub: "oidc-user-1",
    aud: clientId,
    iat: nowSec - 5,
    exp: nowSec + 600,
    nonce,
    email: "alice@example.test",
    name: "Alice Example",
    groups: ["all-staff"],
    ...overrides,
  }
}

function discoveryDoc() {
  return {
    issuer: idpIssuer,
    authorization_endpoint: `${idpIssuer}/oauth2/authorize`,
    token_endpoint: `${idpIssuer}/oauth2/token`,
    jwks_uri: `${idpIssuer}/oauth2/jwks`,
    revocation_endpoint: `${idpIssuer}/oauth2/revoke`,
    code_challenge_methods_supported: ["S256"],
  }
}

const accountsConfig = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: publicUrl,
  LITELLM_API_URL: gatewayUrl,
  MOYAI_SESSION_SECRET: testSecret,
  MOYAI_TEMPORAL_ENABLED: "false",
})

const ssoSettings = { issuer: idpIssuer, clientId, clientSecret: "test-client-value", audience: "litellm-gateway" }

const oidcWithGatewayConfig: OidcOptions = {
  ...ssoSettings,
  publicUrl,
  sessionSecret: testSecret,
  litellmApiUrl: accountsConfig.litellmApiUrl,
}

async function serverWithSso(config: AppConfig, settings: SsoInput = ssoSettings) {
  const store = new MemoryStore()
  await new SsoConfiguration(config, store).save(settings)
  return createServer({ config, store })
}

describe("OIDC login and direct LiteLLM JWT forwarding", () => {
  it("replaces environment OIDC settings with SSO configured in Settings", () => {
    assert.throws(
      () => loadConfig({ MOYAI_AUTH_MODE: "oidc", MOYAI_OIDC_ISSUER: idpIssuer, MOYAI_OIDC_CLIENT_ID: clientId }),
      /MOYAI_AUTH_MODE=accounts/,
    )
    assert.equal(
      loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: testSecret, LITELLM_API_URL: "http://gateway.example.test" }).litellmApiUrl,
      "http://gateway.example.test",
    )
    assert.throws(
      () => loadConfig({ MOYAI_AUTH_MODE: "accounts", LITELLM_API_URL: "http://gateway.example.test?team=a" }),
      /LITELLM_API_URL/,
    )
    assert.throws(
      () => loadConfig({ MOYAI_AUTH_MODE: "litellm", MOYAI_SESSION_SECRET: testSecret, LITELLM_API_URL: "http://gateway.example.test" }),
      /LITELLM_API_URL/,
    )
    const standalone = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: testSecret })
    assert.equal(standalone.litellmApiUrl, undefined)

    assert.throws(
      () => new OidcLogin({ ...oidcWithGatewayConfig, sessionSecret: "short" }, new MemoryStore()),
      /MOYAI_SESSION_SECRET/,
    )
    assert.throws(
      () => new OidcLogin({ ...oidcWithGatewayConfig, issuer: "http://idp.example.test" }, new MemoryStore()),
      /Issuer URL/,
    )
    assert.throws(() => new OidcLogin({ ...oidcWithGatewayConfig, clientId: " " }, new MemoryStore()), /client ID/)
  })

  it("requests the configured team claim scope only when advertised and not already requested", async (t) => {
    let supported: string[] | undefined = ["openid", "teams", "groups"]
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, `${idpIssuer}/.well-known/openid-configuration`)
      return Response.json({ ...discoveryDoc(), scopes_supported: supported })
    })
    const begin = async (scopes: string) => {
      const login = new OidcLogin({ ...oidcWithGatewayConfig, teamClaim: "teams", scopes }, new MemoryStore())
      return new URL((await login.begin()).url).searchParams.get("scope")
    }

    assert.equal(await begin("openid profile"), "openid profile teams")
    assert.equal(await begin("openid teams profile"), "openid teams profile")
    supported = ["openid", "groups"]
    assert.equal(await begin("openid profile"), "openid profile")
    supported = undefined
    assert.equal(await begin("openid profile"), "openid profile")
  })

  it("renews an expired token when a model request has a query string", async t => {
    const key = makeKeyPair("ES256", "query-renewal")
    let nonce = ""
    let refreshes = 0
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const refresh = (init?.body as URLSearchParams).get("grant_type") === "refresh_token"
        if (refresh) refreshes++
        const claims = baseClaims(nonce, Math.floor(Date.now() / 1000), refresh ? { nonce: undefined } : {})
        return Response.json({ id_token: signJwt(key, claims), refresh_token: "example-refresh" })
      }
      sent.push(url)
      return refreshes ? Response.json({ id: "done" })
        : Response.json({ error: { message: "Token Expired", type: "auth_error" } }, { status: 401 })
    })
    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    const { url, flow } = await login.begin()
    const params = new URL(url).searchParams
    nonce = params.get("nonce")!
    const user = await login.identify(await login.finish(flow, params.get("state"), "code"))
    const path = "/v1/chat/completions?user=a"
    const response = await login.request(user.id, path, { method: "POST", body: "{}" })
    assert.equal(response.status, 200)
    assert.equal(refreshes, 1)
    assert.deepEqual(sent, [gatewayUrl + path, gatewayUrl + path])
  })

  it("warns with the requested scopes when a verified sign-in has no usable team claim", async (t) => {
    const key = makeKeyPair("ES256", "missing-team")
    let nonce = ""
    let includeTeam = false
    const warn = t.mock.method(console, "warn", () => {})
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) {
        return Response.json({ ...discoveryDoc(), scopes_supported: ["openid", "groups"] })
      }
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const claims = baseClaims(nonce, Math.floor(Date.now() / 1000), { groups: includeTeam ? ["team-a"] : undefined })
        return Response.json({ id_token: signJwt(key, claims) })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const login = new OidcLogin({ ...oidcWithGatewayConfig, scopes: "openid profile" }, new MemoryStore())
    const signIn = async () => {
      const flow = await login.begin()
      const params = new URL(flow.url).searchParams
      nonce = params.get("nonce")!
      return login.identify(await login.finish(flow.flow, params.get("state"), "code"))
    }

    assert.equal((await signIn()).teamId, null)
    assert.equal(warn.mock.callCount(), 1)
    const warning = warn.mock.calls[0]?.arguments.join(" ") ?? ""
    assert.match(warning, /team claim "groups"/)
    assert.match(warning, /requested scopes: "openid profile groups"/)
    assert.doesNotMatch(warning, /alice@example\.test|oidc-user-1/)

    includeTeam = true
    assert.equal((await signIn()).teamId, "team-a")
    assert.equal(warn.mock.callCount(), 1)
  })

  for (const exchange of [false, true]) it(`keeps Slack linked across OIDC sign-in, browser logout and expiry (exchange=${exchange})`, async t => {
    const key = makeKeyPair("ES256", "slack-test")
    let now = Date.now()
    let nonce: string | null = null
    let renewable = false
    let refreshes = 0
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      assert.equal(url, `${idpIssuer}/oauth2/token`)
      if ((init?.body as URLSearchParams).get("grant_type") === "refresh_token") refreshes++
      const iat = Math.floor(now / 1000)
      return Response.json({ ...(renewable && { refresh_token: "example-refresh" }), id_token: signJwt(key, {
        iss: idpIssuer, sub: "slack-user", aud: clientId, nonce, iat, exp: iat + 3600, teams: ["team-a"],
      }) })
    })
    const store = new MemoryStore()
    const oidc = new OidcLogin({
      ...oidcWithGatewayConfig, litellmApiUrl: exchange ? gatewayUrl : undefined, teamClaim: "teams",
    }, store)
    const login = new AccountLogin(accountsConfig, store, {
      startPath: oidc.startPath, callbackPath: oidc.callbackPath, current: async () => oidc,
    })
    const signIn = async () => {
      const { url, flow } = await oidc.begin()
      const params = new URL(url).searchParams
      nonce = params.get("nonce")
      return oidc.finish(flow, params.get("state"), "code")
    }
    const original = await signIn()
    const user = await oidc.identify(original)
    const { revision } = await login.account(user.id)
    const keyName = "slack:sender:test:U1"
    const box = new SecretBox(accountsConfig.sessionSecret)
    await store.updateGatewayGrant(keyName, async () => box.seal(keyName, {
      linkId: "link", account: { userId: user.id, teamId: user.teamId, revision },
    }))
    const messages = new WorkspaceMessages({ id: "slack", name: "Slack" }, store, accountsConfig, {
      createSession: async () => { throw new Error("Unexpected session") },
      startTurn: async () => { throw new Error("Unexpected turn") },
      watchEvents: () => { throw new Error("Unexpected event watch") },
    }, login.senderLogin)
    assert.equal((await messages.profile("test", "U1"))?.account.revision, revision)

    // An expired, non-refreshable bearer must fail closed. Looking it up before
    // signing in again must not destroy the independent Slack link.
    if (exchange) {
      now += 3601_000
      await assert.rejects(oidc.identify(original), SignInRequired)
      assert.equal(await messages.profile("test", "U1"), undefined)
      assert.equal(await messages.isLinked("test", user.id), true)
      assert.equal(await messages.issueProfileLink("test", "U1", now + 60_000), undefined)
    }
    const replacement = await signIn()
    const latest = await login.account(user.id)
    assert.notEqual(latest.revision, revision)
    assert.equal((await messages.profile("test", "U1"))?.account.revision, latest.revision)
    // The earlier browser session stays signed in across the new sign-in, even after its tokens expired.
    assert.equal((await oidc.identify(original)).id, user.id)
    assert.equal(await login.hasActiveGrant(user.id, revision), false)

    await login.logout(replacement)
    await assert.rejects(oidc.identify(replacement), SignInRequired)
    await assert.rejects(oidc.identify(original), SignInRequired)
    await assert.rejects(login.account(user.id), SignInRequired)
    assert.equal((await messages.profile("test", "U1"))?.account.revision, latest.revision)
    const next = await signIn()
    await login.logout(replacement)
    assert.equal((await oidc.identify(next)).id, user.id)
    // A sign-in after logout does not revive sessions the logout ended.
    await assert.rejects(oidc.identify(original), SignInRequired)
    now += 8 * 86400 * 1000
    await assert.rejects(oidc.identify(next), SignInRequired)
    assert.equal(await messages.isLinked("test", user.id), true)
    assert.equal((await messages.profile("test", "U1"))?.linkId, exchange ? undefined : "link")
    renewable = exchange
    const fresh = await signIn()
    now += 90 * 86400 * 1000
    await assert.rejects(oidc.identify(fresh), SignInRequired)
    assert.equal(refreshes, 0)
    assert.equal((await messages.profile("test", "U1"))?.linkId, "link")
    assert.equal(refreshes, exchange ? 1 : 0)
    await assert.rejects(oidc.identify(fresh), SignInRequired)
    await login.revokeGrant(fresh)
    await signIn()
    assert.equal(await messages.isLinked("test", user.id), false, "explicit revocation breaks continuity")
  })

  it("keeps other browsers signed in across a new sign-in and heals them after token expiry", async (t) => {
    const key = makeKeyPair("ES256", "ec-browsers")
    let now = Date.now()
    let nonce: string | null = null
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/revoke`) return new Response(null, { status: 200 })
      assert.equal(url, `${idpIssuer}/oauth2/token`)
      const iat = Math.floor(now / 1000)
      // A short-lived, non-refreshable bearer, as issued by an IdP without the refresh grant.
      return Response.json({ id_token: signJwt(key, baseClaims(nonce ?? "", iat, { iat, exp: iat + 3600 })) })
    })
    const store = new MemoryStore()
    const oidc = new OidcLogin(oidcWithGatewayConfig, store)
    const signIn = async () => {
      const { url, flow } = await oidc.begin()
      const params = new URL(url).searchParams
      nonce = params.get("nonce")
      return oidc.finish(flow, params.get("state"), "code")
    }

    // A second browser signs in without ending the first browser's session.
    const laptop = await signIn()
    const user = await oidc.identify(laptop)
    const phone = await signIn()
    assert.equal((await oidc.identify(laptop)).id, user.id)
    assert.equal((await oidc.identify(phone)).id, user.id)

    // When the non-refreshable bearer expires every browser signs out, and one new sign-in heals them all.
    now += 3601_000
    await assert.rejects(oidc.identify(laptop), SignInRequired)
    await assert.rejects(oidc.identify(phone), SignInRequired)
    const tablet = await signIn()
    assert.equal((await oidc.identify(laptop)).id, user.id)
    assert.equal((await oidc.identify(phone)).id, user.id)
    assert.equal((await oidc.identify(tablet)).id, user.id)

    // Logging out of any browser ends every session, and a later sign-in does not revive them.
    await oidc.logout(phone)
    await assert.rejects(oidc.identify(laptop), SignInRequired)
    await assert.rejects(oidc.identify(tablet), SignInRequired)
    const fresh = await signIn()
    await assert.rejects(oidc.identify(laptop), SignInRequired)
    await assert.rejects(oidc.identify(tablet), SignInRequired)
    assert.equal((await oidc.identify(fresh)).id, user.id)

    // Retained cookies keep their own 7-day deadline instead of inheriting a later sign-in's deadline.
    now += 6 * 86400 * 1000
    const later = await signIn()
    assert.equal((await oidc.identify(fresh)).id, user.id)
    assert.equal((await oidc.identify(later)).id, user.id)
    now += 2 * 86400 * 1000
    const newest = await signIn()
    await assert.rejects(oidc.identify(fresh), SignInRequired)
    assert.equal((await oidc.identify(later)).id, user.id)
    assert.equal((await oidc.identify(newest)).id, user.id)
  })

  it("verifies RS256 and ES256 ID tokens, handles JWKS key rotation, and rejects bad claims", async (t) => {
    const rsaKey = makeKeyPair("RS256", "rsa-1")
    const ecKey = makeKeyPair("ES256", "ec-2")
    let jwksKeys: Record<string, unknown>[] = [rsaKey.jwk]
    let jwksFetches = 0
    let issuedIdToken = ""
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      assert.equal(init?.redirect, "error")
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) {
        jwksFetches++
        return Response.json({ keys: jwksKeys })
      }
      if (url === `${idpIssuer}/oauth2/token`) {
        return Response.json({ id_token: issuedIdToken, access_token: "opaque-token" })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)

    const flow1 = await login.begin()
    const params1 = new URL(flow1.url).searchParams
    assert.equal(params1.get("code_challenge_method"), "S256")
    assert.equal(params1.get("redirect_uri"), callback)
    assert.equal(params1.get("audience"), "litellm-gateway")
    assert.ok(params1.get("scope")?.includes("openid"))

    const nowSec = Math.floor(now / 1000)
    const nonce1 = params1.get("nonce")!
    const state1 = params1.get("state")!

    // Reject wrong state or mismatched flow cookie.
    await assert.rejects(login.finish(flow1.flow, "wrong-state", "code-1"), SignInRequired)
    await assert.rejects(login.finish(undefined, state1, "code-1"), SignInRequired)

    // Reject alg=none, wrong issuer, wrong audience, multi-aud without matching azp, expired exp, wrong nonce.
    const badTokens = [
      signJwt(rsaKey, baseClaims(nonce1, nowSec), { alg: "none" }),
      signJwt(rsaKey, baseClaims(nonce1, nowSec, { iss: "https://evil.example.test" })),
      signJwt(rsaKey, baseClaims(nonce1, nowSec, { aud: "other-client" })),
      signJwt(rsaKey, baseClaims(nonce1, nowSec, { aud: [clientId, "other"], azp: "other" })),
      signJwt(rsaKey, baseClaims(nonce1, nowSec, { exp: nowSec - 120 })),
      signJwt(rsaKey, baseClaims("wrong-nonce", nowSec)),
    ]
    for (const bad of badTokens) {
      issuedIdToken = bad
      await assert.rejects(login.finish(flow1.flow, state1, "code-1"), SignInRequired)
    }

    // Valid RS256 ID token succeeds and extracts deterministic teamId independent of group order.
    issuedIdToken = signJwt(rsaKey, baseClaims(nonce1, nowSec, { groups: ["eng-platform", "all-staff"] }))
    const session1 = await login.finish(flow1.flow, state1, "code-1")
    const user1 = await login.identify(session1)
    assert.equal(user1.email, "alice@example.test")
    assert.equal(user1.name, "Alice Example")
    assert.equal(user1.teamId, "all-staff")

    // Simulate IdP rotating to ES256 key and permuting group order -> same user.id and teamId.
    now += 15_000
    jwksKeys = [ecKey.jwk]
    const flow2 = await login.begin()
    const params2 = new URL(flow2.url).searchParams
    issuedIdToken = signJwt(ecKey, baseClaims(params2.get("nonce")!, Math.floor(now / 1000), { groups: ["all-staff", "eng-platform"] }))
    const fetchesBefore = jwksFetches
    const session2 = await login.finish(flow2.flow, params2.get("state"), "code-2")
    assert.equal(jwksFetches, fetchesBefore + 1)
    const user2 = await login.identify(session2)
    assert.equal(user2.id, user1.id)
    assert.equal(user2.teamId, user1.teamId)
  })

  it("forwards IdP JWT directly to LiteLLM without /token exchange or x-litellm-team-id, and refreshes once concurrently", async (t) => {
    const key = makeKeyPair("ES256", "ec-1")
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    let idpRefreshCount = 0
    const gatewayRequests: Array<{ url: string; auth: string | null; teamHeader: string | null }> = []
    const metadataRequests: Array<string | null> = []

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)
    const gateway = new LiteLLMGateway(accountsConfig, login)

    let expectedNonce = ""
    let accessJwt1 = ""
    let accessJwt2 = ""

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      assert.equal(init?.redirect, "error")
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const nowSec = Math.floor(now / 1000)
        if (body.get("grant_type") === "authorization_code") {
          const headers = new Headers(init?.headers)
          const expectedBasic = `Basic ${Buffer.from("moyai-web-client:test-client-value").toString("base64")}`
          assert.equal(headers.get("authorization"), expectedBasic)
          assert.equal(body.get("client_secret"), null)
          accessJwt1 = signJwt(key, {
            iss: idpIssuer, sub: "oidc-user-1", aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["all-staff"],
          })
          return Response.json({
            id_token: signJwt(key, baseClaims(expectedNonce, nowSec)),
            access_token: accessJwt1,
            refresh_token: "oidc-refresh-1",
            expires_in: 600,
          })
        }
        assert.equal(body.get("grant_type"), "refresh_token")
        idpRefreshCount++
        if (idpRefreshCount === 1) {
          assert.equal(body.get("refresh_token"), "oidc-refresh-1")
          accessJwt2 = signJwt(key, {
            iss: idpIssuer, sub: "oidc-user-1", aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["all-staff"],
          })
          return Response.json({
            id_token: signJwt(key, baseClaims("ignored-on-refresh", nowSec)),
            access_token: accessJwt2,
            refresh_token: "oidc-refresh-2",
            expires_in: 600,
          })
        }
        // Second refresh attempts a team change -> must be refused.
        return Response.json({
          id_token: signJwt(key, baseClaims("ignored", nowSec, { groups: ["other-team"] })),
          access_token: signJwt(key, {
            iss: idpIssuer, sub: "oidc-user-1", aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["other-team"],
          }),
          refresh_token: "oidc-refresh-3",
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        assert.notEqual(url, `${gatewayUrl}/token`)
        assert.notEqual(url, `${gatewayUrl}/register`)
        const headers = new Headers(init?.headers)
        if (url === `${gatewayUrl}/model/info`) {
          metadataRequests.push(headers.get("authorization"))
          return Response.json({ data: [{ model_name: "claude-opus-4-6", model_info: { mode: "chat" } }] })
        }
        gatewayRequests.push({
          url,
          auth: headers.get("authorization"),
          teamHeader: headers.get("x-litellm-team-id"),
        })
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const flow = await login.begin()
    const params = new URL(flow.url).searchParams
    expectedNonce = params.get("nonce")!
    const session = await login.finish(flow.flow, params.get("state"), "auth-code-1")
    const user = await login.identify(session)

    // Model discovery may also hit /v1/model/info for auto-router metadata; assert on listings only.
    const listings = () => gatewayRequests.filter((r) => r.url.endsWith("/v1/models"))

    // Initial request uses accessJwt1 with Bearer auth and no x-litellm-team-id header.
    const models = await gateway.listModels(user.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])
    assert.equal(listings()[0]?.auth, `Bearer ${accessJwt1}`)
    assert.equal(listings()[0]?.teamHeader, null)

    // Advance past renewAt -> concurrent callers share a single OIDC refresh_token call.
    now += 550_000
    await Promise.all([gateway.listModels(user.id), gateway.listModels(user.id)])
    assert.equal(idpRefreshCount, 1)
    assert.equal(listings()[1]?.auth, `Bearer ${accessJwt2}`)
    assert.equal(listings().length, 2)
    assert.deepEqual(metadataRequests, [`Bearer ${accessJwt1}`, `Bearer ${accessJwt2}`])

    // Advance again -> changed team claim in refreshed ID token invalidates the grant.
    now += 550_000
    await assert.rejects(gateway.listModels(user.id), SignInRequired)
  })

  it("caches service-account MCP discovery only while the SSO grant is valid", async t => {
    const config = { ...accountsConfig, litellmApiUrl: undefined, litellmSeedBase: gatewayUrl, litellmApiKey: "<API_KEY>" }
    const key = makeKeyPair("ES256", "service-discovery")
    let nonce = ""
    let discoveries = 0
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === idpIssuer + "/.well-known/openid-configuration") return Response.json(discoveryDoc())
      if (url === idpIssuer + "/oauth2/jwks") return Response.json({ keys: [key.jwk] })
      if (url === idpIssuer + "/oauth2/token") {
        return Response.json({ id_token: signJwt(key, baseClaims(nonce, Math.floor(Date.now() / 1000))) })
      }
      assert.equal(String(url), gatewayUrl + "/mcp")
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + config.litellmApiKey)
      discoveries++
      const { id } = JSON.parse(String(init?.body))
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } })
    })
    const server = await serverWithSso(config)
    t.after(() => server.close())
    const { app, store } = server
    const settings = new GatewaySettings(config, store)
    const sso = new SsoConfiguration(config, store, settings)
    const oidc = (await sso.login())!
    const login = new AccountLogin(config, store, {
      startPath: oidc.startPath, callbackPath: oidc.callbackPath, current: () => sso.login(),
    }, settings)
    const gateway = new LiteLLMGateway(config, login, settings)
    const start = await oidc.begin()
    const params = new URL(start.url).searchParams
    nonce = params.get("nonce")!
    const cookie = await oidc.finish(start.flow, params.get("state"), "example-code")
    const { id: userId } = await oidc.identify(cookie)
    const session = await server.orchestrator.createSession({ userId })
    const sandboxId = "discovery-sandbox"
    await store.updateSession(session.id, { sandboxId })
    const run = await store.createRun({
      id: "service-discovery", sessionId: session.id, operationKey: "discovery", status: "running", prompt: "list tools",
      initiatorUserId: userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace", true)
    const list = (id: number) => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: "Bearer " + access.gatewayMcpToken },
      payload: { jsonrpc: "2.0", id, method: "tools/list" },
    })
    for (const id of [1, 2]) {
      const response = await list(id)
      assert.equal(response.statusCode, 200, response.body)
      assert.deepEqual(response.json(), { jsonrpc: "2.0", id, result: { tools: [] } })
    }
    assert.equal(discoveries, 1)
    assert.equal(await oidc.freshRequestIdentity(userId, "stale-revision"), undefined)

    const purpose = `oidc-grant:${userId}`
    const grant = oidc.open<object>(purpose, await store.getGatewayGrant(userId))
    assert.ok(grant)
    await store.updateGatewayGrant(userId, async () => oidc.seal(purpose, { ...grant, awaitingSignIn: true }))
    assert.equal((await list(3)).statusCode, 401)
    assert.equal(discoveries, 1)
  })

  it("binds management to the live SSO turn and rechecks the gateway role before writes", async t => {
    const key = makeKeyPair("RS256", "management")
    let nonce = ""
    let bearer = ""
    let role = "internal_user"
    let connected: boolean | undefined = false
    let scanResponse = () => Response.json({ detail: "Security scanning is not configured", headers: { cookie: "internal-only" } }, { status: 503 })
    const artifact = { artifact_id: crypto.randomUUID(), title: "Release", visibility: "private", updated_at: null, can_edit: false }
    const selectors: string[] = []
    const writes: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === idpIssuer + "/.well-known/openid-configuration") return Response.json(discoveryDoc())
      if (url === idpIssuer + "/oauth2/jwks") return Response.json({ keys: [key.jwk] })
      if (url === idpIssuer + "/oauth2/token") {
        bearer = signJwt(key, baseClaims(nonce, Math.floor(Date.now() / 1000)))
        return Response.json({ id_token: bearer })
      }
      assert.ok(bearer && new Headers(init?.headers).get("authorization") === "Bearer " + bearer)
      if (url === gatewayUrl + "/user/info?admin_mcp=true") {
        return Response.json({ user_info: { user_role: role, user_id: "alice" }, keys: ["not-for-models"] })
      }
      if (url.startsWith(gatewayUrl + "/artifact/list?")) return Response.json({ artifacts: [artifact], next_offset: null })
      if (url === gatewayUrl + "/artifact/" + artifact.artifact_id) {
        if (init?.method === "PATCH") return Response.json({ detail: "not-for-models" }, { status: 403 })
        return Response.json({ ...artifact, source: { format: "html", content: "<h1>Release</h1>" } })
      }
      if (url === gatewayUrl + "/v1/mcp/server" && !init?.method) {
        return Response.json([
          { server_id: "docs", auth_type: "none" },
          { server_id: "notes", auth_type: "oauth2", oauth2_flow: "authorization_code" },
          { server_id: "mail", alias: "Artifacts", is_byok: true, has_user_credential: false },
          { server_id: "unapproved", approval_status: "pending_review" },
          { server_id: "missing" },
        ])
      }
      if (url === gatewayUrl + "/v1/mcp/user-env-vars/status") return Response.json([{ server_id: "missing", missing_count: 1 }])
      if (url.endsWith("/mcp/user-credentials") && connected === undefined) return new Response(null, { status: 404 })
      if (url === gatewayUrl + "/v1/mcp/user-credentials") return Response.json(connected ? [{ server_id: "notes", has_credential: true }] : [])
      if (url === gatewayUrl + "/mcp") {
        const selected = new Headers(init?.headers).get("x-mcp-servers")!
        selectors.push(selected)
        return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: selected.split(",").map(name => ({ name })) } })
      }
      if (url === gatewayUrl + "/skill-hub/submissions/pending/scan") return scanResponse()
      writes.push(url.slice(gatewayUrl.length))
      if (url === gatewayUrl + "/v1/mcp/server/mail/user-credential") {
        assert.deepEqual(JSON.parse(String(init?.body)), { credential: "example-value", save: true })
        return Response.json({ server_id: "mail", has_credential: true, credential: "example-value" })
      }
      if (url === gatewayUrl + "/v1/mcp/server/register") {
        return Response.json({ server_id: "calendar", approval_status: "pending_review" }, { status: 201 })
      }
      if (url === gatewayUrl + "/v1/mcp/server") {
        return Response.json({ server_id: "calendar", approval_status: "active", credentials: { value: "not-for-models" } }, { status: 201 })
      }
      if (url === gatewayUrl + "/skill-hub/skills/upload") {
        assert.ok(init?.body instanceof FormData && init.body.get("file") instanceof Blob)
        return Response.json({ submission_id: "pending", status: "pending_review" })
      }
      assert.equal(init?.method, "DELETE")
      return new Response(null, { status: 204 })
    })
    const server = await serverWithSso(accountsConfig)
    t.after(() => server.close())
    const { store, app } = server
    const settings = new GatewaySettings(accountsConfig, store)
    const sso = new SsoConfiguration(accountsConfig, store, settings)
    const oidc = (await sso.login())!
    const login = new AccountLogin(accountsConfig, store, {
      startPath: oidc.startPath, callbackPath: oidc.callbackPath, current: () => sso.login(),
    }, settings)
    const gateway = new LiteLLMGateway(accountsConfig, login, settings)
    const start = await oidc.begin()
    const params = new URL(start.url).searchParams
    nonce = params.get("nonce")!
    const cookie = await oidc.finish(start.flow, params.get("state"), "example-code")
    const { id: userId } = await oidc.identify(cookie)
    const session = await server.orchestrator.createSession({ userId })
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: userId, initiatorSource: "web",
      id: "live", sessionId: session.id, operationKey: "one", status: "running", prompt: "hello",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace", true)
    assert.ok(access.skills?.management)
    assert.equal((await gateway.runnerAccess(userId, run.id, "trace", false)).skills, undefined)
    const call = (payload: object, token = access.skills!.management!) => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/management", payload, headers: { authorization: "Bearer " + token },
    })
    const discovery = { group: "discover" }
    for (const token of [access.gatewayApiKey, access.skills.token, access.gatewayMcpToken!]) {
      assert.equal((await call(discovery, token)).statusCode, 401)
    }
    const browser = (payload: object) => app.inject({
      method: "POST", url: "/api/management", payload, cookies: { [login.sessionCookie]: cookie },
    })
    assert.equal((await app.inject({ method: "POST", url: "/api/management", payload: discovery })).statusCode, 401)
    const library = "/api/artifacts"
    const cookies = { [login.sessionCookie]: cookie }
    assert.equal((await app.inject({ method: "GET", url: library })).statusCode, 401)
    const listing = await app.inject({ method: "GET", url: library, cookies })
    assert.deepEqual(listing.json().artifacts, [{ ...artifact, in_explore: false, shared_with: [] }])
    const url = library + "/" + artifact.artifact_id
    const opened = await app.inject({ method: "GET", url, cookies })
    assert.equal(opened.json().source.content, "<h1>Release</h1>")
    assert.match(String(opened.headers["cache-control"]), /no-store/)
    const denied = await app.inject({ method: "PATCH", url, cookies, payload: { visibility: "team", expected_updated_at: new Date().toISOString() } })
    assert.equal(denied.statusCode, 403)
    assert.doesNotMatch(denied.body, /not-for-models/)
    const member = await call(discovery)
    assert.deepEqual((await browser(discovery)).json(), member.json())
    assert.equal(member.statusCode, 200)
    assert.ok(member.json().skills.includes("upload"))
    assert.doesNotMatch(member.body, /not-for-models|delete|approve/)
    assert.ok(member.json().mcp.includes("request"))
    assert.ok(!member.json().mcp.includes("create"))
    const create = { group: "mcp", operation: { action: "create", server: { server_name: "calendar", url: "https://example.org/mcp" } } }
    assert.equal((await call(create)).statusCode, 403)
    const save = (payload: object) => app.inject({
      method: "PUT", url: "/api/integrations/mcps/mail/credential", payload, cookies: { [login.sessionCookie]: cookie },
    })
    assert.equal((await save({ credential: "example-value", user_id: "other" })).statusCode, 400)
    assert.deepEqual((await save({ credential: "example-value" })).json(), { saved: true })
    const submit = { ...create, operation: { ...create.operation, action: "request" } }
    assert.equal((await call(submit)).json().approval_status, "pending_review")
    const list = () => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp", payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      headers: { authorization: "Bearer " + access.gatewayMcpToken },
    })
    const native = [{ name: "a7f1c3d2-8e4b-4a9e-9c2f-3b5d7e1f4a8c" }, { name: "5ff0a778-1048-57e6-94bc-2ae2e0f2979d" }]
    assert.deepEqual((await list()).json().result.tools, [{ name: "docs" }, ...native])
    connected = true
    assert.deepEqual((await list()).json().result.tools, [{ name: "docs" }, { name: "notes" }, ...native])
    connected = undefined
    assert.deepEqual((await list()).json().result.tools, [{ name: "docs" }, { name: "notes" }, ...native])
    assert.ok(selectors.every(value => !value.toLowerCase().includes("artifacts")))
    const upload = { group: "skills", operation: { action: "upload", archive: { markdown: "---\nname: notes\ndescription: Notes\n---\nTake notes." } } }
    assert.equal((await call(upload)).json().status, "pending_review")
    const remove = { group: "skills", operation: { action: "delete", name: "notes" } }
    assert.equal((await browser(remove)).statusCode, 403)
    role = "proxy_admin"
    const scan = { group: "skills", operation: { action: "scan_submission", submission_id: "pending" } }
    const unavailable = await call(scan)
    assert.equal(unavailable.statusCode, 503)
    assert.deepEqual(unavailable.json(), { error: "Gateway rejected the action.", detail: "Security scanning is not configured" })
    scanResponse = () => Response.json({ detail: "Cookie: auth=private-value" }, { status: 502 })
    const unsafe = await call(scan)
    assert.equal(unsafe.statusCode, 502)
    assert.deepEqual(unsafe.json(), { error: "Gateway rejected the action." })
    scanResponse = () => new Response("x".repeat(5000), { status: 504 })
    const oversized = await call(scan)
    assert.equal(oversized.statusCode, 504)
    assert.deepEqual(oversized.json(), { error: "Gateway rejected the action." })
    const admin = (await call(discovery)).json()
    assert.deepEqual((await browser(discovery)).json(), admin)
    assert.ok(admin.skills.includes("delete"))
    assert.ok(admin.mcp.includes("create"))
    assert.ok(!admin.mcp.includes("request"))
    const registered = await call(create)
    assert.equal(registered.json().status, "registered")
    assert.match(registered.json().message, /unverified/)
    assert.doesNotMatch(registered.body, /not-for-models/)
    const check = { group: "mcp", operation: { action: "tools", server_id: "calendar" } }
    assert.equal((await call(check)).json().status, "no_tools_available")
    assert.equal((await call(submit)).statusCode, 403)
    role = "internal_user_viewer"
    assert.equal((await save({ credential: "example-value" })).statusCode, 403)
    assert.equal((await call(remove)).statusCode, 403)
    assert.equal((await call(upload)).statusCode, 403)
    role = "proxy_admin"
    assert.equal((await call(remove)).json().status, "success")
    assert.equal((await call({ group: "skills", operation: { action: "delete", name: "../invalid" } })).statusCode, 400)
    // A same-account login rotates the credential but preserves this run's grant.
    const renewed = await oidc.begin()
    const nextParams = new URL(renewed.url).searchParams
    nonce = nextParams.get("nonce")!
    await oidc.finish(renewed.flow, nextParams.get("state"), "renewed-code")
    assert.equal((await call(discovery)).statusCode, 200)
    assert.equal((await call(check)).json().status, "no_tools_available")
    await store.updateRun(run.id, { status: "completed" })
    assert.equal((await call(remove)).statusCode, 403)
    assert.deepEqual(writes, ["/v1/mcp/server/mail/user-credential", "/v1/mcp/server/register", "/skill-hub/skills/upload", "/v1/mcp/server", "/skill-hub/skills/notes"])
  })

  it("wires OIDC start, callback, session isolation, relay, and browser logout in createServer()", async (t) => {
    const key = makeKeyPair("RS256", "rsa-e2e")
    const revokedTokens: string[] = []
    let nextNonce = ""
    let nextSub = "alice-sub"
    let nextGroup = "team-alpha"

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const nowSec = Math.floor(Date.now() / 1000)
        return Response.json({
          id_token: signJwt(key, baseClaims(nextNonce, nowSec, { sub: nextSub, groups: [nextGroup] })),
          access_token: "opaque-access",
          refresh_token: `refresh-${nextSub}`,
        })
      }
      if (url === `${idpIssuer}/oauth2/revoke`) {
        const body = init?.body as URLSearchParams
        revokedTokens.push(body.get("token") ?? "")
        return new Response(null, { status: 200 })
      }
      if (url === `${gatewayUrl}/v1/models`) {
        const headers = new Headers(init?.headers)
        assert.ok(headers.get("authorization")?.startsWith("Bearer "))
        assert.equal(headers.get("x-litellm-team-id"), null)
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const server = await serverWithSso(accountsConfig)
    try {
      // Unauthenticated requests are rejected, discovery stays public, dev login is disabled.
      const unauth = await server.app.inject({ method: "GET", url: "/api/me" })
      assert.equal(unauth.statusCode, 401)
      const cfg = await server.app.inject({ method: "GET", url: "/api/auth/config" })
      assert.equal(cfg.statusCode, 200)
      assert.equal(cfg.json().mode, "accounts")
      assert.equal(cfg.json().ssoSignIn, true)
      const devLoginUnauth = await server.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "x@y.test" } })
      assert.equal(devLoginUnauth.statusCode, 401)

      // Foreign origin mutation is rejected.
      const csrf = await server.app.inject({
        method: "POST",
        url: "/api/auth/oidc/start",
        headers: { origin: "https://evil.example.test" },
      })
      assert.equal(csrf.statusCode, 403)

      // Sign in as Alice.
      const start1 = await server.app.inject({ method: "POST", url: "/api/auth/oidc/start" })
      assert.equal(start1.statusCode, 200)
      const authUrl1 = new URL(start1.json().url)
      nextNonce = authUrl1.searchParams.get("nonce")!
      const flowCookie1 = start1.cookies.find((c) => c.name === "__Host-moyai_oidc_login")!
      assert.ok(flowCookie1)

      const cb1 = await server.app.inject({
        method: "GET",
        url: `/auth/oidc/callback?code=code-alice&state=${encodeURIComponent(authUrl1.searchParams.get("state")!)}`,
        cookies: { [flowCookie1.name]: flowCookie1.value },
      })
      assert.equal(cb1.statusCode, 303)
      assert.equal(cb1.headers.location, "/")
      const sessionCookie1 = cb1.cookies.find((c) => c.name === "__Host-moyai_session")!
      assert.ok(sessionCookie1)

      const me1 = await server.app.inject({
        method: "GET",
        url: "/api/me",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
      })
      assert.equal(me1.statusCode, 200)
      assert.equal(me1.json().user.teamId, "team-alpha")

      const devLoginAuth = await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
        payload: { email: "x@y.test" },
      })
      assert.equal(devLoginAuth.statusCode, 403)

      // Models endpoint forwards the ID token (since access_token was opaque) to LiteLLM.
      const modelsRes = await server.app.inject({
        method: "GET",
        url: "/api/models",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
      })
      assert.equal(modelsRes.statusCode, 200)
      assert.deepEqual(modelsRes.json().models.map((m: { id: string }) => m.id), ["claude-opus-4-6"])

      // Create a session as Alice, then sign in as Bob and verify Bob cannot access Alice's session.
      const created = await server.app.inject({
        method: "POST",
        url: "/api/sessions",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
        payload: { harnessId: "claude-code", modelId: "claude-opus-4-6", title: "Alice private" },
      })
      assert.equal(created.statusCode, 201)
      const aliceSessionId = created.json().session.id

      nextSub = "bob-sub"
      nextGroup = "team-beta"
      const start2 = await server.app.inject({ method: "POST", url: "/api/auth/oidc/start" })
      const authUrl2 = new URL(start2.json().url)
      nextNonce = authUrl2.searchParams.get("nonce")!
      const flowCookie2 = start2.cookies.find((c) => c.name === "__Host-moyai_oidc_login")!
      const cb2 = await server.app.inject({
        method: "GET",
        url: `/auth/oidc/callback?code=code-bob&state=${encodeURIComponent(authUrl2.searchParams.get("state")!)}`,
        cookies: { [flowCookie2.name]: flowCookie2.value },
      })
      const sessionCookie2 = cb2.cookies.find((c) => c.name === "__Host-moyai_session")!
      const forbidden = await server.app.inject({
        method: "GET",
        url: `/api/sessions/${aliceSessionId}`,
        cookies: { [sessionCookie2.name]: sessionCookie2.value },
      })
      assert.equal(forbidden.statusCode, 404)

      // Logout invalidates Alice’s browser session without revoking her delegated grant.
      const logout = await server.app.inject({
        method: "POST",
        url: "/api/auth/logout",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
      })
      assert.equal(logout.statusCode, 200)
      assert.deepEqual(revokedTokens, [])

      const afterLogout = await server.app.inject({
        method: "GET",
        url: "/api/me",
        cookies: { [sessionCookie1.name]: sessionCookie1.value },
      })
      assert.equal(afterLogout.statusCode, 401)
    } finally {
      await server.close()
    }
  })

  it("keeps a signed-in browser working when the same person signs in from another browser in createServer()", async (t) => {
    const key = makeKeyPair("RS256", "rsa-two-browsers")
    let nextNonce = ""
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const nowSec = Math.floor(Date.now() / 1000)
        return Response.json({
          id_token: signJwt(key, baseClaims(nextNonce, nowSec, { groups: ["team-alpha"] })),
          access_token: "opaque-access",
          refresh_token: "refresh-alice",
        })
      }
      if (url === `${idpIssuer}/oauth2/revoke`) return new Response(null, { status: 200 })
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const server = await serverWithSso(accountsConfig)
    try {
      const signIn = async (existing?: { name: string; value: string }) => {
        const start = await server.app.inject({ method: "POST", url: "/api/auth/oidc/start" })
        assert.equal(start.statusCode, 200)
        const authUrl = new URL(start.json().url)
        nextNonce = authUrl.searchParams.get("nonce")!
        const flowCookie = start.cookies.find((c) => c.name === "__Host-moyai_oidc_login")!
        const cookies: Record<string, string> = { [flowCookie.name]: flowCookie.value }
        if (existing) cookies[existing.name] = existing.value
        const cb = await server.app.inject({
          method: "GET",
          url: `/auth/oidc/callback?code=code&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
          cookies,
        })
        assert.equal(cb.statusCode, 303)
        assert.equal(cb.headers.location, "/")
        return cb.cookies.find((c) => c.name === "__Host-moyai_session")!
      }
      const me = (cookie: { name: string; value: string }) =>
        server.app.inject({ method: "GET", url: "/api/me", cookies: { [cookie.name]: cookie.value } })

      // Sign in from a first browser.
      const browser1 = await signIn()
      assert.equal((await me(browser1)).statusCode, 200)

      // Signing in from a second browser must not sign the first browser out.
      const browser2 = await signIn()
      assert.notEqual(browser1.value, browser2.value)
      const first = await me(browser1)
      assert.equal(first.statusCode, 200)
      assert.equal(first.json().user.email, "alice@example.test")
      assert.equal((await me(browser2)).statusCode, 200)

      // Re-signing in on browser 1 while sending its existing session cookie keeps the new session
      // and browser 2 signed in, drops the replaced cookie, and does not evict browser 2 after churn.
      let currentBrowser1 = browser1
      for (let i = 0; i < 12; i++) {
        const previous = currentBrowser1
        currentBrowser1 = await signIn(previous)
        assert.equal((await me(currentBrowser1)).statusCode, 200)
        assert.equal((await me(previous)).statusCode, 401)
      }
      assert.equal((await me(browser2)).statusCode, 200)

      // Logging out from either browser ends both sessions.
      const logout = await server.app.inject({
        method: "POST",
        url: "/api/auth/logout",
        cookies: { [browser2.name]: browser2.value },
      })
      assert.equal(logout.statusCode, 200)
      assert.equal((await me(currentBrowser1)).statusCode, 401)
      assert.equal((await me(browser2)).statusCode, 401)

      // A fresh sign-in works and does not revive the logged-out sessions.
      const browser3 = await signIn()
      assert.equal((await me(browser3)).statusCode, 200)
      assert.equal((await me(currentBrowser1)).statusCode, 401)
    } finally {
      await server.close()
    }
  })

  it("supports standalone OIDC mode without LITELLM_API_URL", async (t) => {
    const key = makeKeyPair("ES256", "ec-standalone")
    let expectedNonce = ""
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        return Response.json({ id_token: signJwt(key, baseClaims(expectedNonce, Math.floor(Date.now() / 1000))) })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const standaloneConfig = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts",
      MOYAI_PUBLIC_URL: publicUrl,
      MOYAI_SESSION_SECRET: testSecret,
      MOYAI_TEMPORAL_ENABLED: "false",
    })
    const server = await serverWithSso(standaloneConfig, { issuer: idpIssuer, clientId })
    try {
      const start = await server.app.inject({ method: "POST", url: "/api/auth/oidc/start" })
      const authUrl = new URL(start.json().url)
      expectedNonce = authUrl.searchParams.get("nonce")!
      const flowCookie = start.cookies.find((c) => c.name === "__Host-moyai_oidc_login")!
      const cb = await server.app.inject({
        method: "GET",
        url: `/auth/oidc/callback?code=code-1&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
        cookies: { [flowCookie.name]: flowCookie.value },
      })
      assert.equal(cb.statusCode, 303)
      const sessionCookie = cb.cookies.find((c) => c.name === "__Host-moyai_session")!
      const me = await server.app.inject({
        method: "GET",
        url: "/api/me",
        cookies: { [sessionCookie.name]: sessionCookie.value },
      })
      assert.equal(me.statusCode, 200)
      assert.equal(me.json().user.email, "alice@example.test")
      assert.equal(me.json().user.teamId, "all-staff")
    } finally {
      await server.close()
    }
  })

  for (const offlineAccess of [true, false]) it(`preserves the refresh token on same-account re-login with offline_access ${offlineAccess ? "requested" : "not requested"}`, async (t) => {
    const key = makeKeyPair("ES256", "ec-reauth")
    const storedToken = ["stored", "refresh", "fixture"].join("-")
    let now = Date.now()
    let nonce = ""
    let revoked = 0
    let refreshed = 0
    t.mock.method(Date, "now", () => now)
    const warn = t.mock.method(console, "warn", () => {})
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/revoke`) {
        revoked++
        return new Response(null, { status: 200 })
      }
      assert.equal(url, `${idpIssuer}/oauth2/token`)
      const body = init?.body as URLSearchParams
      const claims = baseClaims(nonce, Math.floor(now / 1000))
      if (body.get("grant_type") === "refresh_token") {
        assert.equal(body.get("refresh_token"), storedToken)
        refreshed++
        return Response.json({ id_token: signJwt(key, claims) })
      }
      return Response.json({
        id_token: signJwt(key, claims),
        ...(body.get("code") === "first" && { refresh_token: storedToken }),
      })
    })
    const login = new OidcLogin({
      ...oidcWithGatewayConfig,
      ...(offlineAccess ? {} : { scopes: "openid profile email" }),
    }, new MemoryStore())
    async function signIn(code: string) {
      const flow = await login.begin()
      const params = new URL(flow.url).searchParams
      assert.equal(params.get("scope")?.split(" ").includes("offline_access"), offlineAccess)
      nonce = params.get("nonce")!
      return login.finish(flow.flow, params.get("state"), code)
    }

    await signIn("first")
    now += 120_000
    const session = await signIn("second")
    assert.equal(revoked, 0, "must not revoke the existing refresh token")

    now += 430_000
    await login.identify(session)
    assert.equal(refreshed, 0, "must not refresh at the first sign-in's renewal deadline")

    now += 120_000
    const user = await login.identify(session)
    assert.equal(user.email, "alice@example.test")
    assert.equal(refreshed, 1)
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), offlineAccess
      ? [["OIDC authorization code exchange did not return a refresh token despite requesting offline_access"]]
      : [])
  })

  it("handles reused refresh tokens on re-login, omitted id_token on refresh, and access-JWT continuity checks", async (t) => {
    const key = makeKeyPair("ES256", "ec-continuity")
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    const revokedTokens: string[] = []
    let expectedNonce = ""
    let loginRefreshToken = "reused-refresh-token"
    let refreshMode: "opaque-no-id" | "jwt-bad-team" | "jwt-bad-sub" = "opaque-no-id"
    let initialIdToken = ""
    const gatewayAuthHeaders: string[] = []

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/revoke`) {
        const body = init?.body as URLSearchParams
        revokedTokens.push(body.get("token") ?? "")
        return new Response(null, { status: 200 })
      }
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const nowSec = Math.floor(now / 1000)
        if (body.get("grant_type") === "authorization_code") {
          initialIdToken = signJwt(key, baseClaims(expectedNonce, nowSec, { groups: ["team-b", "team-a"] }))
          return Response.json({
            id_token: initialIdToken,
            access_token: "opaque-access-token",
            refresh_token: loginRefreshToken,
          })
        }
        if (refreshMode === "opaque-no-id") {
          return Response.json({ access_token: "opaque-access-2", refresh_token: loginRefreshToken })
        }
        if (refreshMode === "jwt-bad-team") {
          return Response.json({
            access_token: signJwt(key, {
              iss: idpIssuer, sub: "oidc-user-1", aud: "litellm-gateway",
              iat: nowSec, exp: nowSec + 600, groups: ["team-other"],
            }),
            refresh_token: "rotated-refresh",
          })
        }
        return Response.json({
          access_token: signJwt(key, {
            iss: idpIssuer, sub: "different-user", aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["team-a", "team-b"],
          }),
          refresh_token: "rotated-refresh",
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        const headers = new Headers(init?.headers)
        gatewayAuthHeaders.push(headers.get("authorization") ?? "")
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)
    const gateway = new LiteLLMGateway(accountsConfig, login)

    // 1. Re-login with identical refresh token must NOT revoke it; re-login with a new token DOES revoke the old one.
    const flow1 = await login.begin()
    expectedNonce = new URL(flow1.url).searchParams.get("nonce")!
    const session1 = await login.finish(flow1.flow, new URL(flow1.url).searchParams.get("state"), "code-1")
    const user1 = await login.identify(session1)
    assert.equal(user1.teamId, "team-a")

    const flow2 = await login.begin()
    expectedNonce = new URL(flow2.url).searchParams.get("nonce")!
    await login.finish(flow2.flow, new URL(flow2.url).searchParams.get("state"), "code-2")
    assert.deepEqual(revokedTokens, [])

    loginRefreshToken = "new-refresh-token"
    const flow3 = await login.begin()
    expectedNonce = new URL(flow3.url).searchParams.get("nonce")!
    const session3 = await login.finish(flow3.flow, new URL(flow3.url).searchParams.get("state"), "code-3")
    assert.deepEqual(revokedTokens, ["reused-refresh-token"])
    const user3 = await login.identify(session3)

    // 2. Refresh returning opaque access_token without id_token keeps the unexpired ID token until exp, then fails.
    now += 550_000
    await gateway.listModels(user3.id)
    assert.equal(gatewayAuthHeaders.at(-1), `Bearer ${initialIdToken}`)
    now += 60_000
    await assert.rejects(gateway.listModels(user3.id), SignInRequired)

    // 3. Refresh returning a JWT access_token without id_token still rejects changed team or subject.
    for (const mode of ["jwt-bad-team", "jwt-bad-sub"] as const) {
      refreshMode = mode
      const flow = await login.begin()
      expectedNonce = new URL(flow.url).searchParams.get("nonce")!
      const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), `code-${mode}`)
      const user = await login.identify(session)
      now += 550_000
      await assert.rejects(gateway.listModels(user.id), SignInRequired)
    }
  })

  it("allows distinct access_token sub from id_token sub across refresh when consistent", async (t) => {
    const key = makeKeyPair("ES256", "ec-pairwise")
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    let expectedNonce = ""
    let refreshAccessSub = "alice@example.test"
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const nowSec = Math.floor(now / 1000)
        if (body.get("grant_type") === "authorization_code") {
          return Response.json({
            id_token: signJwt(key, baseClaims(expectedNonce, nowSec, { sub: "00u-alice", groups: ["team-a"] })),
            access_token: signJwt(key, {
              iss: idpIssuer, sub: "alice@example.test", aud: "litellm-gateway",
              iat: nowSec, exp: nowSec + 600, groups: ["team-a"],
            }),
            refresh_token: "pairwise-refresh-1",
          })
        }
        return Response.json({
          access_token: signJwt(key, {
            iss: idpIssuer, sub: refreshAccessSub, aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["team-a"],
          }),
          refresh_token: "pairwise-refresh-2",
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    const gateway = new LiteLLMGateway(accountsConfig, login)

    const flow = await login.begin()
    expectedNonce = new URL(flow.url).searchParams.get("nonce")!
    const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code-pairwise")
    const user = await login.identify(session)

    // Refresh with matching access_token sub ("alice@example.test" != id_token sub "00u-alice") succeeds.
    now += 550_000
    const models = await gateway.listModels(user.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])

    // Refresh that changes access_token sub to another user is rejected.
    refreshAccessSub = "bob@example.test"
    now += 550_000
    await assert.rejects(gateway.listModels(user.id), SignInRequired)
  })

  it("supports distinct access_token issuer, ID-token-only groups, client_secret_post, and non-refreshable tokens until expiry", async (t) => {
    const key = makeKeyPair("ES256", "ec-interop")
    const accessIssuer = "https://sts.windows.net/tenant-1"
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    let expectedNonce = ""
    let refreshMode: "ok" | "wrong-iss" | "no-refresh" = "ok"
    const tokenAuthMethods: string[] = ["client_secret_post"]
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) {
        return Response.json({ ...discoveryDoc(), token_endpoint_auth_methods_supported: tokenAuthMethods })
      }
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const headers = new Headers(init?.headers)
        assert.equal(headers.get("authorization"), null)
        assert.equal(body.get("client_secret"), "test-client-value")
        const nowSec = Math.floor(now / 1000)
        if (body.get("grant_type") === "authorization_code") {
          return Response.json({
            id_token: signJwt(key, baseClaims(expectedNonce, nowSec, { sub: "entra-user", groups: ["team-entra"] })),
            access_token: signJwt(key, {
              iss: `${accessIssuer}/`, sub: "entra-access-sub", aud: "litellm-gateway",
              iat: nowSec, exp: nowSec + 600,
            }),
            ...(refreshMode === "no-refresh" ? {} : { refresh_token: "entra-refresh-1" }),
          })
        }
        return Response.json({
          access_token: signJwt(key, {
            iss: refreshMode === "wrong-iss" ? "https://sts.windows.net/other-tenant/" : `${accessIssuer}/`,
            sub: "entra-access-sub",
            aud: "litellm-gateway",
            iat: nowSec,
            exp: nowSec + 600,
          }),
          refresh_token: "entra-refresh-2",
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    const gateway = new LiteLLMGateway(accountsConfig, login)

    // 1. Login succeeds when access_token has a different issuer and omits groups (groups only in id_token).
    const flow1 = await login.begin()
    expectedNonce = new URL(flow1.url).searchParams.get("nonce")!
    const session1 = await login.finish(flow1.flow, new URL(flow1.url).searchParams.get("state"), "code-entra-1")
    const user1 = await login.identify(session1)
    assert.equal(user1.teamId, "team-entra")

    // 2. Refresh without id_token and without groups in access_token keeps saved teamId.
    now += 550_000
    const models = await gateway.listModels(user1.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])

    // 3. Refresh that changes access_token issuer is rejected.
    refreshMode = "wrong-iss"
    now += 550_000
    await assert.rejects(gateway.listModels(user1.id), SignInRequired)

    // 4. Without a refresh_token, the bearer remains usable past renewAt until its actual expiry.
    refreshMode = "no-refresh"
    const flow2 = await login.begin()
    expectedNonce = new URL(flow2.url).searchParams.get("nonce")!
    const session2 = await login.finish(flow2.flow, new URL(flow2.url).searchParams.get("state"), "code-entra-2")
    const user2 = await login.identify(session2)

    now += 570_000 // Within the final 30s (past standard 60s renewAt window), still unexpired.
    const stillValid = await gateway.listModels(user2.id)
    assert.deepEqual(stillValid.map((m) => m.id), ["claude-opus-4-6"])

    now += 40_000 // Past actual 600s expiry.
    await assert.rejects(gateway.listModels(user2.id), SignInRequired)
  })

  it("falls back from client_secret_basic to client_secret_post on invalid_client and caches the working method", async (t) => {
    const key = makeKeyPair("ES256", "ec-auth-fallback")
    let now = Date.now()
    t.mock.method(Date, "now", () => now)

    let expectedNonce = ""
    let basicAttempts = 0
    let postAttempts = 0
    let revokedTokens: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) {
        return Response.json({
          ...discoveryDoc(),
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        })
      }
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const headers = new Headers(init?.headers)
        const body = init?.body as URLSearchParams
        if (headers.get("authorization")?.startsWith("Basic ")) {
          basicAttempts++
          return Response.json({ error: "invalid_client" }, { status: 401 })
        }
        assert.equal(body.get("client_secret"), "test-client-value")
        postAttempts++
        const nowSec = Math.floor(now / 1000)
        return Response.json({
          id_token: signJwt(key, baseClaims(expectedNonce, nowSec, { sub: "post-only-user", groups: ["team-post"] })),
          access_token: signJwt(key, {
            iss: idpIssuer, sub: "post-only-user", aud: "litellm-gateway",
            iat: nowSec, exp: nowSec + 600, groups: ["team-post"],
          }),
          refresh_token: `post-refresh-${postAttempts}`,
        })
      }
      if (url === `${idpIssuer}/oauth2/revoke`) {
        const headers = new Headers(init?.headers)
        const body = init?.body as URLSearchParams
        if (headers.get("authorization")?.startsWith("Basic ")) {
          return Response.json({ error: "invalid_client" }, { status: 401 })
        }
        assert.equal(body.get("client_secret"), "test-client-value")
        revokedTokens.push(body.get("token") ?? "")
        return new Response(null, { status: 200 })
      }
      if (new URL(url).origin === gatewayUrl) {
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)
    const gateway = new LiteLLMGateway(accountsConfig, login)

    const flow = await login.begin()
    expectedNonce = new URL(flow.url).searchParams.get("nonce")!
    const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code-post-fallback")
    const user = await login.identify(session)
    assert.equal(basicAttempts, 1)
    assert.equal(postAttempts, 1)

    // Refresh reuses cached client_secret_post directly without another rejected Basic attempt.
    now += 550_000
    const models = await gateway.listModels(user.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])
    assert.equal(basicAttempts, 1)
    assert.equal(postAttempts, 2)

    // Logout on a fresh OidcLogin instance (e.g. after restart) also falls back to client_secret_post.
    const restartedLogin = new OidcLogin(oidcWithGatewayConfig, store)
    await restartedLogin.revokeGrant(session)
    assert.deepEqual(revokedTokens, ["post-refresh-2"])
  })

  it("extracts teamId from access-token-only groups and preserves login across refresh until groups change", async (t) => {
    const key = makeKeyPair("RS256", "at-groups-1")
    let now = Date.now()
    let expectedNonce = ""
    let nextGroups: string[] | undefined = ["team-at-only"]
    let refreshCount = 0
    t.mock.method(Date, "now", () => now)

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const nowSec = Math.floor(now / 1000)
        const isRefresh = body.get("grant_type") === "refresh_token"
        if (isRefresh) refreshCount++
        const idClaims: Record<string, unknown> = { ...baseClaims(isRefresh ? "unused" : expectedNonce, nowSec) }
        delete idClaims.groups
        if (isRefresh) delete idClaims.nonce
        const accessClaims: Record<string, unknown> = {
          iss: idpIssuer,
          sub: "user-123",
          aud: "litellm-gateway",
          iat: nowSec,
          exp: nowSec + 600,
          ...(nextGroups ? { groups: nextGroups } : {}),
        }
        return Response.json({
          id_token: signJwt(key, idClaims),
          access_token: signJwt(key, accessClaims),
          refresh_token: `rt-at-${refreshCount + 1}`,
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)
    const gateway = new LiteLLMGateway(accountsConfig, login)

    const flow = await login.begin()
    expectedNonce = new URL(flow.url).searchParams.get("nonce")!
    const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code-at-groups")
    const user = await login.identify(session)
    assert.equal(user.teamId, "team-at-only")

    // Refresh with unchanged access-token groups and ID token without groups succeeds.
    now += 550_000
    const models = await gateway.listModels(user.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])
    assert.equal(refreshCount, 1)

    // Refresh with changed access-token groups ends the login.
    nextGroups = ["team-other"]
    now += 550_000
    await assert.rejects(gateway.listModels(user.id), SignInRequired)
    assert.equal(await store.getGatewayGrant(user.id), null)
  })

  it("keeps login alive across refresh when ID and access tokens carry different unchanged groups", async (t) => {
    const key = makeKeyPair("RS256", "diff-groups-1")
    let now = Date.now()
    let expectedNonce = ""
    let nextAccessGroups = ["team-gateway"]
    let refreshCount = 0
    t.mock.method(Date, "now", () => now)

    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url === `${idpIssuer}/oauth2/token`) {
        const body = init?.body as URLSearchParams
        const nowSec = Math.floor(now / 1000)
        const isRefresh = body.get("grant_type") === "refresh_token"
        if (isRefresh) refreshCount++
        const idClaims: Record<string, unknown> = {
          ...baseClaims(isRefresh ? "unused" : expectedNonce, nowSec, { groups: ["org-all"] }),
        }
        if (isRefresh) delete idClaims.nonce
        return Response.json({
          id_token: signJwt(key, idClaims),
          access_token: signJwt(key, {
            iss: idpIssuer,
            sub: "user-123",
            aud: "litellm-gateway",
            iat: nowSec,
            exp: nowSec + 600,
            groups: nextAccessGroups,
          }),
          refresh_token: `rt-diff-${refreshCount + 1}`,
        })
      }
      if (new URL(url).origin === gatewayUrl) {
        return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const store = new MemoryStore()
    const login = new OidcLogin(oidcWithGatewayConfig, store)
    const gateway = new LiteLLMGateway(accountsConfig, login)

    const flow = await login.begin()
    expectedNonce = new URL(flow.url).searchParams.get("nonce")!
    const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code-diff-groups")
    const user = await login.identify(session)
    assert.equal(user.teamId, "team-gateway")

    // Refresh with unchanged ID-token ("org-all") and access-token ("team-gateway") groups must succeed.
    now += 550_000
    const models = await gateway.listModels(user.id)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-6"])
    assert.equal(refreshCount, 1)

    // Changing the access token's groups invalidates the grant.
    nextAccessGroups = ["team-other"]
    now += 550_000
    await assert.rejects(gateway.listModels(user.id), SignInRequired)
    assert.equal(await store.getGatewayGrant(user.id), null)
  })
})

describe("Team from the groups in an OIDC login", () => {
  type Groups = string | readonly string[] | undefined

  /** An identity provider whose ID and access tokens carry these groups. `undefined` leaves the claim out. */
  function provider(t: TestContext, groups: { id: Groups; access: Groups }) {
    const key = makeKeyPair("ES256", "groups")
    const state = { ...groups, now: Date.now(), nonce: "" }
    t.mock.method(Date, "now", () => state.now)
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
      if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
      if (url !== `${idpIssuer}/oauth2/token`) throw new Error(`Unexpected fetch: ${url}`)
      const claims = baseClaims(state.nonce, Math.floor(state.now / 1000))
      return Response.json({
        id_token: signJwt(key, { ...claims, groups: state.id }),
        access_token: signJwt(key, { ...claims, aud: "litellm-gateway", groups: state.access }),
        refresh_token: "example-refresh",
      })
    })
    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    const signIn = async () => {
      const { url, flow } = await login.begin()
      const params = new URL(url).searchParams
      state.nonce = params.get("nonce")!
      return login.identify(await login.finish(flow, params.get("state"), "code"))
    }
    return { state, login, signIn }
  }

  const accountKey = (...parts: unknown[]) => `oidc-${createHash("sha256").update(JSON.stringify(parts)).digest("base64url")}`

  for (const [name, id, access, team] of [
    ["a single name", " team-a ", undefined, "team-a"],
    ["the first of several names", ["team-b", " team-a "], undefined, "team-a"],
    ["the access token over the ID token", ["team-a"], ["team-b"], "team-b"],
    ["no team when the access token lists no groups", ["team-a"], [], null],
  ] as const) it(`uses ${name}`, async t => {
    const user = await provider(t, { id, access }).signIn()
    assert.equal(user.teamId, team)
    // Sessions and automations are stored under these IDs, so an existing person must keep theirs.
    assert.equal(user.id, accountKey(idpIssuer, "oidc-user-1", team))
    assert.equal(user.subject, accountKey(idpIssuer, "oidc-user-1"))
  })

  for (const [name, before, after, kept] of [
    ["keeps the login while the ID token has the same team", { id: ["team-a"], access: undefined }, { id: ["team-a"], access: undefined }, true],
    ["ends the login when the ID token has another team", { id: ["team-a"], access: undefined }, { id: ["team-b"], access: undefined }, false],
    ["ends the login when the ID token has no team", { id: ["team-a"], access: undefined }, { id: undefined, access: undefined }, false],
    ["ends the login when the access token stops listing groups", { id: ["team-a"], access: ["team-a"] }, { id: ["team-a"], access: undefined }, false],
  ] as const) it(`${name} on renewal`, async t => {
    const { state, login, signIn } = provider(t, before)
    const user = await signIn()
    Object.assign(state, after, { now: state.now + 3_000_000 })
    if (kept) assert.equal((await login.account(user.id)).user.teamId, "team-a")
    else await assert.rejects(login.account(user.id), SignInRequired)
    assert.equal(await login.hasActiveGrant(user.id), kept)
  })
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const mode of ["first", "web", "skill", "skill-slack", "slack-oidc", "slack-management", "slack-password"] as const) it(
  mode.startsWith("slack")
    ? `preserves the sender revision for a queued ${mode} turn`
    : mode === "skill-slack" ? "preserves Slack tools for a queued browser turn with a selected skill"
    : `dispatches a queued ${mode === "first" ? "first browser prompt" : "web follow-up"} after the same OIDC account signs in again${mode === "skill" ? " with a selected skill" : ""}`,
  { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = { ...accountsConfig, databaseUrl, temporalEnabled: true }
  const login = new OidcLogin(oidcWithGatewayConfig, store)
  const settings = new GatewaySettings(config, store)
  t.mock.method(settings, "current", async () => ({ url: gatewayUrl, method: mode === "slack-management" ? "token-exchange" : "service-account", revision: "gateway-revision" }))
  const accountLogin = new AccountLogin(config, store, {
    startPath: login.startPath, callbackPath: login.callbackPath, current: async () => login,
  }, settings)
  const gateway = new LiteLLMGateway(config, accountLogin, settings)
  const fromSlack = mode.startsWith("slack")
  const withSkill = mode === "skill" || mode === "skill-slack"
  const sender = { kind: "slack", senderId: "sender", channel: "D1", linkId: "link" }
  const installation = "installation"
  const senderKey = `slack:sender:${installation}:${sender.senderId}`
  const messages = new WorkspaceMessages({ id: "slack", name: "Slack" }, store, config, {} as never, accountLogin.senderLogin)
  const slack = new SlackTools(store, testSecret, {
    current: async () => ({ botToken: "test-value", installation, workspaceId: "workspace", botUserId: "bot" }),
    threadFor: async () => fromSlack ? { ...sender, installation } : undefined,
    messages,
  } as never)
  const sandboxEndpoint = "http://runner.test"
  const orchestrator = new SessionOrchestrator(config, store, {
    allocate: async () => ({ sandboxId: "oidc-queued-sandbox", endpoint: sandboxEndpoint, fromWarmPool: true, profile: "portable" }),
    release: async () => {},
    renew: async () => {},
    checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: "test-scope" }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }, {} as never, gateway, undefined, slack.forTurn)
  const key = makeKeyPair("ES256", "queued-turn")
  let nonce = ""
  let submitted = false
  let slackGranted = false
  let managementGranted = false
  t.mock.method(gateway, "directModelMetadata", async () => undefined)
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
    if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
    if (url === `${idpIssuer}/oauth2/token`) {
      return Response.json({ id_token: signJwt(key, baseClaims(nonce, Math.floor(Date.now() / 1000))) })
    }
    if (url === `${gatewayUrl}/skill-hub/skills/example`) {
      return Response.json({
        id: "skill-id", name: "example", version: "v1", visibility: "private",
        content_url: "/skill-content", download_url: "/skill-download",
      })
    }
    if (url === `${sandboxEndpoint}/turns`) {
      submitted = true
      const turn = JSON.parse(String(init?.body))
      slackGranted = Boolean(turn.slackToken)
      managementGranted = Boolean(turn.skills?.management)
      return new Response(JSON.stringify({ type: "complete", text: "Queued turn worked" }) + "\n")
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  const signIn = async () => {
    const flow = await login.begin()
    const params = new URL(flow.url).searchParams
    nonce = params.get("nonce")!
    return login.identify(await login.finish(flow.flow, params.get("state"), "code"))
  }
  const passwordUser = "queued-slack-password-user"
  if (mode === "slack-password") {
    await store.createUser({
      id: passwordUser, email: "queued-slack@example.test", name: "Password User", role: "member",
      teamId: null, passwordHash: "test-hash", disabled: false, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
  }
  const userId = mode === "slack-password" ? passwordUser : (await signIn()).id
  const { user, revision } = await accountLogin.account(userId)
  const senderAccount = await accountLogin.senderLogin.account(userId, undefined, "sender")
  const senderRevision = senderAccount.senderRevision ?? senderAccount.revision
  if (mode === "slack-password") assert.notEqual(revision, senderRevision)
  const session = await orchestrator.createSession({ userId })
  try {
    if (fromSlack || withSkill) {
      const box = new SecretBox(config.sessionSecret)
      await store.updateGatewayGrant(senderKey, async () => box.seal(senderKey, {
        linkId: sender.linkId, account: { userId, teamId: user.teamId, revision: senderRevision },
      }))
    }
    const prompt = withSkill ? "/example" : "Follow up"
    const selection = withSkill ? await new SkillsHub(login).select(userId, prompt, [{
      kind: "skill", start: 0, skill: { id: "skill-id", name: "example", version: "v1", updatedAt: null },
    }]) : undefined
    if (withSkill) assert.equal(selection?.loginRevision, revision)
    const input = {
      sessionId: session.id, userId, prompt, operationKey: "queued-oidc-turn", interactive: true,
      initiator: { source: fromSlack ? "slack" as const : "web" as const, userId },
      mentions: selection?.mentions, loginRevision: selection?.loginRevision,
    }
    const started = fromSlack
      ? await orchestrator.startTurn({ ...input, loginRevision: senderRevision, message: { text: prompt, source: sender } })
      : mode === "first" ? await orchestrator.startTurn(input) : await orchestrator.startWebTurn(input)
    assert.ok(started)
    const { run } = started
    assert.equal(run.status, "queued")
    if (!fromSlack && mode !== "skill-slack") {
      assert.equal((await signIn()).id, userId)
      const currentRevision = (await login.account(userId)).revision
      assert.notEqual(currentRevision, revision)
      if (withSkill) assert.equal((await messages.linkedSender(installation, session))?.loginRevision, currentRevision)
    }
    await orchestrator.recoverTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, new AbortController().signal)
    const completed = await store.getRun(run.id)
    assert.equal(completed?.status, "completed", completed?.error ?? undefined)
    assert.equal(submitted, true)
    assert.equal(slackGranted, fromSlack || mode === "skill-slack")
    assert.equal(managementGranted, mode === "slack-management")
    if (mode === "skill") {
      await assert.rejects(orchestrator.startWebTurn({ ...input, operationKey: "stale-skill-followup" }), SignInRequired)
    }
  } finally {
    await store.deleteSession(session.id)
    await store.updateGatewayGrant(senderKey, async () => null)
    await store.updateGatewayGrant(userId, async () => null)
    if (mode === "slack-password") await store.deleteUser(userId)
  }
})

it("rejects unusable or different OIDC grants at queued dispatch with bounded diagnostics", async t => {
  const store = new MemoryStore()
  const login = new OidcLogin(oidcWithGatewayConfig, store)
  const userId = "queued-user"
  const purpose = `oidc-grant:${userId}`
  const grant = {
    user: { id: userId, subject: "account-subject", teamId: "team", email: "queued@example.test" },
    sub: "verified-subject",
    revision: "original-revision",
    expires: Date.now() + 60_000,
    tokens: { renewAt: Date.now() + 60_000 },
  }
  await store.updateGatewayGrant(userId, async () => login.seal(purpose, grant))
  const { queuedRevision } = await login.account(userId, undefined, "queue")
  assert.ok(queuedRevision)
  const otherIssuer = new OidcLogin({ ...oidcWithGatewayConfig, issuer: "https://other-idp.example.test" }, store)
  const replacement = { ...grant, revision: "replacement-revision" }
  const exporter = new InMemorySpanExporter()
  const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  t.after(() => tracer.shutdown())
  const warn = t.mock.method(console, "warn", () => {})
  let span = tracer.getTracer("test").startSpan("dispatch")
  t.mock.method(trace, "getActiveSpan", () => span)
  const cases = [
    { login, saved: null, reason: "grant_missing" },
    { login, saved: { ...replacement, sub: "different-subject" }, reason: "revision_mismatch_other_subject" },
    { login: otherIssuer, saved: replacement, reason: "revision_mismatch_other_subject" },
    { login, saved: { ...replacement, awaitingSignIn: true, tokens: null }, reason: "grant_needs_sign_in" },
    { login, saved: { ...replacement, tokens: null }, reason: "grant_unusable" },
    { login, saved: { ...replacement, tokens: { renewAt: 0 } }, reason: "no_refresh_token" },
  ]
  for (const [index, entry] of cases.entries()) {
    await store.updateGatewayGrant(userId, async () => entry.saved && entry.login.seal(purpose, entry.saved))
    await assert.rejects(entry.login.account(userId, queuedRevision, "task"), SignInRequired)
    assert.deepEqual(warn.mock.calls[index]?.arguments, ["OIDC grant rejected", { reason: entry.reason }])
    span.end()
    assert.deepEqual(exporter.getFinishedSpans()[index]?.attributes, { "moyai.oidc.grant_rejection_reason": entry.reason })
    if (index + 1 < cases.length) span = tracer.getTracer("test").startSpan("dispatch")
  }
  assert.equal(warn.mock.callCount(), cases.length)
})

describe("OIDC recovery during a running turn", () => {
  for (const mode of [
    "silent", "expired", "gemini-expired", "pending-approval", "rejected", "opaque", "outage", "new-login",
    "logout", "revoked", "interrupted", "different-team", "upstream-401",
    "gateway-expired", "gateway-still-expired", "gateway-expired-no-refresh", "gateway-outage", "gateway-reused-bearer",
    "gateway-outage-reused-bearer", "gateway-outage-invalid-grant",
    "gateway-slow-refresh", "gateway-stalled-retry",
    "gateway-gemini-expired", "gateway-mcp-expired", "gateway-mcp-still-expired",
    "gateway-mcp-no-refresh", "gateway-mcp-invalid-grant", "gateway-mcp-outage",
    "gateway-mcp-connector-401", "gateway-mcp-replay-connector-401",
    "mcp-new-login", "mcp-revoked",
  ] as const) {
    const mcp = mode.startsWith("gateway-mcp-") || mode.startsWith("mcp-")
    it(`keeps the active ${mcp ? "MCP" : "model"} request bound to its owner (${mode})`, { timeout: 10_000 }, async t => {
      const key = makeKeyPair("ES256", "example-run")
      let now = Date.now()
      let nonce = ""
      let refreshes = 0
      let requests = 0
      let currentToken = ""
      let team = "example-team"
      const gemini = mode === "gemini-expired" || mode === "gateway-gemini-expired"
      const geminiOperation = "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
      const sse = gemini ? 'data: {"candidates":[]}' : "data: done"
      const gatewayExpires = mode.startsWith("gateway-")
      const slowRefresh = mode === "gateway-slow-refresh" || mode === "gateway-stalled-retry"
      if (slowRefresh) {
        const previous = process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
        process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = "40"
        t.after(() => {
          if (previous === undefined) delete process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
          else process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = previous
        })
      }
      const gatewayOutage = mode === "gateway-outage" || mode === "gateway-mcp-outage"
      const outageThenRejection = mode === "gateway-outage-reused-bearer" || mode === "gateway-outage-invalid-grant"
      const gatewayReauthentication = mode === "gateway-reused-bearer" || outageThenRejection
      const renewable = (mcp && mode !== "gateway-mcp-no-refresh") || ["rejected", "opaque", "outage", "silent", "gateway-expired", "gateway-still-expired",
        "gateway-outage", "gateway-gemini-expired"].includes(mode) || gatewayReauthentication || slowRefresh
      let signIns = 0
      t.mock.method(Date, "now", () => now)
      t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url === `${idpIssuer}/.well-known/openid-configuration`) return Response.json(discoveryDoc())
        if (url === `${idpIssuer}/oauth2/jwks`) return Response.json({ keys: [key.jwk] })
        if (url === `${idpIssuer}/oauth2/token`) {
          if ((init?.body as URLSearchParams).get("grant_type") === "refresh_token") {
            refreshes++
            if (slowRefresh) await delay(120)
            if (mode === "rejected" || mode === "gateway-mcp-invalid-grant") return Response.json({ error: "invalid_grant" }, { status: 400 })
            if (mode === "opaque") return Response.json({ access_token: "example-opaque" })
            if ((gatewayOutage || outageThenRejection) && refreshes === 1) return new Response(null, { status: 503 })
            if (mode === "gateway-outage-invalid-grant") return Response.json({ error: "invalid_grant" }, { status: 400 })
            if (gatewayReauthentication) return Response.json({ access_token: "example-opaque" })
            // Both the optional metadata lookup and model authorization attempt renewal.
            if (mode === "outage" && refreshes <= 2) return new Response(null, { status: 503 })
          } else signIns++
          currentToken = signJwt(key, baseClaims(nonce, Math.floor(now / 1000), { groups: [team] }))
          return Response.json({ id_token: currentToken, ...(renewable && { refresh_token: "example-refresh" }) })
        }
        if (url === `${gatewayUrl}/model/info`) return Response.json({ data: [] })
        assert.equal(url, gatewayUrl + (mcp ? "/mcp" : gemini ? geminiOperation : "/v1/messages"))
        requests++
        assert.ok(new Headers(init?.headers).get("authorization") === `Bearer ${currentToken}`)
        if (mode === "upstream-401") return Response.json({ error: "Unauthorized" }, { status: 401 })
        if (requests > 1 && (mode === "gateway-mcp-connector-401" ||
          (mode === "gateway-mcp-replay-connector-401" && refreshes > 0))) {
          return Response.json({ detail: "Unauthorized" }, {
            status: 401, headers: { "www-authenticate": "Bearer" },
          })
        }
        if (gatewayExpires && requests > 1 && (
          !refreshes || mode === "gateway-still-expired" || mode === "gateway-mcp-still-expired" ||
          (gatewayOutage && refreshes === 1) ||
          (gatewayReauthentication && signIns === 1)
        )) {
          return Response.json(mcp ? { detail: "Token Expired" }
            : { error: { message: "Token Expired", type: "auth_error" } }, { status: 401 })
        }
        if (mcp) {
          assert.deepEqual(JSON.parse(init?.body as string), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "example" } })
          return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "done" }] } })
        }
        if (mode === "gateway-stalled-retry" && refreshes) {
          await delay(250, undefined, { signal: init?.signal ?? undefined })
        }
        return new Response(sse + "\n\n", { headers: { "content-type": "text/event-stream" } })
      })
      const server = await serverWithSso(accountsConfig)
      t.after(() => server.close())
      const { store, app } = server
      const oidc = (await new SsoConfiguration(accountsConfig, store).login())!
      const login = new AccountLogin(accountsConfig, store, {
        startPath: oidc.startPath, callbackPath: oidc.callbackPath, current: async () => oidc,
      })
      const gateway = new LiteLLMGateway(accountsConfig, login)
      const signIn = async (previous?: string) => {
        const start = await app.inject({ method: "POST", url: oidc.startPath })
        const params = new URL(start.json().url).searchParams
        nonce = params.get("nonce")!
        const flow = start.cookies.find(c => c.name.endsWith("moyai_oidc_login"))!
        const callback = await app.inject({
          method: "GET", url: oidc.callbackPath, query: { code: "example-code", state: params.get("state")! },
          cookies: { [flow.name]: flow.value, ...(previous && { [oidc.sessionCookie]: previous }) },
        })
        assert.equal(callback.headers.location, "/")
        return callback.cookies.find(c => c.name === oidc.sessionCookie)!.value
      }
      const cookie = await signIn()
      const user = await oidc.identify(cookie)
      const session = await server.orchestrator.createSession({ userId: user.id })
      Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
      const run = await store.createRun({
        initiatorUserId: user.id, initiatorSource: "web",
        id: "example-run", sessionId: session.id, operationKey: "example-operation", status: "running", prompt: "test",
        harnessId: gemini ? "antigravity" : session.harnessId, modelId: gemini ? "gemini-4-neon" : session.modelId,
        sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
        traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
      })
      const access = await gateway.runnerAccess(user.id, run.id, "trace", mcp)
      if (mode === "pending-approval") {
        await store.createApproval({
          id: "pending-edit", sessionId: session.id, runId: run.id, toolName: "Edit", summary: "Approve edit",
          input: {}, status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString(),
        })
        assert.equal((await store.getRun(run.id))?.status, "waiting_approval")
      }
      const post = () => app.inject({
        method: "POST", url: "/api/internal/gateway" + (mcp ? "/mcp" : gemini ? geminiOperation : "/v1/messages"),
        headers: { "x-api-key": mcp ? access.gatewayMcpToken : access.gatewayApiKey },
        payload: mcp ? { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "example" } }
          : gemini ? { contents: [] } : { model: session.modelId, stream: true, messages: [] },
      })
      if (mode === "mcp-new-login" || mode === "mcp-revoked") {
        assert.equal((await post()).statusCode, 200)
        if (mode === "mcp-revoked") await oidc.revokeGrant(cookie)
        const signedIn = await signIn(cookie)
        assert.equal((await oidc.identify(signedIn)).id, user.id)
        await assert.rejects(oidc.identify(cookie), SignInRequired)
        const response = await post()
        if (mode === "mcp-revoked") {
          assert.equal(response.statusCode, 401)
          assert.equal(response.json().code, "auth_expired")
          assert.equal(response.json().retryable, false)
          assert.equal(requests, 1)
        } else {
          assert.equal(response.statusCode, 200, response.body)
          assert.equal(response.json().result.content[0].text, "done")
          assert.equal(requests, 2)
        }
        return
      }
      if (gatewayExpires) {
        assert.equal((await post()).statusCode, 200)
        now += 60_000 // Still well before the local JWT renewal time.
        if (mcp) {
          const response = await post()
          if (mode === "gateway-mcp-connector-401" || mode === "gateway-mcp-replay-connector-401") {
            const replay = mode === "gateway-mcp-replay-connector-401"
            assert.equal(response.statusCode, 200)
            assert.equal(response.headers["x-moyai-mcp-error"], undefined)
            assert.deepEqual(response.json(), { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{
              type: "text", text: JSON.stringify({ error: {
                code: "upstream_auth", status: 401,
                message: "This connector requires authorization. Ask the user to reconnect it on the MCPs page (/connectors).",
              } }),
            }] } })
            assert.equal(refreshes, replay ? 1 : 0)
            assert.equal(requests, replay ? 3 : 2)
            return
          }
          if (mode === "gateway-mcp-outage") {
            assert.equal(response.statusCode, 503)
            assert.equal(response.headers["x-moyai-mcp-error"], undefined)
            assert.equal(response.json().retryable, true)
            assert.equal(refreshes, 1)
            assert.equal(requests, 2)
            const retried = await post()
            assert.equal(retried.statusCode, 200)
            assert.equal(retried.json().result.content[0].text, "done")
            assert.equal(refreshes, 2)
            assert.equal(requests, 3)
            return
          }
          if (mode === "gateway-mcp-expired") {
            assert.equal(response.statusCode, 200)
            assert.equal(response.json().result.content[0].text, "done")
          } else {
            assert.equal(response.statusCode, 401)
            assert.equal(response.headers["x-moyai-mcp-error"], "auth_expired")
            assert.deepEqual(response.json(), {
              error: "LiteLLM MCP authentication expired. Sign in again before retrying.",
              code: "auth_expired", retryable: false,
            })
          }
          assert.equal(refreshes, renewable ? 1 : 0)
          assert.equal(requests, mode === "gateway-mcp-expired" || mode === "gateway-mcp-still-expired" ? 3 : 2)
          return
        }
        if (mode === "gateway-outage") {
          const append = store.appendEvent.bind(store)
          t.mock.method(store, "appendEvent", async (...args: Parameters<typeof append>) => {
            const event = await append(...args)
            if (event.payload.code === "auth_retry") {
              assert.equal((await oidc.identify(cookie)).id, user.id)
              assert.equal(refreshes, 1, "Browser identification should not try early gateway renewal")
            }
            return event
          })
        }
        if (gatewayReauthentication) {
          const append = store.appendEvent.bind(store)
          let waiting!: () => void
          const status = new Promise<void>(resolve => { waiting = resolve })
          t.mock.method(store, "appendEvent", async (...args: Parameters<typeof append>) => {
            const event = await append(...args)
            if (event.payload.code === "auth_required") waiting()
            return event
          })
          const result = post()
          await Promise.race([status, result.then(() => assert.fail("The request did not wait for a new sign-in"))])
          const expectedRefreshes = outageThenRejection ? 2 : 1
          assert.equal(requests, 2)
          assert.equal(refreshes, expectedRefreshes)
          await assert.rejects(oidc.identify(cookie), SignInRequired)
          const reason = (await oidc.grantStatus(user.id))?.reason
          assert.equal(refreshes, expectedRefreshes)
          now += 1_000
          await signIn(cookie)
          const response = await result
          assert.equal(response.statusCode, 200)
          assert.match(response.body, /data: done/)
          assert.equal(requests, 3)
          assert.equal(reason, "rejected")
          return
        }
        const response = await post()
        if (slowRefresh) {
          assert.equal(response.statusCode, mode === "gateway-stalled-retry" ? 504 : 200, response.body)
          if (mode === "gateway-stalled-retry") {
            assert.match(response.json().error.message, /timed out waiting for data/)
          } else {
            assert.match(response.body, /data: done/)
          }
          assert.equal(refreshes, 1)
          assert.equal(requests, 3)
          return
        }
        const recovered = mode === "gateway-expired" || mode === "gateway-outage" || mode === "gateway-gemini-expired"
        assert.equal(response.statusCode, recovered ? 200 : 401)
        if (recovered && gemini) assert.ok(response.body.endsWith(sse + "\n\n"))
        else if (recovered) assert.match(response.body, /data: done/)
        else assert.equal(response.json().error.message, "Token Expired")
        if (mode === "gateway-outage") {
          const codes = (await store.listEvents(session.id)).map(event => event.payload.code).filter(Boolean)
          assert.deepEqual(codes, ["auth_retry", "auth_resumed"])
        }
        assert.equal(refreshes, mode === "gateway-outage" ? 2 : renewable ? 1 : 0)
        assert.equal(requests, renewable ? 3 : 2)
        return
      }
      if (mode === "new-login") await signIn(cookie)
      else if (mode !== "upstream-401") now += 601_000
      let pause!: () => void
      const waiting = new Promise<void>(resolve => { pause = resolve })
      const append = store.appendEvent.bind(store)
      t.mock.method(store, "appendEvent", async (...args: Parameters<typeof append>) => {
        const event = await append(...args)
        if (event.payload.code === "auth_required") pause()
        return event
      })
      const result = post().then(response => response)
      if (["expired", "gemini-expired", "pending-approval", "rejected", "opaque", "logout", "revoked", "interrupted", "different-team"].includes(mode)) {
        await Promise.race([waiting, result.then(response => assert.fail(`Expected sign-in pause, got HTTP ${response.statusCode}`))])
        assert.equal(requests, 0)
        await assert.rejects(oidc.identify(cookie), SignInRequired)
        if (mode === "logout") await oidc.logout(cookie)
        if (mode === "revoked") await oidc.revokeGrant(cookie)
        if (mode === "interrupted") await store.updateRun(run.id, { status: "interrupted" })
        if (mode === "different-team") {
          team = "other-team"
          const other = await signIn(cookie)
          assert.notEqual((await oidc.identify(other)).id, user.id)
          // Switching browsers or teams cannot resume or destroy the paused grant.
          const grant = login.open<{ runRevision: string }>("run", access.gatewayApiKey)!
          assert.equal(await oidc.resolveRunRevision(user.id, grant.runRevision), null)
          assert.equal(requests, 0)
          team = "example-team"
          await signIn(other)
        } else await signIn(cookie)
      }
      const response = await result
      if (mode === "upstream-401") {
        assert.equal(response.statusCode, 401)
        assert.equal(requests, 1)
        return
      }
      if (mode === "revoked" || mode === "interrupted") {
        assert.equal(requests, 0)
        assert.match(response.body, /event: error/)
        return
      }
      assert.equal(response.statusCode, 200)
      if (gemini) assert.ok(response.body.endsWith(sse + "\n\n"))
      else assert.match(response.body, /data: done/)
      assert.equal(requests, 1)
      if (mode === "pending-approval") assert.equal((await store.getApproval("pending-edit"))?.status, "pending")
      if (mode !== "new-login" && mode !== "silent") {
        const events = await store.listEvents(session.id)
        assert.deepEqual(events.map(event => event.payload.code).filter(Boolean),
          [mode === "outage" ? "auth_retry" : "auth_required", "auth_resumed"])
        assert.match(response.body, /^: waiting for sign-in/)
      }
      assert.equal(refreshes, mode === "outage" ? 3 : renewable ? 1 : 0)
      if (mode !== "outage" && mode !== "silent") await assert.rejects(oidc.identify(cookie), SignInRequired)
      assert.equal((await post()).statusCode, 200)
      assert.equal(requests, 2)
    })
  }
})

describe("LiteLLM team choice for logins with several groups", () => {
  const teamHeader = "x-litellm-team-id"

  /** An identity provider that sends `groups`, and a LiteLLM where only `teams` exist, each with one model. It refuses `closed`. */
  function world(t: TestContext) {
    const key = makeKeyPair("ES256", "team-choice")
    const state = {
      groups: ["team-b", "all-staff", "team-a"], teams: ["team-a", "team-b"], closed: "", down: false, nonce: "", now: Date.now(),
      refreshTokens: true, renewalRefused: false,
      calls: [] as Array<{ path: string; team: string | null; auth: string | null }>,
    }
    t.mock.method(Date, "now", () => state.now)
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input)
      if (url.origin === idpIssuer) {
        if (url.pathname.endsWith("openid-configuration")) return Response.json(discoveryDoc())
        if (url.pathname === "/oauth2/jwks") return Response.json({ keys: [key.jwk] })
        if (url.pathname === "/oauth2/revoke") return new Response(null)
        if (state.renewalRefused && String(init?.body).includes("grant_type=refresh_token")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 })
        }
        const claims = baseClaims(state.nonce, Math.floor(state.now / 1000), { groups: state.groups })
        return Response.json({
          id_token: signJwt(key, claims), access_token: signJwt(key, { ...claims, aud: "litellm-gateway" }),
          ...(state.refreshTokens && { refresh_token: "refresh" }),
        })
      }
      assert.equal(url.origin, gatewayUrl)
      const headers = new Headers(init?.headers)
      const team = headers.get(teamHeader)
      state.calls.push({ path: url.pathname, team, auth: headers.get("authorization") })
      if (state.down) return new Response(null, { status: 503 })
      if (team && (team === state.closed || !state.groups.includes(team))) return new Response(null, { status: 403 })
      if (team && !state.teams.includes(team)) return new Response(null, { status: 401 })
      if (url.pathname === "/team/info") return new Response(null, { status: state.teams.includes(url.searchParams.get("team_id")!) ? 403 : 404 })
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: `model-of-${team}`, owned_by: "openai" }] })
      if (url.pathname === "/user/info") return Response.json({ user_info: { user_id: "alice" } })
      if (url.pathname === "/key/generate") {
        const { user_id, team_id } = JSON.parse(String(init?.body))
        return Response.json({ key: "issued", user_id, team_id, allowed_routes: ["llm_api_routes"] })
      }
      return Response.json({ data: [] })
    })
    const signIn = async (login: OidcLogin | AccountLogin, teamId?: string) => {
      const { flow, url } = await login.begin(teamId)
      const params = new URL(url).searchParams
      state.nonce = params.get("nonce")!
      return login.identify(await login.finish(flow, params.get("state"), "code"))
    }
    const webSignIn = (server: MoyaiServer) => async (payload?: { teamId: string }, session?: Record<string, string>) => {
      const start = await server.app.inject({ method: "POST", url: "/api/auth/oidc/start", payload })
      assert.equal(start.statusCode, 200)
      const params = new URL(start.json().url).searchParams
      state.nonce = params.get("nonce")!
      const flow = start.cookies.find(c => c.name === "__Host-moyai_oidc_login")!
      const done = await server.app.inject({
        url: `/auth/oidc/callback?code=code&state=${encodeURIComponent(params.get("state")!)}`,
        cookies: { ...session, [flow.name]: flow.value },
      })
      const cookie = done.cookies.find(c => c.name === "__Host-moyai_session")
      return { location: done.headers.location, cookies: cookie ? { [cookie.name]: cookie.value } : undefined }
    }
    return { state, signIn, webSignIn }
  }

  it("offers only real LiteLLM teams, switches on request, and keeps the last one used", async t => {
    const { state, webSignIn } = world(t)
    state.closed = "closed-team"
    state.groups.push(state.closed)
    state.teams.push(state.closed)
    const server = await serverWithSso(accountsConfig)
    t.after(() => server.close())
    const signIn = webSignIn(server)
    const view = async (cookies?: Record<string, string>) => {
      const me = (await server.app.inject({ url: "/api/me", cookies })).json()
      const { models } = (await server.app.inject({ url: "/api/models", cookies })).json()
      return { team: me.user.teamId, teams: me.teams, models: models.map((m: { id: string }) => m.id) }
    }
    const teams = [{ id: "team-a", alias: null }, { id: "team-b", alias: null }]

    const first = await signIn()
    assert.deepEqual(await view(first.cookies), { team: "team-a", teams, models: ["model-of-team-a"] })
    // LiteLLM can be set to create any team the header names, so a group that is not a team never goes in it.
    assert.ok(!state.calls.some(call => call.team === "all-staff"))

    const switched = await signIn({ teamId: "team-b" }, first.cookies)
    assert.deepEqual(await view(switched.cookies), { team: "team-b", teams, models: ["model-of-team-b"] })
    assert.equal((await view((await signIn()).cookies)).team, "team-b")

    // A group that is not a team cannot be chosen, and the refused switch leaves the session signed in.
    const refused = await signIn({ teamId: "all-staff" }, switched.cookies)
    assert.deepEqual([refused.location, refused.cookies], ["/?signin=failed", undefined])
    assert.equal((await view(switched.cookies)).team, "team-b")
  })

  it("sends the chosen team on model, MCP, script, and script key requests", async t => {
    const { state, signIn } = world(t)
    const store = new MemoryStore()
    const oidc = new OidcLogin(oidcWithGatewayConfig, store)
    const login = new AccountLogin(accountsConfig, store, { startPath: "", callbackPath: "", current: async () => oidc })
    const user = await signIn(login, "team-b")
    state.calls = []
    const init = { method: "POST", body: "{}", headers: { [teamHeader]: "team-a" } }
    await login.request(user.id, "/v1/chat/completions", init)
    await login.request(user.id, "/mcp", init)
    await login.scriptRequest(user.id, "/v1/chat/completions", init)
    await login.scriptRequest(user.id, "/v1/rerank", { method: "POST", body: "{}" })
    assert.deepEqual(state.calls.map(({ path, team }) => [path, team]), [
      ["/v1/chat/completions", "team-b"], ["/mcp", "team-b"], ["/v1/chat/completions", "team-b"],
      ["/user/info", "team-b"], ["/key/generate", "team-b"], ["/v1/rerank", null],
    ])
    assert.equal(state.calls.at(-1)?.auth, "Bearer issued")
  })

  it("renews while the chosen team stays in the groups and stops when it leaves", async t => {
    const { state, signIn } = world(t)
    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    const user = await signIn(login, "team-b")
    state.groups = ["a-new-group", "team-b"]
    state.now += 590_000
    assert.equal((await login.request(user.id, "/v1/models")).status, 200)
    assert.equal(state.calls.at(-1)?.team, "team-b")
    state.groups = ["a-new-group", "team-a"]
    state.now += 590_000
    await assert.rejects(login.request(user.id, "/v1/models"), SignInRequired)
  })

  it("keeps today's team and sends no header with one group or no LiteLLM team", async t => {
    const { state, signIn } = world(t)
    for (const groups of [["team-b"], ["sales", "all-staff"]]) {
      state.groups = groups
      state.calls = []
      const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
      const user = await signIn(login)
      assert.equal(user.teamId, groups.toSorted()[0])
      assert.equal(user.teams, undefined)
      if (groups.length === 1) assert.deepEqual(state.calls, [])
      await assert.rejects(signIn(login, "team-a"), SignInRequired)
      await login.request(user.id, "/v1/models")
      assert.equal(state.calls.at(-1)?.team, null)
    }
  })

  it("signs in while LiteLLM is down, on the team used before when there is one", async t => {
    const { state, signIn } = world(t)
    const login = new OidcLogin(oidcWithGatewayConfig, new MemoryStore())
    state.down = true
    const unknown = await signIn(login)
    assert.deepEqual([unknown.teamId, unknown.teams], ["all-staff", undefined])
    state.down = false
    const chosen = await signIn(login, "team-b")
    state.down = true
    assert.deepEqual(await signIn(login), chosen)
    state.groups = ["all-staff", "team-a"]
    assert.equal((await signIn(login)).teamId, "team-a")
  })

  /** Starts automations the way the scheduler does, and reports whose access each run has. */
  async function automations(t: TestContext, config = accountsConfig) {
    const { state, webSignIn } = world(t)
    const server = await serverWithSso(config)
    t.after(() => server.close())
    const { app, store, orchestrator } = server
    const browser = webSignIn(server)
    const signIn = async (teamId?: string) => {
      const { cookies } = await browser(teamId ? { teamId } : undefined)
      const id: string = (await app.inject({ url: "/api/me", cookies })).json().user.id
      return { id, cookies }
    }
    const start = async (ownerId: string) => {
      const now = new Date().toISOString()
      const automation = AutomationSchema.parse({
        id: `auto-${randomUUID()}`, name: "Nightly", ownerId, triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now,
      })
      await store.upsertAutomation(automation)
      const task = await orchestrator.startTask({ automation, userId: ownerId, prompt: automation.prompt })
      assert.ok(task)
      const access = async () => await automationCreator(store, task.run, task.session) ? task.session.teamId : "no access"
      return { access }
    }
    const startNow = async (ownerId: string) => (await start(ownerId)).access()
    return { state, server, store, signIn, start, startNow }
  }

  it("runs automations on the team they were made in after a switch, a sign-out, and an expired token", async t => {
    const { state, server, signIn, start, startNow } = await automations(t)
    // Someone whose first group is not a team was on that group's account before teams were checked.
    state.down = true
    const before = await signIn()
    state.down = false
    const a = await signIn("team-a")
    const running = await start(a.id)
    const b = await signIn("team-b")
    assert.equal(new Set([before.id, a.id, b.id]).size, 3)
    const teams = async () => [await startNow(before.id), await startNow(a.id), await startNow(b.id), await running.access()]
    assert.deepEqual(await teams(), ["all-staff", "team-a", "team-b", "team-a"])

    await server.app.inject({ method: "POST", url: "/api/auth/logout", cookies: b.cookies, headers: { origin: publicUrl } })
    state.now += 8 * 24 * 3600_000
    assert.deepEqual(await teams(), ["all-staff", "team-a", "team-b", "team-a"])
  })

  it("ends a team's automation access once the person leaves the team, without a new sign-in", async t => {
    const { state, signIn, start, startNow } = await automations(t)
    const a = await signIn("team-a")
    const running = await start(a.id)
    const b = await signIn("team-b")
    state.groups = ["all-staff", "team-b"]
    state.now += 3600_000
    assert.deepEqual([await startNow(a.id), await running.access(), await startNow(b.id)], ["no access", "no access", "team-b"])
    state.groups = []
    await signIn()
    assert.equal(await startNow(a.id), "no access")
  })

  it("ends automation access when the identity provider refuses to renew the login, until the next sign-in", async t => {
    const { state, signIn, startNow } = await automations(t)
    const a = await signIn("team-a")
    state.renewalRefused = true
    state.now += 3600_000
    assert.equal(await startNow(a.id), "no access")
    state.renewalRefused = false
    await signIn("team-a")
    assert.equal(await startNow(a.id), "team-a")
  })

  it("follows the person's current team when the login cannot be renewed", async t => {
    const setups = { "no token exchange": { ...accountsConfig, litellmApiUrl: undefined }, "no refresh token": accountsConfig }
    for (const [name, config] of Object.entries(setups)) await t.test(name, async t => {
      const { state, store, signIn, startNow } = await automations(t, config)
      state.refreshTokens = false
      state.groups = ["team-a"]
      const a = await signIn()
      state.groups = ["team-b"]
      state.now += 7200_000
      await signIn()
      assert.equal(await startNow(a.id), "team-b")
      if (config.litellmApiUrl) return
      await store.updateGatewayGrant(a.id, async () => null)
      assert.equal(await startNow(a.id), "team-b")
    })
  })

  it("runs a password account's automations on the team an admin gave it", async t => {
    const { store, startNow } = await automations(t)
    await store.ensureUser({
      id: "local", email: "local@example.test", name: "Local", role: "member", teamId: "team-b", passwordHash: await hashPassword("a long password"),
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    assert.equal(await startNow("local"), "team-b")
  })

  it("keeps a team's shared bots with that team after their owner switches", async t => {
    const { store, signIn } = await automations(t)
    const a = await signIn("team-a")
    const now = new Date().toISOString()
    const bot = BotSchema.parse({ id: "bot", name: "Reviewer", ownerId: a.id, visibility: "team", createdAt: now, updatedAt: now })
    await signIn("team-b")
    assert.deepEqual([await canUseBot(store, bot, "mate", "team-a"), await canUseBot(store, bot, "mate", "team-b")], [true, false])
  })
})

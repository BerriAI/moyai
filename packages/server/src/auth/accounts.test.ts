import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { AccountLogin } from "./account-login.js"
import { signSessionToken } from "./auth.js"
import { GatewayLogin } from "../gateway/login.js"
import { Accounts, SSO_SETTING_KEY, hashPassword } from "./accounts.js"
import { SsoConfiguration } from "./sso.js"
import { createServer } from "../index.js"
import { desktopKeyPair, openSignIn } from "@moyai/shared/desktop-sign-in"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GatewayCredentials } from "../credentials/gateway.js"
import { GatewaySettings } from "../gateway/settings.js"
import { ProfileStore } from "../profiles.js"
import { resolveSessionDefaults } from "../session-defaults.js"
import { SecretBox, WorkspaceMessages } from "../workspace/messages.js"

const publicUrl = "https://moyai.example.test"
const idpIssuer = "https://idp.example.test"
const gatewayUrl = "https://gateway.example.test"
const nextGatewayUrl = "https://next-gateway.example.test"
const legacyHttpGateway = "http://litellm.cluster.example.test:4000"
const sessionSecret = ["accounts", "test", "session", "secret", "with", "32", "chars"].join("-")
const deploymentKey = ["deployment", "gateway", "credential"].join("-")
const adminPassword = "correct horse battery"
const memberPassword = "member password 42"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: publicUrl,
  MOYAI_SESSION_SECRET: sessionSecret,
  LITELLM_API_URL: gatewayUrl,
  LITELLM_API_KEY: deploymentKey,
  MOYAI_TEMPORAL_ENABLED: "false",
})

function identityProvider(t: TestContext) {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "idp-key", use: "sig", alg: "ES256" }
  const idp = { nonce: "", sub: "okta-alice", email: "alice@example.test", emailVerified: true as boolean | string | undefined, groups: ["team-alpha"], gatewayAuth: [] as string[], gatewayRequests: [] as string[] }
  const idToken = () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const now = Math.floor(Date.now() / 1000)
    const input = `${encode({ typ: "JWT", alg: "ES256", kid: "idp-key" })}.${encode({
      iss: idpIssuer, aud: "moyai-web", sub: idp.sub, nonce: idp.nonce, iat: now, exp: now + 600,
      email: idp.email, email_verified: idp.emailVerified, name: idp.email.split("@")[0], groups: idp.groups,
    })}`
    return `${input}.${sign("sha256", Buffer.from(input), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
  }
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === `${idpIssuer}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: idpIssuer, authorization_endpoint: `${idpIssuer}/authorize`, token_endpoint: `${idpIssuer}/token`,
        jwks_uri: `${idpIssuer}/jwks`, code_challenge_methods_supported: ["S256"],
      })
    }
    if (url === `${idpIssuer}/jwks`) return Response.json({ keys: [jwk] })
    if (url === `${idpIssuer}/token`) return Response.json({ id_token: idToken(), access_token: "opaque", refresh_token: `refresh-${idp.sub}` })
    if ([gatewayUrl, nextGatewayUrl, legacyHttpGateway].some(base => url === `${base}/v1/models`)) {
      idp.gatewayRequests.push(url)
      idp.gatewayAuth.push(new Headers(init?.headers).get("authorization") ?? "")
      return Response.json({ data: [{ id: "claude-opus-4-6", owned_by: "anthropic" }] })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  return idp
}

type Call = Awaited<ReturnType<typeof moyai>>["call"]
type CookieFrom = Awaited<ReturnType<typeof moyai>>["cookieFrom"]

async function signInWithSso(call: Call, cookieFrom: CookieFrom, idp: ReturnType<typeof identityProvider>) {
  const start = await call("POST", "/api/auth/oidc/start")
  const authorize = new URL(start.json().url)
  assert.equal(authorize.searchParams.get("client_id"), "moyai-web")
  idp.nonce = authorize.searchParams.get("nonce")!
  const flow = cookieFrom(start, "__Host-moyai_oidc_login")
  return call("GET", `/auth/oidc/callback?code=code&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`, flow)
}

async function moyai(t: TestContext, options = config, store = new MemoryStore()) {
  const server = await createServer({ config: options, store })
  t.after(() => server.close())
  const { app } = server
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, cookies: Record<string, string> = {}, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) })
  const cookieFrom = (response: Awaited<ReturnType<typeof call>>, name: string) => {
    const cookie = response.cookies.find(c => c.name === name)
    assert.ok(cookie, `expected ${name} cookie`)
    return { [name]: cookie.value }
  }
  return { app, call, cookieFrom, store }
}

describe("accounts, roles and settings", () => {
  it("saves and clears a personal session default without changing other accounts or the last model", async t => {
    const { call, cookieFrom } = await moyai(t)
    const cookie = "__Host-moyai_account"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), cookie)
    const created = await call("POST", "/api/admin/users", admin,
      { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    assert.equal(created.statusCode, 201)
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), cookie)
    const adminId = (await call("GET", "/api/me", admin)).json().user.id
    const accountId = created.json().user.id
    const save = (choice: object | null, id = accountId) => call("PUT", "/api/me/session-preference", member, { accountId: id, choice })
    const profile = { kind: "profile", id: "review" }
    assert.equal((await save(profile)).statusCode, 400)
    assert.equal((await call("PUT", "/api/profiles/review", member, { harnessId: "codex", modelId: "openai/gpt-5" })).statusCode, 200)
    assert.equal((await save(profile, adminId)).statusCode, 409)
    assert.equal((await save({ kind: "pair", harnessId: "unknown", modelId: "openai/gpt-5" })).statusCode, 400)
    // An effort goes with a default that names its model; a harness default resolves its model per surface.
    assert.equal((await save({ kind: "harness", id: "codex", reasoningEffort: "high" })).statusCode, 400)
    for (const choice of [{ kind: "harness", id: "codex" }, { kind: "model", id: "openai/gpt-5", reasoningEffort: "high" },
      { kind: "pair", harnessId: "claude-code", modelId: "openai/gpt-5", reasoningEffort: "high" }, profile]) {
      assert.equal((await save(choice)).statusCode, 200)
      assert.deepEqual((await call("GET", "/api/me", member)).json().sessionPreference, choice)
      assert.equal((await call("GET", "/api/me", admin)).json().sessionPreference, null)
    }
    assert.equal((await save(null)).statusCode, 200)
    const me = (await call("GET", "/api/me", member)).json()
    assert.equal(me.sessionPreference, null)
  })

  it("saves personal preferences per account and lets only admins set organization instructions", async t => {
    const { call, cookieFrom } = await moyai(t)
    const cookie = "__Host-moyai_account"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), cookie)
    const created = await call("POST", "/api/admin/users", admin,
      { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), cookie)
    const adminId = (await call("GET", "/api/me", admin)).json().user.id
    const accountId = created.json().user.id
    const save = (text: string | null, id = accountId) => call("PUT", "/api/me/response-preference", member, { accountId: id, text })
    assert.equal((await save("Short replies", adminId)).statusCode, 409)
    assert.equal((await save("x".repeat(4001))).statusCode, 400)
    assert.deepEqual((await save("  Short replies  ")).json(), { responsePreference: "Short replies" })
    assert.equal((await call("GET", "/api/me", member)).json().responsePreference, "Short replies")
    assert.equal((await call("GET", "/api/me", admin)).json().responsePreference, null)
    const skip = (change: unknown, id = accountId) => call("PUT", "/api/me/knowledge-skips", member, { accountId: id, change })
    const skips = async (user = member) => (await call("GET", "/api/me", user)).json().knowledgeSkips
    const [one, two] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]
    const none = { team: false, entries: [] }
    assert.deepEqual(await skips(), none)
    assert.equal((await skip({ team: true }, adminId)).statusCode, 409)
    for (const bad of [{}, { team: "yes" }, { entry: one }, { entry: "one", skip: true }, { team: true, entry: one, skip: true }]) {
      assert.equal((await skip(bad)).statusCode, 400)
    }
    assert.deepEqual((await skip({ team: true })).json(), { knowledgeSkips: { team: true, entries: [] } })
    await Promise.all([skip({ entry: one, skip: true }), skip({ entry: two, skip: true }), skip({ entry: one, skip: true })])
    assert.deepEqual({ ...await skips(), entries: (await skips()).entries.sort() }, { team: true, entries: [one, two] })
    assert.deepEqual(await skips(admin), none)
    await skip({ team: false })
    await skip({ entry: one, skip: false })
    assert.deepEqual(await skips(), { team: false, entries: [two] })
    await skip({ entry: two, skip: false })
    assert.deepEqual(await skips(), none)
    assert.deepEqual((await save("  ")).json(), { responsePreference: null })
    assert.equal((await call("GET", "/api/me", member)).json().responsePreference, null)

    const path = "/api/admin/settings/organization-instructions"
    assert.equal((await call("GET", path)).statusCode, 401)
    assert.equal((await call("PUT", path, member, { text: "Cite sources" })).statusCode, 403)
    assert.deepEqual((await call("GET", path, admin)).json(), { text: null })
    assert.deepEqual((await call("PUT", path, admin, { text: "Cite sources" })).json(), { text: "Cite sources" })
    assert.deepEqual((await call("GET", path, admin)).json(), { text: "Cite sources" })
    assert.deepEqual((await call("PUT", path, admin, { text: null })).json(), { text: null })
  })

  it("hands a signed-in browser's session to the desktop app and nobody else", async t => {
    const { app, call, cookieFrom } = await moyai(t)
    const cookie = "__Host-moyai_account"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), cookie)
    const desktop = desktopKeyPair()
    const request = { key: desktop.publicKey, port: 50123, state: "s".repeat(43) }
    assert.equal((await call("POST", "/api/auth/desktop", {}, request)).statusCode, 401)
    assert.equal((await call("POST", "/api/auth/desktop", admin, { ...request, port: 80 })).statusCode, 400)
    // An all-zero X25519 key would make the encryption key predictable.
    assert.equal((await call("POST", "/api/auth/desktop", admin, { ...request, key: "A".repeat(43) })).statusCode, 400)
    assert.equal((await app.inject({
      method: "POST", url: "/api/auth/desktop", cookies: admin, payload: request, headers: { origin: "https://evil.example.test" },
    })).statusCode, 403)

    const approved = await app.inject({
      method: "POST", url: "/api/auth/desktop", cookies: { ...admin, unrelated: "private" }, payload: request,
      headers: { "cf-access-jwt-assertion": "access-token" },
    })
    assert.equal(approved.statusCode, 200)
    const url = new URL(approved.json().url)
    assert.equal(url.origin, "http://127.0.0.1:50123")
    assert.equal(url.searchParams.get("state"), request.state)
    const cookies = openSignIn(url.searchParams.get("session")!, desktop, request.state)
    assert.deepEqual(cookies, [{ name: cookie, value: admin[cookie] }, { name: "CF_Authorization", value: "access-token" }])
    assert.equal((await call("GET", "/api/me", { [cookie]: cookies[0].value })).json().user.email, "ada@example.test")
  })

  it("refuses to start without a database, so a restart cannot reopen first-run setup", async () => {
    await assert.rejects(createServer({ config }), /requires DATABASE_URL/)
  })

  it("keeps profiles under the sign-in ID when a session has no directory row", async t => {
    const { call, store } = await moyai(t, { ...config, authMode: "dev" })
    const user = {
      id: "team-alice", subject: "alice", teamId: "team-default",
      name: "Alice", email: "alice@example.test", role: "member" as const,
    }
    const cookies = { moyai_session: signSessionToken(user, config.sessionSecret) }
    const profiles = new ProfileStore(store, new SecretBox(config.sessionSecret))
    const review = { harnessId: "codex", modelId: "openai/gpt-5" }
    await profiles.save(user.id, "review", review)
    assert.equal((await call("GET", "/api/me", cookies)).json().directoryId, null)
    assert.deepEqual((await call("GET", "/api/profiles", cookies)).json().profiles, { review })
    const choice = { kind: "profile", id: "review" }
    assert.equal((await call("PUT", "/api/me/session-preference", cookies, { accountId: user.subject, choice })).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/me", cookies)).json().sessionPreference, choice)
    assert.equal((await call("PUT", "/api/profiles/another", cookies, review)).statusCode, 200)
    assert.deepEqual(await profiles.get(user.id, "another"), review)
    assert.equal((await call("DELETE", "/api/profiles/review", cookies)).statusCode, 200)
    assert.deepEqual(await profiles.all(user.id), { another: review })
  })

  it("finds a person for background work by directory ID or by a team-scoped sign-in ID", async () => {
    const accounts = new Accounts(config, new MemoryStore())
    await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const identity = { id: "oidc-team-scoped", subject: "oidc-person", email: "bo@example.test", name: "Bo", role: "member" as const, teamId: "team-alpha" }
    await accounts.recordSignIn(identity)
    assert.deepEqual([await accounts.isActive("oidc-person"), await accounts.isActive("oidc-team-scoped"), await accounts.isActive("oidc-unknown")], [true, true, false])
    await accounts.updateUser("oidc-person", { disabled: true })
    assert.deepEqual([await accounts.isActive("oidc-person"), await accounts.isActive("oidc-team-scoped")], [false, false])
  })

  it("keeps an admin who can sign in through SSO shutdown and identity provider changes", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom, store } = await moyai(t)
    const ada = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const adaId = (await call("GET", "/api/me", ada)).json().user.id
    await call("PUT", "/api/admin/sso", ada, { issuer: idpIssuer, clientId: "moyai-web" })
    const start = await call("POST", "/api/auth/oidc/start")
    const authorize = new URL(start.json().url)
    const flow = cookieFrom(start, "__Host-moyai_oidc_login")
    const state = encodeURIComponent(authorize.searchParams.get("state")!)
    idp.nonce = authorize.searchParams.get("nonce")!
    cookieFrom(await call("GET", `/auth/oidc/callback?code=code&state=${state}`, flow), "__Host-moyai_session")
    const aliceId = (await call("GET", "/api/admin/users", ada)).json().users.find((u: { email: string }) => u.email === "alice@example.test").id
    await call("PATCH", `/api/admin/users/${aliceId}`, ada, { role: "admin" })
    const again = await call("POST", "/api/auth/oidc/start")
    const againUrl = new URL(again.json().url)
    idp.nonce = againUrl.searchParams.get("nonce")!
    const relogin = await call("GET", `/auth/oidc/callback?code=code&state=${encodeURIComponent(againUrl.searchParams.get("state")!)}`, cookieFrom(again, "__Host-moyai_oidc_login"))
    const alice = cookieFrom(relogin, "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", alice)).json().user.role, "admin")
    await call("PATCH", `/api/admin/users/${adaId}`, alice, { role: "member" })
    const switched = await call("PUT", "/api/admin/sso", alice, { issuer: "https://other-idp.example.test", clientId: "moyai-web" })
    assert.equal(switched.statusCode, 409)
    await call("PATCH", `/api/admin/users/${adaId}`, alice, { role: "admin" })

    assert.equal((await call("DELETE", "/api/admin/sso", ada)).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${adaId}`, ada, { role: "member" })).statusCode, 409)
    assert.equal((await call("PATCH", `/api/admin/users/${adaId}`, ada, { disabled: true })).statusCode, 409)
    assert.equal((await call("DELETE", `/api/admin/users/${adaId}`, ada)).statusCode, 409)
    await store.putSetting("sso", { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "unreadable", scopes: "openid", teamClaim: "groups", audience: null })
    assert.equal((await call("PATCH", `/api/admin/users/${adaId}`, ada, { role: "member" })).statusCode, 409)
    assert.equal((await call("GET", "/api/me", ada)).json().user.role, "admin")
  })

  it("keeps password sign-in working when saved SSO settings cannot be read or the gateway has no key", async (t) => {
    identityProvider(t)
    const { call, cookieFrom, store } = await moyai(t, loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret,
      LITELLM_API_URL: gatewayUrl, MOYAI_TEMPORAL_ENABLED: "false",
    }))
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await store.putSetting("sso", { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "unreadable", scopes: "openid", teamClaim: "groups", audience: null })
    const options = await call("GET", "/api/auth/config")
    assert.equal(options.statusCode, 200)
    assert.equal(options.json().ssoSignIn, false)
    assert.equal((await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: adminPassword })).statusCode, 200)
    const unreadable = (await call("GET", "/api/admin/sso", admin)).json()
    assert.deepEqual([unreadable.configured, unreadable.hasClientSecret], [true, false])
    const resaved = await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })
    assert.equal(resaved.statusCode, 200)
    assert.equal((await call("GET", "/api/auth/config")).json().ssoSignIn, true)
    const models = await call("GET", "/api/models", admin)
    assert.equal(models.statusCode, 403)
    assert.match(models.json().error, /single sign-on/i)
    assert.equal((await call("GET", "/api/me", admin)).statusCode, 200)
  })

  it("creates the platform admin once on first run and signs them in with a password", async (t) => {
    const { call, cookieFrom } = await moyai(t)
    assert.deepEqual((await call("GET", "/api/auth/config")).json(),
      { mode: "accounts", setupRequired: true, passwordSignIn: true, ssoSignIn: false })
    assert.equal((await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: "short" })).statusCode, 400)

    const setup = await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "Ada@Example.test", password: adminPassword })
    assert.equal(setup.statusCode, 200)
    const admin = cookieFrom(setup, "__Host-moyai_account")
    const me = (await call("GET", "/api/me", admin)).json()
    assert.equal(me.user.role, "admin")
    assert.equal(me.user.email, "ada@example.test")
    assert.equal(me.signIn, "password")
    assert.equal((await call("GET", "/api/auth/config")).json().setupRequired, false)

    const again = await call("POST", "/api/auth/setup", {}, { name: "Mallory", email: "mallory@example.test", password: adminPassword })
    assert.equal(again.statusCode, 409)
    assert.equal(again.cookies.length, 0)

    assert.equal((await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: "wrong password!" })).statusCode, 401)
    assert.equal((await call("POST", "/api/auth/password", {}, { email: "nobody@example.test", password: adminPassword })).statusCode, 401)
    const signIn = await call("POST", "/api/auth/password", {}, { email: "ADA@example.test", password: adminPassword })
    assert.equal(signIn.statusCode, 200)
    assert.equal((await call("GET", "/api/me", cookieFrom(signIn, "__Host-moyai_account"))).json().user.role, "admin")

    await call("POST", "/api/auth/logout", admin)
    assert.equal((await call("GET", "/api/me", { "__Host-moyai_account": "forged.value" })).statusCode, 401)
  })

  it("lets admins manage users while members only see their own team", async (t) => {
    const { call, cookieFrom } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")

    const created = await call("POST", "/api/admin/users", admin,
      { name: "Grace", email: "grace@example.test", role: "member", teamId: "team-alpha", password: memberPassword })
    assert.equal(created.statusCode, 201)
    const grace = created.json().user
    assert.deepEqual([grace.role, grace.teamId, grace.signIn], ["member", "team-alpha", "password"])
    assert.equal((await call("POST", "/api/admin/users", admin,
      { name: "Twin", email: "GRACE@example.test", role: "member", password: memberPassword })).statusCode, 409)
    await call("POST", "/api/admin/users", admin, { name: "Linus", email: "linus@example.test", role: "member", teamId: "team-beta", password: memberPassword })

    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
    for (const [method, url] of [["GET", "/api/admin/users"], ["POST", "/api/admin/users"], ["GET", "/api/admin/sso"],
      ["PUT", "/api/admin/sso"], ["POST", "/api/admin/sso/entra/start"], ["POST", "/api/admin/sso/entra/finish"], ["PATCH", `/api/admin/users/${grace.id}`], ["DELETE", `/api/admin/users/${grace.id}`],
      ["GET", "/api/admin/integrations/slack"]] as const) {
      assert.equal((await call(method, url, member, method === "GET" || method === "DELETE" ? undefined : { role: "admin" })).statusCode, 403, `${method} ${url}`)
    }
    const team = (await call("GET", "/api/settings/team", member)).json()
    assert.equal(team.id, "team-alpha")
    assert.deepEqual(team.members.map((m: { email: string }) => m.email), ["grace@example.test"])
    await call("POST", "/api/admin/users", admin, { name: "Solo", email: "solo@example.test", role: "member", password: memberPassword })
    const solo = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "solo@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.deepEqual((await call("GET", "/api/settings/team", solo)).json(), { id: null, alias: null, members: [] })

    const promoted = await call("PATCH", `/api/admin/users/${grace.id}`, admin, { role: "admin" })
    assert.equal(promoted.json().user.role, "admin")
    assert.equal((await call("GET", "/api/admin/users", member)).statusCode, 200)

    const disabled = await call("PATCH", `/api/admin/users/${grace.id}`, admin, { disabled: true })
    assert.equal(disabled.json().user.disabled, true)
    assert.equal((await call("GET", "/api/me", member)).statusCode, 401)
    assert.equal((await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword })).statusCode, 403)

    const adminId = (await call("GET", "/api/me", admin)).json().user.id
    const demoteSelf = await call("PATCH", `/api/admin/users/${adminId}`, admin, { role: "member" })
    assert.equal(demoteSelf.statusCode, 409)
    assert.equal((await call("DELETE", `/api/admin/users/${adminId}`, admin)).statusCode, 409)
    assert.equal((await call("GET", "/api/me", admin)).json().user.role, "admin")

    assert.equal((await call("DELETE", `/api/admin/users/${grace.id}`, admin)).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/admin/users", admin)).json().users.map((u: { email: string }) => u.email),
      ["ada@example.test", "linus@example.test", "solo@example.test"])
  })

  it("rotates the session when a password user changes their password", async (t) => {
    const { call, cookieFrom } = await moyai(t)
    const first = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.equal((await call("POST", "/api/settings/password", first, { currentPassword: "not my password", password: memberPassword })).statusCode, 400)
    const changed = await call("POST", "/api/settings/password", first, { currentPassword: adminPassword, password: memberPassword })
    assert.equal(changed.statusCode, 200)
    assert.equal((await call("GET", "/api/me", first)).statusCode, 401)
    assert.equal((await call("GET", "/api/me", cookieFrom(changed, "__Host-moyai_account"))).statusCode, 200)
    assert.equal((await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: memberPassword })).statusCode, 200)

    const renamed = await call("PATCH", "/api/settings/profile", cookieFrom(changed, "__Host-moyai_account"), { name: "Ada Lovelace" })
    assert.equal(renamed.json().user.name, "Ada Lovelace")
  })

  it("lets only admins save or clear session defaults and exposes effective defaults to members", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/admin/settings/session-defaults"
    const input = { harnessId: "codex", modelId: "openai/gpt-5.4" }
    assert.equal((await call("GET", path)).statusCode, 401)
    assert.equal((await call("PUT", path, {}, input)).statusCode, 401)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.equal((await call("GET", path, member)).statusCode, 403)
    assert.equal((await call("PUT", path, member, input)).statusCode, 403)
    const fallback = { harnessId: "claude-code", modelId: config.defaultModel }
    const unset = await call("GET", path, admin)
    assert.equal(unset.statusCode, 200)
    assert.deepEqual(unset.json(), { harnessId: null, modelId: null, fallback })
    const saved = await call("PUT", path, admin, input)
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), { ...input, fallback })
    assert.deepEqual((await store.getSetting("session_defaults"))?.value, input)
    assert.equal((await call("PUT", path, admin, { harnessId: "not-a-harness" })).statusCode, 400)
    const replica = await moyai(t, config, store)
    assert.deepEqual((await replica.call("GET", path, admin)).json(), saved.json())
    assert.deepEqual((await replica.call("GET", "/api/harnesses", member)).json().defaults, input)
    assert.equal((await call("PUT", path, admin, { harnessId: "" })).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/harnesses", member)).json().defaults, input)
    assert.equal((await call("PUT", path, admin, { modelId: null })).statusCode, 200)
    assert.equal(await store.getSetting("session_defaults"), null)
    assert.deepEqual((await call("GET", "/api/harnesses", member)).json().defaults, fallback)
  })

  it("lets only admins disable harnesses and always keeps at least one enabled", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/admin/settings/harnesses"
    assert.equal((await call("GET", path)).statusCode, 401)
    assert.equal((await call("PUT", path, {}, { disabledHarnessIds: ["codex"] })).statusCode, 401)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.equal((await call("GET", path, member)).statusCode, 403)
    assert.equal((await call("PUT", path, member, { disabledHarnessIds: ["codex"] })).statusCode, 403)

    const initial = await call("GET", path, admin)
    assert.equal(initial.statusCode, 200)
    assert.deepEqual(initial.json(), {
      disabledHarnessIds: [],
      harnesses: [
        { id: "claude-code", name: "Claude Code", description: "Anthropic Claude Code via Zed ACP v1 stdio adapter", disabled: false, settings: null, settingsFile: ".claude/settings.json" },
        { id: "codex", name: "Codex", description: "OpenAI Codex via ACP v1 stdio adapter", disabled: false, settings: null, settingsFile: null },
        { id: "hermes", name: "Hermes", description: "Hermes coding harness via native ACP v1 stdio mode", disabled: false, settings: null, settingsFile: null },
        { id: "antigravity", name: "Antigravity", description: "Google Antigravity CLI (agy) via native ACP v1 stdio mode", disabled: false, settings: null, settingsFile: null },
        { id: "opencode", name: "OpenCode", description: "OpenCode coding agent via native ACP v1 stdio mode", disabled: false, settings: null, settingsFile: null },
        { id: "pi", name: "Pi", description: "Pi coding agent via the pi-acp ACP v1 stdio adapter", disabled: false, settings: null, settingsFile: null },
        { id: "copilot", name: "GitHub Copilot", description: "GitHub Copilot CLI via native ACP v1 stdio mode", disabled: false, settings: null, settingsFile: null },
        { id: "custom", name: "Custom ACP Harness", description: "Bring your own ACP v1 compliant coding harness", disabled: false, settings: null, settingsFile: null },
      ],
    })

    assert.equal((await call("PUT", path, admin, { disabledHarnessIds: ["warp"] })).statusCode, 400)
    const everything = await call("PUT", path, admin, { disabledHarnessIds: ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"] })
    assert.equal(everything.statusCode, 400)
    assert.match(everything.json().error, /At least one harness must stay enabled\./)
    const duplicated = await call("PUT", path, admin,
      { disabledHarnessIds: ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom", "claude-code"] })
    assert.equal(duplicated.statusCode, 400)
    assert.equal(await store.getSetting("disabled_harnesses"), null)

    const saved = await call("PUT", path, admin, { disabledHarnessIds: ["hermes", "codex", "codex"] })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json().disabledHarnessIds, ["codex", "hermes"])
    assert.deepEqual((await store.getSetting("disabled_harnesses"))?.value, { disabledHarnessIds: ["hermes", "codex"] })
    assert.deepEqual((await call("GET", path, admin)).json().disabledHarnessIds, ["codex", "hermes"])
    const catalog = await call("GET", "/api/harnesses", member)
    assert.deepEqual(catalog.json().harnesses.map((harness: { id: string }) => harness.id), ["claude-code", "antigravity", "opencode", "pi", "copilot", "custom"])

    assert.equal((await call("PUT", path, admin, { disabledHarnessIds: [] })).statusCode, 200)
    assert.equal(await store.getSetting("disabled_harnesses"), null)
    assert.equal((await call("GET", "/api/harnesses", member)).json().harnesses.length, 8)
  })

  it("applies harness restrictions only to the selected team's role and keeps global restrictions inherited", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, {
      name: "Ada", email: "ada@example.test", password: adminPassword,
    }), "__Host-moyai_account")
    async function addUser(name: string, teamId: string, role: "member" | "admin" = "member") {
      const email = `${name}@example.test`
      const added = await call("POST", "/api/admin/users", admin, { name, email, teamId, role, password: memberPassword })
      assert.equal(added.statusCode, 201)
      const signedIn = await call("POST", "/api/auth/password", {}, { email, password: memberPassword })
      return { id: added.json().user.id, cookies: cookieFrom(signedIn, "__Host-moyai_account") }
    }
    const member = await addUser("grace", "team-alpha")
    const { cookies: teamAdmin } = await addUser("alan", "team-alpha", "admin")
    const { cookies: otherTeam } = await addUser("linus", "team-beta")
    const existing = await call("POST", "/api/sessions", member.cookies, { harnessId: "claude-code" })
    assert.equal(existing.statusCode, 201)
    const sessionId = existing.json().session.id
    const path = "/api/admin/settings/harnesses"
    const scope = `${path}?teamId=team-alpha&role=member`
    assert.equal((await call("PUT", scope, member.cookies, { disabledHarnessIds: ["claude-code"] })).statusCode, 403)
    assert.equal((await call("PUT", path, admin, { disabledHarnessIds: ["codex"] })).statusCode, 200)
    const saved = await call("PUT", scope, admin, { disabledHarnessIds: ["claude-code"] })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json().disabledHarnessIds, ["claude-code"])
    assert.equal(saved.json().harnesses.find((harness: { id: string }) => harness.id === "codex").inherited, true)
    assert.deepEqual((await call("GET", scope, admin)).json(), saved.json())
    assert.equal((await call("PUT", scope, admin, { disabledHarnessIds: ["claude-code", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"] })).statusCode, 400)
    assert.equal((await call("PUT", path, admin, { disabledHarnessIds: ["codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"] })).statusCode, 400)
    assert.deepEqual((await call("GET", scope, admin)).json(), saved.json())

    const catalog = await call("GET", "/api/harnesses", member.cookies)
    assert.deepEqual(catalog.json().harnesses.map((harness: { id: string }) => harness.id), ["hermes", "antigravity", "opencode", "pi", "copilot", "custom"])
    assert.equal(catalog.json().defaults.harnessId, "hermes")
    const defaults = await call("POST", "/api/sessions", member.cookies, {})
    assert.equal(defaults.statusCode, 201)
    assert.equal(defaults.json().session.harnessId, "hermes")
    const blocked = await call("POST", "/api/sessions", member.cookies, { harnessId: "claude-code" })
    assert.equal(blocked.statusCode, 400)
    assert.match(blocked.json().error, /disabled for your role on this team/)
    assert.equal((await call("POST", `/api/sessions/${defaults.json().session.id}/switch-harness`, member.cookies, { harnessId: "claude-code" })).statusCode, 400)
    assert.equal((await call("POST", `/api/sessions/${sessionId}/messages`, member.cookies, { content: "continue" })).statusCode, 400)
    assert.deepEqual(await store.listRuns(sessionId), [])
    for (const cookies of [teamAdmin, otherTeam]) {
      assert.equal((await call("POST", "/api/sessions", cookies, { harnessId: "claude-code" })).statusCode, 201)
      assert.equal((await call("POST", "/api/sessions", cookies, { harnessId: "codex" })).statusCode, 400)
    }
    assert.equal((await call("PATCH", `/api/admin/users/${member.id}`, admin, { role: "admin" })).statusCode, 200)
    assert.equal((await call("POST", "/api/sessions", member.cookies, { harnessId: "claude-code" })).statusCode, 201)
  })

  it("uses the current team for turns in a password account's existing session", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, {
      name: "Ada", email: "ada@example.test", password: adminPassword,
    }), "__Host-moyai_account")
    const email = "grace@example.test"
    const added = await call("POST", "/api/admin/users", admin, {
      name: "Grace", email, teamId: "team-alpha", role: "member", password: memberPassword,
    })
    assert.equal(added.statusCode, 201)
    const cookies = cookieFrom(await call("POST", "/api/auth/password", {}, { email, password: memberPassword }), "__Host-moyai_account")
    const existing = await call("POST", "/api/sessions", cookies, { harnessId: "claude-code" })
    assert.equal(existing.statusCode, 201, existing.body)
    const sessionId = existing.json().session.id
    assert.equal((await call("PUT", "/api/admin/settings/harnesses?teamId=team-beta&role=member", admin, {
      disabledHarnessIds: ["claude-code"],
    })).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${added.json().user.id}`, admin, { teamId: "team-beta" })).statusCode, 200)
    assert.equal((await store.getSession(sessionId))?.teamId, "team-alpha")

    const turn = await call("POST", `/api/sessions/${sessionId}/messages`, cookies, { content: "continue" })
    assert.equal(turn.statusCode, 400, turn.body)
    assert.match(turn.json().error, /disabled for your role on this team/)
    assert.deepEqual(await store.listRuns(sessionId), [])
  })

  it("applies the owner's team policy to A2A and non-bot automation tasks that omit a team", async t => {
    const a2aSecret = ["accounts", "a2a", "test"].join("-")
    const { app, call, cookieFrom, store } = await moyai(t, { ...config, a2aSecret })
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, {
      name: "Ada", email: "ada@example.test", password: adminPassword,
    }), "__Host-moyai_account")
    const email = "grace@example.test"
    assert.equal((await call("POST", "/api/admin/users", admin, {
      name: "Grace", email, teamId: "team-alpha", role: "member", password: memberPassword,
    })).statusCode, 201)
    const cookies = cookieFrom(await call("POST", "/api/auth/password", {}, { email, password: memberPassword }), "__Host-moyai_account")
    const bot = await call("POST", "/api/bots", cookies, { name: "Reviewer", harnessId: "claude-code" })
    assert.equal(bot.statusCode, 201, bot.body)
    const automation = await call("POST", "/api/automations", cookies, {
      name: "Review", prompt: "Review CI", harnessId: "claude-code", cronExpression: "0 9 * * *",
    })
    assert.equal(automation.statusCode, 201, automation.body)
    assert.equal((await call("PUT", "/api/admin/settings/harnesses?teamId=team-alpha&role=member", admin, {
      disabledHarnessIds: ["claude-code"],
    })).statusCode, 200)

    const a2a = await app.inject({
      method: "POST", url: `/a2a/bots/${bot.json().bot.id}`,
      cookies, headers: { authorization: `Bearer ${a2aSecret}` },
      payload: { jsonrpc: "2.0", id: 1, method: "message/send",
        params: { message: { messageId: "msg-1", parts: [{ kind: "text", text: "Review CI" }] } } },
    })
    assert.equal(a2a.statusCode, 200, a2a.body)
    assert.match(a2a.json().error.message, /disabled for your role on this team/)
    const automated = await call("POST", `/api/automations/${automation.json().automation.id}/run`, cookies)
    assert.equal(automated.statusCode, 400, automated.body)
    assert.match(automated.json().error, /disabled for your role on this team/)
    assert.deepEqual(await store.listSessions(), [])
  })

  it("lets only admins save, replace and clear per-harness settings documents", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/admin/settings/harnesses/claude-code/settings"
    const settings = { extraKnownMarketplaces: { internal: { source: { source: "git", url: "https://git.example.test/plugins.git" } } } }
    assert.equal((await call("PUT", path, {}, { settings })).statusCode, 401)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.equal((await call("PUT", path, member, { settings })).statusCode, 403)
    assert.equal((await call("PUT", "/api/admin/settings/harnesses/warp/settings", admin, { settings })).statusCode, 404)
    assert.equal((await call("PUT", path, admin, { settings: ["not", "an", "object"] })).statusCode, 400)

    const saved = await call("PUT", path, admin, { settings })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json().harnesses.find((harness: { id: string }) => harness.id === "claude-code").settings, settings)
    assert.deepEqual((await store.getSetting("harness_settings"))?.value, { "claude-code": { settings } })
    const listed = await call("GET", "/api/admin/settings/harnesses", admin)
    assert.deepEqual(listed.json().harnesses.find((harness: { id: string }) => harness.id === "claude-code").settings, settings)

    // A harness without a settings file rejects new documents but can always clear.
    const unsupported = await call("PUT", "/api/admin/settings/harnesses/codex/settings", admin, { settings: { model: "gpt-5.4-codex" } })
    assert.equal(unsupported.statusCode, 400)
    assert.match(unsupported.json().error, /does not apply settings yet/)
    assert.equal((await call("PUT", "/api/admin/settings/harnesses/codex/settings", admin, { settings: null })).statusCode, 200)

    assert.equal((await call("PUT", path, admin, { settings: null })).statusCode, 200)
    assert.equal(await store.getSetting("harness_settings"), null)
    assert.equal((await call("PUT", path, admin, { settings })).statusCode, 200)
    assert.equal((await call("PUT", path, admin, { settings: {} })).statusCode, 200)
    assert.equal(await store.getSetting("harness_settings"), null)
  })

  it("infers the harness from the deployment or saved model unless an admin sets a harness", async t => {
    for (const [defaultModel, harnessId] of [
      ["openai/gpt-5.4", "codex"],
      ["anthropic/claude-fable-5", "claude-code"],
    ]) {
      const options = { ...config, defaultModel }
      const { call, cookieFrom, store } = await moyai(t, options)
      const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
      const path = "/api/admin/settings/session-defaults"
      const assertEffective = async (expected: { modelId: string; harnessId: string }) => {
        assert.deepEqual(await resolveSessionDefaults(store, options), expected)
        const catalog = await call("GET", "/api/harnesses", admin)
        assert.equal(catalog.statusCode, 200)
        assert.deepEqual(catalog.json().defaults, expected)
      }
      await assertEffective({ modelId: defaultModel, harnessId })
      const modelId = harnessId === "codex" ? "anthropic/claude-fable-5" : "openai/gpt-5.4"
      assert.equal((await call("PUT", path, admin, { modelId })).statusCode, 200)
      await assertEffective({ modelId, harnessId: harnessId === "codex" ? "claude-code" : "codex" })
      assert.equal((await call("PUT", path, admin, { harnessId })).statusCode, 200)
      await assertEffective({ modelId, harnessId })
    }
  })

  it("lets only admins turn YOLO mode off for every session", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/admin/settings/harness-permissions"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.equal((await call("PUT", path, member, { allowYolo: false })).statusCode, 403)
    assert.deepEqual((await call("GET", path, admin)).json(), { allowYolo: true })
    assert.equal((await call("PUT", path, admin, { allowYolo: "no" })).statusCode, 400)
    assert.deepEqual((await call("PUT", path, admin, { allowYolo: false })).json(), { allowYolo: false })
    assert.equal((await call("GET", "/api/harnesses", member)).json().yoloAllowed, false)
    assert.deepEqual((await call("PUT", path, admin, { allowYolo: true })).json(), { allowYolo: true })
    assert.equal(await store.getSetting("harness_permissions"), null)
  })

  it("keeps the effective default enabled after saving a configured or model-inferred disabled harness", async t => {
    const { call, cookieFrom } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.equal((await call("PUT", "/api/admin/settings/harnesses", admin, { disabledHarnessIds: ["codex"] })).statusCode, 200)
    for (const harnessId of ["codex", null]) {
      const modelId = "openai/gpt-5.4"
      const saved = await call("PUT", "/api/admin/settings/session-defaults", admin, { harnessId, modelId })
      assert.equal(saved.statusCode, 200)
      assert.equal(saved.json().harnessId, harnessId)
      const catalog = await call("GET", "/api/harnesses", admin)
      assert.equal(catalog.statusCode, 200)
      assert.deepEqual(catalog.json().defaults, { harnessId: "claude-code", modelId })
      assert.ok(catalog.json().harnesses.some((harness: { id: string }) => harness.id === catalog.json().defaults.harnessId))
    }
  })

  it("isolates password users' personal keys, checks effective grants and invalidates old turns", async t => {
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/settings/gateway-key"
    const settings = "/api/admin/integrations/gateway"
    const first = randomUUID(), second = randomUUID()
    let team = true
    let restricted = false
    let beforeValidation: (() => Promise<void>) | undefined
    let last = ""
    let lastSignal: RequestInit["signal"]
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      last = new Headers(init.headers).get("authorization") ?? ""
      if (String(url).endsWith("/v1/agents")) return Response.json([{
        agent_id: "reviewer", agent_name: "Reviewer", litellm_params: { api_key: "private" },
      }])
      lastSignal = init.signal
      if (beforeValidation) await beforeValidation()
      if (last !== "Bearer " + first && last !== "Bearer " + second) return new Response(null, { status: 401 })
      if (String(url).endsWith("/key/info")) return Response.json({ info: { user_id: "owner", team_id: team ? "team" : null, allowed_routes: restricted ? ["llm_api_routes"] : [] } })
      if (String(url).includes("/user/info")) return Response.json({ user_info: { user_id: "owner", user_role: "internal_user" } })
      return Response.json({ data: [{ id: "demo" }] })
    })
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, {
      name: "Ada", email: "ada@example.test", password: adminPassword,
    }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Bob", email: "bob@example.test", password: memberPassword, role: "member" })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "bob@example.test", password: memberPassword }), "__Host-moyai_account")
    const configure = (url: string) => call("PUT", settings, admin, { url, method: "personal-key" })
    assert.equal((await call("PUT", settings, admin, { url: gatewayUrl, method: "service-account", token: randomUUID() })).statusCode, 200)
    assert.equal((await call("POST", "/api/management", member, { group: "discover" })).statusCode, 403)
    assert.equal((await call("PUT", "/api/integrations/mcps/mail/credential", member, { credential: randomUUID() })).statusCode, 403)
    assert.equal((await configure("http://gateway.example.test")).statusCode, 200)
    assert.equal((await configure(gatewayUrl)).statusCode, 200)
    const user = (await call("GET", "/api/me", member)).json().user
    const currentRevision = async () => (await call("GET", path, member)).json().revision
    let revision = await currentRevision()
    const save = (token: string) => call("PUT", path, member, { action: "save", accountId: user.id, token, revision })
    assert.equal((await call("GET", "/api/models", member)).statusCode, 403)
    for (const url of ["/api/skills", "/api/integrations/mcps"]) {
      assert.equal((await call("GET", url, member)).statusCode, 403)
    }
    assert.equal((await call("POST", "/api/management", member, { group: "discover" })).statusCode, 403)
    assert.equal((await save(randomUUID())).statusCode, 400)
    // Both accounts are disconnected and share the same gateway revision.
    const stale = { action: "save", accountId: user.id, token: first, revision }
    assert.equal((await call("PUT", path, admin, stale)).statusCode, 409)
    assert.equal((await call("GET", path, admin)).json().connected, false)
    assert.deepEqual((await save(first)).json(), { connected: true, modelCount: 1 })
    assert.equal((await call("GET", path, admin)).json().connected, false)
    assert.ok(!(await call("GET", path, member)).body.includes(first))
    assert.ok(!(await store.getGatewayGrant("personal-gateway:" + user.id))?.includes(first))
    const gateway = new GatewaySettings(config, store)
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, gateway)
    const turn = await login.account(user.id)
    const snapshot = await gateway.current()
    let reads = 0
    const current = t.mock.method(gateway, "current", async () =>
      ++reads === 1 ? snapshot : { ...snapshot!, method: "service-account" as const, token: second })
    await login.request(user.id, "/v1/models", {}, turn.revision)
    assert.ok(last === "Bearer " + first)
    current.mock.restore()
    const signal = new AbortController().signal
    const events: string[] = []
    const onUpstreamRequest = () => {
      events.push("start")
      return { signal, finish: () => { events.push("finish") } }
    }
    await assert.rejects(login.request(user.id, "//invalid path", {}, turn.revision, onUpstreamRequest), { statusCode: 503 })
    assert.deepEqual(events, [])
    assert.equal((await login.request(user.id, "/v1/models", {}, turn.revision, onUpstreamRequest)).status, 200)
    assert.equal(lastSignal, signal)
    assert.deepEqual(events, ["start", "finish"])
    const client = new LiteLLMGateway(config, login, gateway)
    const access = await client.runnerAccess(user.id, "turn", "", true)
    const credentials = new GatewayCredentials(store, client)
    assert.ok(access.gatewayRevision)
    const delegate = credentials.delegationRequest(user.id, access.gatewayRevision)!
    last = ""
    await delegate("/a2a/moyai-worker", { method: "POST" })
    assert.equal(last, "Bearer " + first)
    last = ""
    const catalog = await call("GET", "/api/integrations/agents", member)
    assert.deepEqual(catalog.json(), { agents: [{ id: "reviewer", name: "Reviewer", description: "", skills: [] }] })
    assert.equal(last, "Bearer " + first)
    assert.ok(access.skills?.management)
    assert.ok(!JSON.stringify(access).includes(first))
    const discover = () => call("POST", "/api/management", member, { group: "discover" })
    assert.ok((await discover()).json().mcp.includes("request"))
    assert.equal((await discover()).json().models, false)
    // Providers and models change the gateway for everyone, so a member is refused before any write.
    assert.equal((await call("GET", "/api/integrations/gateway-models", member)).statusCode, 403)
    assert.equal((await call("POST", "/api/integrations/gateway-providers", member, { name: "work", provider: "openai", values: { api_key: randomUUID() } })).statusCode, 403)
    assert.equal((await call("GET", "/api/integrations/gateway-model-catalog?provider=openai", member)).statusCode, 403)
    team = false
    assert.ok(!(await discover()).json().mcp.includes("request"))
    restricted = true
    assert.equal((await discover()).statusCode, 403)
    assert.ok(last === "Bearer " + first)
    revision = await currentRevision()
    assert.equal((await save(second)).statusCode, 200)
    assert.equal((await call("PUT", path, member, { action: "remove", accountId: user.id, revision })).statusCode, 409)
    assert.equal((await save(first)).statusCode, 409)
    revision = await currentRevision()
    assert.equal(await login.hasActiveGrant(user.id, turn.revision), false)
    last = ""
    await assert.rejects(delegate("/a2a/moyai-worker", { method: "POST" }))
    assert.equal(last, "", "an old turn must not use the replacement key or deployment credential")
    assert.equal((await call("GET", "/api/models", member)).statusCode, 200)
    assert.ok(String(last) === "Bearer " + second)
    beforeValidation = async () => {
      beforeValidation = undefined
      assert.equal((await call("PUT", path, member, { action: "remove", accountId: user.id, revision })).statusCode, 200)
    }
    assert.equal((await save(first)).statusCode, 409)
    assert.equal((await call("GET", "/api/models", member)).statusCode, 403)
    revision = await currentRevision()
    assert.equal((await save(first)).statusCode, 200)
    revision = await currentRevision()
    beforeValidation = async () => {
      beforeValidation = undefined
      await configure(nextGatewayUrl)
    }
    assert.equal((await save(second)).statusCode, 409)
    assert.equal((await save(first)).statusCode, 409)
    assert.equal((await call("GET", path, member)).json().connected, false)
    assert.equal((await call("GET", "/api/models", member)).statusCode, 403)
    assert.equal((await call("DELETE", "/api/admin/users/" + user.id, admin)).statusCode, 200)
    assert.equal(await store.getGatewayGrant("personal-gateway:" + user.id), null)
  })

  it("configures a service account gateway without deployment values and never exposes the token", async (t) => {
    const idp = identityProvider(t)
    const standalone = { ...config, litellmApiKey: "", litellmApiUrl: undefined }
    const { call, cookieFrom, store } = await moyai(t, standalone)
    const path = "/api/admin/integrations/gateway"
    assert.equal((await call("GET", path)).statusCode, 401)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.equal((await call("GET", path, admin)).json().url, "")
    assert.deepEqual((await call("GET", "/api/models", admin)).json(), { models: [] })
    assert.equal((await call("GET", "/api/me", admin)).json().gatewayConnected, false)

    const token = randomUUID()
    const input = { url: gatewayUrl + "/v1/", method: "service-account", token }
    assert.equal((await call("POST", path + "/test", admin, input)).statusCode, 400)
    assert.deepEqual(idp.gatewayAuth, [])
    assert.equal((await call("GET", path, admin)).json().url, "")
    const saved = await call("PUT", path, admin, input)
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), { url: gatewayUrl, method: "service-account", hasToken: true, supportsPasswordSkills: true, updatedAt: saved.json().updatedAt })
    assert.ok(!saved.body.includes(token))
    assert.equal((await call("GET", "/api/me", admin)).json().gatewayConnected, true)
    const row = await store.getSetting("ai_gateway")
    assert.ok(row?.value.token)
    assert.ok(!JSON.stringify(row).includes(token))
    assert.equal((await call("GET", "/api/models", admin)).json().models[0].id, "claude-opus-4-6")
    assert.equal((await call("POST", path + "/test", admin)).json().modelCount, 1)
    assert.equal((await call("POST", path + "/test", admin, { ...input, url: nextGatewayUrl, token: randomUUID() })).json().modelCount, 1)
    assert.equal((await call("PUT", path, admin, { url: nextGatewayUrl, method: input.method })).statusCode, 400)

    const created = await call("POST", "/api/admin/users", admin, { name: "Bob", email: "bob@example.test", password: memberPassword, role: "member" })
    assert.equal(created.statusCode, 201)
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "bob@example.test", password: memberPassword }), "__Host-moyai_account")
    assert.equal((await call("GET", path, member)).statusCode, 403)
    assert.equal((await call("PUT", path, member, input)).statusCode, 403)
    assert.equal((await call("POST", path + "/test", member)).statusCode, 403)
    assert.equal((await call("GET", "/api/models", member)).statusCode, 200)
    assert.deepEqual(idp.gatewayRequests, Array(4).fill(`${gatewayUrl}/v1/models`))
    assert.deepEqual(idp.gatewayAuth, Array(4).fill(`Bearer ${token}`))

    assert.equal((await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })).statusCode, 200)
    const sso = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/models", sso)).statusCode, 200)
    assert.equal(idp.gatewayAuth.at(-1), `Bearer ${token}`)
    assert.equal((await call("GET", "/api/me", sso)).json().gatewaySignIn, false)

    const replica = await moyai(t, standalone, store)
    assert.equal((await replica.call("GET", "/api/models", admin)).statusCode, 200)
    const nextToken = randomUUID()
    assert.equal((await call("PUT", path, admin, { ...input, url: nextGatewayUrl, token: nextToken })).statusCode, 200)
    const nextAdmin = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.deepEqual((await replica.call("POST", path + "/test", nextAdmin)).json(), { modelCount: 1 })
    assert.equal(idp.gatewayRequests.at(-1), `${nextGatewayUrl}/v1/models`)
    assert.equal(idp.gatewayAuth.at(-1), `Bearer ${nextToken}`)
  })

  it("tests token exchange with the signed-in admin's IdP JWT and invalidates grants when the URL changes", async (t) => {
    const idp = identityProvider(t)
    idp.email = "ada@example.test"
    const standalone = { ...config, litellmApiKey: "", litellmApiUrl: undefined }
    const { call, cookieFrom } = await moyai(t, standalone)
    const path = "/api/admin/integrations/gateway"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: idp.email, password: adminPassword }), "__Host-moyai_account")
    assert.equal((await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })).statusCode, 200)
    const before = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", before)).json().gatewaySignIn, false)
    const exchange = { url: gatewayUrl, method: "token-exchange" }
    assert.equal((await call("POST", path + "/test", before)).statusCode, 400)
    assert.equal((await call("PUT", path, admin, { url: gatewayUrl, method: "personal-key" })).statusCode, 200)
    const sso = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", sso)).json().skillsEnabled, false)
    assert.equal((await call("GET", "/api/models", sso)).statusCode, 403)
    assert.equal((await call("PUT", path, admin, exchange)).statusCode, 200)
    assert.equal((await call("GET", "/api/me", before)).statusCode, 401)
    const alice = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.deepEqual((await call("POST", path + "/test", alice)).json(), { modelCount: 1 })
    assert.match(idp.gatewayAuth.at(-1) ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/)
    const me = (await call("GET", "/api/me", alice)).json()
    assert.equal(me.user.teamId, "team-alpha")
    assert.equal(me.gatewaySignIn, true)
    assert.equal((await call("GET", "/api/me", admin)).json().gatewaySignIn, false)
    assert.equal((await call("PUT", path, admin, { ...exchange, url: nextGatewayUrl })).statusCode, 200)
    assert.equal((await call("GET", "/api/me", alice)).statusCode, 401)
    assert.equal((await call("GET", "/api/me", admin)).statusCode, 200)
    assert.equal((await call("PUT", path, admin, exchange)).statusCode, 200)
    assert.equal((await call("GET", "/api/me", alice)).statusCode, 401)
  })

  it("seeds the gateway with an encrypted marker and keeps a seeded connection through an unchanged save", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom, store } = await moyai(t)
    const path = "/api/admin/integrations/gateway"
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const seed = await store.getSetting("ai_gateway_seed")
    assert.deepEqual(Object.keys(seed?.value ?? {}), ["marker"])
    assert.ok(typeof seed?.value.marker === "string")
    assert.notEqual(seed?.value.marker, deploymentKey)
    assert.notEqual(seed?.value.marker, gatewayUrl)
    assert.ok(!Object.values(seed?.value ?? {}).some(value => value === deploymentKey || value === gatewayUrl))
    const before = await store.getSetting("ai_gateway")
    assert.equal(before?.value.original, true)

    const unchanged = await call("PUT", path, admin, { url: gatewayUrl + "/", method: "token-exchange" })
    assert.equal(unchanged.statusCode, 200)
    assert.equal(unchanged.json().supportsPasswordSkills, true)
    assert.equal((await call("GET", "/api/me", admin)).json().skillsEnabled, true)
    const after = await store.getSetting("ai_gateway")
    assert.equal(after?.value.original, true)
    assert.equal(after?.value.token, before?.value.token)
    assert.equal(after?.value.revision, before?.value.revision)
    assert.equal((await call("GET", "/api/models", admin)).statusCode, 200)
    assert.equal(idp.gatewayAuth.at(-1), `Bearer ${deploymentKey}`)
    assert.equal(after?.value.revision, undefined)

    idp.email = "ada@example.test"
    assert.equal((await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })).statusCode, 200)
    const sso = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("PUT", path, admin, { url: gatewayUrl, method: "token-exchange" })).statusCode, 200)
    assert.equal((await store.getSetting("ai_gateway"))?.value.revision, undefined)
    assert.equal((await call("GET", "/api/me", sso)).statusCode, 200)

    const test = await call("POST", path + "/test", admin, { url: gatewayUrl, method: "token-exchange" })
    assert.equal(test.statusCode, 403)
    assert.match(test.json().error, /single sign-on/i)
    assert.equal(idp.gatewayAuth.filter(h => h === `Bearer ${deploymentKey}`).length, 1)

    const changedConnection = await call("PUT", path, admin, { url: nextGatewayUrl, method: "token-exchange" })
    assert.equal(changedConnection.statusCode, 200)
    assert.equal(changedConnection.json().supportsPasswordSkills, false)
    assert.equal((await call("GET", "/api/me", admin)).json().skillsEnabled, false)
    const changed = await store.getSetting("ai_gateway")
    assert.notEqual(changed?.value.revision, before?.value.revision)
    assert.equal(changed?.value.original, undefined)
    assert.equal(changed?.value.token, undefined)
  })

  it("tells a password administrator to use single sign-on when the gateway exchanges tokens, without the service key", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const changed = await call("PUT", "/api/admin/integrations/gateway", admin, { url: nextGatewayUrl, method: "token-exchange" })
    assert.equal(changed.statusCode, 200)
    const login = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const models = await call("GET", "/api/models", login)
    assert.equal(models.statusCode, 403)
    assert.match(models.json().error, /single sign-on/i)
    assert.deepEqual(idp.gatewayRequests, [])
    assert.ok(!idp.gatewayAuth.includes(`Bearer ${deploymentKey}`))
  })

  it("seeds an accounts-only LITELLM_API_BASE and key as a service account, and rejects unsafe gateway roots", async (t) => {
    const idp = identityProvider(t)
    const local = { MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret, MOYAI_TEMPORAL_ENABLED: "false" }
    const env = { ...local, LITELLM_API_KEY: deploymentKey }
    const base = await moyai(t, loadConfig({ ...env, LITELLM_API_BASE: gatewayUrl + "/v1/" }))
    const row = await base.store.getSetting("ai_gateway")
    assert.equal(row?.value.method, "service-account")
    assert.equal(row?.value.original, true)
    assert.ok(typeof row?.value.token === "string")
    assert.ok(!Object.values(row?.value ?? {}).includes(deploymentKey))

    const legacy = await moyai(t, loadConfig({ ...env, LITELLM_API_BASE: nextGatewayUrl, LITELLM_API_URL: gatewayUrl }))
    const legacyRow = await legacy.store.getSetting("ai_gateway")
    assert.equal(legacyRow?.value.method, "token-exchange")
    assert.equal((await legacy.call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword })).statusCode, 200)

    const unsafe = await moyai(t, loadConfig({ ...env, LITELLM_API_BASE: ["https://", "user", ":", "pass", "@gateway.example.test/v1"].join("") }))
    assert.ok(!(await unsafe.store.getSetting("ai_gateway")))

    const stored = new MemoryStore()
    await stored.putSetting("ai_gateway", { url: "https://gateway.example.test?x=1", method: "service-account" })
    const persisted = await moyai(t, loadConfig(local), stored)
    const admin = persisted.cookieFrom(await persisted.call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.equal((await persisted.call("GET", "/api/admin/integrations/gateway", admin)).json().url, "")
    assert.deepEqual(idp.gatewayAuth, [])
  })

  it("preserves a deployment-configured HTTP gateway without allowing other non-loopback HTTP settings", async t => {
    const idp = identityProvider(t)
    const options = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret, MOYAI_TEMPORAL_ENABLED: "false",
      LITELLM_API_BASE: legacyHttpGateway + "/v1/", LITELLM_API_KEY: deploymentKey,
    })
    const { call, cookieFrom } = await moyai(t, options)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const path = "/api/admin/integrations/gateway"
    assert.equal((await call("GET", path, admin)).json().url, legacyHttpGateway)
    assert.equal((await call("PUT", path, admin, { url: legacyHttpGateway + "/v1/", method: "service-account" })).statusCode, 200)
    assert.deepEqual((await call("POST", path + "/test", admin)).json(), { modelCount: 1 })
    assert.deepEqual(idp.gatewayRequests, [legacyHttpGateway + "/v1/models"])
    assert.equal(idp.gatewayAuth[0], `Bearer ${deploymentKey}`)
    assert.equal((await call("PUT", path, admin, { url: legacyHttpGateway, method: "token-exchange" })).statusCode, 200)
    assert.equal((await call("PUT", path, admin, { url: legacyHttpGateway + "/other", method: "service-account", token: deploymentKey })).statusCode, 200)
    assert.equal((await call("GET", path, admin)).json().url, legacyHttpGateway + "/other")
  })

  it("accepts a freshly saved in-cluster HTTP gateway and an HTTP accounts bootstrap, but not unsafe or browser-facing HTTP", async t => {
    const idp = identityProvider(t)
    const env = { MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret, MOYAI_TEMPORAL_ENABLED: "false", LITELLM_API_KEY: deploymentKey }
    const bootstrapped = loadConfig({ ...env, LITELLM_API_URL: legacyHttpGateway + "/v1" })
    assert.equal(bootstrapped.litellmApiUrl, legacyHttpGateway)
    assert.equal(bootstrapped.litellmApiBase, legacyHttpGateway + "/v1")
    const seeded = await moyai(t, bootstrapped)
    assert.deepEqual([(await seeded.store.getSetting("ai_gateway"))?.value.url, (await seeded.store.getSetting("ai_gateway"))?.value.method], [legacyHttpGateway, "token-exchange"])

    const { call, cookieFrom } = await moyai(t, loadConfig(env))
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    const path = "/api/admin/integrations/gateway"
    const saved = await call("PUT", path, admin, { url: legacyHttpGateway + "/", method: "service-account", token: "fresh-credential" })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.json().url, legacyHttpGateway)
    assert.deepEqual((await call("POST", path + "/test", admin)).json(), { modelCount: 1 })
    assert.deepEqual(idp.gatewayRequests, [legacyHttpGateway + "/v1/models"])
    for (const url of [["http://", "user", ":", "pass", "@litellm.cluster.example.test"].join(""), legacyHttpGateway + "?a=1", legacyHttpGateway + "#a", "ftp://litellm.cluster.example.test"]) {
      assert.equal((await call("PUT", path, admin, { url, method: "service-account", token: "fresh-credential" })).statusCode, 400)
    }

    const browserFacing = { MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret }
    assert.throws(() => loadConfig({ ...browserFacing, MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: legacyHttpGateway }), /HTTPS URL or HTTP loopback/)
    assert.throws(() => new GatewayLogin({ ...bootstrapped, litellmApiBase: legacyHttpGateway + "/v1" }, new MemoryStore()), /HTTPS URL or HTTP loopback/)
  })

  it("exposes gateway connector URLs through the account login wrapper", () => {
    const login = new AccountLogin(config, new MemoryStore(), { startPath: "", callbackPath: "", current: async () => null })
    assert.equal(login.mcpDashboardUrl, gatewayUrl + "/ui/mcp-servers")
    assert.equal(login.mcpConnectUrl, gatewayUrl + "/ui/connect")
    assert.equal(login.gatewayUiRoot, gatewayUrl)
  })

  it("keeps password sender links active across gateway changes without accepting stale run credentials", async () => {
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    const { id } = await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const gateway = new GatewaySettings(config, store)
    await gateway.seed()
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, gateway)
    const { revision: linkedRevision } = await login.senderLogin.account(id)
    const { revision: oldRunRevision } = await login.account(id, linkedRevision)

    await gateway.save({ url: nextGatewayUrl, method: "service-account", token: randomUUID() })
    assert.equal(await login.senderLogin.hasActiveGrant(id, linkedRevision), true)
    assert.equal((await login.senderLogin.account(id)).revision, linkedRevision)
    const { revision: newRunRevision } = await login.account(id, linkedRevision)
    assert.notEqual(newRunRevision, oldRunRevision)
    await assert.rejects(login.request(id, "/v1/models", {}, oldRunRevision), { statusCode: 401 })

    await store.updateUser(id, { revokeSessions: true })
    assert.equal(await login.senderLogin.hasActiveGrant(id, linkedRevision), false)
  })

  it("accepts a legacy gateway-suffixed password link for the current epoch and team in sender and runner-account scope only", async () => {
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    const { id } = await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const gateway = new GatewaySettings(config, store)
    await gateway.seed()
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, gateway)
    const { revision: linked } = await login.senderLogin.account(id)
    await gateway.save({ url: nextGatewayUrl, method: "service-account", token: randomUUID() })
    const legacy = `${linked}:${randomUUID()}`

    assert.equal(await login.senderLogin.hasActiveGrant(id, legacy), true)
    assert.equal((await login.senderLogin.account(id, legacy)).revision, linked)
    const run = await login.account(id, legacy)
    assert.equal(run.revision, `${linked}:${(await gateway.current())?.revision}`)
    assert.equal(await login.hasActiveGrant(id, legacy), false)
    await assert.rejects(login.request(id, "/v1/models", {}, legacy), { statusCode: 401 })
    for (const invalid of [`${linked}:not-a-uuid`, `${linked}:${randomUUID()}:x`, `${linked}x:${randomUUID()}`, `password:${Number(linked.split(":")[1]) + 1}:`]) {
      assert.equal(await login.senderLogin.hasActiveGrant(id, invalid), false)
      await assert.rejects(login.account(id, invalid), { statusCode: 401 })
    }

    await store.updateUser(id, { revokeSessions: true })
    assert.equal(await login.senderLogin.hasActiveGrant(id, legacy), false)
    await assert.rejects(login.account(id, legacy), { statusCode: 401 })
    await accounts.updateUser(id, { teamId: "team-alpha" })
    assert.equal(await login.senderLogin.hasActiveGrant(id, legacy), false)
  })

  it("uses the current request revision for a password Slack link's model catalog", async t => {
    const idp = identityProvider(t)
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    const { id } = await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const settings = new GatewaySettings(config, store)
    await settings.seed()
    await settings.save({ url: gatewayUrl, method: "service-account", token: randomUUID() })
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, settings)
    const gateway = new LiteLLMGateway(config, login, settings)
    const { user, revision: legacy } = await login.account(id)
    const { revision: linked } = await login.senderLogin.account(id)
    assert.equal(legacy, `${linked}:${(await settings.current())?.revision}`)
    const box = new SecretBox(config.sessionSecret)
    const key = "slack:sender:test:U1"
    const saveLink = (revision: string) => store.updateGatewayGrant(key, async () => box.seal(key, {
      linkId: "link", account: { userId: id, teamId: user.teamId, revision },
    }))
    const messages = new WorkspaceMessages({ id: "slack", name: "Slack" }, store, config, {
      createSession: async () => assert.fail("unexpected session"),
      startTurn: async () => assert.fail("unexpected turn"),
      watchEvents: () => assert.fail("unexpected event watch"),
    }, login.senderLogin)

    for (const stored of [legacy, linked]) {
      await saveLink(stored)
      const profile = await messages.profile("test", "U1")
      assert.equal(profile?.account.revision, linked)
      assert.deepEqual((await gateway.listModels(id, profile.account.revision, "sender")).map(model => model.id), ["claude-opus-4-6"])
    }
    assert.deepEqual(idp.gatewayRequests, Array(2).fill(gatewayUrl + "/v1/models"))
    await settings.save({ url: nextGatewayUrl, method: "service-account", token: randomUUID() })
    await assert.rejects(login.request(id, "/v1/models", {}, legacy), { statusCode: 401 })
    await store.updateUser(id, { revokeSessions: true })
    assert.equal(await messages.profile("test", "U1"), undefined)
    await assert.rejects(gateway.listModels(id, linked, "sender"), { statusCode: 401 })
    assert.equal(idp.gatewayRequests.length, 2)
  })

  it("binds a fresh password Slack link dispatch to the current gateway revision", async () => {
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    const { id } = await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const gateway = new GatewaySettings(config, store)
    await gateway.seed()
    await gateway.save({ url: nextGatewayUrl, method: "service-account", token: randomUUID() })
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, gateway)
    const { revision: linked } = await login.senderLogin.account(id)
    assert.match(linked, /^password:\d+:$/)
    const run = await login.account(id, linked)
    assert.equal(run.revision, `${linked}:${(await gateway.current())?.revision}`)
    assert.equal(await login.hasActiveGrant(id, run.revision), true)
  })

  it("attributes catalog, relay and connection test requests only to saved LiteLLM gateways", async (t) => {
    const store = new MemoryStore()
    const { id } = await new Accounts(config, store).setup({
      name: "Ada", email: "ada@example.test", password: adminPassword,
    })
    const settings = new GatewaySettings(config, store)
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, settings)
    const gateway = new LiteLLMGateway(config, login, settings)
    const requests: Array<{ url: string; tags: string | null; agent: string | null }> = []
    t.mock.method(globalThis, "fetch", async (input: URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requests.push({ url: String(input), tags: headers.get("x-litellm-tags"), agent: headers.get("user-agent") })
      return Response.json({ data: [] })
    })

    for (const url of ["https://api.openai.com", "https://api.anthropic.com", gatewayUrl]) {
      await settings.save({ url: url + "/v1", method: "service-account", token: randomUUID() })
      await gateway.listModels(id)
      await login.request(id, "/v1/chat/completions", { headers: gateway.buildAttributionHeaders({
        userId: id, sessionId: "session", runId: "run", harnessId: "codex",
      }) })
      assert.deepEqual(await settings.test(async () => assert.fail("unexpected token exchange")), { modelCount: 0 })
      const tagged = url === gatewayUrl
      assert.deepEqual(requests.splice(0), [
        { url: url + "/v1/models", tags: tagged ? "moyai" : null, agent: tagged ? "Moyai" : null },
        { url: url + "/v1/chat/completions", tags: tagged ? "moyai,moyai-harness:codex,moyai-session:session" : null, agent: tagged ? "Moyai" : null },
        { url: url + "/v1/models", tags: tagged ? "moyai" : null, agent: tagged ? "Moyai" : null },
      ])
    }
  })

  it("sends service account requests only beneath the configured gateway root", async (t) => {
    const urls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      urls.push(String(input))
      assert.equal(init?.redirect, "error")
      return new Response("{}")
    }) as typeof fetch
    t.after(() => { globalThis.fetch = original })
    const settings = new GatewaySettings(config, new MemoryStore())
    const connection = { url: gatewayUrl + "/team/", method: "service-account" as const, token: "x" }
    await settings.request(connection, "/v1/models?limit=2", {})
    assert.deepEqual(urls, [`${gatewayUrl}/team/v1/models?limit=2`])
    for (const path of ["//other.example.test/v1", "https://other.example.test/v1", "/../../admin", "/%2e%2e/admin", "\\other"]) {
      assert.throws(() => settings.request(connection, path, {}), { statusCode: 503 })
    }
    for (const url of [["https://", "user", "@gateway.example.test"].join(""), gatewayUrl + "?a=1", gatewayUrl + "#a", "ftp://gateway.example.test"]) {
      assert.throws(() => settings.request({ ...connection, url }, "/v1/models", {}), { statusCode: 503 })
    }
    const http = { ...connection, url: legacyHttpGateway + "/team/" }
    await settings.request(http, "/v1/models?limit=2", {})
    assert.equal(urls.at(-1), `${legacyHttpGateway}/team/v1/models?limit=2`)
    for (const path of ["//other.example.test/v1", "https://other.example.test/v1", "/../../admin"]) {
      assert.throws(() => settings.request(http, path, {}), { statusCode: 503 })
    }
    assert.equal(urls.length, 2)
  })

  it("starts the upstream hook only after validating the configured gateway request", async t => {
    const store = new MemoryStore()
    const { id } = await new Accounts(config, store).setup({
      name: "Ada", email: "ada@example.test", password: adminPassword,
    })
    const settings = new GatewaySettings(config, store)
    const login = new AccountLogin(config, store, { startPath: "", callbackPath: "", current: async () => null }, settings)
    const signal = new AbortController().signal
    const events: string[] = []
    const onUpstreamRequest = () => {
      events.push("start")
      return { signal, finish: () => { events.push("finish") } }
    }
    const networkError = new Error("network failure")
    let fail = false
    t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
      assert.equal(init.signal, signal)
      events.push("fetch")
      if (fail) throw networkError
      return Response.json({})
    })
    await settings.save({ url: gatewayUrl, method: "service-account", token: randomUUID() })
    await assert.rejects(login.request(id, "//invalid path", {}, undefined, onUpstreamRequest), { statusCode: 503 })
    assert.deepEqual(events, [])
    assert.equal((await login.request(id, "/v1/models", {}, undefined, onUpstreamRequest)).status, 200)
    assert.deepEqual(events.splice(0), ["start", "fetch", "finish"])
    fail = true
    await assert.rejects(login.request(id, "/v1/models", {}, undefined, onUpstreamRequest), networkError)
    assert.deepEqual(events, ["start", "fetch", "finish"])
  })

  it("configures SSO in Settings and adds identity provider users as members of their LiteLLM team", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    assert.equal((await call("POST", "/api/auth/oidc/start")).statusCode, 503)

    const invalid = await call("PUT", "/api/admin/sso", admin, { issuer: "https://unreachable.example.test", clientId: "moyai-web" })
    assert.equal(invalid.statusCode, 400)
    const saved = await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "idp-client-value" })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), {
      configured: true, issuer: idpIssuer, clientId: "moyai-web", hasClientSecret: true, scopes: "openid profile email offline_access",
      teamClaim: "groups", audience: "", callbackUrl: `${publicUrl}/auth/oidc/callback`, updatedAt: saved.json().updatedAt,
    })
    assert.doesNotMatch(saved.body, /idp-client-value/)
    const kept = await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web", teamClaim: "groups" })
    assert.equal(kept.json().hasClientSecret, true)
    const removedSecret = await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web", removeClientSecret: true })
    assert.equal(removedSecret.json().hasClientSecret, false)
    assert.equal((await call("GET", "/api/auth/config")).json().ssoSignIn, true)

    const signIn = () => signInWithSso(call, cookieFrom, idp)
    const callback = await signIn()
    assert.equal(callback.headers.location, "/")
    const alice = cookieFrom(callback, "__Host-moyai_session")
    const me = (await call("GET", "/api/me", alice)).json()
    assert.deepEqual([me.user.role, me.user.teamId, me.signIn], ["member", "team-alpha", "sso"])
    assert.equal((await call("GET", "/api/admin/users", alice)).statusCode, 403)

    const listed = (await call("GET", "/api/admin/users", admin)).json().users
    const aliceRow = listed.find((u: { email: string }) => u.email === "alice@example.test")
    assert.deepEqual([aliceRow.role, aliceRow.teamId, aliceRow.signIn], ["member", "team-alpha", "sso"])
    assert.ok(aliceRow.lastSignInAt)
    assert.equal((await call("PATCH", `/api/admin/users/${aliceRow.id}`, admin, { teamId: "team-beta" })).statusCode, 400)

    await call("PATCH", `/api/admin/users/${aliceRow.id}`, admin, { role: "admin" })
    assert.equal((await call("GET", "/api/me", alice)).json().user.role, "admin")
    assert.equal((await call("GET", "/api/admin/users", alice)).statusCode, 200)

    await call("GET", "/api/models", alice)
    await call("GET", "/api/models", admin)
    assert.equal(idp.gatewayAuth.length, 2)
    assert.notEqual(idp.gatewayAuth[0], `Bearer ${deploymentKey}`)
    assert.equal(idp.gatewayAuth[1], `Bearer ${deploymentKey}`)

    await call("PATCH", `/api/admin/users/${aliceRow.id}`, admin, { disabled: true })
    assert.equal((await call("GET", "/api/me", alice)).statusCode, 401)
    assert.equal((await signIn()).headers.location, "/?signin=disabled")
    idp.groups = ["team-beta"]
    assert.equal((await signIn()).headers.location, "/?signin=disabled")
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 2)

    await call("PATCH", `/api/admin/users/${aliceRow.id}`, admin, { disabled: false })
    assert.equal((await call("GET", "/api/me", alice)).statusCode, 401)
    const ssoAdmin = cookieFrom(await signIn(), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/settings/team", ssoAdmin)).json().id, "team-beta")
    const adaId = (await call("GET", "/api/me", admin)).json().user.id
    assert.equal((await call("PATCH", `/api/admin/users/${adaId}`, ssoAdmin, { role: "member" })).statusCode, 200)
    assert.equal((await call("DELETE", "/api/admin/sso", ssoAdmin)).statusCode, 409)
    assert.equal((await call("GET", "/api/auth/config")).json().ssoSignIn, true)
    await call("PATCH", `/api/admin/users/${adaId}`, ssoAdmin, { role: "admin" })
    assert.equal((await call("DELETE", `/api/admin/users/${aliceRow.id}`, admin)).statusCode, 200)
    assert.equal((await call("GET", "/api/me", ssoAdmin)).statusCode, 401)
    assert.deepEqual((await call("GET", "/api/admin/users", admin)).json().users.map((u: { email: string }) => u.email), ["ada@example.test"])

    const beforeReconnect = cookieFrom(await signIn(), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", beforeReconnect)).statusCode, 200)
    assert.equal((await call("DELETE", "/api/admin/sso", admin)).statusCode, 200)
    assert.equal((await call("GET", "/api/auth/config")).json().ssoSignIn, false)
    await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })
    assert.equal((await call("GET", "/api/me", beforeReconnect)).statusCode, 401)
  })

  it("keeps Entra setup details, and drops a setup that was abandoned or overtaken", async (t) => {
    identityProvider(t)
    const sso = new SsoConfiguration(config, new MemoryStore())
    const input = { issuer: idpIssuer, clientId: "entra-app", clientSecret: "first-value" }
    const details = { assignUrl: "https://entra.example.test/assign", secretExpiresAt: "2028-12-22T00:00:00Z" }
    const signal = new AbortController().signal

    const revision = await sso.revision()
    await assert.rejects(sso.save(input, { details, revision, signal: AbortSignal.abort() }), /cancelled/)
    assert.equal((await sso.view()).configured, false)
    await sso.save(input, { details, revision, signal })
    assert.deepEqual((await sso.view()).entra, details)
    await assert.rejects(sso.save({ ...input, clientId: "late-app" }, { details, revision, signal }), /changed while Entra was connecting/)
    assert.equal((await sso.view()).clientId, "entra-app")

    assert.equal((await sso.save({ issuer: idpIssuer, clientId: "entra-app" })).entra?.secretExpiresAt, details.secretExpiresAt)
    const { entra } = await sso.save({ ...input, clientSecret: "second-value" })
    assert.deepEqual([entra?.assignUrl, entra?.secretExpiresAt], [details.assignUrl, undefined])
    assert.equal((await sso.save({ ...input, clientId: "by-hand" })).entra, undefined)

    const store = new MemoryStore()
    const other = new SsoConfiguration(config, store)
    await new Accounts(config, store).setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const whileOff = await other.revision()
    await other.save(input)
    await other.clear()
    await assert.rejects(other.save(input, { details, revision: whileOff, signal }), /changed while Entra was connecting/)
    assert.equal((await other.view()).configured, false)
  })

  it("starts a deployment with SSO from Helm values, no setup screen, and the first sign-in as admin", async (t) => {
    const idp = identityProvider(t)
    const seeded = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: sessionSecret, MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_SSO_ISSUER: `${idpIssuer}/`, MOYAI_SSO_CLIENT_ID: "moyai-web", MOYAI_SSO_CLIENT_SECRET: "idp-client-value",
    })
    const store = new MemoryStore()
    const { call, cookieFrom } = await moyai(t, seeded, store)
    assert.deepEqual((await call("GET", "/api/auth/config")).json(), { mode: "accounts", setupRequired: false, passwordSignIn: true, ssoSignIn: true })
    assert.equal((await call("POST", "/api/auth/setup", {}, { name: "Mallory", email: "mallory@example.test", password: adminPassword })).statusCode, 409)

    const alice = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", alice)).json().user.role, "admin")
    const sso = (await call("GET", "/api/admin/sso", alice)).json()
    assert.deepEqual([sso.issuer, sso.clientId, sso.hasClientSecret], [idpIssuer, "moyai-web", true])
    Object.assign(idp, { sub: "okta-carol", email: "carol@example.test" })
    const carol = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", carol)).json().user.role, "member")

    const ids = Object.fromEntries((await call("GET", "/api/admin/users", alice)).json().users.map((u: { email: string; id: string }) => [u.email, u.id]))
    assert.equal((await call("PATCH", `/api/admin/users/${ids["carol@example.test"]}`, alice, { role: "admin" })).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${ids["alice@example.test"]}`, alice, { role: "member" })).statusCode, 200)
    Object.assign(idp, { sub: "okta-alice", email: "alice@example.test" })
    const again = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", again)).json().user.role, "member")

    assert.equal((await call("PUT", "/api/admin/sso", carol, { issuer: idpIssuer, clientId: "moyai-web", teamClaim: "teams" })).statusCode, 200)
    const restarted = await moyai(t, seeded, store)
    assert.equal((await restarted.call("GET", "/api/admin/sso", carol)).json().teamClaim, "teams")
  })

  it("attaches an SSO sign-in to the password account with the same email instead of adding a user", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Mo", email: "mo@example.test", password: memberPassword, role: "member", teamId: "team-alpha" })
    await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "idp-client-value" })
    const adminId = (await call("GET", "/api/me", admin)).json().user.id

    // Entra ID and other common identity providers omit email_verified from the ID token.
    Object.assign(idp, { sub: "okta-ada", email: "ADA@example.test", emailVerified: undefined })
    const ada = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    const me = (await call("GET", "/api/me", ada)).json()
    assert.deepEqual([me.user.role, me.user.teamId, me.signIn, me.directoryId], ["admin", "team-alpha", "sso", adminId])

    const users = (await call("GET", "/api/admin/users", ada)).json().users
    assert.deepEqual(users.map((u: { email: string }) => u.email), ["ada@example.test", "mo@example.test"])
    const adaRow = users.find((u: { id: string }) => u.id === adminId)
    assert.deepEqual([adaRow.role, adaRow.teamId, adaRow.signIn, adaRow.name], ["admin", "team-alpha", "password", "Ada"])

    // The identity provider moves them to another team; still the same single directory row.
    idp.groups = ["team-beta"]
    const moved = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", moved)).json().user.teamId, "team-beta")
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.find((u: { id: string }) => u.id === adminId).teamId, "team-beta")
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 2)

    // The password sign-in stays available alongside the SSO sign-in.
    const password = await call("POST", "/api/auth/password", {}, { email: "ada@example.test", password: adminPassword })
    assert.equal(password.statusCode, 200)
    const viaPassword = (await call("GET", "/api/me", cookieFrom(password, "__Host-moyai_account"))).json()
    assert.deepEqual([viaPassword.user.id, viaPassword.signIn, viaPassword.directoryId], [adminId, "password", adminId])

    Object.assign(idp, { sub: "okta-mo", email: "mo@example.test", emailVerified: true, groups: ["team-alpha"] })
    const mo = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", mo)).json().user.role, "member")
    Object.assign(idp, { sub: "okta-impostor", email: "ada@example.test", emailVerified: false })
    const impostor = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", impostor)).json().user.role, "member")
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 3)

    // Only boolean true or an absent email_verified claim vouches for the email; "false" does not link.
    Object.assign(idp, { sub: "okta-string-impostor", email: "ada@example.test", emailVerified: "false" })
    const stringImpostor = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.equal((await call("GET", "/api/me", stringImpostor)).json().user.role, "member")
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 4)
  })

  it("shares a profile default and existing profiles across password and SSO sign-ins", async t => {
    const idp = identityProvider(t)
    const { call, cookieFrom, store } = await moyai(t)
    const password = cookieFrom(await call("POST", "/api/auth/setup", {}, {
      name: "Alice", email: idp.email, password: adminPassword,
    }), "__Host-moyai_account")
    const { directoryId: accountId } = (await call("GET", "/api/me", password)).json()
    const profile = { harnessId: "codex", modelId: "openai/gpt-5" }
    const choice = { kind: "profile", id: "review" }
    assert.equal((await call("PUT", "/api/profiles/review", password, profile)).statusCode, 200)
    assert.equal((await call("PUT", "/api/me/session-preference", password, { accountId, choice })).statusCode, 200)
    await call("PUT", "/api/admin/sso", password, { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "idp-client-value" })
    const sso = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    const me = (await call("GET", "/api/me", sso)).json()
    assert.notEqual(me.user.id, accountId)
    assert.equal(me.directoryId, accountId)
    assert.deepEqual(me.sessionPreference, choice)

    const oldKey = `user:profiles:${me.user.id}`
    const other = { harnessId: "claude-code", modelId: "anthropic/claude" }
    const box = new SecretBox(config.sessionSecret)
    await store.updateGatewayGrant(oldKey, async () => box.seal(oldKey, { review: other, imported: other }))
    assert.deepEqual((await call("GET", "/api/profiles", sso)).json().profiles, { review: profile, imported: other })
    const next = { kind: "profile", id: "imported" }
    assert.equal((await call("PUT", "/api/me/session-preference", sso, { accountId, choice: next })).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/me", password)).json().sessionPreference, next)
    assert.equal((await call("DELETE", "/api/profiles/imported", password)).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/profiles", sso)).json().profiles, { review: profile })
    const profiles = new ProfileStore(store, box)
    assert.deepEqual(await profiles.get(me.user.id, "review"), profile)
  })

  it("rejects an SSO sign-in for a disabled password account and revokes grants without adding a user", async (t) => {
    const idp = identityProvider(t)
    const { call, cookieFrom, store } = await moyai(t)
    const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", password: memberPassword, role: "member" })
    await call("PUT", "/api/admin/sso", admin, { issuer: idpIssuer, clientId: "moyai-web" })
    const graceId = (await call("GET", "/api/admin/users", admin)).json().users
      .find((u: { email: string }) => u.email === "grace@example.test").id
    await call("PATCH", `/api/admin/users/${graceId}`, admin, { disabled: true })

    Object.assign(idp, { sub: "okta-grace", email: "grace@example.test" })
    const blocked = await signInWithSso(call, cookieFrom, idp)
    assert.equal(blocked.headers.location, "/?signin=disabled")
    assert.ok(!blocked.cookies.some(c => c.name === "__Host-moyai_session" && c.value))
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 2)
    assert.deepEqual(await store.listGatewayGrants("oidc-"), [])

    // Restoring access links the next SSO sign-in to the same row; disabling signs both methods out again.
    await call("PATCH", `/api/admin/users/${graceId}`, admin, { disabled: false })
    const grace = cookieFrom(await signInWithSso(call, cookieFrom, idp), "__Host-moyai_session")
    assert.deepEqual([(await call("GET", "/api/me", grace)).json().user.role, (await call("GET", "/api/me", grace)).json().directoryId], ["member", graceId])
    assert.equal((await call("GET", "/api/admin/users", admin)).json().users.length, 2)
    await call("PATCH", `/api/admin/users/${graceId}`, admin, { disabled: true })
    assert.equal((await call("GET", "/api/me", grace)).statusCode, 401)
    assert.equal((await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword })).statusCode, 403)
    assert.deepEqual(await store.listGatewayGrants("oidc-"), [])
  })

  it("merges a duplicate SSO row created before linking into the password account on the next sign-in", async () => {
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    // A password member plus the duplicate SSO admin row an earlier Moyai created for the same email.
    await store.createUser({
      id: "user-mo", email: "mo@example.test", name: "Mo", role: "member", teamId: "team-old",
      passwordHash: await hashPassword(memberPassword), disabled: false, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store.ensureUser({
      id: "oidc-mo", email: "mo@example.test", name: "Mo IdP", role: "admin", teamId: "team-alpha",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: ["oidc-mo-old"],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const identity = {
      id: "oidc-mo-alpha", subject: "oidc-mo", email: "MO@example.test", name: "Mo IdP",
      role: "member" as const, teamId: "team-alpha", emailVerified: true,
    }
    await accounts.recordSignIn(identity)

    // One row remains: the password account, holding the duplicate's role, grants and the new team.
    assert.equal(await store.getUser("oidc-mo"), null)
    const merged = await store.getUser("user-mo")
    assert.deepEqual(
      [merged?.role, merged?.teamId, merged?.name, merged?.email, merged?.grantIds?.sort()],
      ["admin", "team-alpha", "Mo", "mo@example.test", ["oidc-mo", "oidc-mo-alpha", "oidc-mo-old"]])
    assert.equal((await accounts.listUsers()).length, 1)
    assert.equal((await accounts.me(identity))?.id, "user-mo")
    assert.equal((await accounts.resolve(identity)).role, "admin")
    assert.deepEqual(
      [await accounts.isActive("oidc-mo"), await accounts.isActive("oidc-mo-old"), await accounts.isActive("oidc-mo-alpha")],
      [true, true, true])

    // An SSO row whose stored email differs is not merged when the IdP email changes to a password account's,
    // and the row never adopts that email, so repeated sign-ins stay separate too.
    await store.ensureUser({
      id: "oidc-sam", email: "sam@example.test", name: "Sam", role: "member", teamId: null,
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const samWithMoEmail = {
      id: "oidc-sam-alpha", subject: "oidc-sam", email: "mo@example.test", name: "Sam",
      role: "member" as const, teamId: null, emailVerified: true,
    }
    await accounts.recordSignIn(samWithMoEmail)
    assert.equal((await store.getUser("oidc-sam"))?.email, "sam@example.test")
    await accounts.recordSignIn(samWithMoEmail)
    assert.equal((await store.getUser("oidc-sam"))?.email, "sam@example.test")
    assert.deepEqual((await store.getUser("user-mo"))?.grantIds?.sort(), ["oidc-mo", "oidc-mo-alpha", "oidc-mo-old"])
    assert.equal((await accounts.listUsers()).length, 2)

    // An email change to a non-conflicting address still follows the identity provider.
    await accounts.recordSignIn({ ...samWithMoEmail, email: "sam-next@example.test" })
    assert.equal((await store.getUser("oidc-sam"))?.email, "sam-next@example.test")

    // A disabled password account absorbs its duplicate so no SSO session outlives the block,
    // but the sign-in stays rejected and nothing is re-enabled.
    await store.createUser({
      id: "user-ada", email: "ada@example.test", name: "Ada", role: "member", teamId: null,
      passwordHash: await hashPassword(adminPassword), disabled: true, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store.ensureUser({
      id: "oidc-ada", email: "ada@example.test", name: "Ada IdP", role: "member", teamId: null,
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: ["oidc-ada-old"],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store.updateGatewayGrant("oidc-ada-old", async () => "sealed-old-grant")
    await store.updateGatewayGrant("oidc-ada-alpha", async () => "sealed-grant")
    await assert.rejects(accounts.recordSignIn({
      id: "oidc-ada-alpha", subject: "oidc-ada", email: "ada@example.test", name: "Ada IdP",
      role: "member", teamId: null, emailVerified: true,
    }), { statusCode: 403 })
    assert.equal(await store.getUser("oidc-ada"), null)
    assert.deepEqual(
      [await store.getGatewayGrant("oidc-ada-old"), await store.getGatewayGrant("oidc-ada-alpha")],
      [null, null])
    const ada = await store.getUser("user-ada")
    assert.deepEqual([ada?.disabled, ada?.role, ada?.grantIds?.sort()], [true, "member", ["oidc-ada", "oidc-ada-old"]])
    assert.equal(await accounts.isActive("oidc-ada"), false)
    assert.equal((await accounts.listUsers()).length, 3)

    // The duplicate survives when absorbing it into the disabled account would drop the last active admin.
    const store2 = new MemoryStore()
    const accounts2 = new Accounts(config, store2)
    await store2.createUser({
      id: "user-eve", email: "eve@example.test", name: "Eve", role: "member", teamId: null,
      passwordHash: await hashPassword(memberPassword), disabled: true, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store2.ensureUser({
      id: "oidc-eve", email: "eve@example.test", name: "Eve IdP", role: "admin", teamId: null,
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await assert.rejects(accounts2.recordSignIn({
      id: "oidc-eve-alpha", subject: "oidc-eve", email: "eve@example.test", name: "Eve IdP",
      role: "member", teamId: null, emailVerified: true,
    }), { statusCode: 403 })
    assert.deepEqual(
      [(await store2.getUser("oidc-eve"))?.role, (await store2.getUser("user-eve"))?.grantIds],
      ["admin", []])
  })

  it("finds a linked password account by subject or team-scoped sign-in ID across teams, disabling and deletion", async () => {
    const store = new MemoryStore()
    const accounts = new Accounts(config, store)
    await accounts.setup({ name: "Ada", email: "ada@example.test", password: adminPassword })
    const mo = await accounts.createUser({ name: "Mo", email: "mo@example.test", role: "member", teamId: null, password: memberPassword })
    const identity = {
      id: "oidc-mo-alpha", subject: "oidc-mo", email: "MO@example.test", name: "Mo IdP",
      role: "member" as const, teamId: "team-alpha", emailVerified: true,
    }
    await store.updateGatewayGrant(identity.id, async () => "sealed-grant")
    await accounts.recordSignIn(identity)

    const linked = await store.getUser(mo.id)
    assert.deepEqual(
      [linked?.role, linked?.teamId, linked?.name, linked?.email, linked?.grantIds],
      ["member", "team-alpha", "Mo", "mo@example.test", ["oidc-mo", "oidc-mo-alpha"]])
    assert.ok(linked?.lastSignInAt)
    assert.equal((await accounts.listUsers()).length, 2)
    assert.equal((await accounts.me(identity))?.id, mo.id)
    assert.equal((await accounts.resolve(identity)).role, "member")
    assert.deepEqual(
      [await accounts.isActive(mo.id), await accounts.isActive("oidc-mo"), await accounts.isActive("oidc-mo-alpha")],
      [true, true, true])

    // The identity provider moves them to another team: the team-scoped sign-in ID changes.
    const movedTeam = { ...identity, id: "oidc-mo-beta", teamId: "team-beta" }
    await store.updateGatewayGrant(movedTeam.id, async () => "sealed-grant-beta")
    await accounts.recordSignIn(movedTeam)
    const moved = await store.getUser(mo.id)
    assert.deepEqual([moved?.teamId, moved?.grantIds?.sort()], ["team-beta", ["oidc-mo", "oidc-mo-alpha", "oidc-mo-beta"]])
    assert.equal((await accounts.listUsers()).length, 2)

    // A sign-in without a team claim keeps the password account's team instead of clearing it.
    await accounts.recordSignIn({ ...identity, id: "oidc-mo-none", teamId: null })
    assert.equal((await store.getUser(mo.id))?.teamId, "team-beta")

    // Disabling revokes every grant and blocks the next SSO sign-in without adding a user.
    await accounts.updateUser(mo.id, { disabled: true })
    assert.deepEqual(
      [await store.getGatewayGrant("oidc-mo-alpha"), await store.getGatewayGrant("oidc-mo-beta")],
      [null, null])
    assert.deepEqual([await accounts.isActive(mo.id), await accounts.isActive("oidc-mo")], [false, false])
    await assert.rejects(accounts.recordSignIn(movedTeam), { statusCode: 403 })
    await assert.rejects(accounts.resolve(movedTeam), { statusCode: 403 })
    assert.equal((await accounts.listUsers()).length, 2)

    await accounts.updateUser(mo.id, { disabled: false })
    await store.updateGatewayGrant("oidc-mo-beta", async () => "sealed-grant-beta")
    await accounts.deleteUser(mo.id)
    assert.deepEqual([await accounts.isActive("oidc-mo"), await store.getGatewayGrant("oidc-mo-beta")], [false, null])
    assert.equal((await accounts.listUsers()).length, 1)
  })

  it("applies deployment SSO values once per change and skips an issuer without discovery", async (t) => {
    identityProvider(t)
    const store = new MemoryStore()
    const sso = new SsoConfiguration(config, store)
    const seed = { issuer: idpIssuer, clientId: "moyai-web", clientSecret: "idp-client-value" }
    assert.equal(await sso.seed({ ...seed, issuer: "https://typo.example.test" }), "unreachable")
    assert.equal((await sso.view()).configured, false)

    assert.equal(await sso.seed(seed), "applied")
    assert.equal((await sso.view()).issuer, idpIssuer)
    const rotated = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: publicUrl, MOYAI_SESSION_SECRET: `${sessionSecret}-rotated` })
    assert.equal(await new SsoConfiguration(rotated, store).seed(seed), "applied")
    assert.equal(await sso.seed(seed), "applied")
    await store.putSetting(SSO_SETTING_KEY, null)
    assert.equal(await sso.seed(seed), "unchanged")
    assert.equal(await new SsoConfiguration(rotated, store).seed(seed), "unchanged")
    assert.equal((await sso.view()).configured, false)

    assert.equal(await sso.seed({ ...seed, teamClaim: "teams" }), "applied")
    assert.deepEqual([(await sso.view()).configured, (await sso.view()).teamClaim], [true, "teams"])
    assert.equal(await sso.seed({ ...seed, teamClaim: "teams", clientSecret: "idp-client-next" }), "applied")
    assert.equal(await sso.seed({ ...seed, teamClaim: "teams", clientSecret: "idp-client-next" }), "unchanged")
    assert.doesNotMatch(JSON.stringify((await store.getSetting("sso_seed"))?.value), /idp-client/)

    const otherIssuer = "https://idp-next.example.test"
    t.mock.method(globalThis, "fetch", async (url: string) => Response.json({
      issuer: otherIssuer, authorization_endpoint: `${otherIssuer}/authorize`, token_endpoint: `${otherIssuer}/token`,
      jwks_uri: `${otherIssuer}/jwks`, code_challenge_methods_supported: ["S256"],
    }, { status: url === `${otherIssuer}/.well-known/openid-configuration` ? 200 : 404 }))
    const accounts = new Accounts(config, store, sso)
    await accounts.recordSignIn({ id: "oidc-sso-admin", subject: "oidc-sso-admin", email: "sam@example.test", name: "Sam", role: "member", teamId: null })
    assert.equal(await sso.seed({ ...seed, issuer: otherIssuer }), "needs-password-admin")
    assert.equal((await sso.view()).issuer, idpIssuer)
    await store.updateUser("oidc-sso-admin", { passwordHash: "hash" })
    assert.equal(await sso.seed({ ...seed, issuer: otherIssuer }), "applied")
    assert.equal((await sso.view()).issuer, otherIssuer)
  })
})

describe("the first voice call", () => {
  it("is remembered for the person on every device they sign in from, and for nobody else", async t => {
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url === `${gatewayUrl}/v1/models`) return Response.json({ data: [{ id: "openai/gpt-realtime" }] })
      if (url === `${gatewayUrl}/v1/realtime/client_secrets`) return Response.json({ value: "one-call-secret" })
      if (url === `${gatewayUrl}/v1/realtime/calls`) return new Response("v=0 answer", { status: 201 })
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const { call, cookieFrom } = await moyai(t)
    const cookie = "__Host-moyai_account"
    const laptop = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), cookie)
    await call("POST", "/api/admin/users", laptop, { name: "Grace", email: "grace@example.test", role: "member", password: memberPassword })
    const signIn = async (email: string, password: string) => cookieFrom(await call("POST", "/api/auth/password", {}, { email, password }), cookie)
    const grace = await signIn("grace@example.test", memberPassword)
    const used = async (cookies: Record<string, string>) => (await call("GET", "/api/speech", cookies)).json().talkUsed
    assert.deepEqual([await used(laptop), await used(grace)], [false, false])
    assert.equal((await call("GET", "/api/speech")).statusCode, 401)

    const answered = await call("POST", "/api/talk", laptop, { sdp: "v=0 offer" })
    assert.equal(answered.statusCode, 200)
    assert.deepEqual(answered.json(), { sdp: "v=0 answer" })
    const phone = await signIn("ada@example.test", adminPassword)
    assert.notDeepEqual(phone, laptop)
    assert.deepEqual([await used(laptop), await used(phone), await used(grace)], [true, true, false])
  })
})

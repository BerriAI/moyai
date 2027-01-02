import assert from "node:assert/strict"
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto"
import { request as httpRequest } from "node:http"
import { describe, it, type TestContext } from "node:test"
import { zipSync, strToU8 } from "fflate"
import { BotSchema, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider, WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { createServer } from "../index.js"
import { LiteLLMGateway } from "./litellm.js"
import { GatewayLogin, SignInRequired } from "./login.js"
import { GatewaySettings } from "./settings.js"
import { AccountLogin } from "../auth/account-login.js"
import { writeOrganizationInstructions, writeResponsePreference } from "../response-preferences.js"
import { Accounts, directoryId } from "../auth/accounts.js"
import type { Store } from "../db/store.js"
import { botStore } from "../plugins/bots/store.js"

const issuer = "https://gateway.example.test"
const publicUrl = "https://moyai.example.test"
const callback = `${publicUrl}/auth/litellm/callback`
const config = {
  ...loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "litellm", MOYAI_PUBLIC_URL: publicUrl, LITELLM_API_URL: issuer,
    MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long", LITELLM_API_KEY: "deployment-key",
  }),
  gatewayLoginRegistration: JSON.stringify({
    issuer, gateway: issuer, callback, authorize: `${issuer}/authorize`, client_id: "test-client",
  }),
}
const token = {
  token_type: "DPoP", access_token: "access-one", refresh_token: "refresh-one", expires_in: 600,
  user_id: "one", user_alias: "Test", user_role: "internal_user", team_id: "engineering",
}
const digest = (value: string) => createHash("sha256").update(value).digest("base64url")

function checkProof(init: RequestInit, htu: string, access?: string) {
  const headers = new Headers(init.headers)
  const [header, claims, signature] = headers.get("dpop")!.split(".")
  const { typ, alg, jwk } = JSON.parse(Buffer.from(header, "base64url").toString())
  assert.equal(typ, "dpop+jwt")
  assert.equal(alg, "ES256")
  assert.equal(jwk.d, undefined)
  const key = createPublicKey({ key: jwk, format: "jwk" })
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")))
  const payload = JSON.parse(Buffer.from(claims, "base64url").toString())
  assert.equal(payload.htu, htu)
  assert.equal(payload.htm, init.method ?? "GET")
  assert.equal(payload.ath, access && digest(access))
  assert.equal(headers.get("authorization"), access ? `DPoP ${access}` : null)
  return { jwk, jti: payload.jti }
}

const delegated = (login: GatewayLogin, store: Store) =>
  new AccountLogin(config, store, { startPath: login.startPath, callbackPath: login.callbackPath, current: async () => login })

describe("delegated LiteLLM sign-in", () => {
  it("requires an explicit gateway URL when the auth mode is litellm", () => {
    const env = { MOYAI_AUTH_MODE: "litellm", LITELLM_API_BASE: "https://other.example/v1" }
    const invalidUrls = [
      undefined, "  ", "gateway.example", "http://gateway.example",
      "https://user:pass@gateway.example", `${issuer}?key=value`, `${issuer}#fragment`,
    ]
    for (const url of invalidUrls) {
      assert.throws(() => loadConfig({ ...env, LITELLM_API_URL: url }), /LITELLM_API_URL/)
    }
    for (const url of [issuer, `${issuer}/`, `${issuer}/v1/`, ` ${issuer}/v1 `]) {
      const settings = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", ...env, LITELLM_API_URL: url })
      assert.equal(settings.litellmApiBase, `${issuer}/v1`)
    }
    const local = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", ...env, LITELLM_API_URL: "http://127.0.0.1:4000/proxy/" })
    assert.equal(local.litellmApiBase, "http://127.0.0.1:4000/proxy/v1")
  })

  it("selects sign-in only through the auth mode and prevents a legacy flag from falling through to dev", () => {
    assert.equal(loadConfig({ LITELLM_API_URL: issuer }).authMode, "dev")
    assert.equal(loadConfig({ LITELLM_API_BASE: `${issuer}/v1` }).litellmApiBase, `${issuer}/v1`)
    assert.throws(() => loadConfig({ MOYAI_GATEWAY_LOGIN: "true" }), /MOYAI_AUTH_MODE=litellm/)
    assert.equal(config.authMode, "litellm")
  })

  it("requires a protected deployment and binds the callback to the initiating browser", async () => {
    const store = new MemoryStore()
    assert.throws(() => new GatewayLogin({ ...config, sessionSecret: "short" }, store), /MOYAI_SESSION_SECRET/)
    assert.throws(() => new GatewayLogin({ ...config, publicUrl: "http://moyai.example.test" }, store), /HTTPS/)
    assert.throws(() => new GatewayLogin({ ...config, publicUrl: "https://another.example.test" }, store), /callback/)
    const login = new GatewayLogin(config, store)
    const first = await login.begin()
    const second = await login.begin()
    const params = new URL(first.url).searchParams
    assert.equal(params.get("code_challenge_method"), "S256")
    assert.equal(params.get("redirect_uri"), callback)
    assert.equal(params.get("resource"), issuer)
    assert.notEqual(params.get("state"), new URL(second.url).searchParams.get("state"))
    await assert.rejects(login.finish(second.flow, params.get("state"), "code"), SignInRequired)
    await assert.rejects(login.finish(first.flow, "bad-state", "code"), SignInRequired)
    await assert.rejects(login.identify(first.flow), SignInRequired)
  })

  it("rotates once across concurrent callers, signs each request and refuses a changed team", async (t) => {
    const store = new MemoryStore()
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const { url, flow } = await login.begin()
    const params = new URL(url).searchParams
    const proofs: ReturnType<typeof checkProof>[] = []
    let refreshes = 0
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
      assert.equal(init.redirect, "error")
      if (destination === `${issuer}/token`) {
        proofs.push(checkProof(init, destination))
        const data = init.body as URLSearchParams
        if (data.get("grant_type") === "authorization_code") {
          assert.equal(digest(data.get("code_verifier")!), params.get("code_challenge"))
          return Response.json(token)
        }
        refreshes++
        if (refreshes === 1) {
          assert.equal(data.get("refresh_token"), "refresh-one")
          return Response.json({ ...token, access_token: "access-two", refresh_token: "refresh-two" })
        }
        assert.equal(data.get("refresh_token"), "refresh-two")
        return Response.json({ ...token, team_id: "different-team" })
      }
      assert.equal(destination, `${issuer}/v1/models`)
      proofs.push(checkProof(init, destination, "access-two"))
      return Response.json({ data: [] })
    })
    const session = await login.finish(flow, params.get("state"), "code")
    const user = await login.identify(session)
    assert.equal(user.role, "member")
    assert.equal(user.teamId, "engineering")
    const encrypted = await store.getGatewayGrant(user.id)
    assert.doesNotMatch(`${session} ${encrypted}`, /access-one|refresh-one|PRIVATE KEY/)
    const runner = await gateway.runnerAccess(user.id, "run-a", "trace")
    assert.equal(runner.gatewayBaseUrl, `${publicUrl}/api/internal/gateway/v1`)
    assert.doesNotMatch(JSON.stringify(runner), /deployment-key|access-one|refresh-one|PRIVATE KEY/)
    await assert.rejects(login.identify(runner.gatewayApiKey), SignInRequired)
    now += 550000
    assert.deepEqual(await Promise.all([gateway.listModels(user.id), gateway.listModels(user.id)]), [[], []])
    assert.equal(refreshes, 1)
    assert.equal(proofs.length, 3)
    assert.equal(new Set(proofs.map((p) => p.jti)).size, 3)
    for (const p of proofs) assert.deepEqual(p.jwk, proofs[0].jwk)
    now += 550000
    await assert.rejects(login.identify(session), SignInRequired)
    assert.equal(await store.getGatewayGrant(user.id), null)
    await assert.rejects(gateway.runnerAccess(user.id, "run-b", "trace"), SignInRequired)
  })

  it("keeps other browsers signed in across a new LiteLLM sign-in until logout", async (t) => {
    const store = new MemoryStore()
    const login = new GatewayLogin(config, store)
    t.mock.method(globalThis, "fetch", async (destination: string) => {
      if (destination === `${issuer}/revoke`) return new Response()
      assert.equal(destination, `${issuer}/token`)
      return Response.json(token)
    })
    const signIn = async () => {
      const { url, flow } = await login.begin()
      return login.finish(flow, new URL(url).searchParams.get("state"), "code")
    }

    // A second browser signs in without ending the first browser's session.
    const laptop = await signIn()
    const user = await login.identify(laptop)
    const phone = await signIn()
    assert.equal((await login.identify(laptop)).id, user.id)
    assert.equal((await login.identify(phone)).id, user.id)

    // Logging out of any browser ends every session, and a later sign-in does not revive them.
    await login.logout(laptop)
    await assert.rejects(login.identify(laptop), SignInRequired)
    await assert.rejects(login.identify(phone), SignInRequired)
    const fresh = await signIn()
    assert.equal((await login.identify(fresh)).id, user.id)
    await assert.rejects(login.identify(laptop), SignInRequired)
    await assert.rejects(login.identify(phone), SignInRequired)
  })

  it("lets the first person signed in through LiteLLM claim the admin role, which follows them across teams", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const login = new GatewayLogin(config, server.store)
    let team = "engineering"
    t.mock.method(globalThis, "fetch", async () => Response.json({ ...token, team_id: team, user_role: "internal_user" }))
    const signIn = async () => {
      const { url, flow } = await login.begin()
      return { [login.sessionCookie]: await login.finish(flow, new URL(url).searchParams.get("state"), "code") }
    }
    const first = await signIn()
    assert.equal((await server.app.inject({ url: "/api/auth/config" })).json().setupRequired, true)
    assert.equal((await server.app.inject({ url: "/api/me", cookies: first })).json().user.role, "member")
    const claimed = await server.app.inject({ method: "POST", url: "/api/auth/setup", cookies: first, headers: { origin: publicUrl } })
    assert.equal(claimed.json().user.role, "admin")
    assert.equal((await server.app.inject({ url: "/api/auth/config" })).json().setupRequired, false)
    assert.equal((await server.app.inject({ method: "POST", url: "/api/auth/setup", cookies: first, headers: { origin: publicUrl } })).statusCode, 409)
    team = "finance"
    const second = await signIn()
    const me = (await server.app.inject({ url: "/api/me", cookies: second })).json().user
    assert.deepEqual([me.role, me.teamId], ["admin", "finance"])
  })

  it("automatically makes the local workspace's first gateway sign-in its admin", async t => {
    const origin = "http://127.0.0.1:8787"
    const local = { ...config, host: "127.0.0.1", publicUrl: origin, localWorkspace: true,
      gatewayLoginRegistration: JSON.stringify({ issuer, gateway: issuer, callback: `${origin}/auth/litellm/callback`,
        authorize: `${issuer}/authorize`, client_id: "test-client" }) }
    const server = await createServer({ config: local })
    t.after(() => server.close())
    let person = "one"
    t.mock.method(globalThis, "fetch", async () => Response.json({ ...token, user_id: person }))
    const signIn = async () => {
      const start = await server.app.inject({ method: "POST", url: "/api/auth/litellm/start", headers: { origin } })
      assert.equal(start.statusCode, 200)
      const authorization = new URL(start.json().url)
      const raw = start.headers["set-cookie"]
      const flow = (Array.isArray(raw) ? raw : [raw]).find(value => value?.startsWith("moyai_gateway_login="))!
      const callback = await server.app.inject({ url: `/auth/litellm/callback?code=code&state=${authorization.searchParams.get("state")}`,
        cookies: { moyai_gateway_login: flow.split(";")[0]!.slice("moyai_gateway_login=".length) } })
      assert.equal(callback.headers.location, "/")
      const cookies = callback.headers["set-cookie"]
      const session = (Array.isArray(cookies) ? cookies : [cookies]).find(value => value?.startsWith("moyai_session="))!
      assert.ok(session)
      return { moyai_session: session.split(";")[0]!.slice("moyai_session=".length) }
    }
    const options = (await server.app.inject({ url: "/api/auth/config" })).json()
    assert.equal(options.localWorkspace, true)
    assert.equal(options.setupRequired, false)
    assert.equal((await server.app.inject({ url: "/api/me" })).statusCode, 401)
    const first = await signIn()
    assert.equal(await server.store.hasActiveAdmin(), true, "the callback initializes the owner before returning to the app")
    const me = (await server.app.inject({ url: "/api/me", cookies: first })).json().user
    assert.equal(me.role, "admin")
    assert.equal(me.teamId, "engineering")
    assert.equal((await server.app.inject({ url: "/api/auth/config" })).json().setupRequired, false)
    person = "two"
    const second = await signIn()
    assert.equal((await server.app.inject({ url: "/api/me", cookies: second })).json().user.role, "member")
    assert.equal((await server.store.listUsers()).filter(user => user.role === "admin").length, 1)
  })

  it("resolves password accounts for background work alongside LiteLLM sign-ins", async () => {
    const store = new MemoryStore()
    const sessions = delegated(new GatewayLogin(config, store), store)
    await store.createUser({
      id: "user-pat", email: "pat@example.test", name: "Pat", role: "member", teamId: "team-a", passwordHash: "hash",
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const { revision, user } = await sessions.account("user-pat")
    const gateway = new LiteLLMGateway(config, sessions)
    const passwordAccess = await gateway.runnerAccess(user.id, "password-run", "trace", true)
    assert.equal(passwordAccess.gatewayScriptToken, undefined)
    assert.equal(passwordAccess.gatewayImageToken, undefined)
    assert.ok(passwordAccess.gatewayMcpToken)
    assert.ok(passwordAccess.skills?.token)
    assert.equal(user.teamId, "team-a")
    assert.deepEqual([await sessions.hasActiveGrant("user-pat", revision), await sessions.hasActiveGrant("user-pat", "stale")], [true, false])
    await store.updateUser("user-pat", { teamId: "team-b" })
    assert.equal(await sessions.hasActiveGrant("user-pat", revision), false)
    const moved = (await sessions.account("user-pat")).revision
    await store.updateUser("user-pat", { disabled: true })
    assert.equal(await sessions.hasActiveGrant("user-pat", moved), false)
    assert.equal(await sessions.hasActiveGrant("user-unknown"), false)
  })

  it("starts the model metadata deadline after renewing the delegated grant", async (t) => {
    const store = new MemoryStore()
    const login = new GatewayLogin(config, store)
    let metadataDeadline: AbortController | undefined
    const timeout = AbortSignal.timeout
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (ms !== 1000) return timeout(ms)
      metadataDeadline = new AbortController()
      return metadataDeadline.signal
    })
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === issuer + "/token") {
        if ((init?.body as URLSearchParams).get("grant_type") === "refresh_token") {
          metadataDeadline?.abort()
          return Response.json({ ...token, access_token: "renewed" })
        }
        return Response.json(token)
      }
      assert.equal(String(input), issuer + "/model/info")
      assert.ok(metadataDeadline)
      assert.equal(init?.signal, metadataDeadline.signal)
      init?.signal?.throwIfAborted()
      assert.equal(new Headers(init?.headers).get("authorization"), "DPoP renewed")
      return Response.json({ data: [{ model_name: "chat", model_info: { mode: "chat", max_output_tokens: 4096 } }] })
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const { id } = await login.identify(cookie)
    const { revision } = await login.account(id)
    await store.updateGatewayGrant(id, async (sealed) => {
      const grant = login.open<{ renewAt: number }>(`grant:${id}`, sealed)!
      return login.seal(`grant:${id}`, { ...grant, renewAt: Date.now() - 1000 })
    })

    const gateway = new LiteLLMGateway(config, login)
    assert.equal((await gateway.modelPolicy("chat", id, revision))?.maxOutputTokens, 4096)
    assert.equal((await gateway.modelPolicy("chat", id, revision))?.maxOutputTokens, 4096)
    assert.equal(fetch.mock.callCount(), 3)
  })

  it("reloads model metadata when the service account token rotates without a revision change", async (t) => {
    const store = new MemoryStore()
    const settings = new GatewaySettings(config, store)
    const login = new AccountLogin(config, store, { startPath: "/login", callbackPath: "/callback", current: async () => null }, settings)
    const id = "password-user"
    await store.createUser({
      id, email: "pat@example.test", name: "Pat", role: "member", teamId: null, passwordHash: "hash",
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const connection = { url: issuer, method: "service-account" } as const
    await settings.save({ ...connection, token: "first" })
    const { revision } = await login.account(id)
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), issuer + "/model/info")
      const credential = new Headers(init?.headers).get("authorization")?.split(" ")[1]
      assert.ok(credential === "first" || credential === "second")
      return Response.json({ data: [{ model_name: "chat", model_info: {
        mode: "chat", max_output_tokens: credential === "first" ? 4096 : 8192,
      } }] })
    })
    const gateway = new LiteLLMGateway(config, login, settings)
    assert.equal((await gateway.modelPolicy("chat", id, revision))?.maxOutputTokens, 4096)
    assert.equal((await gateway.modelPolicy("chat", id, revision))?.maxOutputTokens, 4096)
    assert.equal(fetch.mock.callCount(), 1)

    await settings.save({ ...connection, token: "second" })
    assert.equal((await login.account(id)).revision, revision)
    assert.equal((await gateway.modelPolicy("chat", id, revision))?.maxOutputTokens, 8192)
    assert.equal(fetch.mock.callCount(), 2)
  })

  it("checks a LiteLLM sign-in for background work without renewing it", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const login = new GatewayLogin(config, server.store)
    const sessions = delegated(login, server.store)
    t.mock.method(globalThis, "fetch", async () => Response.json(token))
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const { id } = await login.identify(cookie)
    const { revision } = await sessions.account(id)
    await server.store.updateGatewayGrant(id, async (sealed) => {
      const grant = login.open<{ renewAt: number }>(`grant:${id}`, sealed)!
      return login.seal(`grant:${id}`, { ...grant, renewAt: Date.now() - 1000 })
    })
    t.mock.method(globalThis, "fetch", async () => { throw new Error("gateway unavailable") })
    assert.equal(await sessions.hasActiveGrant(id, revision), true)
    assert.equal(await sessions.hasActiveGrant(id, "stale"), false)
  })

  it("asks people to sign in again when a saved grant predates per-person directory keys", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const login = new GatewayLogin(config, server.store)
    t.mock.method(globalThis, "fetch", async () => Response.json(token))
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const { id } = await login.identify(cookie)
    await server.store.updateGatewayGrant(id, async (sealed) => {
      const grant = login.open<{ user: { subject?: string } }>(`grant:${id}`, sealed)!
      delete grant.user.subject
      return login.seal(`grant:${id}`, grant)
    })
    await assert.rejects(login.identify(cookie), SignInRequired)
  })

  it("isolates teams and keeps active runs through browser logout until explicit revocation", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    let team = "engineering"
    let revocations = 0
    let forwardedModel: string | undefined
    let policyFields: object | undefined
    let modelId: string
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/v1/responses`) {
        checkProof(init, url, "access-one")
        const { model, ...parameters } = JSON.parse(String(init.body))
        forwardedModel = model
        policyFields = parameters
        return Response.json({})
      }
      if (url === `${issuer}/model/info`) {
        checkProof(init, url, "access-one")
        return Response.json({ data: [{ model_name: modelId, model_info: { mode: "responses", supports_reasoning: true, max_output_tokens: 2048 } }] })
      }
      if (url === `${issuer}/v1/models`) return Response.json({ data: [{ id: modelId }] })
      if (url === `${issuer}/v1/model/info`) return Response.json({ data: [] })
      if (url === `${issuer}/revoke`) {
        revocations++
        return new Response()
      }
      assert.equal(url, `${issuer}/token`)
      return Response.json({ ...token, team_id: team })
    })
    async function signIn() {
      const { url, flow } = await login.begin()
      return login.finish(flow, new URL(url).searchParams.get("state"), "code")
    }
    const first = await signIn()
    const user = await login.identify(first)
    const session = await server.orchestrator.createSession({ userId: user.id })
    modelId = session.modelId
    assert.equal(session.teamId, team)
    team = "finance"
    const second = await signIn()
    assert.notEqual((await login.identify(second)).id, user.id)
    const url = `/api/sessions/${session.id}`
    const cookies = { [login.sessionCookie]: second }
    assert.equal((await app.inject({ url, cookies })).statusCode, 404)
    assert.equal((await app.inject({ method: "POST", url: `${url}/messages`, cookies, payload: { content: "hello" } })).statusCode, 404)
    assert.equal((await app.inject({ method: "DELETE", url, cookies })).statusCode, 404)
    assert.equal((await app.inject({ url, cookies: { [login.sessionCookie]: first } })).statusCode, 200)
    assert.equal((await app.inject({ url: "/api/models", cookies: { [login.sessionCookie]: first } })).statusCode, 200)
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "run-1", sessionId: session.id, operationKey: "op-1", status: "running", prompt: "hello",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace")
    const relay = (model: string, overrides?: object) => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/responses", payload: { model, ...overrides },
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
    })
    assert.equal((await relay("other-model")).statusCode, 200)
    assert.equal(forwardedModel, session.modelId)
    assert.deepEqual(policyFields, { reasoning: { effort: "medium" }, max_output_tokens: 2048 })
    assert.equal((await relay(session.modelId, { reasoning: { effort: "low" }, max_output_tokens: 1024 })).statusCode, 200)
    assert.deepEqual(policyFields, { reasoning: { effort: "low" }, max_output_tokens: 1024 })
    const logout = await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { [login.sessionCookie]: first } })
    assert.equal(logout.statusCode, 200)
    assert.equal(revocations, 0)
    assert.equal((await app.inject({ url, cookies: { [login.sessionCookie]: first } })).statusCode, 401)
    await assert.rejects(login.account(user.id), SignInRequired)
    assert.equal((await gateway.runnerAccess(user.id, run.id, "trace")).teamId, "engineering")
    assert.equal((await relay(session.modelId)).statusCode, 200)
    await login.revokeGrant(first)
    await assert.rejects(gateway.runnerAccess(user.id, run.id, "trace"), SignInRequired)
    assert.equal(revocations, 1)
    assert.equal((await relay(session.modelId)).statusCode, 401)
    assert.equal((await app.inject({ url, cookies: { [login.sessionCookie]: first } })).statusCode, 401)
    await store.updateRun(run.id, { status: "completed" })
    assert.equal((await relay(session.modelId)).statusCode, 403)
    assert.equal((await login.identify(second)).teamId, team)
  })

  it("aborts forwarded inference when the client disconnects during background model metadata lookup", { timeout: 5_000 }, async (t) => {
    const server = await createServer({ config })
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    let start!: () => void
    let release!: () => void
    let disconnect!: () => void
    let startInference!: () => void
    let abortInference!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const released = new Promise<void>(resolve => { release = resolve })
    const disconnected = new Promise<void>(resolve => { disconnect = resolve })
    const inferenceStarted = new Promise<void>(resolve => { startInference = resolve })
    const inferenceAborted = new Promise<void>(resolve => { abortInference = resolve })
    t.after(async () => {
      release()
      await server.close()
    })
    app.addHook("preHandler", async (_request, reply) => {
      reply.raw.once("close", disconnect)
    })
    const requests = t.mock.method(AccountLogin.prototype, "request")
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/v1/responses`) {
        assert.ok(init.signal)
        init.signal.addEventListener("abort", abortInference, { once: true })
        startInference()
        await inferenceAborted
        init.signal.throwIfAborted()
      }
      assert.equal(url, `${issuer}/model/info`)
      start()
      await released
      return Response.json({ data: [] })
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id: userId } = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "relay-disconnect", sessionId: session.id, operationKey: "relay-disconnect", status: "running", prompt: "hello",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace")
    const address = await app.listen({ host: "127.0.0.1", port: 0 })
    const payload = JSON.stringify({ input: "hello" })
    const client = httpRequest(`${address}/api/internal/gateway/v1/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.gatewayApiKey}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
    })
    client.on("error", () => {})
    t.after(() => { client.destroy() })
    client.end(payload)
    await Promise.all([started, inferenceStarted])
    client.destroy()
    await Promise.all([disconnected, inferenceAborted])
    release()
    assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), ["/model/info", "/v1/responses"])
  })

  it("grants interactive tools independently of mentions and isolates unrelated background turns", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { orchestrator, store } = server
    const login = new GatewayLogin(config, store)
    const turns: RunnerTurnRequest[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      assert.equal(url, "https://runner.example.test/turns")
      const request = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(request)
      return new Response(JSON.stringify({ type: "complete", text: request.gatewayMcpToken ?? "done", usage: { thoughtTokens: 18 } }) + "\n")
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id: userId } = await login.identify(cookie)
    for (const options of [{ interactive: true }, { interactive: true, botId: "bot" }, {}]) {
      const session = await orchestrator.createSession({ userId, botId: options.botId })
      await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example.test" })
      const { run } = await orchestrator.startTurn({ userId, sessionId: session.id, prompt: "hello", interactive: options.interactive,
        initiator: options.interactive ? { source: "web", userId } : undefined })
      for (let retry = 0; retry < 100 && (await store.getRun(run.id))?.status !== "completed"; retry++) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      assert.equal((await store.getRun(run.id))?.status, "completed")
      const result = (await store.listEvents(session.id)).find(event => event.kind === "assistant_message")
      assert.deepEqual(result?.payload.usage, { thoughtTokens: 18 })
      assert.equal(result?.payload.text, options.interactive && !options.botId ? "[REDACTED]" : "done")
    }
    assert.ok(turns[0].gatewayScriptToken)
    assert.ok(turns[0].gatewayImageToken)
    assert.notEqual(turns[0].gatewayImageToken, turns[0].gatewayMcpToken)
    assert.equal(turns[1].gatewayImageToken, undefined)
    assert.equal(turns[2].gatewayImageToken, undefined)
    assert.ok(turns[0].gatewayMcpToken)
    assert.ok(turns[0].computerKey)
    assert.deepEqual(turns[0].skills?.selected, [])
    assert.ok(turns[0].skills?.token)
    assert.notEqual(turns[0].skills.token, turns[0].gatewayMcpToken)
    assert.notEqual(turns[0].gatewayMcpToken, turns[0].gatewayApiKey)
    for (const turn of turns.slice(1)) {
      assert.equal(turn.gatewayScriptToken, undefined)
      assert.equal(turn.gatewayMcpToken, undefined)
      assert.equal(turn.computerKey, undefined)
      assert.equal(turn.skills, undefined)
    }
  })

  it("leaves an unpersonalized chat without its owner's memory, preferences and connections", async t => {
    const { app, store, orchestrator, userId, task } = await taskMcpFixture(t)
    await writeResponsePreference(store, userId, "Answer in haiku")
    await writeOrganizationInstructions(store, "Cite sources")
    const slack = t.mock.method(orchestrator.credentials.slack, "forTurn", async () => ({ slackToken: "slack" }))
    const vault = t.mock.method(orchestrator.credentials.onePassword, "forTurn", async () => "vault")
    const turn = async (unpersonalized: boolean) => {
      const session = await orchestrator.createSession({ userId, incognito: true, unpersonalized })
      await orchestrator.startTurn({ userId, sessionId: session.id, prompt: "hello", interactive: true, initiator: { source: "web", userId } })
      return task(session.id, true)
    }
    const usual = await turn(false)
    assert.match(usual.prompt, /Answer in haiku/)
    assert.ok(usual.gatewayMcpToken && usual.skills && usual.sessionLookup && usual.slackToken && usual.onePasswordGrant)
    const calls = [slack.mock.callCount(), vault.mock.callCount()]

    const clean = await turn(true)
    assert.doesNotMatch(clean.prompt, /Answer in haiku/)
    assert.match(clean.prompt, /Cite sources/)
    assert.match(clean.prompt, /started this chat as unpersonalized/)
    for (const key of ["gatewayMcpToken", "skills", "sessionLookup", "slackToken", "onePasswordGrant", "knowledge"] as const) {
      assert.equal(clean[key], undefined, key)
    }
    assert.deepEqual([slack.mock.callCount(), vault.mock.callCount()], calls)
    // Connectors declared inline in a model request are off too, for the harness and for scripts.
    const infer = (key: string | undefined, path: string, tools?: object[]) => app.inject({
      method: "POST", url: `/api/internal/gateway${path}`, headers: { authorization: `Bearer ${key}` }, payload: { model: "test", input: "hi", tools },
    })
    const inline = [{ type: "mcp", server_url: "litellm_proxy" }]
    assert.match((await infer(usual.gatewayApiKey, "/v1/responses", inline)).body, /Use this session's own Moyai tools instead/)
    assert.match((await infer(clean.gatewayApiKey, "/v1/responses", inline)).body, /Connectors are off/)
    assert.match((await infer(clean.gatewayScriptToken, "/scripts/v1/responses", inline)).body, /Connectors are off/)
    assert.equal((await infer(clean.gatewayApiKey, "/v1/responses")).statusCode, 200)
    // It can still work: models, the computer and child sessions stay.
    assert.ok(clean.gatewayApiKey && clean.computerKey && clean.orchestration)
  })

  async function taskMcpFixture(t: TestContext, hostedImages = false) {
    const sandboxes = new WarmEndpointPoolProvider(["https://runner.example.test"])
    const { app, store, orchestrator, scheduler, close } = await createServer({ config, sandboxes })
    const login = new GatewayLogin(config, store)
    const turns = new Map<string, RunnerTurnRequest & { finish: () => void }>()
    t.after(async () => {
      for (const turn of turns.values()) turn.finish()
      await close()
    })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/mcp`) return Response.json({ result: { content: [] } })
      if (hostedImages && url === issuer + "/model/info") {
        return Response.json({ data: [{ model_name: config.defaultModel, model_info: { mode: "responses" } }] })
      }
      if (hostedImages && url === issuer + "/v1/models") return Response.json({ data: [{ id: config.defaultModel }] })
      if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
      const turn: RunnerTurnRequest = JSON.parse(String(init.body))
      await new Promise<void>(finish => turns.set(turn.sessionId, { ...turn, finish }))
      turns.delete(turn.sessionId)
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const creator = await login.identify(cookie)
    const userId = creator.id
    await new Accounts(config, store).recordSignIn(creator)
    const post = async (url: string, payload: object) => {
      const result = await app.inject({
        method: "POST", url, payload, cookies: { [login.sessionCookie]: cookie }, headers: { origin: publicUrl },
      })
      assert.ok(result.statusCode < 300, result.body)
      return result.json()
    }
    const task = async (sessionId: string, interactive = false) => {
      for (let i = 0; i < 200 && !turns.has(sessionId); i++) await new Promise(resolve => setTimeout(resolve, 5))
      const turn = turns.get(sessionId)
      assert.ok(turn)
      if (!interactive) {
        assert.equal(turn.gatewayScriptToken, undefined)
        assert.equal(turn.gatewayImageToken, undefined)
        assert.equal(turn.skills, undefined)
        assert.equal(turn.computerKey, undefined)
        assert.equal(turn.sessionLookup, undefined)
      }
      return turn
    }
    // An automation without a bot acts as its creator; one that runs a bot keeps the bot's limits.
    const automate = async (botId?: string) => {
      const { automation } = await post("/api/automations", { botId, name: "Daily review", prompt: "Read", cronExpression: "0 9 * * *" })
      return task((await post(`/api/automations/${automation.id}/run`, {})).sessionId, !botId)
    }
    const call = (turn: RunnerTurnRequest, name: string) => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${turn.gatewayMcpToken}` },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name } },
    })
    const { bot } = await post("/api/bots", { name: "Reader", mcpAccess: [{ serverId: "files", tools: ["files-read"] }] })
    return { app, store, orchestrator, scheduler, creator, userId, post, task, automate, call, bot }
  }

  it("grants only MCP to bot automation and delegated task runs and rechecks the bot's selection", async t => {
    const { store, orchestrator, userId, post, task, automate, call, bot } = await taskMcpFixture(t)
    await orchestrator.credentials.personalSecrets.change(userId, "MINE", "made-up-owner-value")
    const defaultTurn = await automate()
    assert.ok(defaultTurn.gatewayMcpToken)
    assert.equal((await call(defaultTurn, "files-read")).statusCode, 200)
    const scheduled = await automate(bot.id)
    const parent = await orchestrator.createSession({ userId })
    const { session } = await post(`/api/bots/${bot.id}/delegate`, {
      parentSessionId: parent.id, prompt: "@Files Read", mentions: [{ kind: "connector", name: "Files", start: 0 }],
    })
    const delegated = await task(session.id)
    const run = await store.getRun(scheduled.runId)
    assert.equal(run?.initiatorUserId, userId)
    assert.equal(run?.initiatorSource, "automation")
    // A bot's automation task turn may orchestrate children, but gets no
    // GitHub delegation, git relay, or personal secrets.
    assert.ok(scheduled.orchestration)
    assert.equal(scheduled.delegation, undefined)
    assert.equal(scheduled.env.MOYAI_GIT_READ_RELAY, undefined)
    assert.deepEqual(scheduled.personalSecrets, {})
    for (const turn of [scheduled, delegated]) {
      assert.ok(turn.gatewayMcpScope)
      assert.equal((await call(turn, "files-read")).statusCode, 200)
      assert.equal((await call(turn, "files-write")).statusCode, 403)
    }
    await botStore(store).upsertBot({ ...bot, mcpAccess: [] })
    assert.equal((await call(scheduled, "files-read")).statusCode, 403)
    assert.equal((await automate(bot.id)).gatewayMcpToken, undefined)
  })

  it("preserves the signed-in owner's credentials for delegated and prepared tasks in a private bot chat", async t => {
    const { store, orchestrator, userId, post, task } = await taskMcpFixture(t)
    const { bot } = await post("/api/bots", { name: "Private reviewer", maxChildSessions: 2, mcpAccess: "all" })
    const { session: parent } = await post(`/api/bots/${bot.id}/chat`, {})
    t.mock.method(orchestrator.credentials.personalSecrets, "read", async (principal: string) => {
      assert.equal(principal, userId)
      return { TEST: "test value" }
    })
    const { session: direct } = await post(`/api/bots/${bot.id}/delegate`, {
      parentSessionId: parent.id, prompt: "Read the report",
    })
    const prepared = await orchestrator.prepareBotChild(parent, bot, {
      title: "Prepared report", harnessId: bot.harnessId, modelId: bot.modelId, blueprintId: bot.blueprintId,
    })
    await post(`/api/sessions/${prepared.id}/messages`, { content: "Read the prepared report" })
    for (const sessionId of [direct.id, prepared.id]) {
      const turn = await task(sessionId, true)
      const run = await store.getRun(turn.runId)
      assert.equal(run?.initiatorUserId, userId)
      assert.equal(run?.initiatorSource, "web")
      assert.equal(turn.initiatorUserId, userId)
      assert.ok(turn.gatewayMcpToken)
      assert.deepEqual(turn.personalSecrets, { TEST: "test value" })
    }
  })

  it("withholds automation MCP when its creator is removed or disabled", async t => {
    const { store, orchestrator, creator, automate, call, task } = await taskMcpFixture(t)
    const before = await automate()
    const auto = (await store.listAutomations())[0]
    assert.ok(auto)
    const next = async () => {
      const started = await orchestrator.startTask({ automation: auto, userId: "not-the-creator", prompt: auto.prompt })
      assert.ok(started)
      assert.equal(started.run.initiatorUserId, creator.id)
      assert.equal(started.run.initiatorSource, "automation")
      const turn = await task(started.session.id)
      assert.equal(turn.gatewayMcpToken, undefined)
      return turn
    }
    const finish = async (turn: Awaited<ReturnType<typeof task>>) => {
      turn.finish()
      for (let i = 0; i < 200 && !(await store.getRun(turn.runId))?.finishedAt; i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.ok((await store.getRun(turn.runId))?.finishedAt)
    }
    await store.updateUser(directoryId(creator), { disabled: true })
    assert.equal((await call(before, "files-read")).statusCode, 403)
    await finish(before)
    await finish(await next())
    await store.deleteUser(directoryId(creator))
    await next()
  })

  it("brokers scheduled and webhook turns through the stored creator, not the event actor", async t => {
    const { app, store, orchestrator, scheduler, userId, post, task, call, bot } = await taskMcpFixture(t)
    const { automation: cron } = await post("/api/automations", {
      name: "Scheduled read", prompt: "Read", cronExpression: "0 9 * * *", timezone: "UTC",
    })
    await scheduler.fire(cron.id, cron.updatedAt, "occurrence", new Date("2026-01-01T09:00:00Z"))
    const scheduled = (await store.getAutomation(cron.id))?.lastRunSessionId
    assert.ok(scheduled)
    const { automation: hook } = await post("/api/automations", {
      name: "Webhook read", prompt: "Read", triggerType: "webhook", webhookProvider: "webhook",
    })
    assert.ok(hook.webhookToken)
    const response = await app.inject({
      method: "POST", url: `/hooks/automations/${hook.id}`,
      headers: { authorization: `Bearer ${hook.webhookToken}` },
      payload: { userId: "payload-user", ownerId: "payload-owner", teamId: "payload-team" },
    })
    assert.equal(response.statusCode, 200, response.body)
    const [webhook] = response.json().triggeredSessions
    assert.ok(webhook)
    for (const sessionId of [scheduled, webhook]) {
      const turn = await task(sessionId, true)
      const run = await store.getRun(turn.runId)
      assert.equal(run?.initiatorUserId, userId)
      assert.equal(run?.initiatorSource, "automation")
      assert.equal((await call(turn, "files-read")).statusCode, 200)
      // Both triggers act as the stored creator, with the creator's own tools.
      assert.ok(turn.skills?.token && turn.delegation && turn.sessionLookup)
    }

    // Set to run a bot, each kind of trigger holds that bot's secrets and not the creator's.
    await orchestrator.credentials.personalSecrets.change(userId, "MINE", "made-up-owner-value")
    await orchestrator.credentials.botSecrets.change(bot.id, "API_KEY", "made-up-bot-value")
    const { automation: botCron } = await post("/api/automations", { botId: bot.id, name: "Bot schedule", prompt: "Read", cronExpression: "0 9 * * *" })
    await scheduler.fire(botCron.id, botCron.updatedAt, "occurrence", new Date("2026-01-01T09:00:00Z"))
    const { automation: botHook } = await post("/api/automations", { botId: bot.id, name: "Bot webhook", prompt: "Read", triggerType: "webhook", webhookProvider: "webhook" })
    const hooked = await app.inject({ method: "POST", url: `/hooks/automations/${botHook.id}`, headers: { authorization: `Bearer ${botHook.webhookToken}` }, payload: {} })
    const { automation: botManual } = await post("/api/automations", { botId: bot.id, name: "Bot run now", prompt: "Read", cronExpression: "0 9 * * *" })
    const manual = await post(`/api/automations/${botManual.id}/run`, {})
    // The run itself remembers when someone else wrote its work.
    const { automation: edited } = await post("/api/automations", { botId: bot.id, name: "Edited", prompt: "Read", cronExpression: "0 9 * * *" })
    await store.upsertAutomation({ ...(await store.getAutomation(edited.id))!, editedBy: "teammate" })
    const lent = await task((await post(`/api/automations/${edited.id}/run`, {})).sessionId)
    assert.deepEqual(lent.personalSecrets, { API_KEY: "made-up-bot-value" })
    assert.deepEqual([(await store.turnStart(lent.sessionId, lent.runId))?.othersWork === true, (await store.turnStart(manual.sessionId, (await task(manual.sessionId)).runId))?.othersWork === true], [true, false])
    // So does a task under it, which outlives the run. Neither gives its owner's own turn there their access.
    const { session: worker } = await post(`/api/bots/${bot.id}/delegate`, { parentSessionId: lent.sessionId, prompt: "Carry on" })
    const carried = await task(worker.id)
    assert.equal((await store.getRun(carried.runId))?.initiatorUserId, userId)
    assert.equal((await store.turnStart(worker.id, carried.runId))?.othersWork, true)
    assert.deepEqual([carried.personalSecrets, carried.delegation], [{}, undefined])
    assert.match(carried.prompt, /Someone else last changed the automation behind this session/)
    for (const sessionId of [(await store.getAutomation(botCron.id))?.lastRunSessionId, hooked.json().triggeredSessions[0], manual.sessionId]) {
      assert.ok(sessionId)
      assert.deepEqual((await task(sessionId)).personalSecrets, { API_KEY: "made-up-bot-value" })
    }
  })

  it("does not grant personal credentials to a PR-review wake addressed to the session owner", async t => {
    const { store, orchestrator, creator, task } = await taskMcpFixture(t)
    const session = await orchestrator.createSession({ userId: creator.id })
    const { run } = await orchestrator.startTurn({
      sessionId: session.id, userId: creator.id, teamId: creator.teamId,
      prompt: "Review update", operationKey: "pr-review:1:head:comment",
    })
    assert.equal(run.initiatorSource, "system")
    assert.equal(run.initiatorUserId, null)
    const turn = await task(session.id)
    assert.equal(turn.gatewayMcpToken, undefined)
    assert.equal(turn.env.MOYAI_GIT_READ_RELAY, undefined)
    assert.deepEqual(turn.personalSecrets, {})
    assert.equal(turn.delegation, undefined)
    assert.equal(turn.orchestration, undefined)
    assert.equal(await store.getRun(run.id).then(live => live?.initiatorUserId), null)
  })

  it("runs an automation's task turn with its creator's credentials and nothing after it", async t => {
    const { app, store, orchestrator, creator, userId, post, task, bot } = await taskMcpFixture(t)
    t.mock.method(orchestrator.credentials.personalSecrets, "read", async (principal: string) => {
      assert.equal(principal, userId)
      return { TEST: "test value" }
    })
    const skills = (token?: string) => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/skills", headers: { authorization: `Bearer ${token}` },
      payload: { action: "search", query: "", offset: 0 },
    })
    const finish = async (turn: Awaited<ReturnType<typeof task>>) => {
      turn.finish()
      for (let i = 0; i < 400 && !(await store.getRun(turn.runId))?.finishedAt; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.ok((await store.getRun(turn.runId))?.finishedAt)
    }
    const { automation } = await post("/api/automations", { name: "Nightly", prompt: "Post", cronExpression: "0 9 * * *" })
    const turn = await task((await post(`/api/automations/${automation.id}/run`, {})).sessionId, true)
    const run = await store.getRun(turn.runId)
    assert.equal(run?.initiatorSource, "automation")
    assert.equal(run?.initiatorUserId, userId)
    assert.deepEqual(turn.personalSecrets, { TEST: "test value" })
    assert.ok(turn.gatewayMcpToken && turn.gatewayImageToken && turn.gatewayScriptToken)
    assert.ok(turn.delegation && turn.sessionLookup && turn.computerKey && turn.orchestration)
    assert.deepEqual(turn.skills?.selected, [])
    // Inference stays on the service credential, apart from the creator's tokens.
    for (const token of [turn.gatewayMcpToken, turn.gatewayImageToken, turn.gatewayScriptToken, turn.skills?.token]) {
      assert.notEqual(token, turn.gatewayApiKey)
    }
    // The relay accepts the creator's skills token while the run is live. The hub is a stub here.
    assert.notEqual((await skills(turn.skills?.token)).statusCode, 403)

    // A later wake in the automation's session is not the task turn and gets nothing.
    const session = await store.getSession(turn.sessionId)
    assert.ok(session && run)
    const wake = await orchestrator.wakes.schedule(session, run, "Check again", { delaySeconds: 60 })
    assert.ok(wake.dueAt)
    await finish(turn)
    assert.equal((await skills(turn.skills?.token)).statusCode, 403)
    await orchestrator.wakes.tick(new Date(wake.dueAt))
    const woke = await task(turn.sessionId)
    assert.equal(woke.gatewayMcpToken, undefined)
    assert.equal(woke.delegation, undefined)
    assert.deepEqual(woke.personalSecrets, {})
    await finish(woke)

    // An automation that runs a bot stays on the bot's policy.
    const { automation: botAutomation } = await post("/api/automations", { botId: bot.id, name: "Bot nightly", prompt: "Read", cronExpression: "0 9 * * *" })
    const botTurn = await task((await post(`/api/automations/${botAutomation.id}/run`, {})).sessionId)
    assert.ok(botTurn.gatewayMcpToken)
    assert.equal(botTurn.delegation, undefined)
    assert.deepEqual(botTurn.personalSecrets, {})
    await finish(botTurn)

    // GitHub and session search recheck the creator on every call.
    const { automation: second } = await post("/api/automations", { name: "Hourly", prompt: "Check", cronExpression: "0 * * * *" })
    const live = await task((await post(`/api/automations/${second.id}/run`, {})).sessionId, true)
    const tools = (grant?: { url: string; token: string }) => app.inject({
      method: "POST", url: new URL(grant!.url).pathname,
      headers: { authorization: `Bearer ${grant!.token}`, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
    })
    for (const grant of [live.delegation, live.sessionLookup]) {
      assert.equal((await tools(grant)).statusCode, 200)
    }

    // A disabled creator's automation runs with no personal credentials at all.
    await store.updateUser(directoryId(creator), { disabled: true })
    for (const grant of [live.delegation, live.sessionLookup]) {
      assert.equal((await tools(grant)).statusCode, 403)
    }
    await finish(live)
    const stored = await store.getAutomation(automation.id)
    assert.ok(stored)
    const started = await orchestrator.startTask({ automation: stored, userId: "someone-else", prompt: stored.prompt })
    assert.ok(started)
    const orphan = await task(started.session.id)
    assert.equal(orphan.gatewayMcpToken, undefined)
    assert.equal(orphan.delegation, undefined)
    assert.deepEqual(orphan.personalSecrets, {})
  })

  it("offers hosted image access on an automation's pinned chat model", async t => {
    const { automate, store } = await taskMcpFixture(t, true)
    const turn = await automate()
    assert.equal((await store.getRun(turn.runId))?.modelId, config.defaultModel)
    assert.equal(Boolean(turn.gatewayImageToken), true)
  })

  it("withholds MCP on a session wake and rejects the completed automation's token", async t => {
    const { store, orchestrator, task, automate, call, bot } = await taskMcpFixture(t)
    const initial = await automate(bot.id)
    assert.ok(initial.gatewayMcpToken)
    assert.equal((await call(initial, "files-read")).statusCode, 200)
    const session = await store.getSession(initial.sessionId)
    const run = await store.getRun(initial.runId)
    assert.ok(session && run)
    const wake = await orchestrator.wakes.schedule(session, run, "Check again", { delaySeconds: 60 })
    assert.ok(wake.dueAt)
    initial.finish()
    for (let i = 0; i < 200 && !(await store.getRun(run.id))?.finishedAt; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal((await store.getRun(run.id))?.status, "completed")

    await orchestrator.wakes.tick(new Date(wake.dueAt))
    const resumed = await task(session.id)
    assert.notEqual(resumed.runId, initial.runId)
    assert.equal((await store.getRun(resumed.runId))?.status, "running")
    assert.equal(resumed.gatewayMcpToken, undefined)
    assert.equal(resumed.gatewayMcpScope, undefined)
    assert.equal((await call(initial, "files-read")).statusCode, 403)
  })

  for (const kind of ["personal session", "owner's bot thread"] as const) {
    it(`gives a scheduled wake the ${kind}'s interactive tools`, async t => {
      const sandboxes = new WarmEndpointPoolProvider(["https://runner.example.test"])
      const { store, orchestrator, close } = await createServer({ config, sandboxes })
      const login = new GatewayLogin(config, store)
      const turns: Array<RunnerTurnRequest & { finish: () => void }> = []
      t.after(async () => {
        for (const turn of turns) turn.finish()
        await close()
      })
      t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        if (url === `${issuer}/token`) return Response.json(token)
        if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
        const turn: RunnerTurnRequest = JSON.parse(String(init.body))
        await new Promise<void>(finish => turns.push({ ...turn, finish }))
        return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
      })
      const flow = await login.begin()
      const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
      const { id: userId } = await login.identify(cookie)
      const next = async (count: number) => {
        for (let i = 0; i < 400 && turns.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5))
        assert.equal(turns.length, count)
        return turns[count - 1]
      }
      // A bot owner's own bot thread keeps their access on a timer, like their other sessions.
      const botId = kind === "owner's bot thread" ? randomUUID() : undefined
      if (botId) {
        const now = new Date().toISOString()
        await botStore(store).upsertBot(BotSchema.parse({ id: botId, ownerId: userId, name: "What If", createdAt: now, updatedAt: now }))
      }
      const session = await orchestrator.createSession({ userId, botId })
      const { run } = await orchestrator.startTurn({ userId, sessionId: session.id, prompt: "hello", interactive: true,
        initiator: { source: "web", userId } })
      const first = await next(1)
      const wake = await orchestrator.wakes.schedule(
        (await store.getSession(session.id))!, (await store.getRun(run.id))!, "Check again", { delaySeconds: 60 })
      assert.ok(wake.dueAt)
      first.finish()
      for (let i = 0; i < 400 && !(await store.getRun(run.id))?.finishedAt; i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal((await store.getRun(run.id))?.status, "completed")
      await orchestrator.wakes.tick(new Date(wake.dueAt))
      const resumed = await next(2)
      assert.notEqual(resumed.runId, first.runId)
      assert.ok(resumed.prompt.includes("keeps the access of the conversation"))
      assert.equal(wake.notice, undefined)
      assert.doesNotMatch(resumed.prompt, /without the owner's access/)
      assert.ok(resumed.gatewayMcpToken)
      assert.ok(resumed.gatewayScriptToken)
      assert.ok(resumed.skills?.token)
      assert.ok(resumed.computerKey)
      // Images and session search stay in private sessions (BotPolicy.canGenerateImages, canSearchSessions).
      const personal = kind === "personal session"
      assert.equal(!!resumed.gatewayImageToken, personal)
      assert.equal(!!resumed.sessionLookup, personal)
      // Repeated checks chain one-shot timers, so each link keeps the owner's access.
      let previous = resumed
      for (const count of [3, 4]) {
        const chained = await orchestrator.wakes.schedule(
          (await store.getSession(session.id))!, (await store.getRun(previous.runId))!, "Check later", { delaySeconds: 60 })
        assert.ok(chained.dueAt)
        previous.finish()
        for (let i = 0; i < 400 && !(await store.getRun(previous.runId))?.finishedAt; i++) {
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        await orchestrator.wakes.tick(new Date(chained.dueAt))
        const link = await next(count)
        assert.equal(chained.notice, undefined)
        assert.ok(link.prompt.includes("keeps the access of the conversation"))
        assert.doesNotMatch(link.prompt, /without the owner's access/)
        assert.equal(link.initiatorUserId, userId)
        assert.ok(link.gatewayMcpToken)
        assert.ok(link.skills?.token)
        assert.ok(link.computerKey)
        assert.equal(!!link.sessionLookup, personal)
        previous = link
      }
      previous.finish()
    })
  }

  it("binds an interactive turn without mentions to the sign-in used at admission", async t => {
    const memory = new MemoryStore()
    const login = new GatewayLogin(config, memory)
    const gateway = new LiteLLMGateway(config, delegated(login, memory))
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/revoke`) return new Response()
      assert.equal(url, `${issuer}/token`)
      return Response.json(token)
    })
    const signIn = async () => {
      const { flow, url } = await login.begin()
      const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
      return login.account((await login.identify(cookie)).id)
    }
    const { user: { id: userId }, revision } = await signIn()
    // Exercise durable admission without requiring a Temporal worker or database in unit tests.
    const store = new PostgresStore("")
    t.after(() => store.close())
    for (const name of ["getSetting", "createSession", "findRunByOperationKey", "createRun", "appendEvent"] as const) {
      t.mock.method(store, name, memory[name].bind(memory))
    }
    const sessions = new SessionOrchestrator(
      { ...config, temporalEnabled: true }, store, createSandboxProvider(config), createCheckpointStorage(config), gateway,
    )
    const session = await sessions.createSession({ userId })
    t.mock.method(store, "withSession", (_id: string, apply: Parameters<typeof store.withSession>[1]) => apply(store, session))
    const queued = t.mock.method(store, "enqueue", async () => {})
    const { run } = await sessions.startTurn({ userId, sessionId: session.id, prompt: "hello", interactive: true })
    const [command, actor, , interactive, , , saved] = queued.mock.calls[0].arguments
    assert.ok(command && actor && interactive)
    assert.equal(command.runId, run.id)
    assert.equal(saved, revision)
    assert.notEqual((await signIn()).revision, revision)
    await assert.rejects(gateway.runnerAccess(actor, command.runId, "trace", interactive, saved), SignInRequired)
  })

  it("keeps the harness pinned and checks each script call against the current delegated model list", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const sessions = delegated(login, store)
    const gateway = new LiteLLMGateway(config, sessions)
    const calls: Array<{ url: string; body: unknown }> = []
    let allowed = true
    let interrupt = false
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === issuer + "/token") return Response.json(token)
      checkProof(init, url, token.access_token)
      if (interrupt && url === issuer + "/v1/models") await store.updateRun("script-run", { status: "interrupted" })
      if (url === issuer + "/model/info") return Response.json({ data: [
        { model_name: "vision", model_info: { mode: "responses", max_output_tokens: 512 } },
        { model_name: "edit", model_info: { mode: "image_generation" } },
      ] })
      if (url === issuer + "/v1/model/info") return Response.json({ data: [] })
      if (url === issuer + "/v1/models") return Response.json({ data: [
        { id: "chat" }, { id: "*" }, { id: "blocked", blocked: true }, { id: "default" },
        { id: "edit", mode: "image_generation", private: "omit" }, { id: "embed", mode: "embedding" },
        ...(allowed ? [{ id: "vision" }] : []),
      ] })
      const headers = new Headers(init.headers)
      assert.equal(headers.get("x-moyai-run-id"), "script-run")
      assert.equal(headers.get("x-moyai-team-id"), token.team_id)
      calls.push({ url, body: init.body instanceof FormData ? init.body : JSON.parse(String(init.body)) })
      return Response.json({ ok: true })
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId, modelId: "chat" })
    assert.equal((await app.inject({ url: "/api/models", cookies: { [login.sessionCookie]: cookie } })).statusCode, 200)
    await new Accounts(config, store).recordSignIn(user)
    await store.updateSession(session.id, { sandboxId: "script-sandbox" })
    const run = await store.createRun({
      id: "script-run", sessionId: session.id, operationKey: "script", status: "running", prompt: "test",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "script-sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
    const settings = new GatewaySettings(config, store)
    await settings.save({ url: issuer, method: "service-account", token: "deployment-key" })
    const shared = new LiteLLMGateway(config, sessions, settings)
    const sharedAccess = await shared.runnerAccess(user.id, run.id, "trace", true)
    assert.equal(sharedAccess.gatewayScriptToken, undefined)
    assert.ok(sharedAccess.gatewayImageToken)
    assert.ok(sharedAccess.gatewayMcpToken)
    assert.ok(sharedAccess.skills?.token)
    const systemAccess = await gateway.runnerAccess(null, run.id, "trace", true)
    assert.equal(systemAccess.gatewayScriptToken, undefined)
    assert.ok(!("gatewayImageToken" in systemAccess))
    assert.ok(!("gatewayMcpToken" in systemAccess))
    assert.ok(!("skills" in systemAccess))
    const key = access.gatewayScriptToken!
    const prefix = "/api/internal/gateway/scripts/v1/"
    const headers = (credential: string) => ({ authorization: "Bearer " + credential, "x-moyai-team-id": "spoofed" })
    const post = (payload: object, credential = key, url = prefix + "responses") =>
      app.inject({ method: "POST", url, headers: headers(credential), payload })
    const catalog = await app.inject({ url: prefix + "models", headers: headers(key) })
    assert.equal(catalog.statusCode, 200)
    assert.deepEqual(catalog.json().data.map((m: { id: string }) => m.id), ["chat", "edit", "embed", "vision"])
    assert.doesNotMatch(catalog.body, /omit/)
    const primary = "/api/internal/gateway/v1/responses"
    for (const other of [access.gatewayApiKey, access.gatewayMcpToken!, access.gatewayImageToken!, sessions.seal("run-scripts", { expires: 0 })]) {
      assert.equal((await post({ model: "vision" }, other)).statusCode, 401)
    }
    assert.equal((await post({ model: "vision" }, key, primary)).statusCode, 401)
    assert.equal((await post({ model: "vision", api_base: "https://example.test" })).statusCode, 400)
    assert.equal((await post({ model: 1 })).statusCode, 400)
    assert.equal((await post({ model: "blocked" })).statusCode, 403)
    assert.equal(calls.length, 0)
    const input = [{ role: "user", content: ["one", "two"].map(image_url => ({ type: "input_image", image_url })) }]
    assert.equal((await post({ model: "vision", input, max_output_tokens: 900 })).statusCode, 200)
    assert.deepEqual(calls.pop(), { url: issuer + "/v1/responses", body: { model: "vision", input, max_output_tokens: 512 } })
    assert.equal((await post({ model: "vision" }, access.gatewayApiKey, primary)).statusCode, 200)
    assert.deepEqual(calls.pop()?.body, { model: "chat" })

    const form = new FormData()
    form.set("model", "edit")
    for (const name of ["a.png", "b.png"]) form.append("image[]", new Blob([name]), name)
    const edit = async () => {
      const encoded = new Response(form)
      return app.inject({ method: "POST", url: prefix + "images/edits", payload: Buffer.from(await encoded.arrayBuffer()),
        headers: { ...headers(key), "content-type": encoded.headers.get("content-type")! } })
    }
    assert.equal((await edit()).statusCode, 200)
    const sent = calls.pop()?.body
    assert.ok(sent instanceof FormData)
    assert.deepEqual(sent.getAll("image[]").map(file => (file as File).name), ["a.png", "b.png"])
    form.append("model", "second")
    assert.equal((await edit()).statusCode, 400)
    allowed = false
    assert.equal((await post({ model: "vision" })).statusCode, 403)
    interrupt = true
    assert.equal((await post({ model: "chat" })).statusCode, 403)
    assert.equal((await app.inject({ url: prefix + "models", headers: headers(key) })).statusCode, 403)
    assert.equal(calls.length, 0)
  })

  it("binds script and image grants to the current team of the Slack initiator", async t => {
    const { app, store, orchestrator, close } = await createServer({ config })
    t.after(close)
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const accounts = new Accounts(config, store)
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvutwAAAABJRU5ErkJggg=="
    let moveDuring: "catalog" | "image" | undefined
    const calls: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === issuer + "/token") {
        const owner = new URLSearchParams(init.body as URLSearchParams).get("code") === "owner"
        return Response.json({ ...token, user_id: owner ? "owner" : "participant", team_id: owner ? "owner-team" : "participant-team" })
      }
      calls.push(url)
      if (url === issuer + "/model/info" || url === issuer + "/v1/model/info") {
        return Response.json({ data: [{ model_name: "chat", model_info: { supported_endpoints: ["/v1/responses"] } }] })
      }
      if (url === issuer + "/v1/models") {
        if (moveDuring === "catalog") await move()
        return Response.json({ data: [{ id: "chat" }] })
      }
      assert.equal(url, issuer + "/v1/responses")
      assert.equal(new Headers(init.headers).get("x-moyai-team-id"), "participant-team")
      if (moveDuring === "image") await move()
      return Response.json({ output: [{ type: "image_generation_call", result: png }] })
    })
    const signIn = async (code: string) => {
      const { flow, url } = await login.begin()
      const user = await login.identify(await login.finish(flow, new URL(url).searchParams.get("state"), code))
      await accounts.recordSignIn(user)
      return user
    }
    const owner = await signIn("owner")
    const participant = await signIn("participant")
    const move = () => store.updateUser(directoryId(participant), { teamId: "new-team" })
    const restore = () => store.updateUser(directoryId(participant), { teamId: participant.teamId })
    const session = await orchestrator.createSession({ userId: owner.id, modelId: "chat" })
    assert.equal(session.teamId, "owner-team")
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "participant-run", sessionId: session.id, operationKey: "participant", status: "running", prompt: "test",
      initiatorUserId: participant.id, initiatorSource: "slack",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(participant.id, run.id, "trace", true, undefined, undefined, undefined, run.modelId)
    const scriptUrl = "/api/internal/gateway/scripts/v1/"
    const scriptHeaders = { authorization: `Bearer ${access.gatewayScriptToken}` }
    const list = () => app.inject({ url: scriptUrl + "models", headers: scriptHeaders })
    const script = () => app.inject({ method: "POST", url: scriptUrl + "responses", headers: scriptHeaders, payload: { model: "chat" } })
    const image = () => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/images/generations",
      headers: { authorization: `Bearer ${access.gatewayImageToken}` }, payload: { prompt: "A paper boat" },
    })
    assert.equal((await list()).statusCode, 200)
    assert.equal((await script()).statusCode, 200)
    const generated = await image()
    assert.equal(generated.statusCode, 200)
    assert.equal(generated.rawPayload.toString("base64"), png)

    const mutations = [
      move,
      () => store.updateUser(directoryId(participant), { teamId: null }),
      () => store.updateUser(directoryId(participant), { disabled: true }),
      () => store.deleteUser(directoryId(participant)),
    ]
    for (const change of mutations) {
      await change()
      const before = calls.length
      assert.equal((await list()).statusCode, 403)
      assert.equal((await script()).statusCode, 403)
      assert.equal((await image()).statusCode, 403)
      assert.equal(calls.length, before)
      await store.updateUser(directoryId(participant), { teamId: participant.teamId, disabled: false })
    }
    await accounts.recordSignIn(participant)

    moveDuring = "catalog"
    assert.equal((await list()).statusCode, 403)
    await restore()
    const beforeScript = calls.filter(url => url === issuer + "/v1/responses").length
    assert.equal((await script()).statusCode, 403)
    assert.equal(calls.filter(url => url === issuer + "/v1/responses").length, beforeScript)
    await restore()
    moveDuring = "image"
    const late = await image()
    assert.equal(late.statusCode, 403)
    assert.equal(late.headers["x-moyai-image"], undefined)
  })

  describe("runner image model eligibility", () => {
    async function signedInGateway(t: TestContext, serviceAccount = false) {
      const store = new MemoryStore()
      const login = new GatewayLogin(config, store)
      const settings = serviceAccount ? new GatewaySettings(config, store) : undefined
      const gateway = new LiteLLMGateway(config, delegated(login, store), settings)
      const saveGatewayCredential = (credential: string) => settings?.save({ url: issuer, method: "service-account", token: credential })
      await saveGatewayCredential("old-test-key")
      const image = "openai/gpt-image-2"
      let catalog: "empty" | "direct" | "edit" | "hosted" | "unavailable" = "empty"
      const lookups: string[] = []
      t.mock.method(globalThis, "fetch", async (url: string) => {
        if (url === issuer + "/token") return Response.json(token)
        const path = new URL(url).pathname
        lookups.push(path)
        const imageInfo = catalog === "direct" ? { mode: "image_generation" }
          : catalog === "edit" ? { mode: "image_generation", supported_endpoints: ["/v1/images/edits"] } : undefined
        if (path === "/model/info") {
          if (catalog === "unavailable") return new Response(null, { status: 500 })
          return Response.json({ data: [
            { model_name: "chat", model_info: { mode: catalog === "hosted" ? "responses" : "chat" } },
            ...(imageInfo ? [{ model_name: image, model_info: imageInfo }] : []),
          ] })
        }
        assert.equal(path, "/v1/models")
        return Response.json({ data: [{ id: "chat" }, ...(imageInfo ? [{ id: image, ...imageInfo }] : [])] })
      })
      const { flow, url } = await login.begin()
      const user = await login.identify(await login.finish(flow, new URL(url).searchParams.get("state"), "code"))
      return {
        access: async (chat?: string) => Boolean((await gateway.runnerAccess(user.id, "run", "trace", true,
          undefined, undefined, undefined, chat)).gatewayImageToken),
        setCatalog: (value: typeof catalog) => { catalog = value },
        saveGatewayCredential,
        lookups,
      }
    }

    it("omits image access when no eligible model is listed and caches the result", async t => {
      const { access, lookups } = await signedInGateway(t)
      assert.equal(await access(), false, "a chat-only catalog must not offer image generation")
      assert.deepEqual(lookups, ["/model/info", "/v1/models"])
      assert.equal(await access(), false)
      assert.deepEqual(lookups, ["/model/info", "/v1/models"])
    })

    it("offers image access for a direct model and reuses cached eligibility", async t => {
      const { access, setCatalog, lookups } = await signedInGateway(t)
      setCatalog("direct")
      assert.equal(await access(), true)
      assert.deepEqual(lookups, ["/model/info", "/v1/models"])
      assert.equal(await access(), true)
      assert.deepEqual(lookups, ["/model/info", "/v1/models"])
    })

    it("offers image access for an edit-only model without fetching the catalog twice", async t => {
      const { access, setCatalog, lookups } = await signedInGateway(t)
      setCatalog("edit")
      assert.equal(await access(), true)
      assert.deepEqual(lookups, ["/model/info", "/v1/models"])
    })

    it("rechecks image eligibility when the service-account credential is replaced", async t => {
      const { access, lookups, saveGatewayCredential, setCatalog } = await signedInGateway(t, true)
      assert.equal(await access(), false)
      setCatalog("direct")
      assert.equal(await access(), false)
      await saveGatewayCredential("replacement-test-key")
      assert.equal(await access(), true)
      assert.deepEqual(lookups, ["/model/info", "/v1/models", "/model/info", "/v1/models"])
    })

    it("offers image access when the pinned chat model supports hosted Responses", async t => {
      const { access, setCatalog, lookups } = await signedInGateway(t)
      setCatalog("hosted")
      assert.equal(await access("chat"), true)
      assert.ok(lookups.includes("/model/info"))
      assert.ok(!lookups.includes("/v1/models"))
      assert.equal(await access("other-chat"), false, "hosted eligibility is specific to the pinned chat model")
    })

    it("offers image access on a transient catalog error without caching it", async t => {
      const { access, setCatalog, lookups } = await signedInGateway(t)
      setCatalog("unavailable")
      assert.equal(await access(), true)
      assert.deepEqual(lookups, ["/model/info"])
      setCatalog("empty")
      assert.equal(await access(), false)
      assert.deepEqual(lookups, ["/model/info", "/model/info", "/v1/models"])
    })
  })

  it("generates a private image using the pinned model or an authorized direct deployment", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const sessions = delegated(login, store)
    const gateway = new LiteLLMGateway(config, sessions)
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvutwAAAABJRU5ErkJggg=="
    const calls: Array<{ path: string; body: unknown; headers: Headers }> = []
    let team = token.team_id
    let hosted = true
    let direct = false
    let catalogFailure: "timeout" | "malformed" | undefined
    let missingInfo = false
    let noImage = false
    let listOnly = false
    let wildcardCatalog = false
    const catalogOnly = [
      "bedrock/amazon.titan-image-generator-v2", "bedrock/stability.stable-image-ultra-v1:1", "openai/gpt-image-1.5",
    ]
    const concreteImage = "openai/gpt-image-2"
    const slowImage = "slow-image"
    const deploymentLookups: string[] = []
    let slowLookup: AbortSignal | undefined
    let deniedDeployment = false
    let uncertainEditAlias = false
    const fallbackEdit = "fallback-edit"
    const gptImage = "openai/gpt-image-2.6-flare"
    let listGptImage = false
    let editKey = "example/legacy"
    let refused = false
    let invalid = false
    let late = false
    let infoDeadline: AbortController | undefined
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === issuer + "/token") return Response.json({ ...token, team_id: team })
      if (url === issuer + "/revoke") return new Response()
      checkProof(init, url.split("?")[0], token.access_token)
      if (catalogFailure && url === issuer + "/v1/model/info") {
        if (catalogFailure === "timeout") throw new DOMException("deadline", "TimeoutError")
        return new Response("private details")
      }
      if (missingInfo && url === issuer + "/model/info") return new Response(null, { status: 404 })
      if (listOnly && url === issuer + "/v1/model/info") return new Response(null, { status: 404 })
      if (url.startsWith(issuer + "/model/info?") || url.startsWith(issuer + "/v1/model/info?")) {
        const id = new URL(url).searchParams.get("litellm_model_id")
        const model_name = id === fallbackEdit ? fallbackEdit
          : id === "concrete-image" ? concreteImage : id === "openai-wildcard" ? "openai/*" : "bedrock/*"
        assert.ok(id)
        deploymentLookups.push(id)
        if (deniedDeployment && id === "bedrock-wildcard") return new Response(null, { status: 503 })
        if (uncertainEditAlias && id === "gpt-edit") return new Response(null, { status: 503 })
        if (id === slowImage) {
          const signal = init.signal!
          slowLookup = signal
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
          signal.throwIfAborted()
        }
        return Response.json({ data: [{ model_name, litellm_params: { model: model_name }, model_info: { id } }] })
      }
      if (url === issuer + "/model/info" || url === issuer + "/v1/model/info") return Response.json({ data: [
        { model_name: "chat", model_info: { supported_endpoints: hosted ? ["/v1/responses"] : [] } },
        ...(wildcardCatalog ? catalogOnly.map(model_name => ({
          model_name, litellm_params: { model: model_name },
          model_info: { id: model_name.split("/")[0] + "-wildcard", mode: "image_generation" },
        })) : []),
        ...(wildcardCatalog ? [{
          model_name: concreteImage, litellm_params: { model: concreteImage },
          model_info: { id: "concrete-image", mode: "image_generation" },
        }, {
          model_name: slowImage, model_info: { id: slowImage, mode: "image_generation" },
        }] : []),
        { model_name: "high/1024-x-1536/art", model_info: { mode: "image_generation" } },
        { model_name: "art", model_info: { mode: "image_generation", supported_endpoints: ["/v1/images/generations"] } },
        { model_name: "edit", model_info: { key: editKey, mode: "image_generation", supported_endpoints: ["/v1/images/edits"] } },
        ...(uncertainEditAlias ? [{
          model_name: "edit",
          model_info: { id: "gpt-edit", key: "openai/gpt-image-2", mode: "image_generation", supported_endpoints: ["/v1/images/edits"] },
        }, {
          model_name: fallbackEdit,
          model_info: { id: fallbackEdit, mode: "image_generation", supported_endpoints: ["/v1/images/edits"] },
        }] : []),
        { model_name: "blocked", model_info: { mode: "image_generation", blocked: true } },
        { model_name: "hidden", model_info: { mode: "image_generation" } },
        { model_name: gptImage, model_info: { mode: "image_generation", supported_endpoints: ["/v1/images/generations"] } },
      ] })
      if (url === issuer + "/v1/models") {
        infoDeadline?.abort()
        init.signal?.throwIfAborted()
        return Response.json({ data: [
          { id: "chat" }, { id: "blocked" },
          { id: "high/1024-x-1536/art", mode: "image_generation" },
          ...(wildcardCatalog ? catalogOnly.map(id => ({ id, mode: "image_generation" })) : []),
          ...(wildcardCatalog ? [{ id: concreteImage, mode: "image_generation" }, { id: slowImage }] : []),
          ...(direct ? [{ id: "art", mode: "image_generation" }, { id: "edit" }] : []),
          ...(uncertainEditAlias ? [{ id: fallbackEdit }] : []),
          ...(listGptImage ? [
            { id: "other/gpt-image-2", mode: "image_generation" },
            { id: "openai/gpt-image-2-preview", mode: "image_generation" },
            { id: "gpt-image-2", mode: "chat" },
            { id: "gpt-image-1-mini", mode: "image_generation", blocked: true },
            { id: "gpt-image-2.5-flare", mode: "image_generation", supported_endpoints: ["/images/generations"] },
            { id: gptImage, mode: "image_generation" },
          ] : []),
        ] })
      }
      const body = init.body instanceof FormData ? init.body : JSON.parse(String(init.body))
      calls.push({ path: url.slice(issuer.length), body, headers: new Headers(init.headers) })
      if (wildcardCatalog && body.model === concreteImage) {
        assert.equal(slowLookup?.reason?.name, "AbortError", "generation must not wait for the unused lookup to time out")
      }
      if (noImage) return Response.json({ output: [{ type: "message", text: "private text" }] })
      if (refused) return new Response("private details", { status: 403 })
      if (wildcardCatalog && catalogOnly.includes(body.model)) return new Response(null, { status: 400 })
      if (invalid || (url.endsWith("/images/generations") && body.response_format !== "b64_json")) {
        return Response.json({ data: [{ url: "https://example.test/image.png" }] })
      }
      if (late) await store.updateRun("one", { status: "interrupted" })
      return Response.json(url.includes("/images/")
        ? { data: [{ b64_json: png }] }
        : { output: [{ type: "reasoning" }, { type: "image_generation_call", result: png }] })
    })
    const signIn = async () => {
      const flow = await login.begin()
      return login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    }
    const cookie = await signIn()
    const { id: userId } = await login.identify(cookie)
    await new Accounts(config, store).recordSignIn(await login.identify(cookie))
    const session = await server.orchestrator.createSession({ userId, modelId: "chat" })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "one", sessionId: session.id, operationKey: "one", status: "running", prompt: "image",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace", true, undefined, [], undefined, run.modelId)
    const key = access.gatewayImageToken!
    const relay = (payload: object = {}, credential = key, path = "/images/generations") => app.inject({
      method: "POST", url: "/api/internal/gateway/v1" + path, payload: { prompt: "A paper boat", ...payload },
      headers: { authorization: "Bearer " + credential, "x-moyai-team-id": "wrong" },
    })
    for (const other of [access.gatewayApiKey, access.gatewayMcpToken!, access.skills!.token, sessions.seal("run-images", { expires: 0 })]) {
      assert.equal((await relay({}, other)).statusCode, 401)
    }
    assert.equal((await relay({}, key, "/responses")).statusCode, 401)
    assert.equal((await relay({ model: "other" })).statusCode, 400)
    assert.equal((await relay({ tools: [] })).statusCode, 400)
    assert.equal(calls.length, 0)
    const image = await relay({ quality: "low" })
    assert.equal(image.statusCode, 200)
    assert.equal(image.headers["content-type"], "image/png")
    assert.equal(image.rawPayload.toString("base64"), png)
    const name = String(image.headers["x-moyai-image"])
    const url = `/api/sessions/${session.id}/images/${name}`
    assert.equal(calls[0].path, "/v1/responses")
    assert.deepEqual(calls[0].body, {
      model: "chat", input: "A paper boat", store: false, tools: [{ type: "image_generation", quality: "low" }],
      tool_choice: { type: "image_generation" }, max_tool_calls: 1,
    })
    assert.equal(calls[0].headers.get("x-moyai-user-id"), userId)
    assert.equal(calls[0].headers.get("x-moyai-team-id"), team)
    assert.equal(calls[0].headers.get("x-moyai-run-id"), run.id)
    const cookies = { [login.sessionCookie]: cookie }
    const preview = await app.inject({ url, cookies })
    assert.equal(preview.rawPayload.toString("base64"), png)
    assert.equal(preview.headers["cache-control"], "private, no-store")
    assert.equal(preview.headers["x-content-type-options"], "nosniff")
    assert.equal((await app.inject({ url })).statusCode, 401)
    assert.equal((await app.inject({ url, cookies, headers: { "sec-fetch-site": "cross-site" } })).statusCode, 404)
    team = "another-team"
    assert.equal((await app.inject({ url, cookies: { [login.sessionCookie]: await signIn() } })).statusCode, 404)

    hosted = false
    assert.equal((await relay()).statusCode, 403)
    direct = true
    for (const image_model of ["other", "chat", "blocked", "hidden"]) assert.equal((await relay({ image_model })).statusCode, 403)
    assert.equal(calls.length, 1)
    // Let the first deadline expire while the catalog request is in flight.
    const timeout = t.mock.method(AbortSignal, "timeout", () => {
      const deadline = new AbortController()
      infoDeadline ??= deadline
      return deadline.signal
    })
    assert.equal((await relay()).statusCode, 200)
    timeout.mock.restore()
    assert.equal(calls[1].path, "/v1/images/generations")
    assert.deepEqual(calls[1].body, { model: "art", prompt: "A paper boat", response_format: "b64_json", drop_params: true })
    assert.equal((await store.getSession(session.id))!.modelId, "chat")
    invalid = true
    assert.equal((await relay({ image_model: "art" })).statusCode, 502)
    assert.equal(calls.length, 3)
    invalid = false
    hosted = true
    refused = true
    const denied = await relay()
    assert.equal(denied.statusCode, 403)
    assert.doesNotMatch(denied.body, /private details/)
    assert.equal(calls.length, 4)
    refused = false
    for (const input of [{ reference_image: "file.png" }, { referenceBase64: "https://example.org/a.png" },
      { referenceBase64: Buffer.from("not a picture").toString("base64") }, { referenceBase64: png + "\n" }]) {
      assert.equal((await relay(input)).statusCode, 400)
    }
    const reference = { prompt: "Fold this boat", quality: "medium", referenceBase64: png }
    assert.equal((await relay({ ...reference, image_model: "art" })).statusCode, 403)
    assert.equal(calls.length, 4)
    assert.equal((await relay(reference)).statusCode, 200)
    assert.equal(calls[4].path, "/v1/responses")
    assert.deepEqual(calls[4].body, {
      model: "chat", input: [{ role: "user", content: [
        { type: "input_text", text: reference.prompt }, { type: "input_image", image_url: "data:image/png;base64," + png },
      ] }], store: false, tools: [{ type: "image_generation", quality: "medium" }],
      tool_choice: { type: "image_generation" }, max_tool_calls: 1,
    })
    hosted = false
    const edited = await relay(reference)
    assert.equal(edited.statusCode, 200)
    assert.equal(edited.rawPayload.toString("base64"), png)
    assert.equal(calls[5].path, "/v1/images/edits")
    assert.equal(calls[5].headers.get("content-type"), null, "fetch sets the multipart boundary")
    assert.equal(calls[5].headers.get("x-moyai-user-id"), userId)
    const form = calls[5].body
    assert.ok(form instanceof FormData)
    assert.equal(form.get("model"), "edit")
    assert.equal(form.get("prompt"), reference.prompt)
    assert.equal(form.get("quality"), "medium")
    assert.equal(form.get("response_format"), "b64_json")
    assert.equal(form.get("drop_params"), "true")
    const file = form.get("image")
    assert.ok(file instanceof File)
    assert.equal(file.type, "image/png")
    assert.equal(Buffer.from(await file.arrayBuffer()).toString("base64"), png)
    assert.equal((await store.getSession(session.id))!.modelId, "chat")
    editKey = "openai/gpt-image-1"
    assert.equal((await relay({ ...reference, image_model: "edit" })).statusCode, 200)
    const gptForm = calls.at(-1)!.body
    assert.ok(gptForm instanceof FormData)
    assert.equal(gptForm.has("response_format"), false, "GPT Image rejects this field even behind an alias")
    refused = true
    assert.equal((await relay(reference)).statusCode, 403)
    assert.equal(calls.length, 8, "no retry or fallback on a refused edit")
    refused = false
    late = true
    assert.equal((await relay(reference)).statusCode, 403)
    assert.equal((await relay()).statusCode, 403)
    assert.equal(calls.length, 9)
    await store.updateRun("one", { status: "running" })
    late = false
    missingInfo = true
    assert.equal((await relay(reference)).statusCode, 200)
    assert.equal(calls.at(-1)?.path, "/v1/images/edits")
    listOnly = true
    assert.equal((await relay()).statusCode, 200)
    assert.equal(calls.at(-1)?.path, "/v1/images/generations")
    assert.equal((calls.at(-1)?.body as { model: string }).model, "art")
    assert.equal((await relay(reference)).statusCode, 403, "mode alone cannot authorize edits")
    assert.equal((await relay({ image_model: "hidden" })).statusCode, 403)
    direct = false
    const unavailable = await relay()
    assert.equal(unavailable.statusCode, 403)
    assert.equal(unavailable.headers["x-moyai-image-error"], "no_model")
    assert.equal(calls.length, 11, "never send image requests to chat without capability evidence")
    listOnly = false
    hosted = true
    noImage = true
    const empty = await relay()
    assert.equal(empty.statusCode, 502)
    assert.equal(empty.headers["x-moyai-image-error"], "no_image")
    assert.doesNotMatch(empty.body, /private text/)
    catalogFailure = "timeout"
    const timedOut = await relay()
    assert.equal(timedOut.statusCode, 504)
    assert.equal(timedOut.headers["x-moyai-image-error"], "catalog_timeout")
    catalogFailure = "malformed"
    const malformed = await relay()
    assert.equal(malformed.statusCode, 502)
    assert.equal(malformed.headers["x-moyai-image-error"], "catalog")
    assert.doesNotMatch(malformed.body, /private details/)
    assert.equal(calls.length, 12, "catalog failures never start generation")
    catalogFailure = undefined
    hosted = false
    noImage = false
    listGptImage = true
    assert.equal((await relay(reference)).statusCode, 403, "an explicit generation-only deployment cannot edit")
    listOnly = true
    assert.equal((await relay({ ...reference, image_model: "art" })).statusCode, 403)
    assert.equal((await relay({ ...reference, image_model: "gpt-image-1" })).statusCode, 403)
    assert.equal(calls.length, 12)
    const listEdit = await relay(reference)
    assert.equal(listEdit.statusCode, 200)
    assert.equal(calls.length, 13)
    assert.equal(calls.at(-1)?.path, "/v1/images/edits")
    const listForm = calls.at(-1)!.body
    assert.ok(listForm instanceof FormData)
    assert.equal(listForm.get("model"), gptImage)
    assert.equal(listForm.has("response_format"), false)
    assert.equal(listForm.has("drop_params"), false)
    const original = listForm.get("image")
    assert.ok(original instanceof File)
    assert.equal(Buffer.from(await original.arrayBuffer()).toString("base64"), png)
    refused = true
    const refusedEdit = await relay({ ...reference, image_model: gptImage })
    assert.equal(refusedEdit.statusCode, 403)
    assert.equal(refusedEdit.headers["x-moyai-image-error"], "denied")
    assert.equal(calls.length, 14, "no retry after an upstream refusal")

    refused = false
    const webp = "UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ0f/+ByKi/wEA"
    const pair = { referenceBase64: [webp, png] }
    for (const referenceBase64 of [[], [png, "invalid"], Array(17).fill(png)]) {
      assert.equal((await relay({ referenceBase64 })).statusCode, 400)
    }
    assert.equal(calls.length, 14)
    assert.equal((await relay(pair)).statusCode, 200)
    const multiEdit = calls.at(-1)!
    assert.equal(multiEdit.path, "/v1/images/edits")
    assert.ok(multiEdit.body instanceof FormData)
    assert.equal(multiEdit.body.has("image"), false)
    const files = multiEdit.body.getAll("image[]")
    assert.deepEqual(await Promise.all(files.map(async file => {
      assert.ok(file instanceof File)
      return [file.type, Buffer.from(await file.arrayBuffer()).toString("base64")]
    })), [["image/webp", webp], ["image/png", png]])
    listOnly = false
    hosted = true
    assert.equal((await relay(pair)).statusCode, 200)
    assert.equal(calls.at(-1)?.path, "/v1/responses")
    assert.deepEqual(calls.at(-1)?.body, {
      model: "chat", input: [{ role: "user", content: [
        { type: "input_text", text: "A paper boat" },
        { type: "input_image", image_url: "data:image/webp;base64," + webp },
        { type: "input_image", image_url: "data:image/png;base64," + png },
      ] }], store: false, tools: [{ type: "image_generation" }],
      tool_choice: { type: "image_generation" }, max_tool_calls: 1,
    })
    assert.equal(calls.length, 16)
    wildcardCatalog = true
    hosted = false
    const generated = await relay()
    const generatedModel = (calls.at(-1)?.body as { model?: string } | undefined)?.model
    assert.equal(generated.statusCode, 200, `Expected the deployed image model, got ${generatedModel}`)
    assert.equal(generated.rawPayload.toString("base64"), png)
    assert.equal(generatedModel, concreteImage)
    assert.deepEqual(deploymentLookups.sort(), ["bedrock-wildcard", "concrete-image", "openai-wildcard", slowImage])
    for (const image_model of catalogOnly) {
      const unsupported = await relay({ image_model })
      assert.equal(unsupported.statusCode, 403)
      assert.equal(unsupported.headers["x-moyai-image-error"], "no_model")
    }
    assert.equal(calls.length, 17, "catalog-only models never start generation")
    deniedDeployment = true
    assert.equal((await relay()).statusCode, 200, "a catalog error for one deployment must not hide a usable model")
    assert.equal((calls.at(-1)?.body as { model?: string })?.model, concreteImage)
    const unavailableDeployment = await relay({ image_model: catalogOnly[0] })
    assert.equal(unavailableDeployment.statusCode, 503)
    assert.equal(unavailableDeployment.headers["x-moyai-image-error"], "catalog")
    uncertainEditAlias = true
    direct = true
    editKey = "example/legacy"
    const unavailableEdit = await relay({ ...reference, image_model: "edit" })
    assert.equal(unavailableEdit.statusCode, 503, "do not submit an edit when its GPT Image requirements are uncertain")
    assert.equal(unavailableEdit.headers["x-moyai-image-error"], "catalog")
    assert.equal((await relay(reference)).statusCode, 200, "an uncertain edit alias must not hide a verified fallback")
    const fallbackForm = calls.at(-1)!.body
    assert.ok(fallbackForm instanceof FormData)
    assert.equal(fallbackForm.get("model"), fallbackEdit)
    await login.revokeGrant(cookie)
    assert.equal((await relay()).statusCode, 401)
    assert.equal(calls.length, 19)
    await store.deleteSession(session.id)
    assert.equal(await store.getImage(session.id, name), undefined)
  })

  it("scopes HTTP MCP sessions to a chat run and signs each upstream request", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const proofs = new Set<string>()
    const upstream = "private-session-id"
    const stream = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/revoke`) return new Response()
      assert.equal(url, `${issuer}/mcp`)
      proofs.add(checkProof(init, url, token.access_token).jti)
      const headers = new Headers(init.headers)
      assert.equal(headers.get("x-moyai-team-id"), token.team_id)
      assert.equal(headers.get("x-moyai-run-id"), "chat")
      assert.equal(headers.get("x-mcp-servers"), null)
      assert.equal(headers.get("cookie"), null)
      assert.equal(headers.get("mcp-protocol-version"), "2025-11-25")
      if (init.method === "DELETE") {
        assert.equal(headers.get("mcp-session-id"), upstream)
        assert.equal(init.body, undefined)
        return new Response(null, { status: 204 })
      }
      const body = JSON.parse(String(init.body))
      assert.equal(body.model, undefined)
      if (body.method === "initialize") {
        assert.equal(headers.get("mcp-session-id"), null)
        return new Response(stream, { headers: { "content-type": "text/event-stream", "mcp-session-id": upstream } })
      }
      assert.equal(headers.get("mcp-session-id"), upstream)
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (body.method === "tools/list") return Response.json({ result: { tools: [] } }, { headers: { "mcp-session-id": upstream } })
      assert.deepEqual(body.params, { name: "restricted" })
      return new Response("private denial details", { status: 403 })
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    for (const id of ["chat", "other"]) {
      await store.createRun({
        id, sessionId: session.id, operationKey: id, status: "running", prompt: "hello",
        initiatorUserId: user.id, initiatorSource: "web",
        harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
        traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
      })
    }
    const access = await gateway.runnerAccess(user.id, "chat", "trace", true)
    const other = await gateway.runnerAccess(user.id, "other", "trace", true)
    assert.equal((await gateway.runnerAccess(user.id, "chat", "trace")).gatewayMcpToken, undefined)
    assert.ok(access.gatewayMcpToken)
    assert.ok(other.gatewayMcpToken)
    const url = "/api/internal/gateway/mcp"
    const relay = (method: string, sessionId?: string, key = access.gatewayMcpToken) => app.inject({
      method: method === "DELETE" ? "DELETE" : "POST", url,
      headers: {
        authorization: `Bearer ${key}`, "mcp-protocol-version": "2025-11-25",
        "x-mcp-servers": "other", "x-moyai-team-id": "other", cookie: "untrusted=value",
        ...(sessionId && { "mcp-session-id": sessionId }),
      },
      payload: method === "DELETE" ? undefined : { jsonrpc: "2.0", method, params: { name: "restricted" } },
    })
    assert.equal((await app.inject({ url })).statusCode, 405)
    assert.equal((await relay("initialize", undefined, access.gatewayApiKey)).statusCode, 401)
    const init = await relay("initialize")
    assert.equal(init.body, stream)
    assert.match(String(init.headers["content-type"]), /text\/event-stream/)
    const handle = init.headers["mcp-session-id"]
    assert.ok(typeof handle === "string" && handle !== upstream)
    assert.equal((await relay("tools/list", upstream)).statusCode, 404)
    assert.equal((await relay("tools/list", handle, other.gatewayMcpToken)).statusCode, 404)
    assert.equal((await relay("notifications/initialized", handle)).statusCode, 202)
    const list = await relay("tools/list", handle)
    assert.deepEqual(list.json(), { result: { tools: [] } })
    assert.equal(list.headers["mcp-session-id"], handle)
    const denied = await relay("tools/call", handle)
    assert.equal(denied.statusCode, 403)
    assert.doesNotMatch(denied.body, /private denial/)
    assert.equal((await relay("DELETE")).statusCode, 404)
    assert.equal((await relay("DELETE", handle)).statusCode, 204)
    await store.updateRun("chat", { status: "waiting_approval" })
    assert.equal((await relay("tools/call", handle)).statusCode, 403)
    await store.updateRun("chat", { status: "completed" })
    assert.equal((await relay("tools/list", handle)).statusCode, 403)
    assert.equal((await relay("DELETE", handle)).statusCode, 403)
    await login.revokeGrant(cookie)
    assert.equal((await relay("initialize", undefined, other.gatewayMcpToken)).statusCode, 401)
    assert.equal(proofs.size, 5)
  })

  it("filters bot MCP discovery and rechecks tool calls on the same run after edits", async t => {
    const { app, store, orchestrator, close } = await createServer({ config })
    t.after(close)
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const read = { name: "files-read", inputSchema: { type: "object" } }
    const listed = { id: 1, jsonrpc: "2.0", result: { nextCursor: "next", tools: [read, { ...read, name: "files-write" }] } }
    const scopes: (string | null)[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      assert.equal(url, `${issuer}/mcp`)
      scopes.push(new Headers(init.headers).get("x-mcp-servers"))
      if (scopes.length === 1) return new Response(`: keepalive\n\ndata: ${JSON.stringify(listed)}\n\n`,
        { headers: { "content-type": "text/event-stream" } })
      return Response.json(listed)
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id: userId } = await login.identify(cookie)
    const now = new Date().toISOString()
    const bot = await botStore(store).upsertBot(BotSchema.parse({
      id: "reader", name: "Reader", ownerId: userId, createdAt: now, updatedAt: now,
      mcpAccess: [{ serverId: "files", tools: ["files-read"] }, { serverId: "mail", tools: ["mail-search"] }],
    }))
    const session = await orchestrator.createSession({ userId, botId: bot.id, isBotChat: true })
    const sandboxId = "sandbox"
    await store.updateSession(session.id, { sandboxId })
    const run = await store.createRun({
      id: "read", sessionId: session.id, operationKey: "read", status: "running", prompt: "Read",
      initiatorUserId: userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: now, finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace", true)
    const relay = (method: string, name?: string) => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${access.gatewayMcpToken}`, "x-mcp-servers": "other" },
      payload: { id: 1, jsonrpc: "2.0", method, params: { name } },
    })
    for (const format of ["sse", "json"]) {
      assert.deepEqual((await relay("tools/list")).json().result, { nextCursor: "next", tools: [read] }, format)
    }
    assert.equal((await relay("tools/call", "files-write")).statusCode, 403)
    assert.equal((await relay("resources/read")).statusCode, 403)
    assert.equal((await relay("tools/call", read.name)).statusCode, 200)
    for (const payload of [{ tools: [{ type: "mcp", server_url: "litellm_proxy" }] }, { mcp_servers: [{ name: "files" }] }]) {
      const inline = await app.inject({
        method: "POST", url: "/api/internal/gateway/v1/responses", headers: { authorization: `Bearer ${access.gatewayApiKey}` }, payload,
      })
      assert.equal(inline.statusCode, 403)
    }
    await botStore(store).upsertBot({ ...bot, mcpAccess: [] })
    assert.equal((await relay("tools/call", read.name)).statusCode, 403)
    assert.equal((await relay("tools/list")).statusCode, 403)
    assert.deepEqual(scopes, ["files,mail", "files,mail", "files"])
  })

  it("preserves sign-in errors from the delegated MCP registry", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const login = new GatewayLogin(config, server.store)
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      assert.equal(url, `${issuer}/v1/mcp/server`)
      return new Response(null, { status: 401 })
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const result = await server.app.inject({ url: "/api/integrations/mcps", cookies: { [login.sessionCookie]: cookie } })
    assert.equal(result.statusCode, 401)
  })

  it("resumes relay access before the runner acknowledges a decision and preserves completion", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store, orchestrator } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const endpoint = "https://runner.example.test"
    let rejectDecision = true
    let resumedStatus: number | undefined
    t.mock.method(globalThis, "fetch", async (url: URL | string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/v1/messages`) return Response.json({})
      assert.equal(String(url), `${endpoint}/approvals/write/decide`)
      if (rejectDecision) return new Response(null, { status: 503 })
      // ACP can issue its next request and finish before the decision POST returns.
      resumedStatus = (await relay()).statusCode
      await store.updateRun(run.id, { status: "completed" })
      await store.updateSession(session.id, { status: "idle" })
      return new Response()
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: endpoint, status: "running" })
    const run = await store.createRun({
      id: "run", sessionId: session.id, operationKey: "op", status: "waiting_approval", prompt: "write",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    await store.createApproval({
      id: "write", sessionId: session.id, runId: run.id, toolName: "write", summary: "write", input: {},
      status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString(),
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace")
    const relay = () => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages", payload: {},
      headers: { "x-api-key": access.gatewayApiKey },
    })
    assert.equal((await relay()).statusCode, 200)
    await assert.rejects(orchestrator.decideApproval("write", true, user.id), /503/)
    assert.equal((await store.getApproval("write"))?.status, "pending")
    assert.equal((await store.getSession(session.id))?.status, "waiting_approval")
    assert.equal((await relay()).statusCode, 200)

    rejectDecision = false
    const decisions = await Promise.allSettled([
      orchestrator.decideApproval("write", true, user.id),
      orchestrator.decideApproval("write", true, user.id),
    ])
    assert.equal(decisions.filter((result) => result.status === "fulfilled").length, 1)
    assert.equal(resumedStatus, 200)
    assert.equal((await store.getApproval("write"))?.status, "approved")
    assert.equal((await store.getSession(session.id))?.status, "idle")
    assert.equal((await store.getRun(run.id))?.status, "completed")
    assert.equal((await relay()).statusCode, 403)
  })

  it("keeps relay access for a durable turn that outlives one hour and refuses it past the turn window", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      assert.equal(url, `${issuer}/v1/messages`)
      return Response.json({})
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "run-long", sessionId: session.id, operationKey: "op-long", status: "running", prompt: "long task",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date(now).toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace")
    const relay = (credential = access.gatewayApiKey) => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages", payload: {},
      headers: { authorization: `Bearer ${credential}` },
    })
    // Claude Code can send its credential as x-api-key next to a placeholder bearer token.
    for (const [headers, status] of [
      [{ authorization: "Bearer placeholder", "x-api-key": access.gatewayApiKey }, 200],
      [{ authorization: `Bearer ${access.gatewayApiKey}`, "x-api-key": "placeholder" }, 200],
      [{ authorization: "Bearer placeholder", "x-api-key": "placeholder" }, 401],
    ] as const) {
      assert.equal((await app.inject({ method: "POST", url: "/api/internal/gateway/v1/messages", payload: {}, headers })).statusCode, status)
    }
    assert.equal((await relay()).statusCode, 200)
    // The Temporal turn activity allows 24 hours; the credential minted at admission must last as long.
    now += 90 * 60_000
    assert.equal((await relay()).statusCode, 200)
    now += 22 * 60 * 60_000
    assert.equal((await relay()).statusCode, 200)
    now += 4 * 60 * 60_000
    const outlived = await relay()
    assert.equal(outlived.statusCode, 401)
    assert.match(outlived.json().error, /expired/i)
    const forged = await relay(delegated(login, store).seal("run-mcp", { userId: user.id, revision: "r", runId: run.id, traceparent: "trace", expires: now + 60_000 }))
    assert.equal(forged.statusCode, 401)
    assert.match(forged.json().error, /invalid/i)
  })

  const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
  it("renews relay access when a durable activity reattaches without replacing the runner credential", { skip: !databaseUrl }, async t => {
    const server = await createServer({ config: { ...config, databaseUrl } })
    t.after(() => server.close())
    const { store } = server
    assert.ok(store instanceof PostgresStore)
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    let now = Date.now()
    let imageRequests = 0
    const modelId = "chat"
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvutwAAAABJRU5ErkJggg=="
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) {
        return Response.json({ data: [{ model_name: modelId, model_info: { supported_endpoints: ["/v1/responses"] } }] })
      }
      if (url === `${issuer}/v1/responses`) {
        imageRequests++
        return Response.json({ output: [{ type: "image_generation_call", result: png }] })
      }
      assert.equal(url, `${issuer}/v1/messages`)
      return Response.json({})
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id, modelId })
    await new Accounts(config, store).recordSignIn(user)
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: `${session.id}-run`, sessionId: session.id, operationKey: "op-long", status: "running", prompt: "long task",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date(now).toISOString(), finishedAt: null,
    })
    await store.enqueue({ id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }, user.id, session.teamId)
    const claim = (worker: string) => store.withSession(session.id, tx =>
      tx.claimTurn(run.id, worker, now + RUN_CREDENTIAL_TTL_MS))
    assert.equal((await claim("first-worker"))?.submitted, false)
    const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
    assert.ok(access.gatewayImageToken)
    await store.markSubmitted(run.id, null, false)
    const relay = () => server.app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages", payload: {},
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
    })
    const image = () => server.app.inject({
      method: "POST", url: "/api/internal/gateway/v1/images/generations", payload: { prompt: "A paper boat" },
      headers: { authorization: `Bearer ${access.gatewayImageToken}` },
    })
    now += RUN_CREDENTIAL_TTL_MS
    assert.equal((await relay()).statusCode, 401)
    assert.equal((await image()).statusCode, 401)
    assert.equal((await claim("reattached-worker"))?.submitted, true)
    assert.equal((await relay()).statusCode, 200)
    now += RUN_CREDENTIAL_TTL_MS - 1
    assert.equal((await relay()).statusCode, 200)
    const generated = await image()
    assert.equal(generated.statusCode, 200)
    assert.equal(generated.rawPayload.toString("base64"), png)
    await store.updateRun(run.id, { status: "completed", finishedAt: new Date(now).toISOString() })
    assert.equal((await relay()).statusCode, 403)
    now++
    assert.equal((await relay()).statusCode, 401)
    assert.equal((await image()).statusCode, 401)
    assert.equal(imageRequests, 1)
  })

  it("rejects unauthenticated access, foreign origins, unbound hosted grants and expired run access", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    for (const url of ["/api/me", "/api/models", "/api/sessions", "/api/internal/checkpoints/key"]) {
      assert.equal((await app.inject({ url })).statusCode, 401)
    }
    const url = "/api/auth/litellm/start"
    assert.equal((await app.inject({ method: "POST", url, headers: { origin: issuer } })).statusCode, 403)
    const login = new GatewayLogin(config, store)
    const flow = await login.begin()
    t.mock.method(globalThis, "fetch", async () => Response.json({ ...token, token_type: "Bearer" }))
    await assert.rejects(login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code"), SignInRequired)
    const expired = delegated(login, store).seal("run", { expires: Date.now() - 1 })
    const relay = await app.inject({ method: "POST", url: "/api/internal/gateway/v1/messages", headers: { "x-api-key": expired }, payload: {} })
    assert.equal(relay.statusCode, 401)
  })
})

describe("delegated LiteLLM Skills Hub", () => {
  const root = issuer + "/skill-hub/skills"
  const skill = {
    id: "a", name: "ops-handoff", description: "Team format", visibility: "private",
    version: "1", updated_at: "2026-10-12", download_url: "https://example.invalid/ignored", content_url: "unused",
  }
  const ref = { id: skill.id, name: skill.name, version: skill.version, updatedAt: skill.updated_at }
  const pack = (text: string) => zipSync({ "SKILL.md": strToU8(text), "notes.txt": strToU8("notes") })

  it("browses and previews only through the user's signed requests and does not expose upstream errors", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const login = new GatewayLogin(config, server.store)
    const flow = await login.begin()
    let status = 200
    let zip = pack("Follow the template")
    const paths: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === issuer + "/token") return Response.json(token)
      paths.push(url)
      checkProof(init, url.split("?")[0], token.access_token)
      if (status !== 200) return new Response("upstream detail", { status })
      if (url === root + "/ops-handoff/archive") return new Response(zip)
      if (url === root + "/ops-handoff") return Response.json(skill)
      assert.equal(url, root + "?query=team+%26+ops&offset=2")
      return Response.json({ skills: [{ name: "old plugin" }, skill], next_offset: 4 })
    })
    const session = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id } = await login.identify(session)
    const get = (path: string) => server.app.inject({ url: "/api/skills" + path, cookies: { [login.sessionCookie]: session } })
    const me = await server.app.inject({ url: "/api/me", cookies: { [login.sessionCookie]: session } })
    assert.equal(me.json().skillsEnabled, true)
    assert.equal(me.json().gatewaySignIn, true)
    assert.equal(me.json().skillsHubUrl, issuer + "/ui/skills")
    assert.equal(me.json().gatewayConnected, true)
    assert.equal((await server.app.inject({ url: "/api/skills" })).statusCode, 401)
    const list = await get("?query=team+%26+ops&offset=2")
    assert.deepEqual(list.json(), { skills: [{ ...ref, description: skill.description, visibility: "private", portable: true }], nextOffset: 4 })
    const preview = await get("/ops-handoff")
    assert.equal(preview.headers["cache-control"], "private, no-store")
    const detail = preview.json()
    assert.equal(detail.instructions, "Follow the template")
    assert.deepEqual(detail.files, ["SKILL.md", "notes.txt"])
    assert.deepEqual(paths.slice(1), [root + "/ops-handoff", root + "/ops-handoff/archive", root + "/ops-handoff"])
    const hub = new LiteLLMGateway(config, login).skills
    zip = pack("Replaced")
    const auth = { userId: id, revision: (await login.account(id)).revision }
    await assert.rejects(hub.archive(auth, detail.skill), { statusCode: 409 })
    for (status of [401, 403, 404, 429, 503]) {
      const result = await get("/ops-handoff")
      assert.equal(result.statusCode, status === 401 ? 403 : status === 503 ? 502 : status)
      assert.doesNotMatch(result.body, /upstream detail/)
    }
    const count = paths.length
    const shared = new LiteLLMGateway({ ...config, authMode: "dev" })
    await assert.rejects(shared.skills.list(id, "", 0), { statusCode: 403 })
    assert.equal(paths.length, count)
  })

  it("binds archives to a live run and never lets inference or connector credentials read skills", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const sessions = delegated(login, store)
    const gateway = new LiteLLMGateway(config, sessions)
    const flow = await login.begin()
    let version = "1"
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === issuer + "/token") return Response.json(token)
      if (url === issuer + "/revoke") return new Response()
      if (url === root + "/ops-handoff") return Response.json({ ...skill, version })
      assert.equal(url, root + "/ops-handoff/archive")
      return new Response(pack("Instructions"))
    })
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id: userId } = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "one", sessionId: session.id, operationKey: "one", status: "running", prompt: "hello",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(userId, run.id, "trace", true, undefined, [])
    const key = access.skills!.token
    const relay = (credential: string, path = "/v1/skills") => app.inject({
      method: "POST", url: "/api/internal/gateway" + path, payload: { action: "load", skill: ref },
      headers: { authorization: "Bearer " + credential },
    })
    const download = await relay(key)
    assert.equal(download.statusCode, 200)
    assert.equal(download.headers["content-type"], "application/zip")
    // Usage analytics ranks skills from this. Only the name is kept.
    const loaded = () => store.countToolUse([session.id], new Date(0), "UTC")
    assert.deepEqual((await loaded()).map(({ day, ...row }) => row), [{ sessionId: session.id, kind: "skill_loaded", name: ref.name, count: 1 }])
    for (const other of [access.gatewayApiKey, access.gatewayMcpToken!, sessions.seal("run-skills", { expires: 0 })]) {
      assert.equal((await relay(other)).statusCode, 401)
    }
    for (const path of ["/v1/responses", "/mcp"]) assert.equal((await relay(key, path)).statusCode, 401)
    version = "2"
    assert.equal((await relay(key)).statusCode, 409)
    await login.revokeGrant(cookie)
    assert.equal((await relay(key)).statusCode, 401)
    await store.updateRun(run.id, { status: "completed" })
    assert.equal((await relay(key)).statusCode, 403)
    assert.equal((await loaded())[0].count, 1, "refused loads are not counted")
  })

  it("preserves mentions for replay but only attaches the current web draft to the runner", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const flow = await login.begin()
    const turns: RunnerTurnRequest[] = []
    let lookups = 0
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === issuer + "/token") return Response.json(token)
      if (url === root + "/ops-handoff") { lookups++; return Response.json(skill) }
      assert.equal(url, "https://runner.example/turns")
      const request = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(request)
      return new Response(JSON.stringify({ type: "complete", text: request.skills?.token ?? "done" }) + "\n")
    })
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const { id: userId } = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId })
    await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example" })
    const send = (content: string, mentions?: object[]) => app.inject({
      method: "POST", url: `/api/sessions/${session.id}/messages`, cookies: { [login.sessionCookie]: cookie },
      payload: { content, mentions },
    })
    const mention = { kind: "skill", start: 0, skill: ref }
    assert.equal((await send("plain", [mention])).statusCode, 400)
    assert.equal((await send("/ops-handoff", [mention, mention])).statusCode, 400)
    const stale = { ...mention, skill: { ...ref, version: "0" } }
    assert.equal((await send("/ops-handoff", [stale])).statusCode, 409)
    assert.equal((await send("/ops-handoff /ops-handoff", [stale, { ...mention, start: 13 }])).statusCode, 409)
    const mentions = [mention, { kind: "connector", start: 19, name: "Calendar" }]
    const turn = async (content: string, items?: object[]) => {
      const response = await send(content, items)
      assert.equal(response.statusCode, 202)
      const { run } = response.json()
      for (let i = 0; i < 100 && !(await store.getRun(run.id))?.finishedAt; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal((await store.getRun(run.id))?.status, "completed")
    }
    await turn("/ops-handoff using @Calendar", mentions)
    const before = lookups
    await turn("What about tomorrow?")
    assert.equal(lookups, before)
    assert.deepEqual(turns.map(turn => turn.skills?.selected), [[ref], []])
    assert.match(turns[0].prompt, /selected these LiteLLM connectors.*Calendar/)
    assert.doesNotMatch(turns[1].prompt, /selected these LiteLLM connectors/)
    assert.notEqual(turns[0].skills?.token, turns[1].skills?.token)
    const events = await store.listEvents(session.id)
    assert.deepEqual(events.find(e => e.kind === "user_message")?.payload.mentions, mentions)
    assert.equal(events.filter(e => e.kind === "user_message")[1].payload.mentions, undefined)
    assert.deepEqual(events.filter(e => e.kind === "assistant_message").map(e => e.payload.text), ["[REDACTED]", "[REDACTED]"])
  })

  it("relays safe upstream provider error details instead of discarding the body", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    const upstreamSecret = ["gw", "upstream", "secret"].join("-")
    const bearerCredential = ["eyJ", "opaque", "cred9876"].join(".")
    const jsonApiKey = ["json", "key", "value5432"].join("-")
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/v1/messages`) {
        return new Response(JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: `litellm.BadRequestError: BedrockException - {"message":"data retention mode 'default' is not available for this model","api_key":"${jsonApiKey}"} Authorization: Bearer ${bearerCredential} (${upstreamSecret})`,
          },
        }), { status: 400, headers: { "content-type": "application/json" } })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    const flow = await login.begin()
    const cookie = await login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "sandbox" })
    const run = await store.createRun({
      id: "run-err", sessionId: session.id, operationKey: "op-err", status: "running", prompt: "hi",
      initiatorUserId: session.userId, initiatorSource: "web",
      harnessId: session.harnessId, modelId: "bedrock/us.anthropic.claude-fable-5-2",
      sandboxId: "sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace")
    const res = await app.inject({
      method: "POST",
      url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { model: run.modelId, messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(res.statusCode, 400)
    const body = res.json() as { type?: string; error?: { type?: string; message?: string } }
    assert.equal(body.type, "error")
    assert.equal(body.error?.type, "invalid_request_error")
    assert.match(body.error?.message ?? "", /data retention mode 'default' is not available for this model/)
    assert.match(body.error?.message ?? "", /\[REDACTED\]/)
    assert.ok(!(body.error?.message ?? "").includes(bearerCredential), "Bearer credential must be fully redacted")
    assert.ok(!(body.error?.message ?? "").includes(jsonApiKey), "JSON credential fields must be redacted")
  })
})

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { SsoSettingsView } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { EntraSetup } from "./entra-setup.js"
import type { EntraSave, SsoInput } from "./sso.js"

const tenantId = "11111111-2222-4333-8444-555555555555"
const callbackUrl = "https://moyai.example.test/auth/oidc/callback"
const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: "https://moyai.example.test",
  MOYAI_SESSION_SECRET: "test-session-secret-with-enough-length",
})
const live = new AbortController().signal
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`

function microsoft({ tokenExchange = false, token = {} as object, saveFails = false, failing = "", settling = 0, onCall = (_path: string) => {} } = {}) {
  const calls: { method: string; path: string; body?: Record<string, any>; auth?: string | null }[] = []
  const saved: SsoInput[] = []
  const setups: EntraSave[] = []
  let apps = 0
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith("/devicecode")) return Response.json({
      device_code: "device-secret", user_code: "ABCD1234", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 5,
    })
    if (url.endsWith("/token")) {
      assert.equal((init!.body as URLSearchParams).get("device_code"), "device-secret")
      return "error" in token ? Response.json(token, { status: 400 })
        : Response.json({ access_token: "graph-token", id_token: jwt({ tid: tenantId }) })
    }
    const path = url.replace("https://graph.microsoft.com/v1.0", "")
    const method = init!.method!
    const body = init!.body ? JSON.parse(String(init!.body)) : undefined
    calls.push({ method, path, body, auth: new Headers(init!.headers).get("authorization") })
    onCall(path)
    if (failing && path.endsWith(failing)) return Response.json({ error: { code: "Authorization_RequestDenied" } }, { status: 403 })
    if (method === "DELETE" || method === "PATCH") return new Response(null, { status: 204 })
    if (path === "/applications") { apps++; return Response.json({ id: `object-${apps}`, appId: `client-${apps}` }, { status: 201 }) }
    if (path === "/servicePrincipals") {
      if (settling-- > 0) return Response.json({ error: { code: "Request_BadRequest" } }, { status: 400 })
      return Response.json({ id: `principal-of-${body.appId}`, appId: body.appId }, { status: 201 })
    }
    if (path.endsWith("/addPassword")) return Response.json({ secretText: "client-secret", endDateTime: "2028-12-22T00:00:00Z" })
    if (path === "/oauth2PermissionGrants") return Response.json({ id: "grant" }, { status: 201 })
    return Response.json({ id: "graph-principal" })
  }
  const sso = {
    callbackUrl,
    async view() { return { updatedAt: "revision-1" } as SsoSettingsView },
    async save(input: SsoInput, setup?: EntraSave) {
      if (saveFails) throw new Error("save failed")
      saved.push(input)
      setups.push(setup!)
      return { configured: true } as SsoSettingsView
    },
  }
  return { setup: new EntraSetup(config, sso, async () => tokenExchange, fetcher, 0), calls, saved, setups }
}

describe("Entra setup", () => {
  it("creates the app after approval and saves the connection", async () => {
    const { setup, calls, saved, setups } = microsoft({ settling: 2 })
    const start = await setup.start("ada")
    assert.equal(start.userCode, "ABCD1234")
    assert.doesNotMatch(JSON.stringify(start), /device-secret/)
    const result = await setup.finish("ada", start.attempt, live)
    assert.equal(result.status, "connected")
    assert.doesNotMatch(JSON.stringify(result), /client-secret|graph-token/)
    const app = calls.find(call => call.path === "/applications")!.body!
    assert.deepEqual(app.web.redirectUris, [callbackUrl])
    assert.equal(app.signInAudience, "AzureADMyOrg")
    assert.equal(app.groupMembershipClaims, "ApplicationGroup")
    assert.equal(calls.filter(call => call.path === "/servicePrincipals").length, 3, "retries while the new app replicates")
    assert.ok(calls.filter(call => call.path === "/servicePrincipals").every(call => call.body!.appRoleAssignmentRequired))
    assert.ok(calls.every(call => call.auth === "Bearer graph-token"))
    assert.deepEqual(saved, [{
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`, clientId: "client-1", clientSecret: "client-secret",
      scopes: "openid profile email offline_access", teamClaim: "groups",
    }])
    assert.equal(setups[0].revision, "revision-1")
    assert.match(setups[0].details.assignUrl, /principal-of-client-1\/appId\/client-1$/)
    assert.equal(setups[0].details.secretExpiresAt, "2028-12-22T00:00:00Z")
  })

  it("adds a LiteLLM API app when people call LiteLLM as themselves", async () => {
    const { setup, calls, saved, setups } = microsoft({ tokenExchange: true })
    await setup.finish("ada", (await setup.start("ada")).attempt, live)
    assert.match(setups[0].details.api!.environment, /JWT_AUDIENCE=client-1$/)
    assert.equal(saved[0].clientId, "client-2")
    assert.match(saved[0].scopes!, / api:\/\/client-1\/access_as_user$/)
    const [apiApp, app] = calls.filter(call => call.path === "/applications").map(call => call.body!)
    assert.equal(apiApp.api.requestedAccessTokenVersion, 2)
    assert.equal(app.requiredResourceAccess[1].resourceAccess[0].id, apiApp.api.oauth2PermissionScopes[0].id)
    assert.deepEqual(calls.filter(call => call.path === "/oauth2PermissionGrants").map(call => [call.body!.clientId, call.body!.resourceId, call.body!.scope]), [
      ["principal-of-client-2", "graph-principal", "openid profile email offline_access"],
      ["principal-of-client-2", "principal-of-client-1", "access_as_user"],
    ])
  })

  it("waits for approval and explains why it stopped", async () => {
    for (const error of ["authorization_pending", "slow_down"]) {
      const { setup, calls } = microsoft({ token: { error } })
      assert.deepEqual(await setup.finish("ada", (await setup.start("ada")).attempt, live), { status: "pending" })
      assert.equal(calls.length, 0)
    }
    for (const [error, message] of [["authorization_declined", /declined/], ["expired_token", /expired/], ["invalid_grant", /by hand/]] as const) {
      const { setup } = microsoft({ token: { error } })
      await assert.rejects(setup.finish("ada", (await setup.start("ada")).attempt, live), message)
    }
  })

  it("only accepts an attempt from the admin who started it", async () => {
    const { setup, calls } = microsoft()
    const { attempt } = await setup.start("ada")
    await assert.rejects(setup.finish("grace", attempt, live), /expired/)
    await assert.rejects(setup.finish("ada", "forged", live), /expired/)
    assert.equal(calls.length, 0)
  })

  it("removes the apps it created when a later step fails", async () => {
    for (const options of [{ failing: "/addPassword" }, { saveFails: true }]) {
      const { setup, calls, saved } = microsoft({ tokenExchange: true, ...options })
      await assert.rejects(setup.finish("ada", (await setup.start("ada")).attempt, live), /Cloud Application Administrator/)
      assert.deepEqual(calls.filter(call => call.method === "DELETE").map(call => call.path), ["/applications/object-2", "/applications/object-1"])
      assert.equal(saved.length, 0)
    }
  })

  it("stops and cleans up when the admin leaves", async () => {
    const abort = new AbortController()
    const { setup, calls, saved } = microsoft({ onCall: path => { if (path === "/servicePrincipals") abort.abort() } })
    await assert.rejects(setup.finish("ada", (await setup.start("ada")).attempt, abort.signal), /cancelled/)
    assert.deepEqual(calls.filter(call => call.method === "DELETE").map(call => call.path), ["/applications/object-1"])
    assert.equal(saved.length, 0)
  })
})

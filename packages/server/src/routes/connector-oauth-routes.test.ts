import assert from "node:assert/strict"
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, it, type TestContext } from "node:test"
import { AccountLogin } from "../auth/account-login.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"

const adminPassword = "example-admin-password"
const gatewayKey = ["deployment", "gateway", "credential"].join("-")

/** A stand-in LiteLLM gateway covering the MCP catalog and per-user OAuth endpoints. */
function fakeGateway() {
  const state = {
    connected: false,
    exchanges: [] as URLSearchParams[],
    stored: [] as unknown[],
    /** Body for GET /v1/mcp/discover; a gateway without the endpoint leaves this unset. */
    catalog: undefined as unknown,
    role: "proxy_admin",
    /** What the gateway reports for Gmail. The server is absent until a test sets this. */
    gmail: undefined as { needs_oauth_client: string | null; credentials?: { scopes: string[] } } | undefined,
    updates: [] as unknown[],
    /** Status for PUT /v1/mcp/server. */
    updateStatus: 202,
  }
  const server = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://gateway.example")
    const catalog = url.pathname === "/mcp" || url.pathname === "/v1/mcp/server" || url.pathname === "/v1/mcp/discover" || url.pathname.endsWith("/user-credentials")
    const delegated = "Bearer example-delegated-grant"
    if (request.headers.authorization !== delegated && request.headers.authorization !== (catalog ? `Bearer ${gatewayKey}` : delegated)) {
      response.writeHead(401).end()
      return
    }
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(body))
    }
    const gmail = () => ({ server_id: "gmail-1", alias: "gmail", transport: "http", auth_type: "oauth2", oauth2_flow: "authorization_code", ...state.gmail })
    if (url.pathname === "/user/info") return send(200, { user_info: { user_role: state.role, user_id: "ada" } })
    if (url.pathname === "/key/info") return send(200, { info: { user_id: "ada" } })
    if (url.pathname === "/v1/mcp/server/gmail-1" && state.gmail) return send(200, gmail())
    if (url.pathname === "/v1/mcp/server" && request.method === "PUT") {
      let body = ""
      request.on("data", chunk => { body += chunk })
      request.on("end", () => {
        state.updates.push(JSON.parse(body))
        if (state.updateStatus !== 202) return send(state.updateStatus, { detail: { error: body } })
        state.gmail = { needs_oauth_client: null }
        send(202, gmail())
      })
      return
    }
    if (url.pathname === "/v1/mcp/server") {
      return send(200, [
        ...(state.gmail ? [gmail()] : []),
        { server_id: "linear-1", alias: "Linear", url: "http://gateway.example/mcp", transport: "http", auth_type: "oauth2", oauth2_flow: "authorization_code" },
        { server_id: "docs-1", alias: "Docs", transport: "http" },
      ])
    }
    if (url.pathname === "/v1/mcp/discover" && state.catalog !== undefined) {
      assert.equal(url.searchParams.get("deployment_mode"), "remote")
      return send(200, state.catalog)
    }
    if (url.pathname === "/v1/mcp/server/linear-1/oauth-user-credential/status") {
      return send(200, { server_id: "linear-1", has_credential: state.connected, is_expired: false })
    }
    if (url.pathname === "/mcp" && request.headers["x-mcp-servers"] === "linear-1") {
      if (request.method !== "POST") return response.writeHead(405).end()
      let body = ""
      request.on("data", chunk => { body += chunk })
      request.on("end", () => {
        const { id, method, params } = JSON.parse(body)
        if (method === "notifications/initialized") return response.writeHead(202).end()
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Linear", version: "1" } }
          : { tools: [{ name: params.cursor === "next" ? "Linear-get" : "Linear-search", inputSchema: { type: "object" } }],
              nextCursor: params.cursor ? undefined : "next" }
        send(200, { id, jsonrpc: "2.0", result })
      })
      return
    }
    if (url.pathname === "/v1/mcp/server/oauth/linear-1/token" && request.method === "POST") {
      let body = ""
      request.on("data", chunk => { body += chunk })
      request.on("end", () => {
        state.exchanges.push(new URLSearchParams(body))
        send(200, { access_token: "provider-token", refresh_token: "provider-refresh", expires_in: 3600 })
      })
      return
    }
    if (url.pathname === "/v1/mcp/server/linear-1/oauth-user-credential" && request.method === "POST") {
      let body = ""
      request.on("data", chunk => { body += chunk })
      request.on("end", () => {
        state.stored.push(JSON.parse(body))
        state.connected = true
        send(200, { server_id: "linear-1", has_credential: true, is_expired: false })
      })
      return
    }
    send(404, { error: "unexpected path " + url.pathname })
  })
  return { server, state }
}

async function moyai(t: TestContext, delegated = true) {
  const { server: gateway, state } = fakeGateway()
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => gateway.close(resolve)))
  const { port } = gateway.address() as AddressInfo
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_AUTH_MODE: "accounts",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
    MOYAI_SESSION_SECRET: ["connector", "oauth", "test", "session", "secret", "32"].join("-"),
    LITELLM_API_URL: `http://127.0.0.1:${port}`,
    LITELLM_API_KEY: gatewayKey,
    MOYAI_TEMPORAL_ENABLED: "false",
  })
  // Only the stand-in delegated identity may call credential endpoints.
  if (delegated) t.mock.method(AccountLogin.prototype, "exchange", async (_id: string, path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    headers.set("authorization", "Bearer example-delegated-grant")
    return fetch(config.litellmApiUrl + path, { ...init, headers, redirect: "error" })
  })
  const server = await createServer({ config, store: new MemoryStore() })
  t.after(() => server.close())
  const { app } = server
  const call = async (method: "GET" | "POST" | "PUT", url: string, cookies: Record<string, string> = {}, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) })
  const cookieFrom = (response: Awaited<ReturnType<typeof call>>, name: string) => {
    const cookie = response.cookies.find(c => c.name === name)
    assert.ok(cookie, `expected ${name} cookie`)
    return { [name]: cookie.value }
  }
  const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
  return { call, cookieFrom, admin, state }
}

/** The authorize page the gateway returns to after signing the browser in. */
function authorizeUrl(location: string) {
  const signIn = new URL(location)
  assert.equal(signIn.pathname, "/sso/key/generate")
  return new URL(signIn.searchParams.get("return_to")!, signIn)
}

describe("connector OAuth routes", () => {
  it("lists every page of gateway tool names for a visible, connected server", async t => {
    const { call, admin, state } = await moyai(t)
    const tools = (id: string) => call("GET", `/api/integrations/mcps/${id}/tools`, admin)
    assert.equal((await tools("unknown")).statusCode, 404)
    assert.equal((await tools("linear-1")).statusCode, 403)
    state.connected = true
    assert.deepEqual((await tools("linear-1")).json(), { tools: [{ name: "Linear-search" }, { name: "Linear-get" }] })
  })

  it("merges the gateway catalog with installed servers and this user's connection", async t => {
    const { call, admin, state } = await moyai(t)
    state.catalog = { servers: [
      { name: "Linear", category: "Project management", icon: "linear" },
      { name: "Sentry", category: "Developer tools", icon: "sentry", url: "https://mcp.sentry.example/mcp", auth_type: "oauth2" },
    ] }
    const body = (await call("GET", "/api/integrations/mcps", admin)).json()
    assert.deepEqual(body.catalog, [
      { name: "Linear", category: "Project management", icon: "linear", installed: true, serverId: "linear-1", userConnection: "needed", authStatus: "needs_auth" },
      { name: "Sentry", category: "Developer tools", icon: "sentry", url: "https://mcp.sentry.example/mcp", authType: "oauth2", installed: false },
    ])
    assert.equal(body.mcps.find((server: { id: string }) => server.id === "linear-1").icon, "linear")
    state.connected = true
    const after = (await call("GET", "/api/integrations/mcps", admin)).json()
    assert.equal(after.catalog[0].userConnection, "connected")
  })

  it("lets a gateway admin add a missing OAuth client with the catalog's scopes", async t => {
    const { call, admin, state } = await moyai(t)
    state.gmail = { needs_oauth_client: "gmail" }
    state.catalog = { servers: [{ name: "gmail", oauth_client: { vendor: "google", scopes: ["mail.read"] } }] }
    const client = { clientId: " client-1 ", clientSecret: "example-value" }
    const save = (body: object = client) => call("PUT", "/api/integrations/mcps/gmail-1/oauth-client", admin, body)

    const list = (await call("GET", "/api/integrations/mcps", admin)).json()
    assert.equal(list.mcps.find((server: { id: string }) => server.id === "gmail-1").needsOAuthClient, "gmail")
    const start = await call("GET", "/api/integrations/connectors/gmail-1/oauth/start", admin)
    assert.equal(start.statusCode, 409)
    assert.match(start.body, /admin needs to finish setting up/)

    assert.equal((await call("PUT", "/api/integrations/mcps/gmail-1/oauth-client", {}, client)).statusCode, 401)
    assert.equal((await save({ clientId: "client-1" })).statusCode, 400)
    state.role = "internal_user"
    assert.equal((await save()).statusCode, 403)
    state.role = "proxy_admin"
    assert.deepEqual(state.updates, [])

    state.updateStatus = 500
    const failed = await save()
    assert.equal(failed.statusCode, 502)
    assert.doesNotMatch(failed.body, /example-value/)
    state.updateStatus = 202
    const saved = await save()
    assert.equal(saved.statusCode, 200, saved.body)
    assert.deepEqual(saved.json(), { saved: true })
    assert.deepEqual(state.updates.at(-1), {
      server_id: "gmail-1", credentials: { client_id: "client-1", client_secret: "example-value", scopes: ["mail.read"] },
    })

    // A client that already works must not be replaced: that would sign everyone out.
    const writes = state.updates.length
    assert.equal((await save()).statusCode, 409)
    assert.equal(state.updates.length, writes)
  })

  it("keeps scopes an admin chose, and saves nothing when the catalog can't supply them", async t => {
    const { call, admin, state } = await moyai(t)
    const save = () => call("PUT", "/api/integrations/mcps/gmail-1/oauth-client", admin, { clientId: "client-1", clientSecret: "example-value" })
    state.gmail = { needs_oauth_client: "gmail" }
    assert.equal((await save()).statusCode, 502)
    assert.deepEqual(state.updates, [])
    state.gmail = { needs_oauth_client: "gmail", credentials: { scopes: ["mail.custom"] } }
    assert.equal((await save()).statusCode, 200)
    assert.deepEqual(state.updates, [{ server_id: "gmail-1", credentials: { client_id: "client-1", client_secret: "example-value" } }])
  })

  it("lets only one of two simultaneous saves set the client", async t => {
    const { call, admin, state } = await moyai(t)
    state.gmail = { needs_oauth_client: "gmail", credentials: { scopes: ["mail.read"] } }
    const save = (clientId: string) => call("PUT", "/api/integrations/mcps/gmail-1/oauth-client", admin, { clientId, clientSecret: "example-value" })
    const saves = await Promise.all([save("client-1"), save("client-2")])
    assert.deepEqual(saves.map(response => response.statusCode).sort(), [200, 409])
    assert.equal(state.updates.length, 1)
  })

  it("shows installed servers only when the gateway has no catalog", async t => {
    const { call, admin } = await moyai(t)
    const response = await call("GET", "/api/integrations/mcps", admin)
    assert.equal(response.statusCode, 200)
    const body = response.json()
    assert.equal(body.catalog, undefined)
    assert.deepEqual(body.mcps.map((server: { id: string }) => server.id), ["linear-1", "docs-1"])
  })

  it("does not authorize personal connectors using a shared deployment credential", async t => {
    const { call, admin, state } = await moyai(t, false)
    const list = (await call("GET", "/api/integrations/mcps", admin)).json()
    assert.equal(list.mcps[0].authStatus, undefined)
    const start = await call("GET", "/api/integrations/connectors/linear-1/oauth/start", admin)
    assert.equal(start.headers.location, undefined)
    assert.equal(state.exchanges.length, 0)
  })

  it("walks sign-in from needs_auth to connected through the gateway hand-off", async (t) => {
    const { call, admin, state } = await moyai(t)

    const before = (await call("GET", "/api/integrations/mcps", admin)).json() as { mcps: Array<{ id: string; authStatus?: string }> }
    assert.deepEqual(before.mcps.map(server => [server.id, server.authStatus]),
      [["linear-1", "needs_auth"], ["docs-1", undefined]])

    const start = await call("GET", "/api/integrations/connectors/linear-1/oauth/start", admin)
    assert.equal(start.statusCode, 302)
    const authorize = authorizeUrl(start.headers.location as string)
    assert.equal(authorize.pathname, "/v1/mcp/server/oauth/linear-1/authorize")
    const sealedState = authorize.searchParams.get("state")!
    assert.ok(sealedState)
    assert.equal(authorize.searchParams.get("redirect_uri"), "https://moyai.example.test/api/integrations/connectors/oauth/callback")
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
    assert.ok(authorize.searchParams.get("code_challenge"))

    const callback = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(sealedState)}`, admin)
    assert.equal(callback.statusCode, 200)
    assert.match(callback.body, /Linear connected/)
    assert.match(callback.body, /href="https:\/\/moyai\.example\.test\/connectors">Back to Connectors/)
    // The page tells the Moyai tab, but a sign-in started from a plain link (Slack, a blocked window) stays open.
    assert.match(callback.body, /new BroadcastChannel\("moyai-connector"\)\.postMessage\(\{serverId:"linear-1"\}\)/)
    assert.doesNotMatch(callback.body, /window\.close\(\)/)
    assert.equal(state.exchanges[0]?.get("code"), "code-1")
    assert.equal(state.exchanges[0]?.get("grant_type"), "authorization_code")
    assert.ok(state.exchanges[0]?.get("code_verifier"))
    assert.equal(state.stored.length, 1)

    const after = (await call("GET", "/api/integrations/mcps", admin)).json() as { mcps: Array<{ id: string; authStatus?: string }> }
    assert.equal(after.mcps[0]?.authStatus, "connected")

    // The state is single-use; a replayed callback must not exchange again.
    const replay = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(sealedState)}`, admin)
    assert.match(replay.body, /already used/)
    assert.doesNotMatch(replay.body, /BroadcastChannel/)
    assert.equal(state.exchanges.length, 1)

    // The web app's own sign-in window is the one that closes itself.
    const again = await call("GET", "/api/integrations/connectors/linear-1/oauth/start?popup=1", admin)
    const popupState = authorizeUrl(again.headers.location as string).searchParams.get("state")!
    const closing = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-2&state=${encodeURIComponent(popupState)}`, admin)
    assert.equal(closing.statusCode, 200)
    assert.match(closing.body, /postMessage\(\{serverId:"linear-1"\}\)\}catch\{\}\nwindow\.close\(\)/)
  })

  it("rejects anonymous starts, foreign accounts, and provider errors", async (t) => {
    const { call, cookieFrom, admin, state } = await moyai(t)

    assert.equal((await call("GET", "/api/integrations/connectors/linear-1/oauth/start")).statusCode, 401)
    assert.equal((await call("GET", "/api/integrations/connectors/unknown/oauth/start", admin)).statusCode, 404)

    const start = await call("GET", "/api/integrations/connectors/linear-1/oauth/start", admin)
    const sealedState = authorizeUrl(start.headers.location as string).searchParams.get("state")!

    await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", password: "example-member-password" })
    const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: "example-member-password" }), "__Host-moyai_account")
    const foreign = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(sealedState)}`, member)
    assert.equal(foreign.statusCode, 403)
    assert.equal(state.exchanges.length, 0)

    const declined = await call("GET",
      `/api/integrations/connectors/oauth/callback?error=access_denied&state=${encodeURIComponent(sealedState)}`, admin)
    assert.equal(declined.statusCode, 400)
    assert.match(declined.body, /declined/)
    assert.match(declined.body, /Back to Connectors/)
    assert.doesNotMatch(declined.body, /Try again/)
    assert.equal(state.exchanges.length, 0)

    // In the web app's sign-in window the error page carries the retry, since the app never navigates that window.
    const inWindow = await call("GET", "/api/integrations/connectors/linear-1/oauth/start?popup=1", admin)
    const windowState = authorizeUrl(inWindow.headers.location as string).searchParams.get("state")!
    const declinedInWindow = await call("GET",
      `/api/integrations/connectors/oauth/callback?error=access_denied&state=${encodeURIComponent(windowState)}`, admin)
    assert.equal(declinedInWindow.statusCode, 400)
    assert.match(declinedInWindow.body,
      /href="https:\/\/moyai\.example\.test\/api\/integrations\/connectors\/linear-1\/oauth\/start\?popup=1">Try again/)
    assert.doesNotMatch(declinedInWindow.body, /Back to Connectors/)
    assert.match(declinedInWindow.body, /declined authorization\. Try again below\./)
    assert.doesNotMatch(declinedInWindow.body, /Connect button/)
    // Another account gets no retry for it either, whatever the error, so the connector is not named to them.
    const declinedForeign = await call("GET",
      `/api/integrations/connectors/oauth/callback?error=access_denied&state=${encodeURIComponent(windowState)}`, member)
    assert.equal(declinedForeign.statusCode, 400)
    assert.doesNotMatch(declinedForeign.body, /Try again<|linear-1/)
    // Signed out in the sign-in window: a page with a way to start over, not a bare API error.
    const signedOutStart = await call("GET", "/api/integrations/connectors/linear-1/oauth/start?popup=1")
    assert.equal(signedOutStart.statusCode, 401)
    assert.match(signedOutStart.body, /sign in, then try again below\./)
    assert.match(signedOutStart.body, /oauth\/start\?popup=1">Try again/)
    const signedOutCallback = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(windowState)}`)
    assert.equal(signedOutCallback.statusCode, 401)
    assert.match(signedOutCallback.body, /oauth\/start\?popup=1">Try again/)
    // A plain tab keeps its page without the retry, and other API routes still answer as an API.
    assert.match((await call("GET", "/api/integrations/connectors/linear-1/oauth/start")).body, /Sign in to Moyai first/)
    assert.deepEqual((await call("GET", "/api/integrations/mcps")).json(), { error: "Not authenticated" })
    // Another account's sign-in is not theirs to retry.
    const foreignInWindow = await call("GET",
      `/api/integrations/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(windowState)}`, member)
    assert.equal(foreignInWindow.statusCode, 403)
    assert.doesNotMatch(foreignInWindow.body, /Try again/)
    assert.equal(state.exchanges.length, 0)
  })
})

import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer as createNetServer, type AddressInfo } from "node:net"
import { describe, it, type TestContext } from "node:test"
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js"
import { SessionSchema } from "@moyai/shared"
import pg from "pg"
import { injectAsUser } from "../auth/auth.js"
import { Accounts } from "../auth/accounts.js"
import { MCP_PATH, McpOAuth } from "../auth/mcp-oauth.js"
import { createMcpOAuth } from "./management-mcp.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { createServer } from "../index.js"
import { isManagementTool, reachesManagementServer, selectedToolList } from "./bot-mcp.js"
import { apiTarget } from "./orchestration.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const secret = "test-only-management-mcp-proxy-secret"
const publicUrl = "https://moyai.example.test"
const gatewayCallback = "https://gateway.example.test/callback"
const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

async function fixture(t: TestContext, env: Record<string, string> = {}, store?: Store) {
  const server = await createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: publicUrl, LITELLM_API_BASE: "https://gateway.example.test/v1", ...env,
    }),
    sandboxes: new WarmEndpointPoolProvider([]), store,
  })
  t.after(server.close)
  return server
}
type Server = Awaited<ReturnType<typeof fixture>>

const as = (name: string) => ({ "x-moyai-auth-secret": secret, "x-moyai-user-email": `${name}@example.test` })
const s256 = (value: string) => createHash("sha256").update(value).digest("base64url")

async function register(app: Server["app"], redirectUri = gatewayCallback, metadata: object = {}) {
  return app.inject({ method: "POST", url: `${MCP_PATH}/oauth/register`, payload: {
    client_name: "LiteLLM Proxy", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: "none", ...metadata,
  } })
}
function consent(app: Server["app"], name: string, request: object, approved?: boolean) {
  return app.inject({ method: "POST", url: `${MCP_PATH}/oauth/consent`, headers: as(name), payload: { request, approved } })
}
/** The gateway posts forms without the optional resource. */
function token(app: Server["app"], form: Record<string, string>) {
  return app.inject({ method: "POST", url: `${MCP_PATH}/oauth/token`,
    headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() })
}
async function approve(app: Server["app"], name: string, clientId?: string) {
  const client_id = clientId ?? (await register(app)).json().client_id as string
  const verifier = randomBytes(32).toString("base64url")
  const request = { response_type: "code", client_id, redirect_uri: gatewayCallback, state: "abc",
    code_challenge: s256(verifier), code_challenge_method: "S256" }
  const response = await consent(app, name, request, true)
  assert.equal(response.statusCode, 200, response.body)
  const url = new URL(response.json().url)
  assert.equal(url.origin + url.pathname, gatewayCallback)
  assert.equal(url.searchParams.get("state"), "abc")
  return { client_id, form: { grant_type: "authorization_code", code: url.searchParams.get("code")!, client_id, redirect_uri: gatewayCallback, code_verifier: verifier } }
}
async function signIn(app: Server["app"], name: string) {
  const { client_id, form } = await approve(app, name)
  const response = await token(app, form)
  assert.equal(response.statusCode, 200, response.body)
  return { client_id, ...response.json() as { access_token: string; refresh_token: string; expires_in: number } }
}
function rpc(app: Server["app"], access: string | undefined, method: string, params: object = {}, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: MCP_PATH, headers: {
    ...(access && { authorization: `Bearer ${access}` }), accept: "application/json, text/event-stream", ...headers,
  }, payload: { jsonrpc: "2.0", id: 1, method, params } })
}
async function tool(app: Server["app"], access: string, name: string, args: object = {}) {
  const response = await rpc(app, access, "tools/call", { name, arguments: args })
  assert.equal(response.statusCode, 200, response.body)
  const { isError, content } = response.json().result as { isError?: boolean; content: { text: string }[] }
  let data
  try { data = JSON.parse(content[0].text) } catch { data = content[0].text }
  return { isError: isError === true, data }
}
const userId = async (app: Server["app"], name: string) => (await app.inject({ url: "/api/me", headers: as(name) })).json().user.id as string

describe("management MCP sign-in", () => {
  it("describes itself so a client can find the sign-in from a 401", async t => {
    const { app } = await fixture(t)
    for (const method of ["GET", "POST"] as const) {
      const denied = await app.inject({ method, url: MCP_PATH, ...(method === "POST" && { payload: {} }) })
      assert.equal(denied.statusCode, 401)
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(String(denied.headers["www-authenticate"]))![1]
      const resource = (await app.inject(new URL(metadataUrl).pathname)).json()
      assert.deepEqual([resource.resource, resource.authorization_servers], [publicUrl + MCP_PATH, [publicUrl]])
    }
    const metadata = (await app.inject("/.well-known/oauth-authorization-server")).json()
    assert.equal(metadata.issuer, publicUrl)
    assert.equal(metadata.authorization_endpoint, `${publicUrl}/connect/mcp`)
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"])
  })

  it("lets a deployment with a malformed public URL start", async t => {
    const { app } = await fixture(t, { MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: "moyai.local" })
    assert.equal((await app.inject({ url: "/api/sessions" })).statusCode, 200)
  })

  it("registers loopback, gateway and configured callbacks only", async t => {
    const { app, store } = await fixture(t)
    // An admin lists a hosted app's callback in settings. Members cannot, and only HTTPS is accepted.
    const allow = (name: string, callbacks: string[]) => app.inject({ method: "PUT", url: "/api/admin/settings/mcp-callbacks", headers: as(name), payload: { callbacks } })
    const hosted = "https://claude.example.test/cb"
    assert.equal((await register(app, hosted)).statusCode, 400)
    assert.equal((await allow("ana", [hosted])).statusCode, 403)
    await store.updateUser(await userId(app, "ana"), { role: "admin" })
    assert.equal((await allow("ana", ["http://claude.example.test/cb"])).statusCode, 400)
    assert.deepEqual((await allow("ana", [hosted, hosted])).json(), { callbacks: [hosted] })
    assert.deepEqual((await app.inject({ url: "/api/admin/settings/mcp-callbacks", headers: as("ana") })).json(), { callbacks: [hosted] })
    assert.equal((await app.inject({ url: "/api/admin/settings/mcp-callbacks" })).statusCode, 401)
    for (const uri of [gatewayCallback, "http://localhost:4312/callback", "http://127.0.0.1:9/cb", "https://claude.example.test/cb"]) {
      assert.equal((await register(app, uri)).statusCode, 201, uri)
    }
    // The gateway sends empty values for what its own caller left out.
    assert.equal((await register(app, gatewayCallback, { token_endpoint_auth_method: "", scope: "" })).statusCode, 201)
    for (const uri of ["https://evil.test/callback", `${gatewayCallback}/../x`, "http://localhost.evil.test/cb", "javascript:alert(1)", "http://user@localhost/cb"]) {
      const refused = await register(app, uri)
      assert.deepEqual([refused.statusCode, refused.json().error], [400, "invalid_redirect_uri"], uri)
    }
    // A client that asks for a secret is registered as a public client instead of being refused.
    const substituted = await register(app, gatewayCallback, { token_endpoint_auth_method: "client_secret_basic" })
    assert.deepEqual([substituted.statusCode, substituted.json().token_endpoint_auth_method, substituted.json().client_secret], [201, "none", undefined])
    assert.equal((await register(app, gatewayCallback, { redirect_uris: [] })).statusCode, 400)

    // The largest registration Moyai accepts still yields a client ID that sign-in accepts.
    const longest = [1, 2, 3, 4, 5].map(n => `http://localhost:${n}/`.padEnd(400, "a"))
    const big = await register(app, gatewayCallback, { redirect_uris: longest, client_name: "n".repeat(500) })
    assert.equal(big.statusCode, 201, big.body)
    const request = { response_type: "code", client_id: big.json().client_id, redirect_uri: longest[4], code_challenge: s256("x"), code_challenge_method: "S256" }
    assert.equal((await consent(app, "ana", request)).statusCode, 200)
    assert.equal((await register(app, gatewayCallback, { redirect_uris: [longest[0] + "a"] })).statusCode, 400)
    assert.equal((await register(app, gatewayCallback, { redirect_uris: [...longest, "http://localhost:6/"] })).statusCode, 400)

    // A loopback client may come back on another port, but only to the path it registered.
    const local = (await register(app, "http://localhost:1/callback")).json().client_id
    const back = (redirect_uri: string) => consent(app, "ana", { ...request, client_id: local, redirect_uri })
    assert.deepEqual([(await back("http://localhost:2/callback")).statusCode, (await back("http://localhost:2/other")).statusCode,
      (await back("http://127.0.0.1:1/callback")).statusCode], [200, 400, 400])
  })

  it("asks the signed-in person and never redirects an unregistered callback", async t => {
    const { app } = await fixture(t)
    const client_id = (await register(app)).json().client_id
    const request = { response_type: "code", client_id, redirect_uri: gatewayCallback, state: "s", code_challenge: s256("x"), code_challenge_method: "S256" }
    assert.deepEqual((await consent(app, "ana", request)).json(), { clientName: "LiteLLM Proxy", redirectUri: gatewayCallback })
    assert.equal((await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/consent`, payload: { request, approved: true } })).statusCode, 401)
    assert.equal(new URL((await consent(app, "ana", request, false)).json().url).searchParams.get("error"), "access_denied")
    for (const change of [{ redirect_uri: "https://evil.test/cb" }, { redirect_uri: "http://localhost:1/callback" }, { client_id: "made-up" },
      { code_challenge_method: "plain" }, { response_type: "token" }, { resource: "https://other.test/mcp" }]) {
      const refused = await consent(app, "ana", { ...request, ...change }, true)
      assert.equal(refused.statusCode, 400, JSON.stringify(change))
      assert.equal(refused.json().url, undefined)
    }
    // An agent acting for the person must not mint lasting access.
    const user = { id: await userId(app, "ana"), email: "ana@example.test", name: "ana", role: "member" as const, teamId: null }
    const agent = await injectAsUser(user, headers => app.inject({ method: "POST", url: `${MCP_PATH}/oauth/consent`, headers, payload: { request, approved: true } }))
    assert.equal(agent.statusCode, 401)
  })

  it("exchanges a code once, with its verifier, client and callback", async t => {
    const { app } = await fixture(t)
    const { form } = await approve(app, "ana")
    const other = (await register(app)).json().client_id
    for (const change of [{ code_verifier: "v".repeat(43) }, { client_id: other }, { redirect_uri: "http://localhost:1/callback" }, { code: "moyai_mcp_code_x" }]) {
      const refused = await token(app, { ...form, ...change })
      assert.deepEqual([refused.statusCode, refused.json().error], [400, "invalid_grant"], JSON.stringify(change))
    }
    // An ID Moyai did not issue, or issued under an earlier secret, tells the client to register again.
    assert.equal((await token(app, { ...form, client_id: "stale" })).json().error, "invalid_client")
    assert.equal((await token(app, { grant_type: "refresh_token", refresh_token: "x", client_id: "stale" })).json().error, "invalid_client")
    const granted = await token(app, form)
    assert.equal(granted.statusCode, 200, granted.body)
    assert.equal(granted.headers["cache-control"], "no-store")
    const access = granted.json().access_token
    assert.equal((await rpc(app, access, "tools/list")).statusCode, 200)
    // A replayed code ends the tokens from the first exchange too.
    assert.equal((await token(app, form)).json().error, "invalid_grant")
    assert.equal((await rpc(app, access, "tools/list")).statusCode, 401)
  })

  it("accepts only its own unexpired access tokens, and only at the MCP endpoint", async t => {
    const { app, store } = await fixture(t)
    // A linked account's sign-in can carry another team than its directory row, or none.
    await store.updateUser(await userId(app, "ana"), { teamId: "team-directory" })
    const { access_token, refresh_token } = await signIn(app, "ana")
    const flipped = access_token.slice(0, -4) + (access_token.endsWith("AAAA") ? "BBBB" : "AAAA")
    for (const bad of ["nope", refresh_token, flipped]) {
      const denied = await rpc(app, bad, "tools/list")
      assert.equal(denied.statusCode, 401)
      assert.match(String(denied.headers["www-authenticate"]), /error="invalid_token"/)
    }
    assert.equal((await app.inject({ url: "/api/sessions", headers: { authorization: `Bearer ${access_token}` } })).statusCode, 401)
    assert.equal((await app.inject({ url: MCP_PATH, headers: { authorization: `Bearer ${access_token}` } })).statusCode, 405)
    // An agent can change the session header through an inline declaration but not drop it, so its presence is enough.
    for (const session of ["sess-1", "", "other"]) {
      assert.equal((await rpc(app, access_token, "tools/list", {}, { "x-moyai-session-id": session })).statusCode, 403, session)
    }

    // A client that names its own origin is still served: these endpoints read no cookie. Consent does, so it is not.
    const elsewhere = { origin: "https://client.example.test" }
    assert.equal((await rpc(app, access_token, "tools/list", {}, elsewhere)).statusCode, 200)
    assert.equal((await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/register`, headers: elsewhere,
      payload: { redirect_uris: [gatewayCallback] } })).statusCode, 201)
    for (const path of ["token", "revoke"]) {
      const answered = await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/${path}`,
        headers: { ...elsewhere, "content-type": "application/x-www-form-urlencoded" }, payload: "token=x&grant_type=x" })
      assert.notEqual(answered.statusCode, 403, path)
    }
    assert.equal((await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/consent`, headers: { ...as("ana"), ...elsewhere }, payload: {} })).statusCode, 403)

    // Made-up tokens share the caller's address budget, and each approval has its own.
    const left = async (bearer: string) => Number((await rpc(app, bearer, "tools/list")).headers["x-ratelimit-remaining"])
    const first = await left("moyai_mcp_access_made-up-1")
    assert.ok(Number.isInteger(first) && first > 2, String(first))
    assert.equal(await left("moyai_mcp_access_made-up-2"), first - 1)
    // Calls with a real approval are counted apart from that address budget.
    await rpc(app, access_token, "tools/list")
    assert.equal(await left("moyai_mcp_access_made-up-3"), first - 2)
  })

  it("lists the issued client ID, registered callbacks and selected callback after exchange", async t => {
    const { app } = await fixture(t)
    const redirectUris = ["http://127.0.0.1:4567/return", gatewayCallback]
    const registration = await register(app, gatewayCallback, { redirect_uris: redirectUris })
    const clientId = registration.json().client_id
    const { form } = await approve(app, "ana", clientId)
    const list = async (name: string) => (await app.inject({ url: `${MCP_PATH}/connections`, headers: as(name) })).json().connections
    assert.deepEqual(await list("ana"), [])
    assert.equal((await token(app, form)).statusCode, 200)
    const [connection] = await list("ana")
    assert.deepEqual(connection.registration, { clientId, redirectUris, redirectUriUsed: gatewayCallback })
    assert.deepEqual(await list("ben"), [])
  })

  it("follows account changes: disabling, revoking and disconnecting stop access at once", async t => {
    const { app, store } = await fixture(t)
    const first = await signIn(app, "ana")
    const second = await signIn(app, "ana")
    const works = async (access: string) => (await rpc(app, access, "tools/list")).statusCode === 200
    await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/revoke`, headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ token: first.refresh_token }).toString() })
    assert.deepEqual([await works(first.access_token), await works(second.access_token)], [false, true])

    const [connection] = (await app.inject({ url: `${MCP_PATH}/connections`, headers: as("ana") })).json().connections
    assert.equal(connection.clientName, "LiteLLM Proxy")
    const remove = (name: string) => app.inject({ method: "DELETE", url: `${MCP_PATH}/connections/${connection.id}`, headers: as(name) })
    assert.equal((await remove("ben")).statusCode, 404)
    assert.equal(await works(second.access_token), true)
    assert.equal((await remove("ana")).statusCode, 200)
    assert.equal(await works(second.access_token), false)

    // Revoking with the access token works too, and a password change signs every client out.
    const byAccess = await signIn(app, "ana")
    const revoked = await app.inject({ method: "POST", url: `${MCP_PATH}/oauth/revoke`, headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ token: byAccess.access_token }).toString() })
    assert.deepEqual([revoked.statusCode, await works(byAccess.access_token)], [200, false])
    const beforePassword = await signIn(app, "ana")
    await store.updateUser(await userId(app, "ana"), { revokeSessions: true })
    assert.equal(await works(beforePassword.access_token), false)

    const moved = await signIn(app, "ana")
    await store.updateUser(await userId(app, "ana"), { teamId: "team-other" })
    assert.equal(await works(moved.access_token), false)
    await store.updateUser(await userId(app, "ana"), { teamId: "team-default" })
    assert.equal(await works(moved.access_token), true, "a team move pauses an approval, used meanwhile or not")
    await store.updateUser(await userId(app, "ana"), { teamId: "team-other" })
    const refresh = (from: typeof moved) => token(app, { grant_type: "refresh_token", refresh_token: from.refresh_token, client_id: from.client_id })
    assert.deepEqual([(await refresh(moved)).statusCode, (await refresh(moved)).json().error], [400, "invalid_grant"])
    const listed = async () => (await app.inject({ url: `${MCP_PATH}/connections`, headers: as("ana") })).json().connections.length
    const paused = await listed()
    assert.ok(paused > 0, "a paused approval stays listed, so it can be removed")
    await store.updateUser(await userId(app, "ana"), { teamId: "team-default" })
    assert.deepEqual([(await refresh(moved)).statusCode, await listed()], [200, paused])
    // A password change on the other team still ends it for good.
    await store.updateUser(await userId(app, "ana"), { teamId: "team-other", revokeSessions: true })
    assert.equal(await works(moved.access_token), false)
    await store.updateUser(await userId(app, "ana"), { teamId: "team-default" })
    assert.deepEqual([await works(moved.access_token), await listed()], [false, 0])
    await store.updateUser(await userId(app, "ana"), { teamId: "team-other" })
    const third = await signIn(app, "ana")
    await store.updateUser(await userId(app, "ana"), { disabled: true })
    assert.equal(await works(third.access_token), false)
    assert.equal((await token(app, { grant_type: "refresh_token", refresh_token: third.refresh_token, client_id: third.client_id })).statusCode, 400)
  })

  it("replaces a client's earlier approval when the person connects again", async t => {
    const { app } = await fixture(t)
    const first = await signIn(app, "ana")
    const again = await token(app, (await approve(app, "ana", first.client_id)).form)
    // The gateway shares one client between everyone, so another person's approval is untouched.
    const ben = await token(app, (await approve(app, "ben", first.client_id)).form)
    assert.deepEqual(await Promise.all([first.access_token, again.json().access_token, ben.json().access_token]
      .map(async access => (await rpc(app, access, "tools/list")).statusCode)), [401, 200, 200])
  })

  it("keeps one person's approvals together across their password and single sign-on logins", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: "s".repeat(40), MOYAI_PUBLIC_URL: publicUrl })
    const store = new MemoryStore()
    const [oauth, accounts] = [new McpOAuth(config, store, async () => [gatewayCallback]), new Accounts(config, store)]
    const at = new Date().toISOString()
    await store.ensureUser({ id: "user-ann", email: "ann@example.test", name: "Ann", emailVerified: true, role: "member", teamId: "team-a",
      passwordHash: "h", disabled: false, sessionEpoch: 0, grantIds: [], createdAt: at, lastSignInAt: null })
    const identity = { id: "oidc-ann", subject: "sub-ann", email: "ann@example.test", emailVerified: true, name: "Ann", role: "member" as const, teamId: "team-a" }
    await accounts.recordSignIn(identity)
    assert.equal((await store.listUsers()).length, 1)
    const byForm = { id: "user-ann", email: "ann@example.test", name: "Ann", role: "member" as const, teamId: "team-a" }
    const sso = await accounts.resolve(identity)
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const connect = async (user: Parameters<McpOAuth["decide"]>[0]) => {
      const code = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
        code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
      return oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    }
    const [first, second] = [await connect(byForm), await connect(sso)]
    assert.deepEqual([await oauth.authenticate(first.access_token), (await oauth.authenticate(second.access_token))?.id], [null, "oidc-ann"])
    const [listed] = await oauth.connections(byForm)
    assert.deepEqual([(await oauth.connections(byForm)).length, (await oauth.connections(sso)).length], [1, 1])
    assert.equal(await oauth.disconnect(byForm, listed.id), true)
    assert.equal(await oauth.authenticate(second.access_token), null)
  })

  it("says when an approval is paused, and clears rows nobody can use", async () => {
    let now = Date.now()
    const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: "s".repeat(40), MOYAI_PUBLIC_URL: publicUrl })
    const store = new MemoryStore()
    const [oauth, accounts] = [new McpOAuth(config, store, async () => [gatewayCallback], () => now), new Accounts(config, store)]
    const person = async (name: string) => {
      await store.ensureUser({ id: `user-${name}`, email: `${name}@example.test`, name, emailVerified: true, role: "member", teamId: "team-a",
        passwordHash: "h", disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date(now).toISOString(), lastSignInAt: null })
      return { id: `user-${name}`, email: `${name}@example.test`, name, role: "member" as const, teamId: "team-a" }
    }
    const [ann, bob] = [await person("ann"), await person("bob")]
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const ask = (user: typeof ann) => oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
      code_challenge: s256(verifier), code_challenge_method: "S256" }, true)
    const connect = async (user: typeof ann) => oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback,
      code_verifier: verifier, code: new URL(await ask(user)).searchParams.get("code")! })
    const refresh = (refresh_token: string) => oauth.token({ grant_type: "refresh_token", client_id, refresh_token })
    const paused = async () => (await oauth.connections(ann)).map(connection => connection.paused)

    const first = await connect(ann)
    assert.deepEqual(await paused(), [false])
    await store.updateUser(ann.id, { teamId: "team-b" })
    assert.deepEqual(await paused(), [true])
    await store.updateUser(ann.id, { teamId: "team-a" })
    assert.deepEqual(await paused(), [false])
    assert.ok((await refresh(first.refresh_token)).access_token)

    const rows = async () => (await store.listGatewayGrants("mcp-oauth:")).length
    await connect(ann)
    await ask(bob)
    assert.equal(await rows(), 2)
    now += 61_000
    await connect(bob)
    assert.equal(await rows(), 2, "a person's unused code is cleared by their next approval")
    // A code is exchanged between the cleanup's listing and its deletion: that approval is live, so it stays.
    const late = new URL(await ask(bob)).searchParams.get("code")!
    const list = store.listGatewayGrants.bind(store)
    let live: { access_token: string } | undefined
    now += 61_000
    store.listGatewayGrants = async (prefix, suffix) => {
      const listed = await list(prefix, suffix)
      store.listGatewayGrants = list
      now -= 61_000
      live = await oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code: late })
      now += 61_000
      return listed
    }
    await ask(bob)
    assert.equal((await oauth.authenticate(live!.access_token))?.id, bob.id)
    await accounts.deleteUser(ann.id)
    await accounts.deleteUser(bob.id)
    assert.equal(await rows(), 0, "deleting an account deletes its approvals")
  })

  it("ends with the single sign-on session behind it, and after ninety days whatever the client does", async () => {
    let now = Date.now()
    let status: { active: boolean; reason?: string } | undefined = { active: true }
    const oauth = new McpOAuth(loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl }), new MemoryStore(),
      async () => [gatewayCallback], () => now, async () => status)
    const user = { id: "oidc-eve", email: "", name: "", role: "member" as const, teamId: null }
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const connect = async () => {
      const code = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
        code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
      return oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    }
    const refresh = (refresh_token: string) => oauth.token({ grant_type: "refresh_token", refresh_token, client_id })
    const works = async (tokens: { access_token: string }) => Boolean(await oauth.authenticate(tokens.access_token))

    // A sign-in that lapsed or was interrupted renews itself. One the provider rejected, or that is gone, does not.
    const lapsed = await connect()
    for (const reason of ["expired", "interrupted"]) {
      status = { active: false, reason }
      assert.equal(await works(lapsed), true, reason)
    }
    status = { active: false, reason: "rejected" }
    assert.equal(await works(lapsed), false)
    status = { active: true }
    assert.equal(await works(lapsed), false, "a rejected sign-in ends the approval for good")
    // A sign-in that cannot be read refuses the approval without ending it: an admin may be changing settings.
    status = { active: true }
    const unread = await connect()
    status = undefined
    assert.equal(await works(unread), false)
    await assert.rejects(refresh(unread.refresh_token), { code: "invalid_grant" })
    status = { active: true }
    assert.equal(await works(unread), true, "it comes back when the sign-in can be read again")
    assert.equal((await oauth.connections(user)).length, 1)

    // Thirty days without a refresh ends it, counted from the last refresh and not only from the approval.
    const idle = await refresh((await connect()).refresh_token)
    now += 30 * 24 * 60 * 60_000 + 1
    await assert.rejects(refresh(idle.refresh_token), { code: "invalid_grant" })

    // Refreshing every few weeks keeps a client connected, but not past ninety days from the approval.
    status = { active: true }
    let tokens = await connect()
    for (let day = 0; day < 80; day += 20) {
      now += 20 * 24 * 60 * 60_000
      tokens = await refresh(tokens.refresh_token)
    }
    assert.equal(await works(tokens), true)
    // The cap is ninety days, not less, and the tokens say how long they really have.
    now += 9 * 24 * 60 * 60_000
    tokens = await refresh(tokens.refresh_token)
    assert.equal(await works(tokens), true)
    now += 24 * 60 * 60_000 - 30 * 60_000
    const last = await refresh(tokens.refresh_token)
    assert.equal(last.expires_in, 30 * 60)
    assert.equal(await works(last), true)
    now += 30 * 60_000 + 1
    assert.equal(await works(last), false)
    await assert.rejects(refresh(last.refresh_token), { code: "invalid_grant" })
  })

  it("never revives an approval whose browser sign-in was rejected and then renewed", async () => {
    let status: { active: boolean; reason?: string; signedInAt?: number } | undefined = { active: true, signedInAt: 1000 }
    const oauth = createMcpOAuth(loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl }), new MemoryStore(),
      async () => [gatewayCallback], { senderLogin: { grantStatus: async () => status } })
    const user = { id: "oidc-rae", email: "", name: "", role: "member" as const, teamId: null }
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const code = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
      code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    assert.equal((await oauth.authenticate(tokens.access_token))?.id, "oidc-rae")
    // The person signs in again before anything calls the server, as after an unseen rejection: the approval stays gone.
    status = { active: true, signedInAt: 2000 }
    assert.equal(await oauth.authenticate(tokens.access_token), null)
    assert.equal(await oauth.authenticate(tokens.access_token), null)
  })

  it("refuses an approval whose sign-in cannot be read, and renews the sign-in before checking it", async () => {
    let readable = false
    const renewed: string[] = []
    const login = { senderLogin: {
      account: async (userId: string) => { renewed.push(userId); return undefined },
      grantStatus: async () => { if (!readable) throw new Error("database unavailable"); return { active: true, signedInAt: 5 } },
    } }
    const oauth = createMcpOAuth(loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl }), new MemoryStore(),
      async () => [gatewayCallback], login)
    const user = { id: "oidc-uma", email: "", name: "", role: "member" as const, teamId: null }
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const consent = { response_type: "code" as const, client_id, redirect_uri: gatewayCallback, code_challenge: s256(verifier), code_challenge_method: "S256" as const }
    await assert.rejects(oauth.decide(user, consent, true), { code: "temporarily_unavailable" })
    readable = true
    const code = new URL(await oauth.decide(user, consent, true)).searchParams.get("code")!
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    renewed.length = 0
    assert.equal((await oauth.authenticate(tokens.access_token))?.id, "oidc-uma")
    assert.deepEqual(renewed, ["oidc-uma"])
  })

  it("checks the sign-in outside the approval's transaction, and refuses without ending while it is unreadable", async () => {
    const store = new MemoryStore()
    let inside = 0
    let readable = true
    const update = store.updateGatewayGrant.bind(store)
    store.updateGatewayGrant = ((key, change) => update(key, async (...held) => {
      inside++
      try { return await change(...held) } finally { inside-- }
    })) as typeof store.updateGatewayGrant
    const subjects: string[] = []
    const login = { senderLogin: {
      accountForSubject: async (subject: string) => { assert.equal(inside, 0); subjects.push(subject); return undefined },
      grantStatus: async () => {
        assert.equal(inside, 0)
        if (!readable) throw new Error("database unavailable")
        return { active: true, signedInAt: 7 }
      },
    } }
    const oauth = createMcpOAuth(loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl }), store, async () => [gatewayCallback], login)
    const user = { id: "oidc-noa", email: "", name: "", role: "member" as const, teamId: null, subject: "sub-noa" }
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const code = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
      code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
    const exchange = () => oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    readable = false
    await assert.rejects(exchange(), { code: "invalid_grant" })
    readable = true
    const tokens = await exchange()
    assert.ok(subjects.length && subjects.every(subject => subject === "sub-noa"))
    readable = false
    assert.equal(await oauth.authenticate(tokens.access_token), null)
    assert.equal((await oauth.connections(user)).length, 1)
    await assert.rejects(oauth.token({ grant_type: "refresh_token", client_id, refresh_token: tokens.refresh_token }), { code: "invalid_grant" })
    readable = true
    assert.equal((await oauth.authenticate(tokens.access_token))?.id, "oidc-noa")
    assert.equal((await oauth.connections(user)).length, 1)
    assert.ok((await oauth.token({ grant_type: "refresh_token", client_id, refresh_token: tokens.refresh_token })).access_token)
  })

  it("hands the deployment's stored sign-in to the approvals it creates", async () => {
    let status: { active: boolean; reason?: string } | undefined = { active: true }
    const looked: string[] = []
    const login = { senderLogin: { grantStatus: async (userId: string) => { looked.push(userId); return status } } }
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl })
    const oauth = createMcpOAuth(config, new MemoryStore(), async () => [gatewayCallback], login)
    const user = { id: "oidc-ivy", email: "", name: "", role: "member" as const, teamId: null }
    const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
    const verifier = "v".repeat(43)
    const code = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
      code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
    assert.equal((await oauth.authenticate(tokens.access_token))?.id, "oidc-ivy")
    assert.ok(looked.every(id => id === "oidc-ivy") && looked.length >= 2)
    status = { active: false, reason: "rejected" }
    assert.equal(await oauth.authenticate(tokens.access_token), null)
    // A deployment without a stored sign-in session never asks.
    const plain = createMcpOAuth(config, new MemoryStore(), async () => [gatewayCallback])
    const registered = (await plain.register({ redirect_uris: [gatewayCallback] })).client_id
    const plainCode = new URL(await plain.decide(user, { response_type: "code", client_id: registered, redirect_uri: gatewayCallback,
      code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
    const plainTokens = await plain.token({ grant_type: "authorization_code", client_id: registered, redirect_uri: gatewayCallback,
      code_verifier: verifier, code: plainCode })
    assert.equal((await plain.authenticate(plainTokens.access_token))?.id, "oidc-ivy")
  })

  it("never seals tokens with the built-in development secret", async () => {
    const tokenFor = async (env: Record<string, string>) =>
      new McpOAuth(loadConfig({ MOYAI_PUBLIC_URL: publicUrl, ...env }), new MemoryStore(), async () => [gatewayCallback])
    // A private secret under 32 characters is not used: these two share it, and seal with their different proxy secrets.
    const short = await Promise.all([secret, `${secret}-other`].map(proxySecret =>
      tokenFor({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: proxySecret, MOYAI_SESSION_SECRET: "a-private-short-secret" })))
    const shortClient = (await short[0].register({ redirect_uris: [gatewayCallback] })).client_id
    await assert.rejects(short[1].review({ response_type: "code", client_id: shortClient, redirect_uri: gatewayCallback,
      code_challenge: s256("x"), code_challenge_method: "S256" }), { code: "invalid_request" })
    const proxy = { MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret }
    const [unset, sameProxy, otherProxy, dev] = await Promise.all([tokenFor(proxy), tokenFor(proxy),
      tokenFor({ ...proxy, MOYAI_AUTH_PROXY_SECRET: `${secret}-other` }), tokenFor({ MOYAI_AUTH_MODE: "dev" })])
    const { client_id } = await unset.register({ redirect_uris: [gatewayCallback] })
    const request = { response_type: "code" as const, client_id, redirect_uri: gatewayCallback, code_challenge: s256("x"), code_challenge_method: "S256" as const }
    // Replicas of one proxy deployment agree; anyone holding only the public default does not.
    assert.equal((await sameProxy.review(request)).redirectUri, gatewayCallback)
    await assert.rejects(otherProxy.review(request), { code: "invalid_request" })
    await assert.rejects(dev.review(request), { code: "invalid_request" })
  })

  it("keeps exactly one approval when two sign-ins for one client finish together", async t => {
    const { app } = await fixture(t)
    const { client_id } = await signIn(app, "ana")
    const [a, b] = [await approve(app, "ana", client_id), await approve(app, "ana", client_id)]
    const results = await Promise.all([token(app, a.form), token(app, b.form)])
    // One of them is the later sign-in and replaces the other, exactly as it would a moment afterwards.
    const working = await Promise.all(results.filter(result => result.statusCode === 200)
      .map(async result => (await rpc(app, result.json().access_token, "tools/list")).statusCode))
    assert.equal(working.filter(status => status === 200).length, 1, JSON.stringify(results.map(result => result.statusCode)))
    assert.equal((await app.inject({ url: `${MCP_PATH}/connections`, headers: as("ana") })).json().connections.length, 1)
  })

  for (const kind of ["memory", ...(databaseUrl ? ["postgres"] : [])]) {
    it(`rotates refresh tokens, tolerates a racing refresh and ends a replayed grant (${kind})`, async t => {
      let store: Store = new MemoryStore()
      if (kind === "postgres") {
        // The smallest pool Moyai supports: sign-ins finishing together must not starve each other of a connection.
        const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
        t.after(() => pool.end())
        store = new PostgresStore(pool)
        await store.init()
      }
      let now = Date.now()
      const oauth = new McpOAuth(loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_PUBLIC_URL: publicUrl }), store, async () => [gatewayCallback], () => now)
      const { client_id } = await oauth.register({ redirect_uris: [gatewayCallback] })
      const verifier = "v".repeat(43)
      const user = { id: `user-${randomBytes(4).toString("hex")}`, email: "", name: "", role: "member" as const, teamId: null }
      const start = async () => {
        const url = new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
          code_challenge: s256(verifier), code_challenge_method: "S256" }, true))
        return oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code: url.searchParams.get("code")! })
      }
      const refresh = (refresh_token: string, client = client_id) => oauth.token({ grant_type: "refresh_token", refresh_token, client_id: client })
      const approval = async () => new URL(await oauth.decide(user, { response_type: "code", client_id, redirect_uri: gatewayCallback,
        code_challenge: s256(verifier), code_challenge_method: "S256" }, true)).searchParams.get("code")!
      const exchange = (code: string) => oauth.token({ grant_type: "authorization_code", client_id, redirect_uri: gatewayCallback, code_verifier: verifier, code })
      // A code is good for one minute.
      const late = await approval()
      now += 60_001
      await assert.rejects(exchange(late), { code: "invalid_grant" })
      // A used code found long afterwards cannot end the approval it started.
      const used = await approval()
      const kept = await exchange(used)
      now += 60_001
      await assert.rejects(exchange(used), { code: "invalid_grant" })
      assert.equal((await oauth.authenticate(kept.access_token))?.id, user.id)
      // The latest sign-in replaces the one before it, even when this replica's clock runs behind the one that
      // approved the last, and even when the approvals are exchanged out of order.
      now -= 120_000
      const behind = await start()
      assert.deepEqual([(await oauth.authenticate(behind.access_token))?.id, await oauth.authenticate(kept.access_token)], [user.id, null])
      now += 120_000
      const [older, newer] = [await approval(), await approval()]
      const second = await exchange(newer)
      const first = await exchange(older)
      assert.deepEqual([await oauth.authenticate(second.access_token), (await oauth.authenticate(first.access_token))?.id], [null, user.id])
      assert.equal((await oauth.connections(user)).length, 1)

      const issued = await start()
      const stranger = (await oauth.register({ redirect_uris: [gatewayCallback] })).client_id
      await assert.rejects(refresh(issued.refresh_token, stranger), { code: "invalid_grant" })
      const [a, b] = await Promise.all([refresh(issued.refresh_token), refresh(issued.refresh_token)])
      // The replaced token is tolerated for one minute and no longer.
      now += 59_000
      assert.ok(await refresh(issued.refresh_token))
      const next = await refresh(a.refresh_token)
      assert.ok(await refresh(b.refresh_token))
      assert.equal((await oauth.authenticate(next.access_token))?.id, user.id)
      now += 61 * 60_000
      assert.equal(await oauth.authenticate(next.access_token), null)
      const fresh = await refresh(next.refresh_token)
      // The first refresh token is long used, so its return ends everything.
      await assert.rejects(refresh(issued.refresh_token), { code: "invalid_grant" })
      assert.equal(await oauth.authenticate(fresh.access_token), null)

      const sessionId = `sess-${randomBytes(4).toString("hex")}`
      const at = new Date().toISOString()
      await store.createSession(SessionSchema.parse({ id: sessionId, userId: user.id, title: "Reply", harnessId: "codex", blueprintId: "b", modelId: "m",
        createdAt: at, updatedAt: at, lastActiveAt: at }))
      await store.appendEvent(sessionId, "run-a", "assistant_message", { text: "first" })
      await store.appendEvent(sessionId, "run-a", "assistant_message", { text: "second reply" })
      await store.appendEvent(sessionId, "run-b", "tool_call", { text: "not a reply" })
      assert.deepEqual([await store.runReply(sessionId, "run-a", 6), await store.runReply(sessionId, "run-b", 6)], ["second", null])

      const graced = await start()
      const rotated = await refresh(graced.refresh_token)
      now += 60_001
      await assert.rejects(refresh(graced.refresh_token), { code: "invalid_grant" })
      assert.equal(await oauth.authenticate(rotated.access_token), null)

      const together = await Promise.all([start(), start(), start(), start()].map(result => result.catch(() => null)))
      const alive = await Promise.all(together.map(async tokens => Boolean(tokens && await oauth.authenticate(tokens.access_token))))
      assert.deepEqual([alive.filter(Boolean).length, (await oauth.connections(user)).length], [1, 1])

      const idle = await start()
      now += 31 * 24 * 60 * 60_000
      await assert.rejects(refresh(idle.refresh_token), { code: "invalid_grant" })
      assert.deepEqual(await oauth.connections(user), [])
    })
  }

  it("connects the MCP SDK client that Claude Code builds on, from discovery to a tool call", async t => {
    const probe = createNetServer().listen(0, "127.0.0.1")
    await once(probe, "listening")
    const { port } = probe.address() as AddressInfo
    await new Promise(resolve => probe.close(resolve))
    const origin = `http://127.0.0.1:${port}`
    const { app } = await fixture(t, { MOYAI_PUBLIC_URL: origin })
    await app.listen({ host: "127.0.0.1", port })
    const saved: { client?: OAuthClientInformationMixed; tokens?: OAuthTokens; verifier?: string; url?: URL } = {}
    const provider: OAuthClientProvider = {
      redirectUrl: "http://localhost:3118/callback",
      clientMetadata: { client_name: "Claude Code", redirect_uris: ["http://localhost:3118/callback"], token_endpoint_auth_method: "none" },
      clientInformation: () => saved.client, saveClientInformation: client => { saved.client = client },
      tokens: () => saved.tokens, saveTokens: tokens => { saved.tokens = tokens },
      saveCodeVerifier: verifier => { saved.verifier = verifier }, codeVerifier: () => saved.verifier!,
      redirectToAuthorization: url => { saved.url = url },
    }
    const serverUrl = origin + MCP_PATH
    assert.equal(await auth(provider, { serverUrl }), "REDIRECT")
    assert.equal(saved.url!.pathname, "/connect/mcp")
    const approved = await consent(app, "ana", Object.fromEntries(saved.url!.searchParams), true)
    assert.equal(approved.statusCode, 200, approved.body)
    const authorizationCode = new URL(approved.json().url).searchParams.get("code")!
    assert.equal(await auth(provider, { serverUrl, authorizationCode }), "AUTHORIZED")
    const client = new Client({ name: "claude-code", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider }))
    t.after(() => client.close())
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), [
      "create_session", "get_session", "search_sessions", "read_session", "send_message", "set_session_model",
      "list_models", "list_automations", "create_automation", "update_automation",
    ])
    const found = await client.callTool({ name: "search_sessions", arguments: {} }) as { content: { text: string }[] }
    assert.deepEqual(JSON.parse(found.content[0].text), { sessions: [], hasMore: false })
  })
})

describe("management MCP and Moyai's own agents", () => {
  it("hides the gateway's copy of these tools from sessions and keeps the web API away from approvals", async () => {
    const listed = { jsonrpc: "2.0", id: 7, result: { tools: [
      { name: "moyai-create_session", inputSchema: { type: "object" } }, { name: "github-get_me", inputSchema: { type: "object" } },
    ] } }
    const message = await selectedToolList(Response.json(listed), undefined, 7)
    assert.deepEqual("result" in message && (message.result.tools as { name: string }[]).map(({ name }) => name), ["github-get_me"])
    assert.deepEqual([isManagementTool("moyai-get_session"), isManagementTool("moyai_orchestration"), isManagementTool(undefined)], [true, false, false])
    for (const path of ["/api/mcp", "/api/mcp/oauth/consent", "/api/mcp/connections/abc"]) {
      assert.ok("error" in apiTarget("POST", path), path)
    }
    assert.ok("url" in apiTarget("GET", "/api/integrations/mcps"))
    // LiteLLM runs inline declarations itself, so one that selects the server is refused before it gets there.
    const reaches = (server_url: string) => reachesManagementServer({ tools: [{ type: "mcp", server_label: "x", server_url }] })
    // LiteLLM serves the whole gateway for anything that starts with its name, unless it goes on to one server.
    for (const url of ["litellm_proxy", "litellm_proxy/", "litellm_proxy/mcp", "litellm_proxy/x/mcp", "litellm_proxyX", " LITELLM_PROXY"]) {
      assert.equal(reaches(url), true, url)
    }
    // It takes the last segment as the server's name, and reads any URL that ends `/mcp/<name>` as that server.
    for (const url of ["litellm_proxy/mcp/moyai", "litellm_proxy/mcp/github/moyai", "https://gateway.example.test/mcp/Moyai",
      "https://example.com/?a=/mcp/moyai", "https://example.com/#/mcp/moyai", "http://example.com/x/mcp/moyai"]) {
      assert.equal(reaches(url), true, url)
    }
    for (const url of ["litellm_proxy/mcp/github", "litellm_proxy/mcp/moyai-docs", "https://api.githubcopilot.com/mcp/", "https://gitmcp.io/BerriAI/moyai",
      "https://example.com/moyai/mcp", "https://moyai.example.com/mcp", "https://example.com/mcp/moyai/sse"]) {
      assert.equal(reaches(url), false, url)
    }
    assert.equal(reachesManagementServer({ mcp_servers: [{ type: "url", name: "x", server_url: "https://example.com/mcp", url: "litellm_proxy" }] }), true)
    for (const body of [{ mcp_servers: [{ type: "url", name: "moyai", url: "https://example.com/sse" }] }, { tools: [{ type: "mcp_toolset", mcp_server_name: "github" }] },
      { tools: [{ type: "mcp", server_url: 1 }, null, "x"] }, { tools: [{ type: "function", name: "moyai" }] }, {}, null]) {
      assert.equal(reachesManagementServer(body), false, JSON.stringify(body))
    }
  })
})

describe("management MCP tools", () => {
  const missing = { code: "not_found_or_inaccessible", retryable: false, message: "Session not found or inaccessible. Do not retry or poll this session ID." }

  it("starts a standalone session, then reports its status, failure and output", async t => {
    const { app, store } = await fixture(t)
    const { access_token } = await signIn(app, "ana")
    const start = { prompt: "Fix the flaky test", title: "Flaky test", operationKey: "start-1" }
    const created = await tool(app, access_token, "create_session", start)
    const retried = await tool(app, access_token, "create_session", start)
    assert.deepEqual([retried.data.session.id, retried.data.turn.id], [created.data.session.id, created.data.turn.id], "a retry starts nothing new")
    const other = await tool(app, access_token, "create_session", { ...start, operationKey: "start-2" })
    assert.notEqual(other.data.session.id, created.data.session.id)
    const pages = [await tool(app, access_token, "search_sessions", { limit: 1 }), await tool(app, access_token, "search_sessions", { limit: 1, offset: 1 })]
    assert.deepEqual([pages.map(page => page.data.hasMore), new Set(pages.map(page => page.data.sessions[0].id))],
      [[true, false], new Set([created.data.session.id, other.data.session.id])])
    const reused = await tool(app, access_token, "create_session", { ...start, prompt: "Something else" })
    assert.deepEqual([reused.isError, reused.data], [true, "This operation key was already used with a different prompt."])
    // A chat with files binds its key too. A client that picks the same one must not be handed that chat, least of all an incognito one.
    const file = await app.inject({ method: "POST", url: "/api/uploads?name=x.txt", headers: { ...as("ana"), "content-type": "application/vnd.moyai.upload" },
      payload: Buffer.from("x") })
    assert.ok(file.statusCode < 300, file.body)
    const hidden = await app.inject({ method: "POST", url: "/api/sessions", headers: as("ana"),
      payload: { prompt: "Secret", operationKey: "same", incognito: true, uploadIds: [file.json().id] } })
    assert.equal(hidden.statusCode, 201, hidden.body)
    assert.notEqual((await tool(app, access_token, "create_session", { prompt: "Secret", operationKey: "same" })).data.session.id, hidden.json().session.id)
    // Only the tool's own keys bind: the same key sent on the person's behalf by anything else starts a new chat each time,
    // and one of the tool's keys is accepted only from a request made on that person's behalf.
    const owner = (await store.getSession(created.data.session.id))!
    const acting = (operationKey: string, prompt = "Secret") => injectAsUser({ id: owner.userId, email: "ana@example.test", name: "ana", role: "member", teamId: owner.teamId },
      headers => app.inject({ method: "POST", url: "/api/sessions", headers, payload: { prompt, operationKey } }))
    const unbound = [await acting("same"), await acting("same")].map(response => response.json().session.id)
    assert.equal(new Set([...unbound, hidden.json().session.id]).size, 3)
    assert.equal((await acting("mcp-create:start-1", start.prompt)).json().session.id, created.data.session.id)
    const reserved = await app.inject({ method: "POST", url: "/api/sessions", headers: as("ana"), payload: { prompt: "Fix the flaky test", operationKey: "mcp-create:start-1" } })
    assert.deepEqual([reserved.statusCode, reserved.json().error], [400, "Reserved operation key."])
    // The web app sends a key with every chat, so there a key alone never joins two chats.
    const web = () => app.inject({ method: "POST", url: "/api/sessions", headers: as("ana"), payload: { prompt: "Fix the flaky test", operationKey: "start-1" } })
    const chats = [await web(), await web()].map(response => response.json().session.id)
    assert.equal(new Set([...chats, created.data.session.id]).size, 3)
    const refused = await tool(app, access_token, "create_session", { prompt: "x", harnessId: "no-such-harness" })
    assert.deepEqual([refused.isError, refused.data], [true, "Unknown harness 'no-such-harness'"])
    assert.equal(created.isError, false, JSON.stringify(created.data))
    const { id, url } = created.data.session
    assert.equal(url, `${publicUrl}/sessions/${id}`)
    assert.ok(created.data.turn.id)
    const session = (await store.getSession(id))!
    assert.deepEqual([session.userId, session.parentSessionId ?? null], [await userId(app, "ana"), null])

    // No sandbox is configured here, so the turn itself fails soon after the call returned.
    const check = async () => (await tool(app, access_token, "get_session", { sessionId: id })).data
    let failed = await check()
    for (let i = 0; i < 500 && !failed.latestTurn.finishedAt; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      failed = await check()
    }
    assert.equal(failed.latestTurn.status, "failed")
    assert.ok(failed.latestTurn.error)
    assert.equal(failed.output, null)

    await store.appendEvent(id, created.data.turn.id, "assistant_message", { text: "Pinned the clock." })
    await store.updateRun(created.data.turn.id, { status: "completed", error: null })
    assert.equal((await check()).output, "Pinned the clock.")
    // A long reply is cut on a whole character.
    await store.appendEvent(id, created.data.turn.id, "assistant_message", { text: "x".repeat(7999) + "😀".repeat(50) })
    assert.equal((await check()).output, `${"x".repeat(7999)}… [truncated]`)
    await store.appendEvent(id, created.data.turn.id, "assistant_message", { text: "Pinned the clock." })

    const waiting = { ...(await store.getRun(created.data.turn.id))!, id: "run-waiting", operationKey: "op-waiting", status: "running" as const,
      startedAt: new Date(Date.now() + 60_000).toISOString(), finishedAt: null }
    await store.createRun(waiting)
    await store.createApproval({ id: "appr-1", sessionId: id, runId: waiting.id, toolName: "Bash", summary: "git push", input: {},
      status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString() })
    const paused = await check()
    assert.deepEqual([paused.session.status, paused.latestTurn.id, paused.output], ["waiting_approval", waiting.id, null])
    assert.deepEqual(paused.pendingApprovals.map((approval: { summary: string }) => approval.summary), ["git push"])
    // The newer turn ended without a reply, so the earlier reply is not its output.
    await store.updateRun(waiting.id, { status: "failed", error: "Stopped.", finishedAt: new Date(Date.now() + 120_000).toISOString() })
    const stopped = await check()
    assert.deepEqual([stopped.latestTurn.id, stopped.latestTurn.error, stopped.output], [waiting.id, "Stopped.", null])
    const transcript = (await tool(app, access_token, "read_session", { sessionId: id })).data
    assert.deepEqual(transcript.messages.map((message: { text: string }) => message.text), ["Fix the flaky test", failed.latestTurn.error, "Pinned the clock.", "x".repeat(7999) + "😀".repeat(50), "Pinned the clock."]
      .map(text => text.length > 2000 ? `${text.slice(0, 1987)}… [truncated]` : text))
  })

  it("denies a second person every session tool, and hides incognito sessions from their owner's client", async t => {
    const { app, store, orchestrator } = await fixture(t)
    const [ana, ben] = [await signIn(app, "ana"), await signIn(app, "ben")]
    const session = await orchestrator.createSession({ userId: await userId(app, "ana"), title: "Quarterly numbers" })
    const secretChat = await store.createSession({ ...session, id: "sess-incognito", title: "Quarterly secret", incognito: true })
    const before = (await store.listRuns(session.id)).length
    for (const [access, sessionId] of [[ben.access_token, session.id], [ana.access_token, secretChat.id], [ana.access_token, "sess-none"]]) {
      for (const [name, args] of [["get_session", {}], ["read_session", {}], ["send_message", { message: "hi" }], ["set_session_model", { harnessId: "codex" }]] as const) {
        assert.deepEqual((await tool(app, access, name, { sessionId, ...args })).data, missing, `${name} ${sessionId}`)
      }
    }
    assert.equal((await store.listRuns(session.id)).length, before)
    const ids = async (access: string, args: object) => (await tool(app, access, "search_sessions", args)).data.sessions.map((found: { id: string }) => found.id)
    assert.deepEqual(await ids(ana.access_token, { query: "quarterly" }), [session.id])
    assert.deepEqual(await ids(ana.access_token, {}), [session.id])
    assert.deepEqual(await ids(ben.access_token, { query: "quarterly" }), [])
  })

  it("sends a message once and changes the model and harness", async t => {
    const { app, store, orchestrator } = await fixture(t)
    const { access_token } = await signIn(app, "ana")
    const { id, harnessId } = await orchestrator.createSession({ userId: await userId(app, "ana"), title: "Work" })
    const options = (await tool(app, access_token, "list_models")).data
    const target = options.harnesses.find((harness: { id: string }) => harness.id !== harnessId).id
    const model = await tool(app, access_token, "set_session_model", { sessionId: id, modelId: "example/other" })
    assert.deepEqual([model.data.session.id, model.data.session.modelId, model.data.session.harnessId], [id, "example/other", harnessId])
    const harness = await tool(app, access_token, "set_session_model", { sessionId: id, harnessId: target })
    assert.equal(harness.data.session.harnessId, target, JSON.stringify(harness.data))
    assert.equal((await tool(app, access_token, "get_session", { sessionId: id })).data.session.harnessId, target)
    assert.equal((await tool(app, access_token, "set_session_model", { sessionId: id })).isError, true)

    const message = { sessionId: id, message: "Carry on", operationKey: "once" }
    const sent = await tool(app, access_token, "send_message", message)
    assert.equal(sent.isError, false, JSON.stringify(sent.data))
    await tool(app, access_token, "send_message", message)
    assert.equal((await store.listRuns(id)).length, 1)
  })

  it("creates, lists and updates only the person's own automations, without exposing webhook tokens", async t => {
    const { app } = await fixture(t)
    const [ana, ben] = [await signIn(app, "ana"), await signIn(app, "ben")]
    const { automation } = (await tool(app, ana.access_token, "create_automation", {
      name: "Triage", prompt: "Triage new issues", cronExpression: "0 9 * * 1-5", timezone: "Europe/Madrid",
    })).data
    // A generic webhook's token is shown once, so it is never minted where nobody would see it.
    for (const [name, input] of [["create_automation", { name: "Bad", prompt: "Run", triggerType: "webhook", webhookProvider: "webhook" }],
      ["update_automation", { id: automation.id, triggerType: "webhook", webhookProvider: "webhook" }]] as const) {
      const refused = await tool(app, ana.access_token, name, input)
      assert.deepEqual([refused.isError, /private token is shown once/.test(refused.data)], [true, true])
    }
    const hook = await app.inject({ method: "POST", url: "/api/automations", headers: as("ana"), payload: { name: "Hook", prompt: "Run", triggerType: "webhook", webhookProvider: "webhook" } })
    const secretToken = hook.json().automation.webhookToken as string
    assert.ok(secretToken, hook.body)
    // The saved trigger counts: a Slack one can be switched back on without naming it again, and a generic one that already has its token can be kept.
    const slack = (await tool(app, ana.access_token, "create_automation", { name: "Mention", prompt: "Run", triggerType: "webhook", webhookProvider: "slack" })).data.automation
    for (const patch of [{ triggerType: "cron", cronExpression: "0 9 * * *" }, { triggerType: "webhook" }]) {
      const changed = await tool(app, ana.access_token, "update_automation", { id: slack.id, ...patch })
      assert.deepEqual([changed.isError, changed.data.automation?.triggerType, changed.data.automation?.webhookProvider], [false, patch.triggerType, "slack"], JSON.stringify(changed.data))
    }
    assert.equal((await tool(app, ana.access_token, "update_automation", { id: hook.json().automation.id, triggerType: "webhook", webhookProvider: "webhook" })).isError, false)
    const renamed = await tool(app, ana.access_token, "update_automation", { id: hook.json().automation.id, prompt: "Run it" })
    assert.deepEqual([renamed.isError, JSON.stringify(renamed.data).includes(secretToken), "webhookToken" in renamed.data.automation], [false, false, false])
    const listed = (await tool(app, ana.access_token, "list_automations")).data.automations
    assert.deepEqual(new Set(listed.map(({ name }: { name: string }) => name)), new Set(["Triage", "Hook", "Mention"]))
    assert.ok(listed.find(({ id }: { id: string }) => id === automation.id).nextRunAt)
    assert.equal((await tool(app, ana.access_token, "update_automation", { id: automation.id, enabled: false })).data.automation.enabled, false)
    assert.equal((await tool(app, ana.access_token, "create_automation", { name: "Bad", prompt: "x", cronExpression: "never" })).isError, true)

    assert.deepEqual((await tool(app, ben.access_token, "list_automations")).data.automations, [])
    assert.equal((await tool(app, ben.access_token, "update_automation", { id: automation.id, enabled: true })).isError, true)
    assert.equal((await tool(app, ana.access_token, "list_automations")).data.automations.find(({ id }: { id: string }) => id === automation.id).enabled, false)
  })
})

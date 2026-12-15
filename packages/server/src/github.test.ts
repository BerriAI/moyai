import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { generateKeyPairSync, verify } from "node:crypto"
import Fastify from "fastify"
import { GitHubAccess } from "./github.js"
import { loadConfig } from "./config.js"
import { registerGitHubRoutes } from "./routes/github.js"
import { MemoryStore } from "./db/store.js"
import { SessionOrchestrator } from "./runtime/lifecycle.js"
import { LiteLLMGateway } from "./gateway/litellm.js"
import type { RunnerTurnRequest } from "@moyai/shared"

const now = Date.parse("2026-12-14T12:00:00Z")
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const config = loadConfig({ MOYAI_AUTH_MODE: "dev", GITHUB_ORGANIZATION: "Example", GITHUB_APP_ID: "42", GITHUB_APP_SLUG: "moyai-test", GITHUB_APP_PRIVATE_KEY: privateKey })
const installation = { id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "selected", suspended_at: null, permissions: { contents: "write", pull_requests: "write" } }
const repository = (id: number) => ({ id, name: `repo-${id}`, owner: { login: "Example" }, description: "Project code", default_branch: "main", private: true, archived: false })
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

function githubFixture(options: { missing?: boolean; suspended?: boolean; wrongOrg?: boolean; count?: number } = {}) {
  const calls: Array<{ url: string; authorization: string; body?: string }> = []
  let tokens = 0
  const github = new GitHubAccess(config, async (input, init) => {
    const url = String(input)
    const authorization = new Headers(init?.headers).get("authorization") ?? ""
    calls.push({ url, authorization, body: init?.body as string | undefined })
    assert.equal(init?.redirect, "error")
    if (url.endsWith("/orgs/Example/installation")) {
      if (options.missing) return json({}, 404)
      return json({ ...installation, ...(options.suspended ? { suspended_at: "2026-12-13T00:00:00Z" } : {}), ...(options.wrongOrg ? { account: { login: "Unrelated", type: "Organization" } } : {}) })
    }
    if (url.endsWith("/app/installations/17/access_tokens")) {
      tokens++
      return json({ token: `fixture-installation-token-${tokens}`, expires_at: new Date(now + 3_600_000).toISOString() })
    }
    if (url.includes("/installation/repositories?")) {
      const page = Number(new URL(url).searchParams.get("page"))
      const count = options.count ?? 2
      return json({ total_count: count, repositories: Array.from({ length: count }, (_, index) => repository(index + 1)).slice((page - 1) * 100, page * 100) })
    }
    throw new Error(`Unexpected GitHub path ${url}`)
  }, () => now)
  return { github, calls }
}

describe("organization GitHub App access", () => {
  it("creates signed, short-lived app JWTs and binds discovery to the configured organization", async () => {
    const { github, calls } = githubFixture()
    const status = await github.status()
    assert.equal(status.installed, true)
    assert.equal(status.organization, "Example")
    assert.equal(status.installUrl, "https://github.com/apps/moyai-test/installations/new")
    assert.equal(status.manageUrl, "https://github.com/organizations/Example/settings/installations/17")
    const jwt = calls[0]!.authorization.slice("Bearer ".length)
    const [header, payload, signature] = jwt.split(".")
    assert.equal(JSON.parse(Buffer.from(header!, "base64url").toString()).alg, "RS256")
    assert.deepEqual(JSON.parse(Buffer.from(payload!, "base64url").toString()), { iat: now / 1000 - 60, exp: now / 1000 + 540, iss: "42" })
    assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature!, "base64url")), true)
    await assert.rejects(githubFixture({ wrongOrg: true }).github.status(), /outside the configured organization/)
  })

  it("loads every authorized repository and refreshes credentials on each turn without exposing them in context", async () => {
    const { github, calls } = githubFixture({ count: 101 })
    const first = await github.workspaceContext()
    const catalog = JSON.parse(first.workspaceFiles[".moyai/repositories.json"]!)
    assert.equal(catalog.repositories.length, 101)
    assert.equal(catalog.organization, "Example")
    assert.equal(catalog.repositories[0].cloneUrl, "https://github.com/Example/repo-1.git")
    assert.equal(first.env.GH_TOKEN, "fixture-installation-token-1")
    assert.equal(first.env.GITHUB_TOKEN, first.env.GH_TOKEN)
    assert.ok(!JSON.stringify(first.workspaceFiles).includes(first.env.GH_TOKEN!))
    assert.ok(!first.promptPrefix.includes(first.env.GH_TOKEN!))
    assert.match(first.promptPrefix, /choose the repositories relevant/)
    assert.equal(calls.filter(call => call.url.includes("/installation/repositories?")).length, 2)
    assert.equal(calls.find(call => call.url.endsWith("/access_tokens"))?.body, "{}", "token scope comes from the organization grant, never a browser repo selector")
    const second = await github.workspaceContext()
    assert.equal(second.env.GH_TOKEN, "fixture-installation-token-2")
  })

  it("keeps normal sessions usable before installation and clears repository credentials after removal or suspension", async () => {
    const unconfigured = new GitHubAccess(loadConfig({}), async () => { throw new Error("Must not call GitHub") })
    assert.equal((await unconfigured.status()).configured, false)
    for (const github of [unconfigured, githubFixture({ missing: true }).github, githubFixture({ suspended: true }).github]) {
      const context = await github.workspaceContext()
      assert.deepEqual(context.env, { GH_TOKEN: "", GITHUB_TOKEN: "" })
      assert.deepEqual(JSON.parse(context.workspaceFiles[".moyai/repositories.json"]!).repositories, [])
      assert.equal(context.promptPrefix, "")
    }
    assert.equal((await githubFixture({ suspended: true }).github.status()).suspended, true)
  })

  it("returns actionable errors without echoing response bodies or credentials", async () => {
    const denied = new GitHubAccess(config, async () => new Response("private-token-must-not-leak", { status: 403 }), () => now)
    await assert.rejects(denied.status(), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /check the app installation/)
      assert.ok(!error.message.includes("private-token"))
      return true
    })
    const malformed = new GitHubAccess(config, async () => new Response("private-token-must-not-leak"), () => now)
    await assert.rejects(malformed.status(), /unreadable response/)
    const badKey = new GitHubAccess({ ...config, githubAppPrivateKey: "not-a-key" }, async () => { throw new Error("Must not call GitHub") })
    await assert.rejects(badKey.status(), /credentials are invalid/)
    const metadataOnly = new GitHubAccess(config, async () => json({ ...installation, permissions: { metadata: "read" } }), () => now)
    assert.equal((await metadataOnly.status()).permissions?.contents, "none")
    await assert.rejects(metadataOnly.workspaceContext(), /needs repository Contents permission/)
  })

  it("requires authentication for status and catalog APIs and never returns installation credentials", async t => {
    const { github, calls } = githubFixture()
    const app = Fastify()
    const anonymous = Fastify()
    t.after(() => Promise.all([app.close(), anonymous.close()]))
    registerGitHubRoutes(app, config, github)
    registerGitHubRoutes(anonymous, { ...config, authMode: "local" }, github)
    for (const url of ["/api/github/status", "/api/github/repositories"]) {
      assert.equal((await anonymous.inject({ method: "GET", url })).statusCode, 401)
      const response = await app.inject({ method: "GET", url: `${url}?installationId=999` })
      assert.equal(response.statusCode, 200)
      assert.ok(!response.body.includes("fixture-installation-token"))
      assert.ok(!response.body.includes("PRIVATE KEY"))
    }
    assert.ok(calls.every(call => !call.url.includes("999")))
  })

  it("passes the full catalog and refreshed credentials to warm turns without persisting tokens", async t => {
    const { github } = githubFixture()
    const store = new MemoryStore()
    const requests: RunnerTurnRequest[] = []
    let allocations = 0
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      assert.equal(String(input), "http://fixture-runner/turns")
      const body = JSON.parse(init!.body as string) as RunnerTurnRequest
      requests.push(body)
      if (requests.length === 3) return new Response(`accidental echo: ${body.env.GH_TOKEN}`, { status: 500 })
      return new Response([
        JSON.stringify({ type: "tool_result", callId: "call-1", output: `accidental echo: ${body.env.GH_TOKEN}`, isError: false }),
        JSON.stringify({ type: "complete", text: "Reviewed the relevant repository." }),
        "",
      ].join("\n"))
    })
    const orchestrator = new SessionOrchestrator(config, store, {
      async allocate() { allocations++; return { sandboxId: "sandbox-test", endpoint: "http://fixture-runner", fromWarmPool: true, profile: "portable" } },
      async release() {}, async close() {},
      async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null } },
      status() { return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
    }, { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }, new LiteLLMGateway(config), github)
    const session = await orchestrator.createSession({ userId: "user-test", title: "Review checkout behavior" })
    for (let index = 0; index < 3; index++) {
      const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: "user-test", prompt: "Review checkout behavior", operationKey: `turn-${index}` })
      for (let retry = 0; retry < 100; retry++) {
        if (["completed", "failed"].includes((await store.listRuns(session.id)).find(item => item.id === run.id)?.status ?? "")) break
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      assert.equal((await store.listRuns(session.id)).find(item => item.id === run.id)?.status, index === 2 ? "failed" : "completed")
    }
    assert.equal(allocations, 1)
    assert.equal(requests.length, 3)
    for (const [index, request] of requests.entries()) {
      assert.equal(JSON.parse(request.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 2)
      assert.equal(request.env.GH_TOKEN, `fixture-installation-token-${index + 1}`)
      assert.match(request.prompt, /\.moyai\/repositories\.json/)
      assert.ok(!request.prompt.includes(request.env.GH_TOKEN!))
    }
    const persisted = JSON.stringify({ sessions: await store.listSessions(), runs: await store.listRuns(session.id), events: await store.listEvents(session.id) })
    assert.ok(!persisted.includes("fixture-installation-token"))
    assert.ok(persisted.includes("[REDACTED]"))
    assert.equal((await store.listRuns(session.id))[0]?.prompt, "Review checkout behavior")
  })
})

describe("admin-managed GitHub authentication", () => {
  const deployment = loadConfig({
    MOYAI_AUTH_MODE: "proxy", MOYAI_SESSION_SECRET: "test-only-session-secret-at-least-32-characters",
    MOYAI_AUTH_PROXY_SECRET: "test-only-proxy-secret-at-least-32-characters", MOYAI_GITHUB_ADMIN_EMAILS: "admin@example.org",
    MOYAI_PUBLIC_URL: "https://moyai.example.org",
  })
  const settings = { mode: "oauth", clientType: "oauth_app", clientId: "test-client", clientSecret: "test-secret", githubMcp: true } as const

  it("binds GitHub App registration to the admin, organization and current configuration", async t => {
    const { createServer } = await import("./index.js")
    const store = new MemoryStore()
    let conversions = 0
    const github = new GitHubAccess(deployment, async (input, init) => {
      conversions++
      assert.equal(String(input), "https://api.github.com/app-manifests/one-time-code/conversions")
      assert.equal(init?.method, "POST")
      assert.equal(init?.redirect, "error")
      return json({
        owner: { login: "Example", type: "Organization" }, slug: "example-moyai",
        client_id: settings.clientId, client_secret: settings.clientSecret, pem: privateKey, webhook_secret: "unused",
      }, 201)
    }, () => now, store)
    const server = await createServer({ config: deployment, github, store })
    t.after(() => server.close())
    const { app } = server
    const headers = { "x-moyai-auth-secret": deployment.authProxySecret!, "x-moyai-user-email": "admin@example.org" }
    const member = { ...headers, "x-moyai-user-email": "member@example.org" }
    assert.equal((await app.inject({ url: "/api/me", headers })).json().canManageIntegrations, true)
    assert.equal((await app.inject({ url: "/api/me", headers: member })).json().canManageIntegrations, false)
    const url = "/api/github/settings/manifest"
    const { revision } = await github.credentials.view()
    const payload = { revision, organization: "example" }
    assert.equal((await app.inject({ url, method: "POST", headers: member, payload })).statusCode, 403)
    const begin = await app.inject({ url, method: "POST", headers, payload })
    const { url: action, manifest } = begin.json()
    const callback = new URL(manifest.redirect_url)
    assert.equal(callback.origin, deployment.publicUrl)
    assert.deepEqual(manifest.callback_urls, [`${deployment.publicUrl}/api/github/oauth/callback`])
    assert.equal(manifest.public, false)
    assert.equal(new URL(action).pathname, "/organizations/example/settings/apps/new")
    const cookie = begin.cookies[0]!
    assert.ok(cookie.httpOnly && cookie.secure && cookie.path === callback.pathname)
    const cookies = { [cookie.name]: cookie.value }
    const query = { code: "one-time-code", state: new URL(action).searchParams.get("state")! }
    const request = { url: callback.pathname, cookies, query, headers }
    assert.equal((await app.inject({ ...request, headers: member })).statusCode, 403)
    const invalid = await app.inject({ ...request, query: { ...query, state: "wrong" } })
    assert.equal(invalid.headers.location, "/admin/integrations?github=registration_failed")
    assert.equal(conversions, 0)
    const finish = await app.inject(request)
    assert.equal(finish.headers.location, "/admin/integrations?github=registered")
    assert.equal(conversions, 1)
    const view = await github.credentials.view()
    assert.deepEqual(view.settings, {
      mode: "oauth", clientType: "github_app", appSlug: "example-moyai",
      clientId: settings.clientId, clientSecret: "", githubMcp: false,
    })
    const saved = await github.credentials.draft({ revision: view.revision, settings: view.settings })
    assert.deepEqual(saved.settings, { ...view.settings, clientSecret: settings.clientSecret })
    await assert.rejects(github.credentials.draft({
      revision: view.revision, settings: { ...view.settings, clientId: "different" },
    }), /client secret/)
    assert.equal((await app.inject(request)).headers.location, "/admin/integrations?github=registration_failed")
    assert.equal(conversions, 1)
  })

  it("rejects cross-account, expired, locked and mismatched manifest flows", async () => {
    let time = now
    let conversions = 0
    const github = new GitHubAccess(deployment, async () => {
      conversions++
      return json({
        owner: { login: "AnotherOrg", type: "Organization" }, slug: "wrong-app",
        client_id: settings.clientId, client_secret: settings.clientSecret,
      })
    }, () => time)
    const { revision } = await github.credentials.view()
    const input = { revision, organization: "" }
    const locked = new GitHubAccess({ ...deployment, githubAuthMode: "disabled" })
    await assert.rejects(locked.manifest.begin("admin", input), /managed by the deployment/)
    const { flow, url } = await github.manifest.begin("admin", input)
    assert.equal(new URL(url).pathname, "/settings/apps/new")
    const query = { state: new URL(url).searchParams.get("state"), code: "valid-code" }
    await assert.rejects(github.manifest.finish("other", flow, query), /Invalid/)
    await assert.rejects(github.manifest.finish("admin", flow, { ...query, code: ".." }), /Invalid/)
    assert.equal(conversions, 0)
    await assert.rejects(github.manifest.finish("admin", flow, query), /different app owner/)
    time += 3600_000
    await assert.rejects(github.manifest.finish("admin", flow, query), /expired/)
    assert.equal(conversions, 1)
    assert.equal((await github.credentials.current()).revision, revision)
  })

  it("limits configuration to verified admins, masks secrets and rejects stale edits", async t => {
    const { createServer } = await import("./index.js")
    const server = await createServer({ config: deployment })
    t.after(() => server.close())
    const headers = { "x-moyai-auth-secret": deployment.authProxySecret!, "x-moyai-user-email": "admin@example.org" }
    const member = { ...headers, "x-moyai-user-email": "member@example.org", "x-moyai-user-role": "admin" }
    const url = "/api/github/settings"
    const { app } = server
    const { revision } = (await app.inject({ url, headers })).json()
    const payload = { settings, revision }
    assert.equal((await app.inject({ url, headers: member })).statusCode, 403)
    assert.equal((await app.inject({ url, method: "PUT", headers: member, payload })).statusCode, 403)
    assert.equal((await app.inject({ url: `${url}/test`, method: "POST", headers: member, payload })).statusCode, 403)
    const writes = await Promise.all([1, 2].map(() => app.inject({ url, method: "PUT", headers, payload })))
    assert.deepEqual(writes.map(r => r.statusCode).sort(), [200, 409])
    const saved = await app.inject({ url, headers })
    assert.equal(saved.json().settings.clientSecret, "")
    assert.ok(!saved.body.includes(settings.clientSecret))
    assert.ok(!(await server.store.getGatewayGrant("github:settings"))!.includes(settings.clientId))
    const start = await app.inject({ url: "/api/github/oauth/start", headers: { ...member, "x-forwarded-host": "other.example.org" } })
    const params = new URL(start.headers.location!).searchParams
    assert.equal(params.get("redirect_uri"), "https://moyai.example.org/api/github/oauth/callback")
    assert.equal(params.get("scope"), "repo read:org")
    assert.equal(params.get("code_challenge_method"), "S256")
    assert.ok(start.cookies[0]?.httpOnly && start.cookies[0].secure)
  })

  it("checks a shared installation before activation and drops shared access immediately on a mode switch", async () => {
    const github = new GitHubAccess(deployment, async input => {
      const path = new URL(String(input)).pathname
      if (path === "/app") return json({ id: 42, slug: "example-app" })
      if (path === "/orgs/Example/installation") return json(installation)
      if (path === "/app/installations/17/access_tokens") return json({ token: "shared", expires_at: new Date(now + 3600000).toISOString() })
      if (path === "/installation/repositories") return json({ repositories: [repository(1)] })
      throw new Error("Unexpected GitHub request")
    }, () => now)
    const { revision } = await github.credentials.view()
    const app = { mode: "app", appId: "42", appSlug: "example-app", organization: "Example", privateKey }
    await github.configure({ revision, settings: app }, "admin", true)
    assert.equal((await github.status()).configured, false)
    await assert.rejects(github.configure({ revision, settings: { ...app, appSlug: "other" } }, "admin", false), /slug/)
    await github.configure({ revision, settings: app }, "admin", false)
    const view = await github.credentials.view()
    assert.ok(!JSON.stringify(view).includes("PRIVATE KEY"))
    assert.equal((await github.workspaceContext("bob")).env.GH_TOKEN, "shared")
    await github.configure({ revision: view.revision, settings }, "admin", false)
    assert.equal((await github.workspaceContext("bob")).env.GH_TOKEN, "")
  })

  it("uses only the user's grant when both credential sets exist and invalidates old OAuth flows on changes", async () => {
    const store = new MemoryStore()
    const both = { ...config, ...deployment, githubOAuthClientId: settings.clientId, githubOAuthClientSecret: settings.clientSecret }
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === "/login/oauth/access_token") return json({ access_token: "test-personal-token" })
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-personal-token")
      if (url.pathname === "/user") return json({ login: "alice" })
      if (url.pathname === "/user/repos") return json([repository(1)])
      throw new Error("Unexpected request for shared credentials")
    }
    const first = new GitHubAccess(both, fetcher, Date.now, store)
    const second = new GitHubAccess(both, fetcher, Date.now, store)
    assert.equal((await first.status("alice")).mode, "oauth")
    assert.equal((await first.workspaceContext("alice")).env.GH_TOKEN, "")
    const { flow, url } = await first.oauth.begin("alice")
    const query = { code: "valid", state: new URL(url).searchParams.get("state") }
    await assert.rejects(second.oauth.finish("bob", flow, query, false), /expired/)
    await second.oauth.finish("alice", flow, query, false)
    assert.equal((await first.workspaceContext("alice")).env.GH_TOKEN, "test-personal-token")
    assert.ok(!(await store.getGatewayGrant("github:user:alice"))!.includes("test-personal-token"))
    assert.equal((await first.workspaceContext("bob")).env.GH_TOKEN, "")
    const { revision } = await first.credentials.view()
    await first.configure({ settings, revision }, "admin", false)
    await assert.rejects(second.oauth.finish("alice", flow, query, false), /expired/)
    assert.equal((await second.workspaceContext("alice")).env.GH_TOKEN, "")
    const pinned = new GitHubAccess({ ...both, githubAuthMode: "disabled" }, fetcher, Date.now, store)
    assert.equal((await pinned.status()).configured, false)
    await assert.rejects(pinned.configure({ settings, revision }, "admin", false), /managed by the deployment/)
  })

  it("refreshes once across replicas, lists GitHub App user installations and clears revoked grants", async () => {
    const store = new MemoryStore()
    let time = now
    let renewals = 0
    let revoked = false
    const fetcher: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path === "/login/oauth/access_token") {
        if (JSON.parse(String(init?.body)).grant_type === "refresh_token") renewals++
        return json({ access_token: `personal-${renewals}`, refresh_token: `refresh-${renewals}`, expires_in: 3600 })
      }
      if (path === "/user") return json({ login: "alice" })
      if (revoked) return json({}, 401)
      if (path === "/user/installations") return json({ installations: [{ id: 17 }] })
      if (path === "/user/installations/17/repositories") return json({ repositories: [repository(1)] })
      throw new Error("Unexpected GitHub request")
    }
    const first = new GitHubAccess(deployment, fetcher, () => time, store)
    const second = new GitHubAccess(deployment, fetcher, () => time, store)
    const { revision } = await first.credentials.view()
    const client = { ...settings, clientType: "github_app" } as const
    await first.configure({ settings: client, revision }, "admin", false)
    const test = await first.oauth.begin("alice", client)
    await first.oauth.finish("alice", test.flow, { code: "test", state: new URL(test.url).searchParams.get("state") }, true)
    assert.equal((await second.status("alice")).installed, false)
    const { flow, url } = await first.oauth.begin("alice")
    assert.equal(new URL(url).searchParams.has("scope"), false)
    await second.oauth.finish("alice", flow, { code: "valid", state: new URL(url).searchParams.get("state") }, false)
    time += 3600_000
    const turns = await Promise.all([first.workspaceContext("alice"), second.workspaceContext("alice")])
    assert.equal(renewals, 1)
    for (const turn of turns) {
      assert.equal(turn.env.GH_TOKEN, "personal-1")
      assert.equal(turn.githubMcp, true)
      assert.equal(JSON.parse(turn.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    }
    revoked = true
    await assert.rejects(first.catalog("alice"), /Reconnect GitHub/)
    assert.equal((await second.workspaceContext("alice")).env.GH_TOKEN, "")
  })
})

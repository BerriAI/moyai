import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto"
import Fastify from "fastify"
import { GitHubAccess, githubRejectedFields, githubUpstreamErrors } from "./github.js"
import { loadConfig } from "./config.js"
import { registerGitHubRoutes } from "./routes/github.js"
import { MemoryStore, PostgresStore } from "./db/store.js"
import { SessionOrchestrator } from "./runtime/lifecycle.js"
import { LiteLLMGateway } from "./gateway/litellm.js"
import { createAuthenticator, registerProxyApiAuthentication, registerProxyOriginProtection } from "./auth/auth.js"
import { Accounts } from "./auth/accounts.js"
import { registerAuthRoutes } from "./routes/auth.js"
import { RUNNER_SCOPED_TURN_CONTENT_TYPE, RUNNER_TURN_SCOPE_HEADER, workspacePreparationPayload, type RunnerTurnRequest } from "@moyai/shared"
import { writeOrganizationInstructions, writeResponsePreference, writeTeamInstructions } from "./response-preferences.js"

const now = Date.parse("2026-12-14T12:00:00Z")
const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const config = loadConfig({
  MOYAI_AUTH_MODE: "dev",
  MOYAI_TEMPORAL_ENABLED: "false",
  GITHUB_ORGANIZATION: "Example",
  GITHUB_APP_ID: "42",
  GITHUB_APP_SLUG: "moyai-test",
  GITHUB_APP_PRIVATE_KEY: privateKey,
})
const installation = { id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "selected", suspended_at: null, permissions: { contents: "write", pull_requests: "write" } }
const repository = (id: number) => ({ id, name: `repo-${id}`, owner: { login: "Example" }, description: "Project code", default_branch: "main", private: true, archived: false })
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

describe("self-service GitHub access", () => {
  it("discovers an app installation that already existed before the admin saved credentials", async () => {
    const origin = "https://moyai.example.com"
    const admin = { id: "admin", email: "admin@example.com", name: "Admin", role: "admin" as const, teamId: null }
    const member = { ...admin, id: "member", role: "member" as const }
    let alreadyInstalled = true
    let suspended = false
    const pages: string[] = []
    const github = new GitHubAccess(loadConfig({
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: origin,
      MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
      GITHUB_ORGANIZATION: "example",
    }), async (input, init) => {
      const url = new URL(String(input))
      switch (url.pathname) {
        case "/app": return json({ id: installation.app_id, slug: "moyai-test", client_id: "client-id" })
        case "/applications/client-id/token": return json({}, 404)
        case "/app/installations": {
          const auth = new Headers(init?.headers).get("authorization")
          assert.ok(auth && auth.startsWith("Bearer "))
          assert.equal(JSON.parse(Buffer.from(auth.split(".")[1]!, "base64url").toString()).iss, String(installation.app_id))
          assert.equal(url.searchParams.get("per_page"), "100")
          const page = url.searchParams.get("page")!
          pages.push(page)
          if (page === "1") return json([
            { ...installation, id: 18, account: { login: "OtherOrg", type: "Organization" } },
            { ...installation, id: 19, app_id: 99 },
            { ...installation, id: 20, account: { slug: "enterprise" } },
            ...Array.from({ length: 97 }, (_, i) =>
              ({ ...installation, id: 100 + i, account: { login: "Example", type: "User" } })),
          ])
          assert.equal(page, "2")
          return json(alreadyInstalled ? [{ ...installation, suspended_at: suspended ? new Date(now).toISOString() : null }] : [])
        }
        case "/login/oauth/access_token": return json({ access_token: randomBytes(32).toString("base64url") })
        case "/user": return json({ login: "member" })
        case "/user/installations": return json({ installations: [] })
        default: throw new Error("Unexpected GitHub path")
      }
    })
    await github.configureApp(admin, { clientId: "client-id", clientSecret: randomBytes(32).toString("base64url"), privateKey })
    const status = await github.status(admin.id, true)
    assert.equal(status.installed, true)
    assert.deepEqual(status.organizations, ["Example"])
    assert.deepEqual((await github.connections.settings())?.installations, [{ id: installation.id, organization: "Example" }])
    assert.deepEqual(pages, ["1", "2", "1", "2"])
    const link = new URL(await github.connections.authorizeUrl(member, origin))
    await github.completeOAuth("link-code", link.searchParams.get("state")!, member, origin)
    assert.deepEqual((await github.repositoryCatalog(member.id)).repositories, [])
    assert.deepEqual((await github.workspaceContext(member.id)).env, { GH_TOKEN: "", GITHUB_TOKEN: "" })
    suspended = true
    assert.equal((await github.status(admin.id, true)).suspended, true)
    alreadyInstalled = false
    assert.equal((await github.status(admin.id, true)).installed, false)
    assert.deepEqual((await github.connections.settings())?.installations, [])
    alreadyInstalled = true
    assert.equal((await github.status(admin.id, true)).installed, true)
    assert.deepEqual((await github.connections.settings())?.installations, [{ id: installation.id, organization: "Example" }])
  })

  it("allows admins to configure an existing app when partial legacy credentials have no configured organization", async () => {
    const origin = "https://moyai.example.com"
    const github = new GitHubAccess(loadConfig({
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: origin,
      MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
      GITHUB_APP_ID: "42", GITHUB_APP_SLUG: "moyai-test", GITHUB_APP_PRIVATE_KEY: privateKey,
    }), async input => {
      if (new URL(String(input)).pathname === "/applications/client-id/token") return json({}, 404)
      if (new URL(String(input)).pathname === "/app/installations") return json([])
      assert.equal(new URL(String(input)).pathname, "/app")
      return json({ id: 42, slug: "moyai-test", client_id: "client-id" })
    })
    const user = { id: "admin", email: "admin@example.com", name: "Admin", role: "admin" as const, teamId: null }
    const status = await github.status(user.id, true)
    assert.equal(status.configured, false)
    assert.equal(status.canManage, true)
    await github.configureApp(user, { clientId: "client-id", clientSecret: randomBytes(32).toString("base64url"), privateKey })
    assert.equal((await github.status(user.id, true)).installUrl, "/api/github/install/start")
  })

  it("restricts configuring an existing app and its later installations to admins", async () => {
    const origin = "https://moyai.example.com"
    const oidcConfig = loadConfig({
      MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: origin,
      MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
    })
    const store = new MemoryStore()
    const member = { id: "member", email: "member@example.com", name: "Member", role: "member" as const, teamId: null }
    const admin = { ...member, id: "admin", role: "admin" as const }
    const credentials = { clientId: "client-id", clientSecret: randomBytes(32).toString("base64url"), privateKey }
    let verifications = 0
    const stub: typeof fetch = async input => {
      switch (new URL(String(input)).pathname) {
        case "/app":
          verifications++
          return json({ id: 42, slug: "moyai-test", client_id: "client-id" })
        case "/applications/client-id/token": return json({}, 404)
        case "/app/installations": return json([installation])
        case "/login/oauth/access_token": return json({ access_token: randomBytes(32).toString("base64url") })
        case "/user/installations": return json({ installations: [installation] })
        case "/app/installations/17": return json(installation)
        default: throw new Error("Unexpected GitHub path")
      }
    }
    const github = new GitHubAccess(oidcConfig, stub, () => now, store)
    const { connections } = github
    assert.equal((await github.status()).canManage, false)
    assert.equal((await github.status(member.id)).canManage, false)
    const stateFrom = (url: string) => new URL(url).searchParams.get("state") ?? undefined
    await assert.rejects(github.configureApp(member, credentials), /Your role does not include configuring GitHub\./)
    assert.equal(verifications, 0)
    await github.configureApp(admin, credentials)
    assert.equal(verifications, 1)
    const install = await connections.installUrl(admin, origin)
    assert.match(install, /installations\/new/)
    connections.state(stateFrom(install), admin, origin, ["install"])
    await assert.rejects(connections.installUrl(member, origin), /administrator/)
    await assert.rejects(connections.authorizeUrl(member, origin, installation.id), /administrator/)
    const oauth = await connections.authorizeUrl(admin, origin, installation.id)
    assert.equal(await github.completeOAuth("install-code", stateFrom(oauth), admin, origin), true)
    const replica = new GitHubAccess(oidcConfig, stub, () => now, store)
    await replica.configureApp(admin, { ...credentials, clientSecret: randomBytes(32).toString("base64url") })
    const adminStatus = await replica.status(admin.id, true)
    assert.equal(adminStatus.canManage, true)
    assert.deepEqual(adminStatus.organizations, ["Example"])
    assert.equal(adminStatus.installUrl, "/api/github/install/start")
    const memberStatus = await replica.status(member.id)
    assert.equal(memberStatus.canManage, false)
    assert.equal(memberStatus.installUrl, null)
  })

  it("configures an existing app, verifies installation ownership, and persists private account links across instances", async t => {
    const origin = "https://moyai.example.com"
    const proxySecret = randomBytes(32).toString("base64url")
    const clientSecret = randomBytes(32).toString("base64url")
    const userToken = randomBytes(32).toString("base64url")
    const refreshToken = randomBytes(32).toString("base64url")
    const refreshedToken = randomBytes(32).toString("base64url")
    const appTokens: string[] = []
    const config = loadConfig({
      MOYAI_AUTH_MODE: "proxy", MOYAI_PUBLIC_URL: origin, MOYAI_AUTH_PROXY_SECRET: proxySecret,
    })
    const store = new MemoryStore()
    let clock = now
    let refreshes = 0
    let apiCalls = 0
    let accessibleInstall = false
    let installationSuspended = false
    let installationRemoved = false
    let userInstallationsUnavailable = false
    let parallelCatalog: {
      started: string[]; first: Promise<void>; tail: Promise<void>; denied?: "membership" | "permission"
    } | undefined
    let rejectRefresh = false
    let organization = "Example"
    let installationPermissions: Record<string, string> = installation.permissions
    const stub: typeof fetch = async (input, init) => {
      apiCalls++
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get("authorization")
      if (url.pathname === "/app") {
        assert.equal(init?.method, "GET")
        assert.ok(auth)
        const [header, payload, signature] = auth.slice("Bearer ".length).split(".")
        const issuer = JSON.parse(Buffer.from(payload!, "base64url").toString()).iss
        assert.ok(["client-id", String(installation.app_id)].includes(issuer))
        assert.ok(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature!, "base64url")))
        return json({ id: installation.app_id, slug: "moyai-test", client_id: "client-id" })
      }
      if (url.pathname === "/applications/client-id/token") {
        assert.equal(init?.method, "POST")
        assert.match(JSON.parse(String(init?.body)).access_token, /^[0-9a-f]{40}$/)
        const expected = Buffer.from(`client-id:${clientSecret}`).toString("base64")
        return json({}, auth === `Basic ${expected}` ? 404 : 401)
      }
      if (url.pathname === "/login/oauth/access_token") {
        assert.equal(init?.method, "POST")
        const body = JSON.parse(String(init?.body))
        assert.equal(body.client_id, "client-id")
        assert.equal(body.client_secret, clientSecret)
        if (body.grant_type === "refresh_token") {
          refreshes++
          assert.equal(body.refresh_token, refreshToken)
          if (rejectRefresh) return json({ error: "invalid_grant" })
          return json({ access_token: refreshedToken, expires_in: 3600, refresh_token: refreshToken })
        }
        assert.equal(body.redirect_uri, `${origin}/api/github/oauth/callback`)
        return json({ access_token: userToken, expires_in: 3600, refresh_token: refreshToken, refresh_token_expires_in: 7200 })
      }
      if (url.pathname === "/user/installations") {
        assert.ok([userToken, refreshedToken].some(token => auth === `Bearer ${token}`))
        if (parallelCatalog) {
          parallelCatalog.started.push("membership")
          await parallelCatalog.first
          if (parallelCatalog.denied === "membership") return json({ installations: [] })
        }
        if (userInstallationsUnavailable) return json({}, 503)
        return json({ installations: accessibleInstall ? [installation, { ...installation, id: 18, account: { login: "Unapproved", type: "Organization" } }] : [] })
      }
      if (url.pathname === "/app/installations") {
        return json([{ ...installation, account: { ...installation.account, login: organization }, permissions: installationPermissions }])
      }
      if (url.pathname === "/app/installations/17") {
        if (parallelCatalog) {
          parallelCatalog.started.push("permission")
          await parallelCatalog.first
          if (parallelCatalog.denied === "permission") return json({ ...installation, permissions: { pull_requests: "write" } })
        }
        if (installationRemoved) return json({}, 404)
        assert.equal(typeof auth, "string")
        assert.equal(JSON.parse(Buffer.from(auth!.split(".")[1]!, "base64url").toString()).iss, "42")
        return json({ ...installation, account: { ...installation.account, login: organization }, permissions: installationPermissions,
          suspended_at: installationSuspended ? new Date(clock).toISOString() : null })
      }
      if (url.pathname === "/user") return json({ login: "octocat", id: 583231 })
      if (url.pathname === "/users/moyai-test%5Bbot%5D") {
        if (auth) assert.ok(appTokens.some(token => auth === `Bearer ${token}`), "authenticated bot lookup uses the app grant")
        return json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
      }
      if (url.pathname === "/user/installations/17/repositories") {
        if (parallelCatalog) {
          const page = Number(url.searchParams.get("page"))
          parallelCatalog.started.push(`page${page}`)
          await (page === 1 ? parallelCatalog.first : parallelCatalog.tail)
          const response = json({ repositories: Array.from({ length: page < 3 ? 100 : 1 }, (_, i) => repository((page - 1) * 100 + i + 1)) })
          response.headers.set("link", '<https://api.github.com/user/installations/17/repositories?per_page=100&page=3>; rel="last"')
          return response
        }
        if (!installationPermissions.contents) return json({}, 403)
        return json({ repositories: [{ ...repository(1), owner: { login: organization }, permissions: { push: false } }] })
      }
      if (url.pathname === "/app/installations/17/access_tokens") {
        assert.equal(init?.method, "POST")
        assert.deepEqual(JSON.parse(String(init?.body)), { permissions: installationPermissions })
        const token = randomBytes(32).toString("base64url")
        appTokens.push(token)
        return json({ token, expires_at: new Date(clock + 3600_000).toISOString() })
      }
      if (url.pathname === "/installation/repositories") {
        assert.ok(appTokens.some(token => auth === `Bearer ${token}`))
        return json({ repositories: [{ ...repository(1), owner: { login: organization } }] })
      }
      throw new Error(`Unexpected GitHub path ${url.pathname}`)
    }
    function server() {
      const app = Fastify()
      registerProxyOriginProtection(app, config)
      const accounts = new Accounts(config, store)
      registerProxyApiAuthentication(app, config, createAuthenticator(config, accounts))
      registerAuthRoutes(app, config, { accounts })
      const github = new GitHubAccess(config, stub, () => clock, store)
      registerGitHubRoutes(app, config, github)
      t.after(() => app.close())
      return { app, github }
    }
    const { app } = server()
    const headers = (email: string) => ({ "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": email })
    const admin = headers("admin@example.com")
    const member = headers("member@example.com")
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", headers: admin })).statusCode, 200)
    const configure = (headers: Record<string, string>, payload: Record<string, string>) =>
      app.inject({ method: "PUT", url: "/api/admin/integrations/github", headers, payload })
    const credentials = { clientId: "client-id", clientSecret, privateKey }
    assert.equal((await configure(member, credentials)).statusCode, 403)
    assert.equal((await configure(admin, {})).statusCode, 400)
    const invalidKey = await configure(admin, { ...credentials, privateKey: "invalid" })
    assert.equal(invalidKey.statusCode, 400)
    assert.equal(invalidKey.json().message, "GitHub App credentials are invalid. Check the private key.")
    assert.equal(apiCalls, 0)
    const appIdInsteadOfClientId = await configure(admin, { ...credentials, clientId: String(installation.app_id) })
    assert.equal(appIdInsteadOfClientId.statusCode, 400)
    assert.match(appIdInsteadOfClientId.json().message, /Client ID.*not the App ID/)
    assert.equal(apiCalls, 1)
    assert.equal(await store.getGatewayGrant("workspace:github:app"), null)
    const response = await configure(admin, credentials)
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { ok: true })
    const install = new URL((await app.inject({ url: "/api/github/install/start", headers: { ...admin, "x-forwarded-host": "untrusted.example.com" } })).headers.location!)
    assert.equal(install.origin, "https://github.com")
    assert.equal(install.pathname, "/apps/moyai-test/installations/new")
    const encrypted = await store.getGatewayGrant("workspace:github:app")
    assert.ok(encrypted)
    for (const secret of [clientSecret, privateKey]) assert.ok(!encrypted!.includes(secret))
    const invalidSecret = randomBytes(32).toString("base64url")
    const rejected = await configure(admin, { ...credentials, clientSecret: invalidSecret })
    assert.equal(rejected.statusCode, 400)
    assert.match(rejected.json().message, /check the client secret/i)
    assert.ok(!rejected.body.includes(invalidSecret))
    assert.equal(await store.getGatewayGrant("workspace:github:app"), encrypted)
    const setup = `/api/github/install/callback?installation_id=17&setup_action=install&state=${install.searchParams.get("state")}`
    assert.match((await app.inject({ url: setup, headers: member })).headers.location!, /^\/\?github_error=/)
    const approval = await app.inject({ url: setup.replace("setup_action=install", "setup_action=request"), headers: admin })
    const approvalReturn = new URL(approval.headers.location!, origin)
    assert.match(approvalReturn.searchParams.get("github_error")!, /owner needs to approve/)
    assert.equal(approvalReturn.searchParams.get("view"), "workspace")
    const authorize = new URL((await app.inject({ url: setup, headers: admin })).headers.location!)
    assert.equal(authorize.pathname, "/login/oauth/authorize")
    assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/api/github/oauth/callback`)
    const verifyInstall = `/api/github/oauth/callback?code=install-code&state=${authorize.searchParams.get("state")}`
    assert.match((await app.inject({ url: verifyInstall, headers: admin })).headers.location!, /^\/\?github_error=.+&view=workspace$/)
    accessibleInstall = true
    assert.equal((await app.inject({ url: verifyInstall, headers: admin })).headers.location, "/?github=installed")
    const restarted = server()
    const status = (await restarted.app.inject({ url: "/api/github/status", headers: member })).json()
    assert.deepEqual(status.organizations, ["Example"])
    assert.equal(status.linkedAccount, null)
    assert.deepEqual((await restarted.app.inject({ url: "/api/github/repositories", headers: member })).json().repositories.map((repo: { fullName: string }) => repo.fullName), ["Example/repo-1"])

    const memberId = `user-${createHash("sha256").update("member@example.com").digest("hex").slice(0, 32)}`
    const botTurn = await restarted.github.workspaceContext(memberId)
    const botToken = appTokens.at(-1)!
    assert.equal(botTurn.env.GH_TOKEN, "")
    assert.equal(botTurn.env.GITHUB_TOKEN, "")
    assert.deepEqual(JSON.parse(botTurn.env.MOYAI_GITHUB_REPO_TOKENS!), { "example/repo-1": botToken })
    assert.deepEqual(JSON.parse(botTurn.env.MOYAI_GIT_COMMITTER!),
      { name: "moyai-test[bot]", email: "424242+moyai-test[bot]@users.noreply.github.com" },
      "an unlinked session commits as the app's bot user, not the App id or installation id")
    assert.deepEqual(botTurn.scopedSecrets, [botToken])
    assert.ok(!JSON.stringify(botTurn.workspaceFiles).includes(botToken))
    assert.ok(!botTurn.promptPrefix.includes(botToken))
    assert.match(botTurn.promptPrefix, /Co-Authored-By: moyai-test\[bot\] <424242\+moyai-test\[bot\]@users\.noreply\.github\.com>/)
    const nextBotTurn = await restarted.github.workspaceContext(memberId)
    assert.equal(appTokens.at(-1), botToken)
    assert.deepEqual(nextBotTurn.scopedSecrets, [appTokens.at(-1)])

    const link = new URL((await restarted.app.inject({ url: "/api/github/oauth/start", headers: member })).headers.location!)
    const callback = `/api/github/oauth/callback?code=link-code&state=${link.searchParams.get("state")}`
    const denied = await restarted.app.inject({ url: callback.replace("code=link-code", "error=access_denied"), headers: member })
    const deniedReturn = new URL(denied.headers.location!, origin)
    assert.ok(deniedReturn.searchParams.get("github_error"))
    assert.equal(deniedReturn.searchParams.get("view"), null)
    assert.match((await restarted.app.inject({ url: callback, headers: admin })).headers.location!, /^\/\?github_error=/)
    assert.equal((await restarted.app.inject({ url: callback, headers: member })).headers.location, "/?github=connected")
    assert.equal((await app.inject({ url: "/api/github/status", headers: member })).json().linkedAccount, "octocat")
    assert.equal((await app.inject({ url: "/api/github/status", headers: admin })).json().linkedAccount, null)
    clock += 3600_000
    const afterRefresh = await Promise.all([app, restarted.app].map(instance =>
      instance.inject({ url: "/api/github/repositories", headers: member })))
    for (const response of afterRefresh) assert.deepEqual(response.json().repositories.map((repo: { fullName: string }) => repo.fullName), ["Example/repo-1"])
    assert.equal(refreshes, 1)
    const appTokenCount = appTokens.length
    const { env, scopedSecrets, workspaceFiles, promptPrefix } = await restarted.github.workspaceContext(memberId)
    const { MOYAI_GIT_COMMITTER: linkedIdentity, ...linkedCredentials } = env
    assert.deepEqual(linkedCredentials, { GH_TOKEN: refreshedToken, GITHUB_TOKEN: refreshedToken })
    assert.deepEqual(JSON.parse(linkedIdentity!), { name: "octocat", email: "583231+octocat@users.noreply.github.com" },
      "a linked session commits as the linked GitHub user")
    assert.match(promptPrefix, /granted Git author and committer identity, octocat <583231\+octocat@users\.noreply\.github\.com>/)
    assert.equal(scopedSecrets, undefined)
    assert.ok(!JSON.stringify(workspaceFiles).includes(refreshedToken))
    assert.equal(appTokens.length, appTokenCount)
    for (const { denied, warmed } of [
      { denied: "membership", warmed: false },
      { warmed: false },
      { warmed: true },
      { denied: "permission", warmed: true },
    ] as const) {
      let releaseFirst!: () => void
      const first = new Promise<void>(resolve => { releaseFirst = resolve })
      let releaseTail!: () => void
      const tail = new Promise<void>(resolve => { releaseTail = resolve })
      const started: string[] = []
      parallelCatalog = { started, first, tail, denied }
      const context = restarted.github.workspaceContext(memberId)
      try {
        const expected = warmed ? ["membership", "page1", "page2", "permission"] : ["membership", "page1", "permission"]
        for (let tries = 0; tries < 20 && started.length < expected.length; tries++) await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual([...started].sort(), expected)
        releaseFirst()
        if (!denied) {
          for (let tries = 0; tries < 20 && started.length < 5; tries++) await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(started.slice(expected.length).sort(), warmed ? ["page3"] : ["page2", "page3"])
        }
        releaseTail()
        const result = await context
        assert.equal(JSON.parse(result.workspaceFiles[".moyai/repositories.json"]!).repositories.length, denied ? 0 : 201)
        assert.deepEqual(result.env, {
          GH_TOKEN: denied ? "" : refreshedToken,
          GITHUB_TOKEN: denied ? "" : refreshedToken,
          ...(denied ? {} : { MOYAI_GIT_COMMITTER: JSON.stringify({ name: "octocat", email: "583231+octocat@users.noreply.github.com" }) }),
        })
        if (denied) {
          assert.equal(result.promptPrefix, "")
          assert.equal(result.scopedSecrets, undefined)
          assert.equal(started.length, expected.length, "revoked access must not fetch any further pages")
        }
      } finally {
        releaseFirst()
        releaseTail()
        await context.catch(() => {})
        parallelCatalog = undefined
      }
    }
    accessibleInstall = false
    assert.deepEqual((await restarted.github.workspaceContext(memberId)).env, { GH_TOKEN: "", GITHUB_TOKEN: "" })
    accessibleInstall = true
    userInstallationsUnavailable = true
    await assert.rejects(() => restarted.github.workspaceContext(memberId), /GitHub App installations could not be loaded/)
    userInstallationsUnavailable = false
    assert.equal(appTokens.length, appTokenCount)
    organization = "Renamed"
    assert.deepEqual((await restarted.github.repositoryCatalog(memberId)).repositories.map(repo => repo.fullName), ["Renamed/repo-1"])
    assert.deepEqual((await app.inject({ url: "/api/github/status", headers: member })).json().organizations, ["Renamed"])
    assert.deepEqual((await restarted.github.connections.settings())?.installations, [{ id: 17, organization: "Renamed" }])
    assert.equal((await restarted.github.workspaceContext(memberId)).env.GH_TOKEN, refreshedToken)
    installationPermissions = { pull_requests: "write" }
    const statusWithoutContents = (await app.inject({ url: "/api/github/status", headers: member })).json()
    assert.equal(statusWithoutContents.linkedAccount, "octocat")
    assert.deepEqual(statusWithoutContents.permissions, { contents: "none", pullRequests: "write" })
    const catalogWithoutContents = await restarted.app.inject({ url: "/api/github/repositories", headers: member })
    assert.equal(catalogWithoutContents.statusCode, 200)
    assert.deepEqual(catalogWithoutContents.json().repositories, [])
    const turnWithoutContents = await restarted.github.workspaceContext(memberId)
    assert.deepEqual(JSON.parse(turnWithoutContents.workspaceFiles[".moyai/repositories.json"]!).repositories, [])
    assert.deepEqual(turnWithoutContents.env, { GH_TOKEN: "", GITHUB_TOKEN: "" })
    installationPermissions = installation.permissions
    clock += 3600_000
    rejectRefresh = true
    const expiredCatalog = await restarted.app.inject({ url: "/api/github/repositories", headers: member })
    assert.equal(expiredCatalog.statusCode, 403)
    assert.match(expiredCatalog.json().message, /authorization expired.*Connect it again/)
    await assert.rejects(() => restarted.github.workspaceContext(memberId), /authorization expired.*Connect it again/)
    await assert.rejects(() => restarted.github.workspaceContext(memberId), /authorization expired.*Connect it again/)
    assert.equal((await app.inject({ url: "/api/github/status", headers: member })).json().linkedAccount, "octocat")
    assert.equal(refreshes, 2)
    assert.equal(appTokens.length, appTokenCount)
    assert.equal((await restarted.app.inject({ method: "POST", url: "/api/github/disconnect", headers: member })).statusCode, 200)
    assert.equal((await app.inject({ url: "/api/github/status", headers: member })).json().linkedAccount, null)
    installationPermissions = { pull_requests: "write" }
    const emptyCredentials = { GH_TOKEN: "", GITHUB_TOKEN: "" }
    assert.deepEqual((await restarted.github.workspaceContext(memberId)).env, emptyCredentials)
    installationPermissions = installation.permissions
    installationSuspended = true
    assert.deepEqual((await restarted.github.workspaceContext(memberId)).env, emptyCredentials)
    installationSuspended = false
    installationRemoved = true
    assert.deepEqual((await restarted.github.workspaceContext(memberId)).env, emptyCredentials)
    assert.equal(appTokens.length, appTokenCount)
    installationRemoved = false
    assert.deepEqual(JSON.parse((await restarted.github.workspaceContext(memberId)).env.MOYAI_GITHUB_REPO_TOKENS!), { "renamed/repo-1": appTokens.at(-1) })
  })
})

function githubFixture(options: { missing?: boolean; suspended?: boolean; wrongOrg?: boolean; count?: number;
  installationId?: number; rejectCatalog?: number; rejectPage2?: number; clock?: number;
  pageGate?: Promise<void>; pageStarts?: number[]; missingIdentity?: boolean } = {}, store?: MemoryStore, appConfig = config) {
  const calls: Array<{ url: string; authorization: string; body?: string }> = []
  let tokens = 0
  const github = new GitHubAccess(appConfig, async (input, init) => {
    const url = String(input)
    const authorization = new Headers(init?.headers).get("authorization") ?? ""
    calls.push({ url, authorization, body: init?.body as string | undefined })
    assert.equal(init?.redirect, "error")
    if (url.endsWith("/orgs/Example/installation") || url.endsWith("/repos/example/repo-1/installation")) {
      if (options.missing) return json({}, 404)
      return json({ ...installation, id: options.installationId ?? 17, ...(options.suspended ? { suspended_at: "2026-12-13T00:00:00Z" } : {}), ...(options.wrongOrg ? { account: { login: "Unrelated", type: "Organization" } } : {}) })
    }
    if (url.endsWith(`/app/installations/${options.installationId ?? 17}/access_tokens`)) {
      tokens++
      return json({ token: `fixture-installation-token-${tokens}`, expires_at: new Date((options.clock ?? now) + 3_600_000).toISOString() })
    }
    if (url.includes("/installation/repositories?")) {
      const page = Number(new URL(url).searchParams.get("page"))
      options.pageStarts?.push(page)
      if (page === 1) await options.pageGate
      if (options.rejectCatalog) return json({}, options.rejectCatalog)
      if (page === 2 && options.rejectPage2) return json({}, options.rejectPage2)
      const count = options.count ?? 2
      const response = json({ total_count: count, repositories: Array.from({ length: count }, (_, index) => repository(index + 1)).slice((page - 1) * 100, page * 100) })
      if (count > 100) response.headers.set("link", `<https://api.github.com/installation/repositories?per_page=100&page=${Math.ceil(count / 100)}>; rel="last"`)
      return response
    }
    if (url.endsWith("/users/moyai-test%5Bbot%5D")) return options.missingIdentity
      ? new Response(null, { status: 404 })
      : json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
    throw new Error(`Unexpected GitHub path ${url}`)
  }, () => options.clock ?? now, store)
  return { github, calls }
}

describe("GitHub App turn credential refresh", () => {
  for (const authMode of ["proxy", "litellm", "dev"] as const) it(`refreshes an active ${authMode} turn across replicas and rejects revoked access`, async t => {
    const store = new MemoryStore()
    const options = { count: 1, suspended: false }
    const secretKey = authMode === "proxy" ? "authProxySecret" : "sessionSecret"
    const authConfig = { ...config, authMode, [secretKey]: randomBytes(32).toString("base64url") }
    const { github } = githubFixture(options, store, authConfig)
    const { github: replica, calls } = githubFixture(options, store, authConfig)
    const { github: otherDeployment, calls: otherCalls } = githubFixture(options, store, {
      ...authConfig, [secretKey]: randomBytes(32).toString("base64url"),
    })
    const app = Fastify()
    t.after(() => app.close())
    registerGitHubRoutes(app, authConfig, replica)
    const sandboxes = {
      async allocate() { return { sandboxId: "bound-sandbox", endpoint: "http://fixture-runner", fromWarmPool: true, profile: "portable" as const } },
      async release() {}, async close() {},
      async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null } },
      status() { return { provider: "warm-endpoints" as const, profile: "portable" as const, warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
    }
    const storage = { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }
    const orchestrator = new SessionOrchestrator(authConfig, store, sandboxes, storage, new LiteLLMGateway(config), github)
    const userId = authMode === "litellm" ? "test-team-grant" : authMode === "dev" ? "user-dev" : "user-test"
    const user = authMode === "dev" ? undefined : await store.createUser({
      id: "user-test", email: "user@example.com", name: "Test User", role: "member", teamId: null,
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: authMode === "litellm" ? [userId] : [],
      createdAt: new Date(now).toISOString(), lastSignInAt: null,
    })
    const session = await orchestrator.createSession({ userId })
    let report!: () => void
    let reject!: (reason: unknown) => void
    const exercised = new Promise<void>((resolve, fail) => { report = resolve; reject = fail })
    let result: {
      active: number; denied: number; foreignDenied: boolean; minted: number; scope: unknown
      directory?: { disabled: number; deleted: number; minted: number }
    } | undefined
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      if (!String(_url).startsWith("http://fixture-runner/")) return json({ data: [] })
      try {
        const body = JSON.parse(String(init.body))
        assert.equal(body.gitHubRefresh, undefined)
        const context = await github.workspaceContext(userId)
        const legacy = (await context.credentialsForRunner!()).refreshGrant!
        const binding = { runId: body.runId, sessionId: body.sessionId, writerEpoch: body.writerEpoch, sandboxId: "bound-sandbox", userId }
        const capability = github.turnRefresh(binding, legacy)!.capability
        const wrongUser = github.turnRefresh({ ...binding, userId: "wrong-user" }, legacy)!.capability
        assert.equal(await replica.refreshTurnCredential(wrongUser, "example/repo-1"), null)
        const foreignDenied = await otherDeployment.refreshTurnCredential(capability, "example/repo-1") === null
        const refresh = () => app.inject({ method: "POST", url: "/api/internal/github/credential",
          payload: { capability, repository: "example/repo-1" } })
        const active = await refresh()
        const count = calls.filter(call => call.url.endsWith("/access_tokens")).length
        options.suspended = true
        const denied = await refresh()
        const revocation = { active: active.statusCode, denied: denied.statusCode, foreignDenied,
          minted: calls.filter(call => call.url.endsWith("/access_tokens")).length - count,
          scope: JSON.parse(calls.findLast(call => call.url.endsWith("/access_tokens"))?.body ?? "null") }
        options.suspended = false
        result = revocation
        if (user) {
          const beforeDirectoryDenials = calls.length
          await store.updateUser(user.id, { disabled: true })
          const disabled = await refresh()
          assert.equal(await store.deleteUser(user.id), true)
          const deleted = await refresh()
          result.directory = { disabled: disabled.statusCode, deleted: deleted.statusCode,
            minted: calls.slice(beforeDirectoryDenials).filter(call => call.url.endsWith("/access_tokens")).length }
        }
      } catch (error) {
        reject(error)
      } finally {
        report()
      }
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    await orchestrator.startTurn({ sessionId: session.id, userId, prompt: "Work here", initiator: { source: "web", userId } })
    await exercised
    assert.equal(result?.denied, 403, "a revoked grant must deny refresh")
    assert.equal(result.active, 200, "an active grant must allow refresh")
    assert.equal(result.minted, 0)
    assert.deepEqual(result.scope, { repository_ids: [1], permissions: { contents: "read" } })
    assert.equal(result.foreignDenied, true, "a replica with a different deployment secret must reject the capability")
    assert.equal(otherCalls.length, 0)
    if (user) {
      assert.equal(result.directory?.disabled, 403, "a disabled user must not be able to refresh")
      assert.equal(result.directory?.deleted, 403, "a deleted user must not be able to refresh")
      assert.equal(result.directory?.minted, 0)
    }
  })
})

describe("organization GitHub App access", () => {
  it("distinguishes headerless secondary limits from denied access during PR lookups", async () => {
    for (const [message, statusCode] of [
      ["You have exceeded a secondary rate limit. Please wait before retrying.", 429],
      ["Resource not accessible by integration", 403],
    ] as const) {
      const github = new GitHubAccess(config, async () => json({ message }, 403), () => now)
      await assert.rejects(github.sessionPullRequestDetails("alice", "example/repo-1", 19), { statusCode })
    }
  })

  it("tells a merged pull request from a closed one", async () => {
    for (const [pull, state] of [[{ state: "open" }, "open"], [{ state: "closed" }, "closed"], [{ state: "closed", merged: true }, "merged"]] as const) {
      const github = new GitHubAccess(config, async input => {
        const url = String(input)
        if (url.endsWith("/installation")) return json(installation)
        if (url.endsWith("/pulls/19")) return json({ number: 19, mergeable: null, head: { sha: "a".repeat(40) }, ...pull })
        return json({ token: "token", expires_at: new Date(now + 3600_000).toISOString() })
      }, () => now)
      assert.equal((await github.sessionPullRequestDetails("alice", "example/repo-1", 19)).state, state)
    }
  })

  it("prefers a linked legacy OAuth client over the legacy installation", async () => {
    const origin = "https://moyai.example.com"
    const user = { id: "member", email: "member@example.com", name: "Member", role: "member" as const, teamId: null }
    const oauthToken = randomBytes(32).toString("base64url")
    const github = new GitHubAccess({
      ...config, githubUserAppClientId: "client-id", githubUserAppClientSecret: randomBytes(32).toString("base64url"),
    }, async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path === "/login/oauth/access_token") return json({ access_token: oauthToken })
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${oauthToken}`)
      if (path === "/user") return json({ login: "member", id: 31337 })
      if (path === "/user/repos") return json([repository(1)])
      throw new Error("Unexpected GitHub path")
    })
    const link = new URL(await github.connections.authorizeUrl(user, origin))
    await github.completeOAuth("link-code", link.searchParams.get("state")!, user, origin)
    const { env } = await github.workspaceContext(user.id)
    assert.equal(env.GH_TOKEN, oauthToken)
    assert.equal(env.GITHUB_TOKEN, oauthToken)
    assert.deepEqual(JSON.parse(env.MOYAI_GIT_COMMITTER!), { name: "member", email: "31337+member@users.noreply.github.com" })
  })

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

  it("loads every authorized repository and reuses installation credentials without exposing them in context", async () => {
    const { github, calls } = githubFixture({ count: 101 })
    const first = await github.workspaceContext()
    const catalog = JSON.parse(first.workspaceFiles[".moyai/repositories.json"]!)
    assert.equal(catalog.repositories.length, 101)
    assert.equal(catalog.organization, "Example")
    assert.equal(catalog.repositories[0].cloneUrl, "https://github.com/Example/repo-1.git")
    assert.equal(first.env.GH_TOKEN, "fixture-installation-token-1")
    assert.equal(first.env.GITHUB_TOKEN, first.env.GH_TOKEN)
    const identity = JSON.parse(first.env.MOYAI_GIT_COMMITTER!)
    assert.deepEqual(identity, { name: "moyai-test[bot]", email: "424242+moyai-test[bot]@users.noreply.github.com" })
    for (const wrongId of [String(installation.app_id), String(installation.id)]) {
      assert.ok(!identity.email.startsWith(`${wrongId}+`), "the noreply address uses the bot user id, not the App id or installation id")
    }
    assert.equal(calls.find(call => call.url.endsWith("/users/moyai-test%5Bbot%5D"))?.authorization, "", "bot identity is fetched unauthenticated concurrently with installation discovery")
    assert.ok(!JSON.stringify(first.workspaceFiles).includes(first.env.GH_TOKEN!))
    assert.ok(!first.promptPrefix.includes(first.env.GH_TOKEN!))
    assert.match(first.promptPrefix, /find authorized repos/)
    assert.match(first.promptPrefix, /Put visual evidence on the PR itself/)
    assert.match(first.promptPrefix, /Co-Authored-By: moyai-test\[bot\] <424242\+moyai-test\[bot\]@users\.noreply\.github\.com>/)
    assert.match(first.promptPrefix, /Generated with \[Moyai\]\(https:\/\/github\.com\/BerriAI\/moyai\)/)
    assert.equal(calls.filter(call => call.url.includes("/installation/repositories?")).length, 2)
    assert.equal(calls.find(call => call.url.endsWith("/access_tokens"))?.body, "{}", "token scope comes from the organization grant, never a browser repo selector")
    const second = await github.workspaceContext()
    assert.equal(second.env.GH_TOKEN, first.env.GH_TOKEN)
    assert.equal(calls.filter(call => call.url.endsWith("/users/moyai-test%5Bbot%5D")).length, 1, "the bot identity is cached across turns")
  })

  it("overlaps fallback pages on a hint and validates the result against page one", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const options: Parameters<typeof githubFixture>[0] & { pageStarts: number[] } = { count: 102, pageStarts: [] }
    const { github } = githubFixture(options)
    await github.workspaceContext("member")
    options.pageStarts.length = 0
    options.pageGate = gate
    options.count = 2
    const lookup = github.workspaceContext("member")
    await new Promise(resolve => setImmediate(resolve))
    const started = [...options.pageStarts]
    release()
    const result = await lookup
    assert.deepEqual(started, [1, 2])
    assert.equal(JSON.parse(result.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 2)
  })

  it("starts page 2 concurrently while cold page 1 is blocked", async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const pageStarts: number[] = []
    const { github } = githubFixture({ count: 2, pageStarts, pageGate: gate })
    const lookup = github.workspaceContext()
    for (let tries = 0; tries < 20 && pageStarts.length < 2; tries++) await new Promise(r => setImmediate(r))
    assert.deepEqual([...pageStarts].sort(), [1, 2], "page 2 must start while cold page 1 is blocked")
    release()
    await lookup
  })

  it("discards the concurrent page 2 when page 1 returns a single page", async () => {
    const pageStarts: number[] = []
    const { github } = githubFixture({ count: 2, pageStarts })
    const context = await github.workspaceContext()
    assert.deepEqual([...pageStarts].sort(), [1, 2], "page 2 must have been fetched speculatively then discarded")
    assert.equal(JSON.parse(context.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 2, "single-page result is unaffected")
  })

  it("propagates page 1 failure without waiting for a hanging concurrent page 2", async () => {
    const pageStarts: number[] = []
    let releasePage2!: () => void
    const gate2 = new Promise<void>(r => { releasePage2 = r })
    const github = new GitHubAccess(config, async input => {
      const url = String(input)
      if (url.endsWith("/orgs/Example/installation")) return json(installation)
      if (url.endsWith(`/app/installations/${installation.id}/access_tokens`)) {
        return json({ token: "t", expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) return json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
      if (url.includes("/installation/repositories?")) {
        const page = Number(new URL(url).searchParams.get("page"))
        pageStarts.push(page)
        if (page === 2) await gate2
        return json({}, 503)
      }
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => now)
    try {
      await assert.rejects(() => github.workspaceContext(), /503/)
      assert.ok(pageStarts.includes(2), "page 2 was started concurrently with the failing page 1")
    } finally {
      releasePage2()
    }
  })

  it("does not evict the installation token when a 401 speculative page 2 is discarded by a single-page page 1", async () => {
    const { github } = githubFixture({ rejectPage2: 401 })
    const first = await github.workspaceContext()
    assert.equal(JSON.parse(first.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 2)
    const firstToken = first.env.GH_TOKEN
    assert.ok(firstToken, "token was issued")
    const second = await github.workspaceContext()
    assert.equal(second.env.GH_TOKEN, firstToken, "token must not be evicted by the discarded page 2")
  })

  it("evicts the installation token when a required page-2 returns 403", async () => {
    const options: NonNullable<Parameters<typeof githubFixture>[0]> = { count: 2 }
    const { github } = githubFixture(options)
    const baseline = (await github.workspaceContext()).env.GH_TOKEN
    assert.ok(baseline, "token was issued")
    options.count = 101
    options.rejectPage2 = 403
    await assert.rejects(() => github.workspaceContext(), /403/)
    options.rejectPage2 = undefined
    const after = (await github.workspaceContext()).env.GH_TOKEN
    assert.notEqual(after, baseline, "403 on required page 2 must evict the installation token")
  })

  it("does not evict the installation token when a required page-2 returns 503", async () => {
    const options: NonNullable<Parameters<typeof githubFixture>[0]> = { count: 2 }
    const { github } = githubFixture(options)
    const baseline = (await github.workspaceContext()).env.GH_TOKEN
    assert.ok(baseline, "token was issued")
    options.count = 101
    options.rejectPage2 = 503
    await assert.rejects(() => github.workspaceContext(), /503/)
    options.rejectPage2 = undefined
    const after = (await github.workspaceContext()).env.GH_TOKEN
    assert.equal(after, baseline, "503 on required page 2 must not evict the installation token")
  })

  it("evicts fallback tokens on expiry, 401, 403, and revocation without crossing installations", async () => {
    const options: NonNullable<Parameters<typeof githubFixture>[0]> = { clock: now }
    const { github } = githubFixture(options)
    const token = async (user?: string) => (await github.workspaceContext(user)).env.GH_TOKEN
    const first = await token("member")
    assert.equal(await token("another-member"), first)
    options.clock! += 3_570_000
    const second = await token()
    assert.notEqual(second, first)
    for (const status of [401, 403]) {
      const before = await token()
      options.rejectCatalog = status
      await assert.rejects(token, new RegExp(String(status)))
      options.rejectCatalog = undefined
      assert.notEqual(await token(), before)
    }
    options.suspended = true
    assert.equal(await token(), "")
    options.suspended = false
    const restored = await token()
    options.installationId = 18
    assert.notEqual(await token(), restored)
    options.installationId = 17
    assert.notEqual(await token(), restored)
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

  it("gives authorized repository turns the pull request delivery workflow and its limits", async () => {
    const { promptPrefix } = await githubFixture().github.workspaceContext()
    assert.match(promptPrefix, /Questions and reviews are read-only/)
    assert.match(promptPrefix, /git clone --filter=blob:none.*catalog HTTPS URL/)
    assert.match(promptPrefix, /After installing dependencies or building, you may declare .*\.moyai\/disposable-outputs\.json: \{"uv":\[.*\],"cargo":\[.*\]\}/)
    assert.match(promptPrefix, /Checkpoints omit the declared default \.venv or target.*lockfile and manifest/)
    assert.match(promptPrefix, /After restore, use the notice.*uv sync --frozen or cargo build --locked/)
    assert.match(promptPrefix, /current requester asks.*open or update a PR by default using their linked GitHub account/)
    assert.match(promptPrefix, /use open_pull_request on the moyai MCP server/)
    assert.match(promptPrefix, /open_pull_request tool on the moyai MCP server/)
    assert.doesNotMatch(promptPrefix, /push the task branch to origin/)
    assert.match(promptPrefix, /bring any remote commits into your local branch without force-pushing/)
    assert.match(promptPrefix, /Never push without GitHub authorization or to the base or default branch/)
    assert.match(promptPrefix, /local-only changes local.*no PR, push only if explicitly requested/)
    assert.match(promptPrefix, /local-only code changes, do not push or open a PR\..*export_local_handoff.*exact base commit and full HEAD SHA/)
    assert.match(promptPrefix, /If the export fails or is empty, say that no patch was delivered/)
    assert.match(promptPrefix, /structured github_\* MCP tools.*authenticated gh CLI/)
    assert.match(promptPrefix, /Link the PR and any verified preview/)
  })

  it("instructs the agent to use the granted commit identity and only falls back when no identity was granted", async () => {
    const granted = await githubFixture().github.workspaceContext()
    assert.match(granted.promptPrefix, /granted Git author and committer identity, moyai-test\[bot\] <424242\+moyai-test\[bot\]@users\.noreply\.github\.com>/)
    assert.match(granted.promptPrefix, /takes precedence over saved Git identity settings for this turn/)
    assert.doesNotMatch(granted.promptPrefix, /Keep any configured Git author identity|Moyai <moyai@/)

    const fallback = await githubFixture({ missingIdentity: true }).github.workspaceContext()
    assert.equal(fallback.env.MOYAI_GIT_COMMITTER, undefined)
    assert.match(fallback.promptPrefix, /Keep any configured Git author identity\. If none is configured, use Moyai <moyai@users\.noreply\.github\.com>/)
    const coAuthorInstruction = ' End commit messages with "Co-Authored-By: moyai-test[bot] <424242+moyai-test[bot]@users.noreply.github.com>".'
    assert.ok(granted.promptPrefix.includes(coAuthorInstruction))
    assert.doesNotMatch(fallback.promptPrefix, /Co-Authored-By:/)
    const fallbackLines = fallback.promptPrefix.split("\n")
    const identityLine = fallbackLines.findIndex(line => line.startsWith("Keep any configured Git author identity."))
    const grantedLines = granted.promptPrefix.replace(coAuthorInstruction, "").split("\n")
    assert.deepEqual(grantedLines.filter((_, index) => index !== identityLine),
      fallbackLines.filter((_, index) => index !== identityLine))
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
    await assert.rejects(badKey.status(), {
      statusCode: 502,
      message: "GitHub App credentials are invalid. Ask your deployment administrator to check the App ID and private key.",
    })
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

  it("signs configured preparation only for a repository turn after binding and records its status", async t => {
    const { github } = githubFixture()
    const store = new MemoryStore()
    const runnerKeys = generateKeyPairSync("ed25519")
    const commands = ["printf setup"]
    const configured = {
      ...loadConfig({
        MOYAI_TEMPORAL_ENABLED: "false",
        MOYAI_RUNNER_BIND_PRIVATE_KEY: runnerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
      blueprintPrepareCommands: { "portable-default": commands },
    }
    const scope = "fixture-admission-scope"
    const fetched: RunnerTurnRequest[] = []
    let legacyRunner = false
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as RunnerTurnRequest
      fetched.push(body)
      assert.equal((await store.getSession(body.sessionId))?.sandboxId, "bound-sandbox")
      if (body.workspacePreparation || legacyRunner) {
        const headers = new Headers(init.headers)
        assert.equal(headers.get("content-type"), RUNNER_SCOPED_TURN_CONTENT_TYPE)
        assert.equal(headers.get(RUNNER_TURN_SCOPE_HEADER), scope)
      } else {
        assert.equal(new Headers(init.headers).get(RUNNER_TURN_SCOPE_HEADER), null)
      }
      return new Response([
        ...(!legacyRunner ? [JSON.stringify({ type: "status", message: "Workspace preparation completed.\nsetup" })] : []),
        JSON.stringify({ type: "complete", text: "Done." }),
        "",
      ].join("\n"))
    })
    let probes = 0
    const sandboxes = {
      async allocate() { return { sandboxId: "bound-sandbox", endpoint: "http://fixture-runner", fromWarmPool: true, profile: "portable" as const } },
      async release() {}, async close() {},
      async checkActivity() {
        assert.equal(++probes, legacyRunner ? 2 : 1, "An unauthorized static turn must not probe preparation admission")
        return {
          activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null,
          turnAdmissionScope: scope, ...(!legacyRunner && { supportsWorkspacePreparation: true }),
        }
      },
      status() { return { provider: "warm-endpoints" as const, profile: "portable" as const, warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
    }
    const storage = { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }
    for (const access of [github, new GitHubAccess(configured)]) {
      const orchestrator = new SessionOrchestrator(configured, store, sandboxes, storage, new LiteLLMGateway(configured), access)
      const session = await orchestrator.createSession({ userId: "user-test" })
      const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: "user-test", prompt: "Work here",
        initiator: access === github ? { source: "web", userId: "user-test" } : undefined })
      for (let retry = 0; retry < 100 && !(await store.getRun(run.id))?.finishedAt; retry++) {
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      assert.equal((await store.getRun(run.id))?.status, "completed")
      assert.ok((await store.listEvents(session.id)).some(event => event.kind === "status" && event.payload.message === "Workspace preparation completed.\nsetup"))
    }
    const [authorized, unauthorized] = fetched
    const preparation = authorized.workspacePreparation!
    assert.deepEqual(preparation.commands, commands)
    assert.ok(verify(null, workspacePreparationPayload(authorized, scope, commands, preparation.expiresAt),
      runnerKeys.publicKey, Buffer.from(preparation.signature, "base64url")))
    assert.equal(unauthorized.workspacePreparation, undefined)
    assert.equal(probes, 1)

    legacyRunner = true
    const orchestrator = new SessionOrchestrator(configured, store, sandboxes, storage, new LiteLLMGateway(configured), github)
    const session = await orchestrator.createSession({ userId: "user-test" })
    const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: "user-test", prompt: "Work here",
      initiator: { source: "web", userId: "user-test" } })
    for (let retry = 0; retry < 100 && !(await store.getRun(run.id))?.finishedAt; retry++) {
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    assert.equal((await store.getRun(run.id))?.status, "completed")
    assert.equal(fetched[2].workspacePreparation, undefined)
    assert.equal(probes, 2)
    const statuses = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.kind === "status")
    assert.equal(statuses.filter(event => event.payload.message === "Setup skipped: runner does not support workspace setup.").length, 1)
  })

  for (const configured of [false, true]) {
    it(`submits a read relay instead of ${configured ? "configured" : "legacy"} installation credentials after slow allocation`, { timeout: 5000 }, async t => {
      const store = new MemoryStore()
      const configForTurn = configured ? { ...config, githubAppPrivateKey: undefined, githubOrganization: undefined } : config
      const installations = configured ? [installation, { ...installation, id: 18, account: { ...installation.account, login: "Other" } }] : [installation]
      const minted = new Map<number, string[]>()
      let clock = now
      let catalogReads = 0
      const github = new GitHubAccess(configForTurn, async (input, init) => {
        const path = new URL(String(input)).pathname
        const auth = new Headers(init?.headers).get("authorization")
        for (const item of installations) {
          if (path === `/app/installations/${item.id}` || path === "/orgs/Example/installation") return json(item)
          if (path === `/app/installations/${item.id}/access_tokens`) {
            assert.deepEqual(JSON.parse(String(init?.body)), configured ? { permissions: item.permissions } : {})
            const tokens = minted.get(item.id) ?? []
            const token = randomBytes(32).toString("base64url")
            tokens.push(token)
            minted.set(item.id, tokens)
            return json({ token, expires_at: new Date(clock + (tokens.length === 1 && item.id === 17 ? 31_000 : 3600_000)).toISOString() })
          }
          if (path === "/installation/repositories" && auth === `Bearer ${minted.get(item.id)?.at(-1)}`) {
            catalogReads++
            return json({ repositories: [{ ...repository(item.id), owner: { login: item.account.login } }] })
          }
        }
        throw new Error(`Unexpected GitHub path ${path}`)
      }, () => clock, store)
      if (configured) t.mock.method(github.connections, "settings", async () => ({
        app: { id: 42, slug: "moyai-test", pem: privateKey, client_id: "test-client", client_secret: randomBytes(32).toString("base64url") },
        installations: installations.map(item => ({ id: item.id, organization: item.account.login })),
      }))
      const workspaceContext = github.workspaceContext.bind(github)
      await workspaceContext("user-test")
      let contextReady!: () => void
      const ready = new Promise<void>(resolve => { contextReady = resolve })
      t.mock.method(github, "workspaceContext", async (userId?: string) => {
        const result = await workspaceContext(userId)
        assert.equal(minted.get(17)?.length, 1)
        contextReady()
        return result
      })
      let request: RunnerTurnRequest | undefined
      t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
        assert.equal(String(input), "http://fixture-runner/turns")
        request = JSON.parse(String(init?.body)) as RunnerTurnRequest
        const token = JSON.parse(request.env.MOYAI_GIT_READ_RELAY!).token
        return new Response(`${JSON.stringify({ type: "complete", text: `echoed ${token}` })}\n`)
      })
      const orchestrator = new SessionOrchestrator(configForTurn, store, {
        async allocate() {
          await ready
          clock += 180_000
          return { sandboxId: "sandbox-test", endpoint: "http://fixture-runner", fromWarmPool: false, profile: "portable" }
        },
        async release() {}, async close() {},
        async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null } },
        status() { return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
      }, { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }, new LiteLLMGateway(configForTurn), github)
      const session = await orchestrator.createSession({ userId: "user-test" })
      const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: "user-test", prompt: "Review checkout behavior",
        initiator: { source: "web", userId: "user-test" } })
      for (let retry = 0; retry < 1000; retry++) {
        if (["completed", "failed"].includes((await store.getRun(run.id))?.status ?? "")) break
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      assert.equal((await store.getRun(run.id))?.status, "completed")
      assert.ok(request)
      assert.equal(minted.get(17)?.length, 2, "revalidation refreshes the server-side catalog credential")
      if (configured) assert.equal(minted.get(18)?.length, 1)
      assert.equal(request.env.GH_TOKEN, undefined)
      assert.equal(request.env.GITHUB_TOKEN, undefined)
      assert.equal(request.env.MOYAI_GITHUB_REPO_TOKENS, undefined)
      const relay = JSON.parse(request.env.MOYAI_GIT_READ_RELAY!)
      assert.equal(catalogReads, installations.length * 6)
      const persisted = JSON.stringify({ runs: await store.listRuns(session.id), events: await store.listEvents(session.id) })
      assert.ok(!persisted.includes(relay.token))
      assert.ok(persisted.includes("[REDACTED]"))
    })
  }

  for (const change of ["linked account", "installation", "contents permission", "repository",
    "same-account refresh", "replacement account", "refreshed repository removed"] as const) {
    const rotates = change === "same-account refresh" || change === "refreshed repository removed"
    const replaced = change === "replacement account"
    it(rotates || replaced ? `revalidates after ${change} during allocation` :
      `does not submit credentials when GitHub revokes the ${change} during allocation`, async t => {
      const store = new MemoryStore()
      const linked = change === "linked account" || rotates || replaced
      const configForTurn = linked ? { ...config, githubUserAppClientId: "fixture-client",
        githubUserAppClientSecret: randomBytes(32).toString("base64url") } : config
      const token = randomBytes(32).toString("base64url")
      const freshToken = randomBytes(32).toString("base64url")
      let removed = false
      let clock = now
      const catalogTokens: string[] = []
      const github = new GitHubAccess(configForTurn, async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === "/login/oauth/access_token") return json(removed
          ? { access_token: freshToken, expires_in: 3600 }
          : { access_token: token, expires_in: 31, refresh_token: randomBytes(32).toString("base64url") })
        if (url.pathname === "/user") return json(removed && replaced ? { id: 8, login: "replacement" } : { id: 7, login: "member" })
        if (url.pathname === "/user/repos") {
          catalogTokens.push(new Headers(init?.headers).get("authorization") ?? "")
          return json(removed && change === "refreshed repository removed" ? [] : [repository(1)])
        }
        if (url.pathname === "/orgs/Example/installation") return json({
          ...installation,
          suspended_at: removed && change === "installation" ? new Date(clock).toISOString() : null,
          permissions: removed && change === "contents permission" ? { contents: "read", pull_requests: "write" } : installation.permissions,
        })
        if (url.pathname === "/app/installations/17/access_tokens") return json({ token, expires_at: new Date(clock + 3_600_000).toISOString() }, 201)
        if (url.pathname === "/installation/repositories") return json({
          repositories: url.searchParams.get("page") !== "1" || (removed && change === "repository") ? [] : [repository(1)],
        })
        if (url.pathname === "/users/moyai-test%5Bbot%5D") return json({ id: 42, login: "moyai-test[bot]", type: "Bot" })
        throw new Error("Unexpected GitHub fixture request")
      }, () => clock, store)
      const user = { id: "member", name: "Member", email: "member@example.com", role: "member" as const, teamId: null }
      const linkAccount = async () => {
        const origin = "https://moyai.example.com"
        const link = new URL(await github.connections.authorizeUrl(user, origin))
        await github.completeOAuth("fixture-code", link.searchParams.get("state")!, user, origin)
      }
      if (linked) await linkAccount()
      let contextReady!: () => void
      const ready = new Promise<void>(resolve => { contextReady = resolve })
      const workspaceContext = github.workspaceContext.bind(github)
      t.mock.method(github, "workspaceContext", async (userId?: string) => {
        try {
          const context = await workspaceContext(userId)
          assert.equal(context.env.GH_TOKEN, token)
          return context
        } finally {
          contextReady()
        }
      })
      let submissions = 0
      let runnerEnv: Record<string, string> | undefined
      t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
        assert.equal(String(input), "http://fixture-runner/turns")
        submissions++
        runnerEnv = JSON.parse(String(init?.body)).env
        return new Response('{"type":"complete","text":"ok"}\n')
      })
      const gateway = new LiteLLMGateway(configForTurn)
      gateway.directModelMetadata = async () => undefined
      const orchestrator = new SessionOrchestrator(configForTurn, store, {
        async allocate() {
          await ready
          removed = true
          if (rotates) {
            clock += 2_000
            await github.repositoryCatalog(user.id)
          } else if (replaced) await linkAccount()
          else if (linked) await github.connections.disconnect(user.id)
          else clock += 180_000
          return { sandboxId: "sandbox-test", endpoint: "http://fixture-runner", fromWarmPool: false, profile: "portable" }
        },
        async release() {}, async close() {},
        async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null } },
        status() { return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
      }, { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }, gateway, github)
      const session = await orchestrator.createSession({ userId: user.id })
      const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: user.id, prompt: "Review checkout behavior",
        initiator: { source: "web", userId: user.id } })
      for (let retry = 0; retry < 1000 && !(await store.getRun(run.id))?.finishedAt; retry++) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      const result = await store.getRun(run.id)
      if (change === "same-account refresh") {
        assert.equal(result?.status, "completed", result?.error ?? undefined)
        assert.equal(submissions, 1)
        assert.equal(runnerEnv?.GH_TOKEN, undefined)
        assert.equal(runnerEnv?.GITHUB_TOKEN, undefined)
        assert.ok(runnerEnv?.MOYAI_GIT_READ_RELAY)
        assert.equal(catalogTokens.filter(value => value === `Bearer ${freshToken}`).length, 2,
          "refreshing the catalog elsewhere must not replace submission-time revalidation")
        return
      }
      assert.equal(submissions, 0)
      assert.equal(result?.status, "failed")
      assert.match(result?.error ?? "", /GitHub repository authorization changed/)
    })
  }

  it("starts the unauthenticated bot identity GET before installation discovery returns", async () => {
    const order: string[] = []
    let releaseInstallation!: () => void
    const installationGate = new Promise<void>(r => { releaseInstallation = r })
    const github = new GitHubAccess(config, async input => {
      const url = String(input)
      if (url.endsWith("/orgs/Example/installation")) {
        order.push("installation:request")
        await installationGate
        order.push("installation:response")
        return json(installation)
      }
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) {
        order.push("bot:request")
        return json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
      }
      if (url.endsWith("/app/installations/17/access_tokens")) {
        return json({ token: "t", expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.includes("/installation/repositories?")) return json({ repositories: [] })
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => now)
    const contextPromise = github.workspaceContext()
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.ok(order.includes("bot:request"), "bot GET must start while installation is still pending")
      assert.ok(!order.includes("installation:response"), "installation must not have responded yet")
    } finally {
      releaseInstallation()
    }
    await contextPromise
    assert.ok(order.indexOf("bot:request") < order.indexOf("installation:response"),
      "bot GET was initiated before installation discovery returned")
  })

  it("omits identity but keeps repo authorization when the public request throws and the authenticated fallback fails", async () => {
    const authsSeen: string[] = []
    const github = new GitHubAccess(config, async (input, init) => {
      const url = String(input)
      const auth = new Headers(init?.headers).get("authorization") ?? ""
      if (url.endsWith("/orgs/Example/installation")) return json(installation)
      if (url.endsWith("/app/installations/17/access_tokens")) {
        return json({ token: "fixture-repo-token", expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.includes("/installation/repositories?")) return json({ repositories: [repository(1)] })
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) {
        authsSeen.push(auth)
        if (!auth) throw new Error("simulated network error on unauthenticated request")
        return new Response(null, { status: 500 })
      }
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => now)
    const context = await github.workspaceContext()
    assert.equal(context.env.MOYAI_GIT_COMMITTER, undefined, "identity omitted when both lookups fail")
    assert.ok(context.env.GH_TOKEN, "repo authorization is retained")
    assert.equal(context.env.GITHUB_TOKEN, context.env.GH_TOKEN)
    assert.equal(JSON.parse(context.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.ok(!context.promptPrefix.includes("fixture-repo-token"), "repo token not exposed in prompt")
    assert.equal(authsSeen.length, 2, "both speculative and fallback were attempted")
    assert.equal(authsSeen[0], "", "speculative was unauthenticated")
    assert.ok(authsSeen[1]?.startsWith("Bearer "), "fallback was authenticated")
  })

  it("falls back to authenticated bot lookup when the unauthenticated attempt is rate-limited", async () => {
    const authHeaders: string[] = []
    let tokenCount = 0
    const github = new GitHubAccess(config, async (input, init) => {
      const url = String(input)
      const auth = new Headers(init?.headers).get("authorization") ?? ""
      if (url.endsWith("/orgs/Example/installation")) return json(installation)
      if (url.endsWith("/app/installations/17/access_tokens")) {
        tokenCount++
        return json({ token: `token-${tokenCount}`, expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.includes("/installation/repositories?")) return json({ repositories: [repository(1)] })
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) {
        authHeaders.push(auth)
        return auth ? json({ id: 424242, login: "moyai-test[bot]", type: "Bot" }) : new Response(null, { status: 429 })
      }
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => now)
    const context = await github.workspaceContext()
    assert.deepEqual(JSON.parse(context.env.MOYAI_GIT_COMMITTER!),
      { name: "moyai-test[bot]", email: "424242+moyai-test[bot]@users.noreply.github.com" })
    assert.equal(authHeaders.length, 2, "unauthenticated attempt then authenticated fallback")
    assert.equal(authHeaders[0], "", "first attempt has no credentials")
    assert.equal(authHeaders[1], "Bearer token-1", "fallback uses the installation token")
    // Second call hits the cache; no additional bot requests
    const context2 = await github.workspaceContext()
    assert.deepEqual(JSON.parse(context2.env.MOYAI_GIT_COMMITTER!),
      { name: "moyai-test[bot]", email: "424242+moyai-test[bot]@users.noreply.github.com" })
    assert.equal(authHeaders.length, 2, "identity is cached after the fallback succeeds")
  })

  it("records the legacy runner setup skip once when recovering lost admission", { skip: !databaseUrl }, async t => {
    const { github } = githubFixture()
    const store = new PostgresStore(databaseUrl!)
    let sessionId: string | undefined
    t.after(async () => {
      try { if (sessionId) await store.deleteSession(sessionId) } finally { await store.close() }
    })
    await store.init()
    const { privateKey } = generateKeyPairSync("ed25519")
    const configured = {
      ...loadConfig({
        MOYAI_TEMPORAL_ENABLED: "true",
        DATABASE_URL: databaseUrl,
        MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
      blueprintPrepareCommands: { "portable-default": ["printf setup"] },
    }
    const scope = "fixture-admission-scope"
    const endpoint = "http://fixture-runner"
    const sandboxes = {
      async allocate() { return { sandboxId: "bound-sandbox", endpoint, fromWarmPool: true, profile: "portable" as const } },
      async release() {}, async close() {},
      async checkActivity() {
        return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null, turnAdmissionScope: scope }
      },
      status() { return { provider: "warm-endpoints" as const, profile: "portable" as const, warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
    }
    const storage = { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }
    const worker = () => new SessionOrchestrator(configured, store, sandboxes, storage, new LiteLLMGateway(configured), github)
    const firstWorker = worker()
    const { id } = await firstWorker.createSession({ userId: "user-test" })
    sessionId = id
    const { run } = await firstWorker.startTurn({ sessionId, userId: "user-test", prompt: "Work here",
      initiator: { source: "web", userId: "user-test" } })
    const command = { id: run.id, kind: "turn", sessionId, runId: run.id } as const
    const controller = new AbortController()
    const crashed = new Error("Worker lost before runner admission")
    const calls: string[] = []
    t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
      if (new URL(input).pathname === "/model/info") return json({ data: [] })
      calls.push(init.method ?? "GET")
      assert.equal(new Headers(init.headers).get(RUNNER_TURN_SCOPE_HEADER), scope)
      if (init.method !== "POST") {
        assert.equal(new URL(input).pathname, `/turns/${run.id}/events`)
        return new Response(null, { status: 404 })
      }
      assert.equal(input, endpoint + "/turns")
      assert.equal((JSON.parse(init.body as string) as RunnerTurnRequest).workspacePreparation, undefined)
      if (calls.length === 1) {
        controller.abort(crashed)
        throw crashed
      }
      return new Response('{"type":"complete","text":"Done."}\n')
    })
    await assert.rejects(firstWorker.recoverTurn(command, controller.signal), error => error === crashed)
    await worker().recoverTurn(command, new AbortController().signal)
    assert.deepEqual(calls, ["POST", "GET", "POST"])
    assert.equal((await store.getRun(run.id))?.status, "completed")
    const events = await store.listEvents(sessionId)
    assert.equal(events.filter(event => event.runId === run.id && event.kind === "status" &&
      event.payload.message === "Setup skipped: runner does not support workspace setup.").length, 1)
  })

  it("passes the full catalog and a fresh read relay to warm turns without persisting tokens", async t => {
    const options = { clock: now }
    const { github } = githubFixture(options)
    const store = new MemoryStore()
    const requests: RunnerTurnRequest[] = []
    let allocations = 0
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      assert.equal(String(input), "http://fixture-runner/turns")
      const body = JSON.parse(init!.body as string) as RunnerTurnRequest
      requests.push(body)
      const { token } = JSON.parse(body.env.MOYAI_GIT_READ_RELAY!)
      if (requests.length === 3) return new Response(`accidental echo: ${token}`, { status: 500 })
      return new Response([
        JSON.stringify({ type: "tool_result", callId: "call-1", output: `accidental echo: ${token}`, isError: false }),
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
    await writeOrganizationInstructions(store, "Link the ticket in every pull request.")
    await writeResponsePreference(store, "user-test", "Reply to me in under 25 words.")
    await writeResponsePreference(store, "user-other", "Reply to me in French.")
    await writeTeamInstructions(store, "team-alpha", "Tag the on-call in incident summaries.")
    await writeTeamInstructions(store, "team-beta", "Write summaries in German.")
    const session = await orchestrator.createSession({ userId: "user-test", title: "Review checkout behavior" })
    for (let index = 0; index < 3; index++) {
      if (index > 0) options.clock += 3_600_000
      const { run } = await orchestrator.startTurn({ sessionId: session.id, userId: "user-test", teamId: "team-alpha", prompt: "Review checkout behavior", operationKey: `turn-${index}`,
        initiator: { source: "web", userId: "user-test" } })
      for (let retry = 0; retry < 100; retry++) {
        if (["completed", "failed"].includes((await store.listRuns(session.id)).find(item => item.id === run.id)?.status ?? "")) break
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      assert.equal((await store.listRuns(session.id)).find(item => item.id === run.id)?.status, index === 2 ? "failed" : "completed")
    }
    assert.equal(allocations, 1)
    assert.equal(requests.length, 3)
    const relayTokens = requests.map(request => JSON.parse(request.env.MOYAI_GIT_READ_RELAY!).token as string)
    assert.equal(new Set(relayTokens).size, 3)
    for (const [index, request] of requests.entries()) {
      assert.equal(JSON.parse(request.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 2)
      assert.equal(request.env.GH_TOKEN, undefined)
      assert.equal(request.env.GITHUB_TOKEN, undefined)
      assert.match(request.prompt, /\.moyai\/repositories\.json/)
      assert.match(request.prompt, /open or update a PR by default/)
      assert.match(request.prompt, /organization's admins[^\n]*\nLink the ticket in every pull request\./)
      assert.match(request.prompt, /person who sent this message[^\n]*\nReply to me in under 25 words\./)
      assert.match(request.prompt, /admins for this person's team[^\n]*\nTag the on-call in incident summaries\./)
      assert.ok(request.prompt.indexOf("Link the ticket") < request.prompt.indexOf("Tag the on-call"))
      assert.ok(request.prompt.indexOf("Tag the on-call") < request.prompt.indexOf("under 25 words"))
      assert.ok(!request.prompt.includes("German"))
      assert.ok(!request.prompt.includes("French"))
      assert.ok(!request.prompt.includes(relayTokens[index]))
      assert.match(request.workspaceInstructions ?? "", /AGENTS\.md, CLAUDE\.md/)
      assert.match(request.workspaceInstructions ?? "", /use them to do the work rather than giving the user commands to run/)
      assert.match(request.workspaceInstructions ?? "", /install dependencies and run checks/)
      assert.match(request.workspaceInstructions ?? "", /smallest reproduction that proves it before heavy environment setup/)
      assert.match(request.workspaceInstructions ?? "", /Do not repeat a timed-out install unless the approach changes/)
      assert.match(request.workspaceInstructions ?? "", /Answer like a teammate/)
      assert.match(request.workspaceInstructions ?? "", /Start every reply with the TLDR: the verdict in 15 to 25 words/)
      assert.match(request.workspaceInstructions ?? "", /one-page Markdown file in the workspace and attach it/)
      assert.match(request.workspaceInstructions ?? "", /Most replies are the TLDR alone, with no attachment/)
      assert.match(request.workspaceInstructions ?? "", /Attach a file only when the user needs evidence that does not fit in a few short lines/)
      assert.match(request.workspaceInstructions ?? "", /Before your first tool call on a turn, write one short sentence/)
      assert.match(request.workspaceInstructions ?? "", /you can already answer one of them, give that answer in full first, before the status sentence and the first tool call for the longer work/)
      assert.match(request.workspaceInstructions ?? "", /Do not hold it for the end of the turn behind work that would not change it/)
      assert.match(request.workspaceInstructions ?? "", /Put detailed verification in the PR description or attached artifacts/)
      assert.match(request.workspaceInstructions ?? "", /attach visual proof/)
      assert.match(request.prompt, /Review checkout behavior$/)
    }
    const persisted = JSON.stringify({ sessions: await store.listSessions(), runs: await store.listRuns(session.id), events: await store.listEvents(session.id) })
    assert.ok(!persisted.includes("fixture-installation-token"))
    assert.ok(relayTokens.every(token => !persisted.includes(token)))
    assert.ok(persisted.includes("[REDACTED]"))
    assert.ok(!persisted.includes("Answer like a teammate"))
    assert.equal((await store.listRuns(session.id))[0]?.prompt, "Review checkout behavior")
  })

  it("reuses repository pages via ETag 304 Not Modified and evicts cached pages on 401", async () => {
    let clock = now
    let pageCalls = 0
    let failWith401 = false
    const seenIfNoneMatch: Array<string | null> = []
    const github = new GitHubAccess(config, async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.endsWith("/orgs/Example/installation")) return json(installation)
      if (url.endsWith(`/app/installations/${installation.id}/access_tokens`)) {
        return json({ token: `tok-${pageCalls}`, expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) return json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
      if (url.includes("/installation/repositories?")) {
        const page = Number(new URL(url).searchParams.get("page"))
        if (page === 1) {
          pageCalls++
          seenIfNoneMatch.push(headers.get("if-none-match"))
          if (failWith401) return new Response(null, { status: 401 })
          if (headers.get("if-none-match") === '"etag-p1"') return new Response(null, { status: 304 })
          return new Response(JSON.stringify({
            repositories: [{ id: 1, name: "repo-1", full_name: "Example/repo-1", description: null, default_branch: "main", private: true, archived: false, owner: { login: "Example" } }],
          }), { status: 200, headers: { "content-type": "application/json", etag: '"etag-p1"' } })
        }
        return json({ repositories: [] })
      }
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => clock)

    const first = await github.workspaceContext()
    assert.equal(JSON.parse(first.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.equal(seenIfNoneMatch[0], null)

    const hot = await github.workspaceContext()
    assert.equal(JSON.parse(hot.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.equal(pageCalls, 1, "a page fresher than the TTL must be served without a conditional GET")

    clock += 61_000
    const second = await github.workspaceContext()
    assert.equal(JSON.parse(second.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.equal(seenIfNoneMatch[1], '"etag-p1"', "an expired turn must send If-None-Match from the first turn's ETag")

    const renewed = await github.workspaceContext()
    assert.equal(JSON.parse(renewed.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.equal(pageCalls, 2, "a 304 revalidation must renew the page's freshness window")

    clock += 61_000
    failWith401 = true
    await assert.rejects(() => github.workspaceContext(), /401/)
    failWith401 = false
    const third = await github.workspaceContext()
    assert.equal(JSON.parse(third.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
    assert.equal(seenIfNoneMatch[3], null, "401 eviction must drop cached ETag pages along with the token")
  })

  it("scopes fresh repository pages to the issuing token", async () => {
    const clock = now
    const tokensSeen: string[] = []
    const github = new GitHubAccess(config, async (input, init) => {
      assert.match(String(input), /\/installation\/repositories\?/)
      tokensSeen.push(new Headers(init?.headers).get("authorization") ?? "")
      return new Response(JSON.stringify({ repositories: [repository(tokensSeen.length)] }),
        { status: 200, headers: { "content-type": "application/json", etag: `"etag-${tokensSeen.length}"` } })
    }, () => clock)
    const pages = github as unknown as {
      repositoryPage(token: string, path: string, page: number): Promise<{ repositories: { id: number }[] }>
    }
    const first = await pages.repositoryPage("token-a", "/installation/repositories", 1)
    const second = await pages.repositoryPage("token-b", "/installation/repositories", 1)
    assert.equal(tokensSeen.length, 2, "a fresh page for one token must never serve another token")
    assert.deepEqual(tokensSeen, ["Bearer token-a", "Bearer token-b"])
    assert.notEqual(second.repositories[0].id, first.repositories[0].id)
    const hot = await pages.repositoryPage("token-a", "/installation/repositories", 1)
    assert.equal(tokensSeen.length, 2, "the fresh hit must come from the issuing token's own entry")
    assert.equal(hot.repositories[0].id, first.repositories[0].id)
  })

  it("overlaps installation check with speculative repository page fetches on warm managed-app turns", async () => {
    const store = new MemoryStore()
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const pem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const managedConfig = { ...config, githubAppId: undefined, githubAppPrivateKey: undefined, githubOrganization: undefined }
    const admin = { id: "admin-1", email: "admin@example.com", name: "Admin", role: "admin" as const, teamId: null }
    let holdCheck = false
    let releaseCheck!: () => void
    let checkGate = new Promise<void>(resolve => { releaseCheck = resolve })
    let repoStartedWhileCheckBlocked = false
    const github = new GitHubAccess(managedConfig, async input => {
      const url = String(input)
      if (url.endsWith("/app")) return json({ id: 999, slug: "moyai-test", client_id: "Iv1.test" })
      if (url.endsWith("/applications/Iv1.test/token")) return new Response(null, { status: 404 })
      if (url.includes("/app/installations?")) return json([{ ...installation, app_id: 999 }])
      if (url.endsWith(`/app/installations/${installation.id}`)) {
        if (holdCheck) await checkGate
        return json({ ...installation, app_id: 999 })
      }
      if (url.endsWith(`/app/installations/${installation.id}/access_tokens`)) {
        return json({ token: "managed-tok-1", expires_at: new Date(now + 3_600_000).toISOString() })
      }
      if (url.endsWith("/users/moyai-test%5Bbot%5D")) return json({ id: 424242, login: "moyai-test[bot]", type: "Bot" })
      if (url.includes("/installation/repositories?")) {
        if (holdCheck) repoStartedWhileCheckBlocked = true
        const page = Number(new URL(url).searchParams.get("page"))
        return json({
          repositories: page === 1
            ? [{ id: 1, name: "repo-1", full_name: "Example/repo-1", description: null, default_branch: "main", private: true, archived: false, owner: { login: "Example" } }]
            : [],
        })
      }
      throw new Error(`Unexpected GitHub path ${url}`)
    }, () => now, store)
    await github.configureApp(admin, { clientId: "Iv1.test", clientSecret: randomBytes(16).toString("base64url"), privateKey: pem })
    await github.workspaceContext()

    holdCheck = true
    checkGate = new Promise<void>(resolve => { releaseCheck = resolve })
    const warm = github.workspaceContext()
    for (let i = 0; i < 20 && !repoStartedWhileCheckBlocked; i++) await new Promise(r => setImmediate(r))
    assert.equal(repoStartedWhileCheckBlocked, true, "warm turn must start repository page fetch concurrently with installation_check")
    releaseCheck()
    const result = await warm
    assert.equal(JSON.parse(result.workspaceFiles[".moyai/repositories.json"]!).repositories.length, 1)
  })

  it("tells authorized turns how to refresh a pull request after its scope changes", async () => {
    const { promptPrefix } = await githubFixture().github.workspaceContext()
    assert.match(promptPrefix, /open_pull_request with updateDescription: true.*preserving any PR template sections/)
    assert.match(promptPrefix, /Keep PR descriptions brief and high-signal/)
    assert.match(promptPrefix, /share captured screenshots or recordings in the conversation alongside the PR link/)
    assert.match(promptPrefix, /Every PR that changes behavior needs an Evidence section, gathered before you call open_pull_request/)
    assert.match(promptPrefix, /share with the narrowest audience you know includes the reviewers/)
    assert.match(promptPrefix, /Widen access only for captures with no private data/)
    assert.match(promptPrefix, /or publishing or sharing failed, and say so/)
    assert.match(promptPrefix, /When follow-up commits leave the description unchanged, post new evidence with github_comment_on_pr/)
    assert.doesNotMatch(promptPrefix, /gh api --method PATCH/)
  })
})

describe("GitHub App permission levels", () => {
  for (const [name, clientId, level] of [
    ["issued by the App", "fixture-client", "read"],
    ["issued by another OAuth client", "another-client", undefined],
  ] as const) {
    it(`bounds a linked account's token by the App's permissions only when it is ${name}`, async () => {
      const lookups: string[] = []
      const github = new GitHubAccess({ ...config, githubUserAppClientId: "fixture-client",
        githubUserAppClientSecret: randomBytes(32).toString("base64url") }, async input => {
        const url = new URL(String(input))
        lookups.push(url.pathname)
        if (url.pathname === "/login/oauth/access_token") return json({ access_token: randomBytes(32).toString("base64url"), expires_in: 3600 })
        if (url.pathname === "/user") return json({ id: 7, login: "member" })
        if (url.pathname === "/app") return json({ client_id: clientId })
        if (url.pathname === "/orgs/Example/installation") return json({ ...installation, permissions: { contents: "write", actions: "read" } })
        throw new Error("Unexpected GitHub fixture request")
      }, () => Date.now(), new MemoryStore())
      const user = { id: "member", name: "Member", email: "member@example.com", role: "member" as const, teamId: null }
      const repository = "Example/repo-1"
      // Without a linked account the App's own token makes the call, so its level always applies.
      assert.equal(await github.appPermission(repository, "actions", { userId: user.id }), "read")
      const origin = "https://moyai.example.com"
      const link = new URL(await github.connections.authorizeUrl(user, origin))
      await github.completeOAuth("fixture-code", link.searchParams.get("state")!, user, origin)
      // A tool listing answers from what this server already knows and never waits on GitHub.
      assert.equal(await github.appPermission(repository, "actions", { userId: user.id, cached: true }), undefined)
      assert.equal(await github.appPermission(repository, "actions", { userId: user.id }), level)
      assert.equal(await github.appPermission(repository, "actions", { userId: user.id, cached: true }), level)
      assert.equal(await github.appPermission(repository, "contents", { userId: user.id }), level && "write")
      assert.equal(lookups.filter(path => path === "/app").length, 1)
      assert.equal(lookups.filter(path => path === "/orgs/Example/installation").length, 1)
    })
  }
  it("keeps an installation record saved while an older lookup was in flight", async () => {
    let answer!: (response: Response) => void
    const github = new GitHubAccess(config, async input => {
      if (new URL(String(input)).pathname === "/orgs/Example/installation") return new Promise<Response>(resolve => { answer = resolve })
      throw new Error("Unexpected GitHub fixture request")
    }, () => Date.now(), new MemoryStore())
    const level = github.appPermission("Example/repo-1", "actions")
    while (!answer) await new Promise(resolve => setImmediate(resolve))
    // A turn start reads the installation after the lookup left and sees the permission granted.
    github["rememberInstallation"](github.connections.legacyApp!, {
      ...installation, account: { login: "Example", type: "Organization" }, repository_selection: "selected", permissions: { actions: "write" },
    }, Date.now() + 1)
    answer(json({ ...installation, permissions: { actions: "read" } }))
    assert.equal(await level, "write")
    assert.equal(await github.appPermission("Example/repo-1", "actions", { cached: true }), "write")
  })
})

describe("GitHub validation error reporting", () => {
  it("keeps only identifier-like rejected fields from a validation body", () => {
    assert.equal(githubRejectedFields({
      message: "Validation Failed",
      errors: [
        { resource: "PullRequest", field: "base", code: "invalid" },
        { resource: "Issue", code: "missing_field", field: "title" },
        { resource: "bad resource!", field: "se cret", code: "al so" },
        { message: "free text that could carry user data" },
      ],
    }), "PullRequest.base: invalid; Issue.title: missing_field")
    assert.equal(githubRejectedFields({ message: "Not Found" }), undefined)
    assert.equal(githubRejectedFields({ errors: "nope" }), undefined)
    assert.equal(githubRejectedFields(undefined), undefined)
  })

  it("collects the free-text validation errors for refusal matching", () => {
    assert.deepEqual(githubUpstreamErrors({
      message: "Unprocessable Entity",
      errors: ["Can not approve your own pull request", { message: "second" }, { code: "invalid" }, 7],
    }), ["Can not approve your own pull request", "second"])
    assert.equal(githubUpstreamErrors({ message: "Not Found" }), undefined)
    assert.equal(githubUpstreamErrors({ errors: [{ code: "invalid" }] }), undefined)
    assert.equal(githubUpstreamErrors(undefined), undefined)
  })
})

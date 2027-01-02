import { describe, it } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import fastifyCookie from "@fastify/cookie"
import fastifyCors from "@fastify/cors"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { registerAuthRoutes } from "../routes/auth.js"
import { MemoryStore } from "../db/store.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"
import { Accounts } from "./accounts.js"
import { applicationOrigin, createAuthenticator, registerProxyApiAuthentication, registerProxyOriginProtection, signSessionToken, validateDeploymentAuth } from "./auth.js"

const proxySecret = "test-only-proxy-secret-with-at-least-32-characters"
const proxyConfig = () => loadConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: proxySecret, GITHUB_ORGANIZATION: "example-org" })
async function proxyApp(config = proxyConfig()) {
  const app = Fastify()
  await app.register(fastifyCookie)
  const accounts = new Accounts(config, new MemoryStore())
  registerProxyApiAuthentication(app, config, createAuthenticator(config, accounts))
  registerAuthRoutes(app, config, { accounts })
  return app
}

describe("verified proxy authentication", () => {
  it("uses the configured proxy team and the directory role for harness restrictions", async t => {
    const store = new MemoryStore()
    const previousConfig = { ...proxyConfig(), checkpointStorage: "local" as const, temporalEnabled: false }
    const headers = { "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "reviewer@example.com" }
    const previous = await createServer({ config: previousConfig, store })
    let sessionId: string
    let userId: string
    try {
      const created = await previous.app.inject({
        method: "POST", url: "/api/sessions", headers, payload: { harnessId: "codex" },
      })
      assert.equal(created.statusCode, 201, created.body)
      const session = await store.getSession(created.json().session.id)
      assert.ok(session)
      assert.equal(session.teamId, "github-org:example-org")
      sessionId = session.id
      userId = session.userId
      assert.ok(await store.updateUser(userId, { role: "admin" }))
    } finally {
      await previous.close()
    }

    const updated = await createServer({ config: { ...previousConfig, githubOrganization: "new-org" }, store })
    t.after(() => updated.close())
    await store.putSetting(DISABLED_HARNESSES_KEY, {
      roleRules: [{ teamId: "github-org:new-org", role: "admin", disabledHarnessIds: ["codex"] }],
    })
    const catalog = await updated.app.inject({ url: "/api/harnesses", headers })
    assert.equal(catalog.statusCode, 200, catalog.body)
    assert.ok(!catalog.json().harnesses.some((harness: { id: string }) => harness.id === "codex"))
    for (const [url, payload] of [
      ["/api/sessions", { harnessId: "codex" }],
      [`/api/sessions/${sessionId}/messages`, { content: "continue" }],
    ] as const) {
      const rejected = await updated.app.inject({ method: "POST", url, headers, payload })
      assert.equal(rejected.statusCode, 400, rejected.body)
      assert.match(rejected.json().error, /disabled for your role on this team/)
    }
    assert.equal((await store.getUser(userId))?.teamId, "github-org:example-org")
    assert.deepEqual(await store.listRuns(sessionId), [])
  })

  it("protects API routes globally while leaving health and auth discovery public", async () => {
    const app = await proxyApp()
    app.route({ method: ["GET", "POST"], url: "/api/catalog-without-local-guard", handler: async () => ({ data: "private" }) })
    try {
      for (const method of ["GET", "POST"] as const) {
        assert.equal((await app.inject({ method, url: "/api/catalog-without-local-guard" })).statusCode, 401)
        const allowed = await app.inject({ method, url: "/api/catalog-without-local-guard", headers: { "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "member@example.com" } })
        assert.equal(allowed.statusCode, 200)
      }
      assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200)
      assert.equal((await app.inject({ method: "HEAD", url: "/api/health" })).statusCode, 200)
      assert.equal((await app.inject({ method: "GET", url: "/api/auth/config" })).statusCode, 200)
      assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com" } })).statusCode, 401)
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com" }, headers: { "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "member@example.com" } })
      assert.equal(login.statusCode, 403)
      assert.equal(login.headers["set-cookie"], undefined)
    } finally { await app.close() }
  })

  it("lets the gh CLI relay authenticate its own run grant instead of a browser identity", async t => {
    const { app, close } = await createServer({
      config: { ...proxyConfig(), checkpointStorage: "local" as const, temporalEnabled: false }, store: new MemoryStore(),
    })
    t.after(() => close())
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      const sealed = await app.inject({
        method, url: "/api/internal/github/api/", headers: { authorization: "Bearer not-a-run-grant", "x-moyai-github-path": "/repos/example-org/repo-1" },
      })
      assert.equal(sealed.statusCode, 403, `${method} ${sealed.body}`)
      assert.deepEqual(sealed.json(), { message: "Forbidden" })
      assert.equal((await app.inject({ method, url: "/api/internal/github/api/repos/example-org/repo-1" })).statusCode, 401)
    }
  })

  it("requires the exact proxy secret and a valid asserted email", async () => {
    const app = await proxyApp()
    try {
      for (const headers of [
        {},
        { "x-moyai-user-email": "user@example.com" },
        { "x-moyai-auth-secret": "wrong", "x-moyai-user-email": "user@example.com" },
        { "x-moyai-auth-secret": proxySecret.replace("test", "fake"), "x-moyai-user-email": "user@example.com" },
        { "x-moyai-auth-secret": proxySecret },
        { "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "not-an-email" },
      ]) {
        const response = await app.inject({ method: "GET", url: "/api/me", headers })
        assert.equal(response.statusCode, 401)
      }
      const headers = { "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "User@Example.com", "x-moyai-user-role": "admin" }
      const response = await app.inject({ method: "GET", url: "/api/me", headers })
      assert.equal(response.statusCode, 200)
      const { user } = response.json()
      assert.equal(user.email, "user@example.com")
      assert.equal(user.role, "member")
      assert.equal(user.teamId, "github-org:example-org")
      assert.match(user.id, /^user-[a-f0-9]{32}$/)
      const normalized = (await app.inject({ method: "GET", url: "/api/me", headers: { ...headers, "x-moyai-user-email": "user@example.com" } })).json()
      assert.equal(normalized.user.id, user.id)
      const other = (await app.inject({ method: "GET", url: "/api/me", headers: { ...headers, "x-moyai-user-email": "other@example.com" } })).json()
      assert.notEqual(other.user.id, user.id)
    } finally { await app.close() }
  })

  it("does not accept legacy cookies or bearer tokens as a proxy identity", async () => {
    const app = await proxyApp()
    const token = signSessionToken({ id: "forged-admin", email: "attacker@example.com", name: "Attacker", role: "admin", teamId: "team-default" }, proxyConfig().sessionSecret)
    try {
      const cookie = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: `moyai_session=${token}` } })
      assert.equal(cookie.statusCode, 401)
      const bearer = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: `Bearer ${token}` } })
      assert.equal(bearer.statusCode, 401)
      const asserted = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: `moyai_session=${token}`, "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": "member@example.com" } })
      assert.equal(asserted.statusCode, 200)
      assert.equal(asserted.json().user.role, "member")
      assert.equal(asserted.json().user.email, "member@example.com")
    } finally { await app.close() }
  })

  it("refuses the development login in every non-development mode", async () => {
    for (const mode of ["proxy", "accounts", "local"]) {
      const app = Fastify()
      await app.register(fastifyCookie)
      const env = { MOYAI_AUTH_MODE: mode, MOYAI_AUTH_PROXY_SECRET: proxySecret }
      registerAuthRoutes(app, loadConfig(env))
      try {
        const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com", name: "Admin" } })
        assert.equal(response.statusCode, 403)
        assert.equal(response.headers["set-cookie"], undefined)
      } finally { await app.close() }
    }
  })

  it("rejects cross-origin API mutations, including simple form requests", async () => {
    const app = Fastify()
    const config = { ...proxyConfig(), publicUrl: "https://moyai.example.com" }
    await app.register(fastifyCors, { origin: applicationOrigin(config), credentials: true })
    registerProxyOriginProtection(app, config)
    app.route({ method: ["POST", "PUT", "PATCH", "DELETE", "GET"], url: "/api/test", handler: async () => ({ ok: true }) })
    app.post("/hooks/test", async () => ({ separateHookVerification: true }))
    try {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const foreign = await app.inject({ method, url: "/api/test", headers: { origin: "https://other.example.com" } })
        assert.equal(foreign.statusCode, 403)
        assert.notEqual(foreign.headers["access-control-allow-origin"], "https://other.example.com")
        assert.equal((await app.inject({ method, url: "/api/test", headers: { origin: "https://moyai.example.com" } })).statusCode, 200)
        assert.equal((await app.inject({ method, url: "/api/test" })).statusCode, 200)
      }
      const form = await app.inject({ method: "POST", url: "/api/test", headers: { origin: "https://other.example.com", "content-type": "application/x-www-form-urlencoded" }, payload: "action=start" })
      assert.equal(form.statusCode, 403)
      const read = await app.inject({ method: "GET", url: "/api/test", headers: { origin: "https://other.example.com" } })
      assert.equal(read.headers["access-control-allow-origin"], "https://moyai.example.com")
      // Hook verification has its own signature/bearer checks; it is not a browser API.
      assert.equal((await app.inject({ method: "POST", url: "/hooks/test" })).statusCode, 200)
    } finally { await app.close() }
  })

  it("rejects GitHub credentials without verified proxy authentication before startup", async () => {
    const github = { GITHUB_ORGANIZATION: "example-org", GITHUB_APP_ID: "123", GITHUB_APP_SLUG: "example-app", GITHUB_APP_PRIVATE_KEY: "test-key" }
    for (const mode of ["dev", "local", "accounts"]) {
      const env = { ...github, MOYAI_AUTH_MODE: mode }
      await assert.rejects(createServer({ config: loadConfig(env) }), /requires MOYAI_AUTH_MODE=proxy/)
    }
    await assert.rejects(createServer({ config: loadConfig({ ...github, MOYAI_AUTH_MODE: "proxy" }) }), /MOYAI_AUTH_PROXY_SECRET/)
    assert.throws(() => loadConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "too-short" }))
    assert.doesNotThrow(() => validateDeploymentAuth(loadConfig({ ...github, MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: proxySecret })))
    assert.doesNotThrow(() => validateDeploymentAuth(loadConfig({ MOYAI_AUTH_MODE: "dev" })))
  })

  it("takes roles from the directory, letting the first proxy user claim admin once", async () => {
    const app = await proxyApp()
    const as = (email: string) => ({ "x-moyai-auth-secret": proxySecret, "x-moyai-user-email": email, "x-moyai-user-role": "admin" })
    try {
      assert.equal((await app.inject({ method: "GET", url: "/api/auth/config" })).json().setupRequired, true)
      assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: as("admin@example.com") })).json().user.role, "member")
      assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup" })).statusCode, 401)

      const claimed = await app.inject({ method: "POST", url: "/api/auth/setup", headers: as("admin@example.com") })
      assert.equal(claimed.statusCode, 200)
      assert.equal(claimed.json().user.role, "admin")
      assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: as("admin@example.com") })).json().user.role, "admin")
      assert.equal((await app.inject({ method: "GET", url: "/api/auth/config" })).json().setupRequired, false)

      assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", headers: as("other@example.com") })).statusCode, 409)
      assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: as("other@example.com") })).json().user.role, "member")
    } finally {
      await app.close()
    }
  })
})

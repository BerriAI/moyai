import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { GitHubAccess } from "./github.js"

const origin = "https://moyai.example.com"
const user = { id: "member", email: "member@example.com", name: "Member", role: "member" as const, teamId: null }
const input = { path: "repositories/Example/project", repository: "Example/project", branch: "feature/docs",
  commit: "0".repeat(40), title: "Improve docs", body: "Describe the workflow." }
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const installation = { id: 17, app_id: 42, account: { login: "Example", type: "Organization" },
  repository_selection: "selected", permissions: { contents: "write", pull_requests: "write" } }

it("pushes with a repository-scoped grant and opens a draft as the linked user", async () => {
  const { github, scoped, calls } = await setup()
  await assert.rejects(github.openSessionPullRequest("another-user", input, async () => assert.fail()),
    /Connect your GitHub account/)
  const result = await github.openSessionPullRequest(user.id, input, async value => {
    assert.equal(value, scoped)
    calls.push("push")
  })
  assert.deepEqual(calls, ["repository", "installation", "grant", "push", "draft"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("reports permission and validation failures without exposing GitHub response bodies", async () => {
  for (const [status, validation, message] of [
    [401, "", /authorization expired or was revoked/],
    [403, "", /Check your repository write access/],
    [404, "", /GitHub App is installed/],
    [422, "No commits between main and feature/docs", /no commits to open a pull request/],
    [422, "", /Check the branch/],
  ] as const) {
    const { github, calls } = await setup(status, validation)
    await assert.rejects(github.openSessionPullRequest(user.id, input, async () => { calls.push("push") }), message)
    assert.deepEqual(calls, status === 422 ? ["repository", "installation", "grant", "push", "draft"] : ["repository"])
  }
  const { github, calls } = await setup()
  await assert.rejects(github.openSessionPullRequest(user.id, { ...input, branch: "main" }, async () => assert.fail()),
    /Create a feature branch/)
  assert.deepEqual(calls, ["repository"])
})

it("returns the existing PR on a retry without opening another", async () => {
  const { github, calls } = await setup(422, "A pull request already exists")
  const result = await github.openSessionPullRequest(user.id, input, async () => { calls.push("push") })
  assert.deepEqual(calls, ["repository", "installation", "grant", "push", "draft", "existing"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("accepts the active environment App installation even with an older stored App", async () => {
  const { github, scoped } = await setup(200, "", { storedApp: true })
  assert.equal((await github.connections.settings())?.app.id, 23)
  await github.openSessionPullRequest(user.id, input, async value => { assert.equal(value, scoped) })
  const wrongApp = await setup(200, "", { storedApp: true, installationAppId: 23 })
  await assert.rejects(wrongApp.github.openSessionPullRequest(user.id, input, async () => assert.fail()), /GitHub App is installed/)
})

async function setup(status = 200, validation = "", { storedApp = false, installationAppId = installation.app_id } = {}) {
  const token = randomBytes(32).toString("base64url")
  const scoped = randomBytes(32).toString("base64url")
  const calls: string[] = []
  const store = new MemoryStore()
  const config = {
    MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: origin,
    MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
    GITHUB_ORGANIZATION: "Example",
  }
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  if (storedApp) {
    const legacy = new GitHubAccess(loadConfig(config), fetch, undefined, store)
    await legacy.connections.saveApp({ ...user, role: "admin" }, async () => ({
      app: { id: 23, slug: "previous-app", client_id: "previous-client", client_secret: randomBytes(32).toString("base64url"), pem },
      installations: [{ id: 16, organization: "Example" }],
    }))
  }
  const github = new GitHubAccess(loadConfig({
    ...config,
    GITHUB_USER_APP_CLIENT_ID: "client-id", GITHUB_USER_APP_CLIENT_SECRET: randomBytes(32).toString("base64url"),
    GITHUB_APP_ID: "42", GITHUB_APP_SLUG: "moyai-test", GITHUB_APP_PRIVATE_KEY: pem,
  }), async (resource, init) => {
    switch (new URL(String(resource)).pathname) {
      case "/login/oauth/access_token": return Response.json({ access_token: token })
      case "/user": return Response.json({ login: "member" })
      case "/repos/Example/project":
        calls.push("repository")
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
        return status === 200 || status === 422 ? Response.json({
          id: 7, owner: { login: "Example" }, name: "project", description: null,
          default_branch: "main", private: true, archived: false, permissions: { push: true },
        }) : Response.json({}, { status })
      case "/repos/Example/project/installation":
        calls.push("installation")
        return Response.json({ ...installation, app_id: installationAppId })
      case "/app/installations/17/access_tokens":
        calls.push("grant")
        assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [7], permissions: { contents: "write" } })
        return Response.json({ token: scoped, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 })
      case "/repos/Example/project/pulls":
        if (init?.method === "GET") {
          calls.push("existing")
          const query = new URL(String(resource)).searchParams
          assert.equal(query.get("head"), "Example:feature/docs")
          assert.equal(query.get("base"), "main")
          assert.equal(query.get("state"), "open")
          assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${token}`)
          return Response.json([{ number: 19 }])
        }
        calls.push("draft")
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
        assert.equal(init?.method, "POST")
        assert.deepEqual(JSON.parse(String(init?.body)), {
          title: input.title, body: input.body, head: input.branch, base: "main", draft: true,
        })
        return status === 422 ? Response.json({ errors: [{ message: validation }] }, { status }) : Response.json({ number: 19 }, { status: 201 })
      default: throw new Error("Unexpected GitHub path")
    }
  }, undefined, store)
  const url = new URL(await github.connections.authorizeUrl(user, origin))
  await github.completeOAuth("link-code", url.searchParams.get("state")!, user, origin)
  return { github, scoped, calls }
}

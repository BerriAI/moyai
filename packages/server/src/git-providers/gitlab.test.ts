import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { GitRepoName, RunSchema, SessionSchema, type OpenSessionPullRequest } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { CredentialBroker } from "../credentials/broker.js"
import { SecretBox } from "../workspace/messages.js"
import { MemoryStore } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { registerGitProviderHook, registerGitProviderRoutes } from "../routes/git-providers.js"
import { signSessionToken } from "../auth/auth.js"
import { PullRequestEvents } from "../runtime/pr-review-loop.js"
import type { WatchEvent } from "../runtime/session-wakes.js"
import { GitHubProvider, githubWebhooks } from "./github.js"
import { GitLabProvider, gitlabWebhooks, normalizeGitLabUrl } from "./gitlab.js"
import { GitProviderRegistry, repoKey } from "./registry.js"
import { GitRouter } from "./router.js"

const HOST = "gitlab.example.com"
const PROJECT = "payments/core/api"
const KEY = `${HOST}/${PROJECT}`
const SHA = "a".repeat(40)
const NEXT = "b".repeat(40)
const user = { id: "alice", role: "member" } as AuthUser
const origin = "https://moyai.example.com"
const webhookSecret = randomBytes(24).toString("hex")

type Call = { method: string; path: string; auth: string | null; body: unknown }

async function gitlabFixture(options: { bot?: boolean; oauth?: boolean; configured?: boolean; now?: () => number } = {}) {
  const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
  const store = new MemoryStore()
  const calls: Call[] = []
  const state = {
    tokens: 0,
    projectPages: 1,
    failingPage: 0,
    project: {
      id: 7, path: "api", path_with_namespace: PROJECT, description: null, web_url: `https://${HOST}/${PROJECT}`,
      http_url_to_repo: `https://${HOST}/${PROJECT}.git`, default_branch: "main", visibility: "private", archived: false,
      permissions: { project_access: { access_level: 30 }, group_access: null },
    } as Record<string, unknown>,
    mergeRequests: [] as Record<string, unknown>[],
  }
  const mr = (iid: number, extra: Record<string, unknown> = {}) => ({
    iid, state: "opened", web_url: `https://${HOST}/${PROJECT}/-/merge_requests/${iid}`, target_branch: "main",
    sha: SHA, detailed_merge_status: "mergeable", source_project_id: 7, target_project_id: 7, ...extra,
  })
  const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    assert.equal(url.host, HOST)
    const method = init.method ?? "GET"
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined
    calls.push({ method, path: url.pathname + url.search, auth: new Headers(init.headers).get("authorization"), body })
    const project = `/api/v4/projects/${encodeURIComponent(PROJECT)}`
    if (url.pathname === "/oauth/token") {
      state.tokens++
      return Response.json({ access_token: `user-token-${state.tokens}`, refresh_token: `refresh-${state.tokens}`, expires_in: 7200 })
    }
    if (url.pathname === "/api/v4/user") {
      return Response.json(new Headers(init.headers).get("authorization") === "Bearer bot-token"
        ? { id: 99, username: "moyai-bot" } : { id: 1, username: "Alice.Dev" })
    }
    if (url.pathname === "/api/v4/projects" && method === "GET") {
      assert.ok(init.signal, "project listing runs during turn setup and needs a deadline")
      const page = Number(url.searchParams.get("page"))
      if (page === state.failingPage) return new Response("busy", { status: 503 })
      return Response.json([page === 1 ? state.project : { ...state.project, id: 7 + page, path_with_namespace: `${PROJECT}-${page}` }],
        { headers: { "x-next-page": page < state.failingPage ? String(page + 1) : (page < state.projectPages ? String(page + 1) : "") } })
    }
    if (url.pathname === project && method === "GET") return Response.json(state.project)
    if (url.pathname === `${project}/merge_requests` && method === "GET") {
      const branch = url.searchParams.get("source_branch")
      const target = url.searchParams.get("target_branch")
      return Response.json(state.mergeRequests.filter(item => item.source_branch === branch && (!target || item.target_branch === target)))
    }
    if (url.pathname === `${project}/merge_requests` && method === "POST") {
      const created = mr(12, { source_branch: body.source_branch, target_branch: body.target_branch, draft: /^draft:/i.test(body.title) })
      state.mergeRequests.push(created)
      return Response.json(created, { status: 201 })
    }
    if (url.pathname.startsWith(`${project}/merge_requests/`) && method === "GET") {
      return Response.json(mr(Number(url.pathname.split("/").pop()), { sha: NEXT }))
    }
    if (url.pathname.startsWith(`${project}/merge_requests/`) && method === "PUT") return Response.json(mr(12))
    if (url.pathname.startsWith(`${project}/repository/branches/`)) {
      return url.pathname.endsWith("/main") ? Response.json({ name: "main" }) : new Response("missing", { status: 404 })
    }
    assert.fail(`Unexpected GitLab request ${method} ${url.pathname}`)
  }) as typeof fetch
  const gitlab = new GitLabProvider(config, store, fetcher, options.now ?? Date.now)
  if (options.configured !== false) {
    await gitlab.admin.saveSettings({
      url: `https://${HOST}`,
      clientId: options.oauth === false ? null : "client-id",
      clientSecret: options.oauth === false ? null : "client-secret",
      botToken: options.bot ? "bot-token" : null,
    })
    await gitlab.admin.saveWebhookSecret(webhookSecret)
  }
  const link = async () => {
    if (!await store.getUser("alice")) {
      await store.createUser({
        id: "alice", email: "alice@example.test", name: "alice", role: "member", teamId: null, passwordHash: null,
        disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
      })
    }
    const authorize = new URL(await gitlab.authorizeUrl(user, origin))
    await gitlab.completeOAuth("code", authorize.searchParams.get("state")!, user, origin)
  }
  return { config, store, gitlab, calls, state, link, mr }
}

const input: OpenSessionPullRequest = {
  path: "repositories/payments/core/api", repository: KEY, branch: "feature/x", commit: SHA,
  title: "Add retries", body: "Retry on 502.",
}

describe("GitLab provider", () => {
  it("links a user through OAuth and indexes their login", async () => {
    const { gitlab, link, calls, store } = await gitlabFixture()
    const authorize = new URL(await gitlab.authorizeUrl(user, origin))
    assert.equal(authorize.origin, `https://${HOST}`)
    assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/api/gitlab/oauth/callback`)
    await assert.rejects(gitlab.completeOAuth("code", "forged", user, origin), /expired/)
    await assert.rejects(gitlab.completeOAuth("code", authorize.searchParams.get("state")!, { ...user, id: "mallory" }, origin), /expired/)
    await link()
    assert.deepEqual(await gitlab.status("alice"), {
      configured: true, host: HOST, url: `https://${HOST}`, oauth: true, bot: false, webhook: true, connected: true, username: "Alice.Dev",
    })
    assert.equal(await gitlab.repositories.isRegisteredLogin("alice.dev"), true)
    assert.equal(await gitlab.repositories.isRegisteredLogin("someone"), false)
    await store.updateUser("alice", { disabled: true })
    assert.equal(await gitlab.repositories.isRegisteredLogin("alice.dev"), false, "a disabled user's notes wake nothing")
    await store.updateUser("alice", { disabled: false })
    assert.equal(await gitlab.token("alice", "linked-user"), "user-token-1")
    assert.ok(!calls.some(call => call.auth?.includes("client-secret")))
    await gitlab.disconnect("alice")
    assert.equal(await gitlab.repositories.isRegisteredLogin("alice.dev"), false)
    await assert.rejects(gitlab.token("alice", "linked-user"), /Connect your GitLab account/)
  })

  it("refreshes an expiring user token once and falls back to the bot token only for user-or-app", async () => {
    let now = Date.now()
    const { gitlab, link, state } = await gitlabFixture({ bot: true, now: () => now })
    await assert.rejects(gitlab.token("alice", "linked-user"), /Connect your GitLab account/)
    assert.equal(await gitlab.token("alice", "user-or-app"), "bot-token")
    await link()
    now += 7200_000
    const [a, b] = await Promise.all([gitlab.token("alice", "linked-user"), gitlab.token("alice", "linked-user")])
    assert.equal(a, "user-token-2")
    assert.equal(b, "user-token-2")
    assert.equal(state.tokens, 2)
    assert.equal(await gitlab.credentials.botLogin(), "moyai-bot")
  })

  it("commits as the linked account, or the bot for unlinked users", async () => {
    const { gitlab, link } = await gitlabFixture({ bot: true })
    const bot = { name: "moyai-bot", email: `99-moyai-bot@users.noreply.${HOST}` }
    assert.deepEqual(await gitlab.credentials.commitIdentity!("alice"), bot)
    await link()
    assert.deepEqual(await gitlab.credentials.commitIdentity!("alice"), { name: "Alice.Dev", email: `1-Alice.Dev@users.noreply.${HOST}` })
    assert.deepEqual(await gitlab.credentials.commitIdentity!(), bot)
  })

  it("accepts only the https root of an instance as the GitLab URL", () => {
    assert.equal(normalizeGitLabUrl("https://gitlab.com"), "https://gitlab.com")
    assert.equal(normalizeGitLabUrl(`https://${HOST}/`), `https://${HOST}`)
    // The sandbox only routes https://<host>/ through the relay, and repository keys have no room for a path prefix.
    for (const bad of [`http://${HOST}`, `https://${HOST}/gitlab`, "not-a-url", `https://${HOST}/?a=1`]) {
      assert.throws(() => normalizeGitLabUrl(bad), /https:\/\//, bad)
    }
  })

  it("configures GitLab from the admin API without env vars and keeps secrets write-only", async () => {
    const { store, gitlab } = await gitlabFixture({ configured: false })
    assert.deepEqual(await gitlab.status("alice"), { configured: false })
    assert.equal(await gitlab.host(), null)
    assert.equal(await gitlab.webhookSecret(), null)

    const apiConfig = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
    const apiGitlab = new GitLabProvider(apiConfig, store)
    const app = Fastify()
    registerGitProviderRoutes(app, apiConfig, "gitlab", apiGitlab)
    const adminUser = { id: "admin-1", name: "Admin", email: "admin@example.test", role: "admin" as const, teamId: "team-default" }
    const memberUser = { id: "member-1", name: "Member", email: "member@example.test", role: "member" as const, teamId: "team-default" }
    const adminAuth = { authorization: `Bearer ${signSessionToken(adminUser, apiConfig.sessionSecret)}` }
    const memberAuth = { authorization: `Bearer ${signSessionToken(memberUser, apiConfig.sessionSecret)}` }

    // Non-admins cannot read or modify GitLab admin settings.
    assert.equal((await app.inject({ method: "GET", url: "/api/admin/integrations/gitlab", headers: memberAuth })).statusCode, 403)
    assert.equal((await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: memberAuth,
      payload: { url: `https://${HOST}`, botToken: "bot-token" },
    })).statusCode, 403)

    // Admin saves OAuth + bot token; response never echoes secrets.
    const saved = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: `https://${HOST}/`, clientId: "client-id", clientSecret: "client-secret", botToken: "bot-token" },
    })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), {
      configured: true, url: `https://${HOST}`, clientId: "client-id",
      hasClientSecret: true, hasBotToken: true, oauthCallbackUrl: "http://localhost:80/api/gitlab/oauth/callback",
    })
    assert.ok(!saved.body.includes("client-secret") && !saved.body.includes("bot-token"))
    const rawStored = await store.getGatewayGrant("workspace:gitlab:settings")
    assert.ok(rawStored && !rawStored.includes("client-secret") && !rawStored.includes("bot-token"))
    assert.equal(await apiGitlab.host(), HOST)

    // Partial update keeps saved secrets and can clear botToken explicitly.
    const updated = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: `https://${HOST}`, clientId: "client-id", botToken: null },
    })
    assert.equal(updated.statusCode, 200)
    assert.equal(updated.json().hasClientSecret, true)
    assert.equal(updated.json().hasBotToken, false)

    // Webhook secret generation, read, instance-change invalidation, and clear.
    const generated = await app.inject({ method: "POST", url: "/api/admin/integrations/gitlab/webhook", headers: adminAuth })
    assert.equal(generated.statusCode, 200)
    assert.equal(generated.json().configured, true)
    assert.equal(typeof generated.json().secret, "string")
    assert.equal(await apiGitlab.webhookSecret(), generated.json().secret)

    // Changing the GitLab instance URL requires fresh credentials (old secrets are never reused across hosts)
    // and invalidates/clears the previous instance's webhook secret.
    const rejectedSwitch = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: "https://gitlab-next.example.com", clientId: "client-id" },
    })
    assert.equal(rejectedSwitch.statusCode, 400)
    assert.equal(await apiGitlab.host(), HOST)

    const switched = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: "https://gitlab-next.example.com", clientId: "next-client-id", clientSecret: "next-client-secret" },
    })
    assert.equal(switched.statusCode, 200)
    assert.equal(await apiGitlab.host(), "gitlab-next.example.com")
    assert.equal(await apiGitlab.webhookSecret(), null)
    const webhookAfterSwitch = await app.inject({ method: "GET", url: "/api/admin/integrations/gitlab/webhook", headers: adminAuth })
    assert.equal(webhookAfterSwitch.statusCode, 200)
    assert.equal(webhookAfterSwitch.json().configured, false)

    // Legacy user links without a bound origin/clientId are ignored rather than sent to a new GitLab host or app.
    const legacyBox = new SecretBox(apiConfig.sessionSecret, "moyai-gitlab-v1")
    const aliceLinkKey = "workspace:gitlab:link:alice"
    await store.updateGatewayGrant(aliceLinkKey, async () => legacyBox.seal(aliceLinkKey, {
      token: "legacy-token", refreshToken: "legacy-refresh", expires: Date.now() + 3_600_000,
      gitlabUserId: 1, username: "alice-gl",
    }))
    assert.equal((await apiGitlab.status("alice") as { connected: boolean }).connected, false)
    assert.equal(await apiGitlab.userToken("alice"), undefined)

    // A link bound to the current origin and clientId is active, and becomes disconnected if the OAuth app changes.
    await store.updateGatewayGrant(aliceLinkKey, async () => legacyBox.seal(aliceLinkKey, {
      token: "next-token", refreshToken: "next-refresh", expires: Date.now() + 3_600_000,
      gitlabUserId: 1, username: "alice-gl", origin: "https://gitlab-next.example.com", clientId: "next-client-id",
    }))
    assert.equal((await apiGitlab.status("alice") as { connected: boolean }).connected, true)
    assert.equal(await apiGitlab.userToken("alice"), "next-token")
    // Host mismatch rejects credential and change lookups so tokens/requests for the new host never hit a previous host.
    const oldRepo = { provider: "gitlab" as const, host: HOST, path: PROJECT }
    await assert.rejects(apiGitlab.credentials.readToken("alice", oldRepo), /changed/)
    assert.equal(await apiGitlab.credentials.writeToken("alice", oldRepo, "feature/x"), undefined)
    await assert.rejects(apiGitlab.changes.details("alice", { repo: oldRepo, number: 1 }), /changed/)
    await assert.rejects(apiGitlab.changes.forBranch("alice", oldRepo, "feature/x"), /changed/)
    // Replacing the OAuth application ID on the same host requires a new client secret (does not reuse the old app's secret).
    const rejectedAppRotate = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: "https://gitlab-next.example.com", clientId: "rotated-client-id" },
    })
    assert.equal(rejectedAppRotate.statusCode, 400)
    // Providing the new app's secret succeeds and disconnects links created under the old app.
    const rotatedApp = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: "https://gitlab-next.example.com", clientId: "rotated-client-id", clientSecret: "rotated-secret" },
    })
    assert.equal(rotatedApp.statusCode, 200)
    assert.equal((await apiGitlab.status("alice") as { connected: boolean }).connected, false)
    assert.equal(await apiGitlab.userToken("alice"), undefined)

    // Undecryptable settings (e.g. rotated deployment session secret) degrade to unconfigured so admins can recover.
    await store.updateGatewayGrant("workspace:gitlab:settings", async () => "corrupted-ciphertext")
    assert.deepEqual(await apiGitlab.status("alice"), { configured: false })
    const adminCorrupted = await app.inject({ method: "GET", url: "/api/admin/integrations/gitlab", headers: adminAuth })
    assert.equal(adminCorrupted.statusCode, 200)
    assert.equal(adminCorrupted.json().configured, false)
    const recovered = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab", headers: adminAuth,
      payload: { url: "https://gitlab-next.example.com", clientId: "rotated-client-id", clientSecret: "rotated-secret" },
    })
    assert.equal(recovered.statusCode, 200)
    assert.equal(recovered.json().configured, true)

    // Regenerate on the new instance and clear explicitly.
    const regenerated = await app.inject({ method: "POST", url: "/api/admin/integrations/gitlab/webhook", headers: adminAuth })
    assert.equal(regenerated.statusCode, 200)
    assert.equal(await apiGitlab.webhookSecret(), regenerated.json().secret)

    const clearedWebhook = await app.inject({
      method: "PUT", url: "/api/admin/integrations/gitlab/webhook", headers: adminAuth,
      payload: { secret: null },
    })
    assert.equal(clearedWebhook.statusCode, 200)
    assert.equal(clearedWebhook.json().configured, false)
    assert.equal(await apiGitlab.webhookSecret(), null)

    // Removing GitLab configuration resets status and routing immediately.
    const removed = await app.inject({ method: "DELETE", url: "/api/admin/integrations/gitlab", headers: adminAuth })
    assert.equal(removed.statusCode, 200)
    assert.deepEqual(await apiGitlab.status("alice"), { configured: false })
    assert.equal(await apiGitlab.host(), null)
  })

  it("lists projects as host-qualified repository keys that the shared schema accepts", async () => {
    const { gitlab, link } = await gitlabFixture()
    assert.deepEqual((await gitlab.repositories.catalog("alice")).repositories, [])
    await link()
    const { repositories } = await gitlab.repositories.catalog("alice")
    assert.equal(repositories[0]?.fullName, KEY)
    assert.equal(repositories[0]?.cloneUrl, `https://${HOST}/${PROJECT}.git`)
    assert.ok(GitRepoName.safeParse(KEY).success)
    for (const bad of [`${HOST}/a`, `${HOST}/a/../b`, "gitlab/a/b"]) assert.equal(GitRepoName.safeParse(bad).success, false, bad)
  })

  it("opens a merge request after pushing, with attribution, and reuses an existing one", async () => {
    const { gitlab, link, calls, state } = await gitlabFixture()
    await link()
    const pushed: string[] = []
    const opened = await gitlab.changes.open("alice", { ...input, draft: true }, async token => { pushed.push(token) })
    assert.equal(opened.url, `https://${HOST}/${PROJECT}/-/merge_requests/12`)
    assert.deepEqual(pushed, ["user-token-1"])
    const create = calls.find(call => call.method === "POST" && call.path.endsWith("/merge_requests"))!
    assert.equal((create.body as { title: string }).title, "Draft: Add retries")
    assert.equal((create.body as { target_branch: string }).target_branch, "main")
    assert.match((create.body as { description: string }).description, /Generated with \[Moyai\]/)

    const again = await gitlab.changes.open("alice", { ...input, updateExisting: true, updateDescription: true }, async token => { pushed.push(token) })
    assert.equal(again.url, opened.url)
    assert.equal(pushed.length, 2)
    const update = calls.find(call => call.method === "PUT" && call.path.endsWith("/merge_requests/12"))!
    assert.equal((update.body as { title: string }).title, "Draft: Add retries", "a description update leaves a draft as a draft")
    assert.equal(state.mergeRequests.length, 1)
    state.mergeRequests[0]!.draft = false
    await gitlab.changes.open("alice", { ...input, updateExisting: true, updateDescription: true }, async () => {})
    assert.equal((calls.findLast(call => call.method === "PUT")!.body as { title: string }).title, "Add retries")

    await assert.rejects(gitlab.changes.open("alice", { ...input, branch: "main" }, async () => assert.fail("pushed")), /feature branch/)
    await assert.rejects(gitlab.changes.open("alice", { ...input, branch: "other", baseBranch: "missing" }, async () => assert.fail("pushed")), /base branch does not exist/)
    state.project = { ...state.project, permissions: { project_access: { access_level: 20 }, group_access: null } }
    await assert.rejects(gitlab.changes.open("alice", { ...input, branch: "other" }, async () => assert.fail("pushed")), /Developer access/)
    assert.equal(await gitlab.credentials.writeToken("alice", gitlab.parseRepo(PROJECT, HOST)!, "feature/x"), undefined)
  })

  it("lists every page of projects and keeps earlier pages when a later one fails", async () => {
    const { gitlab, link, state } = await gitlabFixture()
    await link()
    state.projectPages = 3
    const names = async () => (await gitlab.repositories.catalog("alice")).repositories.map(repository => repository.fullName)
    assert.deepEqual(await names(), [KEY, `${KEY}-2`, `${KEY}-3`])
    state.failingPage = 3
    assert.deepEqual(await names(), [KEY, `${KEY}-2`])
    state.failingPage = 1
    await assert.rejects(names(), /could not complete the request/)
  })

  it("ignores a fork's merge request that uses the same branch name", async () => {
    const { gitlab, link, state, mr, calls } = await gitlabFixture()
    await link()
    state.mergeRequests.push(mr(5, { source_branch: "feature/x", source_project_id: 99 }))
    assert.equal((await gitlab.changes.forBranch("alice", gitlab.parseRepo(PROJECT, HOST)!, "feature/x")).openPullRequest, undefined)
    const opened = await gitlab.changes.open("alice", { ...input, updateExisting: true, updateDescription: true }, async () => {})
    assert.equal(opened.url, `https://${HOST}/${PROJECT}/-/merge_requests/12`)
    assert.ok(!calls.some(call => call.method === "PUT"))
  })

  it("maps merge request details and branch status", async () => {
    const { gitlab, link, state, mr } = await gitlabFixture()
    await link()
    const ref = { repo: gitlab.parseRepo(PROJECT, HOST)!, number: 12 }
    assert.deepEqual(await gitlab.changes.details("alice", ref), { state: "open", merged: false, mergeable: true, mergeableState: "mergeable", headSha: NEXT })
    state.mergeRequests.push({ ...mr(12), source_branch: "feature/x" })
    assert.deepEqual(await gitlab.changes.forBranch("alice", ref.repo, "feature/x"), {
      defaultBranch: "main", openPullRequest: { url: `https://${HOST}/${PROJECT}/-/merge_requests/12`, baseBranch: "main", commit: SHA },
    })
    assert.deepEqual(await gitlab.changes.urlToRef(`https://${HOST}/${PROJECT}/-/merge_requests/12`), ref)
    assert.equal(await gitlab.changes.urlToRef(`https://evil.example/${PROJECT}/-/merge_requests/12`), undefined)
  })
})

describe("GitLab webhooks", () => {
  const hooks = gitlabWebhooks(async () => HOST)
  const project = { path_with_namespace: PROJECT }
  const ref = { repo: { provider: "gitlab" as const, host: HOST, path: PROJECT }, number: 12 }

  it("verifies the shared token and reads GitLab delivery headers", () => {
    assert.equal(hooks.verify({ "x-gitlab-token": webhookSecret }, undefined, webhookSecret), true)
    assert.equal(hooks.verify({ "x-gitlab-token": "wrong" }, undefined, webhookSecret), false)
    assert.equal(hooks.verify({}, undefined, webhookSecret), false)
    assert.equal(hooks.deliveryId({ "x-gitlab-event-uuid": "u-1" }), "u-1")
    assert.equal(hooks.eventName({ "x-gitlab-event": "Note Hook" }), "Note Hook")
  })

  it("normalizes merge request, note, pipeline and job events", async () => {
    const mrHook = (attrs: Record<string, unknown>) => hooks.normalize("Merge Request Hook", {
      object_kind: "merge_request", project, object_attributes: { iid: 12, last_commit: { id: SHA }, ...attrs },
    })
    assert.deepEqual(await mrHook({ action: "merge" }), [{ type: "change.closed", ref, headSha: SHA, merged: true }])
    assert.deepEqual(await mrHook({ action: "close" }), [{ type: "change.closed", ref, headSha: SHA, merged: false }])
    assert.deepEqual(await mrHook({ action: "update", oldrev: NEXT }), [{ type: "change.updated", ref, headSha: SHA, action: "synchronize" }])
    assert.deepEqual(await mrHook({ action: "update" }), [])
    assert.deepEqual(await mrHook({ action: "open" }), [])

    const note = (attrs: Record<string, unknown>, extra: Record<string, unknown> = {}) => hooks.normalize("Note Hook", {
      object_kind: "note", project, user: { username: "alice.dev" }, merge_request: { iid: 12 },
      object_attributes: { note: "please fix", noteable_type: "MergeRequest", ...attrs }, ...extra,
    })
    assert.deepEqual(await note({}), [{ type: "change.comment", ref, author: "alice.dev", body: "please fix", commitSha: undefined, trusted: true }])
    assert.deepEqual(await note({ system: true }), [])
    assert.deepEqual(await note({ noteable_type: "Issue" }), [])
    assert.deepEqual(await note({ note: "  " }), [])

    const pipeline = (status: string, mr: unknown = { iid: 12 }) => hooks.normalize("Pipeline Hook", {
      object_kind: "pipeline", project, merge_request: mr, object_attributes: { status, sha: SHA },
    })
    assert.deepEqual(await pipeline("failed"), [{
      type: "checks.completed", repo: ref.repo, headSha: SHA, conclusion: "failure", name: "GitLab pipeline", changes: [12],
    }])
    assert.equal((await pipeline("success", null))[0]?.type, "checks.completed")
    assert.deepEqual(await pipeline("running"), [])
    assert.deepEqual(await hooks.normalize("Job Hook", {
      object_kind: "build", sha: SHA, build_name: "lint", build_status: "success", project,
    }), [{ type: "checks.completed", repo: ref.repo, headSha: SHA, conclusion: "success", name: "lint", checkName: "lint", changes: [] }])
    assert.deepEqual(await hooks.normalize("Push Hook", { object_kind: "push" }), [])
  })

  it("leaves GitHub payload translation unchanged", () => {
    assert.deepEqual(githubWebhooks.normalize("pull_request", {
      action: "closed", repository: { full_name: "Org/Repo" }, pull_request: { number: 3, head: { sha: SHA }, merged: true },
    }), [{ type: "change.closed", ref: { repo: { provider: "github", host: "github.com", path: "Org/Repo" }, number: 3 }, headSha: SHA, merged: true }])
  })
})

describe("GitLab through the shared engine", () => {
  async function hookFixture() {
    const fixture = await gitlabFixture({ bot: true })
    await fixture.link()
    const notifications: WatchEvent[] = []
    const github = {
      appSlug: async () => null,
      isRegisteredGitHubLogin: async () => assert.fail("GitHub consulted for a GitLab event"),
      sessionPullRequestDetails: async () => assert.fail("GitHub consulted for a GitLab event"),
    }
    const events = new PullRequestEvents(fixture.store, github, {
      retryDelaysMs: [1],
      notify: async event => { notifications.push(event); return new Set(["watching"]) },
      providers: new GitProviderRegistry([fixture.gitlab]),
    })
    const app = Fastify()
    registerGitProviderHook(app, fixture.store, events, fixture.gitlab)
    const now = new Date().toISOString()
    const session = await fixture.store.createSession(SessionSchema.parse({
      id: "sess", title: "t", userId: "alice", harnessId: "claude-code", blueprintId: "portable-default",
      modelId: "m", lastActiveAt: now, createdAt: now, updatedAt: now,
    }))
    const deliver = (event: string, payload: unknown, id: string, token = webhookSecret) => app.inject({
      method: "POST", url: "/hooks/gitlab", payload: payload as object,
      headers: { "x-gitlab-event": event, "x-gitlab-event-uuid": id, "x-gitlab-token": token },
    })
    return { ...fixture, events, app, session, notifications, deliver }
  }

  it("tracks a merge request, wakes watches on member notes, and records merges", async () => {
    const { events, session, store, deliver, notifications, gitlab } = await hookFixture()
    await events.trackPullRequest(session, input, `https://${HOST}/${PROJECT}/-/merge_requests/12`)
    assert.equal((await store.getSessionPullRequest(KEY, 12))?.status, "open")

    assert.equal((await deliver("Note Hook", {}, "bad", "wrong")).statusCode, 401)
    const note = {
      object_kind: "note", project: { path_with_namespace: PROJECT }, user: { username: "Alice.Dev" }, merge_request: { iid: 12 },
      object_attributes: { note: "rename this", noteable_type: "MergeRequest" },
    }
    const first = await deliver("Note Hook", note, "n-1")
    assert.equal(first.json().handled, true)
    assert.equal((await deliver("Note Hook", note, "n-1")).json().deduplicated, true)
    assert.deepEqual(notifications.at(-1), {
      event: "pr_comment", repository: KEY, prNumber: 12, head: undefined, detail: "Alice.Dev commented:\nrename this", deliveryId: "n-1",
    })
    // Strangers and the bot itself never wake sessions.
    for (const [username, id] of [["stranger", "n-2"], ["moyai-bot", "n-3"]] as const) {
      assert.equal((await deliver("Note Hook", { ...note, user: { username } }, id)).json().handled, false)
    }

    const update = await deliver("Merge Request Hook", {
      object_kind: "merge_request", project: { path_with_namespace: PROJECT },
      object_attributes: { iid: 12, action: "update", oldrev: SHA, last_commit: { id: NEXT } },
    }, "m-1")
    assert.equal(update.json().handled, true)
    assert.equal((await store.getSessionPullRequest(KEY, 12))?.headSha, NEXT)

    await deliver("Merge Request Hook", {
      object_kind: "merge_request", project: { path_with_namespace: PROJECT },
      object_attributes: { iid: 12, action: "merge", last_commit: { id: NEXT } },
    }, "m-2")
    assert.equal((await store.getSessionPullRequest(KEY, 12))?.status, "merged")
    assert.equal(repoKey(gitlab.parseRepo(PROJECT, HOST)!), KEY)
  })

  it("routes repository keys to the right provider", async () => {
    const { gitlab } = await gitlabFixture()
    const githubCalls: string[] = []
    const github = {
      sessionPullRequestDetails: async (_user: string, repository: string) => { githubCalls.push(repository); return {} },
    } as unknown as GitHubAccess
    const router = new GitRouter(github, [gitlab])
    assert.equal((await router.registry.resolve("Org/Repo"))?.provider.id, "github")
    assert.equal((await router.registry.resolve(KEY))?.provider.id, "gitlab")
    assert.equal((await router.registry.resolve(KEY))?.repo.path, PROJECT)
    assert.equal(await router.registry.resolve("other.example.com/a/b"), undefined)
    await router.sessionPullRequestDetails("alice", "Org/Repo", 1)
    assert.deepEqual(githubCalls, ["Org/Repo"])
  })
})

describe("GitLab through the git relay", () => {
  async function relayFixture() {
    const { config, store, gitlab, link } = await gitlabFixture()
    await link()
    const broker = new CredentialBroker(config, store, {} as GitHubAccess, {} as never, undefined,
      new GitProviderRegistry([new GitHubProvider({} as GitHubAccess), gitlab]))
    const now = new Date().toISOString()
    const session = await store.createSession(SessionSchema.parse({
      id: "thread", userId: "alice", title: "t", harnessId: "codex", modelId: "model",
      blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running",
      createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const run = await store.createRun(RunSchema.parse({
      ...session, id: "run", sessionId: session.id, operationKey: "run", initiatorUserId: "alice",
      initiatorSource: "slack", startedAt: now, prompt: "work",
    }))
    return { broker, session, run }
  }

  it("rewrites the GitLab host to the relay and proxies reads with the user's OAuth token", async t => {
    const { broker, session, run } = await relayFixture()
    const relay = (await broker.github.gitRelay(session, run, [KEY, "org/repo", "other.example.com/a/b"]))!
    assert.deepEqual(relay.hosts, [HOST])
    const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      assert.equal(url.href, `https://${HOST}/${PROJECT}.git/info/refs?service=git-upload-pack`)
      assert.equal(new Headers(init.headers).get("authorization"), `Basic ${Buffer.from("oauth2:user-token-1").toString("base64")}`)
      return new Response("refs")
    })
    for (const repository of [`${HOST}/payments/core/other`, "other.example.com/a/b", `${HOST}/payments/../api`]) {
      assert.equal(await broker.github.gitRead(relay.token, repository, "info/refs", {}), undefined)
    }
    assert.equal((await broker.github.gitRead(relay.token, KEY, "info/refs", {}))?.ok, true)
    assert.equal(fetch.mock.callCount(), 1)
  })

  it("pushes only the granted ref through the relay", async t => {
    const { broker, session, run } = await relayFixture()
    const { url, capability } = await broker.github.gitPushRelay(session, input, run)
    assert.equal(new URL(url).pathname, `/api/internal/git/${KEY}.git`)
    const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
    const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
    const fetch = t.mock.method(globalThis, "fetch", async (target: URL, init: RequestInit) => {
      if (target.host === HOST && target.pathname.startsWith("/api/v4/")) return Response.json({
        id: 7, path: "api", path_with_namespace: PROJECT, web_url: `https://${HOST}/${PROJECT}`,
        http_url_to_repo: `https://${HOST}/${PROJECT}.git`, default_branch: "main", archived: false,
        permissions: { project_access: { access_level: 40 } },
      })
      assert.equal(target.href, `https://${HOST}/${PROJECT}.git/git-receive-pack`)
      assert.equal(new Headers(init.headers).get("authorization"), `Basic ${Buffer.from("oauth2:user-token-1").toString("base64")}`)
      return new Response("report")
    })
    const signal = AbortSignal.timeout(2_000)
    assert.equal(await broker.github.gitWrite(capability, "org/repo", pack, signal), undefined)
    // The provider fixture's fetcher answers project lookups; only the receive-pack goes to global fetch.
    assert.equal((await broker.github.gitWrite(capability, KEY, pack, signal))?.ok, true)
    assert.equal(fetch.mock.calls.filter(call => String(call.arguments[0]).includes("git-receive-pack")).length, 1)
  })

  it("serves nested GitLab paths on the relay route without changing GitHub paths", async () => {
    const reads: string[] = []
    const broker = {
      github: {
        gitRead: async (_token: string, repository: string) => { reads.push(repository); return new Response("refs") },
        gitWrite: async () => assert.fail("unexpected write"),
      },
    } as unknown as CredentialBroker
    const app = Fastify()
    registerCredentialRoutes(app, loadConfig({ MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") }), broker)
    const get = (path: string) => app.inject({
      method: "GET", url: `/api/internal/git/${path}/info/refs?service=git-upload-pack`, headers: { authorization: "Bearer cap" },
    })
    assert.equal((await get(`${KEY}.git`)).statusCode, 200)
    assert.equal((await get("org/repo.git")).statusCode, 200)
    assert.equal((await get(KEY)).statusCode, 200)
    assert.equal((await get("org/repo")).statusCode, 200)
    assert.equal((await get(`${HOST}/a`)).statusCode, 400)
    assert.equal((await get(`${HOST}/a.git`)).statusCode, 400)
    assert.equal((await get(`${HOST}/a/../b.git`)).statusCode, 400)
    assert.deepEqual(reads, [KEY, "org/repo", KEY, "org/repo"])
  })
})

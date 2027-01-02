import assert from "node:assert/strict"
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto"
import { test, type TestContext } from "node:test"
import { BotSchema } from "@moyai/shared"
import { loadConfig, type AppConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { GatewayLogin } from "./gateway/login.js"
import { GitHubAccess } from "./github.js"
import { createServer } from "./index.js"
import { WarmEndpointPoolProvider } from "./runtime/opensandbox.js"
import { botStore } from "./plugins/bots/store.js"

const devConfig = { MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }
const rule = 'Watch GitHub issues in example/project when opened, labeled with label "bug"'

async function fixture(t: TestContext, config: AppConfig = loadConfig(devConfig)) {
  const store = new MemoryStore()
  const repoName = "Example/project"
  const repo = {
    id: 91, name: "project", owner: { login: "Example" }, description: null, default_branch: "main", archived: false, private: true,
  }
  const installation = {
    id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "selected",
    permissions: { issues: "read" },
  }
  const access = { installed: true, issuesPermission: true, accessible: true, offline: false, rateLimited: false }
  const github = new GitHubAccess(config, async (input, init) => {
    switch (new URL(String(input)).pathname.toLowerCase()) {
      case "/app": return Response.json({ id: 42, slug: "moyai-test", client_id: "integration-client" })
      case "/applications/integration-client/token": return Response.json({}, { status: 404 })
      case "/app/installations": return Response.json([installation])
      case "/repos/example/project/installation":
        if (access.offline) return Response.json({}, { status: 503 })
        if (!access.installed) return Response.json({}, { status: 404 })
        return Response.json(access.issuesPermission ? installation : { ...installation, permissions: { contents: "read" } })
      case "/app/installations/17/access_tokens":
        assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [repo.id], permissions: { issues: "read" } })
        return Response.json({ token: randomBytes(32).toString("hex"), expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      case "/repos/example/project": return access.accessible ? Response.json(repo) : Response.json({}, { status: 404 })
      case "/login/oauth/access_token": return Response.json({ access_token: randomBytes(32).toString("hex") })
      case "/user": return Response.json({ login: "bot-owner" })
      case "/user/installations/17/repositories":
        if (access.rateLimited) return Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 })
        return access.accessible ? Response.json({ repositories: [repo] }) : Response.json({}, { status: 404 })
      default: throw new Error(`Unexpected GitHub request: ${input}`)
    }
  }, Date.now, store)
  const { app, close } = await createServer({ config, github, store, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
  await github.configureApp({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin", teamId: null },
    { clientId: "integration-client", clientSecret: randomBytes(32).toString("hex"), privateKey })

  const secret = randomBytes(32).toString("hex")
  const addBot = async (systemPrompt: string) => {
    const response = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Triage", systemPrompt } })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().bot
  }
  const issue = { number: 9, title: "Failure", body: "Steps to reproduce", labels: [{ name: "Bug" }] }
  const event = { installation: { id: 17 }, repository: { id: 91, full_name: repoName }, action: "opened", issue }
  const send = (id: string, patch = {}, key = secret) => {
    const payload = JSON.stringify({ ...event, ...patch })
    return app.inject({ method: "POST", url: "/hooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "issues", "x-github-delivery": id,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
    } })
  }
  return { app, store, github, secret, access, addBot, send, issue }
}

test("signed issue deliveries start background tasks from bot instructions without an admin subscription or Contents permission", async t => {
  const { app, store, github, secret, access, addBot, send, issue } = await fixture(t)
  const selected = await addBot(rule + "\n" + rule)
  await addBot(rule.replace("project", "other"))
  await addBot(rule.replace("bug", "enhancement"))
  const disabled = await addBot(rule)
  await botStore(store).upsertBot({ ...disabled, enabled: false })
  const noTasks = await addBot(rule)
  await botStore(store).upsertBot({ ...noTasks, maxChildSessions: 0 })
  assert.equal((await send("unconfigured")).statusCode, 503)
  await github.connections.saveWebhookSecret(secret)
  assert.equal((await send("invalid-signature", {}, "wrong")).statusCode, 401)
  assert.equal((await send("different-installation", { installation: { id: 99 } })).json().handled, false)
  assert.equal((await send("different-action", { action: "edited" })).json().handled, false)
  assert.equal((await send("different-label", { action: "labeled", label: { name: "other" } })).json().handled, false)
  assert.equal((await send("pull-request", { issue: { ...issue, pull_request: {} } })).json().handled, false)
  access.installed = false
  assert.equal((await send("repository-removed")).json().handled, false)
  access.installed = true
  access.issuesPermission = false
  assert.equal((await send("permission-revoked")).json().handled, false)
  access.issuesPermission = true
  access.accessible = false
  assert.equal((await send("repository-no-longer-accessible")).json().handled, false)
  const owner = { id: selected.ownerId, email: "owner@example.test", name: "Owner", role: "member" as const, teamId: "team-default" }
  const link = new URL(await github.connections.authorizeUrl(owner, "http://localhost:3000"))
  await github.completeOAuth("link-code", link.searchParams.get("state")!, owner, "http://localhost:3000")
  assert.equal((await send("not-in-owner-catalog")).json().handled, false)
  access.accessible = true
  const labeled = { action: "labeled", label: { name: "bug" } }
  access.offline = true
  assert.equal((await send("redelivery", labeled)).statusCode, 503)
  access.offline = false
  access.rateLimited = true
  const throttled = await send("redelivery", labeled)
  assert.equal(throttled.statusCode, 503, throttled.body)
  access.rateLimited = false
  const result = await send("redelivery", labeled)
  assert.equal(result.json().handled, true, result.body)
  assert.equal((await send("redelivery", labeled)).json().deduplicated, true)
  const edited = await app.inject({ method: "PATCH", url: `/api/bots/${selected.id}`, payload: { systemPrompt: "No active watches." } })
  assert.equal(edited.statusCode, 200, edited.body)
  const afterUnsubscribe = await send("after-unsubscribe")
  assert.equal(afterUnsubscribe.statusCode, 200, afterUnsubscribe.body)
  assert.equal(afterUnsubscribe.json().handled, false)

  const tasks = (await store.listSessions()).filter(session => session.taskKey)
  assert.equal(tasks.length, 1)
  const [task] = tasks
  assert.equal(task!.botId, selected.id)
  assert.equal(task!.userId, selected.ownerId)
  assert.equal(task!.teamId, "team-default")
  const run = await store.findRunByOperationKey(task!.id, task!.taskKey!)
  assert.match(run!.prompt, /example\/project#9 labeled/)
  assert.match(run!.prompt, /Steps to reproduce/)
  assert.equal(run!.initiatorUserId, null)
  assert.equal((await store.turnStart(task!.id, run!.id))?.background, true)
})

test("redelivery starts a formerly busy bot without restarting bots that already received the issue", async t => {
  const { store, github, secret, addBot, send } = await fixture(t)
  const busy = await addBot(rule)
  const available = await addBot(rule)
  await github.connections.saveWebhookSecret(secret)
  const countTasks = store.countTasks.bind(store)
  const admission = t.mock.method(store, "countTasks", async (scope: Parameters<typeof countTasks>[0]) =>
    "botId" in scope && scope.botId === busy.id ? busy.maxChildSessions : countTasks(scope))
  const botTasks = async () => (await store.listSessions()).flatMap(session => session.taskKey ? [session.botId] : []).sort()

  const first = await send("busy")
  assert.equal(first.statusCode, 503, first.body)
  assert.deepEqual(await botTasks(), [available.id])
  admission.mock.restore()
  const redelivery = await send("busy")
  assert.equal(redelivery.statusCode, 200, redelivery.body)
  assert.equal(redelivery.json().handled, true)
  assert.deepEqual(await botTasks(), [available.id, busy.id].sort())
  assert.equal((await send("busy")).json().deduplicated, true)
})

test("redelivery starts a task after the owner signs back into LiteLLM", async t => {
  const publicUrl = "https://moyai.example.test"
  const issuer = "https://gateway.example.test"
  const config = loadConfig({
    ...devConfig, MOYAI_AUTH_MODE: "litellm", MOYAI_PUBLIC_URL: publicUrl, LITELLM_API_URL: issuer,
    MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
    MOYAI_GATEWAY_LOGIN_REGISTRATION: JSON.stringify({
      issuer, gateway: issuer, callback: `${publicUrl}/auth/litellm/callback`, authorize: `${issuer}/authorize`, client_id: "test-client",
    }),
  })
  const { store, github, secret, send } = await fixture(t, config)
  await github.connections.saveWebhookSecret(secret)
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === `${issuer}/token`) return Response.json({
      token_type: "DPoP", access_token: randomBytes(32).toString("hex"), expires_in: 600,
      refresh_token: randomBytes(32).toString("hex"),
      user_id: "owner", user_alias: "Owner", user_role: "internal_user", team_id: "engineering",
    })
    return Response.json({}, { status: 503 })
  })
  const login = new GatewayLogin(config, store)
  const signIn = async () => {
    const flow = await login.begin()
    return login.finish(flow.flow, new URL(flow.url).searchParams.get("state"), "code")
  }
  const cookie = await signIn()
  const owner = await login.identify(cookie)
  const now = new Date().toISOString()
  await store.ensureUser({
    id: owner.subject ?? owner.id, email: owner.email, name: owner.name, role: "member", teamId: owner.teamId,
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [owner.id], createdAt: now, lastSignInAt: now,
  })
  await botStore(store).upsertBot(BotSchema.parse({ id: "triage", ownerId: owner.id, name: "Triage", systemPrompt: rule, createdAt: now, updatedAt: now }))
  await store.updateGatewayGrant(owner.id, async () => null)

  const first = await send("signed-out")
  assert.equal(first.statusCode, 503, first.body)
  assert.equal((await store.listSessions()).length, 0)
  await signIn()
  const redelivery = await send("signed-out")
  assert.equal(redelivery.statusCode, 200, redelivery.body)
  assert.equal(redelivery.json().handled, true)
  assert.deepEqual((await store.listSessions()).filter(session => session.taskKey).map(session => session.botId), ["triage"])
})

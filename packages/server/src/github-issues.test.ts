import assert from "node:assert/strict"
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto"
import { test } from "node:test"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { GitHubAccess } from "./github.js"
import { createServer } from "./index.js"
import { WarmEndpointPoolProvider } from "./runtime/opensandbox.js"

test("signed issue deliveries start background tasks from bot instructions without an admin subscription", async t => {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const store = new MemoryStore()
  const repoName = "Example/project"
  const repo = {
    id: 91, name: "project", owner: { login: "Example" }, description: null, default_branch: "main", archived: false, private: true,
  }
  const installation = {
    id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "selected",
    permissions: { issues: "read", contents: "read" },
  }
  let installed = true
  let issuesPermission = true
  let accessible = true
  let offline = false
  const github = new GitHubAccess(config, async input => {
    switch (new URL(String(input)).pathname.toLowerCase()) {
      case "/app": return Response.json({ id: 42, slug: "moyai-test", client_id: "integration-client" })
      case "/applications/integration-client/token": return Response.json({}, { status: 404 })
      case "/app/installations": return Response.json([installation])
      case "/repos/example/project/installation":
        if (offline) return Response.json({}, { status: 503 })
        if (!installed) return Response.json({}, { status: 404 })
        return Response.json(issuesPermission ? installation : { ...installation, permissions: { contents: "read" } })
      case "/app/installations/17": return Response.json(installation)
      case "/app/installations/17/access_tokens":
        return Response.json({ token: randomBytes(32).toString("hex"), expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      case "/installation/repositories": return Response.json({ repositories: accessible ? [repo] : [] })
      default: throw new Error(`Unexpected GitHub request: ${input}`)
    }
  }, Date.now, store)
  const { app, close } = await createServer({ config, github, store, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
  await github.configureApp({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin", teamId: null },
    { clientId: "integration-client", clientSecret: randomBytes(32).toString("hex"), privateKey })

  const secret = randomBytes(32).toString("hex")
  const rule = 'Watch GitHub issues in example/project when opened, labeled with label "bug"'
  const addBot = async (systemPrompt: string) => {
    const response = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Triage", systemPrompt } })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().bot
  }
  const selected = await addBot(rule + "\n" + rule)
  await addBot(rule.replace("project", "other"))
  await addBot(rule.replace("bug", "enhancement"))
  const disabled = await addBot(rule)
  await store.upsertBot({ ...disabled, enabled: false })
  const issue = { number: 9, title: "Failure", body: "Steps to reproduce", labels: [{ name: "Bug" }] }
  const event = { installation: { id: 17 }, repository: { id: 91, full_name: repoName }, action: "opened", issue }
  const send = (id: string, patch = {}, key = secret) => {
    const payload = JSON.stringify({ ...event, ...patch })
    return app.inject({ method: "POST", url: "/hooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "issues", "x-github-delivery": id,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
    } })
  }
  assert.equal((await send("unconfigured")).statusCode, 503)
  await github.connections.saveWebhookSecret(secret)
  assert.equal((await send("invalid-signature", {}, "wrong")).statusCode, 401)
  assert.equal((await send("different-installation", { installation: { id: 99 } })).json().handled, false)
  assert.equal((await send("different-action", { action: "edited" })).json().handled, false)
  assert.equal((await send("different-label", { action: "labeled", label: { name: "other" } })).json().handled, false)
  assert.equal((await send("pull-request", { issue: { ...issue, pull_request: {} } })).json().handled, false)
  installed = false
  assert.equal((await send("repository-removed")).json().handled, false)
  installed = true
  issuesPermission = false
  assert.equal((await send("permission-revoked")).json().handled, false)
  issuesPermission = true
  accessible = false
  assert.equal((await send("not-in-owner-catalog")).json().handled, false)
  accessible = true
  const labeled = { action: "labeled", label: { name: "bug" } }
  offline = true
  assert.equal((await send("redelivery", labeled)).statusCode, 503)
  offline = false
  const result = await send("redelivery", labeled)
  assert.equal(result.json().handled, true, result.body)
  assert.equal((await send("redelivery", labeled)).json().deduplicated, true)
  const edited = await app.inject({ method: "PATCH", url: `/api/bots/${selected.id}`, payload: { systemPrompt: "No active watches." } })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal((await send("after-unsubscribe")).json().handled, false)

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

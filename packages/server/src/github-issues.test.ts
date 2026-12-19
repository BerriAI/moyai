import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { loadConfig } from "./config.js"
import { GitHubAccess } from "./github.js"
import { createServer } from "./index.js"
import { WarmEndpointPoolProvider } from "./runtime/opensandbox.js"

test("signed subscribed issues start one ordinary background task per matching bot", async t => {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const github = new GitHubAccess(config)
  const repo = { id: "91", name: "Example/project", installationId: 17 }
  github.issueRepositories = async () => [repo]
  let accessible = true
  github.repositoryCatalog = async () => ({
    organization: "Example",
    repositories: accessible ? [{
      id: repo.id, name: "project", fullName: repo.name, archived: false, private: true,
      defaultBranch: "main", description: "", htmlUrl: "https://github.com/Example/project", cloneUrl: "https://github.com/Example/project.git",
    }] : [],
  })
  const { app, store, close } = await createServer({ config, github, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const secret = "fixture"
  await github.connections.saveWebhookSecret(secret)
  const rule = 'Watch GitHub issues in example/project when opened, labeled with label "bug"'
  async function bot(systemPrompt: string) {
    const result = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Triage", systemPrompt } })
    return result.json().bot
  }
  const selected = await bot(rule + "\n" + rule)
  await bot(rule.replace("project", "other"))
  await bot(rule.replace("bug", "enhancement"))
  const disabled = await bot(rule)
  await store.upsertBot({ ...disabled, enabled: false })
  const event = {
    installation: { id: 17 }, repository: { id: 91, full_name: repo.name }, action: "opened",
    issue: { number: 9, title: "Failure", body: "Steps to reproduce", labels: [{ name: "Bug" }] },
  }
  async function send(id: string, patch = {}, key = secret) {
    const payload = JSON.stringify({ ...event, ...patch })
    return app.inject({ method: "POST", url: "/hooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "issues", "x-github-delivery": id,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
    } })
  }
  assert.equal((await send("off")).json().handled, false)
  const subscribe = (subscribed: boolean) => app.inject({
    method: "PUT", url: "/api/admin/integrations/github/issues", payload: { id: repo.id, subscribed },
  })
  assert.equal((await subscribe(true)).statusCode, 200)
  assert.equal((await send("unsigned", {}, "wrong")).statusCode, 401)
  assert.equal((await send("installation", { installation: { id: 99 } })).json().handled, false)
  assert.equal((await send("edit", { action: "edited" })).json().handled, false)
  assert.equal((await send("label", { action: "labeled", label: { name: "other" } })).json().handled, false)
  accessible = false
  assert.equal((await send("revoked")).json().handled, false)
  accessible = true
  const result = await send("valid")
  assert.equal(result.json().handled, true, result.body)
  assert.equal((await send("valid")).json().deduplicated, true)
  const second = await bot(rule)
  const start = github.repositoryCatalog
  let offline = true
  github.repositoryCatalog = async userId => {
    if (offline) throw new Error("Temporary outage")
    return start(userId)
  }
  assert.equal((await send("retry")).statusCode, 503)
  offline = false
  assert.equal((await send("retry")).json().handled, true)
  assert.equal((await send("retry")).json().deduplicated, true)
  assert.equal((await subscribe(false)).statusCode, 200)
  assert.equal((await send("removed")).json().handled, false)
  const tasks = (await store.listSessions()).filter(session => session.taskKey)
  assert.equal(tasks.length, 3)
  assert.equal(tasks.filter(task => task.botId === selected.id).length, 2)
  assert.equal(tasks.filter(task => task.botId === second.id).length, 1)
  for (const task of tasks) {
    assert.equal(task.teamId, "team-default")
    assert.equal(task.userId, selected.ownerId)
    const run = await store.findRunByOperationKey(task.id, task.taskKey!)
    assert.match(run!.prompt, /example\/project#9 opened/)
    assert.equal((await store.turnStart(task.id, run!.id))?.background, true)
  }
})

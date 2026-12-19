import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { it, after } from "node:test"
import type { AddressInfo } from "node:net"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GitHubAccess, MOYAI_PR_ATTRIBUTION } from "../github.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerDelegation } from "../routes/delegation.js"
import { internalMcpAccess } from "./delegation-access.js"
import type { Run, Session } from "@moyai/shared"
import { SecretBox } from "../workspace/messages.js"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()

const baseConfigValues = {
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.com",
  MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_CHECKPOINT_STORAGE: "local",
  GITHUB_ORGANIZATION: "Example",
  GITHUB_APP_ID: "42",
  GITHUB_APP_SLUG: "moyai-test",
  GITHUB_APP_PRIVATE_KEY: pem,
  GITHUB_USER_APP_CLIENT_ID: "client-id",
  GITHUB_USER_APP_CLIENT_SECRET: randomBytes(32).toString("base64url"),
}

const prInput = {
  path: "repositories/Example/project",
  repository: "Example/project",
  branch: "feature/agent-fix",
  commit: "a".repeat(40),
  title: "Fix by agent",
  body: "Agent-opened pull request.",
}

const installation = {
  id: 17, app_id: 42,
  account: { login: "Example", type: "Organization" },
  repository_selection: "selected",
  permissions: { contents: "write", pull_requests: "write" },
}

async function makeRunnerServer(pushError?: { error: string; reason?: string }) {
  const pushBodies: unknown[] = []
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/git?") && req.method === "GET") {
      const { path, repository, branch, commit } = prInput
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ repositories: [{
        path, repository, branch, dirty: true, ahead: 1, upstream: null,
        lastCommit: { id: commit, subject: prInput.title, body: "" },
      }] }))
      return
    }
    if (req.url === "/git/push" && req.method === "POST") {
      let body = ""
      req.on("data", chunk => { body += chunk })
      req.on("end", () => {
        pushBodies.push(JSON.parse(body))
        const conflict = pushBodies.length === 1 && pushError
        res.writeHead(conflict ? 409 : 200, { "content-type": "application/json" })
        res.end(JSON.stringify(conflict || { ok: true }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0)
  await once(server, "listening")
  const port = (server.address() as AddressInfo).port
  return { server, endpoint: `http://localhost:${port}`, pushBodies }
}

async function setup(options: {
  epochMismatch?: boolean
  foreignRepo?: boolean
  runFinished?: boolean
  sandboxMissing?: boolean
  /** When set, the PR list returns an open PR with this base branch instead of an empty list. */
  existingPrBase?: string
  matchingPrAfterOtherBase?: boolean
  /** Simulates a concurrent creation race: first pr-list empty, POST returns 422 duplicate, recovery pr-list returns a PR. */
  concurrentRace?: boolean
  pushError?: { error: string; reason?: string }
} = {}) {
  const sandboxId = "sandbox-abc"
  const writerEpoch = 3
  const scoped = randomBytes(32).toString("base64url")
  const githubCalls: string[] = []
  const patchBodies: Array<{ number: number; body: unknown }> = []
  const commentBodies: string[] = []

  const { server: runnerServer, endpoint: runnerEndpoint, pushBodies } = await makeRunnerServer(options.pushError)

  const store = new MemoryStore()

  const session: Session = {
    id: "sess-pr-test",
    title: "Agent PR session",
    userId: "user-1",
    teamId: null,
    isBotChat: false,
    botId: null,
    folderId: null,
    parentSessionId: null,
    linkedFromSessionId: null,
    harnessId: "claude-code",
    blueprintId: "portable-default",
    modelId: "claude-3-5-sonnet",
    runtimeProfile: "portable",
    status: "running",
    nativeSessionId: null,
    sandboxId: options.sandboxMissing ? null : sandboxId,
    sandboxEndpoint: options.sandboxMissing ? null : runnerEndpoint,
    writerEpoch,
    latestCheckpointKey: null,
    checkpointNativeSessionId: null,
    latestEventSeq: 0,
    lastActiveAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await store.createSession(session)

  const run: Run = {
    initiatorUserId: session.userId,
    initiatorSource: "web",
    id: "run-pr-test",
    sessionId: session.id,
    operationKey: "op-pr-test",
    status: "running",
    prompt: "Open a PR",
    harnessId: "claude-code",
    modelId: "claude-3-5-sonnet",
    sandboxId: options.epochMismatch ? "sandbox-old" : sandboxId,
    writerEpoch: options.epochMismatch ? 1 : writerEpoch,
    traceId: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: options.runFinished ? new Date().toISOString() : null,
  }
  await store.createRun(run)
  const key = `workspace:github:link:${session.userId}`
  const box = new SecretBox(baseConfigValues.MOYAI_SESSION_SECRET, "moyai-github-v1")
  await store.updateGatewayGrant(key, async () => box.seal(key, { clientId: baseConfigValues.GITHUB_USER_APP_CLIENT_ID, login: "requester", token: scoped }))

  const targetOrg = options.foreignRepo ? "ForeignOrg" : "Example"

  const github = new GitHubAccess(
    loadConfig({ ...baseConfigValues, GITHUB_ORGANIZATION: targetOrg }),
    async (resource, init?) => {
      const path = new URL(String(resource)).pathname
      const method = (init?.method ?? "GET").toUpperCase()
      if (method === "PATCH" && path.startsWith("/repos/Example/project/pulls/")) {
        const num = Number(path.split("/").at(-1))
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        patchBodies.push({ number: num, body })
        githubCalls.push(`pr-patch-${num}`)
        return Response.json({ number: num })
      }
      if (method === "POST" && path === "/repos/Example/project/issues/42/comments") {
        githubCalls.push("pr-comment")
        commentBodies.push((init?.body ? JSON.parse(String(init.body)) : {}).body)
        return Response.json({ id: 1 }, { status: 201 })
      }
      if (method === "GET" && path.startsWith("/repos/Example/project/pulls/")) {
        return Response.json({
          number: Number(path.split("/").at(-1)), state: "open", mergeable: true, head: { sha: "b".repeat(40) },
        })
      }
      switch (path) {
        case "/repos/Example/project/installation":
          githubCalls.push("installation")
          return Response.json(installation)
        case "/app/installations/17/access_tokens":
          githubCalls.push("grant")
          return Response.json(
            { token: scoped, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
            { status: 201 },
          )
        case "/repos/Example/project":
          githubCalls.push("repository")
          return Response.json({
            id: 7, owner: { login: "Example" }, name: "project",
            description: null, default_branch: "main", private: true, archived: false,
            permissions: { push: true },
          })
        case "/repos/Example/project/pulls":
          if (new URL(String(resource)).searchParams.get("state") === "open") {
            githubCalls.push("pr-list")
            if (options.matchingPrAfterOtherBase) {
              const base = new URL(String(resource)).searchParams.get("base")
              return Response.json([
                { number: 98, base: { ref: "release" } },
                { number: 99, base: { ref: "main" } },
              ].filter(pr => !base || pr.base.ref === base))
            }
            if (options.existingPrBase !== undefined) {
              return Response.json([{ number: 99, base: { ref: options.existingPrBase } }])
            }
            if (options.concurrentRace && githubCalls.includes("pr-create")) {
              return Response.json([{ number: 99, base: { ref: "main" } }])
            }
            return Response.json([])
          }
          githubCalls.push("pr-create")
          if (options.concurrentRace) {
            return new Response("A pull request already exists for this branch.", { status: 422 })
          }
          return Response.json({ number: 42 }, { status: 201 })
        default:
          throw new Error(`Unexpected GitHub API path: ${path}`)
      }
    },
    undefined,
    store,
  )

  const config = loadConfig(baseConfigValues)
  const sessions = new SessionOrchestrator(config, store, {} as never, {} as never, new LiteLLMGateway(config), github)

  return { config, sessions, run, session, store, githubCalls, pushBodies, patchBodies, commentBodies, runnerServer }
}

it("traces MCP pull request failures before push and on push conflict without changing HTTP 200", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const pushError = "The remote branch has newer commits. Update your branch before opening a pull request."
  const reason = "non_fast_forward"
  const { config, sessions, run, store, githubCalls, pushBodies, runnerServer } = await setup({
    pushError: { error: pushError, reason },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const call = async (args = prInput) => {
    const response = await app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: args } },
    })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }

  const invalidBranch = await call({ ...prInput, branch: "main" })
  assert.equal(invalidBranch.isError, true)
  assert.match(invalidBranch.content[0].text, /Create a feature branch/)
  assert.equal(pushBodies.length, 0)

  const conflict = await call()
  assert.equal(conflict.isError, true)
  assert.equal(conflict.content[0].text, `${pushError} (${reason})`)
  assert.ok(!githubCalls.includes("pr-create"))

  const success = await call({ ...prInput, commit: "b".repeat(40) })
  assert.notEqual(success.isError, true)
  assert.equal(success.content[0].text, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 2)

  const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.open_pull_request")
  assert.deepEqual(spans.map(span => span.status), [
    { code: SpanStatusCode.ERROR, message: "HTTP 422" },
    { code: SpanStatusCode.ERROR, message: "HTTP 409" },
    { code: SpanStatusCode.OK },
  ])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.stage"]), ["prepare", "push", "publish"])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.push_reason"]), [undefined, reason, undefined])
})

it("records a filtered exception for an unexpected MCP pull request failure", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const { config, sessions, run, store, runnerServer } = await setup()
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })

  const privateDetail = randomBytes(32).toString("hex")
  const getSession = store.getSession.bind(store)
  let reads = 0
  t.mock.method(store, "getSession", async (id: string) => {
    if (++reads > 1) throw new TypeError(privateDetail, { cause: Object.assign(new Error(privateDetail), { code: "ECONNREFUSED" }) })
    return getSession(id)
  })
  const { token, url } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json().result, {
    isError: true, content: [{ type: "text", text: "Could not open the pull request. Try again." }],
  })
  const span = exporter.getFinishedSpans().find(span => span.name === "moyai.open_pull_request")
  assert.ok(span)
  assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message: "Unexpected pull request error (TypeError)" })
  const event = span.events.find(event => event.name === "exception")
  assert.deepEqual(event?.attributes, {
    "exception.type": "TypeError", "exception.message": "Unexpected pull request error (TypeError): ECONNREFUSED",
  })
  assert.ok(!JSON.stringify({ status: span.status, events: span.events }).includes(privateDetail))
})

it("opens a browser PR during a running turn only for the selected commit", async t => {
  const { sessions, session, pushBodies, runnerServer } = await setup()
  t.after(() => { runnerServer.close() })
  await assert.rejects(sessions.openPullRequest(session, { ...prInput, commit: "b".repeat(40) }),
    /checkout changed/i)
  assert.equal(pushBodies.length, 0)

  const result = await sessions.openPullRequest(session, prInput)
  assert.equal(result.url, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 1)
  const push = pushBodies[0] as Record<string, unknown>
  assert.equal(push.commit, prInput.commit)
  assert.equal(push.runId, undefined)
})

it("opens a ready-for-review PR from an active run via the agent tool path", async () => {
  const { sessions, run, store, pushBodies, runnerServer } = await setup()
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, { ...prInput, updateExisting: false })

  assert.equal(result.url, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 1)
  const push = pushBodies[0] as Record<string, unknown>
  assert.equal(push.repository, "Example/project")
  assert.equal(push.branch, prInput.branch)
  assert.equal(push.commit, prInput.commit)
  assert.equal(push.sessionId, "sess-pr-test")
  assert.equal(push.writerEpoch, 3)
  assert.equal(push.runId, "run-pr-test")
  assert.equal(push.token, undefined)
  assert.match((push.relay as { url: string }).url, /\/api\/internal\/git\/Example\/project\.git$/)
  const tracked = await store.getSessionPullRequest(prInput.repository, 42)
  assert.equal(tracked?.sessionId, run.sessionId)
  assert.equal(tracked?.headSha, prInput.commit)
})

it("rejects with a clear error when the run's sandbox epoch is stale", async () => {
  const { sessions, run, runnerServer } = await setup({ epochMismatch: true })
  after(() => runnerServer.close())

  await assert.rejects(
    sessions.openPullRequestFromRun(run, prInput),
    { message: /Session workspace has changed/ },
  )
})

it("rejects a foreign repository outside the configured GitHub organization", async () => {
  const { sessions, run, runnerServer } = await setup({ foreignRepo: true })
  after(() => runnerServer.close())

  await assert.rejects(
    sessions.openPullRequestFromRun(run, prInput),
    { message: /outside the configured GitHub organization/ },
  )
})

it("patches title and body when update_description is explicitly set and base matches", async () => {
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ existingPrBase: "main" })
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, {
    ...prInput, body: prInput.body + "\n\nGenerated with Claude Code", updateDescription: true,
  })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "branch must be pushed")
  assert.ok(githubCalls.includes("pr-patch-99"), "must PATCH the existing PR")
  assert.equal(patchBodies.length, 1)
  const patch = patchBodies[0] as { number: number; body: { title: string; body: string } }
  assert.equal(patch.body.title, prInput.title)
  assert.equal(patch.body.body, prInput.body + "\n\n" + MOYAI_PR_ATTRIBUTION)
  assert.ok(!githubCalls.includes("pr-create"), "must not create a duplicate PR")
})

it("updates the PR targeting the requested base when the head has another open PR", async () => {
  const { sessions, run, patchBodies, runnerServer } = await setup({ matchingPrAfterOtherBase: true })
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, { ...prInput, updateDescription: true })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.deepEqual(patchBodies.map(patch => patch.number), [99])
})

it("does not patch PR metadata on an ordinary agent retry without update_description", async () => {
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ existingPrBase: "main" })
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, { ...prInput })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "branch must still be pushed on retry")
  assert.equal(patchBodies.length, 0, "must not PATCH PR metadata without explicit opt-in")
  assert.ok(!githubCalls.includes("pr-create"), "must not create a duplicate PR")
})

it("applies updateDescription PATCH via the duplicate-422 recovery path when a concurrent caller races creation", async () => {
  // Sequence: first pr-list empty → push → POST 422 duplicate → recovery pr-list returns PR → PATCH
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ concurrentRace: true })
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, { ...prInput, updateDescription: true })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "must push exactly once despite the creation race")
  assert.ok(githubCalls.includes("pr-create"), "POST must have been attempted")
  assert.ok(githubCalls.includes("pr-patch-99"), "must PATCH via recovery path")
  assert.equal(patchBodies.length, 1)
  const patch = patchBodies[0] as { number: number; body: { title: string; body: string } }
  assert.equal(patch.body.title, prInput.title)
  assert.equal(patch.body.body, prInput.body + "\n\n" + MOYAI_PR_ATTRIBUTION)
  // push came before the PATCH (recovery does not re-push)
  assert.ok(githubCalls.indexOf("pr-patch-99") > githubCalls.indexOf("pr-create"))
})

it("does not PATCH via the duplicate-422 recovery path without explicit update_description", async () => {
  // Same race, no opt-in: recovery returns the URL without touching PR metadata
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ concurrentRace: true })
  after(() => runnerServer.close())

  const result = await sessions.openPullRequestFromRun(run, { ...prInput })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "must push exactly once")
  assert.ok(githubCalls.includes("pr-create"), "POST must have been attempted")
  assert.equal(patchBodies.length, 0, "must not PATCH without explicit opt-in")
})

it("posts a PR comment as the requester and withholds the tool from untrusted wake turns", async t => {
  const { config, sessions, run, store, commentBodies, githubCalls, runnerServer } = await setup()
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })

  const grantFor = (runId: string) => internalMcpAccess(config, "delegation", {
    runId, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const call = async (runId: string, method: string, params: Record<string, unknown>) => {
    const { token, url } = grantFor(runId)
    const response = await app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method, params },
    })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }
  const commentArgs = { repository: "Example/project", prNumber: 42, body: "bugbot run" }

  const posted = await call(run.id, "tools/call", { name: "comment_on_pull_request", arguments: commentArgs })
  assert.equal(posted.isError, undefined, JSON.stringify(posted))
  assert.equal(posted.content[0].text, "Commented on Example/project#42.")
  assert.deepEqual(commentBodies, ["bugbot run"])
  assert.ok(githubCalls.includes("pr-comment"))

  // Wake turns carry untrusted PR text in their prompts, so they never get the tool.
  for (const [id, operationKey] of [["run-pr-wake", "pr-review:42:head:evt"], ["run-watch-wake", "session-wake:watch-1"]]) {
    await store.createRun({ ...run, id, operationKey })
    const tools = await call(id, "tools/list", {})
    assert.ok(!tools.tools.some((tool: { name: string }) => tool.name === "comment_on_pull_request"), operationKey)
  }

  // Automation-initiated turns have no requester to speak as.
  await store.createRun({ ...run, id: "run-pr-automation", initiatorSource: "automation" })
  const refused = await call("run-pr-automation", "tools/call", { name: "comment_on_pull_request", arguments: commentArgs })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /linked user must start a new turn/)
  assert.deepEqual(commentBodies, ["bugbot run"])
})

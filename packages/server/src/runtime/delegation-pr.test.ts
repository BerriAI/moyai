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
import type { OpenSessionPullRequest, Run, Session } from "@moyai/shared"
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

async function makeRunnerServer(
  pushError?: { status?: number; error: string; reason?: string; checkoutMismatch?: string; attempts?: number },
  rebaseResult?: { status?: number; body: Record<string, unknown> },
) {
  const pushBodies: unknown[] = []
  const rebaseBodies: unknown[] = []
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
        const failLimit = pushError?.attempts ?? 1
        const conflict = pushError && pushBodies.length <= failLimit
          ? { error: pushError.error, reason: pushError.reason, checkoutMismatch: pushError.checkoutMismatch }
          : false
        res.writeHead(conflict ? pushError?.status ?? 409 : 200, { "content-type": "application/json" })
        res.end(JSON.stringify(conflict || { ok: true }))
      })
      return
    }
    if (req.url === "/git/rebase" && req.method === "POST" && rebaseResult) {
      let body = ""
      req.on("data", chunk => { body += chunk })
      req.on("end", () => {
        rebaseBodies.push(JSON.parse(body))
        res.writeHead(rebaseResult.status ?? 200, { "content-type": "application/json" })
        res.end(JSON.stringify(rebaseResult.body))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0)
  await once(server, "listening")
  const port = (server.address() as AddressInfo).port
  return { server, endpoint: `http://localhost:${port}`, pushBodies, rebaseBodies }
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
  repositoryStatus?: () => number
  repositoryName?: () => string
  repositoryPushPermission?: () => boolean | undefined
  managedInstallation?: () => Response
  createStatus?: () => number
  githubResponse?: (path: string, method: string) => Response | undefined
  pushError?: Parameters<typeof makeRunnerServer>[0]
  rebaseResult?: { status?: number; body: Record<string, unknown> }
} = {}) {
  const sandboxId = "sandbox-abc"
  const writerEpoch = 3
  const scoped = randomBytes(32).toString("base64url")
  const githubCalls: string[] = []
  const patchBodies: Array<{ number: number; body: unknown }> = []

  const { server: runnerServer, endpoint: runnerEndpoint, pushBodies, rebaseBodies } = await makeRunnerServer(options.pushError, options.rebaseResult)

  const store = new MemoryStore()
  await store.createUser({
    id: "user-1", email: "member@example.test", name: "Member", role: "member", teamId: null, passwordHash: null,
    disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })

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
  if (options.managedInstallation) {
    const appKey = "workspace:github:app"
    await store.updateGatewayGrant(appKey, async () => box.seal(appKey, {
      app: { id: 42, slug: "moyai-test", client_id: baseConfigValues.GITHUB_USER_APP_CLIENT_ID,
        client_secret: baseConfigValues.GITHUB_USER_APP_CLIENT_SECRET, pem },
      installations: [{ id: installation.id, organization: "Example" }],
    }))
  }

  const targetOrg = options.foreignRepo ? "ForeignOrg" : "Example"

  const github = new GitHubAccess(
    loadConfig({ ...baseConfigValues, GITHUB_ORGANIZATION: targetOrg, ...(options.managedInstallation ? {
      GITHUB_APP_ID: undefined, GITHUB_USER_APP_CLIENT_ID: undefined,
    } : {}) }),
    async (resource, init?) => {
      const path = new URL(String(resource)).pathname
      const method = (init?.method ?? "GET").toUpperCase()
      const override = options.githubResponse?.(path, method)
      if (override) return override
      if (method === "PATCH" && path.startsWith("/repos/Example/project/pulls/")) {
        const num = Number(path.split("/").at(-1))
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        patchBodies.push({ number: num, body })
        githubCalls.push(`pr-patch-${num}`)
        return Response.json({ number: num })
      }
      if (method === "GET" && path.startsWith("/repos/Example/project/pulls/")) {
        return Response.json({
          number: Number(path.split("/").at(-1)), state: "open", mergeable: true, head: { sha: "b".repeat(40) },
        })
      }
      switch (path) {
        case "/repos/Example/project/installation":
          githubCalls.push("installation")
          if (options.managedInstallation) return options.managedInstallation()
          return Response.json(installation)
        case "/app/installations/17/access_tokens":
          githubCalls.push("grant")
          return Response.json(
            { token: scoped, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
            { status: 201 },
          )
        case "/repos/Example/project":
          githubCalls.push("repository")
          if (options.repositoryStatus?.() === 401) return new Response(null, { status: 401 })
          if (options.repositoryStatus?.() === 403) {
            return Response.json({ message: "Private upstream detail: secondary rate limit" }, { status: 403 })
          }
          const push = options.repositoryPushPermission ? options.repositoryPushPermission() : true
          return Response.json({
            id: 7, owner: { login: "Example" }, name: options.repositoryName?.() ?? "project",
            description: null, default_branch: "main", private: true, archived: false,
            ...(push === undefined ? {} : { permissions: { push } }),
          })
        case "/repos/Example/project/branches/release":
          return Response.json({ name: "renamed-release" })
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
          if (options.createStatus?.() === 503) return new Response(null, { status: 503 })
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

  return { config, sessions, run, session, store, github, githubCalls, pushBodies, rebaseBodies, patchBodies, runnerServer }
}

it("honors old delegation grants for OAuth PRs only, including at git relay redemption", async t => {
  const { config, sessions, run, store, github, githubCalls, pushBodies, runnerServer } = await setup()
  const app = Fastify()
  registerDelegation(app, config, store, sessions, github)
  t.after(async () => { await app.close(); runnerServer.close() })
  const binding = { runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch }
  // Reproduce the pre-upgrade format independently of the current issuer.
  const legacyContext = "moyai-internal-mcp-v1"
  const legacy = new SecretBox(config.sessionSecret, legacyContext).seal("delegation", {
    ...binding, expires: Date.now() + 60_000,
  })
  const current = internalMcpAccess(config, "delegation", binding)
  const call = async (token: string, list = false, args: OpenSessionPullRequest = prInput) => {
    const response = await app.inject({
      method: "POST", url: new URL(current.url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", ...(list ? { method: "tools/list" } : {
        method: "tools/call", params: { name: "open_pull_request", arguments: args },
      }) },
    })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }
  assert.deepEqual((await call(legacy, true)).tools.map((tool: { name: string }) => tool.name), ["open_pull_request"])
  const [legacyPr] = (await call(legacy, true)).tools
  assert.match(legacyPr.description, /^Open a ready-for-review pull request/)
  assert.match(legacyPr.inputSchema.properties.baseBranch.description, /Required when asOriginalRequester is true/)
  assert.match(legacyPr.inputSchema.properties.branch.description, /checked out at path.*once per branch, not in parallel/)
  const emptyGrantPr = (await call(current.token, true)).tools.find((tool: { name: string }) => tool.name === "open_pull_request")
  assert.ok(emptyGrantPr)
  assert.match(emptyGrantPr.description, /No GitHub repositories are granted on this turn.*will be rejected/)
  assert.ok((await call(current.token, true)).tools.some((tool: { name: string }) => tool.name === "export_local_handoff"))
  assert.match((await call(current.token)).content[0].text, /outside the run's GitHub grant/)
  const requestOnly = internalMcpAccess(config, "delegation", { ...binding, handoffOnly: true })
  const [handoffPr] = (await call(requestOnly.token, true)).tools
  assert.equal(handoffPr.name, "open_pull_request")
  assert.match(handoffPr.description, /handoff-only.*asOriginalRequester: true and an explicit baseBranch/)
  assert.match(handoffPr.inputSchema.properties.asOriginalRequester.description, /Required \(true\) on this handoff-only turn/)
  assert.match(handoffPr.inputSchema.properties.baseBranch.description, /Required on handoff-only turns/)
  assert.deepEqual((await call(requestOnly.token, true)).tools.map((tool: { name: string }) => tool.name), ["open_pull_request"])
  assert.match((await call(requestOnly.token)).content[0].text, /only request a handoff/)
  assert.deepEqual(await call(requestOnly.token), {
    isError: true,
    content: [{ type: "text", text: "Moyai tool error: github.open_pull_request_handoff_only_turn\nGitHub operation failed: handoff_only_turn. This turn can only request a handoff to the original requester. Retry with asOriginalRequester: true and an explicit baseBranch." }],
  })
  const localOnly = internalMcpAccess(config, "delegation", { ...binding, localHandoffOnly: true })
  assert.deepEqual((await call(localOnly.token, true)).tools.map((tool: { name: string }) => tool.name), ["export_local_handoff"])
  const rejectedHandoff = await call(legacy, false, { ...prInput, handoffId: "f".repeat(64) })
  assert.equal(rejectedHandoff.isError, true)
  assert.match(rejectedHandoff.content[0].text,
    /^Moyai tool error: github\.open_pull_request_legacy_handoff_grant\n.*Start a fresh turn to approve a repository-scoped handoff\.$/)
  assert.equal(githubCalls.length, 0)
  assert.match((await call(legacy)).content[0].text, /\/pull\/42$/)
  assert.equal(pushBodies.length, 1)
  await github.connections.disconnect(run.initiatorUserId!)
  assert.match((await call(legacy)).content[0].text, /Connect your GitHub account/)
  const { relay } = pushBodies[0] as { relay: { capability: string } }
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected Git transport"))
  await assert.rejects(sessions.credentials.github.gitWrite(relay.capability, prInput.repository, undefined,
    new AbortController().signal), /Connect your GitHub account/)
  assert.equal(githubCalls.includes("installation"), false)
})

it("tells the agent how to proceed when GitHub does not confirm push access", async t => {
  let push: boolean | undefined = false
  const { config, sessions, run, store, github, githubCalls, pushBodies, runnerServer } = await setup({
    repositoryPushPermission: () => push,
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions, github)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { url, token } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch, repositories: [prInput.repository],
  })

  for (push of [false, undefined]) {
    const response = await app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
    })
    assert.equal(response.statusCode, 200)
    const result = response.json().result
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, "Moyai tool error: github.open_pull_request_repo_write_denied\nGitHub operation failed: repo_write_denied. GitHub did not confirm push access to this repository for your linked account. Ask a repository maintainer to check your write access or open the pull request from your patch. Do not retry until access changes.")
  }
  assert.deepEqual(githubCalls, ["repository", "repository"])
  assert.equal(pushBodies.length, 0)
})

it("diagnoses managed GitHub App pull request write denials without retrying the write", async t => {
  let push: boolean | undefined
  let lookup = () => new Response(null, { status: 404 })
  const { sessions, run, githubCalls, pushBodies, runnerServer } = await setup({
    repositoryPushPermission: () => push,
    managedInstallation: () => lookup(),
  })
  t.after(() => { runnerServer.close() })
  const open = () => sessions.git.pullRequests.openFromRun(run, prInput, [prInput.repository])

  await assert.rejects(open(), {
    statusCode: 403, reason: "app_not_installed",
    message: /Moyai administrator or the Moyai GitHub connection owner.*https:\/\/moyai\.example\.com\/api\/github\/install\/start.*GitHub organization owner.*add this repository/,
  })
  lookup = () => Response.json({ ...installation, permissions: { contents: "read" } })
  push = false
  await assert.rejects(open(), {
    statusCode: 403, reason: "app_missing_contents_write",
    message: /Contents: write.*https:\/\/github\.com\/organizations\/Example\/settings\/installations\/17/,
  })
  lookup = () => Response.json(installation)
  await assert.rejects(open(), {
    statusCode: 403, reason: "user_lacks_push", message: /linked account.*maintainer.*patch/,
  })
  lookup = () => new Response(null, { status: 503 })
  await assert.rejects(open(), { statusCode: 403, reason: "repo_write_denied" })
  assert.deepEqual(githubCalls, Array.from({ length: 4 }, () => ["repository", "installation"]).flat())
  assert.equal(pushBodies.length, 0)

  push = true
  githubCalls.length = 0
  assert.deepEqual(await open(), { url: "https://github.com/Example/project/pull/42" })
  assert.equal(githubCalls.includes("installation"), false)
  assert.equal(pushBodies.length, 1)
})

it("records the repository only on linked pull request write denials", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  let push = false
  let lookup = () => new Response(null, { status: 404 })
  const { config, sessions, run, store, runnerServer } = await setup({
    repositoryPushPermission: () => push,
    managedInstallation: () => lookup(),
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { url, token } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch, repositories: [prInput.repository],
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

  await call()
  lookup = () => Response.json({ ...installation, permissions: { contents: "read" } })
  await call()
  lookup = () => Response.json(installation)
  const noPush = await call()
  assert.equal(noPush.isError, true)
  assert.match(noPush.content[0].text, /^Moyai tool error: github\.open_pull_request_user_lacks_push\n.*Do not retry until access changes\.$/)
  lookup = () => new Response(null, { status: 503 })
  await call()
  await call({ ...prInput, repository: "Example/other" })
  push = true
  await call()

  const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.open_pull_request")
  assert.deepEqual(spans.map(({ attributes }) => [
    attributes["moyai.pull_request.failure_reason"], attributes["moyai.pull_request.repository"],
  ]), [
    ["app_not_installed", prInput.repository],
    ["app_missing_contents_write", prInput.repository],
    ["user_lacks_push", prInput.repository],
    ["repo_write_denied", prInput.repository],
    ["repo_outside_grant", undefined],
    [undefined, undefined],
  ])
})

it("checks the requesting and approving scopes before creating, notifying or consuming a handoff", async t => {
  const { sessions, run, githubCalls, pushBodies, runnerServer } = await setup()
  t.after(() => { runnerServer.close() })
  t.mock.method(sessions.credentials.github, "originalRequester", async () => ({ ...run, id: "first", initiatorUserId: "original" }))
  const request = t.mock.method(sessions.credentials.github, "requestPullRequestHandoff")
  const consume = t.mock.method(sessions.credentials.github, "consumePullRequest")
  let notices = 0
  sessions.notifyCredentialHandoff = async () => { notices++ }
  const input = { ...prInput, baseBranch: "main", asOriginalRequester: true }
  const blocked: Array<string[] | "legacy"> = [[], ["Example/other"], "legacy"]
  for (const scope of blocked) {
    await assert.rejects(sessions.git.pullRequests.openFromRun(run, input, scope), { statusCode: 403 })
  }
  assert.equal(request.mock.callCount(), 0)
  assert.equal(notices, 0)
  const pending = await sessions.git.pullRequests.openFromRun(run, input, [prInput.repository.toLowerCase()])
  assert.ok("actionId" in pending)
  assert.equal(notices, 1)
  const approval = { ...prInput, handoffId: pending.actionId }
  await assert.rejects(sessions.git.pullRequests.openFromRun(run, approval, ["Example/other"]), { statusCode: 403 })
  await assert.rejects(sessions.git.pullRequests.openFromRun(run, approval, "handoff-only"), { statusCode: 403 })
  await assert.rejects(sessions.git.pullRequests.openFromRun(run, prInput, "handoff-only"), { statusCode: 403 })
  await assert.rejects(sessions.git.pullRequests.openFromRun(run, { ...prInput, asOriginalRequester: true }, "handoff-only"), {
    statusCode: 422, message: "Specify the exact base branch before requesting a handoff.",
  })
  assert.equal(consume.mock.callCount(), 0)
  const requestOnly = await sessions.git.pullRequests.openFromRun(run, input, "handoff-only")
  assert.deepEqual(requestOnly, pending)
  assert.equal(githubCalls.length, 0)
  assert.equal(pushBodies.length, 0)
})

it("traces MCP pull request failures before push and on push conflict without changing HTTP 200", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const pushError = "The remote branch has newer commits. Update your branch before opening a pull request."
  const reason = "non_fast_forward"
  let repositoryStatus = 200
  let repositoryName = "project"
  let createStatus = 201
  const { config, sessions, run, store, githubCalls, pushBodies, runnerServer } = await setup({
    pushError: { error: pushError, reason },
    repositoryStatus: () => repositoryStatus,
    repositoryName: () => repositoryName,
    createStatus: () => createStatus,
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const call = async (args: OpenSessionPullRequest = prInput) => {
    const response = await app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: args } },
    })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }

  const denied = await call({ ...prInput, repository: "Example/other" })
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /outside the run's GitHub grant/)
  assert.equal(githubCalls.length, 0)
  const invalidBranch = await call({ ...prInput, branch: "main" })
  assert.equal(invalidBranch.isError, true)
  assert.match(invalidBranch.content[0].text, /Create a feature branch/)
  assert.equal(pushBodies.length, 0)

  const conflict = await call()
  assert.equal(conflict.isError, true)
  assert.match(conflict.content[0].text, /^Moyai tool error: github\.open_pull_request_non_fast_forward\n.*Update your branch before opening a pull request\.$/)
  assert.ok(!githubCalls.includes("pr-create"))

  const success = await call({ ...prInput, commit: "b".repeat(40) })
  assert.notEqual(success.isError, true)
  assert.equal(success.content[0].text, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 2)

  repositoryStatus = 401
  assert.equal((await call()).isError, true)
  assert.equal(pushBodies.length, 2)
  repositoryStatus = 200
  createStatus = 503
  const unavailable = await call()
  assert.equal(unavailable.isError, true)
  assert.match(unavailable.content[0].text, /^Moyai tool error: github\.open_pull_request_http_503_github_api_error\nGitHub HTTP 503: github_api_error\./)

  const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.open_pull_request")
  assert.deepEqual(spans.map(span => span.status), [
    { code: SpanStatusCode.ERROR, message: "HTTP 403" },
    { code: SpanStatusCode.ERROR, message: "HTTP 422" },
    { code: SpanStatusCode.ERROR, message: "HTTP 409" },
    { code: SpanStatusCode.OK },
    { code: SpanStatusCode.ERROR, message: "HTTP 403" },
    { code: SpanStatusCode.ERROR, message: "HTTP 502" },
  ])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.stage"]), ["prepare", "prepare", "push", "publish", "prepare", "publish"])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.push_reason"]), [undefined, undefined, reason, undefined, undefined, undefined])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.failure_reason"]), [
    "repo_outside_grant",
    "default_branch_head",
    reason,
    undefined,
    "github_auth_expired",
    "github_api_error",
  ])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.status_code"]), [403, 422, 409, undefined, 403, 502])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.error_class"]),
    ["GitHubAccessError", "GitHubAccessError", "GitHubAccessError", undefined, "GitHubAccessError", "GitHubAccessError"])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.upstream_status_code"]), [undefined, undefined, undefined, undefined, 401, 503])
  assert.deepEqual(spans.map(span => span.attributes["moyai.pull_request.upstream_error_class"]), [undefined, undefined, undefined, undefined, "http", "http"])

  repositoryName = "renamed-project"
  assert.equal((await call()).isError, true)
  repositoryName = "project"
  assert.equal((await call({ ...prInput, baseBranch: "release" })).isError, true)
  const mismatches = exporter.getFinishedSpans().filter(span => span.name === "moyai.open_pull_request").slice(spans.length)
  assert.deepEqual(mismatches.map(({ attributes }) => [
    attributes["moyai.pull_request.stage"],
    attributes["moyai.pull_request.failure_reason"],
    attributes["moyai.pull_request.status_code"],
    attributes["moyai.pull_request.upstream_error_class"],
    attributes["moyai.pull_request.upstream_status_code"],
  ]), [
    ["prepare", "github_repository_mismatch", 404, "identity_mismatch", 200],
    ["prepare", "base_branch_not_found", 422, "identity_mismatch", 200],
  ])

  repositoryStatus = 403
  const limited = await call()
  assert.equal(limited.isError, true)
  assert.equal(limited.content[0].text,
    "Moyai tool error: github.open_pull_request_http_403_github_rate_limited\nGitHub HTTP 403: github_rate_limited. GitHub rate limit reached. Try again shortly.")
  assert.equal(pushBodies.length, 3)
})

it("explains how to supply the pull request checkout path and commit SHA over MCP", async t => {
  const { config, sessions, run, store, pushBodies, runnerServer } = await setup()
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const call = async (args: Record<string, unknown>) => {
    const response = await app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: args } },
    })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }

  const invalid = await call({ ...prInput, path: undefined, commit: "abc1234" })
  assert.equal(invalid.isError, true)
  assert.equal(invalid.content[0].text, [
    "Moyai tool error: github.open_pull_request_invalid_arguments",
    "GitHub operation failed: invalid_arguments. Invalid pull request arguments:",
    "path: Missing checkout path (use the workspace-relative checkout directory containing .git, e.g. repositories/owner/name)",
    'commit: Expected a full 40- or 64-character lowercase hex SHA (run `git -C <path> rev-parse HEAD` after committing)',
  ].join("\n"))

  const wrongTypes = await call({ ...prInput, path: 42, commit: 42 })
  assert.equal(wrongTypes.isError, true)
  assert.match(wrongTypes.content[0].text, /^Moyai tool error: github\.open_pull_request_invalid_arguments\n/)
  assert.match(wrongTypes.content[0].text, /path: Expected a string.*workspace-relative checkout directory.*\)/)
  assert.match(wrongTypes.content[0].text, /commit: Expected a string.*git -C <path> rev-parse HEAD.*\)/)

  const emptyPath = await call({ ...prInput, path: "", commit: undefined })
  assert.equal(emptyPath.isError, true)
  assert.match(emptyPath.content[0].text, /path: Expected a nonempty path.*workspace-relative checkout directory/)
  assert.match(emptyPath.content[0].text, /commit: Missing commit SHA.*git -C <path> rev-parse HEAD/)

  const emptyCommit = await call({ ...prInput, commit: "" })
  assert.equal(emptyCommit.isError, true)
  assert.match(emptyCommit.content[0].text, /commit: Empty commit SHA.*git -C <path> rev-parse HEAD/)
  assert.equal(pushBodies.length, 0)

  const valid = await call(prInput)
  assert.notEqual(valid.isError, true)
  assert.equal(valid.content[0].text, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 1)
})

it("records safe failure reasons for invalid arguments, handoff-required, and pre-MCP rejections", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const { config, sessions, run, store, runnerServer } = await setup()
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })

  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const pathname = new URL(url).pathname

  // 1. Invalid arguments (short SHA) previously never created a moyai.open_pull_request span.
  const secretValue = "not-a-sha-secret-value"
  const invalid = await app.inject({
    method: "POST", url: pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: { ...prInput, commit: secretValue } } },
  })
  assert.equal(invalid.statusCode, 200)
  assert.deepEqual(invalid.json().result, {
    isError: true,
    content: [{
      type: "text",
      text: [
        "Moyai tool error: github.open_pull_request_invalid_arguments",
        "GitHub operation failed: invalid_arguments. Invalid pull request arguments:",
        'commit: Expected a full 40- or 64-character lowercase hex SHA (run `git -C <path> rev-parse HEAD` after committing)',
      ].join("\n"),
    }],
  })
  assert.ok(!invalid.json().result.content[0].text.includes(secretValue), "must not leak argument values into tool error text")
  const validateSpan = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request" && s.attributes["moyai.pull_request.stage"] === "validate")
  assert.ok(validateSpan, "must emit a validate span on invalid MCP arguments")
  assert.equal(validateSpan.status.code, SpanStatusCode.ERROR)
  assert.equal(validateSpan.attributes["moyai.pull_request.failure_reason"], "invalid_arguments")
  assert.equal(validateSpan.attributes["moyai.pull_request.invalid_fields"], "commit")
  assert.equal(validateSpan.attributes["moyai.pull_request.status_code"], 400)
  assert.equal(validateSpan.attributes["moyai.pull_request.error_class"], "ValidationError")
  assert.ok(!JSON.stringify(validateSpan.attributes).includes(secretValue), "must not leak argument values into span attributes")

  // 2. Credential handoff required previously left the span status OK/UNSET with no failure reason.
  t.mock.method(sessions.credentials.github, "originalRequester", async () => ({ ...run, id: "first", initiatorUserId: "original" }))
  const handoff = await app.inject({
    method: "POST", url: pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 2, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: { ...prInput, baseBranch: "main", asOriginalRequester: true } } },
  })
  assert.equal(handoff.statusCode, 200)
  assert.equal(handoff.json().result.isError, true)
  assert.match(handoff.json().result.content[0].text, /^Moyai tool error: github\.open_pull_request_credential_handoff_required\n/)
  const handoffSpan = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request" && s.attributes["moyai.pull_request.failure_reason"] === "credential_handoff_required")
  assert.ok(handoffSpan, "must record credential_handoff_required on span")
  assert.equal(handoffSpan.status.code, SpanStatusCode.ERROR)

  // 3. Pre-MCP auth/grant rejections record safe failure reason on the active span.
  const tracer = trace.getTracer("test")
  await tracer.startActiveSpan("http.delegation.invalid_grant", async parentSpan => {
    const res = await app.inject({
      method: "POST", url: pathname,
      headers: { authorization: "Bearer bad-token", accept: "application/json, text/event-stream" },
      payload: { id: 3, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
    })
    assert.equal(res.statusCode, 401)
    parentSpan.end()
  })
  const invalidGrantSpan = exporter.getFinishedSpans().find(s => s.name === "http.delegation.invalid_grant")
  assert.equal(invalidGrantSpan?.attributes["moyai.delegation.failure_reason"], "invalid_grant")
  assert.equal(invalidGrantSpan?.attributes["moyai.delegation.tool"], "open_pull_request")
  assert.equal(invalidGrantSpan?.attributes["moyai.pull_request.stage"], "authorize")
  assert.equal(invalidGrantSpan?.attributes["moyai.pull_request.error_class"], "DelegationRejection")

  await store.updateRun(run.id, { status: "completed" })
  await tracer.startActiveSpan("http.delegation.inactive_grant", async parentSpan => {
    const res = await app.inject({
      method: "POST", url: pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 4, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
    })
    assert.equal(res.statusCode, 403)
    parentSpan.end()
  })
  const inactiveGrantSpan = exporter.getFinishedSpans().find(s => s.name === "http.delegation.inactive_grant")
  assert.equal(inactiveGrantSpan?.attributes["moyai.delegation.failure_reason"], "inactive_grant")
  assert.equal(inactiveGrantSpan?.attributes["moyai.delegation.tool"], "open_pull_request")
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
    repositories: [prInput.repository],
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
    isError: true, content: [{ type: "text", text: "Moyai tool error: github.open_pull_request_unexpected_error\nGitHub operation failed: unexpected_error. Try again." }],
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
  await assert.rejects(sessions.git.pullRequests.open(session, { ...prInput, commit: "b".repeat(40) }),
    /checkout changed/i)
  assert.equal(pushBodies.length, 0)

  const result = await sessions.git.pullRequests.open(session, prInput)
  assert.equal(result.url, "https://github.com/Example/project/pull/42")
  assert.equal(pushBodies.length, 1)
  const push = pushBodies[0] as Record<string, unknown>
  assert.equal(push.commit, prInput.commit)
  assert.equal(push.runId, undefined)
})

it("opens a ready-for-review PR from an active run via the agent tool path", async () => {
  const { sessions, run, store, pushBodies, runnerServer } = await setup()
  after(() => runnerServer.close())

  const result = await sessions.git.pullRequests.openFromRun(run, { ...prInput, updateExisting: false })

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
  assert.equal(typeof push.readCapability, "string")
  assert.notEqual(push.readCapability, (push.relay as { capability: string }).capability)
  const tracked = await store.getSessionPullRequest(prInput.repository, 42)
  assert.equal(tracked?.sessionId, run.sessionId)
  assert.equal(tracked?.headSha, prInput.commit)
})

it("rejects with a clear error when the run's sandbox epoch is stale", async () => {
  const { sessions, run, runnerServer } = await setup({ epochMismatch: true })
  after(() => runnerServer.close())

  await assert.rejects(
    sessions.git.pullRequests.openFromRun(run, prInput),
    { message: /Session workspace has changed/ },
  )
})

it("rejects a foreign repository outside the configured GitHub organization", async () => {
  const { sessions, run, runnerServer } = await setup({ foreignRepo: true })
  after(() => runnerServer.close())

  await assert.rejects(
    sessions.git.pullRequests.openFromRun(run, prInput),
    { message: /outside the configured GitHub organization/ },
  )
})

it("patches title and body when update_description is explicitly set and base matches", async () => {
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ existingPrBase: "main" })
  after(() => runnerServer.close())

  const result = await sessions.git.pullRequests.openFromRun(run, {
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

  const result = await sessions.git.pullRequests.openFromRun(run, { ...prInput, updateDescription: true })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.deepEqual(patchBodies.map(patch => patch.number), [99])
})

it("preserves GitHub rate-limit statuses during PR listing, base lookup, creation and update", async t => {
  const cases = [
    { name: "list", method: "GET", suffix: "pulls", response: () => new Response(null, { status: 429 }) },
    { name: "base lookup", method: "GET", suffix: "branches/release", baseBranch: "release",
      response: () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }) },
    { name: "create", method: "POST", suffix: "pulls",
      response: () => Response.json({ message: "Private upstream detail: secondary rate limit" }, { status: 403 }) },
    { name: "update", method: "PATCH", suffix: "pulls/99", updateDescription: true,
      response: () => new Response(null, { status: 429 }) },
    { name: "create blocked for content creation", method: "POST", suffix: "pulls",
      guidance: "GitHub is temporarily blocking new comments, reviews, issues and pull requests from this account. Reads still work. Wait 60 seconds before retrying: each attempt during the block extends it. Then combine what is left into fewer writes.",
      response: () => Response.json({ message: "You have been temporarily blocked from content creation." }, { status: 403, headers: { "retry-after": "60" } }) },
    { name: "list with a stated wait", method: "GET", suffix: "pulls", guidance: "GitHub rate limit reached. Wait 45 seconds before retrying.",
      response: () => new Response(null, { status: 429, headers: { "retry-after": "45" } }) },
    { name: "ordinary access denial", method: "GET", suffix: "pulls", reason: "github_access_denied",
      response: () => Response.json({ message: "Private upstream detail: forbidden" }, { status: 403 }) },
  ]
  for (const test of cases) {
    await t.test(test.name, async t => {
      const upstream = test.response()
      const { config, sessions, run, store, runnerServer } = await setup({
        existingPrBase: test.updateDescription ? "main" : undefined,
        githubResponse: (path, method) => path === `/repos/Example/project/${test.suffix}` && method === test.method
          ? upstream : undefined,
      })
      const app = Fastify()
      registerDelegation(app, config, store, sessions)
      t.after(async () => { await app.close(); runnerServer.close() })
      const { url, token } = internalMcpAccess(config, "delegation", {
        runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
        sandboxId: run.sandboxId, writerEpoch: run.writerEpoch, repositories: [prInput.repository],
      })
      const response = await app.inject({
        method: "POST", url: new URL(url).pathname,
        headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
        payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request",
          arguments: { ...prInput, baseBranch: test.baseBranch, updateDescription: test.updateDescription } } },
      })
      assert.equal(response.statusCode, 200)
      const result = response.json().result
      assert.equal(result.isError, true)
      const { status } = upstream
      const reason = test.reason ?? "github_rate_limited"
      const guidance = "guidance" in test ? test.guidance : reason === "github_access_denied"
        ? "GitHub denied access. Check your repository write access and the GitHub App permissions."
        : "GitHub rate limit reached. Try again shortly."
      assert.equal(result.content[0].text,
        `Moyai tool error: github.open_pull_request_http_${status}_${reason}\nGitHub HTTP ${status}: ${reason}. ${guidance}`)
    })
  }
})

it("gives the agent both bases and retargeting guidance when an existing PR targets a different base", async t => {
  const { config, sessions, run, store, runnerServer, pushBodies, patchBodies } = await setup({ existingPrBase: "release" })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { url, token } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch, repositories: [prInput.repository],
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request",
      arguments: { ...prInput, baseBranch: "main", updateDescription: true } } },
  })
  assert.equal(response.statusCode, 200)
  const result = response.json().result
  assert.equal(result.isError, true)
  assert.match(result.content[0].text,
    /^Moyai tool error: github\.open_pull_request_existing_pr_base_mismatch\n.*targets release, not main\. Retarget it manually before updating the description\.$/)
  assert.equal(pushBodies.length, 0)
  assert.equal(patchBodies.length, 0)
})

it("does not patch PR metadata on an ordinary agent retry without update_description", async () => {
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ existingPrBase: "main" })
  after(() => runnerServer.close())

  const result = await sessions.git.pullRequests.openFromRun(run, { ...prInput })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "branch must still be pushed on retry")
  assert.equal(patchBodies.length, 0, "must not PATCH PR metadata without explicit opt-in")
  assert.ok(!githubCalls.includes("pr-create"), "must not create a duplicate PR")
})

it("applies updateDescription PATCH via the duplicate-422 recovery path when a concurrent caller races creation", async () => {
  // Sequence: first pr-list empty → push → POST 422 duplicate → recovery pr-list returns PR → PATCH
  const { sessions, run, pushBodies, patchBodies, githubCalls, runnerServer } = await setup({ concurrentRace: true })
  after(() => runnerServer.close())

  const result = await sessions.git.pullRequests.openFromRun(run, { ...prInput, updateDescription: true })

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

  const result = await sessions.git.pullRequests.openFromRun(run, { ...prInput })

  assert.equal(result.url, "https://github.com/Example/project/pull/99")
  assert.equal(pushBodies.length, 1, "must push exactly once")
  assert.ok(githubCalls.includes("pr-create"), "POST must have been attempted")
  assert.equal(patchBodies.length, 0, "must not PATCH without explicit opt-in")
})

it("records a checkout mismatch without changing the checkout conflict reason", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })
  const { config, sessions, run, store, runnerServer } = await setup({
    pushError: { error: "The checkout changed.", reason: "checkout_changed", checkoutMismatch: "checkout_branch" },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  const text = response.json().result.content[0].text
  assert.match(text, /^Moyai tool error: github\.open_pull_request_checkout_changed\n/)
  assert.match(text, /The checkout is on a different branch than the one requested\./)
  assert.doesNotMatch(text, /The checkout changed\./)
  const span = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request")
  assert.equal(span?.attributes["moyai.pull_request.push_reason"], "checkout_changed")
  assert.equal(span?.attributes["moyai.pull_request.checkout_mismatch"], "checkout_branch")
})

it("reports an oversized push without retrying or publishing a pull request", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })
  const message = "The Git push exceeds Moyai's 64 MiB limit. Fetch the latest base branch if your checkout is stale. If your commits contain large files, remove them from the commits being pushed or share a patch instead."
  const { config, sessions, run, store, pushBodies, rebaseBodies, githubCalls, runnerServer } = await setup({
    pushError: { status: 413, error: message, reason: "request_body_limit" },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  assert.equal(response.json().result.isError, true)
  assert.match(response.json().result.content[0].text, /^Moyai tool error: github\.open_pull_request_request_body_limit\n.*remove them from the commits being pushed or share a patch instead\.$/)
  const span = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request")
  assert.equal(span?.attributes["moyai.pull_request.stage"], "push")
  assert.equal(span?.attributes["moyai.pull_request.status_code"], 413)
  assert.equal(span?.attributes["moyai.pull_request.failure_reason"], "request_body_limit")
  assert.equal(pushBodies.length, 1)
  assert.equal(rebaseBodies.length, 0)
  assert.ok(!githubCalls.includes("pr-create"))
})

it("reports a push that lacks objects as a request to fix, not as an outage", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })
  const message = "Objects the push needs are missing from the checkout."
  const { config, sessions, run, store, pushBodies, rebaseBodies, githubCalls, runnerServer } = await setup({
    pushError: { status: 422, error: message, reason: "missing_objects" },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  assert.equal(response.json().result.isError, true)
  assert.match(response.json().result.content[0].text, /^Moyai tool error: github\.open_pull_request_missing_objects\n.*git rev-list HEAD --not --remotes.*Repeating the call without them fails the same way\.$/)
  const span = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request")
  assert.equal(span?.attributes["moyai.pull_request.stage"], "push")
  assert.equal(span?.attributes["moyai.pull_request.status_code"], 422)
  assert.equal(span?.attributes["moyai.pull_request.failure_reason"], "missing_objects")
  assert.equal(pushBodies.length, 1)
  assert.equal(rebaseBodies.length, 0)
  assert.ok(!githubCalls.includes("pr-create"))
})

it("rebases and retries with a fresh relay capability when a push fails with non_fast_forward", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const rebasedCommit = "c".repeat(40)
  const { config, sessions, run, store, pushBodies, rebaseBodies, githubCalls, runnerServer } = await setup({
    pushError: { error: "The remote branch has newer commits.", reason: "non_fast_forward" },
    rebaseResult: { body: { ok: true, commit: rebasedCommit } },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().result.content[0].text, "https://github.com/Example/project/pull/42")
  assert.equal(rebaseBodies.length, 1)
  assert.equal(pushBodies.length, 2)
  const firstPush = pushBodies[0] as { commit: string; relay: { capability: string } }
  const secondPush = pushBodies[1] as { commit: string; relay: { capability: string } }
  assert.equal(firstPush.commit, prInput.commit)
  assert.equal(secondPush.commit, rebasedCommit)
  assert.notEqual(secondPush.relay.capability, firstPush.relay.capability)
  assert.ok(githubCalls.includes("pr-create"))
  const span = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request")
  assert.equal(span?.attributes["moyai.pull_request.rebased"], true)
  assert.equal(span?.attributes["moyai.pull_request.push_reason"], undefined)
})

it("surfaces rebase_conflict without retrying push when automatic rebase hits conflicts", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })

  const { config, sessions, run, store, pushBodies, rebaseBodies, githubCalls, runnerServer } = await setup({
    pushError: { error: "The remote branch has newer commits.", reason: "non_fast_forward" },
    rebaseResult: { status: 409, body: { error: "Automatic rebase hit conflicts.", reason: "rebase_conflict" } },
  })
  const app = Fastify()
  registerDelegation(app, config, store, sessions)
  t.after(async () => { await app.close(); runnerServer.close() })
  const { token, url } = internalMcpAccess(config, "delegation", {
    repositories: [prInput.repository],
    runId: run.id, sessionId: run.sessionId, userId: run.initiatorUserId ?? null,
    sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
  })
  const response = await app.inject({
    method: "POST", url: new URL(url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "open_pull_request", arguments: prInput } },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().result.isError, true)
  assert.match(response.json().result.content[0].text, /rebase_conflict/)
  assert.equal(pushBodies.length, 1)
  assert.equal(rebaseBodies.length, 1)
  assert.ok(!githubCalls.includes("pr-create"))
  const span = exporter.getFinishedSpans().find(s => s.name === "moyai.open_pull_request")
  assert.equal(span?.attributes["moyai.pull_request.push_reason"], "rebase_conflict")
})

it("caps non_fast_forward rebase retries and also rebases browser PR pushes", async t => {
  const rebasedCommit = "d".repeat(40)
  const capped = await setup({
    pushError: { error: "The remote branch has newer commits.", reason: "non_fast_forward", attempts: 10 },
    rebaseResult: { body: { ok: true, commit: rebasedCommit } },
  })
  t.after(() => capped.runnerServer.close())
  await assert.rejects(capped.sessions.git.pullRequests.openFromRun(capped.run, prInput), /non_fast_forward/)
  assert.equal(capped.rebaseBodies.length, 2)
  assert.equal(capped.pushBodies.length, 3)

  const browser = await setup({
    pushError: { error: "The remote branch has newer commits.", reason: "non_fast_forward" },
    rebaseResult: { body: { ok: true, commit: rebasedCommit } },
  })
  t.after(() => browser.runnerServer.close())
  const result = await browser.sessions.git.pullRequests.open(browser.session, prInput)
  assert.equal(result.url, "https://github.com/Example/project/pull/42")
  assert.equal(browser.rebaseBodies.length, 1)
  assert.equal(browser.pushBodies.length, 2)

  // Approved handoffs must never rebase or alter the approved commit SHA.
  const handoff = await setup({
    pushError: { error: "The remote branch has newer commits.", reason: "non_fast_forward" },
    rebaseResult: { body: { ok: true, commit: rebasedCommit } },
  })
  t.after(() => handoff.runnerServer.close())
  t.mock.method(handoff.sessions.credentials.github, "consumePullRequest", async () => prInput)
  await assert.rejects(
    handoff.sessions.git.pullRequests.openFromRun(handoff.run, { ...prInput, handoffId: "f".repeat(64) }),
    /non_fast_forward/,
  )
  assert.equal(handoff.rebaseBodies.length, 0)
  assert.equal(handoff.pushBodies.length, 1)
})

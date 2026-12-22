import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { gzipSync } from "node:zlib"
import { test } from "node:test"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { registerHttpTelemetry } from "../telemetry.js"
import { CredentialBroker } from "./broker.js"
import { allowedGitPush } from "./github.js"
import { activeCredentialGrant } from "./grants.js"

test("a Git write accepts only one update to the granted ref and commit", () => {
  const grant = { branch: "feature/scoped", commit: "b".repeat(40) }
  const packet = (text: string) => (Buffer.byteLength(text) + 4).toString(16).padStart(4, "0") + text
  const update = `${"a".repeat(40)} ${grant.commit} refs/heads/${grant.branch}`
  const body = (command: string) => Buffer.from(packet(command) + "0000PACK")
  assert.ok(allowedGitPush(body(update + "\0report-status"), grant))
  assert.equal(allowedGitPush(body(update.replace(grant.branch, "main")), grant), false)
  assert.equal(allowedGitPush(body(update.replace(grant.commit, "0".repeat(40))), grant), false)
  assert.equal(allowedGitPush(body(update + "\0report-status push-options"), grant), false)
  assert.equal(allowedGitPush(Buffer.from(packet(update) + packet(update) + "0000PACK"), grant), false)
})

async function fixture(github?: Partial<Pick<GitHubAccess, "gitReadAccess" | "gitWriteAccess">>) {
  const config = loadConfig({ MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url") })
  const store = new MemoryStore()
  const broker = new CredentialBroker(config, store, (github ?? {}) as GitHubAccess, {} as never)
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "alice", title: "Shared thread", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  async function turn(id: string, user: string | null, text = "work", startedAt = new Date().toISOString()) {
    const run = await store.createRun(RunSchema.parse({
      ...session, id, sessionId: session.id, operationKey: id, initiatorUserId: user,
      initiatorSource: user ? "slack" : "system", startedAt, prompt: text,
    }))
    await store.appendEvent(session.id, id, "user_message", { text, userId: user })
    return run
  }
  const finish = (id: string) => store.updateRun(id, { status: "completed", finishedAt: new Date().toISOString() })
  return { broker, config, store, session, turn, finish }
}

test("a turn bundle uses the run principal, not the session owner", async () => {
  const { broker, session, turn } = await fixture()
  const aliceSecret = randomBytes(32).toString("base64url")
  const bobSecret = randomBytes(32).toString("base64url")
  await broker.personalSecrets.change("alice", "EXAMPLE", aliceSecret)
  await broker.personalSecrets.change("bob", "EXAMPLE", bobSecret)
  const alice = await turn("alice-bundle", "alice")
  const bob = await turn("bob-bundle", "bob")
  const system = await turn("system-bundle", null)
  const gateway = { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }
  const repositories = { promptPrefix: "", workspaceFiles: { ".moyai/repositories.json": "{}" }, env: {}, repositories: ["org/repo"] }
  const bundle = (run: typeof bob) => broker.turnBundle(session, run, "codex", repositories, gateway, undefined, undefined)

  const a = await bundle(alice)
  const b = await bundle(bob)
  assert.equal(b.credentials.initiatorUserId, "bob")
  assert.deepEqual(b.credentials.personalSecrets, { EXAMPLE: bobSecret })
  assert.equal(b.workspaceFiles, repositories.workspaceFiles)
  const relay = JSON.parse(b.env.MOYAI_GIT_READ_RELAY!)
  assert.ok(b.redactions.includes(relay.token))
  assert.ok(b.redactions.includes(bobSecret))
  assert.ok(!b.redactions.includes(aliceSecret))
  assert.ok(a.credentials.nativeStateKey && b.credentials.nativeStateKey)
  assert.notEqual(a.credentials.nativeStateKey, b.credentials.nativeStateKey)
  assert.equal((await bundle(bob)).credentials.nativeStateKey, b.credentials.nativeStateKey)

  for (const run of [system, { ...alice, initiatorSource: "automation" as const }]) {
    const { credentials, env, redactions } = await bundle(run)
    assert.deepEqual(credentials.personalSecrets, {})
    assert.equal(credentials.nativeStateKey, undefined)
    assert.equal(env.MOYAI_GIT_READ_RELAY, undefined)
    assert.deepEqual(redactions, [])
  }
})

test("the Git upload-pack relay only reaches GitHub for repositories in its run grant", async t => {
  const { broker, session, turn } = await fixture({
    async gitReadAccess(principal, repository) {
      assert.deepEqual([principal, repository], ["bob", "org/repo"])
      return randomBytes(32).toString("base64url")
    },
  })
  const run = await turn("bob-read", "bob")
  const { token } = broker.github.gitRelay(session, run, ["org/repo"])!
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, "https://github.com/org/repo.git/info/refs?service=git-upload-pack")
    return new Response("refs")
  })
  for (const repository of ["org/other", "org/repo\n", "org/..", "org/re.po..", "org/repo?x", "org/repo/path"]) {
    assert.equal(await broker.github.gitRead(token, repository, "info/refs", {}), undefined)
  }
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await broker.github.gitRead(token, "org/repo", "info/refs", {}))?.ok, true)
  assert.equal(fetch.mock.callCount(), 1)
  const runRelay = broker.github.gitReadRelay(session, "org/repo", run)
  assert.equal(await broker.github.gitRead(runRelay.capability, "org/other", "info/refs", {}), undefined)
  assert.equal((await broker.github.gitRead(runRelay.capability, "org/repo", "info/refs", {}))?.ok, true)
  assert.equal(fetch.mock.callCount(), 2)
})

test("the Git receive-pack relay uses the principal token server-side and consumes the write once", async t => {
  const upstreamToken = randomBytes(32).toString("base64url")
  const { broker, session, turn, finish } = await fixture({
    async gitWriteAccess(principal, repository, branch) {
      assert.deepEqual([principal, repository, branch], ["bob", "org/repo", "feature"])
      return upstreamToken
    },
  })
  const run = await turn("bob-pr", "bob")
  const input = { repository: "org/repo", path: "repo", branch: "feature", commit: "b".repeat(40), title: "Change", body: "" }
  const { url, capability } = broker.github.gitPushRelay(session, input, run)
  assert.ok(!url.includes(upstreamToken) && !capability.includes(upstreamToken))
  const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
  const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, "https://github.com")
    assert.equal(url.pathname, "/org/repo.git/git-receive-pack")
    assert.equal(options.method, "POST")
    assert.equal(new Headers(options.headers).get("authorization"), `Basic ${Buffer.from(`x-access-token:${upstreamToken}`).toString("base64")}`)
    return new Response("report")
  })
  const signal = AbortSignal.timeout(2_000)
  assert.equal(await broker.github.gitWrite(capability, "org/other", pack, signal), undefined)
  assert.equal(fetch.mock.callCount(), 0)
  const writes = await Promise.all([broker.github.gitWrite(capability, input.repository, pack, signal),
    broker.github.gitWrite(capability, input.repository, pack, signal)])
  assert.equal(writes.filter(response => response?.ok).length, 1)
  assert.equal(fetch.mock.callCount(), 1)
  await finish(run.id)
  assert.equal(await broker.github.gitWrite(capability, input.repository, undefined, signal), undefined)
  assert.equal(fetch.mock.callCount(), 1)
})

test("the Git push relay records upstream status and safe failure classes", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await provider.shutdown()
    trace.disable()
  })
  let accessError = false
  const { broker, config, session, turn } = await fixture({
    async gitWriteAccess() {
      if (accessError) throw new Error("private error detail")
      return "test"
    },
  })
  registerHttpTelemetry(app)
  registerCredentialRoutes(app, config, broker)
  const run = await turn("relay-trace", "bob")
  const input = { repository: "org/repo", path: "repo", branch: "feature", commit: "b".repeat(40), title: "Change", body: "" }
  const { capability } = broker.github.gitPushRelay(session, input, run)
  const inject = () => app.inject({
    url: "/api/internal/git/org/repo.git/info/refs?service=git-receive-pack",
    headers: { authorization: `Bearer ${capability}` },
  })
  let outcome: () => Response = () => new Response("private response body", { status: 503 })
  t.mock.method(globalThis, "fetch", async () => outcome())
  const expectFailure = async (errorClass: string, upstreamStatus?: number) => {
    assert.equal((await inject()).statusCode, 502)
    const span = exporter.getFinishedSpans().at(-1)!
    assert.equal(span.attributes["moyai.git.relay.error_class"], errorClass)
    assert.equal(span.attributes["moyai.git.relay.upstream_status"], upstreamStatus)
    assert.deepEqual(span.events, [])
    assert.doesNotMatch(JSON.stringify(span.attributes), /private|authorization/i)
  }
  await expectFailure("upstream_http", 503)
  outcome = () => { throw new DOMException("private timeout detail", "TimeoutError") }
  await expectFailure("upstream_timeout")
  outcome = () => { throw new TypeError("private network detail") }
  await expectFailure("upstream_fetch")
  outcome = () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error("private stream detail")) },
  }))
  assert.equal((await inject()).statusCode, 500)
  const interrupted = exporter.getFinishedSpans().at(-1)!
  assert.equal(interrupted.attributes["moyai.git.relay.upstream_status"], 200)
  assert.equal(interrupted.attributes["moyai.git.relay.error_class"], "upstream_stream")
  assert.doesNotMatch(JSON.stringify([interrupted.attributes, interrupted.events]), /private stream detail/)
  const oversized = await app.inject({
    method: "POST", url: "/api/internal/git/org/repo.git/git-receive-pack",
    headers: { authorization: `Bearer ${capability}`, "content-type": "application/x-git-receive-pack-request",
      "content-length": String(64 * 1024 * 1024 + 1) },
    payload: "0000",
  })
  assert.equal(oversized.statusCode, 413)
  assert.equal(exporter.getFinishedSpans().at(-1)?.attributes["moyai.git.relay.error_class"], "request_body_limit")
  accessError = true
  await expectFailure("github_access")
})

test("the Git relay forwards only gzip encoding on fetches and refuses compressed pushes", async t => {
  const { broker, config, session, turn } = await fixture({
    async gitReadAccess() { return "test" },
    async gitWriteAccess() { return "test" },
  })
  const app = Fastify()
  t.after(() => app.close())
  registerCredentialRoutes(app, config, broker)
  const run = await turn("gzip", "bob")
  const { token } = broker.github.gitRelay(session, run, ["org/repo"])!
  const upstream: { encoding: string | null; body: Buffer; other: string | null }[] = []
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers)
    upstream.push({ encoding: headers.get("content-encoding"), body: Buffer.from(init.body as Uint8Array), other: headers.get("x-other") })
    return new Response("packfile")
  })
  const post = (service: string, capability: string, payload: Buffer, encoding?: string) => app.inject({
    method: "POST", url: `/api/internal/git/org/repo.git/${service}`, payload,
    headers: { authorization: `Bearer ${capability}`, "content-type": `application/x-${service}-request`, "x-other": "dropped",
      ...(encoding ? { "content-encoding": encoding } : {}) },
  })
  const body = gzipSync("0032want " + "a".repeat(40) + "\n00000009done\n")
  for (const [sent, forwarded] of [["gzip", "gzip"], [undefined, null], ["br", null], ["gzip, br", null]] as const) {
    assert.equal((await post("git-upload-pack", token, body, sent)).statusCode, 200)
    assert.deepEqual(upstream.pop(), { encoding: forwarded, body, other: null })
  }

  // Git never compresses pushes, and the ref check cannot read one.
  const input = { repository: "org/repo", path: "repo", branch: "feature", commit: "b".repeat(40), title: "Change", body: "" }
  const { capability } = broker.github.gitPushRelay(session, input, run)
  const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
  const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
  assert.equal((await post("git-receive-pack", capability, gzipSync(pack), "gzip")).statusCode, 403)
  assert.equal(upstream.length, 0)
  assert.equal((await post("git-receive-pack", capability, pack)).statusCode, 200)
})

test("a Git push capability can read only its own repository, for its own principal and turn", async t => {
  const { broker, session, turn, finish } = await fixture({
    async gitReadAccess(principal, repository) {
      assert.deepEqual([principal, repository], ["bob", "org/repo"])
      return "test"
    },
    async gitWriteAccess() { return "test" },
  })
  const run = await turn("negotiate", "bob")
  const input = { repository: "org/repo", path: "repo", branch: "feature", commit: "b".repeat(40), title: "Change", body: "" }
  const { capability } = broker.github.gitPushRelay(session, input, run)
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("refs"))
  assert.equal((await broker.github.gitRead(capability, "org/repo", "info/refs", {}))?.ok, true)
  assert.equal(await broker.github.gitRead(capability, "org/other", "info/refs", {}), undefined)
  // Reads leave the single-use write intact, and the used write still cannot be replayed.
  const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
  const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
  const write = () => broker.github.gitWrite(capability, "org/repo", pack, AbortSignal.timeout(2_000))
  assert.equal((await write())?.ok, true)
  assert.equal(await write(), undefined)
  // The reverse stays closed: a read capability cannot push.
  const read = broker.github.gitReadRelay(session, "org/repo", run)
  assert.equal(await broker.github.gitWrite(read.capability, "org/repo", undefined, AbortSignal.timeout(2_000)), undefined)
  await finish(run.id)
  assert.equal(await broker.github.gitRead(capability, "org/repo", "info/refs", {}), undefined)
  assert.equal(fetch.mock.callCount(), 2)
})

test("a smart HTTP push probe does not consume the Git write grant", async t => {
  const upstreamToken = randomBytes(32).toString("base64url")
  const { broker, session, turn, finish } = await fixture({ async gitWriteAccess() { return upstreamToken } })
  const run = await turn("bob-pr", "bob")
  const input = { repository: "org/repo", path: "repo", branch: "feature", commit: "b".repeat(40), title: "Change", body: "" }
  const { capability } = broker.github.gitPushRelay(session, input, run)
  const probe = Buffer.from("0000")
  const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
  const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("report"))
  const signal = AbortSignal.timeout(2_000)
  assert.equal(await broker.github.gitWrite(capability, "org/other", probe, signal), undefined)
  assert.equal((await broker.github.gitWrite(capability, input.repository, probe, signal))?.ok, true)
  assert.equal((await broker.github.gitWrite(capability, input.repository, pack, signal))?.ok, true)
  assert.equal(await broker.github.gitWrite(capability, input.repository, pack, signal), undefined)
  assert.equal(fetch.mock.callCount(), 2)
  await finish(run.id)
  assert.equal(await broker.github.gitWrite(capability, input.repository, probe, signal), undefined)
  assert.equal(fetch.mock.callCount(), 2)
})

test("A → B → A validates only the current run and its principal", async () => {
  const { store, session, turn, finish } = await fixture()
  const grant = (runId: string, userId: string) => ({ runId, userId, sessionId: session.id, sandboxId: "sandbox",
    writerEpoch: 1, expires: Date.now() + 1000 })
  await turn("a1", "alice")
  assert.ok(await activeCredentialGrant(store, grant("a1", "alice")))
  await finish("a1")
  await turn("b", "bob")
  assert.equal(await activeCredentialGrant(store, grant("a1", "alice")), undefined)
  assert.equal(await activeCredentialGrant(store, grant("b", "alice")), undefined)
  assert.ok(await activeCredentialGrant(store, grant("b", "bob")))
  await finish("b")
  await turn("a2", "alice")
  assert.equal(await activeCredentialGrant(store, grant("b", "bob")), undefined)
  assert.ok(await activeCredentialGrant(store, grant("a2", "alice")))
  assert.equal(await activeCredentialGrant(store, { ...grant("a2", "alice"), expires: Date.now() }), undefined)
  await store.updateSession(session.id, { writerEpoch: 2 })
  assert.equal(await activeCredentialGrant(store, grant("a2", "alice")), undefined)
})

test("handoff requires the target's fresh authored approval and consumes only once", async t => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const { broker, turn, finish } = await fixture()
  const operation = { path: "repo", repository: "org/repo", branch: "feature", commit: "a".repeat(40),
    baseBranch: "main", title: "Change", body: "" }
  const original = await turn("original", "alice")
  await finish(original.id)
  const requester = await turn("requester", "bob")
  const { id } = await broker.github.requestPullRequestHandoff(requester, original, operation)
  assert.equal(await broker.github.consumePullRequest(requester, id, operation), undefined)
  await finish(requester.id)
  const text = `approve pr ${id}`
  const started = new Date(now + 1000).toISOString()
  const wrong = await turn("wrong", "bob", text, started)
  assert.equal(await broker.github.consumePullRequest(wrong, id, operation), undefined)
  await finish(wrong.id)
  const approval = await turn("approval", "alice", text, started)
  assert.equal(await broker.github.consumePullRequest(approval, id, { ...operation, baseBranch: "other" }), undefined)
  const results = await Promise.all([broker.github.consumePullRequest(approval, id, operation), broker.github.consumePullRequest(approval, id, operation)])
  assert.deepEqual(results.filter(Boolean), [operation])
  await finish(approval.id)
  const another = await turn("another", "bob")
  const expired = await broker.github.requestPullRequestHandoff(another, original, operation)
  await finish(another.id)
  now += 16 * 60_000
  const late = await turn("late", "alice", `approve pr ${expired.id}`, new Date(now).toISOString())
  assert.equal(await broker.github.consumePullRequest(late, expired.id, operation), undefined)
  now += 1000
  assert.deepEqual(await broker.github.requestPullRequestHandoff(requester, original, operation), { id, created: false, pending: false })
  const renewed = await broker.github.requestPullRequestHandoff(another, original, operation)
  assert.deepEqual(renewed, { id: expired.id, created: true, pending: true })
  assert.deepEqual(await broker.github.requestPullRequestHandoff(another, original, operation), { ...renewed, created: false })
  assert.equal(await broker.github.consumePullRequest(late, renewed.id, operation), undefined)
  await finish(late.id)
  const fresh = await turn("fresh", "alice", `approve pr ${renewed.id}`, new Date(now + 1000).toISOString())
  assert.deepEqual(await broker.github.pendingPullRequests(fresh), [{ id: renewed.id, ...operation }])
  assert.deepEqual(await broker.github.consumePullRequest(fresh, renewed.id, operation), operation)
  assert.equal(await broker.github.consumePullRequest(fresh, renewed.id, operation), undefined)
})

import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { activeCredentialGrant, allowedGitPush, CredentialBroker } from "./broker.js"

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
  return { broker, store, session, turn, finish }
}

test("the Git upload-pack relay only reaches GitHub for repositories in its run grant", async t => {
  const { broker, session, turn } = await fixture({
    async gitReadAccess(principal, repository) {
      assert.deepEqual([principal, repository], ["bob", "org/repo"])
      return randomBytes(32).toString("base64url")
    },
  })
  const run = await turn("bob-read", "bob")
  const { token } = broker.gitRelay(session, run, ["org/repo"])!
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, "https://github.com/org/repo.git/info/refs?service=git-upload-pack")
    return new Response("refs")
  })
  for (const repository of ["org/other", "org/repo\n", "org/..", "org/re.po..", "org/repo?x", "org/repo/path"]) {
    assert.equal(await broker.gitRead(token, repository, "info/refs", {}), undefined)
  }
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await broker.gitRead(token, "org/repo", "info/refs", {}))?.ok, true)
  assert.equal(fetch.mock.callCount(), 1)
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
  const { url, capability } = broker.gitPushRelay(session, input, run)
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
  assert.equal(await broker.gitWrite(capability, "org/other", pack, signal), undefined)
  assert.equal(fetch.mock.callCount(), 0)
  const writes = await Promise.all([broker.gitWrite(capability, input.repository, pack, signal),
    broker.gitWrite(capability, input.repository, pack, signal)])
  assert.equal(writes.filter(response => response?.ok).length, 1)
  assert.equal(fetch.mock.callCount(), 1)
  await finish(run.id)
  assert.equal(await broker.gitWrite(capability, input.repository, undefined, signal), undefined)
  assert.equal(fetch.mock.callCount(), 1)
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
  const { id } = await broker.requestPullRequestHandoff(requester, original, operation)
  assert.equal(await broker.consumePullRequest(requester, id, operation), undefined)
  await finish(requester.id)
  const text = `approve pr ${id}`
  const started = new Date(now + 1000).toISOString()
  const wrong = await turn("wrong", "bob", text, started)
  assert.equal(await broker.consumePullRequest(wrong, id, operation), undefined)
  await finish(wrong.id)
  const approval = await turn("approval", "alice", text, started)
  assert.equal(await broker.consumePullRequest(approval, id, { ...operation, baseBranch: "other" }), undefined)
  const results = await Promise.all([broker.consumePullRequest(approval, id, operation), broker.consumePullRequest(approval, id, operation)])
  assert.deepEqual(results.filter(Boolean), [operation])
  await finish(approval.id)
  const another = await turn("another", "bob")
  const expired = await broker.requestPullRequestHandoff(another, original, operation)
  await finish(another.id)
  now += 16 * 60_000
  const late = await turn("late", "alice", `approve pr ${expired.id}`, new Date(now).toISOString())
  assert.equal(await broker.consumePullRequest(late, expired.id, operation), undefined)
  now += 1000
  assert.deepEqual(await broker.requestPullRequestHandoff(requester, original, operation), { id, created: false, pending: false })
  const renewed = await broker.requestPullRequestHandoff(another, original, operation)
  assert.deepEqual(renewed, { id: expired.id, created: true, pending: true })
  assert.deepEqual(await broker.requestPullRequestHandoff(another, original, operation), { ...renewed, created: false })
  assert.equal(await broker.consumePullRequest(late, renewed.id, operation), undefined)
  await finish(late.id)
  const fresh = await turn("fresh", "alice", `approve pr ${renewed.id}`, new Date(now + 1000).toISOString())
  assert.deepEqual(await broker.pendingPullRequests(fresh), [{ id: renewed.id, ...operation }])
  assert.deepEqual(await broker.consumePullRequest(fresh, renewed.id, operation), operation)
  assert.equal(await broker.consumePullRequest(fresh, renewed.id, operation), undefined)
})

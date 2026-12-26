import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { reveal, RunSchema, SessionSchema } from "@moyai/shared"
import { pushWorkspaceBranch } from "../../../runner/src/session-git.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GitHubProvider } from "../git-providers/github.js"
import { GitLabProvider } from "../git-providers/gitlab.js"
import { GitProviderRegistry } from "../git-providers/registry.js"
import type { GitHubAccess } from "../github.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { registerProxyApiAuthentication } from "../auth/auth.js"
import { registerHttpTelemetry } from "../telemetry.js"
import { SecretBox } from "../workspace/messages.js"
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

async function fixture(github?: Partial<Pick<GitHubAccess, "gitReadAccess" | "gitWriteAccess">>,
  providers?: (config: ReturnType<typeof loadConfig>, store: MemoryStore, access: GitHubAccess) => GitProviderRegistry) {
  const config = loadConfig({ MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url") })
  const store = new MemoryStore()
  const access = (github ?? {}) as GitHubAccess
  const broker = new CredentialBroker(config, store, access, {} as never, undefined, providers?.(config, store, access))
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
  assert.equal(reveal(b.credentials.personalSecrets.EXAMPLE!), bobSecret)
  assert.equal(b.workspaceFiles, repositories.workspaceFiles)
  assert.ok(b.redactions.includes(reveal(b.credentials.gitRelay!.token)))
  assert.ok(b.redactions.includes(bobSecret))
  assert.ok(!b.redactions.includes(aliceSecret))
  assert.ok(a.credentials.nativeStateKey && b.credentials.nativeStateKey)
  assert.notEqual(reveal(a.credentials.nativeStateKey), reveal(b.credentials.nativeStateKey))
  assert.equal(reveal((await bundle(bob)).credentials.nativeStateKey!), reveal(b.credentials.nativeStateKey))

  for (const run of [system, { ...alice, initiatorSource: "automation" as const }]) {
    const { credentials, env, redactions } = await bundle(run)
    assert.deepEqual(credentials.personalSecrets, {})
    assert.equal(credentials.nativeStateKey, undefined)
    assert.equal(credentials.gitRelay, undefined)
    assert.deepEqual(env, {})
    assert.deepEqual(redactions, [])
  }
})

test("a secret has a real value or a host, never both", async () => {
  const { broker, config, store, session, turn } = await fixture()
  const run = await turn("run", "alice")
  const bundle = async () => {
    const { credentials, redactions } = await broker.turnBundle(session, run, "codex",
      { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] }, { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, undefined, undefined)
    return {
      plain: Object.entries(credentials.personalSecrets).map(([name, value]) => [name, reveal(value)]),
      relayed: Object.entries(credentials.relayedSecrets).map(([name, { host, value }]) => [name, host, reveal(value)]),
      redactions: redactions.filter(value => value.startsWith("value-")),
    }
  }
  const { personalSecrets } = broker
  await personalSecrets.change("alice", "KEY", "value-1")
  assert.deepEqual(await bundle(), { plain: [["KEY", "value-1"]], relayed: [], redactions: ["value-1"] })
  await personalSecrets.change("alice", "KEY", "value-2", "api.example.com")
  assert.deepEqual(await bundle(), { plain: [], relayed: [["KEY", "api.example.com", "value-2"]], redactions: ["value-2"] })
  await personalSecrets.change("alice", "OTHER", "value-3")
  assert.deepEqual(await personalSecrets.list("alice"), { names: ["KEY", "OTHER"], hosts: { KEY: "api.example.com" } })
  assert.deepEqual(await personalSecrets.list("bob"), { names: [], hosts: {} })
  const saved = await store.getGatewayGrant("user-secrets:alice")
  assert.deepEqual(new SecretBox(config.sessionSecret).open("user-secrets:alice", saved),
    { OTHER: "value-3" }, "a server from before hosts sees only the secrets it can handle")
  await personalSecrets.change("alice", "KEY", "value-4")
  assert.deepEqual((await bundle()).relayed, [])
  await personalSecrets.change("alice", "KEY", "value-5", "api.example.com")
  for (const name of ["KEY", "OTHER"]) await personalSecrets.change("alice", name, null)
  assert.deepEqual(await bundle(), { plain: [], relayed: [], redactions: [] })
})

test("a person saves a secret with a host, and sees the host but not the value", async () => {
  const { broker, config } = await fixture()
  const app = Fastify()
  registerProxyApiAuthentication(app, config, async () => ({ id: "alice", email: "alice@example.test", name: "Alice", role: "member", teamId: "team" }))
  registerCredentialRoutes(app, config, broker)
  const url = "/api/settings/secrets"
  const put = async (payload: object) => (await app.inject({ method: "PUT", url, payload })).statusCode
  assert.equal(await put({ name: "KEY", value: "real", host: " API.Example.com " }), 200)
  assert.equal(await put({ name: "PORT", value: "real", host: "api.example.com:8443" }), 200)
  const saved = async () => (await app.inject(url)).json()
  const hosts = { KEY: "api.example.com", PORT: "api.example.com:8443" }
  assert.deepEqual(await saved(), { names: ["KEY", "PORT"], hosts })
  for (const host of ["", "https://api.example.com", "api.example.com/v1", "me@api.example.com", "api.example.com:443", "a b", "api.example.com?x"]) {
    assert.equal(await put({ name: "KEY", value: "other", host }), 400, host)
  }
  assert.equal(await put({ name: "KEY", value: "two\nlines", host: "api.example.com" }), 400)
  assert.equal(await put({ name: "PEM", value: "two\nlines" }), 200, "a secret without a host can be anything")
  assert.equal(await put({ name: "KEY", host: "evil.example" }), 400, "a host cannot change without the value")
  assert.deepEqual(await saved(), { names: ["KEY", "PEM", "PORT"], hosts })
})

test("the Git upload-pack relay only sends credentials for repositories in its run grant", async t => {
  const { broker, session, turn, finish } = await fixture({
    async gitReadAccess(principal, repository) {
      assert.deepEqual([principal, repository], ["bob", "org/repo"])
      return randomBytes(32).toString("base64url")
    },
  })
  const run = await turn("bob-read", "bob")
  const { token } = (await broker.github.gitRelay(session, run, ["org/repo"]))!
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const authorization = new Headers(init.headers).get("authorization")
    if (url.pathname.startsWith("/org/repo.git/")) {
      assert.ok(authorization?.startsWith("Basic "))
      return new Response("refs")
    }
    assert.equal(authorization, null)
    return url.pathname.startsWith("/public/repo.git/") ? new Response("refs") : new Response("", { status: 401 })
  })
  for (const repository of ["org/repo\n", "org/..", "org/re.po..", "org/repo?x", "org/repo/path"]) {
    assert.equal(await broker.github.gitRead(token, repository, "info/refs", {}), undefined)
  }
  assert.equal(await broker.github.gitRead("forged", "public/repo", "info/refs", {}), undefined)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await broker.github.gitRead(token, "org/repo", "info/refs", {}))?.ok, true)
  // Public repositories outside the grant are fetched anonymously; private ones look missing.
  const sandboxAuth = { authorization: "Bearer sandbox" }
  const outside = await broker.github.gitRead(token, "public/repo", "info/refs", { headers: sandboxAuth })
  assert.equal(outside?.ok, true)
  assert.equal((fetch.mock.calls[1]!.arguments[0] as URL).href, "https://github.com/public/repo.git/info/refs?service=git-upload-pack")
  assert.equal((await broker.github.gitRead(token, "org/private", "git-upload-pack", { method: "POST" }))?.status, 404)
  assert.equal(fetch.mock.callCount(), 3)
  const runRelay = await broker.github.gitReadRelay(session, "org/repo", run)
  assert.equal((await broker.github.gitRead(runRelay.capability, "org/repo", "info/refs", {}))?.ok, true)
  assert.equal(fetch.mock.callCount(), 4)
  // A runless session capability stays scoped to its repository, even for public ones.
  const sessionRelay = await broker.github.gitReadRelay(session, "org/repo")
  assert.equal(await broker.github.gitRead(sessionRelay.capability, "public/repo", "info/refs", {}), undefined)
  assert.equal(fetch.mock.callCount(), 4)
  // An ended turn loses anonymous reads too, so the relay is never an open proxy.
  await finish(run.id)
  assert.equal(await broker.github.gitRead(token, "public/repo", "info/refs", {}), undefined)
  assert.equal(fetch.mock.callCount(), 4)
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
  const { url, capability } = await broker.github.gitPushRelay(session, input, run)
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

test("stock Git pushes small packs from stale checkouts but rejects oversized artifacts through the relay", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-relay-prefetch-"))
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim()
  const commit = (path: string) => git("-C", path, "-c", "user.name=Relay Test", "-c", "user.email=test@example.com", "commit", "-m", "Update")
  git("init", "-b", "main", "source")
  await writeFile(join(root, "source/history"), randomBytes(70 * 1024 * 1024))
  git("-C", "source", "add", "history")
  commit("source")
  git("clone", "--bare", "source", "repo.git")
  git("--git-dir=repo.git", "config", "http.receivepack", "true")
  for (const [path, shallow] of [["full", false], ["shallow", true], ["artifact", false]] as const) {
    git("clone", ...(shallow ? ["--depth=1"] : []), `file://${root}/repo.git`, path)
    git("-C", path, "remote", "set-url", "origin", "https://github.com/org/repo.git")
    git("-C", path, "switch", "-c", path)
  }
  await writeFile(join(root, "source/readme"), "Advance the advertised tip.\n")
  git("-C", "source", "add", "readme")
  commit("source")
  git("-C", "source", "push", `file://${root}/repo.git`, "main")

  const token = randomBytes(32).toString("base64url")
  let gitlab!: GitLabProvider
  const { broker, config, session, turn } = await fixture({
    async gitReadAccess() { return token },
    async gitWriteAccess() { return token },
  }, (config, store, access) => {
    gitlab = new GitLabProvider(config, store)
    t.mock.method(gitlab.credentials, "readToken", async () => token)
    t.mock.method(gitlab.credentials, "writeToken", async () => token)
    return new GitProviderRegistry([new GitHubProvider(access), gitlab])
  })
  await gitlab.admin.saveSettings({ url: "https://gitlab.com", botToken: token })
  const run = await turn("relay-prefetch", "alice")
  let receiveBytes = 0
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.ok(url.origin === "https://github.com" || url.origin === "https://gitlab.com")
    const body = Buffer.from(options.body as Uint8Array | undefined ?? [])
    if (url.pathname.endsWith("/git-receive-pack")) receiveBytes = body.length
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn("git", ["http-backend"], {
        env: { ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname.replace(/^.*\/repo\.git\//, "/repo.git/"),
          QUERY_STRING: url.search.slice(1), REQUEST_METHOD: options.method,
          CONTENT_LENGTH: String(body.length), CONTENT_TYPE: new Headers(options.headers).get("content-type") ?? "",
          HTTP_GIT_PROTOCOL: new Headers(options.headers).get("git-protocol") ?? "" },
        stdio: ["pipe", "pipe", "ignore"],
      })
      const chunks: Buffer[] = []
      child.stdout.on("data", chunk => chunks.push(chunk))
      child.on("error", reject)
      child.on("close", code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("Git HTTP backend failed")))
      child.stdin.end(body)
    })
    const end = output.indexOf("\r\n\r\n")
    const headers = output.subarray(0, end).toString().split("\r\n").map(line => line.split(": ") as [string, string])
    const status = Number(headers.find(([name]) => name === "Status")?.[1].split(" ")[0] ?? 200)
    return new Response(output.subarray(end + 4), { status, headers: headers.filter(([name]) => name !== "Status") })
  })
  registerCredentialRoutes(app, config, broker)
  const address = await app.listen({ port: 0, host: "127.0.0.1" })
  const push = async (branch: string, repository = "org/repo") => {
    const input = { repository, path: branch, branch, commit: git("-C", branch, "rev-parse", "HEAD"),
      title: "Change", body: "" }
    const url = address + `/api/internal/git/${repository}.git`
    const request = {
      ...input, sessionId: session.id, writerEpoch: session.writerEpoch,
      relay: { url, capability: (await broker.github.gitPushRelay(session, input, run)).capability },
      readCapability: (await broker.github.gitReadRelay(session, input.repository, run)).capability,
    }
    return pushWorkspaceBranch(root, request)
  }
  for (const branch of ["full", "shallow"]) {
    await writeFile(join(root, branch, "change"), "A small change.\n")
    git("-C", branch, "add", "change")
    commit(branch)
    const before = git("-C", branch, "show-ref", "--head")
    await push(branch)
    assert.ok(receiveBytes > 4 && receiveBytes < 4096, `Expected a small pack from the ${branch} checkout`)
    assert.equal(git("--git-dir=repo.git", "rev-parse", `refs/heads/${branch}`), git("-C", branch, "rev-parse", "HEAD"))
    assert.equal(git("-C", branch, "show-ref", "--head"), before)
    assert.equal(git("-C", branch, "status", "--porcelain"), "")
    git("--git-dir=repo.git", "update-ref", "-d", `refs/heads/${branch}`)
  }
  await writeFile(join(root, "artifact/new"), randomBytes(70 * 1024 * 1024))
  git("-C", "artifact", "add", "new")
  commit("artifact")
  await assert.rejects(push("artifact"), { statusCode: 413, reason: "request_body_limit" })
  const repository = "gitlab.com/org/sub/repo"
  await mkdir(join(root, ".moyai"))
  await writeFile(join(root, ".moyai/repositories.json"), JSON.stringify({
    repositories: [{ fullName: repository, defaultBranch: "main" }],
  }))
  git("-C", "artifact", "remote", "set-url", "origin", `https://${repository}.git`)
  await assert.rejects(push("artifact", repository), { statusCode: 413, reason: "request_body_limit" })
})

test("the Git push relay sends 413 before draining or timing out an oversized chunked upload", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const { broker, config } = await fixture()
  registerCredentialRoutes(app, config, broker)
  const address = new URL(await app.listen({ port: 0, host: "127.0.0.1" }))
  const chunk = Buffer.concat([Buffer.from("100000\r\n"), Buffer.alloc(1024 * 1024), Buffer.from("\r\n")])
  for (const pause of [1_250, 3_250]) {
    const signal = AbortSignal.timeout(10_000)
    const client = createConnection(Number(address.port), address.hostname)
    t.after(() => { client.destroy() })
    let closed = false
    client.once("close", () => { closed = true })
    const closedAfterResponse = new Promise<void>(resolve => client.once("close", resolve))
    const response = once(client, "readable", { signal }).then(async () => {
      let headers = ""
      while (!headers.includes("\r\n\r\n")) {
        const data = client.read()
        if (!data && client.readableEnded) throw new Error("Socket closed before response headers")
        if (data) headers += data.toString()
        else await once(client, "readable", { signal })
      }
      assert.match(headers, /^HTTP\/1\.1 413 /)
      assert.match(headers, /\r\nconnection: close\r\n/i)
      client.resume()
    })
    const upload = async () => {
      client.write("POST /api/internal/git/gitlab.com/org/sub/repo.git/git-receive-pack HTTP/1.1\r\n" +
        `Host: ${address.host}\r\nContent-Type: application/x-git-receive-pack-request\r\nTransfer-Encoding: chunked\r\n\r\n`)
      for (let i = 0; i < 65; i++) {
        await new Promise<void>((resolve, reject) => {
          client.write(chunk, error => error ? reject(error) : resolve())
        })
      }
    }
    await Promise.all([upload(), response])
    await delay(pause)
    if (pause < 3_000) {
      assert.equal(closed, false)
      client.write(chunk)
      client.write("0\r\n\r\n")
    } else {
      assert.equal(closed, true)
    }
    await closedAfterResponse
  }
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
  const { capability } = await broker.github.gitPushRelay(session, input, run)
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
  const probe = await app.inject({
    method: "POST", url: "/api/internal/git/org/repo.git/git-receive-pack",
    headers: { authorization: `Bearer ${capability}`, "content-type": "application/x-git-receive-pack-request" },
    payload: "0000",
  })
  assert.equal(probe.statusCode, 502)
  assert.equal(exporter.getFinishedSpans().at(-1)?.attributes["moyai.git.relay.request_bytes"], 4)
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
  const { token } = (await broker.github.gitRelay(session, run, ["org/repo"]))!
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
  const { capability } = await broker.github.gitPushRelay(session, input, run)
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
  const { capability } = await broker.github.gitPushRelay(session, input, run)
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("refs"))
  assert.equal((await broker.github.gitRead(capability, "org/repo", "info/refs", {}))?.ok, true)
  // A push capability never reads beyond its repository, not even public ones.
  assert.equal(await broker.github.gitRead(capability, "org/other", "info/refs", {}), undefined)
  // Reads leave the single-use write intact, and the used write still cannot be replayed.
  const command = `${"0".repeat(40)} ${input.commit} refs/heads/${input.branch}\0report-status`
  const pack = Buffer.from((Buffer.byteLength(command) + 4).toString(16).padStart(4, "0") + command + "0000PACK")
  const write = () => broker.github.gitWrite(capability, "org/repo", pack, AbortSignal.timeout(2_000))
  assert.equal((await write())?.ok, true)
  assert.equal(await write(), undefined)
  // The reverse stays closed: a read capability cannot push.
  const read = await broker.github.gitReadRelay(session, "org/repo", run)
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
  const { capability } = await broker.github.gitPushRelay(session, input, run)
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

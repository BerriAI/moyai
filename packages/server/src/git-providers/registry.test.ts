import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { RunSchema, SessionSchema, type OpenSessionPullRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { CredentialBroker } from "../credentials/broker.js"
import { MemoryStore } from "../db/store.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { registerGitProviderHook } from "../routes/git-providers.js"
import { platformToolCatalog } from "../runtime/platform-tools.js"
import { PullRequestEvents } from "../runtime/pr-review-loop.js"
import type { WatchEvent } from "../runtime/session-wakes.js"
import { validRepoPath } from "./registry.js"
import { GitRouter } from "./router.js"
import type { GitProvider, GitProviderId, RepoRef } from "./types.js"
import { emptyWorkspace, repositoryWorkspace } from "./workspace.js"

const HOST = "bitbucket.org"
const KEY = `${HOST}/acme/api`
const SHA = "a".repeat(40)
const secret = randomBytes(24).toString("hex")

/** A provider the shared code has never heard of. Everything below must work from this object alone. */
function bitbucket(): GitProvider {
  const id = "bitbucket" as GitProviderId
  const repo = (path: string): RepoRef => ({ provider: id, host: HOST, path })
  return {
    id, label: "Bitbucket", changeNoun: "pull request", host: async () => HOST,
    credentials: { readToken: async () => "read", writeToken: async () => "write", botLogin: async () => "moyai-bot",
      commitIdentity: async userId => ({ name: userId ?? "moyai-bot", email: `${userId ?? "moyai-bot"}@bitbucket.example` }) },
    repositories: {
      catalog: async () => ({
        organization: HOST,
        repositories: [{
          id: "1", name: "api", fullName: KEY, description: "", htmlUrl: `https://${KEY}`, cloneUrl: `https://${KEY}.git`,
          defaultBranch: "main", private: true, archived: false,
        }],
      }),
      isRegisteredLogin: async login => login === "alice",
    },
    changes: {
      details: async () => ({ state: "open", mergeable: true, mergeableState: "clean", headSha: SHA }),
      forBranch: async () => ({ defaultBranch: "main" }),
      open: async () => ({ url: `https://${KEY}/pull-requests/4` }),
      urlToRef: url => {
        const number = Number(/\/pull-requests\/(\d+)$/.exec(url)?.[1])
        return number ? { repo: repo("acme/api"), number } : undefined
      },
      review: async () => { throw new Error("not used") },
      change: async () => { throw new Error("not used") },
    },
    webhooks: {
      path: "/hooks/bitbucket",
      verify: (headers, body, expected) => !!body?.length && headers["x-secret"] === expected,
      eventName: headers => headers["x-event-key"] as string | undefined,
      deliveryId: headers => headers["x-request-uuid"] as string | undefined,
      normalize: (_event, payload) => [{
        type: "change.comment", ref: { repo: repo("acme/api"), number: 4 }, author: String(payload.author), body: "please fix", trusted: true,
      }],
    },
    webhookSecret: async () => secret,
    parseRepo: path => validRepoPath(path, 2, 2) ? repo(path) : undefined,
    gitRemote: ref => ({ origin: `https://${HOST}`, path: `/${ref.path}.git`, username: "x-token-auth" }),
  }
}

const githubAccess = (webhook = false) => ({
  connections: { webhookConfigured: async () => webhook, webhookSecret: async () => null },
  appSlug: async () => null,
  isRegisteredGitHubLogin: async () => assert.fail("GitHub consulted for another provider's event"),
  sessionPullRequestDetails: async () => assert.fail("GitHub consulted for another provider's repository"),
}) as unknown as GitHubAccess

const input: OpenSessionPullRequest = {
  path: "repositories/acme/api", repository: KEY, branch: "feature/x", commit: SHA, title: "Fix", body: "Fix it.",
}

async function fixture() {
  const store = new MemoryStore()
  const router = new GitRouter(githubAccess(), [bitbucket()])
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "alice", title: "t", harnessId: "codex", modelId: "model", blueprintId: "portable",
    sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, id: "run", sessionId: session.id, operationKey: "run", initiatorUserId: "alice",
    initiatorSource: "slack", startedAt: now, prompt: "work",
  }))
  return { store, router, session, run }
}

describe("a new Git provider plugs in without engine changes", () => {
  it("opens and tracks its changes, and wakes watches from its webhook", async () => {
    const { store, router, session } = await fixture()
    const notifications: WatchEvent[] = []
    const events = new PullRequestEvents(store, router, {
      retryDelaysMs: [1], providers: router.registry,
      notify: async event => { notifications.push(event); return new Set(["watching"]) },
    })
    const opened = await router.openSessionPullRequest("alice", input, async () => {})
    await events.trackPullRequest(session, input, opened.url)
    assert.equal((await store.getSessionPullRequest(KEY, 4))?.status, "open")

    const app = Fastify()
    registerGitProviderHook(app, store, events, bitbucket())
    const deliver = (author: string, id: string, token = secret) => app.inject({
      method: "POST", url: "/hooks/bitbucket", payload: { author },
      headers: { "x-event-key": "pullrequest:comment_created", "x-request-uuid": id, "x-secret": token },
    })
    assert.equal((await deliver("alice", "1", "wrong")).statusCode, 401)
    assert.equal((await deliver("alice", "2")).json().handled, true)
    assert.equal((await deliver("alice", "2")).json().deduplicated, true)
    for (const [author, id] of [["stranger", "3"], ["moyai-bot", "4"]] as const) {
      assert.equal((await deliver(author, id)).json().handled, false)
    }
    assert.deepEqual(notifications.map(event => [event.event, event.repository, event.prNumber]), [["pr_comment", KEY, 4]])
  })

  it("proxies its repositories through the Git relay with its own credentials", async t => {
    const { store, router, session, run } = await fixture()
    const config = loadConfig({ MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
    const broker = new CredentialBroker(config, store, githubAccess(), {} as never, undefined, router.registry)
    const gitIdentities = { [HOST]: { name: "alice", email: "alice@bitbucket.example" } }
    const { env } = await broker.github.workspaceEnv(session, run, { ...emptyWorkspace(), repositories: [KEY], gitIdentities })
    assert.deepEqual(JSON.parse(env.MOYAI_GIT_READ_RELAY!).identities, gitIdentities)
    const relay = (await broker.github.gitRelay(session, run, [KEY, "org/repo", `${HOST}/too/many/parts`]))!
    assert.deepEqual(relay.hosts, [HOST])
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      assert.equal(url.href, `https://${KEY}.git/info/refs?service=git-upload-pack`)
      assert.equal(new Headers(init.headers).get("authorization"), `Basic ${Buffer.from("x-token-auth:read").toString("base64")}`)
      return new Response("refs")
    })
    assert.equal((await broker.github.gitRead(relay.token, KEY, "info/refs", {}))?.ok, true)
    assert.equal(await broker.github.gitRead(relay.token, `${HOST}/acme/other`, "info/refs", {}), undefined)
  })

  it("adds its repositories to the workspace next to GitHub's, or without GitHub", async () => {
    const github: RepositoryWorkspaceContext = {
      promptPrefix: "github", repositories: ["org/repo"], env: { A: "1" },
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization: "org", repositories: [{ fullName: "org/repo" }] }) },
    }
    const names = (context: RepositoryWorkspaceContext) =>
      JSON.parse(context.workspaceFiles[".moyai/repositories.json"]!).repositories.map((item: { fullName: string }) => item.fullName)
    const both = await repositoryWorkspace(Promise.resolve(github), [bitbucket()], "alice")
    assert.deepEqual([names(both), both.repositories, both.env], [["org/repo", KEY], ["org/repo", KEY], { A: "1" }])
    assert.match(both.promptPrefix, /^github\n\n\[Bitbucket repositories\]/)
    assert.deepEqual(names(await repositoryWorkspace(Promise.reject(new Error("no GitHub")), [bitbucket()], "alice")), [KEY])

    assert.deepEqual(both.gitIdentities, { [HOST]: { name: "alice", email: "alice@bitbucket.example" } })
    assert.match(both.promptPrefix, /Co-Authored-By: moyai-bot <moyai-bot@bitbucket\.example>/)

    // GitHub alone is passed through untouched, including its errors and when another provider is down.
    const down = bitbucket()
    down.repositories.catalog = async () => { throw new Error("down") }
    assert.equal(await repositoryWorkspace(Promise.resolve(github), [down], "alice"), github)
    await assert.rejects(repositoryWorkspace(Promise.reject(new Error("no GitHub")), [], "alice"), /no GitHub/)
    assert.deepEqual(names(emptyWorkspace()), [])
  })

  it("offers watches when only this provider delivers webhooks", async () => {
    const tools = async (router: GitRouter) => (await platformToolCatalog(router)).features.schedules.tools.map(tool => tool.name as string)
    assert.ok((await tools(new GitRouter(githubAccess(), [bitbucket()]))).includes("watch"))
    assert.ok(!(await tools(new GitRouter(githubAccess()))).includes("watch"))
    assert.ok((await tools(new GitRouter(githubAccess(true)))).includes("watch"))
  })

  it("rejects hosts nobody configured instead of asking GitHub", async () => {
    const router = new GitRouter(githubAccess(), [bitbucket()])
    await assert.rejects(router.sessionPullRequestDetails("alice", "gitlab.com/a/b", 1), /not on a Git host connected/)
    assert.equal(await router.registry.resolve("github.com/org/repo"), undefined)
    assert.equal(await router.registry.resolve("org/.."), undefined)
    assert.equal((await router.registry.resolve("org/repo"))?.provider.id, "github")
  })

  it("snapshots non-GitHub provider hosts once per batch in resolveMany", async () => {
    let hostReads = 0
    const provider = bitbucket()
    provider.host = async () => {
      hostReads += 1
      return HOST
    }
    const router = new GitRouter(githubAccess(), [provider])
    const githubOnly = await router.registry.resolveMany(["org/a", "org/b"])
    assert.equal(hostReads, 0)
    assert.deepEqual(githubOnly.map(route => route?.provider.id), ["github", "github"])

    const mixed = await router.registry.resolveMany([KEY, `${HOST}/acme/web`, "org/repo", `${HOST}/too/many/parts`])
    assert.equal(hostReads, 1)
    assert.deepEqual(mixed.map(route => route?.provider.id), ["bitbucket", "bitbucket", "github", undefined])
  })
})

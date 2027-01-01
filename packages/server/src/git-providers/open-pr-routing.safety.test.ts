/**
 * Characterization tests for how "open a pull request" finds its Git provider, written
 * before the core/durable refactor (#2114) moves pull request opening behind the provider
 * interface. They pin the repository key format, which provider a key resolves to, what
 * the provider is called with, and how an unknown host fails. All providers are fakes.
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import { RunSchema, SessionSchema, type OpenSessionPullRequest, type Run } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { CredentialBroker } from "../credentials/broker.js"
import { MemoryStore } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { PullRequestEvents } from "../runtime/pr-review-loop.js"
import { GitHubProvider, githubChangeRef } from "./github.js"
import { GitProviderRegistry, repoKey, validRepoPath } from "./registry.js"
import { GitRouter } from "./router.js"
import type { GitProvider, GitProviderId, RepoRef, WriteMode } from "./types.js"

const HOST = "git.example.com"
const KEY = `${HOST}/acme/api`
const SHA = "a".repeat(40)

type OpenCall = { userId: string | undefined; input: OpenSessionPullRequest; push: unknown; assertActive: unknown; mode: WriteMode | undefined }

/** A provider on its own host. `opens` records each changes.open call exactly as received. */
function hosted(id = "gitlab" as GitProviderId, host: string | null = HOST) {
  const opens: OpenCall[] = []
  const repo = (path: string): RepoRef => ({ provider: id, host: host ?? "", path })
  const provider: GitProvider = {
    id, label: "Hosted", changeNoun: "merge request", host: async () => host,
    credentials: { readToken: async () => "read", writeToken: async () => "write", botLogin: async () => "hosted-bot" },
    repositories: { catalog: async () => ({ organization: host, repositories: [] }), isRegisteredLogin: async () => true },
    changes: {
      details: async () => ({ state: "open", mergeable: true, mergeableState: "clean", headSha: SHA }),
      forBranch: async (_userId, ref, branch) => ({ defaultBranch: `default-of-${ref.path}@${branch}` }),
      open: async (userId, input, push, assertActive, mode) => {
        opens.push({ userId, input, push, assertActive, mode })
        return { url: `https://${host}/${input.repository.slice(`${host}/`.length)}/-/merge_requests/8` }
      },
      urlToRef: url => {
        const match = /^https:\/\/[^/]+\/(.+)\/-\/merge_requests\/(\d+)$/.exec(url)
        return match ? { repo: repo(match[1]!), number: Number(match[2]) } : undefined
      },
      review: async () => { throw new Error("not used") },
      change: async () => { throw new Error("not used") },
    },
    webhooks: { path: "/hooks/hosted", verify: () => true, eventName: () => undefined, deliveryId: () => undefined, normalize: () => [] },
    webhookSecret: async () => null,
    parseRepo: path => validRepoPath(path, 2, 3) ? repo(path) : undefined,
    gitRemote: ref => ({ origin: `https://${host}`, path: `/${ref.path}.git`, username: "oauth2" }),
  }
  return { provider, opens }
}

/** GitHubAccess reduced to what routing touches. `opens` records each openSessionPullRequest call. */
function githubAccess() {
  const opens: OpenCall[] = []
  const access = {
    connections: { webhookConfigured: async () => false, webhookSecret: async () => null },
    appSlug: async () => "moyai-app",
    isRegisteredGitHubLogin: async () => true,
    sessionPullRequestDetails: async (_userId: string, repository: string, prNumber: number) =>
      ({ state: "open", mergeable: true, mergeableState: `github:${repository}#${prNumber}`, headSha: SHA }),
    sessionPullRequestStatus: async (_userId: string, repository: string, branch: string) => ({ defaultBranch: `github:${repository}@${branch}` }),
    openSessionPullRequest: async (userId: string | undefined, input: OpenSessionPullRequest, push: unknown, assertActive: unknown, mode?: WriteMode) => {
      opens.push({ userId, input, push, assertActive, mode })
      return { url: `https://github.com/${input.repository}/pull/5` }
    },
  } as unknown as GitHubAccess
  return { access, opens }
}

const input = (repository: string): OpenSessionPullRequest => ({
  path: "repositories/acme/api", repository, branch: "feature/x", commit: SHA, title: "Fix", body: "Fix it.",
})

const unknownHost = { statusCode: 404, reason: "repo_not_found", message: "This repository is not on a Git host connected to Moyai." }

describe("repository keys", () => {
  it("keeps GitHub repositories as bare owner/name and qualifies every other provider by host", () => {
    assert.equal(repoKey({ provider: "github", host: "github.com", path: "Example/project" }), "Example/project")
    assert.equal(repoKey({ provider: "gitlab", host: HOST, path: "group/sub/project" }), `${HOST}/group/sub/project`)
  })

  it("accepts only plain path segments within the provider's depth", () => {
    assert.equal(validRepoPath("group/project", 2, 3), true)
    assert.equal(validRepoPath("group/sub/project", 2, 3), true)
    for (const path of ["project", "a/b/c/d", "group/..", "group/.", "group//project", "group/pro ject", ""]) {
      assert.equal(validRepoPath(path, 2, 3), false, path)
    }
  })

  it("reads a GitHub pull request URL back into its repository and number, and nothing else", () => {
    assert.deepEqual(githubChangeRef("https://github.com/Example/project/pull/42"),
      { repo: { provider: "github", host: "github.com", path: "Example/project" }, number: 42 })
    for (const url of [
      "https://github.com/Example/project/pull/0", "https://github.com/Example/project/pull/42/files",
      "https://github.com/Example/project/issues/42", "http://github.com/Example/project/pull/42",
      `https://${HOST}/acme/api/-/merge_requests/8`,
    ]) assert.equal(githubChangeRef(url), undefined, url)
  })
})

describe("the provider registry", () => {
  const registry = () => {
    const github = new GitHubProvider(githubAccess().access)
    const other = hosted()
    return { github, other: other.provider, registry: new GitProviderRegistry([github, other.provider]) }
  }

  it("lists providers in registration order and finds them by id", () => {
    const { github, other, registry: found } = registry()
    assert.deepEqual(found.all(), [github, other])
    assert.equal(found.get("github"), github)
    assert.equal(found.get("gitlab"), other)
    assert.equal(new GitProviderRegistry([github]).get("gitlab"), undefined)
  })

  it("resolves a bare owner/name to GitHub and a host-qualified key to the provider on that host", async () => {
    const { github, other, registry: found } = registry()
    assert.deepEqual(await found.resolve("Example/project"),
      { provider: github, repo: { provider: "github", host: "github.com", path: "Example/project" } })
    assert.deepEqual(await found.resolve(KEY), { provider: other, repo: { provider: "gitlab", host: HOST, path: "acme/api" } })
    // The host part of a key is matched in lower case.
    assert.equal((await found.resolve("GIT.Example.COM/acme/api"))?.provider, other)
  })

  it("resolves nothing for an unknown host, a path the provider rejects, or a provider that is not configured", async () => {
    const { registry: found } = registry()
    for (const key of ["other.example.com/acme/api", "github.com/Example/project", `${HOST}/acme`, `${HOST}/a/b/c/d`, "Example/..", "Example"]) {
      assert.equal(await found.resolve(key), undefined, key)
    }
    const unconfigured = new GitProviderRegistry([hosted("gitlab" as GitProviderId, null).provider])
    assert.equal(await unconfigured.resolve(KEY), undefined)
    assert.deepEqual(await found.resolveMany(["Example/project", KEY, "other.example.com/acme/api"]).then(routes => routes.map(route => route?.provider.id)),
      ["github", "gitlab", undefined])
  })

  it("routes an unknown host to a 404 repo_not_found error instead of guessing a provider", async () => {
    const { registry: found } = registry()
    await assert.rejects(found.route("other.example.com/acme/api"), unknownHost)
    await assert.rejects(found.route(`${HOST}/a/b/c/d`), unknownHost)
    await assert.rejects(new GitProviderRegistry([hosted().provider]).route("Example/project"), unknownHost)
  })

  it("routes a malformed host-less key to GitHub unchanged, so GitHub access reports it", async () => {
    const { github, registry: found } = registry()
    assert.deepEqual(await found.route("not a repository"),
      { provider: github, repo: { provider: "github", host: "github.com", path: "not a repository" } })
  })
})

describe("opening through the router", () => {
  const push = async () => {}
  const assertActive = async () => {}

  it("sends a GitHub repository to GitHub with the caller's user, input, push, liveness check and write mode", async () => {
    const github = githubAccess()
    const other = hosted()
    const router = new GitRouter(github.access, [other.provider])
    const request = input("Example/project")

    assert.deepEqual(await router.openSessionPullRequest("alice", request, push, assertActive, "linked-user"),
      { url: "https://github.com/Example/project/pull/5" })

    assert.equal(github.opens.length, 1)
    const [call] = github.opens
    assert.deepEqual([call!.userId, call!.input, call!.mode], ["alice", request, "linked-user"])
    assert.equal(call!.push, push)
    assert.equal(call!.assertActive, assertActive)
    assert.deepEqual(other.opens, [])
  })

  it("sends a host-qualified repository to the provider on that host and never to GitHub", async () => {
    const github = githubAccess()
    const other = hosted()
    const router = new GitRouter(github.access, [other.provider])
    const request = input(KEY)

    assert.deepEqual(await router.openSessionPullRequest(undefined, request, push), { url: `https://${KEY}/-/merge_requests/8` })

    assert.deepEqual(github.opens, [])
    assert.equal(other.opens.length, 1)
    const [call] = other.opens
    assert.deepEqual([call!.userId, call!.input, call!.assertActive, call!.mode], [undefined, request, undefined, undefined])
    assert.equal(call!.push, push)
  })

  it("rejects an unknown host before anything is pushed or opened", async () => {
    const github = githubAccess()
    const other = hosted()
    const router = new GitRouter(github.access, [other.provider])
    let pushed = false

    await assert.rejects(router.openSessionPullRequest("alice", input("other.example.com/acme/api"), async () => { pushed = true }), unknownHost)

    assert.equal(pushed, false)
    assert.deepEqual([github.opens, other.opens], [[], []])
  })

  it("routes branch status and change details by the same key", async () => {
    const router = new GitRouter(githubAccess().access, [hosted().provider])
    assert.deepEqual(await router.sessionPullRequestStatus("alice", "Example/project", "feature/x"), { defaultBranch: "github:Example/project@feature/x" })
    assert.deepEqual(await router.sessionPullRequestStatus("alice", KEY, "feature/x"), { defaultBranch: "default-of-acme/api@feature/x" })
    assert.equal((await router.sessionPullRequestDetails("alice", "Example/project", 5)).mergeableState, "github:Example/project#5")
    await assert.rejects(router.sessionPullRequestStatus("alice", "other.example.com/acme/api", "feature/x"), unknownHost)
  })
})

describe("opening for a run through the credential broker", () => {
  async function fixture(runPatch: Partial<Run> = {}) {
    const store = new MemoryStore()
    const github = githubAccess()
    const other = hosted()
    const router = new GitRouter(github.access, [other.provider])
    const now = new Date().toISOString()
    const session = await store.createSession(SessionSchema.parse({
      id: "thread", userId: "alice", title: "t", harnessId: "codex", modelId: "model", blueprintId: "portable",
      sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const run = await store.createRun(RunSchema.parse({
      ...session, id: "run", sessionId: session.id, operationKey: "run", initiatorUserId: "alice",
      initiatorSource: "slack", startedAt: now, prompt: "work", ...runPatch,
    }))
    const config = loadConfig({ MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
    const broker = new CredentialBroker(config, store, github.access, {} as never, undefined, router.registry)
    return { store, session, run, broker, router, github, other }
  }

  it("opens on the owning provider as the person behind the run, forwarding the liveness check and write mode", async () => {
    const { broker, run, github, other } = await fixture()
    let pushes = 0
    const assertActive = async () => {}

    assert.deepEqual(await broker.github.openPullRequest(run, input(KEY), async () => { pushes++ }, assertActive, "linked-user"),
      { url: `https://${KEY}/-/merge_requests/8` })
    assert.deepEqual(await broker.github.openPullRequest(run, input("Example/project"), async () => { pushes++ }, assertActive),
      { url: "https://github.com/Example/project/pull/5" })

    assert.deepEqual([other.opens.length, github.opens.length], [1, 1])
    assert.deepEqual([other.opens[0]!.userId, other.opens[0]!.input, other.opens[0]!.mode], ["alice", input(KEY), "linked-user"])
    assert.equal(other.opens[0]!.assertActive, assertActive)
    // Without an explicit mode the run may fall back to the provider's app or bot identity.
    assert.deepEqual([github.opens[0]!.userId, github.opens[0]!.mode], ["alice", "user-or-app"])
    // The provider decides when to push; the broker hands it a push that takes no credential.
    assert.equal(pushes, 0)
    await (other.opens[0]!.push as (token: string) => Promise<void>)("ignored")
    assert.equal(pushes, 1)
  })

  for (const source of ["delegation", "automation", "connector"] as const) {
    it(`refuses a run started by ${source}, which has no linked user, without calling a provider`, async () => {
      const { broker, run, github, other } = await fixture({ initiatorSource: source })

      await assert.rejects(broker.github.openPullRequest(run, input(KEY), async () => assert.fail("pushed"), async () => {}),
        { message: "Pull requests require a linked user." })
      assert.deepEqual([github.opens, other.opens], [[], []])
    })
  }

  it("rejects an unknown host for a linked run", async () => {
    const { broker, run } = await fixture()
    await assert.rejects(broker.github.openPullRequest(run, input("other.example.com/acme/api"), async () => assert.fail("pushed"), async () => {}), unknownHost)
  })
})

describe("tracking what a provider opened", () => {
  async function fixture() {
    const store = new MemoryStore()
    const router = new GitRouter(githubAccess().access, [hosted().provider])
    const now = new Date().toISOString()
    const session = await store.createSession(SessionSchema.parse({
      id: "thread", userId: "alice", title: "t", harnessId: "codex", modelId: "model", blueprintId: "portable",
      createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    return { store, session, events: new PullRequestEvents(store, router, { providers: router.registry }) }
  }

  it("records the number the owning provider reads from its own URL, under the repository key", async () => {
    const { store, session, events } = await fixture()

    await events.trackPullRequest(session, input(KEY), `https://${KEY}/-/merge_requests/8`)
    await events.trackPullRequest(session, input("Example/project"), "https://github.com/Example/project/pull/5")

    const hostedRow = await store.getSessionPullRequest(KEY, 8)
    assert.deepEqual([hostedRow?.sessionId, hostedRow?.branch, hostedRow?.headSha, hostedRow?.status], [session.id, "feature/x", SHA, "open"])
    assert.equal((await store.getSessionPullRequest("Example/project", 5))?.sessionId, session.id)
    assert.equal((await store.listSessionPullRequests([session.id])).length, 2)
  })

  it("records nothing when the URL is not a change on that provider", async () => {
    const { store, session, events } = await fixture()

    await events.trackPullRequest(session, input(KEY), `https://${KEY}/-/issues/8`)
    await events.trackPullRequest(session, input("Example/project"), "https://github.com/Example/project/issues/5")
    await events.trackPullRequest(session, input("Example/project"), "https://github.com/Example/project/pull/0")

    assert.deepEqual(await store.listSessionPullRequests([session.id]), [])
  })
})

describe("GitHub as a provider", () => {
  const provider = () => new GitHubProvider(githubAccess().access)

  it("accepts owner/name repository paths only", () => {
    const github = provider()
    assert.deepEqual(github.parseRepo("Example/project.js"), { provider: "github", host: "github.com", path: "Example/project.js" })
    for (const path of ["Example", "Example/a/b", "Example/..", "Example/.", "Exa mple/project", "Example/pro..ject", "dotted.owner/project"]) {
      assert.equal(github.parseRepo(path), undefined, path)
    }
  })

  it("names its host, its change noun, its Git remote and its bot login", async () => {
    const github = provider()
    assert.deepEqual([github.id, github.label, github.changeNoun, await github.host()], ["github", "GitHub", "pull request", "github.com"])
    assert.deepEqual(github.gitRemote(github.parseRepo("Example/project")!),
      { origin: "https://github.com", path: "/Example/project.git", username: "x-access-token" })
    assert.equal(await github.credentials.botLogin(), "moyai-app[bot]")
  })

  it("opens through GitHub access with every argument it was given", async () => {
    const { access, opens } = githubAccess()
    const push = async () => {}
    const assertActive = async () => {}
    const request = input("Example/project")

    assert.deepEqual(await new GitHubProvider(access).changes.open("alice", request, push, assertActive, "user-or-app"),
      { url: "https://github.com/Example/project/pull/5" })
    assert.deepEqual(opens, [{ userId: "alice", input: request, push, assertActive, mode: "user-or-app" }])
  })
})

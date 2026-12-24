import assert from "node:assert/strict"
import { it } from "node:test"
import Fastify from "fastify"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { changePullRequest, latestChecks, latestReviews, pullRequestDetails } from "./github-pull-request.js"
import { createServer } from "./index.js"
import type { PullRequestAction } from "@moyai/shared"
import { GitHubAccessError, type GitHubAccess } from "./github.js"
import { WarmEndpointPoolProvider } from "./runtime/opensandbox.js"
import { registerSessionRoutes } from "./routes/sessions.js"

const sha = "a".repeat(40)
const pull = {
  number: 7, html_url: "https://github.com/Example/project/pull/7", title: "Fix the slider", body_html: "<p>Why</p>",
  user: { login: "author" }, state: "open", merged: false, draft: false,
  head: { ref: "fix/slider", sha }, base: { ref: "main", repo: { full_name: "Example/project" } },
  additions: 3, deletions: 1, changed_files: 101, mergeable_state: "clean",
}
const file = (name: string, extra = {}) => ({ filename: name, status: "modified", additions: 1, deletions: 0, sha: "b", patch: "@@ -1 +1 @@", ...extra })
const run = (id: number, name: string, conclusion: string | null, status = "completed") => ({ id, name, status, conclusion, html_url: `https://ci.test/${id}` })

function fakeGitHub(overrides: Record<string, () => Response> = {}) {
  const calls: { userId?: string; path: string; accept?: string; method?: string; mode?: string; body?: unknown }[] = []
  const github: Pick<GitHubAccess, "apiRequest" | "linkedUserPermissions"> = {
    linkedUserPermissions: async () => ({ push: true }),
    async apiRequest(userId, path, options) {
      calls.push({ userId, path, accept: options.headers?.accept, method: options.method, mode: options.mode, body: options.body && JSON.parse(String(options.body)) })
      const resource = path.replace(/^\/repos\/example\/project\/?/, "")
      const override = overrides[resource.split("?")[0]!]
      if (override) return override()
      switch (resource) {
        case "": return Response.json({ allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: true })
        case "pulls/7": return Response.json(pull)
        case "rules/branches/main?per_page=100": return Response.json([])
        case "pulls/7/merge": return Response.json({ merged: true })
        case "pulls/7/files?per_page=100&page=1": return Response.json(Array.from({ length: 100 }, (_, i) => file(`src/${i}.ts`)))
        case "pulls/7/files?per_page=100&page=2": return Response.json([
          file("new.png", { previous_filename: "old.png", status: "renamed", patch: undefined }),
        ])
        case "pulls/7/reviews?per_page=100&page=1": return Response.json([{ user: { login: "reviewer" }, state: "APPROVED" }])
        case "issues/7/comments?per_page=100&page=1": return Response.json([])
        case `actions/runs?head_sha=${sha}&per_page=100&page=1`: return Response.json({ workflow_runs: [] })
        case `commits/${sha}/check-runs?per_page=100&page=1`: return Response.json({ check_runs: [run(1, "verify", "success")] })
        case `commits/${sha}/status?per_page=100&page=1`: return Response.json({ state: "pending", statuses: [] })
        default: throw new Error(`Unexpected GitHub request: ${path}`)
      }
    },
  }
  return { github, calls }
}

it("reads a pull request with every page of files and GitHub's rendered description", async () => {
  const { github, calls } = fakeGitHub()
  const details = await pullRequestDetails(github, "user-1", { repository: "example/project", number: 7 })
  assert.equal(details.repository, "Example/project")
  assert.equal(details.bodyHtml, "<p>Why</p>")
  assert.equal(details.files.length, 101)
  assert.deepEqual(details.files.at(-1), { path: "new.png", from: "old.png", status: "renamed", additions: 1, deletions: 0, sha: "b" })
  assert.deepEqual(details.checks, [{ name: "verify", state: "passed", url: "https://ci.test/1" }])
  assert.deepEqual(details.bots, [])
  assert.deepEqual(details.reviews, [{ author: "reviewer", state: "approved" }])
  assert.deepEqual(details.mergeMethods, ["squash", "rebase"])
  assert.equal(details.mergeState, "ready")
  assert.equal(details.access, "write")
  assert.equal(calls[0]!.accept, "application/vnd.github.full+json")
  assert.ok(calls.every(call => call.userId === "user-1"))
})

it("reports unavailable checks and reviews as unknown, not as passing", async () => {
  const denied = () => Response.json({ message: "Resource not accessible" }, { status: 403 })
  const { github } = fakeGitHub({ [`commits/${sha}/check-runs`]: denied, "pulls/7/reviews": denied })
  const details = await pullRequestDetails(github, "user-1", { repository: "example/project", number: 7 })
  assert.equal(details.checks, null)
  assert.equal(details.reviews, null)
  assert.equal(details.bots, null)
})

it("does not pass GitHub's 401 on, which the web app reads as signed out", async () => {
  const { github } = fakeGitHub({ "pulls/7": () => Response.json({ message: "Bad credentials" }, { status: 401 }) })
  await assert.rejects(pullRequestDetails(github, "user-1", { repository: "example/project", number: 7 }), { statusCode: 403, message: /Reconnect/ })
})

const merge = { repository: "example/project", number: 7, action: "merge" as const, method: "squash" as const, headSha: sha, commitTitle: "Fix (#7)" }

it("merges the reviewed commit as the user's linked account", async () => {
  const { github, calls } = fakeGitHub()
  await changePullRequest(github, "user-1", merge)
  assert.ok(calls.every(call => call.mode === "linked-user" && call.userId === "user-1"))
  assert.deepEqual(calls.at(-1)!.body, { merge_method: "squash", sha, commit_title: "Fix (#7)" })
  assert.equal(calls.at(-1)!.method, "PUT")
})

it("never asks GitHub to merge what it blocks, or commits the user has not seen", async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ mergeable_state: "blocked" }, /blocking/], [{ mergeable_state: "dirty" }, /blocking/], [{ mergeable_state: "behind" }, /blocking/],
    [{ draft: true }, /blocking/], [{ mergeable_state: "unknown" }, /still checking/], [{ state: "closed" }, /no longer open/],
    [{ head: { ref: "fix/slider", sha: "c".repeat(40) } }, /New commits/],
  ]
  for (const [change, message] of cases) {
    const { github, calls } = fakeGitHub({ "pulls/7": () => Response.json({ ...pull, ...change }) })
    await assert.rejects(changePullRequest(github, "user-1", merge), { statusCode: 409, message })
    assert.ok(calls.every(call => call.method !== "PUT"), JSON.stringify(change))
  }
})

it("explains a push that lands between the check and the merge", async () => {
  const { github } = fakeGitHub({ "pulls/7/merge": () => Response.json({ message: "Head branch was modified." }, { status: 409 }) })
  await assert.rejects(changePullRequest(github, "user-1", merge), { statusCode: 409, message: /New commits/ })
})

it("closes and reopens as the linked account", async () => {
  const { github, calls } = fakeGitHub()
  for (const action of ["close", "reopen"] as const) await changePullRequest(github, "user-1", { repository: "example/project", number: 7, action })
  assert.deepEqual(calls.map(call => [call.method, call.mode, call.body]), [
    ["PATCH", "linked-user", { state: "closed" }], ["PATCH", "linked-user", { state: "open" }],
  ])
})

it("offers only the merge methods the base branch's rules allow", async () => {
  const methods = async (rules: unknown, settings = { allow_squash_merge: false, allow_merge_commit: true, allow_rebase_merge: true }) =>
    (await pullRequestDetails(fakeGitHub({ "": () => Response.json(settings), "rules/branches/main": () => Response.json(rules) }).github,
      "user-1", { repository: "example/project", number: 7 })).mergeMethods
  assert.deepEqual(await methods([]), ["merge", "rebase"])
  assert.deepEqual(await methods([{ type: "required_linear_history" }]), ["rebase"])
  assert.deepEqual(await methods([{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"] } }]), ["merge"])
  assert.deepEqual(await methods([{ type: "deletion" }, { type: "pull_request", parameters: {} }]), ["merge", "rebase"])
  assert.equal(await methods([], {} as never), null)
})

it("still shows the pull request when merge settings cannot be read", async () => {
  const { github } = fakeGitHub({ "": () => Response.json({}, { status: 503 }) })
  github.linkedUserPermissions = async () => { throw new GitHubAccessError("down") }
  const details = await pullRequestDetails(github, "user-1", { repository: "example/project", number: 7 })
  assert.equal(details.access, "unavailable")
  assert.equal(details.mergeMethods, null)
})

it("lists review bots apart from checks, and as unknown when comments cannot be read", async () => {
  const checks = { [`commits/${sha}/check-runs`]: () => Response.json({ check_runs: [run(1, "verify", "success"), { ...run(2, "Cursor Bugbot", "neutral"), app: { id: 1210556, slug: "cursor" } }] }) }
  const ref = { repository: "example/project", number: 7 }
  const details = await pullRequestDetails(fakeGitHub(checks).github, "user-1", ref)
  assert.deepEqual(details.checks!.map(check => check.name), ["verify"])
  assert.deepEqual(details.bots, [{ name: "Bugbot", state: "findings", url: "https://ci.test/2" }])
  const denied = await pullRequestDetails(fakeGitHub({ ...checks, "issues/7/comments": () => Response.json({}, { status: 403 }) }).github, "user-1", ref)
  assert.equal(denied.bots, null)
  assert.deepEqual(denied.checks!.map(check => [check.name, check.state]), [["verify", "passed"], ["Cursor Bugbot", "failed"]])
})

it("keeps only the newest run of a check, including a queued rerun", () => {
  const actions = (suite: number, ...args: Parameters<typeof run>) => ({ ...run(...args), app: { id: 15368 }, check_suite: { id: suite } })
  const workflow = (check_suite_id: number, workflow_id: number, event = "pull_request") => ({ check_suite_id, workflow_id, event })
  const states = (runs: Parameters<typeof latestChecks>[0], workflows: Parameters<typeof latestChecks>[2] = null) =>
    latestChecks(runs, [], workflows).map(check => check.state)
  const rerun = [actions(20, 2, "verify", "success"), actions(10, 1, "verify", "cancelled")]
  assert.deepEqual(states(rerun, [workflow(10, 5), workflow(20, 5)]), ["passed"])
  assert.deepEqual(states([actions(10, 1, "verify", "success"), actions(20, 3, "verify", null, "queued")], [workflow(10, 5), workflow(20, 5)]), ["pending"])
  // Same job name in another workflow, another event, or a workflow GitHub did not list.
  for (const workflows of [[workflow(10, 5), workflow(20, 6)], [workflow(10, 5, "push"), workflow(20, 5)], null]) {
    assert.deepEqual(states(rerun, workflows).sort(), ["failed", "passed"])
  }
  const app = (id: number, ...args: Parameters<typeof run>) => ({ ...run(...args), app: { id } })
  assert.deepEqual(states([app(1, 1, "lint", "failure"), app(2, 2, "lint", "success")]), ["failed", "passed"])
  assert.deepEqual(states([app(1, 1, "lint", "failure"), app(1, 2, "lint", "success")]), ["passed"])
})

it("treats a list too long to read as unknown", async () => {
  const full = () => Response.json(Array.from({ length: 100 }, () => ({ user: { login: "reviewer" }, state: "APPROVED" })))
  const details = await pullRequestDetails(fakeGitHub({ "pulls/7/reviews": full }).github, "user-1", { repository: "example/project", number: 7 })
  assert.equal(details.reviews, null)
})

it("finds a failed check beyond GitHub's first page", async () => {
  const { github } = fakeGitHub()
  const request = github.apiRequest
  github.apiRequest = async (userId, path, options) => {
    const page = /check-runs\?per_page=100&page=(\d)$/.exec(path)?.[1]
    if (!page) return request(userId, path, options)
    return Response.json({ check_runs: page === "1" ? Array.from({ length: 100 }, (_, i) => run(i + 1, `check-${i}`, "success")) : [run(101, "late", "failure")] })
  }
  const details = await pullRequestDetails(github, "user-1", { repository: "example/project", number: 7 })
  assert.equal(details.checks!.length, 101)
  assert.deepEqual(details.checks!.filter(check => check.state === "failed").map(check => check.name), ["late"])
})

it("keeps a verdict through later comments and drops it when dismissed", () => {
  const review = (login: string, state: string) => ({ user: { login }, state })
  assert.deepEqual(latestReviews([
    review("a", "CHANGES_REQUESTED"), review("a", "APPROVED"), review("a", "COMMENTED"),
    review("b", "APPROVED"), review("b", "DISMISSED"),
  ]), [{ author: "a", state: "approved" }])
})

it("serves only the owner's own pull requests from that session", async t => {
  const store = new MemoryStore()
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const server = await createServer({ config, store, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(server.close)
  const { github, calls } = fakeGitHub()
  const app = Fastify()
  t.after(() => app.close())
  // The route picks the provider from the registry. Point GitHub's at the fake.
  Object.assign(server.orchestrator.git.registry.get("github")!.changes, {
    review: (userId: string, ref: { repo: { path: string }; number: number }) => pullRequestDetails(github, userId, { repository: ref.repo.path, number: ref.number }),
    change: (userId: string, ref: { repo: { path: string }; number: number }, action: PullRequestAction) =>
      changePullRequest(github, userId, { ...action, repository: ref.repo.path, number: ref.number }),
  })
  registerSessionRoutes(app, config, store, server.orchestrator, {} as never, async () => null)
  const mine = await server.orchestrator.createSession({ userId: "user-dev", title: "Mine" })
  const other = await server.orchestrator.createSession({ userId: "user-dev", title: "Other" })
  const theirs = await server.orchestrator.createSession({ userId: "someone-else", title: "Theirs" })
  const track = (sessionId: string, repository: string, prNumber: number) =>
    store.upsertSessionPullRequest({ repository, prNumber, sessionId, branch: "b", headSha: sha, status: "open" })
  await track(mine.id, "example/project", 7)
  await track(theirs.id, "example/project", 8)
  await track(mine.id, "gitlab.test/group/project", 9)
  const get = (id: string, repository: string, number: number) =>
    app.inject(`/api/sessions/${id}/pull-request?${new URLSearchParams({ repository, number: String(number) })}`)

  assert.equal((await get(other.id, "example/project", 7)).statusCode, 404)
  assert.equal((await get(theirs.id, "example/project", 8)).statusCode, 404)
  // No GitLab is configured here, so its merge request has no host to read from.
  assert.equal((await get(mine.id, "gitlab.test/group/project", 9)).statusCode, 404)
  const close = (id: string, number: number) => app.inject({ method: "POST", url: `/api/sessions/${id}/pull-request`,
    payload: { action: "close", repository: "example/project", number } })
  assert.equal((await close(other.id, 7)).statusCode, 404)
  assert.equal((await close(theirs.id, 8)).statusCode, 404)
  assert.equal(calls.length, 0, "refusals never reach GitHub")
  const response = await get(mine.id, "example/project", 7)
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().title, "Fix the slider")
  assert.equal(response.headers["cache-control"], "private, no-store")
  assert.equal((await close(mine.id, 7)).statusCode, 200)
  assert.equal(calls.at(-1)!.method, "PATCH")
  // A follow-up session that publishes the same pull request takes it over; the earlier publisher still lists it and can read it.
  await track(other.id, "example/project", 7)
  assert.equal((await get(other.id, "example/project", 7)).statusCode, 200)
  assert.equal((await get(mine.id, "example/project", 7)).statusCode, 200)
})

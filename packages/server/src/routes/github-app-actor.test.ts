import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { GitHubToolGuidanceError, type GitHubAccess } from "../github.js"
import { actAsGitHubApp, githubToolFailure } from "./github-tools.js"

let runs = 0
const RUN = () => `run-${++runs}`

function fakeGitHub(permissions: Record<string, boolean> | null) {
  const calls: Array<{ userId: string | undefined; path: string; method: string }> = []
  const checks: string[] = []
  const github = {
    async linkedUserPermissions(userId: string, repository: string) {
      checks.push(`${userId}:${repository}`)
      return permissions
    },
    async apiRequest(userId: string | undefined, path: string, options: { method?: string }) {
      calls.push({ userId, path, method: options.method ?? "GET" })
      return new Response("{}")
    },
  } as unknown as GitHubAccess
  return { github, calls, checks }
}

describe("actAsGitHubApp", () => {
  it("reads as the App without checking the owner", async () => {
    const { github, calls, checks } = fakeGitHub(null)
    await actAsGitHubApp(github, "owner", RUN()).apiRequest("owner", "/repos/acme/app/pulls/1", { repository: "acme/app" })
    assert.deepEqual(calls, [{ userId: undefined, path: "/repos/acme/app/pulls/1", method: "GET" }])
    assert.deepEqual(checks, [])
  })

  it("writes as the App when the owner can push, checking each repository once", async () => {
    const { github, calls, checks } = fakeGitHub({ pull: true, push: true })
    const runId = RUN()
    for (let i = 0; i < 2; i++) {
      // Each tool call builds its own wrapper; the check is shared across the run.
      await actAsGitHubApp(github, "owner", runId).apiRequest("owner", "/repos/acme/app/pulls/1/reviews", { repository: "acme/app", method: "POST", body: "{}" })
    }
    assert.deepEqual(calls.map(call => call.userId), [undefined, undefined])
    assert.deepEqual(checks, ["owner:acme/app"])
  })

  it("retries a failed owner lookup instead of caching it", async () => {
    const { github, calls, checks } = fakeGitHub({ push: true })
    let fail = true
    const lookup = github.linkedUserPermissions.bind(github)
    github.linkedUserPermissions = async (userId, repository) => {
      if (fail) { fail = false; checks.push("failed"); throw new Error("timeout") }
      return lookup(userId, repository)
    }
    const runId = RUN()
    const write = () => actAsGitHubApp(github, "owner", runId)
      .apiRequest("owner", "/repos/acme/app/issues/1/labels", { repository: "acme/app", method: "POST", body: "{}" })
    await assert.rejects(write(), /write access/)
    await write()
    assert.deepEqual(checks, ["failed", "owner:acme/app"])
    assert.equal(calls.length, 1)
  })

  it("denies writes joined to a failing lookup and retries afterwards", async () => {
    const { github, calls, checks } = fakeGitHub({ push: true })
    let fail = true
    const lookup = github.linkedUserPermissions.bind(github)
    github.linkedUserPermissions = async (userId, repository) => {
      if (fail) { fail = false; checks.push("failed"); throw new Error("rate limited") }
      return lookup(userId, repository)
    }
    const runId = RUN()
    const write = () => actAsGitHubApp(github, "owner", runId)
      .apiRequest("owner", "/repos/acme/app/issues/1/labels", { repository: "acme/app", method: "POST", body: "{}" })
    const results = await Promise.allSettled([write(), write()])
    for (const result of results) {
      assert.equal(result.status, "rejected")
      assert.match(String((result as PromiseRejectedResult).reason), /write access/)
    }
    await write()
    assert.deepEqual(checks, ["failed", "owner:acme/app"])
    assert.equal(calls.length, 1)
  })

  it("refuses writes when the owner only has read access or no linked account", async () => {
    for (const permissions of [{ pull: true, push: false }, null]) {
      const { github, calls } = fakeGitHub(permissions)
      await assert.rejects(
        actAsGitHubApp(github, "owner", RUN()).apiRequest("owner", "/repos/acme/app/pulls/1/merge", { repository: "acme/app", method: "PUT" }),
        /write access/,
      )
      await assert.rejects(
        actAsGitHubApp(github, "owner", RUN()).apiRequest("owner", "/graphql", { repository: "acme/app", method: "POST", graphqlMutation: "resolve-thread" as never }),
        /write access/,
      )
      assert.equal(calls.length, 0)
    }
  })

  it("reports an owner write denial as a typed permission error with its own guidance", async () => {
    const { github } = fakeGitHub({ pull: true, push: false })
    const error = await actAsGitHubApp(github, "owner", RUN())
      .apiRequest("owner", "/repos/acme/app/actions/runs/301/rerun", { repository: "acme/app", method: "POST" })
      .then(() => undefined, (reason: unknown) => reason)
    assert.ok(error instanceof GitHubToolGuidanceError)
    assert.equal(error.reason, "repo_write_denied")
    assert.equal(githubToolFailure("workflow_runs", error).content[0]!.text,
      "Moyai tool error: github.workflow_runs_repo_write_denied\nGitHub operation failed: repo_write_denied. The bot owner needs write access to this repository for the bot to change it as the Moyai GitHub App. Ask a repository maintainer to grant the owner write access. Do not retry until access changes.")
  })

  it("reports a failed owner lookup as retryable, not as a write denial", async () => {
    const { github } = fakeGitHub({ push: true })
    github.linkedUserPermissions = async () => { throw new Error("rate limited") }
    const error = await actAsGitHubApp(github, "owner", RUN())
      .apiRequest("owner", "/repos/acme/app/actions/runs/301/rerun", { repository: "acme/app", method: "POST" })
      .then(() => undefined, (reason: unknown) => reason)
    assert.ok(error instanceof GitHubToolGuidanceError)
    assert.equal(error.reason, undefined)
    assert.equal(githubToolFailure("workflow_runs", error).content[0]!.text,
      "Moyai tool error: github.workflow_runs_unavailable\nGitHub operation failed: unavailable. The bot owner's write access to this repository could not be checked. Try again shortly.")
  })
})

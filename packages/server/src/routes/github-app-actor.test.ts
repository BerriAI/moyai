import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { GitHubAccess } from "../github.js"
import { actAsGitHubApp } from "./github-tools.js"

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
    await actAsGitHubApp(github, "owner").apiRequest("owner", "/repos/acme/app/pulls/1", { repository: "acme/app" })
    assert.deepEqual(calls, [{ userId: undefined, path: "/repos/acme/app/pulls/1", method: "GET" }])
    assert.deepEqual(checks, [])
  })

  it("writes as the App when the owner can push, checking each repository once", async () => {
    const { github, calls, checks } = fakeGitHub({ pull: true, push: true })
    const app = actAsGitHubApp(github, "owner")
    for (let i = 0; i < 2; i++) {
      await app.apiRequest("owner", "/repos/acme/app/pulls/1/reviews", { repository: "acme/app", method: "POST", body: "{}" })
    }
    assert.deepEqual(calls.map(call => call.userId), [undefined, undefined])
    assert.deepEqual(checks, ["owner:acme/app"])
  })

  it("refuses writes when the owner only has read access or no linked account", async () => {
    for (const permissions of [{ pull: true, push: false }, null]) {
      const { github, calls } = fakeGitHub(permissions)
      await assert.rejects(
        actAsGitHubApp(github, "owner").apiRequest("owner", "/repos/acme/app/pulls/1/merge", { repository: "acme/app", method: "PUT" }),
        /write access/,
      )
      await assert.rejects(
        actAsGitHubApp(github, "owner").apiRequest("owner", "/graphql", { repository: "acme/app", method: "POST", graphqlMutation: "resolve-thread" as never }),
        /write access/,
      )
      assert.equal(calls.length, 0)
    }
  })
})

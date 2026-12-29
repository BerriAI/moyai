import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { it } from "node:test"
import { OpenSessionPullRequest, RunSchema } from "@moyai/shared"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { GitHubAccess, GitHubAccessError, GitHubAppPermissionDenial, MOYAI_PR_ATTRIBUTION, withMoyaiPrAttribution } from "./github.js"
import { withGitHubPermissionDenials } from "./github-permission-denials.js"

const origin = "https://moyai.example.com"
const user = { id: "member", email: "member@example.com", name: "Member", role: "member" as const, teamId: null }
const input = { path: "repositories/Example/project", repository: "Example/project", branch: "feature/docs",
  commit: "0".repeat(40), title: "Improve docs", body: "Describe the workflow." }
const stackedBase = "feature/parent"
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const installation = { id: 17, app_id: 42, account: { login: "Example", type: "Organization" },
  repository_selection: "selected", permissions: { contents: "write", pull_requests: "write" } }

it("pushes and opens a ready-for-review pull request with the linked user's OAuth token even when an App is configured", async () => {
  const { github, actorToken, calls } = await setup()
  const result = await github.openSessionPullRequest(user.id, input, async value => {
    assert.equal(value, actorToken)
    calls.push("push")
  })
  assert.deepEqual(calls, ["repository", "push", "draft"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("opens a draft only when draft is explicitly requested", async () => {
  const { github, calls } = await setup(200, "", { draft: true })
  const result = await github.openSessionPullRequest(user.id, { ...input, draft: true }, async () => { calls.push("push") })
  assert.deepEqual(calls, ["repository", "push", "draft"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("falls back to the GitHub App installation token when opening a pull request without user OAuth", async () => {
  const { github, scoped, calls } = await setup(200, "", { appFallback: true })
  const result = await github.openSessionPullRequest("another-user", input, async value => {
    assert.equal(value, scoped)
    calls.push("push")
  })
  assert.deepEqual(calls, ["installation", "grant", "repository", "push", "draft"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("names the GitHub identity used when the push is denied", async () => {
  const denied = new GitHubAccessError("GitHub denied the push: the branch is protected.", 403)
  const { github } = await setup()
  await assert.rejects(github.openSessionPullRequest(user.id, input, async () => { throw denied }),
    { statusCode: 403, message: "GitHub denied the push: the branch is protected. (pushed to Example/project as GitHub user member)" })
  const { github: unlinked } = await setup(200, "", { appFallback: true })
  await assert.rejects(unlinked.openSessionPullRequest("another-user", input, async () => { throw denied }),
    { statusCode: 403, message: "GitHub denied the push: the branch is protected. (pushed to Example/project as the GitHub App installation)" })
  const conflict = new GitHubAccessError("The remote branch has newer commits.", 409, "non_fast_forward")
  await assert.rejects(github.openSessionPullRequest(user.id, input, async () => { throw conflict }), error => error === conflict)
  const inactive = new GitHubAccessError("This turn is no longer active.", 403, "turn_inactive")
  await assert.rejects(github.openSessionPullRequest(user.id, input, async () => { throw inactive }), error => error === inactive)
})

it("falls back to the GitHub App for Git writes when unlinked and never grants writes to the default branch", async () => {
  const { github, actorToken } = await setup()
  assert.equal(await github.gitWriteAccess(user.id, input.repository, "main"), undefined)
  assert.equal(await github.gitWriteAccess(user.id, input.repository, input.branch), actorToken)
  const { github: unlinked, scoped } = await setup(200, "", { appFallback: true, gitWrite: true })
  assert.equal(await unlinked.gitWriteAccess("another-user", input.repository, "main"), undefined)
  assert.equal(await unlinked.gitWriteAccess("another-user", input.repository, input.branch), scoped)
})

it("validates an explicit base and opens a stacked draft with the same GitHub identity", async () => {
  const { github, actorToken, calls } = await setup(200, "", { base: stackedBase, draft: true })
  const stacked = OpenSessionPullRequest.parse({ ...input, baseBranch: stackedBase })
  const result = await github.openSessionPullRequest(user.id, { ...stacked, draft: true }, async value => {
    assert.equal(value, actorToken)
    calls.push("push")
  })
  assert.deepEqual(calls, ["repository", "base", "push", "draft"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("rejects a missing base before pushing the branch", async () => {
  const { github, calls } = await setup(200, "", { base: stackedBase, baseStatus: 404 })
  await assert.rejects(github.openSessionPullRequest(user.id, { ...input, baseBranch: stackedBase }, async () => assert.fail()),
    { statusCode: 422, message: /base branch does not exist/ })
  assert.deepEqual(calls, ["repository", "base"])
})

it("updates an open PR by head even when its original base was deleted", async () => {
  const { github, actorToken, calls } = await setup(200, "", { base: stackedBase, baseStatus: 404, openPR: true })
  const update = OpenSessionPullRequest.parse({ ...input, baseBranch: stackedBase, updateExisting: true })
  const result = await github.openSessionPullRequest(user.id, update, async token => {
    assert.equal(token, actorToken)
    calls.push("push")
  })
  assert.deepEqual(calls, ["repository", "existing", "push"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

async function createPermissionTestRun(store: MemoryStore) {
  const now = new Date().toISOString()
  const { id } = await store.createRun(RunSchema.parse({
    id: "run-pr-permissions", sessionId: "session-pr-permissions", userId: user.id, title: "PR permissions",
    harnessId: "codex", modelId: "model", blueprintId: "portable", sandboxId: "sandbox-1", writerEpoch: 1,
    status: "running", createdAt: now, updatedAt: now, lastActiveAt: now, operationKey: "pr-permissions",
    initiatorUserId: user.id, initiatorSource: "web", startedAt: now, prompt: "Update the branch",
  }))
  return id
}

it("skips the installation lookup on a retry when the App lacks Contents write", async () => {
  const { github, calls, store } = await setup(200, "", { appFallback: true, withoutContents: true })
  const runId = await createPermissionTestRun(store)
  const update = OpenSessionPullRequest.parse({ ...input, updateExisting: true })
  for (const [args, cached] of [[input, undefined], [update, true]] as const) {
    await assert.rejects(withGitHubPermissionDenials(store, runId, "open_pull_request", () =>
      github.openSessionPullRequest("another-user", args, async () => assert.fail("must not push without Contents write"))),
    (error: unknown) => error instanceof GitHubAppPermissionDenial &&
      error.denial.permission === "Contents: write" && error.denial.cached === cached)
    assert.deepEqual(calls, ["installation"])
  }
})

it("pushes to an existing PR after a PR write denial without requiring PR write on the App", async () => {
  const { github, scoped, calls, store } = await setup(200, "", {
    appFallback: true, openPR: true, pullRequestsReadOnly: true,
  })
  const runId = await createPermissionTestRun(store)
  await assert.rejects(withGitHubPermissionDenials(store, runId, "open_pull_request", () =>
    github.openSessionPullRequest("another-user", input, async () => assert.fail("must not push before a denied PR creation"))),
  (error: unknown) => error instanceof GitHubAppPermissionDenial && error.denial.permission === "Pull requests: write")
  await assert.rejects(withGitHubPermissionDenials(store, runId, "open_pull_request", () =>
    github.openSessionPullRequest("another-user", input, async () => assert.fail("must not push before a cached denial"))),
  (error: unknown) => error instanceof GitHubAppPermissionDenial && error.denial.cached === true)
  calls.length = 0
  const update = OpenSessionPullRequest.parse({ ...input, updateExisting: true })
  const result = await withGitHubPermissionDenials(store, runId, "open_pull_request", () =>
    github.openSessionPullRequest("another-user", update, async token => {
      assert.equal(token, scoped)
      calls.push("push")
    }))
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
  assert.deepEqual(calls, ["installation", "grant", "repository", "existing", "push"])
})

it("rejects pushing the base or default branch before looking for an open PR", async () => {
  for (const branch of [stackedBase, "main"]) {
    const { github, calls } = await setup(200, "", { base: stackedBase, openPR: true })
    await assert.rejects(github.openSessionPullRequest(user.id, {
      ...input, branch, baseBranch: stackedBase, updateExisting: true,
    }, async () => assert.fail()), { statusCode: 422, message: /Create a feature branch/ })
    assert.deepEqual(calls, ["repository"])
  }
})

it("still validates the base when an update would need to open a new draft", async () => {
  const { github, calls } = await setup(200, "", { base: stackedBase, baseStatus: 404 })
  await assert.rejects(github.openSessionPullRequest(user.id, {
    ...input, baseBranch: stackedBase, updateExisting: true,
  }, async () => assert.fail()), { statusCode: 422, message: /base branch does not exist/ })
  assert.deepEqual(calls, ["repository", "existing", "base"])
})

it("reads the current stacked base and head commit from GitHub with a read-only App grant", async () => {
  const { github, calls } = await setup(200, "", {
    appFallback: true, base: stackedBase, openPR: true, readOnly: true,
  })
  assert.deepEqual(await github.sessionPullRequestStatus("another-user", input.repository, input.branch), {
    defaultBranch: "main",
    openPullRequest: { url: "https://github.com/Example/project/pull/19", baseBranch: stackedBase, commit: input.commit },
  })
  assert.deepEqual(calls, ["installation", "grant", "repository", "existing"])
})

it("reads PR status without requesting Contents on a PR-only installation", async () => {
  const { github, calls } = await setup(200, "", { appFallback: true, openPR: true, readOnly: true, withoutContents: true })
  const status = await github.sessionPullRequestStatus("another-user", input.repository, input.branch)
  assert.equal(status.openPullRequest?.commit, input.commit)
  await assert.rejects(github.gitReadAccess("another-user", input.repository), { statusCode: 403 })
  assert.equal(calls.filter(call => call === "grant").length, 1)
})

it("reports permission and validation failures without exposing GitHub response bodies", async () => {
  for (const [status, validation, message] of [
    [401, "", /authorization expired or was revoked/],
    [403, "", /Check your repository write access/],
    [404, "", /GitHub App is installed/],
    [422, "No commits between main and feature/docs", /no commits to open a pull request/],
    [422, "", /Check the branch/],
  ] as const) {
    const { github, calls } = await setup(status, validation)
    await assert.rejects(github.openSessionPullRequest(user.id, input, async () => { calls.push("push") }), message)
    assert.deepEqual(calls, status === 422 ? ["repository", "push", "draft"] : ["repository"])
  }
  const { github, calls } = await setup()
  await assert.rejects(github.openSessionPullRequest(user.id, { ...input, branch: "main" }, async () => assert.fail()),
    /Create a feature branch/)
  assert.deepEqual(calls, ["repository"])
})

it("returns the existing PR on a retry without opening another", async () => {
  const { github, calls } = await setup(422, "A pull request already exists")
  const result = await github.openSessionPullRequest(user.id, input, async () => { calls.push("push") })
  assert.deepEqual(calls, ["repository", "push", "draft", "existing"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("looks up the existing PR against the explicit base on a retry", async () => {
  const { github, calls } = await setup(422, "A pull request already exists", { base: stackedBase })
  const result = await github.openSessionPullRequest(user.id, { ...input, baseBranch: stackedBase }, async () => { calls.push("push") })
  assert.deepEqual(calls, ["repository", "base", "push", "draft", "existing"])
  assert.deepEqual(result, { url: "https://github.com/Example/project/pull/19" })
})

it("credits Moyai on published pull requests whichever harness wrote the description", () => {
  assert.equal(withMoyaiPrAttribution("Fix the bug."), `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`)
  assert.equal(withMoyaiPrAttribution(""), MOYAI_PR_ATTRIBUTION)
  assert.equal(
    withMoyaiPrAttribution("Fix the bug.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"),
    `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`,
  )
  assert.equal(
    withMoyaiPrAttribution("Fix the bug.\n\nGenerated with [Claude Code](https://github.com/anthropics/claude-code/commit/abc)"),
    `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`,
  )
  // Descriptions published while the product was called Commit are updated, not double-credited.
  for (const footer of ["🤖 Generated with [Commit](https://github.com/BerriAI/commit)", "Generated with Commit"]) {
    assert.equal(withMoyaiPrAttribution(`Fix the bug.\n\n${footer}`), `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`)
  }
  assert.equal(withMoyaiPrAttribution("Fix the bug.\n\nGenerated with Codex"), `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`)
  // An existing Moyai footer is kept as-is, and prose mentioning a harness is not a footer.
  assert.equal(withMoyaiPrAttribution(`Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`), `Fix the bug.\n\n${MOYAI_PR_ATTRIBUTION}`)
  assert.equal(
    withMoyaiPrAttribution("The docs say this file was generated with Claude Code at build time."),
    `The docs say this file was generated with Claude Code at build time.\n\n${MOYAI_PR_ATTRIBUTION}`,
  )
})

it("accepts the active environment App installation even with an older stored App", async () => {
  const { github, scoped } = await setup(200, "", { storedApp: true, appFallback: true, readOnly: true, gitRead: true })
  assert.equal((await github.connections.settings())?.app.id, 23)
  assert.equal(await github.gitReadAccess("another-user", input.repository), scoped)
  const wrongApp = await setup(200, "", { storedApp: true, installationAppId: 23, appFallback: true, readOnly: true, gitRead: true })
  await assert.rejects(wrongApp.github.gitReadAccess("another-user", input.repository), /GitHub App is installed/)
})

async function setup(status = 200, validation = "", {
  storedApp = false, installationAppId = installation.app_id, appFallback = false, base = "main", baseStatus = 200, openPR = false, readOnly = false, draft = false, gitRead = false, gitWrite = false, withoutContents = false, pullRequestsReadOnly = false,
} = {}) {
  const token = randomBytes(32).toString("base64url")
  const scoped = randomBytes(32).toString("base64url")
  const actorToken = appFallback ? scoped : token
  const calls: string[] = []
  const store = new MemoryStore()
  const config = {
    MOYAI_AUTH_MODE: "accounts", MOYAI_PUBLIC_URL: origin,
    MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
    GITHUB_ORGANIZATION: "Example",
  }
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  if (storedApp) {
    const legacy = new GitHubAccess(loadConfig(config), fetch, undefined, store)
    await legacy.connections.saveApp({ ...user, role: "admin" }, async () => ({
      app: { id: 23, slug: "previous-app", client_id: "previous-client", client_secret: randomBytes(32).toString("base64url"), pem },
      installations: [{ id: 16, organization: "Example" }],
    }))
  }
  const github = new GitHubAccess(loadConfig({
    ...config,
    GITHUB_USER_APP_CLIENT_ID: "client-id", GITHUB_USER_APP_CLIENT_SECRET: randomBytes(32).toString("base64url"),
    GITHUB_APP_ID: "42", GITHUB_APP_SLUG: "moyai-test", GITHUB_APP_PRIVATE_KEY: pem,
  }), async (resource, init) => {
    switch (new URL(String(resource)).pathname) {
      case "/login/oauth/access_token": return Response.json({ access_token: token })
      case "/user": return Response.json({ login: "member" })
      case "/repos/Example/project":
        calls.push("repository")
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${actorToken}`)
        return status === 200 || status === 422 ? Response.json({
          id: 7, owner: { login: "Example" }, name: "project", description: null,
          default_branch: "main", private: true, archived: false, permissions: { push: true },
        }) : Response.json({}, { status })
      case "/repos/Example/project/installation":
        calls.push("installation")
        return Response.json({ ...installation, app_id: installationAppId,
          ...(withoutContents ? { permissions: { pull_requests: "read" } }
            : pullRequestsReadOnly ? { permissions: { contents: "write", pull_requests: "read" } } : {}),
        })
      case "/app/installations/17/access_tokens":
        calls.push("grant")
        assert.deepEqual(JSON.parse(String(init?.body)),
          { repositories: ["project"], permissions: gitRead ? { contents: "read" } : gitWrite ? { contents: "write" } : readOnly ? { pull_requests: "read" } : { contents: "write", pull_requests: pullRequestsReadOnly ? "read" : "write" } })
        return Response.json({ token: scoped, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 })
      case `/repos/Example/project/branches/${encodeURIComponent(base)}`:
        calls.push("base")
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${actorToken}`)
        assert.equal(init?.method, "GET")
        return Response.json({ name: base }, { status: baseStatus })
      case "/repos/Example/project/pulls":
        if (init?.method === "GET") {
          calls.push("existing")
          const query = new URL(String(resource)).searchParams
          assert.equal(query.get("head"), "Example:feature/docs")
          assert.equal(query.get("base"), status === 422 ? base : null)
          assert.equal(query.get("state"), "open")
          assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${actorToken}`)
          return Response.json(openPR || status === 422 ? [{ number: 19, base: { ref: base }, head: { sha: input.commit } }] : [])
        }
        calls.push("draft")
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${actorToken}`)
        assert.equal(init?.method, "POST")
        assert.deepEqual(JSON.parse(String(init?.body)), {
          title: input.title, body: `${input.body}\n\n${MOYAI_PR_ATTRIBUTION}`, head: input.branch, base, draft,
        })
        return status === 422 ? Response.json({ errors: [{ message: validation }] }, { status }) : Response.json({ number: 19 }, { status: 201 })
      default: throw new Error("Unexpected GitHub path")
    }
  }, undefined, store)
  const url = new URL(await github.connections.authorizeUrl(user, origin))
  await github.completeOAuth("link-code", url.searchParams.get("state")!, user, origin)
  return { github, scoped, actorToken, calls, store }
}

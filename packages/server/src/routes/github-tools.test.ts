import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { z } from "zod"
import { ALWAYS_LOAD_TOOL_META, githubToolActions, matchesGitHubToolErrorClass, RunnerGitPushConflictReason, RunSchema, SessionSchema, TOOL_ERROR_CLASS_PREFIX, type GitHubToolAction } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { CredentialBroker } from "../credentials/broker.js"
import { MemoryStore } from "../db/store.js"
import { GitHubAccess, GitHubAccessError, GitHubApiError, GitHubToolGuidanceError } from "../github.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { registerCredentialRoutes } from "./credentials.js"
import { registerDelegation } from "./delegation.js"
import { githubToolFailure } from "./github-tools.js"

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

type GraphqlBody = { query?: string; variables?: Record<string, unknown> }

async function createLiveFixture(
  respond?: (path: string, body: GraphqlBody, init?: RequestInit) => Response | undefined | Promise<Response>,
  download?: typeof fetch,
) {
  const secret = randomBytes(32).toString("base64url")
  const config = {
    ...loadConfig({ MOYAI_SESSION_SECRET: secret }),
    githubAppId: "42",
    githubAppSlug: "moyai-test",
    githubAppPrivateKey: privateKey,
    githubOrganization: "Example",
    githubUserAppClientId: "client-id",
    githubUserAppClientSecret: randomBytes(32).toString("base64url"),
  }
  const store = new MemoryStore()
  const requests: Array<{ method: string; path: string; body?: unknown }> = []
  const scopes = new Map<string, { repositories?: string[]; permissions?: Record<string, string> }>()
  const installToken = randomBytes(24).toString("base64url")
  const github = new GitHubAccess(config, async (input, init) => {
    const url = new URL(String(input))
    if (download && url.hostname !== "api.github.com") return download(input, init)
    const method = init?.method ?? "GET"
    const rawBody = typeof init?.body === "string" ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString("utf8") : undefined
    let parsedBody: unknown
    try { parsedBody = rawBody ? JSON.parse(rawBody) : undefined } catch { parsedBody = rawBody }
    requests.push({ method, path: url.pathname + url.search, body: parsedBody })

    if (url.pathname === "/app") return json({ slug: "moyai-test" })
    if (url.pathname === "/app/installations") {
      return json([{
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: {
          contents: "write", pull_requests: "write", issues: "write", discussions: "write", checks: "read",
          actions: "write", statuses: "read", deployments: "read", administration: "read", metadata: "read",
        },
      }])
    }
    if (url.pathname.toLowerCase() === "/repos/example/repo-1/installation" || url.pathname === "/orgs/Example/installation") {
      const override = respond?.(url.pathname, {}, init)
      if (override) return override
      return json({
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: {
          contents: "write", pull_requests: "write", issues: "write", discussions: "write", checks: "read",
          actions: "write", statuses: "read", deployments: "read", administration: "read", metadata: "read",
        },
      })
    }
    if (url.pathname === "/app/installations/17/access_tokens") {
      const issued = `${installToken}-${scopes.size}`
      scopes.set(`Bearer ${issued}`, parsedBody ?? {})
      return json({ token: issued, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
    }
    if (url.pathname.startsWith("/repos/") || url.pathname === "/graphql") {
      const scope = scopes.get(new Headers(init?.headers).get("authorization") ?? "")
      assert.deepEqual(scope?.repositories, ["repo-1"])
      const permissions = scope?.permissions ?? {}
      const body = (parsedBody ?? {}) as GraphqlBody
      const write = url.pathname === "/graphql" ? body.query?.trim().startsWith("mutation") : method !== "GET"
      if (write) {
        const permission = body.query?.includes("addDiscussionComment") ? "discussions"
          : url.pathname.includes("/actions/") ? "actions"
          : url.pathname.includes("/issues") || url.pathname.includes("/labels") ? "issues"
          : url.pathname.includes("/releases") || url.pathname.endsWith("/merge") ? "contents"
          : "pull_requests"
        const autoMerge = url.pathname === "/graphql" && body.query?.includes("enablePullRequestAutoMerge")
        assert.deepEqual(permissions, autoMerge ? { contents: "write", pull_requests: "write" } : { [permission]: "write" })
      } else {
        assert.ok(Object.keys(permissions).length > 0 && Object.values(permissions).every(level => level === "read"))
      }
      const override = respond?.(url.pathname, body, init)
      if (override) return override
    }
    if (url.pathname === "/installation/repositories") {
      return json({
        total_count: 2,
        repositories: [{
          id: 1, name: "repo-1", owner: { login: "Example" }, description: "Main repo",
          default_branch: "main", private: true, archived: false,
        }, {
          id: 2, name: "other", owner: { login: "Example" }, description: "Outside this run",
          default_branch: "main", private: true, archived: false,
        }],
      })
    }
    if (url.pathname === "/repos/Example/repo-1") {
      return json({
        id: 1, name: "repo-1", full_name: "Example/repo-1", owner: { login: "Example" },
        description: "Main repo", default_branch: "main", private: true, archived: false,
        fork: false, html_url: "https://github.com/Example/repo-1", open_issues_count: 2,
        topics: ["ts"], allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, allow_auto_merge: true,
        permissions: { push: true },
      })
    }
    if (url.pathname === "/repos/Example/repo-1/branches/main/protection") {
      return json({ required_status_checks: { strict: true, contexts: ["ci"] } })
    }
    if (url.pathname === "/repos/Example/repo-1/contents/.github/pull_request_template.md") {
      return json({ path: ".github/pull_request_template.md", encoding: "base64", content: Buffer.from("## Summary\n").toString("base64") })
    }
    if (url.pathname === "/repos/Example/repo-1/pulls" && method === "GET") {
      return json([{
        number: 10, title: "Add parity", state: "open", draft: false, user: { login: "alice" },
        head: { ref: "feat/parity", sha: "a".repeat(40) }, base: { ref: "main", sha: "b".repeat(40) },
        labels: [{ name: "enhancement" }], html_url: "https://github.com/Example/repo-1/pull/10", updated_at: "2026-01-01T00:00:00Z",
      }])
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10" && method === "GET") {
      return json({
        number: 10, node_id: "PR_kwDO10", title: "Add parity", body: "desc", state: "open", draft: false,
        merged: false, mergeable: true, mergeable_state: "clean", user: { login: "alice" },
        head: { ref: "feat/parity", sha: "a".repeat(40) }, base: { ref: "main", sha: "b".repeat(40) },
        labels: [{ name: "enhancement" }], assignees: [{ login: "alice" }], requested_reviewers: [{ login: "bob" }],
        additions: 10, deletions: 2, changed_files: 1, html_url: "https://github.com/Example/repo-1/pull/10",
      })
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10" && method === "PATCH") {
      const b = (parsedBody ?? {}) as Record<string, unknown>
      return json({
        number: 10, title: b.title ?? "Add parity", state: b.state ?? "open",
        base: { ref: b.base ?? "main" }, html_url: "https://github.com/Example/repo-1/pull/10",
      })
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10/merge" && method === "PUT") {
      return json({ merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" })
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10/reviews") {
      if (method === "POST") return json({ id: 501, state: "COMMENTED", html_url: "https://github.com/Example/repo-1/pull/10#pullrequestreview-501" }, 201)
      return json([{ id: 501, user: { login: "bob" }, state: "APPROVED", body: "LGTM", submitted_at: "2026-01-01T00:00:00Z" }])
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10/comments" || url.pathname === "/repos/Example/repo-1/pulls/10/comments/701/replies") {
      if (method === "POST") return json({ id: 702, html_url: "https://github.com/Example/repo-1/pull/10#discussion_r702" }, 201)
      return json([{ id: 701, body: "nit", path: "a.ts", line: 1 }])
    }
    if (url.pathname === "/repos/Example/repo-1/pulls/10/requested_reviewers" && method === "POST") {
      return json({ requested_reviewers: [{ login: "bob" }], requested_teams: [] })
    }
    if (url.pathname === "/repos/Example/repo-1/issues/10/comments" || url.pathname === "/repos/Example/repo-1/issues/5/comments") {
      if (method === "POST") return json({ id: 801, html_url: "https://github.com/Example/repo-1/issues/10#issuecomment-801" }, 201)
      return json([{ id: 801, user: { login: "alice" }, body: "hi", created_at: "2026-01-01T00:00:00Z" }])
    }
    if (url.pathname === "/repos/Example/repo-1/issues/comments/801") {
      if (method === "PATCH") return json({ id: 801, html_url: "https://github.com/Example/repo-1/issues/10#issuecomment-801" })
      if (method === "DELETE") return new Response(null, { status: 204 })
    }
    if (url.pathname === "/repos/Example/repo-1/issues/10/labels") {
      return json([{ name: "bug" }])
    }
    if (url.pathname === "/repos/Example/repo-1/issues/10/labels/bug" && method === "DELETE") {
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/repos/Example/repo-1/issues/10/assignees") {
      return json({ assignees: method === "DELETE" ? [] : [{ login: "alice" }] })
    }
    if (url.pathname.endsWith("/check-runs")) {
      return json({ check_runs: [{ id: 901, name: "ci", status: "completed", conclusion: "success", html_url: "https://github.com/Example/repo-1/runs/901" }] })
    }
    if (url.pathname.endsWith("/status")) {
      return json({ state: "success", statuses: [] })
    }
    if (url.pathname === "/repos/Example/repo-1/actions/jobs/901/logs") {
      return new Response("line 1\nline 2\nPASS\n", { status: 200, headers: { "content-type": "text/plain" } })
    }
    if (url.pathname === "/repos/Example/repo-1/actions/runs") {
      return json({ workflow_runs: [{ id: 301, name: "CI", status: "completed", conclusion: "success", head_branch: "main", head_sha: "a".repeat(40), html_url: "https://github.com/Example/repo-1/actions/runs/301" }] })
    }
    if (url.pathname === "/repos/Example/repo-1/actions/runs/301/rerun" && method === "POST") {
      return new Response(null, { status: 201 })
    }
    if (url.pathname === "/repos/Example/repo-1/issues" && method === "GET") {
      return json([{ number: 5, title: "Bug report", state: "open", user: { login: "alice" }, labels: [], assignees: [], html_url: "https://github.com/Example/repo-1/issues/5" }])
    }
    if (url.pathname === "/repos/Example/repo-1/issues" && method === "POST") {
      return json({ number: 6, title: "New issue", state: "open", html_url: "https://github.com/Example/repo-1/issues/6" }, 201)
    }
    if (url.pathname === "/repos/Example/repo-1/issues/5") {
      return json({ number: 5, title: "Bug report", body: "details", state: method === "PATCH" ? "closed" : "open", user: { login: "alice" }, labels: [], assignees: [], html_url: "https://github.com/Example/repo-1/issues/5" })
    }
    if (url.pathname === "/repos/Example/repo-1/labels") {
      if (method === "POST") return json({ name: "priority", color: "ff0000", description: "High priority" }, 201)
      return json([{ name: "bug", color: "d73a4a", description: "Something isn't working" }])
    }
    if (url.pathname === "/repos/Example/repo-1/releases") {
      if (method === "POST") return json({ id: 401, tag_name: "v1.0.0", draft: false, html_url: "https://github.com/Example/repo-1/releases/tag/v1.0.0" }, 201)
      return json([{ id: 400, tag_name: "v0.9.0", name: "v0.9.0", draft: false, prerelease: false, html_url: "https://github.com/Example/repo-1/releases/tag/v0.9.0" }])
    }
    if (url.pathname === "/graphql" && method === "POST") {
      const q = String((parsedBody as { query?: string })?.query ?? "")
      if (q.includes("markPullRequestReadyForReview")) return json({ data: { markPullRequestReadyForReview: { pullRequest: { number: 10, isDraft: false, url: "https://github.com/Example/repo-1/pull/10" } } } })
      if (q.includes("convertPullRequestToDraft")) return json({ data: { convertPullRequestToDraft: { pullRequest: { number: 10, isDraft: true, url: "https://github.com/Example/repo-1/pull/10" } } } })
      if (q.includes("resolveReviewThread")) return json({ data: { resolveReviewThread: { thread: { id: (parsedBody as GraphqlBody).variables?.id, isResolved: true } } } })
      if (q.includes("enablePullRequestAutoMerge")) return json({ data: { enablePullRequestAutoMerge: { pullRequest: { number: 10, autoMergeRequest: { mergeMethod: "SQUASH" } } } } })
      return json({ data: { repository: { pullRequest: { reviewThreads: {
        nodes: [{ id: "PRRT_1", isResolved: false, path: "a.ts", line: 1, comments: { nodes: [] } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } })
    }
    return json({ message: `Unmocked path: ${method} ${url.pathname}` }, 404)
  }, Date.now, store)

  const broker = new CredentialBroker(config, store, github, {} as never)
  const app = Fastify()
  registerCredentialRoutes(app, config, broker)
  registerDelegation(app, config, store, {} as never, github)

  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "sess-gh", userId: "alice", title: "GH Parity", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox-1", writerEpoch: 1, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, id: "run-gh", sessionId: session.id, operationKey: "op-gh",
    initiatorUserId: "alice", initiatorSource: "web", startedAt: now, prompt: "github parity",
  }))
  const { token: mcpToken } = internalMcpAccess(config, "delegation", {
    runId: run.id, sessionId: session.id, userId: "alice", sandboxId: "sandbox-1",
    writerEpoch: 1, repositories: ["Example/repo-1"],
  })
  return { app, broker, store, github, session, run, mcpToken, requests, installToken }
}

async function callMcpTool(app: ReturnType<typeof Fastify>, runId: string, token: string, name: string, args: Record<string, unknown>, expectedError?: RegExp) {
  const res = await app.inject({
    method: "POST",
    url: `/api/internal/delegation/${runId}`,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  })
  assert.equal(res.statusCode, 200, `MCP HTTP error for ${name}: ${res.body}`)
  const body = res.body.startsWith("event:")
    ? JSON.parse(res.body.split("\n").find((l: string) => l.startsWith("data:"))!.slice(5))
    : res.json()
  assert.ok(!body.error, `JSON-RPC error for ${name}: ${JSON.stringify(body.error)}`)
  if (expectedError) {
    assert.equal(body.result?.isError, true, `Expected tool failure for ${name}`)
    assert.match(body.result.content[0].text, expectedError)
    return
  }
  assert.ok(!body.result?.isError, `Tool error for ${name}: ${JSON.stringify(body.result)}`)
  return JSON.parse(body.result.content[0].text)
}

describe("GitHub parity MCP toolset, API relay, and login registration", () => {
  it("returns permission guidance and skips GitHub on subsequent commit and PR checks in the same run", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/check-runs")) return
      const response = json({ message: "Resource not accessible by integration" }, 403)
      response.headers.set("x-accepted-github-permissions", "checks=read")
      return response
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const expectDenial = async (name: string, args: Record<string, unknown>, cached: boolean) => {
      const result = await callMcpTool(app, run.id, mcpToken, name, { repository, ...args })
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.installationId, 17)
      assert.equal(result.cached, cached)
      assert.match(result.message, /Checks: read.*Do not retry/)
    }
    await expectDenial("github_commit_checks", { ref: "main" }, false)
    const requestCount = requests.length
    await expectDenial("github_commit_checks", { ref: "next" }, true)
    await expectDenial("github_pr_checks", { prNumber: 10 }, true)
    assert.equal(requests.length, requestCount)
  })

  it("executes all 35 github_* MCP tools end-to-end with GitHub App fallback (no user OAuth)", async () => {
    const { app, run, mcpToken } = await createLiveFixture()
    try {
      const repo = "Example/repo-1"
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_list_repos", { query: "repo-1" })).total, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_repo_info", { repository: repo })).defaultBranch, "main")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_branch_protection", { repository: repo, branch: "main" })).protected, true)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_fetch_pr_template", { repository: repo })).found, true)

      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_list_prs", { repository: repo })).length, 1)
      const viewPr = await callMcpTool(app, run.id, mcpToken, "github_view_pr", { repository: repo, prNumber: 10 })
      assert.equal(viewPr.number, 10)
      assert.equal(viewPr.reviewThreads[0].id, "PRRT_1")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_pr_events", { repository: repo, prNumber: 10, kind: "review_comments" })).length, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_update_pr", { repository: repo, prNumber: 10, title: "Updated" })).title, "Updated")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_mark_pr_ready", { repository: repo, prNumber: 10 })).isDraft, false)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_convert_pr_to_draft", { repository: repo, prNumber: 10 })).isDraft, true)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_close_pr", { repository: repo, prNumber: 10 })).state, "closed")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_reopen_pr", { repository: repo, prNumber: 10 })).state, "open")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_merge_pr", { repository: repo, prNumber: 10, mergeMethod: "squash" })).merged, true)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_merge_pr", { repository: repo, prNumber: 10, autoMerge: true })).autoMergeRequest.mergeMethod, "SQUASH")

      assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_add_labels", { repository: repo, number: 10, labels: ["bug"] })).labels, ["bug"])
      assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_remove_labels", { repository: repo, number: 10, labels: ["bug"] })).removed, ["bug"])
      assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_request_reviewers", { repository: repo, prNumber: 10, reviewers: ["bob"] })).requestedReviewers, ["bob"])
      assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_add_assignees", { repository: repo, number: 10, assignees: ["alice"] })).assignees, ["alice"])
      assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_remove_assignees", { repository: repo, number: 10, assignees: ["alice"] })).assignees, [])
      const commented = await callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { repository: repo, prNumber: 10, body: "Done", resolveThreadId: "PRRT_1" })
      assert.equal(commented.comment.id, 801)
      assert.equal(commented.resolvedThread.isResolved, true)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_edit_comment", { repository: repo, commentId: 801, body: "Edited" })).id, 801)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_delete_comment", { repository: repo, commentId: 801 })).deleted, true)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_submit_pr_review", { repository: repo, prNumber: 10, event: "COMMENT", body: "Looks good" })).id, 501)

      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository: repo, prNumber: 10 })).pending, false)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_commit_checks", { repository: repo, ref: "a".repeat(40) })).combinedStatus, "success")
      assert.match((await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", { repository: repo, jobId: 901 })).logs, /PASS/)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: repo, action: "list" })).length, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: repo, action: "rerun", runId: 301 })).ok, true)

      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_list_issues", { repository: repo })).length, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_view_issue", { repository: repo, issueNumber: 5 })).number, 5)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_create_issue", { repository: repo, title: "New issue" })).number, 6)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_update_issue", { repository: repo, issueNumber: 5, state: "closed" })).state, "closed")
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_comment_on_issue", { repository: repo, issueNumber: 5, body: "Tracking" })).id, 801)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_list_labels", { repository: repo })).length, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_create_label", { repository: repo, name: "priority", color: "ff0000" })).name, "priority")

      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_list_releases", { repository: repo })).length, 1)
      assert.equal((await callMcpTool(app, run.id, mcpToken, "github_create_release", { repository: repo, tagName: "v1.0.0" })).tagName, "v1.0.0")
    } finally {
      await app.close()
    }
  })

  // Serves a discussion the way GitHub does: comments and their replies page separately.
  const discussionThread = (repliesTo: Record<number, number[]>) => (path: string, { query = "", variables = {} }: GraphqlBody) => {
    if (path !== "/graphql") return
    const entry = (id: number) => ({
      id: `DC_${id}`, databaseId: id, body: `comment ${id}`, createdAt: "2026-01-01T00:00:00Z", author: { login: "bob" },
      url: `https://github.com/Example/repo-1/discussions/7#discussioncomment-${id}`,
    })
    const page = <T>(items: T[], size: string | undefined, after: unknown) => {
      const start = Number(after ?? 0)
      const end = start + Number(size)
      return { nodes: items.slice(start, end), pageInfo: { hasNextPage: end < items.length, endCursor: String(end) } }
    }
    const replySize = /replies\(first:(\d+)/.exec(query)?.[1]
    const replies = (id: number, after?: unknown) => page((repliesTo[id] ?? []).map(entry), replySize, after)
    if (query.includes("addDiscussionComment")) {
      return json({ data: { addDiscussionComment: { comment: { databaseId: 900, url: "https://github.com/Example/repo-1/discussions/7#discussioncomment-900" } } } })
    }
    if (query.includes("node(id:")) return json({ data: { node: { replies: replies(Number(String(variables.id).slice(3)), variables.after) } } })
    if (variables.number !== 7) return json({ data: { repository: { discussion: null } } })
    const comments = Object.keys(repliesTo).map(id => ({ ...entry(Number(id)), isAnswer: false, replies: replies(Number(id)) }))
    return json({ data: { repository: { discussion: {
      id: "D_7", number: 7, title: "Artifacts", body: "Feedback", url: "https://github.com/Example/repo-1/discussions/7",
      closed: false, locked: false, author: { login: "alice" }, category: { name: "General" },
      comments: page(comments, /comments\(first:(\d+)/.exec(query)?.[1], variables.after),
    } } } })
  }
  const longThread = () => discussionThread({
    ...Object.fromEntries(Array.from({ length: 60 }, (_, index) => [index + 1, []])),
    55: Array.from({ length: 250 }, (_, index) => 1000 + index),
  })

  it("searches only the granted repository's discussions", async t => {
    const found = (nameWithOwner: string, number: number) => ({
      number, title: "Artifacts", url: `https://github.com/${nameWithOwner}/discussions/${number}`, closed: false, isAnswered: null,
      updatedAt: "2026-01-01T00:00:00Z", author: { login: "alice" }, category: { name: "General" },
      comments: { totalCount: 4 }, repository: { nameWithOwner },
    })
    const { app, run, mcpToken, requests } = await createLiveFixture(path => path === "/graphql"
      ? json({ data: { search: { nodes: [found("Example/repo-1", 7), found("Example/other", 8)], pageInfo: { hasNextPage: false, endCursor: null } } } })
      : undefined)
    t.after(() => app.close())
    const search = (args: Record<string, unknown>, error?: RegExp) => callMcpTool(app, run.id, mcpToken, "github_list_discussions",
      { repository: "Example/repo-1", ...args }, error)
    const result = await search({ query: "artifact links" })
    assert.deepEqual(result.discussions.map((d: { number: number; commentCount: number }) => [d.number, d.commentCount]), [[7, 4]])
    const sent = requests.filter(request => request.path === "/graphql")
    assert.match(String((sent[0]?.body as GraphqlBody).variables?.search), /^repo:Example\/repo-1 .*artifact links$/)

    for (const query of ["artifact repo:Example/other", "ORG:Example", "-user:alice"]) await search({ query }, /Search one repository at a time/)
    await search({ repository: "Example/other" }, /repo_outside_grant/)
    assert.equal(requests.filter(request => request.path === "/graphql").length, 1)
  })

  it("reads every comment and reply of a long discussion", async t => {
    const { app, run, mcpToken } = await createLiveFixture(longThread())
    t.after(() => app.close())
    const seen: number[] = []
    let commentsAfter: string | undefined
    do {
      const page = await callMcpTool(app, run.id, mcpToken, "github_view_discussion",
        { repository: "Example/repo-1", discussionNumber: 7, ...(commentsAfter && { commentsAfter }) })
      for (const comment of page.comments as Array<{ id: number; replies: Array<{ id: number }> }>) {
        seen.push(comment.id, ...comment.replies.map(reply => reply.id))
      }
      commentsAfter = page.commentsPageInfo.hasNextPage ? page.commentsPageInfo.endCursor : undefined
    } while (commentsAfter)
    assert.equal(seen.length, 310)
    assert.equal(new Set(seen).size, 310)
  })

  it("posts discussion comments and replies only to targets found under the granted repository", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(longThread())
    t.after(() => app.close())
    const posted = () => requests.flatMap(request => {
      const body = request.body as GraphqlBody | undefined
      return body?.query?.includes("addDiscussionComment") ? [body.variables] : []
    })
    const comment = (args: Record<string, unknown>, error?: RegExp) => callMcpTool(app, run.id, mcpToken, "github_comment_on_discussion",
      { repository: "Example/repo-1", discussionNumber: 7, body: "Fixed", ...args }, error)

    const replyPagesRead = () => requests.filter(request => (request.body as GraphqlBody | undefined)?.query?.includes("node(id:")).length
    assert.equal((await comment({})).id, 900)
    await comment({ replyTo: 60 })
    assert.equal(replyPagesRead(), 0)
    await comment({ replyTo: 1249 })
    assert.deepEqual(posted(), [
      { discussionId: "D_7", body: "Fixed" },
      { discussionId: "D_7", replyToId: "DC_60", body: "Fixed" },
      { discussionId: "D_7", replyToId: "DC_55", body: "Fixed" },
    ])

    await comment({ replyTo: 999 }, /no comment with that ID/)
    await comment({ discussionNumber: 8 }, /could not find this discussion/)
    assert.equal(posted().length, 3)
  })

  it("names the missing Discussions permission when GitHub refuses a search, read or comment", async t => {
    const refused = json({ data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] })
    let readable = true
    const { app, run, mcpToken } = await createLiveFixture((path, body) => {
      if (path !== "/graphql") return
      return readable && !/addDiscussionComment|search\(/.test(body.query ?? "") ? discussionThread({ 1: [] })(path, body) : refused.clone()
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const comment = { repository, discussionNumber: 7, body: "Fixed" }
    await callMcpTool(app, run.id, mcpToken, "github_list_discussions", { repository }, /GitHub requires Discussions: read/)
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_discussion", comment, /GitHub requires Discussions: write/)
    readable = false
    await callMcpTool(app, run.id, mcpToken, "github_view_discussion", { repository, discussionNumber: 7 }, /GitHub requires Discussions: read/)
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_discussion", comment, /GitHub requires Discussions: read/)
  })

  it("lists the moyai tools for Claude Code to load with their schemas up front", async t => {
    const { app, run, mcpToken } = await createLiveFixture()
    t.after(() => app.close())
    const listed = await app.inject({
      method: "POST", url: `/api/internal/delegation/${run.id}`,
      headers: { authorization: `Bearer ${mcpToken}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    })
    assert.equal(listed.statusCode, 200)
    const tools = listed.json<{ result: { tools: { name: string; _meta?: unknown }[] } }>().result.tools
    const names = tools.map(tool => tool.name)
    for (const name of ["open_pull_request", "github_view_pr", "github_pr_events"]) assert.ok(names.includes(name), name)
    assert.deepEqual(tools.filter(tool => !isDeepStrictEqual(tool._meta, ALWAYS_LOAD_TOOL_META)).map(tool => tool.name), [])
  })

  for (const { name, actions, offered } of [
    { name: "holds Actions: write", actions: "write", offered: true },
    { name: "holds only Actions: read", actions: "read", offered: false },
    { name: "holds no Actions permission", actions: undefined, offered: false },
    { name: "cannot be read", actions: null, offered: true },
  ]) {
    it(`offers workflow rerun and dispatch only where the GitHub App may write Actions (the installation ${name})`, async t => {
      const { app, run, mcpToken, requests } = await createLiveFixture(path => {
        if (path.endsWith("/installation")) {
          if (actions === null && path.startsWith("/orgs/")) return json({ message: "Server Error" }, 500)
          return json({
            id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
            permissions: { contents: "write", pull_requests: "write", metadata: "read", ...(actions && { actions }) },
          })
        }
        if (path.endsWith("/actions/runs")) return json({ workflow_runs: [{ id: 301, name: "CI" }] })
        if (path.endsWith("/actions/runs/301/rerun")) return new Response(null, { status: 201 })
      })
      t.after(() => app.close())
      const list = () => app.inject({
        method: "POST", url: `/api/internal/delegation/${run.id}`,
        headers: { authorization: `Bearer ${mcpToken}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      })
      // Listing tools never waits on GitHub. A server with no installation record yet starts reading one
      // and answers at once; the listings after it use the record.
      await list()
      await new Promise(resolve => setTimeout(resolve, 50))
      const listed = await list()
      type Tool = { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }
      const tool = listed.json<{ result: { tools: Tool[] } }>().result.tools.find(item => item.name === "github_workflow_runs")!
      assert.deepEqual(tool.inputSchema.properties.action!.enum, offered ? ["list", "rerun", "rerun_failed", "dispatch"] : ["list"])
      assert.equal("runId" in tool.inputSchema.properties, offered)
      assert.equal("workflowId" in tool.inputSchema.properties, offered)
      assert.equal(/not available in this workspace/.test(tool.description), !offered)
      assert.doesNotMatch(tool.description, /grant|organization owner/i)
      // The permission is read once per server and reused by later requests.
      const lookups = () => requests.filter(request => request.path === "/orgs/Example/installation").length
      const before = lookups()

      const repository = "Example/repo-1"
      // Listing needs only Actions: read on GitHub's side and is offered either way.
      if (actions !== undefined) assert.equal((await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository }))[0].id, 301)
      const writes = () => requests.filter(request => request.method === "POST" && request.path.includes("/actions/")).length
      for (const args of [{ action: "rerun", runId: 301 }, { action: "rerun_failed", runId: 301 }, { action: "dispatch", workflowId: "ci.yml", ref: "main" }]) {
        if (offered) continue
        // A call sent anyway is refused as an unknown action and never reaches GitHub.
        await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository, ...args }, /Invalid arguments for tool github_workflow_runs/)
      }
      if (offered && actions) assert.equal((await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository, action: "rerun", runId: 301 })).ok, true)
      assert.equal(writes(), offered && actions ? 1 : 0)
      if (actions !== null) assert.equal(lookups(), before)
    })
  }

  it("forwards percent signs in labels and slash-separated branch names without rewriting the path", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (path.endsWith("/labels/100%25%20coverage")) return new Response(null, { status: 204 })
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const labels = ["100% coverage"]
    const removed = await callMcpTool(app, run.id, mcpToken, "github_remove_labels", { repository, number: 10, labels })
    assert.deepEqual(removed.removed, labels)
    await callMcpTool(app, run.id, mcpToken, "github_commit_checks", { repository, ref: "feature/100%" })
    assert.ok(requests.some(r => r.method === "DELETE" && r.path.endsWith("/labels/100%25%20coverage")))
    assert.ok(requests.some(r => r.path.includes("/commits/feature%2F100%25/check-runs")))
  })

  it("limits repository listings and MCP writes to the run's GitHub grant", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture()
    t.after(() => app.close())
    const catalog = await callMcpTool(app, run.id, mcpToken, "github_list_repos", {})
    assert.equal(catalog.total, 1)
    assert.equal(catalog.repositories[0].fullName, "Example/repo-1")
    const branchChecks = await callMcpTool(app, run.id, mcpToken, "github_commit_checks",
      { repository: "Example/repo-1", ref: "feature/example" })
    assert.equal(branchChecks.pending, false)
    const before = requests.length
    await callMcpTool(app, run.id, mcpToken, "github_close_pr",
      { repository: "Example/other", prNumber: 10 }, /outside the run's GitHub grant/)
    assert.equal(requests.length, before)
  })

  it("classifies workflow run, merge and close failures without changing successful tool results", async t => {
    let override: Response | undefined
    const { app, run, mcpToken, requests } = await createLiveFixture(path =>
      /\/actions\/runs$|\/pulls\/10(?:\/merge)?$|^\/graphql$/.test(path) ? override : undefined)
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const pull = { repository, prNumber: 10 }
    const call = (action: string, args: Record<string, unknown>, error?: string, guidance = "") =>
      callMcpTool(app, run.id, mcpToken, "github_" + action, args,
        error && new RegExp("^Moyai tool error: github\\." + action + "_" + error + "\n" + guidance) || undefined)

    override = json({ workflow_runs: [] })
    assert.deepEqual(await call("workflow_runs", { repository }), [])
    for (const [action, status, reason] of [
      ["workflow_runs", 403, "access_denied"], ["workflow_runs", 429, "rate_limited"],
      ["workflow_runs", 502, "unavailable"], ["merge_pr", 405, "not_mergeable"],
      ["merge_pr", 409, "conflict"], ["close_pr", 404, "not_found"], ["close_pr", 422, "validation_failed"],
    ] as const) {
      override = json({ message: "Private upstream detail" }, status)
      await call(action, action === "workflow_runs" ? { repository } : pull, `http_${status}_${reason}`)
    }
    override = new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } })
    await call("workflow_runs", { repository }, "http_403_rate_limited")
    override = json({ message: "You have exceeded a secondary rate limit." }, 403)
    await call("workflow_runs", { repository }, "http_403_rate_limited")
    const before = requests.length
    await call("workflow_runs", { repository, action: "rerun" }, "invalid_arguments", ".*runId is required to rerun a workflow")
    await call("workflow_runs", { repository, action: "dispatch" }, "invalid_arguments", ".*workflowId and ref are required to dispatch a workflow")
    await call("close_pr", { ...pull, repository: "Example/other" }, "repo_outside_grant")
    assert.equal(requests.length, before)
  })

  it("classifies GraphQL errors for auto-merge even when the HTTP status is 200", async t => {
    let type = ""
    const { app, run, mcpToken } = await createLiveFixture(path => path === "/graphql"
      ? json({ errors: [{ type, message: "Private upstream detail" }] }) : undefined)
    t.after(() => app.close())
    for (const [error, reason] of [
      ["FORBIDDEN", "access_denied"], ["NOT_FOUND", "not_found"], ["RATE_LIMITED", "rate_limited"],
      ["UNPROCESSABLE", "validation_failed"],
    ]) {
      type = error!
      await callMcpTool(app, run.id, mcpToken, "github_merge_pr",
        { repository: "Example/repo-1", prNumber: 10, autoMerge: true },
        new RegExp("^Moyai tool error: github\\.merge_pr_http_200_" + reason + "\n"))
    }
  })

  it("passes GitHub's wait and write block on to the agent for GraphQL calls too", async t => {
    let respond = () => json({})
    const { app, run, mcpToken } = await createLiveFixture(path => path === "/graphql" ? respond() : undefined)
    t.after(() => app.close())
    const merge = (status: number, hint: string) => callMcpTool(app, run.id, mcpToken, "github_merge_pr",
      { repository: "Example/repo-1", prNumber: 10, autoMerge: true },
      new RegExp(`^Moyai tool error: github\\.merge_pr_http_${status}_rate_limited\\nGitHub HTTP ${status}: rate_limited\\. ${hint.replaceAll(".", "\\.")}$`))
    respond = () => {
      const response = json({ message: "You have been temporarily blocked from content creation." }, 403)
      response.headers.set("retry-after", "60")
      return response
    }
    await merge(403, "GitHub is temporarily blocking new comments, reviews, issues and pull requests from this account. Reads still work. " +
      "Wait 60 seconds before retrying: each attempt during the block extends it. Then combine what is left into fewer writes.")
    respond = () => {
      const response = json({ errors: [{ type: "RATE_LIMITED", message: "Private upstream detail" }] })
      response.headers.set("retry-after", "30")
      return response
    }
    await merge(200, "GitHub rate limit reached. Wait 30 seconds before retrying.")
    respond = () => json({ errors: [{ type: "RATE_LIMITED", message: "Private upstream detail" }] })
    await merge(200, "GitHub rate limit reached. Wait before retrying.")
  })

  it("tells the agent what to do when GitHub refuses to enable auto-merge", async t => {
    let message = ""
    const { app, run, mcpToken } = await createLiveFixture(path => path === "/graphql"
      ? json({ errors: [{ type: "UNPROCESSABLE", message }] }) : undefined)
    t.after(() => app.close())
    // The class stays the same, the hint names the next step, and GitHub's own text never reaches the agent.
    const expectHint = (hint: string) => callMcpTool(app, run.id, mcpToken, "github_merge_pr",
      { repository: "Example/repo-1", prNumber: 10, autoMerge: true },
      new RegExp("^(?![\\s\\S]*(?:Pull request Pull request|Protected branch rules|Private upstream))"
        + "Moyai tool error: github\\.merge_pr_http_200_validation_failed\n[\\s\\S]*" + hint))
    for (const [upstream, hint] of [
      ["Pull request Pull request is in clean status", "call merge_pr without autoMerge to merge it now"],
      ["Pull request Pull request is in unstable status", "call merge_pr without autoMerge to merge it now"],
      ["Pull request Auto merge is not allowed for this repository", "Auto-merge is turned off for this repository\\. Ask a repository admin to allow it\\. If the base branch does not use a merge queue"],
      ["Pull request Protected branch rules not configured for this branch", "The base branch has no required checks or reviews"],
    ] as const) {
      message = upstream
      await expectHint(hint)
    }
    message = "Private upstream detail"
    await expectHint("Check the arguments against the GitHub API requirements")
  })

  it("tells the agent why GitHub refused a direct merge without a lookup when the refusal is explicit", async t => {
    const exporter = new InMemorySpanExporter()
    const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    t.after(() => tracer.shutdown())
    let span = tracer.getTracer("test").startSpan("tool")
    t.mock.method(trace, "getActiveSpan", () => span)
    let refusal: unknown
    const { app, run, mcpToken, requests } = await createLiveFixture(path => path.endsWith("/pulls/10/merge")
      ? json(refusal, 405) : undefined)
    t.after(() => app.close())
    for (const [upstream, blocker, hint] of [
      ["Pull Request is a draft", "draft", "Mark the pull request ready for review"],
      ["Pull Request has merge conflicts", "conflicts", "Resolve the merge conflicts"],
      ['Required status check "Private upstream detail" is expected', "required_checks", "Wait for required checks"],
      ['Required status check "draft" is expected', "required_checks", "Wait for required checks"],
      ["At least 1 approving review is required", "required_reviews", "Get the required approvals"],
      ["Changes must be made through the merge queue", "merge_queue", "Add the pull request to the merge queue"],
      ["Base branch policy prohibits the merge", "branch_policy", "Check the base branch rules"],
      ["Head branch is not up to date with the base branch", "behind_base", "Update the pull request branch"],
    ] as const) {
      refusal = blocker === "required_checks"
        ? { message: "Pull Request is not mergeable: Private upstream detail", errors: [{ message: upstream }] }
        : { message: `${upstream}: Private upstream detail` }
      span = tracer.getTracer("test").startSpan("tool")
      const start = requests.length
      await callMcpTool(app, run.id, mcpToken, "github_merge_pr",
        { repository: "Example/repo-1", prNumber: 10 },
        new RegExp("^(?![\\s\\S]*Private upstream detail)Moyai tool error: github\\.merge_pr_http_405_not_mergeable\n"
          + `GitHub HTTP 405: not_mergeable\\. Merge blocker: ${blocker}\\. ${hint}`))
      assert.deepEqual(requests.slice(start).filter(r => r.path.includes("/pulls/10") || r.path === "/graphql")
        .map(r => [r.method, r.path]), [["PUT", "/repos/Example/repo-1/pulls/10/merge"]])
      span.end()
      assert.deepEqual(exporter.getFinishedSpans().at(-1)?.attributes, { "moyai.github.merge_blocker": blocker })
    }
  })

  it("does not look up merge state for an unrecognized specific refusal", async t => {
    const reason = "Squash merges are not allowed on this repository."
    let refusal: unknown
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (path.endsWith("/pulls/10/merge")) return json(refusal, 405)
      if (path === "/graphql") return json({ data: { repository: { pullRequest: { state: "OPEN", isDraft: true } } } })
    })
    t.after(() => app.close())
    for (const body of [
      { message: reason },
      { message: "Pull Request is not mergeable", errors: [{ message: reason }] },
    ]) {
      refusal = body
      const start = requests.length
      await callMcpTool(app, run.id, mcpToken, "github_merge_pr",
        { repository: "Example/repo-1", prNumber: 10 },
        /^Moyai tool error: github\.merge_pr_http_405_not_mergeable\nGitHub HTTP 405: not_mergeable\. The pull request cannot be merged\. Resolve conflicts or failing merge requirements first\.$/)
      assert.deepEqual(requests.slice(start).filter(r => r.path.includes("/pulls/10") || r.path === "/graphql")
        .map(r => [r.method, r.path]), [["PUT", "/repos/Example/repo-1/pulls/10/merge"]])
    }
  })

  it("looks up a direct merge blocker once after a generic refusal and keeps the 405 if inconclusive", async t => {
    const exporter = new InMemorySpanExporter()
    const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    t.after(() => tracer.shutdown())
    let span = tracer.getTracer("test").startSpan("tool")
    t.mock.method(trace, "getActiveSpan", () => span)
    let lookup: Record<string, unknown> | null = null
    let lookupErrors: Array<{ message: string }> | undefined
    let refusalMessage = ""
    const { app, run, mcpToken, requests } = await createLiveFixture((path, body, init) => {
      if (path.endsWith("/pulls/10/merge")) {
        return json({ message: refusalMessage }, 405)
      }
      if (path !== "/graphql") return
      assert.deepEqual(body.variables, { owner: "Example", name: "repo-1", number: 10 })
      assert.ok(init?.signal)
      assert.match(body.query ?? "", /isRequired\(pullRequestNumber:\s*\$number\)/)
      assert.match(body.query ?? "", /pageInfo\s*\{\s*hasPreviousPage\s*\}/)
      if (!lookup) return json({ errors: [{ message: "Private lookup detail" }] }, 502)
      return json({ data: { repository: { pullRequest: { state: "OPEN", mergeStateStatus: "BLOCKED", ...lookup } } },
        errors: lookupErrors })
    })
    t.after(() => app.close())
    const checks = (...nodes: unknown[]) => ({ statusCheckRollup: { contexts: { nodes } } })
    for (const [snapshot, blocker, hint, errors, message] of [
      [{ isDraft: true }, "draft", "Mark the pull request ready for review"],
      [{ isDraft: true }, "draft", "Mark the pull request ready for review", undefined, ""],
      [{ mergeable: "CONFLICTING" }, "conflicts", "Resolve the merge conflicts"],
      [{ mergeStateStatus: "DIRTY" }, "conflicts", "Resolve the merge conflicts"],
      [{ mergeStateStatus: "BEHIND" }, "behind_base", "Update the pull request branch"],
      [{ reviewDecision: "REVIEW_REQUIRED" }, "required_reviews", "Get the required approvals"],
      [{ reviewDecision: "CHANGES_REQUESTED" }, "required_reviews", "Address the requested changes"],
      [checks({ isRequired: true, status: "COMPLETED", conclusion: "FAILURE", name: "Private lookup detail" }),
        "required_checks", "Wait for required checks"],
      [checks({ isRequired: true, state: "PENDING" }), "required_checks", "Wait for required checks"],
      [{ isMergeQueueEnabled: true }, "merge_queue", "Add the pull request to the merge queue"],
      [{ isMergeQueueEnabled: true, statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasPreviousPage: true } } } },
        undefined, undefined],
      [{ isInMergeQueue: true, isMergeQueueEnabled: true }, "merge_queue", "Wait for the merge queue"],
      [checks({ isRequired: false, status: "COMPLETED", conclusion: "FAILURE" },
        { isRequired: true, status: "COMPLETED", conclusion: "SKIPPED" }), undefined, undefined],
      [{}, undefined, undefined],
      [{ isDraft: true }, undefined, undefined, [{ message: "Private lookup detail" }]],
      [null, undefined, undefined],
    ] as const) {
      lookup = snapshot
      lookupErrors = errors ? [...errors] : undefined
      refusalMessage = message ?? "Pull Request is not mergeable."
      span = tracer.getTracer("test").startSpan("tool")
      const start = requests.length
      await callMcpTool(app, run.id, mcpToken, "github_merge_pr",
        { repository: "Example/repo-1", prNumber: 10 },
        new RegExp("^(?![\\s\\S]*Private (?:upstream|lookup) detail)Moyai tool error: github\\.merge_pr_http_405_not_mergeable\n"
          + "GitHub HTTP 405: not_mergeable\\. " + (blocker
            ? `Merge blocker: ${blocker}\\. ${hint}`
            : "The pull request cannot be merged\\. Resolve conflicts or failing merge requirements first\\.$")))
      assert.deepEqual(requests.slice(start).filter(r => r.path.includes("/pulls/10") || r.path === "/graphql")
        .map(r => [r.method, r.path]), [["PUT", "/repos/Example/repo-1/pulls/10/merge"], ["POST", "/graphql"]])
      span.end()
      assert.deepEqual(exporter.getFinishedSpans().at(-1)?.attributes, blocker ? { "moyai.github.merge_blocker": blocker } : {})
    }
  })

  it("tells the agent why GitHub refused a review", async t => {
    let errors: unknown[] = []
    const { app, run, mcpToken } = await createLiveFixture(path => path.endsWith("/pulls/10/reviews")
      ? json({ message: "Unprocessable Entity", errors }, 422) : undefined)
    t.after(() => app.close())
    // The class stays the same, the hint names the cause, and GitHub's own text never reaches the agent.
    const expectHint = (hint: string) => callMcpTool(app, run.id, mcpToken, "github_submit_pr_review",
      { repository: "Example/repo-1", prNumber: 10, event: "APPROVE" },
      new RegExp("^(?![\\s\\S]*(?:Can not|Pull request review thread|Private upstream))"
        + "Moyai tool error: github\\.submit_pr_review_http_422_validation_failed\n[\\s\\S]*" + hint))
    for (const [upstream, hint] of [
      ["Can not approve your own pull request", "does not let an account approve its own pull request[\\s\\S]*Use event COMMENT with a body"],
      ["Can not request changes on your own pull request", "does not let an account request changes on its own pull request[\\s\\S]*Use event COMMENT with a body"],
      ["Pull request review thread line must be part of the diff", "not in this pull request's diff"],
      ["Path could not be resolved", "not in this pull request's diff"],
    ] as const) {
      errors = [upstream]
      await expectHint(hint)
    }
    errors = [{ resource: "PullRequestReview", code: "custom", message: "Can not approve your own pull request" }]
    await expectHint("does not let an account approve its own pull request")
    errors = ["Private upstream detail"]
    await expectHint("Check the arguments against the GitHub API requirements")
  })

  it("reports safe status and reason for issue comments and reviews", async t => {
    const privateDetail = randomBytes(24).toString("base64url")
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/issues/5/comments")) return json({ message: privateDetail }, 422)
      if (path.endsWith("/pulls/10/reviews")) return json({ message: privateDetail }, 503)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_issue", { repository, issueNumber: 5, body: "Tracking" },
      /^Moyai tool error: github\.comment_on_issue_http_422_validation_failed\nGitHub HTTP 422: validation_failed\. GitHub rejected the request as invalid\. Check the arguments against the GitHub API requirements\.$/)
    await callMcpTool(app, run.id, mcpToken, "github_submit_pr_review", { repository, prNumber: 10, event: "COMMENT", body: "Review" },
      /^Moyai tool error: github\.submit_pr_review_http_503_unavailable\nGitHub HTTP 503: unavailable\. GitHub returned a server error\. Try again shortly\.$/)
  })

  it("fails polling when either check source is unreadable, even if the other is green", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/check-runs") && !path.includes("/missing/")) return json({ message: "Forbidden" }, 403)
      if (path.endsWith("/missing/status")) return json({ message: "Missing commit" }, 404)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository, prNumber: 10, wait: "all" }, /GitHub HTTP 403: access_denied\./)
    await callMcpTool(app, run.id, mcpToken, "github_commit_checks", { repository, ref: "missing", wait: "all" }, /GitHub HTTP 404: not_found\./)
    const view = await callMcpTool(app, run.id, mcpToken, "github_view_pr", { repository, prNumber: 10 })
    assert.equal(view.number, 10)
    assert.equal(view.checks, null)
    assert.deepEqual(view.unavailable, ["checks"])
    assert.equal(view.reviewThreads[0].id, "PRRT_1")
  })

  it("returns safe classes for pull request checks failures", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/pulls/404")) return json({ message: "Not Found" }, 404)
      if (path.includes("/check-runs")) return json({ message: "Forbidden" }, 403)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository, prNumber: 10, wait: "all" },
      /^Moyai tool error: github\.pr_checks_http_403_access_denied\nGitHub HTTP 403: access_denied\. GitHub denied access\. Check your repository permissions and the GitHub App installation\.$/)
    await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository: "Example/other", prNumber: 10 },
      /^Moyai tool error: github\.pr_checks_repo_outside_grant\n.*outside the run's GitHub grant/)
    await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository, prNumber: 404 },
      /^Moyai tool error: github\.pr_checks_http_404_not_found\nGitHub HTTP 404: not_found\. GitHub could not find the target\. Check the repository, number, or ref\.$/)
  })

  it("classifies GitHub tool connection failures without returning exception text", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/issues/21/comments")) throw new TypeError("Private connection detail")
      return undefined
    })
    t.after(() => app.close())
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_issue",
      { repository: "Example/repo-1", issueNumber: 21, body: "Comment" },
      /^Moyai tool error: github\.comment_on_issue_github_transport_error\nGitHub operation failed: github_transport_error\. GitHub could not be reached\. Try again shortly\.$/)
  })

  for (const { action, path, args, accepted, permission } of [
    { action: "workflow_runs", path: "/actions/runs", args: { action: "list" }, accepted: "actions=read", permission: "Actions: read" },
    { action: "workflow_runs", path: "/actions/runs", args: { action: "list" }, permission: "Actions: read" },
    { action: "workflow_runs", path: "/actions/runs/301/rerun", args: { action: "rerun", runId: 301 }, accepted: "actions=write", permission: "Actions: write" },
    { action: "workflow_runs", path: "/actions/runs/301/rerun", args: { action: "rerun", runId: 301 }, permission: "Actions: write" },
    { action: "workflow_runs", path: "/actions/runs", args: { action: "list" }, accepted: "unknown=read,actions=invalid", permission: "Actions: read" },
    { action: "pr_checks", path: "/pulls/10", args: { prNumber: 10 }, permission: "Pull requests: read" },
    { action: "pr_checks", path: "/check-runs", args: { prNumber: 10 }, permission: "Checks: read" },
    { action: "pr_checks", path: "/status", args: { prNumber: 10 }, permission: "Commit statuses: read" },
    { action: "ci_job_logs", path: "/actions/jobs/301/logs", args: { jobId: 301 }, permission: "Actions: read" },
    { action: "workflow_runs", path: "/actions/runs", args: { action: "list" }, accepted: "actions=read,metadata=read;actions=write", permission: "Actions: read and Metadata: read or Actions: write" },
  ]) {
    it(`names the missing GitHub App permission for ${path} (${accepted === undefined ? "fallback" : permission})`, async t => {
      const { app, run, mcpToken } = await createLiveFixture(requestPath => {
        if (!requestPath.endsWith(path)) return
        const response = json({ message: "Resource not accessible by integration" }, 403)
        if (accepted) response.headers.set("x-accepted-github-permissions", accepted)
        return response
      })
      t.after(() => app.close())
      const result = await callMcpTool(app, run.id, mcpToken, `github_${action}`, { repository: "Example/repo-1", ...args })
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.permission, permission)
      // Nobody is asked to grant Actions: write. The other permissions keep the request to an organization owner.
      assert.match(result.message, permission === "Actions: write"
        ? /^Rerunning and dispatching workflows is not available for this repository[^\n]*Do not retry\./
        : /Ask a GitHub organization owner to grant or approve[^\n]*Moyai GitHub App\.$/)
    })
  }

  for (const { action, path, args, accepted } of [
    { action: "comment_on_issue", path: "/issues/21/comments", args: { issueNumber: 21, body: "Comment" }, accepted: "issues=write; pull_requests=write" },
    { action: "comment_on_issue", path: "/issues/21/comments", args: { issueNumber: 21, body: "Comment" } },
    { action: "update_issue", path: "/issues/21", args: { issueNumber: 21, state: "closed" }, accepted: "issues=write; pull_requests=write" },
    { action: "create_issue", path: "/issues", args: { title: "Title" } },
    { action: "add_labels", path: "/issues/21/labels", args: { number: 21, labels: ["bug"] }, accepted: "issues=write; pull_requests=write" },
    { action: "remove_labels", path: "/issues/21/labels/bug", args: { number: 21, labels: ["bug"] } },
    { action: "add_assignees", path: "/issues/21/assignees", args: { number: 21, assignees: ["octocat"] }, accepted: "issues=write; pull_requests=write" },
    { action: "remove_assignees", path: "/issues/21/assignees", args: { number: 21, assignees: ["octocat"] } },
    { action: "create_label", path: "/labels", args: { name: "bug", color: "ff0000" }, accepted: "issues=write; pull_requests=write" },
  ]) {
    const permission = accepted ? "Issues: write or Pull requests: write" : "Issues: write"
    it(`names Issues: write and stops retries when ${action} is denied ${accepted ? "with" : "without"} accepted permissions`, async t => {
      const { app, run, mcpToken, requests } = await createLiveFixture(requestPath => {
        if (!requestPath.endsWith(path)) return
        const response = json({ message: "Resource not accessible by integration" }, 403)
        if (accepted) response.headers.set("x-accepted-github-permissions", accepted)
        return response
      })
      t.after(() => app.close())
      const result = await callMcpTool(app, run.id, mcpToken, `github_${action}`, { repository: "Example/repo-1", ...args })
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.permission, permission)
      assert.match(result.message, /Do not retry until that permission is granted\. Ask a GitHub organization owner/)
      assert.equal(requests.filter(request => request.path.endsWith(path)).length, 1)
    })
  }

  it("names the missing GitHub App permission before minting a workflow write token", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/repo-1/installation")) return
      return json({
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: { contents: "write", actions: "read" },
      })
    })
    t.after(() => app.close())
    const write = { repository: "Example/repo-1", action: "rerun", runId: 301 }
    const result = await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", write)
    assert.equal(result.outcome, "permission_required")
    assert.equal(result.permission, "Actions: write")
    assert.match(result.message, /^Rerunning and dispatching workflows is not available for this repository[^\n]*Do not retry\./)
    assert.doesNotMatch(result.message, /grant|organization owner/i)
    // The denial showed the App's real permissions, so the write actions are no longer offered:
    // a repeat is refused as an unknown action without another GitHub request.
    const requestCount = requests.length
    await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { ...write, action: "rerun_failed" },
      /Invalid arguments for tool github_workflow_runs/)
    assert.equal(requests.length, requestCount)
    assert.equal((await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: write.repository })).length, 1)
    assert.ok(!requests.some(request => request.path.endsWith("/actions/runs/301/rerun")))
  })

  for (const { tool, args, path, accepted, permission } of [
    { tool: "github_workflow_runs", args: { action: "list" },
      path: "/actions/runs", accepted: "actions=read,metadata=read;actions=write",
      permission: "Actions: read and Metadata: read or Actions: write" },
    { tool: "github_list_releases", args: {},
      path: "/releases", accepted: "contents=read", permission: "Contents: read" },
    { tool: "github_repo_info", args: {},
      path: "/repo-1", accepted: undefined, permission: "Metadata: read" },
  ]) {
    it(`latches ${tool} by its required permission while preserving denial guidance`, async t => {
      const { app, run, mcpToken, requests } = await createLiveFixture(requestPath => {
        if (!requestPath.endsWith(path)) return
        const response = json({ message: "Resource not accessible by integration" }, 403)
        if (accepted) response.headers.set("x-accepted-github-permissions", accepted)
        return response
      })
      t.after(() => app.close())
      const call = () => callMcpTool(app, run.id, mcpToken, tool, { repository: "Example/repo-1", ...args })
      const first = await call()
      assert.equal(first.outcome, "permission_required")
      assert.equal(first.permission, permission)
      assert.equal(first.cached, false)
      const before = requests.length
      assert.deepEqual(await call(), { ...first, cached: true })
      assert.equal(requests.length, before)
    })
  }

  it("latches missing comment grants separately for issues and pull requests before minting a token", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/repo-1/installation")) return
      return json({
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: { contents: "write" },
      })
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const body = "Comment"
    const issue = () => callMcpTool(app, run.id, mcpToken, "github_comment_on_issue", { repository, issueNumber: 21, body })
    const pull = () => callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { repository, prNumber: 10, body })
    for (const call of [issue, pull]) {
      const result = await call()
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.cached, false)
      assert.match(result.message, /GitHub requires Issues: write or Pull requests: write for this operation\. Do not retry until that permission is granted\./)
      const count = requests.length
      assert.deepEqual(await call(), { ...result, cached: true })
      assert.equal(requests.length, count)
    }
    assert.ok(!requests.some(request => request.path.endsWith("/access_tokens")))
  })

  it("posts a general PR comment with Issues write even if Pull requests is read-only", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (!path.endsWith("/repo-1/installation")) return
      return json({
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: { issues: "write", pull_requests: "read" },
      })
    })
    t.after(() => app.close())
    const result = await callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", {
      repository: "Example/repo-1", prNumber: 10, body: "Comment",
    })
    assert.equal(result.comment.id, 801)
  })

  for (const blocked of ["issue", "pull request"] as const) {
    it(`does not let a denied ${blocked} comment block comments on the other kind`, async t => {
      const { app, run, mcpToken, requests } = await createLiveFixture((path, _, init) => {
        if (init?.method !== "POST") return
        if (!/\/issues\/(10|5)\/comments$/.test(path)) return
        const target = path.endsWith("/10/comments") ? "pull request" : "issue"
        if (target === blocked) {
          const response = json({ message: "Resource not accessible by integration" }, 403)
          if (blocked === "pull request") response.headers.set("x-accepted-github-permissions", "issues=write;pull_requests=write")
          return response
        }
      })
      t.after(() => app.close())
      const repository = "Example/repo-1"
      const body = "Comment"
      const issue = () => callMcpTool(app, run.id, mcpToken, "github_comment_on_issue", { repository, issueNumber: 5, body })
      const pull = () => callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { repository, prNumber: 10, body })
      const [deny, allow] = blocked === "issue" ? [issue, pull] : [pull, issue]
      const result = await deny()
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.permission, blocked === "issue" ? "Issues: write" : "Issues: write or Pull requests: write")
      assert.equal(result.cached, false)
      const count = requests.length
      assert.deepEqual(await deny(), result)
      assert.ok(requests.length > count)
      const allowed = await allow()
      assert.equal((allowed.comment ?? allowed).id, 801)
    })
  }

  it("does not latch a label denial when the tool has no issue or pull request kind", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path =>
      path.endsWith("/issues/21/labels") ? json({ message: "Resource not accessible by integration" }, 403) : undefined)
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const label = (number: number) => callMcpTool(app, run.id, mcpToken, "github_add_labels", { repository, number, labels: ["bug"] })
    assert.equal((await label(21)).outcome, "permission_required")
    assert.equal((await label(21)).cached, false)
    assert.deepEqual(await label(10), { number: 10, labels: ["bug"] })
    assert.equal(requests.filter(request => request.path.endsWith("/issues/21/labels")).length, 2)
  })

  it("does not infer a missing GitHub App permission from other 403 denials", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (!path.endsWith("/actions/runs/301/rerun")) return
      const response = json({ message: "Must have push access" }, 403)
      response.headers.set("x-accepted-github-permissions", "actions=write")
      return response
    })
    t.after(() => app.close())
    await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: "Example/repo-1", action: "rerun", runId: 301 },
      /^Moyai tool error: github\.workflow_runs_http_403_access_denied\n/)
  })

  it("records the upstream 403 detail on the tool span without credentials", async t => {
    const exporter = new InMemorySpanExporter()
    const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    t.after(() => tracer.shutdown())
    let span = tracer.getTracer("test").startSpan("tool")
    t.mock.method(trace, "getActiveSpan", () => span)
    const leaked = "ghs_" + randomBytes(18).toString("hex")
    const cases = [
      { message: "Resource not accessible by integration", accepted: "actions=read", reason: "app_permission_missing",
        attributes: { "moyai.github.repository": "Example/repo-1", "moyai.github.installation_id": 17,
          "moyai.github.permission": "Actions: read", "moyai.github.sub_action": "workflow_runs.list",
          "moyai.github.permission_denial_cached": false } },
      { message: `Must have admin rights\nto Repository. token ${leaked} Bearer ${leaked}`, reason: "access_denied",
        attributes: { "moyai.github.upstream_403_detail": "Must have admin rights to Repository. token [redacted] [redacted]" } },
    ]
    let current = cases[0]!
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (!path.endsWith("/actions/runs")) return
      const response = json({ message: current.message }, 403)
      if (current.accepted) response.headers.set("x-accepted-github-permissions", current.accepted)
      return response
    })
    t.after(() => app.close())
    for (const [index, entry] of [...cases].reverse().entries()) {
      current = entry
      span = tracer.getTracer("test").startSpan("tool")
      await callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: "Example/repo-1" },
        entry.reason === "app_permission_missing" ? undefined : new RegExp(`^Moyai tool error: github\\.workflow_runs_http_403_${entry.reason}\\n`))
      span.end()
      assert.deepEqual(exporter.getFinishedSpans()[index]?.attributes, entry.attributes)
    }
  })

  it("saves optional PR check denials without changing the partial result or span", async t => {
    const exporter = new InMemorySpanExporter()
    const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    t.after(() => tracer.shutdown())
    let span = tracer.getTracer("test").startSpan("tool")
    t.mock.method(trace, "getActiveSpan", () => span)
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (path.includes("/check-runs")) {
        const response = json({ message: "Resource not accessible by integration" }, 403)
        response.headers.set("x-accepted-github-permissions", "checks=read")
        return response
      }
      if (path.endsWith("/status")) return json({ message: "Must have admin rights to Repository." }, 403)
    })
    t.after(() => app.close())
    const pull = { repository: "Example/repo-1", prNumber: 10 }
    const view = await callMcpTool(app, run.id, mcpToken, "github_view_pr", pull)
    assert.deepEqual(view.unavailable, ["checks"])
    span.end()
    assert.deepEqual(exporter.getFinishedSpans()[0]?.attributes, {})

    const checkRequests = () => requests.filter(({ path }) => /\/commits\/.*\/(?:check-runs|status)(?:\?|$)/.test(path)).length
    const first = checkRequests()
    assert.equal(first, 2)
    span = tracer.getTracer("test").startSpan("tool")
    assert.deepEqual((await callMcpTool(app, run.id, mcpToken, "github_view_pr", pull)).unavailable, ["checks"])
    assert.equal(checkRequests(), first)
    span.end()
    assert.deepEqual(exporter.getFinishedSpans()[1]?.attributes, {})

    span = tracer.getTracer("test").startSpan("tool")
    assert.equal((await callMcpTool(app, run.id, mcpToken, "github_pr_checks", pull)).outcome, "permission_required")
    span.end()
    const attributes = exporter.getFinishedSpans()[2]?.attributes
    assert.deepEqual(attributes, {
      "moyai.github.repository": "Example/repo-1", "moyai.github.installation_id": 17,
      "moyai.github.permission": "Checks: read", "moyai.github.sub_action": "pr_checks",
      "moyai.github.permission_denial_cached": true,
    })
  })

  it("shares a Pull requests write denial across update, close and reopen tools", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/repo-1/installation")) return
      return json({
        id: 17, app_id: 42, account: { login: "Example", type: "Organization" }, repository_selection: "all",
        permissions: { contents: "write", pull_requests: "read" },
      })
    })
    t.after(() => app.close())
    const pull = { repository: "Example/repo-1", prNumber: 10 }
    const update = await callMcpTool(app, run.id, mcpToken, "github_update_pr", { ...pull, title: "New title" })
    assert.equal(update.permission, "Pull requests: write")
    assert.equal(update.cached, false)
    const before = requests.length
    for (const name of ["github_close_pr", "github_reopen_pr"]) {
      const result = await callMcpTool(app, run.id, mcpToken, name, pull)
      assert.equal(result.outcome, "permission_required")
      assert.equal(result.permission, "Pull requests: write")
      assert.equal(result.cached, true)
    }
    assert.equal(requests.length, before)
    assert.equal((await callMcpTool(app, run.id, mcpToken, "github_view_pr", { ...pull, includeChecks: false })).number, 10)
  })

  for (const { view, args, unavailable, deny, list, number } of [
    {
      view: "github_view_pr", args: { prNumber: 10, includeChecks: false }, number: 10, list: "github_list_prs",
      deny: (path: string) => path === "/graphql" || /\/pulls\/10\/reviews$|\/issues\/10\/comments$/.test(path),
      unavailable: ["comments", "reviewThreads", "reviews"],
    },
    {
      view: "github_view_issue", args: { issueNumber: 5 }, number: 5, list: "github_list_issues",
      deny: (path: string) => path.endsWith("/issues/5/comments"), unavailable: undefined,
    },
  ]) it(`keeps optional ${view} denials from latching verified read access`, async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (deny(path)) return json({ message: "Resource not accessible by integration" }, 403)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const result = await callMcpTool(app, run.id, mcpToken, view, { repository, ...args })
    assert.equal(result.number, number)
    assert.deepEqual(result.unavailable, unavailable)
    assert.ok(requests.some(({ path }) => deny(path.split("?")[0]!)))
    if (view === "github_view_pr") {
      assert.equal(requests.filter(request => request.path === "/graphql").length, 1)
      const before = requests.length
      const comments = await callMcpTool(app, run.id, mcpToken, "github_pr_events", {
        repository, prNumber: 10, kind: "issue_comments",
      })
      assert.equal(comments.permission, "Issues: read")
      assert.equal(comments.cached, true)
      assert.equal(requests.length, before)
    } else {
      assert.deepEqual(result.comments, [])
    }
    assert.equal((await callMcpTool(app, run.id, mcpToken, list, { repository })).length, 1)
  })

  it("keeps branch protection unknown on a definite App 403 and reuses the denial across branch names", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/protection")) return
      return json({ message: "Resource not accessible by integration" }, 403)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const read = (branch: string) => callMcpTool(app, run.id, mcpToken, "github_branch_protection", { repository, branch })
    const main = await read("main")
    assert.deepEqual(main, {
      repository, branch: "main", protected: "unknown",
      note: "Branch protection requires Administration: read permission on the GitHub App or user admin access.",
    })
    const before = requests.length
    assert.deepEqual(await read("feature/another"), { ...main, branch: "feature/another" })
    assert.equal(requests.length, before)
  })

  it("does not latch token-access or SSO 403s even if GitHub lists accepted permissions", async t => {
    let message = "Resource not accessible by token"
    const { app, run, mcpToken, requests } = await createLiveFixture(path => {
      if (!path.endsWith("/actions/runs")) return
      const response = json({ message }, 403)
      response.headers.set("x-accepted-github-permissions", "actions=read")
      if (message.endsWith("integration")) response.headers.set("x-github-sso", "required")
      return response
    })
    t.after(() => app.close())
    const call = () => callMcpTool(app, run.id, mcpToken, "github_workflow_runs", { repository: "Example/repo-1" },
      /^Moyai tool error: github\.workflow_runs_http_403_access_denied\n/)
    await call()
    message = "Resource not accessible by integration"
    await call()
    assert.equal(requests.filter(request => request.path.startsWith("/repos/Example/repo-1/actions/runs?")).length, 2)
  })

  it("distinguishes GitHub primary and secondary rate limits from denied access", async t => {
    const responses = [
      { message: "Forbidden", headers: { "x-ratelimit-remaining": "0" } },
      { message: "Forbidden", headers: { "retry-after": "30" }, hint: "GitHub rate limit reached. Wait 30 seconds before retrying." },
      { message: "Forbidden", headers: { "retry-after": "1" }, hint: "GitHub rate limit reached. Wait 1 second before retrying." },
      { message: "Forbidden", headers: { "retry-after": "Fri, 01 Jan 2027 00:00:00 GMT" } },
      { message: "You have exceeded a secondary rate limit.", headers: {} },
      { message: "Abuse detection triggered.", headers: {} },
      { message: "Resource not accessible by integration", headers: { "retry-after": "30", "x-accepted-github-permissions": "checks=read" },
        hint: "GitHub rate limit reached. Wait 30 seconds before retrying." },
    ] as Array<{ message: string; headers: Record<string, string>; hint?: string }>
    let failure = responses[0]!
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (!path.includes("/check-runs")) return
      const response = json({ message: failure.message }, 403)
      for (const [name, value] of Object.entries(failure.headers)) {
        if (value !== undefined) response.headers.set(name, value)
      }
      return response
    })
    t.after(() => app.close())
    for (const response of responses) {
      failure = response
      const hint = response.hint ?? "GitHub rate limit reached. Wait before retrying."
      await callMcpTool(app, run.id, mcpToken, "github_pr_checks", { repository: "Example/repo-1", prNumber: 10 },
        new RegExp(`^Moyai tool error: github\\.pr_checks_http_403_rate_limited\\nGitHub HTTP 403: rate_limited\\. ${hint.replaceAll(".", "\\.")}$`))
    }
  })

  it("tells the agent that GitHub is blocking writes, for how long, and not to retry during the block", async t => {
    const detail = "You have exceeded a secondary rate limit and have been temporarily blocked from content creation. Please retry your request again later."
    let retryAfter: string | undefined = "60"
    const { app, run, mcpToken } = await createLiveFixture((path, _body, init) => {
      if (init?.method !== "POST" || !path.endsWith("/issues/10/comments")) return
      const response = json({ message: detail }, 403)
      if (retryAfter) response.headers.set("retry-after", retryAfter)
      return response
    })
    t.after(() => app.close())
    const comment = (wait: string) => callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { repository: "Example/repo-1", prNumber: 10, body: "Done" },
      new RegExp("^Moyai tool error: github\\.comment_on_pr_http_403_rate_limited\\nGitHub HTTP 403: rate_limited\\. " +
        "GitHub is temporarily blocking new comments, reviews, issues and pull requests from this account\\. Reads still work\\. " +
        `${wait}: each attempt during the block extends it\\. Then combine what is left into fewer writes\\.$`))
    await comment("Wait 60 seconds before retrying")
    retryAfter = undefined
    await comment("Wait at least a minute before retrying")
  })

  it("counts the PR lookup toward the 240-second cap without rejecting longer timeouts", async t => {
    t.mock.timers.enable({ apis: ["Date"] })
    const pending = json({ check_runs: [{ status: "in_progress" }] })
    let polls = 0
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/pulls/10")) t.mock.timers.setTime(Date.now() + 240_000)
      if (path.endsWith("/check-runs") && ++polls === 1) return pending
    })
    t.after(() => app.close())
    const result = await callMcpTool(app, run.id, mcpToken, "github_pr_checks", {
      repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds: 600, pollIntervalSeconds: 2,
    })
    assert.equal(result.pending, true)
    assert.equal(result.timedOut, true)
    assert.equal(polls, 1)
  })

  it("returns the pending commit snapshot without starting another poll at the deadline", async t => {
    let polls = 0
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/check-runs") && ++polls === 1) return json({ check_runs: [{ status: "in_progress" }] })
    })
    t.after(() => app.close())
    const result = await callMcpTool(app, run.id, mcpToken, "github_commit_checks", {
      repository: "Example/repo-1", ref: "main", wait: "all", timeoutSeconds: 1,
    })
    assert.equal(result.pending, true)
    assert.equal(result.timedOut, true)
    assert.equal(polls, 1)
  })

  it("does not start a new commit poll when the deadline timer wakes early", async t => {
    let markFirstPoll!: () => void
    const firstPoll = new Promise<void>(resolve => { markFirstPoll = resolve })
    let polls = 0
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/check-runs") && ++polls === 1) {
        markFirstPoll()
        return json({ check_runs: [{ status: "in_progress" }] })
      }
    })
    t.after(() => app.close())
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const startedAt = Date.now()
    const now = t.mock.method(Date, "now", () => startedAt)
    const result = callMcpTool(app, run.id, mcpToken, "github_commit_checks", {
      repository: "Example/repo-1", ref: "main", wait: "all", timeoutSeconds: 1,
    })
    await firstPoll
    await new Promise<void>(resolve => setImmediate(resolve))
    now.mock.mockImplementation(() => startedAt + 999)
    t.mock.timers.tick(1000)
    await new Promise<void>(resolve => setImmediate(resolve))
    now.mock.mockImplementation(() => startedAt + 1000)
    t.mock.timers.tick(1)
    const snapshot = await result
    assert.equal(snapshot.pending, true)
    assert.equal(snapshot.timedOut, true)
    assert.equal(polls, 1)
  })

  for (const laterPoll of ["sleeping between polls", "stalled in a later poll"] as const) {
    it(`returns the pending snapshot when the replica drains while ${laterPoll}`, async t => {
      let polls = 0
      let markPolled!: () => void
      const polled = new Promise<void>(resolve => { markPolled = resolve })
      const { app, run, mcpToken } = await createLiveFixture((path, _body, init) => {
        if (!path.endsWith("/check-runs")) return
        if (++polls === 1) {
          if (laterPoll === "sleeping between polls") markPolled()
          return json({ check_runs: [{ id: 901, status: "in_progress" }] })
        }
        markPolled()
        return sleep(60_000, undefined, { signal: init?.signal ?? undefined, ref: false }).then(() => json({ check_runs: [] }))
      })
      const exporter = new InMemorySpanExporter()
      const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
      t.after(() => tracer.shutdown())
      const span = tracer.getTracer("test").startSpan("tool")
      t.mock.method(trace, "getActiveSpan", () => span)
      await app.listen({ port: 0, host: "127.0.0.1" })
      const address = app.server.address() as { port: number }
      const call = fetch(`http://127.0.0.1:${address.port}/api/internal/delegation/${run.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "github_pr_checks", arguments: {
            repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds: 240,
            pollIntervalSeconds: laterPoll === "sleeping between polls" ? 60 : 2,
          } },
        }),
      })
      await polled
      // The production shutdown: stop accepting, wait out the drain window, then cut what is still open.
      const cut = setTimeout(() => app.server.closeAllConnections(), 1_000)
      const closed = app.close()
      t.after(async () => {
        clearTimeout(cut)
        app.server.closeAllConnections()
        await closed
      })
      const response = await call
      clearTimeout(cut)
      const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }
      assert.notEqual(body.result.isError, true)
      const snapshot = JSON.parse(body.result.content[0]!.text)
      assert.equal(snapshot.pending, true)
      assert.equal(snapshot.timedOut, true)
      assert.equal(snapshot.checkRuns[0].id, 901)
      assert.equal(polls, laterPoll === "sleeping between polls" ? 1 : 2)
      span.end()
      assert.deepEqual(exporter.getFinishedSpans()[0]?.attributes, { "moyai.github.checks_wait_ended": "server_draining" })
    })
  }

  it("returns the last pending PR snapshot when a subsequent poll stalls", async t => {
    let polls = 0
    const { app, run, mcpToken } = await createLiveFixture((path, _body, init) => {
      if (!path.endsWith("/check-runs")) return
      if (++polls === 1) return json({ check_runs: [{ id: 901, status: "in_progress" }] })
      return sleep(1_500, undefined, { signal: init?.signal ?? undefined }).then(() => {
        throw new Error("Poll was not aborted within the remaining budget")
      })
    })
    t.after(() => app.close())
    const result = await callMcpTool(app, run.id, mcpToken, "github_pr_checks", {
      repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds: 3, pollIntervalSeconds: 2,
    })
    assert.equal(result.pending, true)
    assert.equal(result.timedOut, true)
    assert.equal(result.checkRuns[0].id, 901)
    assert.equal(polls, 2)
  })

  it("reports a request timeout before the PR polling deadline as an error", async t => {
    let polls = 0
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (!path.endsWith("/check-runs")) return
      if (++polls === 1) return json({ check_runs: [{ status: "in_progress" }] })
      throw new DOMException("GitHub request timed out", "TimeoutError")
    })
    t.after(() => app.close())
    await callMcpTool(app, run.id, mcpToken, "github_pr_checks", {
      repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds: 60, pollIntervalSeconds: 2,
    }, /^Moyai tool error: github\.pr_checks_github_timeout\nGitHub operation failed: github_timeout\. GitHub (?:timed out|could not be reached)\. Try again shortly\.$/)
    assert.equal(polls, 2)
  })

  it("returns the pending snapshot when credential lookup stalls during a later poll", async t => {
    let polls = 0
    let stalledLookups = 0
    let lookupFinished = false
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/check-runs") && ++polls === 1) {
        return json({ check_runs: [{ id: 901, status: "in_progress" }] })
      }
      if (path.endsWith("/installation") && polls === 1) {
        stalledLookups++
        return sleep(1_500).then(() => {
          lookupFinished = true
          throw new Error("GitHub installation lookup stalled")
        })
      }
    })
    t.after(() => app.close())
    const result = await callMcpTool(app, run.id, mcpToken, "github_pr_checks", {
      repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds: 3, pollIntervalSeconds: 2,
    })
    assert.equal(result.pending, true)
    assert.equal(result.timedOut, true)
    assert.equal(result.checkRuns[0].id, 901)
    assert.equal(polls, 1)
    assert.equal(stalledLookups, 2)
    assert.equal(lookupFinished, false)
  })

  for (const { timeoutSeconds, abortAfterMs, timedOut } of [
    { timeoutSeconds: 3, abortAfterMs: 1_000, timedOut: true },
    { timeoutSeconds: 60, abortAfterMs: 30_000, timedOut: false },
  ]) {
    it(`distinguishes a later poll timer expiring early with a ${timeoutSeconds}s deadline`, async t => {
      let markFirstPoll!: () => void
      const firstPoll = new Promise<void>(resolve => { markFirstPoll = resolve })
      let polls = 0
      let stalledLookups = 0
      const { app, run, mcpToken } = await createLiveFixture(path => {
        if (path.endsWith("/check-runs") && ++polls === 1) {
          markFirstPoll()
          return json({ check_runs: [{ id: 901, status: "in_progress" }] })
        }
        if (path.endsWith("/installation") && polls === 1) {
          stalledLookups++
          return new Promise<Response>(() => {})
        }
      })
      t.after(() => app.close())
      t.mock.timers.enable({ apis: ["setTimeout"] })
      const startedAt = Date.now()
      const pollStart = startedAt + 2_000
      const now = t.mock.method(Date, "now", () => startedAt)
      const controller = new AbortController()
      const timeout = AbortSignal.timeout
      t.mock.method(AbortSignal, "timeout", (ms: number) =>
        Date.now() === pollStart && ms === abortAfterMs ? controller.signal : timeout(ms))
      const result = callMcpTool(app, run.id, mcpToken, "github_pr_checks", {
        repository: "Example/repo-1", prNumber: 10, wait: "all", timeoutSeconds, pollIntervalSeconds: 2,
      }, timedOut ? undefined : /^Moyai tool error: github\.pr_checks_github_timeout\nGitHub operation failed: github_timeout\. GitHub (?:timed out|could not be reached)\. Try again shortly\.$/)
      await Promise.race([firstPoll, result])
      await new Promise<void>(resolve => setImmediate(resolve))
      now.mock.mockImplementation(() => pollStart)
      t.mock.timers.tick(2_000)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(stalledLookups, 2)
      now.mock.mockImplementation(() => pollStart + abortAfterMs - 1)
      controller.abort(new DOMException("Timed out waiting for GitHub", "TimeoutError"))
      const snapshot = await result
      if (timedOut) {
        assert.equal(snapshot.pending, true)
        assert.equal(snapshot.timedOut, true)
        assert.equal(snapshot.checkRuns[0].id, 901)
      }
      assert.equal(polls, 1)
    })
  }

  describe("GitHub Actions job log downloads", () => {
    const args = { repository: "Example/repo-1", jobId: 901 }
    const jobPath = "/repos/Example/repo-1/actions/jobs/901/logs"
    const downloadUrl = "https://logs.example.com/job.log?sig=redacted-test-token"
    const redirect = () => Response.redirect(downloadUrl, 302)

    it("fetches the redirected logs without forwarding API authorization", async t => {
      const { app, run, mcpToken } = await createLiveFixture((path, _body, init) => {
        if (path !== jobPath) return
        assert.equal(init?.redirect, "manual")
        assert.ok(new Headers(init?.headers).has("authorization"))
        return redirect()
      }, async (input, init) => {
        assert.equal(String(input), downloadUrl)
        assert.equal(init?.redirect, "error")
        assert.equal(new Headers(init?.headers).has("authorization"), false)
        return new Response("start\nPASS")
      })
      t.after(() => app.close())
      const result = await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", { ...args, tailLines: 1 })
      assert.deepEqual(result, { jobId: 901, totalLines: 2, returnedLines: 1, logs: "PASS" })
    })

    it("reports network errors on the API hop", async t => {
      const { app, run, mcpToken } = await createLiveFixture(path => {
        if (path === jobPath) throw new TypeError("fetch failed")
        return undefined
      })
      t.after(() => app.close())
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args, /github\.ci_job_logs_api_transport_error\n/)
    })

    it("preserves non-redirect GitHub API errors", async t => {
      const { app, run, mcpToken } = await createLiveFixture(path => {
        if (path === jobPath) return json({ message: "Not Found" }, 404)
      })
      t.after(() => app.close())
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args, /github\.ci_job_logs_http_404_not_found\nGitHub HTTP 404: not_found\. GitHub could not find the target\. Check the repository, number, or ref\.$/)
    })

    it("reports network errors on the download hop without exposing signed URLs", async t => {
      const { app, run, mcpToken } = await createLiveFixture(path => path === jobPath ? redirect() : undefined, async () => {
        throw new TypeError(`fetch failed for ${downloadUrl}`)
      })
      t.after(() => app.close())
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args,
        /^Moyai tool error: github\.ci_job_logs_log_download_transport_error\nGitHub operation failed: log_download_transport_error\. GitHub job log download failed\. Try again shortly\.$/)
    })

    it("reports HTTP failures on the download hop without exposing signed URLs", async t => {
      const { app, run, mcpToken } = await createLiveFixture(path => path === jobPath ? redirect() : undefined, async () =>
        json({ message: downloadUrl }, 503))
      t.after(() => app.close())
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args,
        /^Moyai tool error: github\.ci_job_logs_http_503_log_download_failed\nGitHub HTTP 503: log_download_failed\. GitHub job log download failed\. Try again shortly\.$/)
    })

    it("distinguishes API and download body-read failures", async t => {
      const brokenBody = () => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("connection closed")) },
      }))
      const { app, run, mcpToken } = await createLiveFixture(path => {
        if (path === jobPath) return brokenBody()
        if (path.endsWith("/jobs/902/logs")) return redirect()
      }, async () => brokenBody())
      t.after(() => app.close())
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args,
        /github\.ci_job_logs_api_transport_error\n/)
      await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", { ...args, jobId: 902 },
        /github\.ci_job_logs_log_download_transport_error\n/)
    })

    it("rejects missing, malformed and non-HTTPS redirect locations", async t => {
      const locations = [null, "/job.log", "http://logs.example.com/job.log"]
      const { app, run, mcpToken } = await createLiveFixture(path => {
        if (path !== jobPath) return
        const location = locations.shift()
        return new Response(null, { status: 302, headers: location ? { location } : undefined })
      }, async () => assert.fail("Unexpected log download"))
      t.after(() => app.close())
      for (let i = 0; i < 3; i++) {
        await callMcpTool(app, run.id, mcpToken, "github_ci_job_logs", args, /github\.ci_job_logs_http_302_invalid_log_download_url\n/)
      }
    })
  })

  it("keeps PR details and CI results when GitHub cannot return review threads", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path === "/graphql") return json({ data: { repository: null }, errors: [{ message: "Threads unavailable" }] })
    })
    t.after(() => app.close())
    const pr = { repository: "Example/repo-1", prNumber: 10 }
    const view = await callMcpTool(app, run.id, mcpToken, "github_view_pr", pr)
    assert.equal(view.title, "Add parity")
    assert.equal(view.comments[0].id, 801)
    assert.equal(view.reviews[0].state, "APPROVED")
    assert.equal(view.checks.combinedStatus, "success")
    assert.equal(view.reviewThreads, null)
    assert.equal(view.reviewThreadsPageInfo, null)
    assert.deepEqual(view.unavailable, ["reviewThreads"])
    const skipped = await callMcpTool(app, run.id, mcpToken, "github_view_pr", { ...pr, includeThreads: false, includeChecks: false })
    assert.deepEqual(skipped.unavailable, [])
  })

  it("distinguishes unavailable comments and reviews from an empty page and fails for missing PRs", async t => {
    const { app, run, mcpToken } = await createLiveFixture(path => {
      if (path.endsWith("/comments")) return json({ message: "Forbidden" }, 403)
      if (path.endsWith("/reviews")) throw new Error("Network unavailable")
      if (path.endsWith("/pulls/11")) return json({ message: "Missing PR" }, 404)
    })
    t.after(() => app.close())
    const repository = "Example/repo-1"
    const view = await callMcpTool(app, run.id, mcpToken, "github_view_pr", { repository, prNumber: 10 })
    assert.equal(view.number, 10)
    assert.equal(view.comments, null)
    assert.equal(view.reviews, null)
    assert.deepEqual(view.unavailable, ["comments", "reviews"])
    await callMcpTool(app, run.id, mcpToken, "github_view_pr", { repository, prNumber: 11 }, /404.*not_found/)
  })

  it("requires GraphQL mutation confirmation and rejects errors alongside partial data", async t => {
    const { app, run, mcpToken } = await createLiveFixture((path, { query }) => {
      if (path !== "/graphql" || !query?.startsWith("mutation")) return
      if (query.includes("resolveReviewThread")) {
        return json({ data: { resolveReviewThread: null }, errors: [{ message: "Resolution denied" }] })
      }
      return json({ data: { markPullRequestReadyForReview: null, convertPullRequestToDraft: null, enablePullRequestAutoMerge: null } })
    })
    t.after(() => app.close())
    const pr = { repository: "Example/repo-1", prNumber: 10 }
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { ...pr, resolveThreadId: "PRRT_1" }, /200.*validation_failed/)
    await callMcpTool(app, run.id, mcpToken, "github_mark_pr_ready", pr, /github\.mark_pr_ready_unavailable\n/)
    await callMcpTool(app, run.id, mcpToken, "github_convert_pr_to_draft", pr, /github\.convert_pr_to_draft_unavailable\n/)
    await callMcpTool(app, run.id, mcpToken, "github_merge_pr", { ...pr, autoMerge: true }, /github\.merge_pr_unavailable\n/)
  })

  it("pages past resolved threads and validates the thread against the granted PR before writing", async t => {
    const { app, run, mcpToken, requests } = await createLiveFixture((path, { query, variables }) => {
      if (path !== "/graphql" || !query?.includes("reviewThreads")) return
      assert.equal(variables?.owner, "Example")
      assert.equal(variables?.name, "repo-1")
      assert.equal(variables?.number, 10)
      assert.match(query, /after:\s*\$after/)
      assert.match(query, /pageInfo\s*\{\s*hasNextPage\s+endCursor/)
      const next = variables?.after === "page-1"
      const nodes = next ? [{ id: "PRRT_51", isResolved: false }]
        : Array.from({ length: 50 }, (_, i) => ({ id: `PRRT_${i + 1}`, isResolved: true }))
      const pageInfo = { hasNextPage: !next, endCursor: next ? "page-2" : "page-1" }
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo } } } } })
    })
    t.after(() => app.close())
    const pr = { repository: "Example/repo-1", prNumber: 10 }
    const first = await callMcpTool(app, run.id, mcpToken, "github_view_pr", pr)
    assert.equal(first.reviewThreads.length, 50)
    assert.equal(first.reviewThreadsPageInfo.hasNextPage, true)
    const last = await callMcpTool(app, run.id, mcpToken, "github_view_pr", { ...pr, threadsAfter: first.reviewThreadsPageInfo.endCursor })
    assert.equal(last.reviewThreadsPageInfo.hasNextPage, false)
    assert.equal(last.reviewThreads[0].id, "PRRT_51")
    const resolved = await callMcpTool(app, run.id, mcpToken, "github_comment_on_pr", { ...pr, resolveThreadId: last.reviewThreads[0].id })
    assert.equal(resolved.resolvedThread.id, "PRRT_51")
    const before = requests.length
    await callMcpTool(app, run.id, mcpToken, "github_comment_on_pr",
      { ...pr, body: "Example", resolveThreadId: "PRRT_other" }, /github\.comment_on_pr_access_denied\n/)
    assert.ok(!requests.slice(before).some(r => r.path.endsWith("/comments") || (r.body as GraphqlBody)?.query?.startsWith("mutation")))
  })

  it("enforces repository grant scope and run lifetime on /api/internal/github/api/* relay", async t => {
    const { app, broker, store, session, run, installToken, requests } = await createLiveFixture()
    // Only reads outside the grant reach GitHub directly, and never with a credential.
    const anonymous = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(new Headers(init.headers).get("authorization"), null)
      assert.ok(init.method === "GET" && init.body === undefined && init.redirect === "manual")
      const redirect = (location: string) => new Response(null, { status: 301, headers: { location } })
      if (url === "https://api.github.com/repos/public/renamed") return redirect("/repositories/7")
      if (url === "https://api.github.com/repos/public/elsewhere") return redirect("https://example.com/repositories/7")
      if (url === "https://api.github.com/repositories/7") return json({ full_name: "public/repo" })
      return url === "https://api.github.com/repos/public/repo/pulls?state=open" ? json([{ number: 1 }]) : json({ message: "Not Found" }, 404)
    })
    try {
      const relay = (await broker.github.apiRelay(session, run, ["Example/repo-1"]))!
      assert.ok(!relay.token.includes(installToken))

      // Authorized repo works via /api/v3 prefix (as gh CLI sends it)
      const okRes = await app.inject({
        method: "GET",
        url: "/api/internal/github/api/api/v3/repos/Example/repo-1",
        headers: { authorization: `token ${relay.token}` },
      })
      assert.equal(okRes.statusCode, 200)
      assert.equal(okRes.json().full_name, "Example/repo-1")

      // GraphQL works via /api/graphql prefix (as gh CLI sends it)
      const gqlRes = await app.inject({
        method: "POST",
        url: "/api/internal/github/api/api/graphql",
        headers: { authorization: `token ${relay.token}`, "content-type": "application/json" },
        payload: JSON.stringify({ query: "{ viewer { login } }" }),
      })
      assert.equal(gqlRes.statusCode, 200)

      const relayRequest = (path: string, payload?: object) => app.inject({
        method: payload ? "POST" : "GET",
        url: "/api/internal/github/api/",
        headers: { authorization: `Bearer ${relay.token}`, "x-moyai-github-path": path },
        payload,
      })
      const query = "query($repo:String!){repository(owner:\"Example\",name:$repo){name}}"
      assert.equal((await relayRequest("/api/graphql", { query, variables: { repo: "repo-1" } })).statusCode, 200)
      assert.equal((await relayRequest("/repos/Example/repo-1/issues/10/comments", { body: "Done" })).statusCode, 201)
      const beforeDenied = requests.length
      for (const path of ["/repos/Example/repo-1/../other", "/repos/Example/repo-1/%2e%2e/other",
        "/repos/Example/repo-1/%252e%252e/other", "/repos/public/repo/../../user", "//example.com/repos/public/repo"]) {
        assert.equal((await relayRequest(path)).statusCode, 403, path)
      }
      assert.equal((await relayRequest("/api/graphql", { query, variables: { repo: "other" } })).statusCode, 403)
      assert.equal((await relayRequest("/repos/Example/repo-1/git/refs", {})).statusCode, 403)
      assert.equal((await relayRequest("/repos/public/repo/issues", { title: "Example" })).statusCode, 403)
      assert.equal(anonymous.mock.callCount(), 0)

      // Outside the grant, reads see only what GitHub serves to anyone: private repositories look missing.
      const outside = await relayRequest("/api/v3/repos/public/repo/pulls?state=open")
      assert.equal(outside.statusCode, 200)
      assert.deepEqual(outside.json(), [{ number: 1 }])
      for (const path of ["/repos/Example/secret-repo", "/user", "/orgs/Example/repos"]) {
        assert.equal((await relayRequest(path)).statusCode, 404, path)
      }
      // A renamed repository is followed to its new API path, but never off the API host.
      assert.equal((await relayRequest("/repos/public/renamed")).json().full_name, "public/repo")
      assert.equal((await relayRequest("/repos/public/elsewhere")).statusCode, 301)
      assert.equal(anonymous.mock.callCount(), 7)
      assert.equal(requests.length, beforeDenied)

      // Finished run revokes the relay token
      await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
      const expired = await app.inject({
        method: "GET",
        url: "/api/internal/github/api/repos/Example/repo-1",
        headers: { authorization: `Bearer ${relay.token}` },
      })
      assert.equal(expired.statusCode, 403)
      // An ended turn loses anonymous reads too, so the relay is never an open proxy.
      assert.equal((await relayRequest("/repos/public/repo/pulls?state=open")).statusCode, 403)
      assert.equal(anonymous.mock.callCount(), 7)
    } finally {
      await app.close()
    }
  })

  it("tracks registered Moyai GitHub logins on OAuth link and clears them on disconnect", async () => {
    const secret = randomBytes(32).toString("base64url")
    const config = {
      ...loadConfig({ MOYAI_SESSION_SECRET: secret }),
      githubUserAppClientId: "client-id",
      githubUserAppClientSecret: randomBytes(32).toString("base64url"),
    }
    const store = new MemoryStore()
    const oauthToken = randomBytes(24).toString("base64url")
    const github = new GitHubAccess(config, async (input) => {
      const path = new URL(String(input)).pathname
      if (path === "/login/oauth/access_token") return json({ access_token: oauthToken })
      if (path === "/user") return json({ login: "Moe-Berri", id: 123 })
      return json({}, 404)
    }, Date.now, store)

    assert.equal(await github.isRegisteredGitHubLogin("moe-berri"), false)
    const user = { id: "user-moe", email: "moe@berri.ai", name: "Moe", role: "member" as const, teamId: null }
    const authUrl = new URL(await github.connections.authorizeUrl(user, "https://moyai.example.com"))
    await github.completeOAuth("oauth-code", authUrl.searchParams.get("state")!, user, "https://moyai.example.com")

    assert.equal(await github.isRegisteredGitHubLogin("moe-berri"), true)
    assert.equal(await github.isRegisteredGitHubLogin("MOE-BERRI"), true)
    assert.equal(await github.isRegisteredGitHubLogin("random-stranger"), false)

    await github.connections.disconnect(user.id)
    assert.equal(await github.isRegisteredGitHubLogin("moe-berri"), false)
  })
})

describe("GitHub tool failure classification", () => {
  const privateDetail = "Private upstream detail " + randomBytes(12).toString("base64url")
  const toolNames = (action: GitHubToolAction) => {
    const tool = action === "open_pull_request" ? action : `github_${action}`
    return [`mcp__moyai__${tool}`, `moyai: ${tool}`]
  }
  const failureText = (action: GitHubToolAction, error: unknown) => {
    const result = githubToolFailure(action, error)
    assert.equal(result.isError, true)
    const text = result.content[0]!.text
    assert.ok(text.startsWith(TOOL_ERROR_CLASS_PREFIX), text)
    assert.ok(!text.includes(privateDetail), "upstream detail must not reach the agent")
    const newline = text.indexOf("\n")
    return { errorClass: text.slice(TOOL_ERROR_CLASS_PREFIX.length, newline), message: text.slice(newline + 1) }
  }

  it("maps every tool action and upstream status to a telemetry-recognized class with guidance", () => {
    for (const action of githubToolActions) {
      for (const status of [400, 401, 403, 404, 405, 409, 422, 429, 451, 500, 503]) {
        const { errorClass, message } = failureText(action,
          new GitHubApiError(privateDetail, status < 500 ? status : 502, status, status))
        for (const name of toolNames(action)) {
          assert.ok(matchesGitHubToolErrorClass(name, errorClass), `${name} must recognize ${errorClass}`)
        }
        const reason = errorClass.slice(`github.${action}_http_${status}_`.length)
        assert.equal(errorClass, `github.${action}_http_${status}_${reason}`)
        assert.match(message, new RegExp(`^GitHub HTTP ${status}: ${reason}\\. .`),
          `every mapped reason needs actionable guidance: ${errorClass} -> ${message}`)
      }
    }
  })

  it("classifies timeouts, invalid GitHub responses, and unknown errors without upstream detail", () => {
    const cases: [unknown, string, RegExp][] = [
      [new DOMException(privateDetail, "TimeoutError"), "github_timeout", /GitHub timed out\. Try again shortly\.$/],
      [new z.ZodError([]), "invalid_github_response", /GitHub returned an unexpected response\. Try again shortly\.$/],
      [new TypeError(privateDetail), "unexpected_error", /Try again\.$/],
      ["not an error", "unexpected_error", /Try again\.$/],
    ]
    for (const [error, reason, guidance] of cases) {
      const { errorClass, message } = failureText("comment_on_issue", error)
      assert.equal(errorClass, `github.comment_on_issue_${reason}`)
      assert.match(message, guidance)
      assert.ok(matchesGitHubToolErrorClass("mcp__moyai__github_comment_on_issue", errorClass))
    }
  })

  it("keeps GitHubToolGuidanceError guidance while dropping GitHubApiError and runner-derived text", () => {
    const authored = failureText("open_pull_request",
      new GitHubToolGuidanceError("There are no commits to open a pull request with. Commit changes on your branch first.",
        422, "no_commits", { errorClass: "http", statusCode: 422 }))
    assert.equal(authored.errorClass, "github.open_pull_request_http_422_no_commits")
    assert.equal(authored.message,
      "GitHub HTTP 422: no_commits. There are no commits to open a pull request with. Commit changes on your branch first.")
    const upstream = failureText("submit_pr_review", new GitHubApiError(privateDetail, 422, 422, 422))
    assert.equal(upstream.errorClass, "github.submit_pr_review_http_422_validation_failed")
    assert.equal(upstream.message,
      "GitHub HTTP 422: validation_failed. GitHub rejected the request as invalid. Check the arguments against the GitHub API requirements.")
    // Runner push failures carry git output in plain GitHubAccessError messages; only the static hint may appear.
    const runnerDerived = failureText("open_pull_request",
      new GitHubAccessError(`Could not push the branch to GitHub. Git said:\n${privateDetail}`, 409, "non_fast_forward"))
    assert.equal(runnerDerived.errorClass, "github.open_pull_request_non_fast_forward")
    assert.equal(runnerDerived.message,
      "GitHub operation failed: non_fast_forward. Update your branch before opening a pull request.")
  })

  it("tells the agent a push refused while the desktop is in use cannot be retried past", () => {
    // A person in control and a handoff that waits on the user both refuse the push, and the agent has no tool
    // that waits for either, so the hint has to hold for both.
    const { errorClass, message } = failureText("open_pull_request",
      new GitHubAccessError(privateDetail, 409, "desktop_in_use"))
    assert.equal(errorClass, "github.open_pull_request_desktop_in_use")
    assert.match(message, /while a person controls the desktop or a handoff is waiting on them\./)
    assert.match(message, /until no one has control and no handoff is waiting, so repeating the call before then will not help\./)
    assert.match(message, /open it once the desktop is free\.$/)
    assert.doesNotMatch(message, /try again/i)
  })

  it("keeps a recovery hint for every reason whose plain GitHubAccessError message is withheld", () => {
    // Reasons produced by plain (non-guidance) GitHubAccessError throws on the pull request
    // and session-git paths. Their messages are withheld, so the hint map must cover them.
    const reasons = [
      ...RunnerGitPushConflictReason.options,
      "request_body_limit", "missing_objects", "runner_unreachable", "runner_unauthorized", "invalid_rebase_response",
      "workspace_inactive", "workspace_changed", "workspace_changed_before_push",
      "turn_inactive", "automation_initiator", "original_requester_unverified", "handoff_invalid",
      "app_permission_missing", "repo_outside_org", "repo_archived", "default_branch_head",
      "github_repository_mismatch", "installation_not_authorized", "base_branch_not_found",
      "github_installation_token_failed", "github_oauth_failed", "github_not_connected", "api_transport_error",
    ]
    for (const reason of reasons) {
      const { errorClass, message } = failureText("open_pull_request",
        new GitHubAccessError(`${privateDetail} (${reason})`, 409, reason))
      assert.equal(errorClass, `github.open_pull_request_${reason}`)
      assert.ok(matchesGitHubToolErrorClass("mcp__moyai__open_pull_request", errorClass))
      assert.match(message, new RegExp(`^GitHub operation failed: ${reason}\\. .`),
        `every withheld-message reason needs a recovery hint: ${reason} -> ${message}`)
    }
  })
})

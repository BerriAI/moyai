import assert from "node:assert/strict"
import { it } from "node:test"
import { absoluteGitLabHtml, changeGitLabMergeRequest, diffCounts, gitlabMergeRequestDetails, gitlabMergeState, jobState, type GitLabClient } from "./gitlab-merge-request.js"

const ORIGIN = "https://gitlab.example.com"
const PROJECT = "payments/core/api"
const KEY = `gitlab.example.com/${PROJECT}`
const SHA = "a".repeat(40)
const ref = { repo: { provider: "gitlab" as const, host: "gitlab.example.com", path: PROJECT }, number: 4 }
const base = `/projects/${encodeURIComponent(PROJECT)}`

function fakeGitLab(overrides: Record<string, unknown> = {}) {
  const calls: { path: string; token: string; method: string; body?: unknown }[] = []
  const routes: Record<string, unknown> = {
    [`${base}/merge_requests/4`]: {
      iid: 4, title: "Fix the slider", description: "Why ![shot](/uploads/abc/shot.png)", state: "opened", draft: false,
      author: { username: "alice" }, source_branch: "fix", target_branch: "main", sha: SHA,
      web_url: `${ORIGIN}/${PROJECT}/-/merge_requests/4`, detailed_merge_status: "mergeable", changes_count: "2",
    },
    [`${base}/merge_requests/4/diffs?per_page=100&page=1`]: [
      { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1,2 @@\n-x\n+y\n+z\n", new_file: false, renamed_file: false, deleted_file: false },
      { old_path: "old.ts", new_path: "new.ts", diff: "", new_file: false, renamed_file: true, deleted_file: false },
    ],
    [`${base}/merge_requests/4/pipelines?per_page=100&page=1`]: [{ id: 9, sha: SHA, status: "failed" }, { id: 8, sha: "b".repeat(40), status: "success" }],
    [`${base}/pipelines/9/jobs?per_page=100&page=1`]: [
      { id: 1, name: "test", status: "success", web_url: `${ORIGIN}/j/1` },
      { id: 2, name: "lint", status: "failed", allow_failure: true },
      { id: 3, name: "deploy", status: "running" },
    ],
    [`${base}/merge_requests/4/approvals`]: { approved_by: [{ user: { username: "bob" } }] },
    [base]: { merge_method: "ff", squash_option: "default_off", permissions: { project_access: { access_level: 40 } } },
    "/markdown": { html: '<p>Why <img src="data:image/gif;base64,x" alt="shot" class="lazy" data-src="/uploads/abc/shot.png"></p>' },
    ...overrides,
  }
  const client: GitLabClient = {
    origin: ORIGIN,
    apiError: status => new Error(`gitlab ${status}`),
    api: async (path, token, init = {}) => {
      const method = init.method ?? "GET"
      calls.push({ path, token, method, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
      if (method === "PUT") return Response.json({})
      const body = routes[path]
      if (body instanceof Response) return body.clone()
      return body === undefined ? new Response("", { status: 404 }) : Response.json(body)
    },
  }
  return { client, calls }
}

it("reads a merge request into the same shape as a GitHub pull request", async () => {
  const { client } = fakeGitLab()
  const details = await gitlabMergeRequestDetails(client, { read: "user-token", user: "user-token" }, KEY, ref)
  assert.equal(details.provider, "GitLab")
  assert.equal(details.repository, KEY)
  assert.equal(details.state, "open")
  assert.equal(details.mergeState, "ready")
  assert.deepEqual([details.additions, details.deletions, details.changedFiles], [2, 1, 2])
  assert.deepEqual(details.files.map(file => [file.path, file.status, file.from]), [["a.ts", "modified", undefined], ["new.ts", "renamed", "old.ts"]])
  // Only the pipeline for the head commit counts, and an allowed failure doesn't fail it.
  assert.deepEqual(details.checks, [
    { name: "test", state: "passed", url: `${ORIGIN}/j/1` }, { name: "lint", state: "skipped" }, { name: "deploy", state: "pending" },
  ])
  assert.deepEqual(details.reviews, [{ author: "bob", state: "approved" }])
  assert.deepEqual(details.mergeMethods, ["squash", "rebase"])
  assert.equal(details.access, "write")
  assert.ok(details.bodyHtml.includes(`src="${ORIGIN}/uploads/abc/shot.png"`))
})

it("says unknown, never passed, when GitLab won't return the pipeline or approvals", async () => {
  const { client } = fakeGitLab({ [`${base}/merge_requests/4/pipelines?per_page=100&page=1`]: undefined, [`${base}/merge_requests/4/approvals`]: undefined })
  const details = await gitlabMergeRequestDetails(client, { read: "bot-token" }, KEY, ref)
  assert.equal(details.checks, null)
  assert.equal(details.reviews, null)
  assert.equal(details.access, "not_connected")
  assert.equal(details.mergeMethods, null)
})

it("maps GitLab's merge verdicts", () => {
  assert.equal(gitlabMergeState({ draft: false, detailed_merge_status: "conflict" }), "conflicts")
  assert.equal(gitlabMergeState({ draft: false, detailed_merge_status: "need_rebase" }), "behind")
  assert.equal(gitlabMergeState({ draft: false, detailed_merge_status: "checking" }), "checking")
  assert.equal(gitlabMergeState({ draft: false, detailed_merge_status: "not_approved" }), "blocked")
  assert.equal(gitlabMergeState({ draft: true, detailed_merge_status: "mergeable" }), "draft")
  assert.deepEqual(diffCounts("--- a\n+++ b\n@@ -1,3 +1,2 @@\n+x\n-y\n-z\n"), { additions: 1, deletions: 2 })
  // Inside a hunk, "+++counter" is an added "++counter", not a file header.
  assert.deepEqual(diffCounts("@@ -1 +1 @@\n---counter\n+++counter\n"), { additions: 1, deletions: 1 })
  assert.equal(absoluteGitLabHtml('<a href="/group/x">x</a><a href="//cdn/x">y</a>', ORIGIN), `<a href="${ORIGIN}/group/x">x</a><a href="//cdn/x">y</a>`)
})

it("merges only the reviewed commit, and closes with the user's token", async () => {
  const { client, calls } = fakeGitLab()
  await changeGitLabMergeRequest(client, "user-token", ref, { repository: KEY, number: 4, action: "merge", method: "squash", headSha: SHA, commitTitle: "Fix (!4)" })
  assert.deepEqual(calls.at(-1), { path: `${base}/merge_requests/4/merge`, token: "user-token", method: "PUT", body: { sha: SHA, squash: true, squash_commit_message: "Fix (!4)" } })
  await assert.rejects(changeGitLabMergeRequest(client, "user-token", ref, { repository: KEY, number: 4, action: "merge", method: "squash", headSha: "c".repeat(40) }), /New commits/)
  await changeGitLabMergeRequest(client, "user-token", ref, { repository: KEY, number: 4, action: "close" })
  assert.deepEqual(calls.at(-1), { path: `${base}/merge_requests/4`, token: "user-token", method: "PUT", body: { state_event: "close" } })
})

it("refuses a merge GitLab is blocking", async () => {
  const { client, calls } = fakeGitLab({
    [`${base}/merge_requests/4`]: { iid: 4, title: "x", state: "opened", source_branch: "fix", target_branch: "main", sha: SHA, web_url: `${ORIGIN}/x`, detailed_merge_status: "not_approved" },
  })
  await assert.rejects(changeGitLabMergeRequest(client, "t", ref, { repository: KEY, number: 4, action: "merge", method: "merge", headSha: SHA }), /blocking/)
  assert.ok(!calls.some(call => call.method === "PUT"))
})

it("waits for a manual job unless the pipeline may skip it", () => {
  assert.equal(jobState({ status: "manual", allow_failure: false }), "pending")
  assert.equal(jobState({ status: "manual", allow_failure: true }), "skipped")
})

it("finds the head commit's pipeline on a later page", async () => {
  const { client } = fakeGitLab({
    [`${base}/merge_requests/4/pipelines?per_page=100&page=1`]: Response.json([{ id: 8, sha: "b".repeat(40), status: "success" }], { headers: { "x-next-page": "2" } }),
    [`${base}/merge_requests/4/pipelines?per_page=100&page=2`]: [{ id: 9, sha: SHA, status: "failed" }],
  })
  const details = await gitlabMergeRequestDetails(client, { read: "t" }, KEY, ref)
  assert.equal(details.checks!.length, 3)
})

it("gives no line counts for a diff GitLab leaves out, and ties its viewed mark to the commit", async () => {
  const { client } = fakeGitLab({ [`${base}/merge_requests/4/diffs?per_page=100&page=1`]: [
    { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-x\n+y\n", new_file: false, renamed_file: false, deleted_file: false },
    { old_path: "big.ts", new_path: "big.ts", diff: "", new_file: false, renamed_file: false, deleted_file: false, too_large: true },
  ] })
  const details = await gitlabMergeRequestDetails(client, { read: "t" }, KEY, ref)
  assert.deepEqual(details.files.map(file => [file.additions, file.deletions, file.sha]), [[1, 1, null], [null, null, SHA]])
  assert.deepEqual([details.additions, details.deletions], [null, null])
})

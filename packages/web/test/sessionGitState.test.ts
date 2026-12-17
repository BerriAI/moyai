import assert from "node:assert/strict"
import { it } from "node:test"
import type { SessionGitRepository } from "@commit/shared"
import { api } from "../src/v2-api"
import { currentPullRequest, draftPullRequestState, matchesPullRequest, pullRequestAction, pullRequestBase, pullRequestBranchGuard, updateGitStatus, upstreamSummary } from "../src/components/sessionGitState"

it("retries an unavailable checkout once without publishing an empty status", async t => {
  const unavailable = () => Response.json({ error: "Workspace not ready" }, { status: 409 })
  const empty = { repositories: [], truncated: false }
  const fetch = t.mock.method(globalThis, "fetch", async () => unavailable())
  fetch.mock.mockImplementationOnce(async () => Response.json(empty), 1)
  assert.deepEqual(await api.sessionGit("session"), empty)
  assert.equal(fetch.mock.callCount(), 2)

  await assert.rejects(api.sessionGit("session"), /Workspace not ready/)
  assert.equal(fetch.mock.callCount(), 4)
})

it("preserves the last successful status when a refresh fails and clears failure on retry", () => {
  const initial = { repositories: [], truncated: false, failed: false }
  const repo: SessionGitRepository = {
    path: ".", repository: "example/project", branch: "main", dirty: false, ahead: null, upstream: null, lastCommit: null,
  }
  assert.deepEqual(updateGitStatus(initial, null), { ...initial, failed: true })
  const status = updateGitStatus(initial, { repositories: [repo], truncated: true })
  const failed = updateGitStatus(status, null)
  assert.deepEqual(failed, { repositories: [repo], truncated: true, failed: true })
  assert.deepEqual(updateGitStatus(failed, { repositories: [], truncated: false }), initial)
})

it("distinguishes a missing upstream from a known ahead count", () => {
  assert.equal(upstreamSummary({ upstream: "origin/main", ahead: null } as SessionGitRepository), "Upstream gone: origin/main")
  assert.equal(upstreamSummary({ upstream: "origin/main", ahead: 0 } as SessionGitRepository), "0 commits ahead of origin/main")
  assert.equal(upstreamSummary({ upstream: null, ahead: null } as SessionGitRepository), undefined)
})

it("blocks opening a pull request from the repository's default branch or into its own base", () => {
  const guidance = "Create a feature branch and commit your changes before opening a pull request."
  const repo: SessionGitRepository = {
    path: ".", repository: "example/project", branch: "develop", defaultBranch: "develop",
    dirty: false, ahead: 0, upstream: null,
    lastCommit: { id: "a".repeat(40), subject: "Update docs", body: "" },
  }
  assert.equal(pullRequestBranchGuard(repo), guidance)
  assert.equal(pullRequestBranchGuard(repo, "release/1.0"), guidance)
  assert.equal(pullRequestBranchGuard({ ...repo, branch: "main" }), undefined)
  assert.equal(pullRequestBranchGuard({ ...repo, branch: "feature/docs" }), undefined)
  assert.equal(pullRequestBranchGuard({ ...repo, branch: "feature/docs" }, "feature/docs"), guidance)
  assert.equal(pullRequestBranchGuard({ ...repo, branch: "feature/docs" }, " develop "), undefined)
  assert.equal(pullRequestBranchGuard({ ...repo, defaultBranch: undefined }), undefined)
  assert.equal(pullRequestBranchGuard({ ...repo, defaultBranch: undefined }, " develop "), guidance)
  assert.equal(pullRequestBranchGuard({ ...repo, branch: null }), undefined)
})

it("keeps the PR link and offers an update only when the same checkout has a different commit", () => {
  const repo: SessionGitRepository = {
    path: "project", repository: "example/project", branch: "feature/docs", dirty: false, ahead: 1, upstream: "origin/main",
    lastCommit: { id: "a".repeat(40), subject: "Improve docs", body: "" },
  }
  const opened = {
    path: repo.path, repository: repo.repository, branch: repo.branch,
    commit: repo.lastCommit!.id, url: "https://github.com/example/project/pull/1",
  }
  assert.equal(pullRequestAction(repo), "Open PR")
  assert.equal(pullRequestAction({ ...repo, dirty: true }, opened), null)
  const updated = { ...repo, lastCommit: { ...repo.lastCommit!, id: "b".repeat(40) } }
  assert.equal(matchesPullRequest(updated, opened), true)
  assert.equal(pullRequestAction(updated, opened), "Update PR")
  for (const changed of [{ branch: "other" }, { repository: "example/other" }, { path: "other" }, { lastCommit: null }]) {
    assert.equal(matchesPullRequest({ ...repo, ...changed }, opened), false)
    assert.equal(pullRequestAction({ ...repo, ...changed }, opened), "Open PR")
  }
})

it("recovers the stacked PR and update action on mount without local PR state", async t => {
  const openPullRequest = { url: "https://github.com/example/project/pull/1", baseBranch: "feature/parent", commit: "a".repeat(40) }
  const repo: SessionGitRepository = {
    path: "project", repository: "example/project", branch: "feature/docs", dirty: false, ahead: 1, upstream: "origin/feature/docs",
    lastCommit: { id: "b".repeat(40), subject: "Improve docs", body: "" }, openPullRequest,
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ repositories: [repo], truncated: false }))
  const [restored] = (await api.sessionGit("session")).repositories
  assert.ok(restored)
  const opened = currentPullRequest(restored)
  assert.deepEqual(opened, { path: repo.path, repository: repo.repository, branch: repo.branch, ...openPullRequest })
  assert.equal(pullRequestAction(restored, opened), "Update PR")
  assert.equal(pullRequestBase(true, opened?.baseBranch, "feature/other"), openPullRequest.baseBranch)
  assert.equal(pullRequestBase(false, undefined, " feature/other "), "feature/other")
  assert.equal(pullRequestBase(false, undefined, " "), undefined)
})

it("keeps an open dialog attached to the live PR when refreshed status replaces local state", () => {
  const draft: SessionGitRepository = {
    path: "project", repository: "example/project", branch: "feature/docs", dirty: false, ahead: 1, upstream: "origin/feature/docs",
    lastCommit: { id: "b".repeat(40), subject: "Improve docs", body: "" },
  }
  const opened = {
    path: draft.path, repository: draft.repository, branch: draft.branch,
    url: "https://github.com/example/project/pull/1", baseBranch: "feature/parent", commit: "a".repeat(40),
  }
  assert.deepEqual(draftPullRequestState([draft], draft, opened), { repo: draft, pullRequest: opened })
  const openPullRequest = { url: opened.url, baseBranch: "feature/retargeted", commit: opened.commit }
  const refreshed = { ...draft, openPullRequest }
  assert.deepEqual(draftPullRequestState([refreshed], draft), {
    repo: refreshed, pullRequest: { ...opened, ...openPullRequest },
  })
  assert.deepEqual(draftPullRequestState([{ ...refreshed, branch: "other" }], draft), {
    repo: undefined, pullRequest: undefined,
  })
})

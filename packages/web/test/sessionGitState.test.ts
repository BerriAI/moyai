import assert from "node:assert/strict"
import { it } from "node:test"
import type { SessionGitRepository } from "@moyai/shared"
import { matchesPullRequest, pullRequestAction } from "../src/components/sessionGitState"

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

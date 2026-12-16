import type { Run, SessionGitRepository, SessionGitStatus } from "@moyai/shared"

export type GitStatusView = SessionGitStatus & { failed: boolean }

export function latestCompletedTurn(runs: Run[]) {
  return runs.find(run => Boolean(run.finishedAt))?.id
}

export function updateGitStatus(previous: GitStatusView, result: SessionGitStatus | null): GitStatusView {
  return result ? { ...result, failed: false } : { ...previous, failed: true }
}

export function upstreamSummary(repo: SessionGitRepository) {
  if (!repo.upstream) return
  return repo.ahead === null ? `Upstream gone: ${repo.upstream}` : `${repo.ahead} commits ahead of ${repo.upstream}`
}

export type OpenedPullRequest = Pick<SessionGitRepository, "path" | "repository" | "branch"> & {
  commit: string
  url: string
}

export function matchesPullRequest(repo: SessionGitRepository, opened: OpenedPullRequest) {
  return repo.path === opened.path && repo.repository.toLowerCase() === opened.repository.toLowerCase() &&
    repo.branch === opened.branch && Boolean(repo.lastCommit)
}

export function pullRequestAction(repo: SessionGitRepository, opened?: OpenedPullRequest) {
  if (!opened || !matchesPullRequest(repo, opened)) return "Open PR"
  return repo.lastCommit?.id === opened.commit ? null : "Update PR"
}

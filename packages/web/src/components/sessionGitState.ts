import type { SessionGitRepository } from "@moyai/shared"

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

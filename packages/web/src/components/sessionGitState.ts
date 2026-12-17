import type { SessionGitRepository, SessionGitStatus } from "@commit/shared"

export type GitStatusView = SessionGitStatus & { failed: boolean }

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
  baseBranch?: string
}

export function matchesPullRequest(repo: SessionGitRepository, checkout: Pick<SessionGitRepository, "path" | "repository" | "branch">) {
  return repo.path === checkout.path && repo.repository.toLowerCase() === checkout.repository.toLowerCase() &&
    repo.branch === checkout.branch && Boolean(repo.lastCommit)
}

export function currentPullRequest(repo: SessionGitRepository, opened?: OpenedPullRequest): OpenedPullRequest | undefined {
  if (opened && matchesPullRequest(repo, opened)) return opened
  if (repo.openPullRequest) {
    return { path: repo.path, repository: repo.repository, branch: repo.branch, ...repo.openPullRequest }
  }
}

export function draftPullRequestState(repositories: SessionGitRepository[], draft: SessionGitRepository, opened?: OpenedPullRequest) {
  const repo = repositories.find(repo => matchesPullRequest(repo, draft))
  return { repo, pullRequest: repo && currentPullRequest(repo, opened) }
}

export function pullRequestAction(repo: SessionGitRepository, opened?: OpenedPullRequest) {
  if (!opened || !matchesPullRequest(repo, opened)) return "Open PR"
  return repo.lastCommit?.id === opened.commit ? null : "Update PR"
}

export function pullRequestBase(updating: boolean, existingBase: string | undefined, draftBase: string) {
  return updating ? existingBase : draftBase.trim() || undefined
}

/** Mirrors the server guard in GitHubAccess.openSessionPullRequest, which rejects a head on the default branch or equal to its base. */
export function pullRequestBranchGuard(
  repo: Pick<SessionGitRepository, "branch" | "defaultBranch">, base?: string,
): string | undefined {
  if (!repo.branch) return
  if (repo.branch === (base?.trim() || repo.defaultBranch) || repo.branch === repo.defaultBranch) {
    return "Create a feature branch and commit your changes before opening a pull request."
  }
}

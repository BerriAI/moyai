import type { OpenSessionPullRequest } from "@moyai/shared"
import type { GitHubAccess, GitHubWriteMode } from "../github.js"
import type { PullRequestGateway } from "../runtime/pr-review-loop.js"
import type { GitLabProvider } from "./gitlab.js"
import { GitProviderRegistry } from "./registry.js"
import { GitHubProvider } from "./github.js"

/**
 * Sends repository-keyed calls to the provider that owns the key. GitHub keys
 * ("owner/name") go straight to GitHubAccess, exactly as before; host-qualified
 * keys go to the matching provider's facets.
 */
export class GitRouter implements PullRequestGateway {
  readonly registry: GitProviderRegistry

  constructor(readonly github: GitHubAccess, readonly gitlab?: GitLabProvider) {
    this.registry = new GitProviderRegistry([new GitHubProvider(github), ...(gitlab ? [gitlab] : [])])
  }

  private gitlabRepo(repository: string) {
    const slash = repository.indexOf("/")
    return this.gitlab && slash > 0 && this.gitlab.handlesHost(repository.slice(0, slash))
      ? this.gitlab.parseRepo(repository.slice(slash + 1)) : undefined
  }

  appSlug() { return this.github.appSlug() }
  isRegisteredGitHubLogin(login: string) { return this.github.isRegisteredGitHubLogin(login) }

  sessionPullRequestDetails(userId: string, repository: string, prNumber: number) {
    const repo = this.gitlabRepo(repository)
    return repo ? this.gitlab!.changes.details(userId, { repo, number: prNumber })
      : this.github.sessionPullRequestDetails(userId, repository, prNumber)
  }

  sessionPullRequestStatus(userId: string, repository: string, branch: string) {
    const repo = this.gitlabRepo(repository)
    return repo ? this.gitlab!.changes.forBranch(userId, repo, branch)
      : this.github.sessionPullRequestStatus(userId, repository, branch)
  }

  openSessionPullRequest(userId: string | undefined, input: OpenSessionPullRequest, push: (token: string) => Promise<void>,
    assertActive?: () => Promise<void>, mode?: GitHubWriteMode) {
    return this.gitlabRepo(input.repository)
      ? this.gitlab!.changes.open(userId, input, push, assertActive, mode)
      : this.github.openSessionPullRequest(userId, input, push, assertActive, mode)
  }

  /** Whether a watch on this repository can be delivered (its provider has a webhook secret). */
  async webhookConfigured(repository: string) {
    return this.gitlabRepo(repository) ? !!this.gitlab!.webhookSecret : this.github.connections.webhookConfigured()
  }
}

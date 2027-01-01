import type { OpenSessionPullRequest } from "@moyai/shared"
import type { GitHubAccess } from "../github.js"
import type { PullRequestGateway } from "../runtime/pr-review-loop.js"
import { GitProviderRegistry } from "./registry.js"
import { GitHubProvider } from "./github.js"
import { SessionPullRequests, type SessionGitHost } from "./session-pull-requests.js"
import type { GitProvider, WriteMode } from "./types.js"

/** Sends repository-keyed calls to the provider that owns the key. */
export class GitRouter implements PullRequestGateway {
  readonly registry: GitProviderRegistry
  private readonly sessionPullRequests?: SessionPullRequests

  /** `sessions` is the server hosting the sessions. Without it the router only answers repository-keyed calls. */
  constructor(private readonly github: GitHubAccess, others: GitProvider[] = [], sessions?: SessionGitHost) {
    this.registry = new GitProviderRegistry([new GitHubProvider(github), ...others])
    if (sessions) this.sessionPullRequests = new SessionPullRequests(sessions, this)
  }

  /** Pushing a session's branch and opening its pull request on the provider that owns the repository. */
  get pullRequests(): SessionPullRequests {
    if (!this.sessionPullRequests) throw new Error("This git router has no session host.")
    return this.sessionPullRequests
  }

  appSlug() { return this.github.appSlug() }
  isRegisteredGitHubLogin(login: string) { return this.github.isRegisteredGitHubLogin(login) }

  async sessionPullRequestDetails(userId: string, repository: string, prNumber: number) {
    const { provider, repo } = await this.registry.route(repository)
    return provider.changes.details(userId, { repo, number: prNumber })
  }

  async sessionPullRequestStatus(userId: string, repository: string, branch: string) {
    const { provider, repo } = await this.registry.route(repository)
    return provider.changes.forBranch(userId, repo, branch)
  }

  async openSessionPullRequest(userId: string | undefined, input: OpenSessionPullRequest, push: (token: string) => Promise<void>,
    assertActive?: () => Promise<void>, mode?: WriteMode) {
    return (await this.registry.route(input.repository)).provider.changes.open(userId, input, push, assertActive, mode)
  }

  /** Whether any provider can deliver watch events, so the watch tool is worth offering. */
  async webhookConfigured(): Promise<boolean> {
    if (await this.github.connections.webhookConfigured()) return true
    const others = this.registry.all().filter(provider => provider.id !== "github")
    return (await Promise.all(others.map(provider => provider.webhookSecret()))).some(Boolean)
  }
}

import type { GitHubRepository, OpenSessionPullRequest, PullRequestAction, PullRequestDetails } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"

/**
 * Provider-neutral git types. Everything above the provider layer (PR tracking,
 * session wakes, webhook routes) should speak these, and each provider only
 * translates between its own API and them.
 */
export type GitProviderId = "github" | "gitlab"

export interface RepoRef {
  provider: GitProviderId
  /** e.g. "github.com". */
  host: string
  /** "owner/name" on GitHub. Providers with nested groups keep the full path. */
  path: string
}

/** A pull request (GitHub) or merge request (GitLab) in a repository. */
export interface ChangeRef { repo: RepoRef; number: number }

export interface ChangeDetails {
  state: "open" | "closed"
  /** Set when the provider reports a closed change as merged. */
  merged?: boolean
  mergeable: boolean | null
  mergeableState: string
  headSha: string
}

export interface OpenChangeForBranch {
  url: string
  baseBranch: string
  commit: string
}

export type WriteMode = "linked-user" | "user-or-app"

/** Repository shape exposed to the web UI and the sandbox catalog. */
export type GitRepository = GitHubRepository

/** Normalized webhook event. A provider maps its own payloads to zero or more of these. */
export type GitEvent =
  | { type: "change.updated"; ref: ChangeRef; headSha: string; action: "synchronize" | "reopened" }
  | { type: "change.closed"; ref: ChangeRef; headSha: string; merged: boolean }
  | {
    type: "change.comment"; ref: ChangeRef; author: string; body: string; commitSha?: string
    /** The provider considers the author a repository member or collaborator. */
    trusted: boolean
  }
  | {
    type: "checks.completed"; repo: RepoRef; headSha: string; conclusion: string
    /** Human-readable name for wake details. */
    name: string
    /** Set when a watch may filter on this specific check name. */
    checkName?: string
    /** Changes the check ran for. Empty when the provider did not say. */
    changes: number[]
  }

export interface GitIdentity { name: string; email: string }

export interface CredentialFacet {
  /** Short-lived token that can clone or fetch the repository. */
  readToken(userId: string | undefined, repo: RepoRef): Promise<string>
  /** Token that can push the branch, or undefined when pushing it is not allowed. */
  writeToken(userId: string | undefined, repo: RepoRef, branch: string, mode?: WriteMode): Promise<string | undefined>
  /** Login the bot identity comments and commits as, so its own events can be ignored. */
  botLogin(): Promise<string | null>
  /** Commit author for this user on this provider, falling back to the bot. Without a user, the bot itself.
   *  Absent on GitHub, whose identity comes with its workspace context. */
  commitIdentity?(userId?: string): Promise<GitIdentity | undefined>
}

export interface RepositoryFacet {
  catalog(userId?: string): Promise<{ organization: string | null; repositories: GitRepository[] }>
  /** Whether a provider login belongs to a Moyai user. Untrusted authors never wake sessions. */
  isRegisteredLogin(login: string): Promise<boolean>
}

export interface ChangeFacet {
  details(userId: string, ref: ChangeRef): Promise<ChangeDetails>
  forBranch(userId: string, repo: RepoRef, branch: string): Promise<{ defaultBranch?: string; openPullRequest?: OpenChangeForBranch }>
  open(userId: string | undefined, input: OpenSessionPullRequest, push: (token: string) => Promise<void>,
    assertActive?: () => Promise<void>, mode?: WriteMode): Promise<{ url: string }>
  /** Parse a change URL this provider produced. */
  urlToRef(url: string): Promise<ChangeRef | undefined> | ChangeRef | undefined
  /** Everything the pull request panel shows, read with the user's own access where they have it. */
  review(userId: string, ref: ChangeRef): Promise<PullRequestDetails>
  /** Merge, close or reopen as the user's own linked account, never the bot or app. */
  change(userId: string, ref: ChangeRef, action: PullRequestAction): Promise<void>
}

/** User linking for providers that sign in through a plain OAuth application. */
export interface AccountFacet {
  status(userId: string): Promise<GitAccountStatus>
  authorizeUrl(user: AuthUser, origin: string): Promise<string>
  completeOAuth(code: string, state: string | undefined, user: AuthUser, origin: string): Promise<void>
  disconnect(userId: string): Promise<void>
}

export type GitAccountStatus =
  | { configured: false }
  | {
    configured: true; host: string; url: string
    oauth: boolean; bot: boolean; webhook: boolean; connected: boolean; username: string | null
  }

export interface GitProviderAdminView {
  configured: boolean
  url: string | null
  clientId: string | null
  hasClientSecret: boolean
  hasBotToken: boolean
}

export interface GitProviderAdminInput {
  url: string
  clientId?: string | null
  clientSecret?: string | null
  botToken?: string | null
}

/** Admin configuration for providers configured in Settings rather than through a GitHub App. */
export interface ProviderAdminFacet {
  settings(): Promise<GitProviderAdminView>
  saveSettings(input: GitProviderAdminInput): Promise<GitProviderAdminView>
  clearSettings(): Promise<void>
  saveWebhookSecret(secret: string | null): Promise<void>
}

export interface WebhookHeaders { [name: string]: string | string[] | undefined }

export interface WebhookFacet {
  /** Path the provider posts to, e.g. "/hooks/github". */
  readonly path: string
  verify(headers: WebhookHeaders, rawBody: Buffer | undefined, secret: string): boolean
  /** Event name from the headers, or undefined when the request is not a provider event. */
  eventName(headers: WebhookHeaders): string | undefined
  deliveryId(headers: WebhookHeaders): string | undefined
  normalize(event: string, payload: Record<string, unknown>, host?: string): Promise<GitEvent[]> | GitEvent[]
}

export interface GitRemote { origin: string; path: string; username: string }

export interface GitProvider {
  readonly id: GitProviderId
  /** Product name used in messages, e.g. "GitLab". */
  readonly label: string
  /** What the provider calls a pull request, e.g. "merge request". */
  readonly changeNoun: string
  /** Configured hostname (e.g. "github.com", "gitlab.example.com"), or null when not configured. */
  host(): Promise<string | null>
  readonly credentials: CredentialFacet
  readonly repositories: RepositoryFacet
  readonly changes: ChangeFacet
  readonly webhooks: WebhookFacet
  /** Absent on GitHub, whose App setup and linking have their own routes. */
  readonly account?: AccountFacet
  /** Absent on GitHub, whose App credentials have their own routes. */
  readonly admin?: ProviderAdminFacet
  webhookSecret(): Promise<string | null>
  /** Atomically read the configured webhook secret together with the host it belongs to. */
  webhookBinding?(): Promise<{ host: string; secret: string } | null>
  /** Repository for a path on this provider, or undefined when the path is not valid there. */
  parseRepo(path: string, host?: string): RepoRef | undefined
  /** Git smart-HTTP upstream, and the Basic auth username that goes with this provider's tokens. */
  gitRemote(repo: RepoRef): GitRemote
}

import type { GitHubRepository, OpenSessionPullRequest } from "@moyai/shared"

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

export interface CredentialFacet {
  /** Short-lived token that can clone or fetch the repository. */
  readToken(userId: string | undefined, repo: RepoRef): Promise<string>
  /** Token that can push the branch, or undefined when pushing it is not allowed. */
  writeToken(userId: string | undefined, repo: RepoRef, branch: string, mode?: WriteMode): Promise<string | undefined>
  /** Re-mint a turn's read credential from its sealed capability. */
  refresh(capability: string, repo: RepoRef): Promise<unknown>
  /** Login the bot identity comments and commits as, so its own events can be ignored. */
  botLogin(): Promise<string | null>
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
  urlToRef(url: string): ChangeRef | undefined
}

export interface WebhookHeaders { [name: string]: string | string[] | undefined }

export interface WebhookFacet {
  /** Path the provider posts to, e.g. "/hooks/github". */
  readonly path: string
  verify(headers: WebhookHeaders, rawBody: Buffer | undefined, secret: string): boolean
  /** Event name from the headers, or undefined when the request is not a provider event. */
  eventName(headers: WebhookHeaders): string | undefined
  deliveryId(headers: WebhookHeaders): string | undefined
  normalize(event: string, payload: Record<string, unknown>): GitEvent[]
}

export interface GitProvider {
  readonly id: GitProviderId
  readonly credentials: CredentialFacet
  readonly repositories: RepositoryFacet
  readonly changes: ChangeFacet
  readonly webhooks: WebhookFacet
  handlesHost(host: string): boolean
  parseRepo(path: string): RepoRef
}

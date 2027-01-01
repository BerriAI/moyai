import { trace } from "@opentelemetry/api"
import {
  RunnerGitRebaseResult,
  canUseSessionGit,
  type OpenSessionPullRequest,
  type Run,
  type RunnerGitCheckoutMismatch,
  type RunnerGitPushConflictReason,
  type Session,
  type SessionEventKind,
  type SessionGitStatus,
} from "@moyai/shared"
import type { GitHubCredentials } from "../credentials/github.js"
import { activeCredentialGrant, githubPrincipal } from "../credentials/grants.js"
import type { Store } from "../db/store.js"
import { GitHubAccessError, GitHubToolGuidanceError } from "../github.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import type { GitRouter } from "./router.js"
import type { WriteMode } from "./types.js"

/** Which repositories a run's grant lets it publish to. */
export type PullRequestScope = string[] | "legacy" | "handoff-only"

type PushConflict = (reason: RunnerGitPushConflictReason, mismatch?: RunnerGitCheckoutMismatch) => void

/**
 * What publishing a session's branch needs from the server that hosts the
 * session: its store, its credentials, and a way to reach the workspace.
 * Members that depend on late-bound server state are functions.
 */
export interface SessionGitHost {
  readonly store: Store
  credentials(): GitHubCredentials
  /** Git status of one checkout in the session workspace. */
  gitStatus(session: Session, path: string): Promise<SessionGitStatus>
  /** A git request to the session's runner. Throws GitHubAccessError for a refusal. */
  gitRequest(session: Session, path: string, init?: RequestInit, onPushConflict?: PushConflict): Promise<unknown>
  trackPullRequest(session: Session, input: OpenSessionPullRequest, url: string): Promise<void>
  emitEvent(sessionId: string, runId: string | null, kind: SessionEventKind, payload: Record<string, unknown>): Promise<unknown>
  notifyCredentialHandoff(session: Session, original: Run, message: string): Promise<void> | undefined
  /** The error for a session that cannot take a git write right now. */
  busy(): Error
}

/** Pushes a session's branch and opens its pull request on whichever git provider owns the repository. */
export class SessionPullRequests {
  constructor(private readonly host: SessionGitHost, private readonly providers: Pick<GitRouter, "openSessionPullRequest">) {}

  /** Push the branch through the session runner, rebasing onto the remote tip when it has moved. Returns the pushed commit. */
  private async pushBranch(
    session: Session,
    input: OpenSessionPullRequest,
    options: { run?: Run; mode?: WriteMode; allowRebase?: boolean; assertActive?: () => Promise<void>; span?: ReturnType<typeof trace.getActiveSpan> } = {},
  ): Promise<string> {
    const { store } = this.host
    const credentials = this.host.credentials()
    const maxRebaseRetries = options.allowRebase === false ? 0 : 2
    let commit = input.commit
    for (let attempt = 0; attempt <= maxRebaseRetries; attempt++) {
      await options.assertActive?.()
      const current = await store.getSession(session.id)
      if (!current || current.sandboxId !== session.sandboxId || current.writerEpoch !== session.writerEpoch) {
        if (!options.run) throw this.host.busy()
        throw new GitHubAccessError("Session workspace changed before push. Try again.", 409, "workspace_changed_before_push")
      }
      if (!options.run && !canUseSessionGit(current.status)) throw this.host.busy()
      let conflictReason: RunnerGitPushConflictReason | undefined
      let pushError: unknown
      try {
        await this.host.gitRequest(session, "/git/push", {
          method: "POST",
          body: JSON.stringify({
            sessionId: session.id, writerEpoch: session.writerEpoch, path: input.path,
            repository: input.repository, branch: input.branch, commit,
            relay: await credentials.gitPushRelay(session, { ...input, commit }, options.run, options.mode),
            readCapability: (await credentials.gitReadRelay(session, input.repository, options.run)).capability,
            ...(options.run ? { runId: options.run.id } : {}),
          }),
        }, (reason, mismatch) => {
          conflictReason = reason
          if (mismatch) options.span?.setAttribute("moyai.pull_request.checkout_mismatch", mismatch)
        })
        return commit
      } catch (error) {
        if (conflictReason !== "non_fast_forward" || attempt >= maxRebaseRetries) {
          if (conflictReason) options.span?.setAttribute("moyai.pull_request.push_reason", conflictReason)
          throw error
        }
        pushError = error
      }
      await options.assertActive?.()
      const beforeRebase = await store.getSession(session.id)
      if (!beforeRebase || beforeRebase.sandboxId !== session.sandboxId || beforeRebase.writerEpoch !== session.writerEpoch) {
        if (!options.run) throw this.host.busy()
        throw new GitHubAccessError("Session workspace changed before rebase. Try again.", 409, "workspace_changed_before_push")
      }
      if (!options.run && !canUseSessionGit(beforeRebase.status)) throw this.host.busy()
      let rebased: unknown
      try {
        rebased = await this.host.gitRequest(session, "/git/rebase", {
          method: "POST",
          body: JSON.stringify({
            sessionId: session.id, writerEpoch: session.writerEpoch, path: input.path,
            repository: input.repository, branch: input.branch, commit,
            relay: await credentials.gitReadRelay(session, input.repository, options.run),
            ...(options.run ? { runId: options.run.id } : {}),
          }),
        }, reason => { options.span?.setAttribute("moyai.pull_request.push_reason", reason) })
      } catch (rebaseError) {
        // Older runners without /git/rebase return 404 with no repository error; preserve the original non-fast-forward conflict.
        if (rebaseError instanceof GitHubAccessError && rebaseError.statusCode === 404 && !rebaseError.message.includes("repository")) {
          options.span?.setAttribute("moyai.pull_request.push_reason", "non_fast_forward")
          throw pushError
        }
        throw rebaseError
      }
      const parsed = RunnerGitRebaseResult.safeParse(rebased)
      if (!parsed.success) {
        throw new GitHubAccessError("The session workspace returned an invalid rebase response.", 502, "invalid_rebase_response")
      }
      commit = parsed.data.commit
      options.span?.setAttribute("moyai.pull_request.rebased", true)
    }
    return commit
  }

  /** Browser path: the session owner opens a pull request from the Workspace panel. */
  async open(session: Session, input: OpenSessionPullRequest) {
    const { repositories } = await this.host.gitStatus(session, input.path)
    const repo = repositories.find(item => item.path === input.path)
    if (!repo || repo.repository !== input.repository || repo.branch !== input.branch || repo.lastCommit?.id !== input.commit) {
      throw new GitHubAccessError("The checkout changed or is not active. Refresh its Git status and try again.", 409)
    }
    let pushedCommit = input.commit
    const opened = await this.providers.openSessionPullRequest(session.userId, input, async () => {
      pushedCommit = await this.pushBranch(session, input)
    })
    await this.host.trackPullRequest(session, { ...input, commit: pushedCommit }, opened.url).catch(() => {})
    return opened
  }

  /**
   * Agent-initiated PR path: called from the open_pull_request MCP tool during an active run.
   * Does not require idle/failed session status — the agent IS the running turn.
   * Fences: sandbox and writer epoch must match the run's binding; session must have an active sandbox.
   */
  async openFromRun(run: Run, input: OpenSessionPullRequest & { asOriginalRequester?: false }): Promise<{ url: string }>
  async openFromRun(run: Run, input: OpenSessionPullRequest, scope?: PullRequestScope): Promise<{ url: string } | { code: "credential_handoff_required"; actionId: string }>
  async openFromRun(run: Run, input: OpenSessionPullRequest, scope?: PullRequestScope) {
    const { store } = this.host
    const credentials = this.host.credentials()
    const span = trace.getActiveSpan()
    span?.setAttribute("moyai.pull_request.stage", "prepare")
    const session = await store.getSession(run.sessionId)
    if (!session || !session.sandboxId || !session.sandboxEndpoint) {
      throw new GitHubAccessError("Session workspace is not active.", 409, "workspace_inactive")
    }
    if (!run.sandboxId || run.sandboxId !== session.sandboxId || run.writerEpoch !== session.writerEpoch) {
      throw new GitHubAccessError("Session workspace has changed. Commit on the current branch and try again.", 409, "workspace_changed")
    }
    if (!run.initiatorUserId || run.initiatorSource === "delegation" || (run.initiatorSource === "automation" && !await githubPrincipal(store, run))) throw new GitHubAccessError("A linked user must start a new turn to open a pull request.", 403, "automation_initiator")
    const binding = { runId: run.id, sessionId: session.id, userId: run.initiatorUserId,
      writerEpoch: run.writerEpoch, sandboxId: run.sandboxId, expires: Date.parse(run.startedAt) + RUN_CREDENTIAL_TTL_MS, renews: true as const }
    const assertActive = async () => {
      if (!await activeCredentialGrant(store, binding)) throw new GitHubAccessError("This turn is no longer active.", 403, "turn_inactive")
    }
    await assertActive()
    if (Array.isArray(scope) && !scope.some(repo => repo.toLowerCase() === input.repository.toLowerCase())) {
      throw new GitHubAccessError("This repository is outside the run's GitHub grant.", 403, "repo_outside_grant")
    }
    if (scope === "legacy" && input.handoffId) throw new GitHubToolGuidanceError("Start a fresh turn to approve a repository-scoped handoff.", 403, "legacy_handoff_grant")
    if (input.asOriginalRequester && !input.handoffId) {
      const original = await credentials.originalRequester(session.id)
      if (!original?.initiatorUserId) throw new GitHubAccessError("The original requester could not be verified.", 403, "original_requester_unverified")
      if (original.initiatorUserId !== run.initiatorUserId) {
        if (scope === "legacy") throw new GitHubToolGuidanceError("Start a fresh turn to request a repository-scoped handoff.", 403, "legacy_handoff_grant")
        if (!input.baseBranch) throw new GitHubAccessError("Specify the exact base branch before requesting a handoff.", 422, "handoff_missing_base_branch")
        const action = await credentials.requestPullRequestHandoff(run, original, input)
        if (!action.pending) throw new GitHubAccessError("This handoff is invalid or already used.", 403, "handoff_invalid")
        const message = `To approve opening the pull request for ${input.repository} (${input.branch} → ${input.baseBranch}, ${input.commit}), the original requester must send a fresh message: approve pr ${action.id}`
        if (action.created) {
          await this.host.emitEvent(session.id, run.id, "status", { code: "credential_handoff_required", message })
        }
        await this.host.notifyCredentialHandoff(session, original, message)?.catch(() => {})
        return { code: "credential_handoff_required" as const, actionId: action.id }
      }
    }
    if (scope === "handoff-only") throw new GitHubToolGuidanceError("This turn can only request a handoff to the original requester. Retry with asOriginalRequester: true and an explicit baseBranch.", 403, "handoff_only_turn")
    const approvedHandoff = Boolean(input.handoffId)
    if (input.handoffId) {
      const consumed = await credentials.consumePullRequest(run, input.handoffId, input)
      if (!consumed) throw new GitHubAccessError("This handoff is invalid, expired, or already used.", 403, "handoff_invalid")
      input = consumed
    }
    const mode = scope === "legacy" ? "linked-user" : "user-or-app"
    let pushedCommit = input.commit
    const opened = await credentials.openPullRequest(run, { ...input, updateExisting: true }, async () => {
      await assertActive()
      span?.setAttribute("moyai.pull_request.stage", "push")
      pushedCommit = await this.pushBranch(session, input, { run, mode, allowRebase: !approvedHandoff, assertActive, span })
      span?.setAttribute("moyai.pull_request.stage", "publish")
    }, assertActive, mode)
    if (run.initiatorUserId === session.userId) await this.host.trackPullRequest(session, { ...input, commit: pushedCommit }, opened.url).catch(() => {})
    return opened
  }
}

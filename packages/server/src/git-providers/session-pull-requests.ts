import type { trace } from "@opentelemetry/api"
import {
  RunnerGitRebaseResult,
  canUseSessionGit,
  type OpenSessionPullRequest,
  type Run,
  type RunnerGitCheckoutMismatch,
  type RunnerGitPushConflictReason,
  type Session,
  type SessionGitStatus,
} from "@moyai/shared"
import type { GitHubCredentials } from "../credentials/github.js"
import type { Store } from "../db/store.js"
import { GitHubAccessError } from "../github.js"
import type { GitRouter } from "./router.js"
import type { WriteMode } from "./types.js"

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
  /** The error for a session that cannot take a git write right now. */
  busy(): Error
}

/** Pushes a session's branch and opens its pull request on whichever git provider owns the repository. */
export class SessionPullRequests {
  constructor(private readonly host: SessionGitHost, private readonly providers: Pick<GitRouter, "openSessionPullRequest">) {}

  /** Push the branch through the session runner, rebasing onto the remote tip when it has moved. Returns the pushed commit. */
  async pushBranch(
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
}

import { setTimeout as sleep } from "node:timers/promises"
import type { OpenSessionPullRequest, Session } from "@moyai/shared"
import type { WatchEvent } from "./session-wakes.js"
import type { SessionPullRequest, Store } from "../db/store.js"
import { githubWebhooks } from "../git-providers/github.js"
import { repoKey, type GitProviderRegistry } from "../git-providers/registry.js"
import type { ChangeRef, GitEvent, GitProviderId } from "../git-providers/types.js"

const DETAIL_CHAR_LIMIT = 4_000
// GitHub only redelivers webhooks on request, so transient failures retry in-process first.
const RETRY_DELAYS_MS = [250, 1_000]

export interface PullRequestDetails {
  state: "open" | "closed"
  mergeable: boolean | null
  mergeableState: string
  headSha: string
  /** Set when the provider reports a closed change as merged. */
  merged?: boolean
}

/** GitHub operations used by PR tracking and explicit watches. */
export interface PullRequestGateway {
  appSlug(): Promise<string | null>
  isRegisteredGitHubLogin(login: string): Promise<boolean>
  sessionPullRequestDetails(userId: string, repository: string, prNumber: number): Promise<PullRequestDetails>
}

interface ProviderGateway {
  botLogin(): Promise<string | null>
  isRegisteredLogin(login: string): Promise<boolean>
  details(userId: string, ref: ChangeRef): Promise<PullRequestDetails>
}

function excerpt(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > DETAIL_CHAR_LIMIT ? `${trimmed.slice(0, DETAIL_CHAR_LIMIT)}…` : trimmed
}

/** Track session PRs/MRs and forward normalized git provider events to explicit watches. */
export class PullRequestEvents {
  constructor(
    private readonly store: Store,
    private readonly github: PullRequestGateway,
    private readonly options: {
      retryDelaysMs?: readonly number[]
      notify?: (event: WatchEvent) => Promise<Set<string>>
      /** Non-GitHub providers. GitHub goes through the gateway so existing wiring is unchanged. */
      providers?: GitProviderRegistry
      /** Runs once per tracked PR, after the delivery that first records its merge. */
      onMerged?: (pr: SessionPullRequest) => Promise<void>
    } = {},
  ) {}

  private async withRetries<T>(operation: () => Promise<T>): Promise<T> {
    for (const delay of this.options.retryDelaysMs ?? RETRY_DELAYS_MS) {
      try {
        return await operation()
      } catch {
        await sleep(delay)
      }
    }
    return operation()
  }

  async trackPullRequest(session: Session, input: OpenSessionPullRequest, url: string): Promise<void> {
    const resolved = await this.options.providers?.resolve(input.repository)
    const change = await resolved?.provider.changes.urlToRef(url)
    const prNumber = change?.number ?? Number(/\/pull\/(\d+)$/.exec(url)?.[1])
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return
    await this.store.upsertSessionPullRequest({
      repository: input.repository,
      prNumber,
      sessionId: session.id,
      branch: input.branch,
      headSha: input.commit,
      status: "open",
    })
  }

  /** GitHub entry point, kept for callers that pass raw GitHub payloads. */
  async handleWebhook(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean }> {
    return this.handleEvents(await githubWebhooks.normalize(event, payload), eventId)
  }

  async handleEvents(events: GitEvent[], deliveryId: string): Promise<{ handled: boolean }> {
    let handled = false
    for (const event of events) {
      if ((await this.handleEvent(event, deliveryId)).handled) handled = true
    }
    return { handled }
  }

  private gateway(provider: GitProviderId): ProviderGateway {
    if (provider === "github") {
      const github = this.github
      return {
        botLogin: async () => {
          const slug = await github.appSlug()
          return slug ? `${slug}[bot]` : null
        },
        isRegisteredLogin: login => github.isRegisteredGitHubLogin(login),
        details: (userId, ref) => github.sessionPullRequestDetails(userId, repoKey(ref.repo), ref.number),
      }
    }
    const found = this.options.providers?.get(provider)
    if (!found) throw new Error(`Git provider ${provider} is not configured.`)
    return {
      botLogin: () => found.credentials.botLogin(),
      isRegisteredLogin: login => found.repositories.isRegisteredLogin(login),
      details: (userId, ref) => found.changes.details(userId, ref),
    }
  }

  private handleEvent(event: GitEvent, deliveryId: string): Promise<{ handled: boolean }> {
    switch (event.type) {
      case "change.closed":
        return this.onClosed(event, deliveryId)
      case "change.updated":
        return this.onUpdated(event)
      case "change.comment":
        return this.onComment(event, deliveryId)
      case "checks.completed":
        return this.onCheck(event, deliveryId)
    }
  }

  private async onClosed(event: Extract<GitEvent, { type: "change.closed" }>, deliveryId: string): Promise<{ handled: boolean }> {
    const repository = repoKey(event.ref.repo)
    const prNumber = event.ref.number
    let row = await this.store.getSessionPullRequest(repository, prNumber)
    // A merge is final. A delayed ordinary close may already have been superseded
    // by a reopen. Keep its verification due until the watch worker can reach the provider.
    if (event.merged) {
      while (row && row.status !== "merged") {
        // Only the delivery that wins the transition announces the merge.
        const merged = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
          status: "merged", headSha: event.headSha, closeCheckAt: null,
        }, row)
        if (merged) {
          await this.options.onMerged?.(merged).catch(() => {})
          row = merged
        } else row = await this.store.getSessionPullRequest(repository, prNumber)
      }
    } else {
      while (row && row.status !== "merged") {
        const queued = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
          closeCheckAt: new Date().toISOString(),
        }, row)
        if (queued) return { handled: true }
        row = await this.store.getSessionPullRequest(repository, prNumber)
      }
    }
    // A PR opened outside Moyai can have watches but no tracking row.
    const watching = await this.options.notify?.({
      event: event.merged || row?.status === "merged" ? "closed" : "verify_closed",
      repository, prNumber, detail: "", deliveryId,
    })
    return { handled: !!row || !!watching?.size }
  }

  private async onUpdated(event: Extract<GitEvent, { type: "change.updated" }>): Promise<{ handled: boolean }> {
    const row = await this.store.getSessionPullRequest(repoKey(event.ref.repo), event.ref.number)
    if (!row) return { handled: false }
    const headSha = event.headSha
    const gateway = this.gateway(event.ref.repo.provider)
    for (let current: SessionPullRequest | null = row; current && current.status !== "merged";
      current = await this.store.getSessionPullRequest(row.repository, row.prNumber)) {
      const session = await this.store.getSession(current.sessionId)
      if (!session) return { handled: false }
      const repo = event.ref.repo.provider === "github" ? { ...event.ref.repo, path: row.repository } : event.ref.repo
      const ref: ChangeRef = { repo, number: row.prNumber }
      const details = await this.withRetries(() => gateway.details(session.userId, ref))
      if (details.state !== "open" || details.headSha !== headSha) return { handled: false }
      const updated = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
        headSha, status: headSha === current.headSha && current.status === "clean" ? "clean" : "open", closeCheckAt: null,
      }, current)
      if (!updated) continue
      return { handled: true }
    }
    return { handled: false }
  }

  private async onComment(event: Extract<GitEvent, { type: "change.comment" }>, deliveryId: string): Promise<{ handled: boolean }> {
    if (!event.trusted) return { handled: false }
    const gateway = this.gateway(event.ref.repo.provider)
    const bot = await gateway.botLogin().catch(() => null)
    if (bot && event.author === bot) return { handled: false }
    if (!await gateway.isRegisteredLogin(event.author)) return { handled: false }
    const detail = `${event.author} commented:\n${excerpt(event.body)}`
    const watching = await this.options.notify?.({
      event: "pr_comment", repository: repoKey(event.ref.repo), prNumber: event.ref.number, head: event.commitSha, detail, deliveryId,
    })
    return { handled: !!watching?.size }
  }

  private async onCheck(event: Extract<GitEvent, { type: "checks.completed" }>, deliveryId: string): Promise<{ handled: boolean }> {
    let watched = false
    const detail = `CI check "${event.name}" concluded ${event.conclusion} on commit ${event.headSha}.`
    const numbers = event.changes.length ? event.changes : [undefined]
    for (const number of numbers) {
      const watching = await this.options.notify?.({
        event: "ci_completed", repository: repoKey(event.repo), prNumber: number,
        checkName: event.checkName, head: event.headSha, detail, deliveryId,
      })
      if (watching?.size) watched = true
    }
    return { handled: watched }
  }
}

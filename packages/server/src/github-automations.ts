import type { Automation } from "@moyai/shared"
import type { Store } from "./db/store.js"

type Payload = Record<string, unknown>

const record = (value: unknown): Payload | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : undefined
const text = (value: unknown) => typeof value === "string" && value ? value : undefined
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

/** The repository a GitHub App event belongs to, in lowercase owner/name form. */
export function githubEventRepository(body: Payload) {
  return text(record(body.repository)?.full_name)?.toLowerCase()
}

/**
 * Whether a GitHub event starts this automation. The filter's eventType is a
 * comma-separated list of `event` or `event.action` names, for example
 * "pull_request.opened, pull_request_review". No eventType matches every event.
 */
export function matchesGitHubTrigger(auto: Automation, event: string, body: Payload): boolean {
  if (!auto.enabled || auto.triggerType !== "webhook" || auto.webhookProvider !== "github") return false
  const repository = auto.triggerFilter?.repository?.toLowerCase()
  if (!repository || repository !== githubEventRepository(body)) return false
  const wanted = auto.triggerFilter?.eventType?.split(",").map(value => value.trim().toLowerCase()).filter(Boolean) ?? []
  const action = text(body.action)?.toLowerCase()
  const name = event.toLowerCase()
  return !wanted.length || wanted.includes(name) || (!!action && wanted.includes(`${name}.${action}`))
}

/** A compact, untrusted description of the event for the run's prompt. */
export function githubEventContext(event: string, body: Payload): string {
  const pr = record(body.pull_request)
  const issue = record(body.issue)
  const check = record(body.check_run) ?? record(body.check_suite)
  const review = record(body.review)
  const comment = record(body.comment)
  const checkPrs = Array.isArray(check?.pull_requests)
    ? check.pull_requests.map(item => positive(record(item)?.number)).filter((n): n is number => n !== undefined) : []
  const number = positive(pr?.number) ?? (record(issue?.pull_request) ? positive(issue?.number) : undefined)
  const fields = {
    event: text(body.action) ? `${event}.${text(body.action)}` : event,
    repository: text(record(body.repository)?.full_name),
    sender: text(record(body.sender)?.login),
    pullRequest: number,
    author: text(record(pr?.user)?.login) ?? text(record(issue?.user)?.login),
    authorAssociation: text(pr?.author_association) ?? text(issue?.author_association),
    issue: number === undefined ? positive(issue?.number) : undefined,
    headSha: text(record(pr?.head)?.sha) ?? text(check?.head_sha),
    checkPullRequests: checkPrs.length ? checkPrs : undefined,
    check: check ? { name: text(check.name) ?? text(record(check.app)?.name), conclusion: text(check.conclusion) } : undefined,
    review: review ? { author: text(record(review.user)?.login), state: text(review.state), commit: text(review.commit_id) } : undefined,
    comment: comment ? { author: text(record(comment.user)?.login), url: text(comment.html_url) } : undefined,
    url: text(pr?.html_url) ?? text(issue?.html_url) ?? text(check?.html_url),
  }
  return JSON.stringify(fields)
}

export interface GitHubAutomationDeps {
  store: Pick<Store, "listAutomations">
  trigger: (auto: Automation, context: string) => Promise<string | null>
  /** Repositories the automation owner can see through Moyai, as owner/name. */
  repositories: (ownerId: string) => Promise<string[]>
  /** The Moyai GitHub App's own login, e.g. "litellm-moyai[bot]". */
  appLogin: () => Promise<string | null>
  log?: (error: unknown, automationId: string) => void
}

/**
 * Starts the automations subscribed to a GitHub App event. Runs only for owners
 * who can see the repository, and never for events the App itself caused, so a
 * bot that approves or comments cannot trigger itself.
 */
export async function dispatchGitHubAutomations(deps: GitHubAutomationDeps, event: string, body: Payload): Promise<string[]> {
  const repository = githubEventRepository(body)
  if (!repository) return []
  const matching = (await deps.store.listAutomations()).filter(auto => matchesGitHubTrigger(auto, event, body))
  if (!matching.length) return []
  const sender = text(record(body.sender)?.login)?.toLowerCase()
  // Fail closed: without the App's login, its own events cannot be told apart.
  const app = (await deps.appLogin().catch(() => null))?.toLowerCase()
  if (!app || sender === app) return []

  const context = githubEventContext(event, body)
  const visible = new Map<string, Promise<boolean>>()
  const canSee = (ownerId: string) => {
    let check = visible.get(ownerId)
    if (!check) {
      check = deps.repositories(ownerId)
        .then(list => list.some(name => name.toLowerCase() === repository))
        .catch(() => false)
      visible.set(ownerId, check)
    }
    return check
  }
  const started: string[] = []
  for (const auto of matching) {
    if (!await canSee(auto.ownerId)) continue
    try {
      const sessionId = await deps.trigger(auto, context)
      if (sessionId) started.push(sessionId)
    } catch (error) {
      deps.log?.(error, auto.id)
    }
  }
  return started
}

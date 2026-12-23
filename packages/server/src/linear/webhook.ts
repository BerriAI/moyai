import { createHmac, timingSafeEqual } from "node:crypto"

/** Linear asks receivers to reject deliveries more than a minute old. */
const MAX_SKEW_MS = 60_000

/**
 * Checks `Linear-Signature` (hex HMAC-SHA256 of the raw body with the webhook
 * signing secret), then that `webhookTimestamp` is within a minute.
 */
export function verifyLinearWebhook(rawBody: Buffer, signature: unknown, secret: string, now = Date.now()): boolean {
  if (typeof signature !== "string" || !/^[0-9a-f]+$/i.test(signature)) return false
  const expected = createHmac("sha256", secret).update(rawBody).digest()
  const received = Buffer.from(signature, "hex")
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return false
  try {
    const { webhookTimestamp } = JSON.parse(rawBody.toString("utf8")) as { webhookTimestamp?: unknown }
    return typeof webhookTimestamp === "number" && Math.abs(now - webhookTimestamp) <= MAX_SKEW_MS
  } catch {
    return false
  }
}

export interface LinearIssueRef {
  id: string
  identifier: string
  title: string
  url?: string
}

interface EventBase {
  organizationId: string
  agentSessionId: string
  issue?: LinearIssueRef
  /** Who delegated, mentioned or prompted, for the audit trail. */
  requester?: string
  /** Their Linear user ID, for matching them to a Moyai user. */
  requesterId?: string
}

export type LinearAgentEvent =
  /** Someone delegated an issue to the agent or mentioned it. */
  | EventBase & { kind: "created"; promptContext: string }
  /** Someone replied in the agent session. */
  | EventBase & { kind: "prompted"; activityId: string; body: string }
  /** Someone chose "Stop" in the agent session. */
  | EventBase & { kind: "stop"; activityId: string }

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined

function issueRef(value: unknown): LinearIssueRef | undefined {
  const issue = record(value)
  const id = text(issue?.id)
  if (!issue || !id) return undefined
  return { id, identifier: text(issue.identifier) ?? id, title: text(issue.title) ?? "", ...(text(issue.url) && { url: text(issue.url) }) }
}

/** Turns an `AgentSessionEvent` webhook body into an agent event. Other webhook types are ignored. */
export function parseLinearAgentEvent(body: unknown): LinearAgentEvent | undefined {
  const payload = record(body)
  if (payload?.type !== "AgentSessionEvent") return undefined
  const session = record(payload.agentSession)
  const organizationId = text(payload.organizationId) ?? text(session?.organizationId)
  const agentSessionId = text(session?.id)
  if (!organizationId || !agentSessionId) return undefined
  const creator = record(session?.creator)
  const base: EventBase = {
    organizationId, agentSessionId,
    ...(issueRef(session?.issue) && { issue: issueRef(session?.issue) }),
    ...(text(creator?.name) && { requester: text(creator?.name) }),
    ...(text(creator?.id) && { requesterId: text(creator?.id) }),
  }
  if (payload.action === "created") {
    const comment = record(session?.comment)
    const promptContext = text(payload.promptContext) ?? text(comment?.body) ?? base.issue?.title ?? ""
    return { ...base, kind: "created", promptContext }
  }
  if (payload.action === "prompted") {
    const activity = record(payload.agentActivity)
    const activityId = text(activity?.id) ?? `${agentSessionId}:${String(payload.webhookTimestamp ?? "")}`
    if (activity?.signal === "stop") return { ...base, kind: "stop", activityId }
    const content = record(activity?.content)
    const prompt = text(content?.body) ?? text(activity?.body)
    const user = record(activity?.user)
    // Only the person who wrote this reply counts here, never whoever started the thread.
    const { requesterId: _creator, ...rest } = base
    const writer = text(user?.id) ?? text(activity?.userId)
    return prompt
      ? { ...rest, kind: "prompted", activityId, body: prompt, ...(text(user?.name) && { requester: text(user?.name) }), ...(writer && { requesterId: writer }) }
      : undefined
  }
  return undefined
}

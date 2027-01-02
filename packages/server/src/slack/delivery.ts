import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import { deliverOnce as deliverOnceVia, type AgentChatDeliveryPolicy, DeliveryError, UnpublishedDeliveryError, digestOf } from "../agentchat/delivery.js"
import { WorkspaceError } from "../workspace/messages.js"

export { DeliveryError, UnpublishedDeliveryError, digestOf }
export type Receipt = { channel: string; ts?: string; fileId?: string }

const retryable = ["internal_error", "fatal_error", "request_timeout", "service_unavailable", "timeout"]

export const slackDeliveryPolicy: AgentChatDeliveryPolicy = {
  name: "Slack",
  rejected: error => error instanceof WebAPIRateLimitedError
    || (error instanceof WebAPIPlatformError && !retryable.includes(error.data.error)),
  rejection: error => error instanceof WebAPIPlatformError && error.data.error !== "missing_scope"
    ? error.data.error === "msg_too_long"
      ? "Slack rejected this message because it was too long. Shorten it or send a file."
      : "Slack rejected this action. Check the destination and app permissions."
    : undefined,
}

export function definitelyRejected(error: unknown) {
  return error instanceof UnpublishedDeliveryError || (error instanceof WorkspaceError && error.statusCode === 403)
    || slackDeliveryPolicy.rejected(error)
}

/** Set once the agent's own progress update reached Slack during a run. */
export const updateSentKey = (runId: string) => `slack:turn:${runId}:update`

// Native messages and explicit MCP posts use separate IDs but share the
// same rule for distinguishing a rejection from an uncertain delivery.
export function deliverOnce(
  store: Store, box: SecretBox, key: string, payload: object, send: () => Promise<Receipt>,
  beforeSend?: () => Promise<void>,
): Promise<Receipt> {
  return deliverOnceVia(slackDeliveryPolicy, store, box, key, payload, send, beforeSend)
}

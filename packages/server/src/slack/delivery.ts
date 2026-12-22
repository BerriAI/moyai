import { createHash } from "node:crypto"
import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"

export type Receipt = { channel: string; ts?: string; fileId?: string }
type Delivery = { digest: string; receipt?: Receipt }
export class DeliveryError extends WorkspaceError {}
export class DeliveryConflict extends WorkspaceError {}
export class UnpublishedDeliveryError extends WorkspaceError {}
const unknownDelivery = () => new DeliveryError("Delivery is unconfirmed. Check Slack before sending again.", 409)

export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function definitelyRejected(error: unknown) {
  return error instanceof UnpublishedDeliveryError || (error instanceof WorkspaceError && error.statusCode === 403) ||
    error instanceof WebAPIRateLimitedError || (error instanceof WebAPIPlatformError
      && !["internal_error", "fatal_error", "request_timeout", "service_unavailable", "timeout"].includes(error.data.error))
}

// Native messages and explicit MCP posts use separate IDs but share the
// same rule for distinguishing a rejection from an uncertain delivery.
export async function deliverOnce(
  store: Store, box: SecretBox, key: string, payload: object, send: () => Promise<Receipt>,
  beforeSend?: () => Promise<void>,
): Promise<Receipt> {
  const digest = digestOf(payload)
  let previous: Receipt | undefined
  await store.updateGatewayGrant(key, async raw => {
    if (!raw) return box.seal(key, { digest })
    const attempt = box.open<Delivery>(key, raw)
    if (attempt?.digest !== digest) throw new DeliveryConflict("A Slack request ID was reused for another action.")
    if (!attempt.receipt) throw unknownDelivery()
    previous = attempt.receipt
    return raw
  })
  if (previous) return previous
  // The claim can wait on another worker. Recheck authority after that wait.
  // No request reached Slack if this check failed, so a retry is safe.
  try {
    await beforeSend?.()
  } catch (error) {
    await store.updateGatewayGrant(key, async () => null)
    throw error
  }
  const receipt = await send().catch(async error => {
    // A rejected request is safe to retry. Timeouts and server failures are ambiguous.
    if (definitelyRejected(error)) {
      await store.updateGatewayGrant(key, async () => null)
      if (error instanceof WebAPIPlatformError && error.data.error !== "missing_scope") {
        throw new DeliveryError(error.data.error === "msg_too_long"
          ? "Slack rejected this message because it was too long. Shorten it or send a file."
          : "Slack rejected this action. Check the destination and app permissions.")
      }
      throw error
    }
    throw unknownDelivery()
  })
  await store.updateGatewayGrant(key, async () => box.seal(key, { digest, receipt }))
    .catch(() => { throw unknownDelivery() })
  return receipt
}

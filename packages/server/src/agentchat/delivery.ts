import { createHash } from "node:crypto"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"

/**
 * How a surface tells a rejected send (safe to retry) from an uncertain one
 * (might have been delivered). AgentChatSurface builds this from its hooks.
 */
export interface AgentChatDeliveryPolicy {
  /** Shown in errors, for example "Slack". */
  name: string
  rejected(error: unknown): boolean
  /** A friendlier error for a rejection, or undefined to rethrow the original. */
  rejection?(error: unknown): string | undefined
}

export class DeliveryError extends WorkspaceError {}
export class DeliveryConflict extends WorkspaceError {}
export class UnpublishedDeliveryError extends WorkspaceError {}

type Delivery<R> = { digest: string; receipt?: R }

export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

/**
 * Sends at most once per key. A send that the surface definitely rejected is
 * released for a retry. An uncertain one (timeout, server error) keeps its
 * claim so a retry cannot post the same message twice.
 */
export async function deliverOnce<R extends object>(
  policy: AgentChatDeliveryPolicy,
  store: Store, box: SecretBox, key: string, payload: object, send: () => Promise<R>,
  beforeSend?: () => Promise<void>,
): Promise<R> {
  const unknownDelivery = () => new DeliveryError(`Delivery is unconfirmed. Check ${policy.name} before sending again.`, 409)
  const digest = digestOf(payload)
  let previous: R | undefined
  await store.updateGatewayGrant(key, async raw => {
    if (!raw) return box.seal(key, { digest })
    const attempt = box.open<Delivery<R>>(key, raw)
    if (attempt?.digest !== digest) throw new DeliveryConflict(`A ${policy.name} request ID was reused for another action.`)
    if (!attempt.receipt) throw unknownDelivery()
    previous = attempt.receipt
    return raw
  })
  if (previous) return previous
  // The claim can wait on another worker. Recheck authority after that wait.
  // Nothing reached the surface if this check failed, so a retry is safe.
  try {
    await beforeSend?.()
  } catch (error) {
    await store.updateGatewayGrant(key, async () => null)
    throw error
  }
  const receipt = await send().catch(async error => {
    // A rejected request is safe to retry. Timeouts and server failures are ambiguous.
    if (error instanceof UnpublishedDeliveryError || (error instanceof WorkspaceError && error.statusCode === 403)
      || policy.rejected(error)) {
      await store.updateGatewayGrant(key, async () => null)
      const message = policy.rejection?.(error)
      if (message) throw new DeliveryError(message)
      throw error
    }
    throw unknownDelivery()
  })
  await store.updateGatewayGrant(key, async () => box.seal(key, { digest, receipt }))
    .catch(() => { throw unknownDelivery() })
  return receipt
}

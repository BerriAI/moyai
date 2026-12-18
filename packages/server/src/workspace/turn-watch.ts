import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SecretBox } from "./messages.js"
import type { Destination } from "./delivery-reply.js"

export async function watchTurn(tx: Store, box: SecretBox, runId: string, watch: Destination) {
  const key = `${watch.provider ?? "slack"}:turn:${runId}:watch`
  await tx.updateGatewayGrant(key, async () => box.seal(key, watch))
}

// An automatic continuation has no incoming event. Reuse only the originating
// signed mention. Delivery still rechecks linkage, app identity and membership.
// admitTask rejects a prepared Slack child without a live parent run. A
// private start must never fall back to the last thread this bot saw.
export async function workspaceContinuation(store: Store, box: SecretBox, parent: Session, parentRunId?: string, scheduled?: string) {
  const managedBotId = parent.botId
  if ((!managedBotId && !scheduled) || parent.isBotChat || parent.taskKey || !parentRunId) return
  const origin = (await store.turnStart(parent.id, parentRunId))?.source as Record<string, string> | undefined
  if ((origin?.kind !== "slack" && origin?.kind !== "teams") || !origin.linkId || !origin.channel || !origin.senderId || origin.ownerId) return
  if (origin.delivery !== "thread" || !origin.threadTs) {
    if (managedBotId || origin.delivery !== "dm" || (origin.kind === "slack" && !origin.channel.startsWith("D"))) return
  }
  // Never replay a file grant or a participant's message as an automatic request.
  const { kind, channel, senderId, linkId, threadTs, delivery, botUserId, ts, serviceUrl } = origin
  const source = { kind, channel, senderId, linkId, delivery, botUserId, ts, ...(serviceUrl && { serviceUrl }), ...(threadTs ? { threadTs } : {}) }
  const key = `${kind}:workspace`
  const settings = box.open<{ installation: string; clientId: string; botUserId?: string; botToken?: string }>(key, await store.getGatewayGrant(key))
  if (!settings || (kind === "slack" && !settings.botToken)) return
  if (kind === "teams" && (managedBotId || botUserId !== `28:${settings.clientId}`)) return
  if (kind === "slack" && !managedBotId && settings.botUserId !== botUserId) return
  return {
    message: { text: scheduled ?? "Continue after the delegated task result.", source },
    onQueued: (tx: Store, runId: string, cursor: number) => watchTurn(tx, box, runId, {
      provider: kind, installation: settings.installation, target: { channel, threadTs, senderId, serviceUrl },
      linkId, cursor, managedBotId: managedBotId ?? undefined, nativeReply: true,
    }),
  }
}

import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import type { SlackSettings } from "./workspace.js"
import type { Destination } from "./reply.js"

export async function watchTurn(tx: Store, box: SecretBox, runId: string, watch: Destination) {
  const key = `slack:turn:${runId}:watch`
  await tx.updateGatewayGrant(key, async raw => {
    // A live correction can arrive while another replica holds the delivery lease.
    if (!raw || !watch.webMessages) return box.seal(key, watch)
    const active = box.open<Destination>(key, raw)
    if (!active?.webMessages) return raw
    // Sharing can be renewed while messages wait. Delivery checks each one against the renewed link.
    active.linkId = watch.linkId
    active.webMessages.push(...watch.webMessages)
    return box.seal(key, active)
  })
}

// An automatic continuation has no incoming event. Reuse only the originating
// signed mention. Delivery still rechecks linkage, app identity and membership.
// admitTask rejects a prepared Slack child without a live parent run. A
// private start must never fall back to the last thread this bot saw.
export async function slackContinuation(store: Store, box: SecretBox, parent: Session, parentRunId?: string, scheduled?: string) {
  const managedBotId = parent.botId
  if ((!managedBotId && !scheduled) || parent.isBotChat || parent.taskKey || !parentRunId) return
  const origin = (await store.turnStart(parent.id, parentRunId))?.source as Record<string, string> | undefined
  if (origin?.kind !== "slack" || !origin.linkId || !origin.channel || !origin.senderId || origin.ownerId) return
  if (origin.delivery !== "thread" || !origin.threadTs) {
    if (managedBotId || origin.delivery !== "dm" || !origin.channel.startsWith("D")) return
  }
  // Never replay a file grant or a participant's message as an automatic request.
  const { kind, channel, senderId, linkId, threadTs, delivery, botUserId, ts } = origin
  const source = { kind, channel, senderId, linkId, delivery, botUserId, ts, ...(threadTs ? { threadTs } : {}) }
  const key = "slack:workspace"
  const settings = box.open<SlackSettings>(key, await store.getGatewayGrant(key))
  if (!settings?.botToken) return
  if (!managedBotId && settings.botUserId !== botUserId) return
  return {
    message: { text: scheduled ?? "Continue after the delegated task result.", source },
    onQueued: (tx: Store, runId: string, cursor: number) => watchTurn(tx, box, runId, {
      installation: settings.installation, target: { channel, threadTs, senderId },
      linkId, cursor, managedBotId: managedBotId ?? undefined, nativeReply: true,
    }),
  }
}

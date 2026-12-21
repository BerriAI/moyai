import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import type { SlackSettings } from "./workspace.js"
import type { Destination } from "./reply.js"

export async function watchTurn(tx: Store, box: SecretBox, runId: string, watch: Destination) {
  const key = `slack:turn:${runId}:watch`
  await tx.updateGatewayGrant(key, async raw => {
    if (!raw || !watch.webMessages) return box.seal(key, watch)
    // A web follow-up joins its turn's web messages, keeping the delivery lease. steer never adds one
    // to a Slack turn. If that changes, the Slack turn's watch still stays as it is.
    const active = box.open<Destination>(key, raw)
    return active?.webMessages ? box.seal(key, { ...active, webMessages: [...active.webMessages, ...watch.webMessages] }) : raw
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
  const { kind, channel, senderId, linkId, threadTs, delivery, botUserId, ts, agentAuthored } = origin
  const source: Record<string, string> = { kind, channel, senderId, linkId, delivery, botUserId, ts,
    ...(threadTs ? { threadTs } : {}), ...(agentAuthored ? { agentAuthored } : {}) }
  const key = "slack:workspace"
  const settings = box.open<SlackSettings>(key, await store.getGatewayGrant(key))
  if (!settings?.botToken) return
  if (!managedBotId && settings.botUserId !== botUserId) return
  // The owner's current tool consent for this destination, so a scheduled wake can
  // carry the same access as a live turn here. Execution re-verifies the profile.
  const senderKey = `slack:sender:${settings.installation}:${senderId}`
  const link = box.open<{
    linkId?: string
    account?: { userId: string; teamId: string | null }
    allowTools?: boolean
    allowChannelTools?: boolean
  }>(senderKey, await store.getGatewayGrant(senderKey))
  const ownerTools = link?.linkId === linkId && link.account?.userId === parent.userId
    && link.account.teamId === parent.teamId
    && Boolean(channel.startsWith("D") ? link.allowTools : link.allowChannelTools)
  // Only the most recent authenticated owner input in this conversation
  // selects recipients. Never use the task prompt or another sender's tags.
  const request = ownerTools && scheduled ? await store.latestUserMessage(parent.id, parentRunId) : undefined
  const author = request?.source as Record<string, string> | undefined
  const sameOwner = author?.kind === "slack" && !author.ownerId && author.senderId === senderId
    && author.linkId === linkId && author.channel === channel && author.threadTs === threadTs
  const ownerText = sameOwner && request?.text ? request.text : "Scheduled Slack task."
  if (sameOwner && author.ts) {
    source.ts = author.ts
    // The agent-authored marker travels with whichever message now speaks for
    // the owner, so agent-written text never gains destination authority.
    if (author.agentAuthored) source.agentAuthored = author.agentAuthored
    else delete source.agentAuthored
  }
  return {
    ownerTools, ownerText,
    message: { text: scheduled ?? "Continue after the delegated task result.", source },
    onQueued: (tx: Store, runId: string, cursor: number) => watchTurn(tx, box, runId, {
      installation: settings.installation, target: { channel, threadTs, senderId },
      linkId, cursor, managedBotId: managedBotId ?? undefined, nativeReply: true,
    }),
  }
}

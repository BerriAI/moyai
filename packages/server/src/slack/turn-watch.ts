import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import type { SlackSettings } from "./workspace.js"
import type { Destination } from "./reply.js"

export async function watchTurn(tx: Store, box: SecretBox, runId: string, watch: Destination) {
  const key = `slack:turn:${runId}:watch`
  await tx.updateGatewayGrant(key, async () => box.seal(key, watch))
}

// An automatic continuation has no incoming event. Reuse only the originating
// signed mention. Delivery still rechecks linkage, app identity and membership.
// admitTask rejects a prepared Slack child without a live parent run. A
// private start must never fall back to the last thread this bot saw.
export async function managedContinuation(store: Store, box: SecretBox, parent: Session, parentRunId?: string) {
  const managedBotId = parent.botId
  if (!managedBotId || parent.isBotChat || parent.taskKey || !parentRunId) return
  const source = (await store.turnStart(parent.id, parentRunId))?.source as Record<string, string> | undefined
  if (source?.kind !== "slack" || source.delivery !== "thread" || !source.linkId || !source.threadTs ||
    !source.channel || !source.senderId || source.ownerId) return
  const key = "slack:workspace"
  const settings = box.open<SlackSettings>(key, await store.getGatewayGrant(key))
  if (!settings?.botToken) return
  const { channel, threadTs, senderId, linkId } = source
  return {
    message: { text: "Continue after the delegated task result.", source },
    onQueued: (tx: Store, runId: string, cursor: number) => watchTurn(tx, box, runId, {
      installation: settings.installation, target: { channel, threadTs, senderId },
      linkId, cursor, managedBotId, nativeReply: true,
    }),
  }
}

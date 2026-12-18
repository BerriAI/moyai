import type { Store } from "../db/store.js"
import { WorkspaceAccessRevoked, type SecretBox, type WorkspaceMessages, type WorkspaceContext } from "./messages.js"
import type { Admission, WorkspaceRequest } from "./inbox.js"
import type { WorkspaceNotices } from "./notices.js"
import type { WorkspaceSteering } from "./steering.js"

// A reverse index only. The encrypted sender and conversation grants still decide
// access. No message text from other participants is copied into session events.
export class WorkspaceThreads {
  constructor(protected readonly store: Store, protected readonly box: SecretBox, protected readonly messages: WorkspaceMessages) {}

  // Persist the reply destination in the same transaction as turn admission.
  context(request: WorkspaceRequest, admission: Admission | undefined, workspaceId: string, botUserId: string,
    steering: WorkspaceSteering, notices: WorkspaceNotices, signal: AbortSignal): WorkspaceContext {
    const { installation, message, userId, channel, threadTs, ts, direct, isChannelReply, managedBotId, serviceUrl } = request
    return {
      sender: { id: userId }, message, signal, followUpOnly: isChannelReply,
      source: { kind: this.messages.channel.id, channel, ts, senderId: userId, botUserId, ...(serviceUrl && { serviceUrl }),
        delivery: direct ? "dm" : "thread", ...(threadTs && { threadTs }), ...(isChannelReply && { intent: "reply" }) },
      conversation: { id: threadTs ? `${channel}:${threadTs}` : channel },
      linkId: admission?.linkId, admitted: admission?.admitted,
      route: !direct && threadTs ? sender => steering.route(request, workspaceId, sender, admission?.current) : undefined,
      onSession: async (id, ownerId) => {
        if (threadTs && !direct) await this.watch(installation, channel, threadTs, id, ownerId)
      },
      onQueued: async (tx, runId, cursor, senderId, linkId) => {
        if (await admission?.current(tx) === false) throw new WorkspaceAccessRevoked()
        await notices.watch(tx, runId, {
          installation, target: { channel, threadTs, senderId, serviceUrl }, linkId, cursor, nativeReply: true, managedBotId,
        })
      },
    }
  }

  async changed(installation: string, channel: string, threadTs: string, ts: string, eventId: string, deleted: boolean, invalidate: boolean) {
    const provider = this.messages.channel.id
    const key = this.threadKey(installation, channel, threadTs)
    const ids = await this.subscribers(installation, channel, threadTs)
    if (!ids.size) return
    // Commit the receipt and all session cursors together before acknowledging
    // the event. A retry on another replica cannot duplicate or lose an update.
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (!await tx.recordWebhookDelivery(`${provider}:thread:${installation}:${eventId}`, provider)) return raw
      for (const id of ids) {
        const session = await tx.getSession(id, "update")
        if (!session || session.status === "archived") continue
        await tx.appendEvent(id, null, "conversation_changed", { ts, ...(deleted && { deleted: true }) })
        if (invalidate) await tx.clearSlackPreview(id, ts)
      }
      return raw
    })
  }

  private threadKey(installation: string, channel: string, threadTs: string) {
    return `${this.messages.channel.id}:thread:${installation}:${channel}:${threadTs}`
  }

  async watch(installation: string, channel: string, threadTs: string, sessionId: string, senderId: string) {
    const key = this.threadKey(installation, channel, threadTs)
    await this.store.updateGatewayGrant(key, async raw => {
      const senders = this.box.open<Record<string, string>>(key, raw) ?? {}
      return senders[sessionId] === senderId ? raw : this.box.seal(key, { ...senders, [sessionId]: senderId })
    })
  }

  private async subscribers(installation: string, channel: string, threadTs: string) {
    const key = this.threadKey(installation, channel, threadTs)
    const senders = this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key))
    const ids = new Set<string>()
    for (const [id, sender] of Object.entries(senders ?? {})) {
      const session = await this.store.getSession(id)
      if (session && session.status !== "archived" &&
          await this.messages.ownsConversation(installation, sender, `${channel}:${threadTs}`, session)) ids.add(id)
    }
    return ids
  }

  async active(installation: string, channel: string, threadTs: string) {
    return (await this.subscribers(installation, channel, threadTs)).size > 0
  }

  async owner(installation: string, channel: string, threadTs: string) {
    const key = this.threadKey(installation, channel, threadTs)
    const senders = this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key)) ?? {}
    for (const [id, senderId] of Object.entries(senders)) {
      const session = await this.store.getSession(id)
      if (session && session.status !== "archived" &&
          await this.messages.ownsConversation(installation, senderId, `${channel}:${threadTs}`, session)) {
        return { senderId, userId: session.userId, teamId: session.teamId }
      }
    }
    if (this.messages.channel.id !== "slack") return
    // Threads created before the timeline have only a sender-scoped binding.
    // Prefer a current binding. If the only owner unlinked, keep the thread
    // reserved for them instead of handing their work to the next speaker.
    const prefix = `slack:conversation:${installation}:`
    const suffix = `:${channel}:${threadTs}`
    let first
    for (const row of await this.store.listGatewayGrants(prefix, suffix)) {
      const binding = this.box.open<{ id: string }>(row.key, row.encrypted)
      const session = binding && await this.store.getSession(binding.id)
      const senderId = row.key.slice(prefix.length).split(":")[0]
      if (!session || session.status === "archived" || row.key !== prefix + senderId + ":" + session.userId + suffix) continue
      const active = await this.messages.ownsConversation(installation, senderId, `${channel}:${threadTs}`, session)
      if (!first || (active && !first.active) || (active === first.active && session.createdAt < first.createdAt)) {
        first = { senderId, userId: session.userId, teamId: session.teamId, createdAt: session.createdAt, active }
      }
    }
    return first
  }
}

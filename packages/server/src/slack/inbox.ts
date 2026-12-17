import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import type { ProfileLink, SecretBox, WorkspaceContext } from "../workspace/messages.js"

export type SlackCommand =
  | { action: "allow" | "revoke"; target: string }
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "feedback"; expectations: string }
  | { action: "profile"; op: "list" } | { action: "profile"; op: "apply" | "save" | "delete"; name: string }
  | { action: "sleep" }
  | { action: "help" }

export interface SlackRequest {
  managedBotId?: string
  installation: string
  channel: string
  threadTs?: string
  ts: string
  userId: string
  direct: boolean
  isMention: boolean
  isChannelReply: boolean
  command?: SlackCommand
  message: WorkspaceContext["message"]
}

interface Ticket {
  request: SlackRequest
  linkId: string | null
  owner: string
  until: number
  waitingForLink?: boolean
  // A resumed opener keeps collecting replies through first-turn admission.
  replyTimestamps?: string[]
  waitingForOpening?: string
  waitingForMention?: boolean
}
export interface Admission {
  linkId: string | null
  current(tx?: Store): Promise<boolean>
  reserve(tx: Store, link: ProfileLink, resume: boolean): Promise<boolean>
  admitted(): Promise<void>
}
const leaseMs = 60_000
// Slack retries at five minutes. Allow one processing lease for that delivery.
export const mentionReorderMs = 5 * 60_000 + leaseMs
const prefix = "slack:incoming:"
const withdrawn = (installation: string, channel: string, ts: string) =>
  `slack:withdrawn:${installation}:${channel}:${ts}`

async function managedWithdrawal(store: Store, request: SlackRequest): Promise<boolean> {
  if (!request.managedBotId) return false
  return store.hasWebhookDelivery(withdrawn(request.installation, request.channel, request.ts))
}

// This inbox spans only the gap between acknowledging Slack and committing
// the session turn. The run's operation key covers a crash at that boundary.
export class SlackInbox {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly signal: AbortSignal,
    private readonly dispatch: (request: SlackRequest, admission: Admission) => Promise<void>,
  ) {}

  private async insert(store: Store, ticket: Ticket) {
    const { request } = ticket
    const key = `${prefix}${request.installation}:${request.message.id}`
    let received = false
    await store.updateGatewayGrant(key, async (raw, tx) => {
      if (await managedWithdrawal(tx, request)) return raw
      if (raw || !await tx.recordWebhookDelivery(key, "slack")) return raw
      received = true
      return this.box.seal(key, ticket)
    })
    return received ? key : undefined
  }

  async receive(request: SlackRequest, linkId: string | null, waitingForMention = false) {
    const until = Date.now() + (waitingForMention ? mentionReorderMs : leaseMs)
    const ticket: Ticket = { request, linkId, waitingForMention, owner: randomUUID(), until }
    const key = await this.insert(this.store, ticket)
    // A resume mention may arrive after a newer reply. Keep that reply in
    // the inbox through the retry window without blocking the mention itself.
    if (key && !waitingForMention) this.process(key, ticket)
  }

  async opening(
    { installation, channel, threadTs, ts, userId }: SlackRequest,
    sender: { linkId: string | null; pendingMessageId?: string },
  ) {
    let pending: { key: string; encrypted: string | null }[]
    if (sender.linkId) {
      pending = await this.store.listGatewayGrants(`${prefix}${installation}:${channel}:`)
    } else {
      // Unlinked channel chatter can only follow the sender's own link offer.
      if (!sender.pendingMessageId) return
      const key = `${prefix}${installation}:${sender.pendingMessageId}`
      pending = [{ key, encrypted: await this.store.getGatewayGrant(key) }]
    }
    let latest: Ticket | undefined
    for (const row of pending) {
      const ticket = this.box.open<Ticket>(row.key, row.encrypted)
      if (!ticket) continue
      const mention = ticket.request
      if (!mention.isMention || mention.managedBotId || mention.channel !== channel || mention.threadTs !== threadTs) continue
      if (!sender.linkId && mention.userId !== userId) continue
      if (Number(mention.ts) < Number(ts) && (!latest || Number(mention.ts) > Number(latest.request.ts))) latest = ticket
    }
    if (!latest) return
    const needsLink = !!latest.waitingForLink || !latest.linkId
    return {
      messageId: latest.request.message.id,
      sender: latest.request.userId,
      needsLink,
      collectingReplies: needsLink || latest.replyTimestamps !== undefined,
    }
  }

  // Serialize with confirmation, withdrawal and admission on the opening
  // ticket. Each reply keeps its own receipt so Slack can withdraw it alone.
  async holdReply(messageId: string, request: SlackRequest, linkId: string | null) {
    const parentKey = `${prefix}${request.installation}:${messageId}`
    let handled = false
    await this.store.updateGatewayGrant(parentKey, async (raw, tx) => {
      const parent = this.box.open<Ticket>(parentKey, raw)
      if (!parent) return raw
      handled = true
      if (parent.waitingForLink && parent.until <= Date.now()) return raw
      if (!linkId && parent.request.userId !== request.userId) return raw
      const saved = await this.insert(tx, {
        request, linkId, owner: randomUUID(), until: parent.until, waitingForOpening: parentKey,
      })
      if (!saved) return raw
      parent.replyTimestamps ??= []
      parent.replyTimestamps.push(request.ts)
      return this.box.seal(parentKey, parent)
    })
    return handled
  }

  private async releaseReplies(tx: Store, key: string, parent: Ticket, admitted: boolean) {
    const ready: (() => void)[] = []
    const { installation, channel, userId } = parent.request
    for (const ts of parent.replyTimestamps?.sort((a, b) => Number(a) - Number(b)) ?? []) {
      const replyKey = `${prefix}${installation}:${channel}:${ts}`
      await tx.updateGatewayGrant(replyKey, async raw => {
        const reply = this.box.open<Ticket>(replyKey, raw)
        if (reply?.waitingForOpening !== key) return raw
        if (!admitted || !parent.linkId) return null
        // A teammate must still have the exact link they used at delivery.
        if (reply.request.userId === userId) reply.linkId = parent.linkId
        delete reply.waitingForOpening
        reply.until = Date.now() + leaseMs
        ready.push(() => this.process(replyKey, reply))
        return this.box.seal(replyKey, reply)
      })
    }
    return ready
  }

  async resume(tx: Store, installation: string, messageId: string, nonce: string, linkId: string) {
    const key = `${prefix}${installation}:${messageId}`
    let dispatch: (() => void) | undefined
    await tx.updateGatewayGrant(key, async (raw, store) => {
      const held = this.box.open<Ticket>(key, raw)
      if (!held?.waitingForLink || held.owner !== nonce) return raw
      if (held.until <= Date.now() || await managedWithdrawal(store, held.request)) {
        await this.releaseReplies(store, key, held, false)
        return null
      }
      const ticket: Ticket = {
        request: held.request, linkId, owner: randomUUID(), until: Date.now() + leaseMs,
        replyTimestamps: held.replyTimestamps ?? [],
      }
      dispatch = () => this.process(key, ticket)
      return this.box.seal(key, ticket)
    })
    return dispatch
  }

  async cancel(installation: string, channel: string, ts: string) {
    const key = `${prefix}${installation}:${channel}:${ts}`
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      // Out-of-order delivery must not revive the previous text.
      await tx.recordWebhookDelivery(key, "slack")
      await tx.recordWebhookDelivery(withdrawn(installation, channel, ts), "slack")
      const ticket = this.box.open<Ticket>(key, raw)
      if (ticket?.replyTimestamps) await this.releaseReplies(tx, key, ticket, false)
      return null
    })
    // Named apps intentionally receive mentions only. Withdrawals are best effort
    // when the workspace app sees an edit or deletion. The shared marker covers
    // all named mentions of that message, including deliveries still in flight.
    const pending = await this.store.listGatewayGrants(`${prefix}${installation}:bot-`, `:${channel}:${ts}`)
    for (const row of pending) await this.store.updateGatewayGrant(row.key, async () => null)
  }

  async recover(ignoresReply: (request: SlackRequest) => Promise<boolean>) {
    const pending = await this.store.listGatewayGrants(prefix)
    const keys = new Set(pending.map(row => row.key))
    for (const { key, encrypted } of pending) {
      if (this.signal.aborted) return
      const ticket = this.box.open<Ticket>(key, encrypted)
      if (!ticket) continue
      if (ticket.waitingForOpening) {
        if (!keys.has(ticket.waitingForOpening)) {
          await this.store.updateGatewayGrant(key, async raw => raw === encrypted ? null : raw)
        }
        continue
      }
      // A later tag can arrive before the one that preceded this reply.
      // Release only replies whose own timestamp is past the resume cutoff.
      const muted = ticket.waitingForMention && await ignoresReply(ticket.request)
      if (ticket.until > Date.now() && (!ticket.waitingForMention || muted)) continue
      let claimed = false
      await this.store.updateGatewayGrant(key, async (raw, tx) => {
        if (raw !== encrypted) return raw
        if (ticket.waitingForLink || muted) {
          await this.releaseReplies(tx, key, ticket, false)
          return null
        }
        delete ticket.waitingForMention
        ticket.owner = randomUUID()
        ticket.until = Date.now() + leaseMs
        claimed = true
        return this.box.seal(key, ticket)
      })
      if (claimed) this.process(key, ticket)
    }
  }

  private process(key: string, ticket: Ticket) {
    let done = false
    const owns = (raw: string | null) => this.box.open<Ticket>(key, raw)?.owner === ticket.owner
    const { installation, managedBotId } = ticket.request
    const reserve: Admission["reserve"] = async (tx, link, resume) => {
      if (this.signal.aborted || done || await managedWithdrawal(tx, ticket.request)) return false
      let reserved = false
      await tx.updateGatewayGrant(key, async (raw, store) => {
        const stored = this.box.open<Ticket>(key, raw)
        if (stored?.owner !== ticket.owner) return raw
        reserved = true
        if (!resume) {
          await this.releaseReplies(store, key, stored, false)
          return null
        }
        // Transfer ownership so the original handler's cleanup can't remove the held ticket.
        return this.box.seal(key, {
          ...stored, owner: link.nonce, until: link.expiresAt, waitingForLink: true,
        })
      })
      const previous = link.latest?.messageId
      if (reserved && previous) {
        const priorKey = `${prefix}${installation}:${previous}`
        await tx.updateGatewayGrant(priorKey, async (raw, store) => {
          const prior = this.box.open<Ticket>(priorKey, raw)
          if (prior?.owner !== link.nonce) return raw
          await this.releaseReplies(store, priorKey, prior, false)
          return null
        })
      }
      return reserved
    }
    const current: Admission["current"] = async tx => {
      if (this.signal.aborted || done) return false
      if (await managedWithdrawal(tx ?? this.store, ticket.request)) return false
      if (!tx && ticket.until - Date.now() > leaseMs / 2) return owns(await this.store.getGatewayGrant(key))
      // A grant change must serialize with cancellation until its transaction commits.
      let renewed = false
      await (tx ?? this.store).updateGatewayGrant(key, async raw => {
        const stored = this.box.open<Ticket>(key, raw)
        if (stored?.owner !== ticket.owner) return raw
        ticket.until = Date.now() + leaseMs
        renewed = true
        return this.box.seal(key, { ...stored, until: ticket.until })
      })
      return renewed
    }
    const finish = async (admitted: boolean) => {
      if (done) return
      let ready: (() => void)[] = []
      await this.store.updateGatewayGrant(key, async (raw, tx) => {
        const parent = this.box.open<Ticket>(key, raw)
        if (parent?.owner !== ticket.owner) return raw
        ready = await this.releaseReplies(tx, key, parent, admitted)
        return null
      })
      done = true
      for (const dispatch of ready) dispatch()
    }
    const dispatch = async () => {
      if (managedBotId && !await current()) return
      await this.dispatch(ticket.request, { linkId: ticket.linkId, current, reserve, admitted: () => finish(true) })
    }
    void dispatch()
      .then(() => this.signal.aborted ? undefined : finish(false))
      .catch(() => {
        // Errors can include private message text or Slack credentials.
        const kind = ticket.request.direct ? "dm" : ticket.request.isMention ? "mention" : "reply"
        console.warn("Slack inbox dispatch failed", { kind, admitted: done })
      })
  }
}

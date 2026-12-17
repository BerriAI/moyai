import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import type { SecretBox, WorkspaceContext } from "../workspace/messages.js"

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
  expiresAt?: number
  waitingForMention?: boolean
}
export interface Admission {
  linkId: string | null
  resumed: boolean
  current(tx?: Pick<Store, "updateGatewayGrant">): Promise<boolean>
  admitted(): Promise<void>
}
const leaseMs = 60_000
// Slack retries at five minutes. Allow one processing lease for that delivery.
export const mentionReorderMs = 5 * 60_000 + leaseMs
const prefix = "slack:incoming:"
const withdrawn = (installation: string, channel: string, ts: string) =>
  `slack:withdrawn:${installation}:${channel}:${ts}`

// This inbox spans only the gap between acknowledging Slack and committing
// the session turn. The run's operation key covers a crash at that boundary.
export class SlackInbox {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly signal: AbortSignal,
    private readonly dispatch: (request: SlackRequest, admission: Admission) => Promise<void>,
  ) {}

  async receive(request: SlackRequest, linkId: string | null, waitingForMention = false) {
    const key = prefix + request.installation + ":" + request.message.id
    const until = Date.now() + (waitingForMention ? mentionReorderMs : leaseMs)
    const ticket: Ticket = { request, linkId, waitingForMention, owner: randomUUID(), until }
    let received = false
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (request.managedBotId && await tx.hasWebhookDelivery(withdrawn(request.installation, request.channel, request.ts))) return raw
      if (raw || !await tx.recordWebhookDelivery(key, "slack")) return raw
      received = true
      return this.box.seal(key, ticket)
    })
    // A resume mention may arrive after a newer reply. Keep that reply in
    // the inbox through the retry window without blocking the mention itself.
    if (received && !waitingForMention) this.process(key, ticket)
  }

  async park(request: SlackRequest, receipt: string, save: (tx: Store) => Promise<void>) {
    const key = prefix + request.installation + ":" + request.message.id
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (this.signal.aborted || await tx.hasWebhookDelivery(withdrawn(request.installation, request.channel, request.ts))
        || await tx.hasWebhookDelivery(receipt)) return raw
      await save(tx)
      await tx.recordWebhookDelivery(receipt, "slack")
      return raw
    })
  }

  async resume(request: SlackRequest, linkId: string, take: (tx: Store) => Promise<number | undefined>) {
    const key = prefix + request.installation + ":" + request.message.id
    let ticket: Ticket | undefined
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (this.signal.aborted) return raw
      const cancelled = await tx.hasWebhookDelivery(withdrawn(request.installation, request.channel, request.ts))
      if (!cancelled) await tx.recordWebhookDelivery(key, "slack")
      const expiresAt = await take(tx)
      if (cancelled || expiresAt === undefined || expiresAt <= Date.now()) return raw
      ticket = { request, linkId, expiresAt, owner: randomUUID(), until: Date.now() + leaseMs }
      return this.box.seal(key, ticket)
    })
    if (ticket) this.process(key, ticket)
  }

  async starting(installation: string, channel: string, threadTs: string) {
    const pending = await this.store.listGatewayGrants(`${prefix}${installation}:${channel}:`)
    return pending.some(row => {
      const request = this.box.open<Ticket>(row.key, row.encrypted)?.request
      return request?.isMention && request.threadTs === threadTs
    })
  }

  async cancel(installation: string, channel: string, ts: string) {
    const key = `${prefix}${installation}:${channel}:${ts}`
    await this.store.updateGatewayGrant(key, async (_raw, tx) => {
      // Out-of-order delivery must not revive the previous text.
      await tx.recordWebhookDelivery(key, "slack")
      await tx.recordWebhookDelivery(withdrawn(installation, channel, ts), "slack")
      return null
    })
    // Named apps intentionally receive mentions only. Withdrawals are best effort
    // when the workspace app sees an edit or deletion. The shared marker covers
    // all named mentions of that message, including deliveries still in flight.
    const pending = await this.store.listGatewayGrants(`${prefix}${installation}:bot-`, `:${channel}:${ts}`)
    for (const row of pending) await this.store.updateGatewayGrant(row.key, async () => null)
  }

  async recover(ignoresReply: (request: SlackRequest) => Promise<boolean>) {
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      if (this.signal.aborted) return
      const ticket = this.box.open<Ticket>(key, encrypted)
      if (!ticket) continue
      // A later tag can arrive before the one that preceded this reply.
      // Release only replies whose own timestamp is past the resume cutoff.
      const muted = ticket.waitingForMention && await ignoresReply(ticket.request)
      if (ticket.until > Date.now() && (!ticket.waitingForMention || muted)) continue
      let claimed = false
      await this.store.updateGatewayGrant(key, async raw => {
        if (raw !== encrypted) return raw
        if (muted) return null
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
    const active = () => ticket.expiresAt === undefined || ticket.expiresAt > Date.now()
    const { installation, channel, ts, managedBotId } = ticket.request
    const current: Admission["current"] = async tx => {
      if (this.signal.aborted || done || !active()) return false
      if (managedBotId && await this.store.hasWebhookDelivery(withdrawn(installation, channel, ts))) return false
      if (!tx && ticket.until - Date.now() > leaseMs / 2) return owns(await this.store.getGatewayGrant(key)) && active()
      // A grant change must serialize with cancellation until its transaction commits.
      let renewed = false
      await (tx ?? this.store).updateGatewayGrant(key, async raw => {
        if (!owns(raw) || !active()) return raw
        ticket.until = Date.now() + leaseMs
        renewed = true
        return this.box.seal(key, ticket)
      })
      return renewed && active()
    }
    const admitted = async () => {
      if (done) return
      await this.store.updateGatewayGrant(key, async raw => owns(raw) ? null : raw)
      done = true
    }
    const dispatch = async () => {
      if ((managedBotId || ticket.expiresAt !== undefined) && !await current()) return
      await this.dispatch(ticket.request, { linkId: ticket.linkId, resumed: ticket.expiresAt !== undefined, current, admitted })
    }
    void dispatch()
      .then(() => this.signal.aborted ? undefined : admitted())
      .catch(() => {
        // Errors can include private message text or Slack credentials.
        const kind = ticket.request.direct ? "dm" : ticket.request.isMention ? "mention" : "reply"
        console.warn("Slack inbox dispatch failed", { kind, admitted: done })
      })
  }
}

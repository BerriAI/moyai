import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import type { SecretBox, WorkspaceContext } from "../workspace/messages.js"

export type SlackCommand =
  | { action: "allow" | "revoke"; target: string }
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "feedback"; expectations: string }
  | { action: "profile"; op: "list" } | { action: "profile"; op: "apply" | "save" | "delete"; name: string }
  | { action: "help" }

export interface SlackRequest {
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
}
export interface Admission {
  linkId: string | null
  current(tx?: Pick<Store, "updateGatewayGrant">): Promise<boolean>
  admitted(): Promise<void>
}
const leaseMs = 60_000
const prefix = "slack:incoming:"

// This inbox spans only the gap between acknowledging Slack and committing
// the session turn. The run's operation key covers a crash at that boundary.
export class SlackInbox {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly signal: AbortSignal,
    private readonly dispatch: (request: SlackRequest, admission: Admission) => Promise<void>,
  ) {}

  async receive(request: SlackRequest, linkId: string | null) {
    const key = prefix + request.installation + ":" + request.message.id
    const ticket: Ticket = { request, linkId, owner: randomUUID(), until: Date.now() + leaseMs }
    let received = false
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (raw || !await tx.recordWebhookDelivery(key, "slack")) return raw
      received = true
      return this.box.seal(key, ticket)
    })
    if (received) this.process(key, ticket)
  }

  async park(request: SlackRequest, save: (tx: Store) => Promise<void>) {
    const key = prefix + request.installation + ":" + request.message.id
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (!await tx.hasWebhookDelivery(key + ":cancelled")) await save(tx)
      return raw
    })
  }

  async resume(request: SlackRequest, linkId: string, take: (tx: Store) => Promise<number | undefined>) {
    const key = prefix + request.installation + ":" + request.message.id
    let ticket: Ticket | undefined
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (this.signal.aborted) return raw
      const cancelled = await tx.hasWebhookDelivery(key + ":cancelled")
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
      await tx.recordWebhookDelivery(key + ":cancelled", "slack")
      return null
    })
  }

  async recover() {
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      if (this.signal.aborted) return
      const ticket = this.box.open<Ticket>(key, encrypted)
      if (!ticket || ticket.until > Date.now()) continue
      let claimed = false
      await this.store.updateGatewayGrant(key, async raw => {
        if (raw !== encrypted) return raw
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
    const current: Admission["current"] = async tx => {
      if (this.signal.aborted || done || !active()) return false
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
    void Promise.resolve().then(async () => {
      if (ticket.expiresAt === undefined || await current()) {
        await this.dispatch(ticket.request, { linkId: ticket.linkId, current, admitted })
      }
    })
      .then(() => this.signal.aborted ? undefined : admitted())
      .catch(() => {
        // Errors can include private message text or Slack credentials.
        const kind = ticket.request.direct ? "dm" : ticket.request.isMention ? "mention" : "reply"
        console.warn("Slack inbox dispatch failed", { kind, admitted: done })
      })
  }
}

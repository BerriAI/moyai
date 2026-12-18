import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import type { ProfileLink, SecretBox, WorkspaceContext } from "./messages.js"

export type WorkspaceCommand =
  | { action: "allow" | "revoke"; target: string }
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "feedback"; expectations: string }
  | { action: "profile"; op: "list" } | { action: "profile"; op: "apply" | "save" | "delete"; name: string }
  | { action: "sleep" }
  | { action: "help" }

export interface WorkspaceRequest {
  managedBotId?: string
  serviceUrl?: string
  selection?: { sessionId: string; linkId: string; expiresAt: number }
  installation: string
  channel: string
  threadTs?: string
  ts: string
  userId: string
  direct: boolean
  isMention: boolean
  isChannelReply: boolean
  command?: WorkspaceCommand
  message: WorkspaceContext["message"]
}

interface Ticket {
  request: WorkspaceRequest
  linkId: string | null
  owner: string
  until: number
  expiresAt?: number
  waitingForLink?: boolean
  resumed?: boolean
  waitingForMention?: boolean
}
export interface Admission {
  linkId: string | null
  resumed?: boolean
  current(tx?: Store): Promise<boolean>
  reserve(tx: Store, link: ProfileLink, resume: boolean): Promise<boolean>
  withdrawOffer(nonce: string): Promise<void>
  admitted(): Promise<void>
}
const leaseMs = 60_000
// Slack retries at five minutes. Allow one processing lease for that delivery.
export const mentionReorderMs = 5 * 60_000 + leaseMs
const withdrawn = (installation: string, channel: string, ts: string) =>
  `slack:withdrawn:${installation}:${channel}:${ts}`

async function managedWithdrawal(store: Store, request: WorkspaceRequest): Promise<boolean> {
  if (!request.managedBotId) return false
  return store.hasWebhookDelivery(withdrawn(request.installation, request.channel, request.ts))
}

// This inbox spans only the gap between acknowledging a message and committing
// the session turn. The run's operation key covers a crash at that boundary.
export class WorkspaceInbox {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly signal: AbortSignal,
    private readonly dispatch: (request: WorkspaceRequest, admission: Admission) => Promise<void>,
    private readonly provider = "slack",
  ) {}

  private get prefix() { return `${this.provider}:incoming:` }

  async receive(request: WorkspaceRequest, linkId: string | null, waitingForMention = false) {
    const key = this.prefix + request.installation + ":" + request.message.id
    const until = Date.now() + (waitingForMention ? mentionReorderMs : leaseMs)
    const ticket: Ticket = { request, linkId, waitingForMention, owner: randomUUID(), until }
    let received = false
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (await managedWithdrawal(tx, request)) return raw
      if (raw || !await tx.recordWebhookDelivery(key, this.provider)) return raw
      received = true
      return this.box.seal(key, ticket)
    })
    // A resume mention may arrive after a newer reply. Keep that reply in
    // the inbox through the retry window without blocking the mention itself.
    if (received && !waitingForMention) this.process(key, ticket)
  }

  async starting(installation: string, channel: string, threadTs: string) {
    const pending = await this.store.listGatewayGrants(`${this.prefix}${installation}:${channel}:`)
    return pending.some(row => {
      const ticket = this.box.open<Ticket>(row.key, row.encrypted)
      return !ticket?.waitingForLink && ticket?.request.isMention && ticket.request.threadTs === threadTs
    })
  }

  async resume(tx: Store, installation: string, messageId: string, nonce: string, linkId: string) {
    const key = `${this.prefix}${installation}:${messageId}`
    let dispatch: (() => void) | undefined
    await tx.updateGatewayGrant(key, async (raw, store) => {
      const held = this.box.open<Ticket>(key, raw)
      if (!held?.waitingForLink || held.owner !== nonce) return raw
      if (held.until <= Date.now() || await managedWithdrawal(store, held.request)) return null
      const ticket: Ticket = {
        request: held.request, linkId, resumed: true, owner: randomUUID(),
        until: Math.min(Date.now() + leaseMs, held.until), expiresAt: held.until,
      }
      dispatch = () => this.process(key, ticket)
      return this.box.seal(key, ticket)
    })
    return dispatch
  }

  async cancel(installation: string, channel: string, ts: string) {
    const key = `${this.prefix}${installation}:${channel}:${ts}`
    await this.store.updateGatewayGrant(key, async (_raw, tx) => {
      // Out-of-order delivery must not revive the previous text.
      await tx.recordWebhookDelivery(key, this.provider)
      if (this.provider === "slack") await tx.recordWebhookDelivery(withdrawn(installation, channel, ts), "slack")
      return null
    })
    if (this.provider !== "slack") return
    // Named apps intentionally receive mentions only. Withdrawals are best effort
    // when the workspace app sees an edit or deletion. The shared marker covers
    // all named mentions of that message, including deliveries still in flight.
    const pending = await this.store.listGatewayGrants(`${this.prefix}${installation}:bot-`, `:${channel}:${ts}`)
    for (const row of pending) await this.store.updateGatewayGrant(row.key, async () => null)
  }

  async recover(ignoresReply: (request: WorkspaceRequest) => Promise<boolean>) {
    for (const { key, encrypted } of await this.store.listGatewayGrants(this.prefix)) {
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
        if (ticket.waitingForLink || muted || (ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now())) return null
        delete ticket.waitingForMention
        ticket.owner = randomUUID()
        ticket.until = Math.min(Date.now() + leaseMs, ticket.expiresAt ?? Infinity)
        claimed = true
        return this.box.seal(key, ticket)
      })
      if (claimed) this.process(key, ticket)
    }
  }

  private process(key: string, ticket: Ticket) {
    let done = false
    const owns = (raw: string | null) => this.box.open<Ticket>(key, raw)?.owner === ticket.owner
    const expired = () => ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now()
    const { installation, managedBotId } = ticket.request
    const reserve: Admission["reserve"] = async (tx, link, resume) => {
      if (this.signal.aborted || done || await managedWithdrawal(tx, ticket.request)) return false
      let reserved = false
      await tx.updateGatewayGrant(key, async raw => {
        if (!owns(raw)) return raw
        reserved = true
        // Transfer ownership so the original handler's cleanup can't remove the held ticket.
        return resume ? this.box.seal(key, {
          ...ticket, owner: link.nonce, until: link.expiresAt, waitingForLink: true,
        }) : null
      })
      const previous = link.latest?.messageId
      if (reserved && previous) {
        const priorKey = `${this.prefix}${installation}:${previous}`
        await tx.updateGatewayGrant(priorKey, async raw =>
          this.box.open<Ticket>(priorKey, raw)?.owner === link.nonce ? null : raw)
      }
      return reserved
    }
    const current: Admission["current"] = async tx => {
      if (this.signal.aborted || done || expired()) return false
      if (await managedWithdrawal(tx ?? this.store, ticket.request)) return false
      if (!tx && ticket.until - Date.now() > leaseMs / 2) return owns(await this.store.getGatewayGrant(key))
      // A grant change must serialize with cancellation until its transaction commits.
      let renewed = false
      await (tx ?? this.store).updateGatewayGrant(key, async raw => {
        if (!owns(raw) || expired()) return raw
        ticket.until = Math.min(Date.now() + leaseMs, ticket.expiresAt ?? Infinity)
        renewed = true
        return this.box.seal(key, ticket)
      })
      return renewed
    }
    const admitted = async () => {
      if (done) return
      await this.store.updateGatewayGrant(key, async raw => owns(raw) ? null : raw)
      done = true
    }
    const withdrawOffer: Admission["withdrawOffer"] = nonce => this.store.updateGatewayGrant(key, async raw => {
      const held = this.box.open<Ticket>(key, raw)
      return held?.waitingForLink && held.owner === nonce ? null : raw
    })
    const dispatch = async () => {
      if (expired() || (managedBotId && !await current())) return
      await this.dispatch(ticket.request, { linkId: ticket.linkId, resumed: ticket.resumed, current, reserve, withdrawOffer, admitted })
    }
    void dispatch()
      .then(() => this.signal.aborted ? undefined : admitted())
      .catch(() => {
        // Errors can include private message text or Slack credentials.
        const kind = ticket.request.direct ? "dm" : ticket.request.isMention ? "mention" : "reply"
        console.warn(`${this.provider === "teams" ? "Teams" : "Slack"} inbox dispatch failed`, { kind, admitted: done })
      })
  }
}

import { randomUUID } from "node:crypto"
import { SpanStatusCode } from "@opentelemetry/api"
import type { Store } from "../db/store.js"
import { withSpan } from "../telemetry.js"
import type { ProfileLink, SecretBox, WorkspaceContext } from "../workspace/messages.js"
import { slackDecision, type SlackEventTelemetry } from "./telemetry.js"

export type SlackCommand =
  | { action: "allow" | "revoke"; target: string }
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "effort"; effort?: string }
  | { action: "feedback"; expectations: string }
  | { action: "goal"; op: "status" | "pause" | "resume" | "cancel" }
  | { action: "profile"; op: "list" } | { action: "profile"; op: "apply" | "save" | "delete"; name: string }
  | { action: "pin"; pinned: boolean }
  /** `button` marks a press of Slack's own stop button instead of a typed command. */
  | { action: "stop"; button?: true }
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
  dmParentUserId?: string
  /** The agent wrote this opening message via a tool; it grants no destination authority. */
  agentAuthored?: boolean
  command?: SlackCommand
  message: WorkspaceContext["message"]
  telemetry?: SlackEventTelemetry
}

interface Ticket {
  request: SlackRequest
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
  invalidReason(): "withdrawn" | "lease_lost" | "shutdown" | "link_wait_expired" | undefined
  reserve(tx: Store, link: ProfileLink, resume: boolean, afterCommit: (() => void)[]): Promise<boolean>
  withdrawOffer(nonce: string): Promise<void>
  admitted(): Promise<void>
}
const leaseMs = 60_000
// Slack retries at five minutes. Allow one processing lease for that delivery.
export const mentionReorderMs = 5 * 60_000 + leaseMs
const prefix = "slack:incoming:"
const withdrawn = (installation: string, messageId: string) => `slack:withdrawn:${installation}:${messageId}`

export function slackMessageId(channel: string, ts: string, managedBotId?: string) {
  return managedBotId ? `${managedBotId}:${channel}:${ts}` : `${channel}:${ts}`
}

export function slackRequestEvent(request: SlackRequest): SlackEventTelemetry {
  return { ...request.telemetry, installation: request.installation, channel: request.channel, ts: request.ts,
    eventType: request.telemetry?.eventType ?? (request.isMention ? "app_mention" : "message") }
}

async function managedWithdrawal(store: Store, request: SlackRequest): Promise<boolean> {
  if (!request.managedBotId) return false
  return store.hasWebhookDelivery(withdrawn(request.installation, slackMessageId(request.channel, request.ts)))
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

  async receive(request: SlackRequest, linkId: string | null, waitingForMention = false) {
    const key = prefix + request.installation + ":" + request.message.id
    const until = Date.now() + (waitingForMention ? mentionReorderMs : leaseMs)
    const ticket: Ticket = { request, linkId, waitingForMention, owner: randomUUID(), until }
    let received = false
    let cancelled = false
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (await managedWithdrawal(tx, request)) {
        cancelled = true
        return raw
      }
      if (raw || !await tx.recordWebhookDelivery(key, "slack")) return raw
      received = true
      return this.box.seal(key, ticket)
    })
    // A resume mention may arrive after a newer reply. Keep that reply in
    // the inbox through the retry window without blocking the mention itself.
    const event = slackRequestEvent(request)
    if (cancelled) return slackDecision(event, "cancelled", "withdrawn")
    if (!received) return slackDecision(event, "deduped", "duplicate_message")
    slackDecision(event, "stored", waitingForMention ? "waiting_for_mention" : "received")
    if (!waitingForMention) this.process(key, ticket, "received")
  }

  async starting(installation: string, channel: string, threadTs: string, managed?: { botId: string; userId: string }) {
    const room = managed ? `${managed.botId}:${channel}` : channel
    const pending = await this.store.listGatewayGrants(`${prefix}${installation}:${room}:`)
    return pending.some(row => {
      const ticket = this.box.open<Ticket>(row.key, row.encrypted)
      return !ticket?.waitingForLink && ticket?.request.isMention && ticket.request.threadTs === threadTs
        && (!managed || ticket.request.userId === managed.userId)
    })
  }

  async resume(tx: Store, installation: string, messageId: string, nonce: string, linkId: string, afterCommit: (() => void)[]) {
    const key = `${prefix}${installation}:${messageId}`
    let dispatch: (() => void) | undefined
    await tx.updateGatewayGrant(key, async (raw, store) => {
      const held = this.box.open<Ticket>(key, raw)
      if (!held?.waitingForLink || held.owner !== nonce) {
        afterCommit.push(() => slackDecision(held ? slackRequestEvent(held.request) : { installation }, "ignored", "link_ticket_unavailable"))
        return raw
      }
      if (held.until <= Date.now()) {
        afterCommit.push(() => slackDecision(slackRequestEvent(held.request), "cancelled", "link_wait_expired"))
        return null
      }
      if (await managedWithdrawal(store, held.request)) {
        afterCommit.push(() => slackDecision(slackRequestEvent(held.request), "cancelled", "withdrawn"))
        return null
      }
      const ticket: Ticket = {
        request: held.request, linkId, resumed: true, owner: randomUUID(),
        until: Math.min(Date.now() + leaseMs, held.until), expiresAt: held.until,
      }
      dispatch = () => this.process(key, ticket, "link_confirmed")
      return this.box.seal(key, ticket)
    })
    return dispatch
  }

  async cancel(installation: string, channel: string, ts: string, managedBotId?: string) {
    const messageId = slackMessageId(channel, ts, managedBotId)
    const key = `${prefix}${installation}:${messageId}`
    await this.store.updateGatewayGrant(key, async (_raw, tx) => {
      // Out-of-order delivery must not revive the previous text.
      await tx.recordWebhookDelivery(key, "slack")
      await tx.recordWebhookDelivery(withdrawn(installation, messageId), "slack")
      return null
    })
    if (managedBotId) return
    // A workspace edit or deletion also withdraws managed deliveries of that
    // message, including those still in flight.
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
      let outcome: "link_wait_expired" | "thread_muted" | "claimed" | undefined
      await this.store.updateGatewayGrant(key, async raw => {
        if (raw !== encrypted) return raw
        if (ticket.waitingForLink || (ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now())) {
          outcome = "link_wait_expired"
          return null
        }
        if (muted) {
          outcome = "thread_muted"
          return null
        }
        delete ticket.waitingForMention
        ticket.owner = randomUUID()
        ticket.until = Math.min(Date.now() + leaseMs, ticket.expiresAt ?? Infinity)
        outcome = "claimed"
        return this.box.seal(key, ticket)
      })
      if (!outcome) slackDecision(slackRequestEvent(ticket.request), "lease_contended", "lease_lost")
      else if (outcome === "claimed") this.process(key, ticket, "recovered")
      else slackDecision(slackRequestEvent(ticket.request), "cancelled", outcome)
    }
  }

  private process(key: string, ticket: Ticket, reason: "received" | "recovered" | "link_confirmed") {
    void withSpan("moyai.slack.inbox.dispatch", {}, async span => {
      const event = slackRequestEvent(ticket.request)
      slackDecision(event, "lease_acquired", reason)
      try {
        await this.dispatchTicket(key, ticket, event)
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR })
        slackDecision(event, "failed", "dispatch_error", { error })
      }
    }, { earlyParent: true })
  }

  private async dispatchTicket(key: string, ticket: Ticket, event: SlackEventTelemetry) {
    let done = false
    let reason: ReturnType<Admission["invalidReason"]>
    const owns = (raw: string | null) => this.box.open<Ticket>(key, raw)?.owner === ticket.owner
    const expired = () => ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now()
    const { installation, managedBotId } = ticket.request
    const reserve: Admission["reserve"] = async (tx, link, resume, afterCommit) => {
      if (this.signal.aborted || done) return false
      if (await managedWithdrawal(tx, ticket.request)) {
        afterCommit.push(() => slackDecision(event, "cancelled", "withdrawn"))
        return false
      }
      let reserved = false
      await tx.updateGatewayGrant(key, async raw => {
        if (!owns(raw)) return raw
        reserved = true
        // Transfer ownership so the original handler's cleanup can't remove the held ticket.
        return resume ? this.box.seal(key, {
          ...ticket, owner: link.nonce, until: link.expiresAt, waitingForLink: true,
        }) : null
      })
      if (!reserved) afterCommit.push(() => slackDecision(event, "lease_contended", "lease_lost"))
      const previous = link.latest?.messageId
      if (reserved && previous) {
        const priorKey = `${prefix}${installation}:${previous}`
        await tx.updateGatewayGrant(priorKey, async raw => {
          const prior = this.box.open<Ticket>(priorKey, raw)
          if (prior?.owner !== link.nonce) return raw
          afterCommit.push(() => slackDecision(slackRequestEvent(prior.request), "cancelled", "link_ticket_superseded"))
          return null
        })
      }
      return reserved
    }
    const current: Admission["current"] = async tx => {
      if (this.signal.aborted || done) {
        reason ??= this.signal.aborted ? "shutdown" : "lease_lost"
        return false
      }
      if (expired()) {
        reason ??= "link_wait_expired"
        return false
      }
      if (await managedWithdrawal(tx ?? this.store, ticket.request)) {
        reason ??= "withdrawn"
        return false
      }
      if (!tx && ticket.until - Date.now() > leaseMs / 2) {
        const owned = owns(await this.store.getGatewayGrant(key))
        if (!owned) {
          const failure = await lostReason(this.store)
          reason ??= failure
        }
        return owned
      }
      // A grant change must serialize with cancellation until its transaction commits.
      let renewed = false
      await (tx ?? this.store).updateGatewayGrant(key, async raw => {
        if (!owns(raw) || expired()) return raw
        ticket.until = Math.min(Date.now() + leaseMs, ticket.expiresAt ?? Infinity)
        renewed = true
        return this.box.seal(key, ticket)
      })
      if (!renewed) {
        const failure = expired() ? "link_wait_expired" : await lostReason(tx ?? this.store)
        reason ??= failure
      }
      return renewed
    }
    const lostReason = async (store: Store) => {
      const cancelled = await store.hasWebhookDelivery(withdrawn(installation, ticket.request.message.id))
        || await managedWithdrawal(store, ticket.request)
      return cancelled ? "withdrawn" : "lease_lost"
    }
    const admitted = async () => {
      if (done) return
      await this.store.updateGatewayGrant(key, async raw => owns(raw) ? null : raw)
      done = true
    }
    const withdrawOffer: Admission["withdrawOffer"] = async nonce => {
      let withdrawn = false
      await this.store.updateGatewayGrant(key, async raw => {
        const held = this.box.open<Ticket>(key, raw)
        if (!held?.waitingForLink || held.owner !== nonce) return raw
        withdrawn = true
        return null
      })
      if (withdrawn) slackDecision(event, "cancelled", "link_offer_withdrawn")
    }
    if (expired()) {
      slackDecision(event, "cancelled", "link_wait_expired")
    } else if (!managedBotId || await current()) {
      await this.dispatch(ticket.request, {
        linkId: ticket.linkId, resumed: ticket.resumed, current, invalidReason: () => reason, reserve, withdrawOffer, admitted,
      })
    } else if (reason) {
      slackDecision(event, invalidAdmissionDisposition(reason), reason)
    }
    if (!this.signal.aborted) await admitted()
  }
}

export function invalidAdmissionDisposition(reason: NonNullable<ReturnType<Admission["invalidReason"]>>) {
  return reason === "withdrawn" || reason === "link_wait_expired" ? "cancelled" : reason === "lease_lost" ? "lease_contended" : "ignored"
}

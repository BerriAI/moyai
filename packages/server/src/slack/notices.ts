import { randomUUID } from "node:crypto"
import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import { watchTurn } from "./turn-watch.js"
import type { Run } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { WorkspaceError, type SecretBox, type TurnNotice } from "../workspace/messages.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"
import { recordReplyRefusal, replyInPlace, type Destination } from "./reply.js"
import { DeliveryError } from "./delivery.js"
import { mirrorWebMessage, webSync } from "./sync.js"

interface Watch extends Destination {
  webMessages?: number[]
  retryAt?: number
  sent?: string[]
  lease?: { id: string; until: number }
}

const leaseMs = 60_000

const messages = {
  failed: "The task failed. Open the session in Moyai for details.",
  interrupted: "The task was interrupted in Moyai.",
  reply_unavailable: "I couldn’t confirm delivery of every message. Open the session in Moyai for the full reply.",
}

export class SlackNotices {
  constructor(
    private store: Store,
    private box: SecretBox,
    private workspace: SlackWorkspace,
    private deliver: (installation: string, target: SlackTarget, text: string, sessionId: string, managedBotId?: string) => Promise<void | "deferred">,
  ) {}

  async watch(tx: Store, runId: string, watch: Watch) {
    await watchTurn(tx, this.box, runId, watch)
  }

  // Both initial admission and live steering commit the event and its watch
  // together. Only the authenticated web message route supplies this hook.
  webMessage(sessionId: string, teamId: string | null) {
    let queued: string | undefined
    return {
      onQueued: async (tx: Store, runId: string, seq: number) => {
        const sync = await webSync(tx, this.box, sessionId)
        if (!sync || (await tx.getSession(sessionId))?.teamId !== teamId) return
        const key = `slack:turn:${runId}:watch`
        await tx.updateGatewayGrant(key, async raw => {
          const watch = this.box.open<Watch>(key, raw) ?? { ...sync, cursor: seq, webMessages: [] }
          if (!watch.webMessages || watch.installation !== sync.installation || watch.linkId !== sync.linkId) return raw
          watch.webMessages.push(seq)
          queued = runId
          return this.box.seal(key, watch)
        })
      },
      publish: () => {
        if (queued) void this.notify(queued, "message").catch(() => console.warn("Slack web message delivery pending"))
      },
    }
  }

  // The live receiver and restart recovery share a claim. Never hold a database
  // transaction while talking to Slack. A lost worker's claim expires.
  async notify(runId: string, notice: TurnNotice) {
    if (notice === "timeout") return // Recovery continues watching for approvals and the result.
    const key = `slack:turn:${runId}:watch`
    const id = randomUUID()
    const kind = typeof notice === "string" ? notice : `approval:${notice.approvalId}`
    let watch: Watch | null = null
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<Watch>(key, raw)
      if (!current || (notice === "completed" && !current.nativeReply)) return null
      if ((notice === "completed" || notice === "message") && (current.retryAt ?? 0) > Date.now()) return raw
      if (current.sent?.includes(kind) || (current.lease && current.lease.until > Date.now())) return raw
      watch = current
      return this.box.seal(key, { ...current, lease: { id, until: Date.now() + leaseMs } })
    })
    if (!watch) return
    const claimed: Watch = watch
    // A paginated membership check or a batch of posts can outlast one
    // lease. Only its current owner may extend it or start another post.
    const renew = () => this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<Watch>(key, raw)
      if (current?.lease?.id !== id) throw new Error("Slack delivery lease was reassigned")
      current.lease.until = Date.now() + leaseMs
      return this.box.seal(key, current)
    })
    const heartbeat = setInterval(() => void renew().catch(() => {}), leaseMs / 2)
    let sent = false
    let more = false
    try {
      // A muted private notice remains eligible for recovery while still relevant.
      sent = await this.send(runId, claimed, notice, renew) !== "deferred"
    } catch (error) {
      if (!(error instanceof WebAPIRateLimitedError)) throw error
      claimed.retryAt = Date.now() + error.retryAfter * 1000
    } finally {
      clearInterval(heartbeat)
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<Watch>(key, raw)
        if (current?.lease?.id !== id) return raw
        if (current.webMessages && claimed.webMessages) {
          // A steer can commit during Slack I/O. Retain its sequence for recovery.
          const through = sent ? claimed.webMessages.at(-1) : claimed.through
          current.webMessages = current.webMessages.filter(seq => seq > (through ?? 0))
          if (!current.webMessages.length) return null
          more = sent
        }
        if (sent && typeof notice === "string" && notice !== "message") return null
        if (sent && notice !== "message") current.sent = [...current.sent ?? [], kind]
        current.through = claimed.through
        current.pendingDirection = claimed.pendingDirection
        current.issue = claimed.issue
        current.refusal = claimed.refusal
        current.legacyOffset = claimed.legacyOffset
        current.retryAt = claimed.retryAt
        delete current.lease
        return this.box.seal(key, current)
      })
    }
    if (more) await this.notify(runId, "message")
  }

  private async send(runId: string, watch: Watch, notice: Exclude<TurnNotice, "timeout">, renew: () => Promise<void>) {
    const run = await this.store.getRun(runId)
    if (!run || (await this.workspace.current())?.installation !== watch.installation) return
    const session = await this.store.getSession(run.sessionId)
    if (!session || session.status === "archived") return
    if (watch.webMessages) {
      for (const seq of watch.webMessages) {
        try {
          await mirrorWebMessage(this.store, this.box, this.workspace, session, runId, seq, watch, renew)
        } catch (error) {
          if (!(error instanceof DeliveryError || error instanceof WebAPIPlatformError || error instanceof SignInRequired ||
            (error instanceof WorkspaceError && error.statusCode === 403))) throw error
          await this.store.appendEvent(session.id, runId, "status", {
            code: "slack_sync_unavailable", message: "Couldn’t confirm delivery of your web message to Slack.",
          })
        }
        watch.through = seq
      }
      return
    }
    const sender = await this.workspace.messages.linkedSender(watch.installation, session, watch.target.senderId)
    if (sender?.linkId !== watch.linkId) {
      if (watch.nativeReply && (notice === "completed" || notice === "message")) {
        await recordReplyRefusal(this.store, session, runId, watch, "sender_unlinked")
      }
      return
    }
    const notify = (text: string) => this.deliver(watch.installation, watch.target, text, session.id, watch.managedBotId)
    if (notice === "completed" || notice === "message") {
      if (run.status === "interrupted" || run.status === "failed") return
      if (!watch.nativeReply) return
      await replyInPlace(this.store, this.box, this.workspace, session, run, watch, renew)
      // Report delivery problems once, privately, when the turn ends.
      if (notice !== "completed") return
      if (watch.issue === "missing_scope") {
        return notify("Open the answer in Moyai. Ask an admin to reinstall the Slack app with channel access.")
      } else if (watch.issue === "unavailable") {
        return notify(messages.reply_unavailable)
      }
    } else if (typeof notice === "object") {
      const approval = await this.store.getApproval(notice.approvalId)
      if (run.finishedAt || approval?.runId !== runId || approval.status !== "pending") return
      return notify("Review the pending approval in Moyai.")
    } else {
      return notify(messages[notice])
    }
  }

  async recover(signal: AbortSignal) {
    const runs = new Map<string, Run | null>()
    // Keep receipts and steering grants until the last delivery finishes.
    const records = await this.store.listGatewayGrants("slack:turn:")
    records.sort((a, b) => Number(b.key.endsWith(":watch")) - Number(a.key.endsWith(":watch")))
    for (const { key, encrypted } of records) {
      if (signal.aborted) return
      const [, , runId, kind] = key.split(":")
      if (!runs.has(runId)) runs.set(runId, await this.store.getRun(runId))
      const run = runs.get(runId)
      if (run && kind === "watch") {
        const watch = this.box.open<Watch>(key, encrypted)
        if (watch) await this.recoverRun(run, watch).catch(() => {})
      } else if (!run || run.finishedAt) {
        if (run && await this.store.getGatewayGrant(`slack:turn:${runId}:watch`)) continue
        await this.store.updateGatewayGrant(key, async () => null)
      }
    }
  }

  private async recoverRun(run: Run, watch: Watch) {
    if (watch.webMessages) return this.notify(run.id, "message")
    if (run.finishedAt) {
      if (run.status === "failed" || run.status === "interrupted") return this.notify(run.id, run.status)
      const events = await this.store.listEvents(run.sessionId, watch.cursor)
      if (watch.nativeReply && events.some(event => event.runId === run.id && event.kind === "assistant_message")) {
        return this.notify(run.id, "completed")
      }
      const unavailable = events.some(event => event.runId === run.id && event.kind === "status" && event.payload.code === "reply_unavailable")
      return this.notify(run.id, unavailable ? "reply_unavailable" : "completed")
    }
    if (watch.nativeReply) await this.notify(run.id, "message")
    if (run.status === "waiting_approval") {
      for (const item of await this.store.listApprovals(run.sessionId)) {
        if (item.runId === run.id && item.status === "pending") await this.notify(run.id, { approvalId: item.id })
      }
    }
  }
}

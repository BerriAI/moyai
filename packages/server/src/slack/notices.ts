import { randomUUID } from "node:crypto"
import { WebAPIRateLimitedError } from "@slack/web-api"
import { watchTurn } from "./turn-watch.js"
import { platformFailure } from "../runtime/lifecycle.js"
import { approvalReference, profileModelPattern, TEST_PASSWORD_TOOL, type Run } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SecretBox, TurnNotice, WorkspaceReply } from "../workspace/messages.js"
import { unthreadedDM } from "./sync.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"
import type { SlackClick } from "./profiles.js"
import type { SlackWorkspaceSessions } from "./commands.js"
import { recordReplyRefusal, replyInPlace, shareWebMessages, type Destination } from "./reply.js"

interface Watch extends Destination {
  retryAt?: number
  sent?: string[]
  lease?: { id: string; until: number }
}

const leaseMs = 60_000

const messages = {
  failed: "Open the session in Moyai for details.",
  interrupted: "The task was interrupted.",
  reply_unavailable: "I couldn’t confirm delivery of every message. Open the session in Moyai for the full reply.",
}

function failedModelNotice(run: Run, botSession: boolean): string | undefined {
  const error = run.error
  if (!error || !/\b(?:HTTP|API Error:)\s*(?:400|404)\b/i.test(error)) return
  const reason = /\b(?:the provided model identifier is invalid|invalid model(?: identifier)?)\b/i.test(error)
    ? "the provider rejected the model identifier"
    : /\b(?:model[ _]not[ _]found|model (?:was not found|does not exist))\b/i.test(error)
      ? "the provider couldn’t find the model" : undefined
  if (!reason) return
  const model = profileModelPattern.test(run.modelId) ? `Model \`${run.modelId}\`` : "This model"
  const recover = botSession ? "Ask the bot owner to choose another model."
    : "The session owner can switch with `!model`, then resend the request."
  return `${model} can’t be called: ${reason}. ${recover}`
}

/** Says which turn failed and, when Moyai worded the cause, why. A thread can hold many turns, some scheduled. */
function failedNotice(run: Run): string {
  const started = new Date(run.startedAt).toISOString().slice(11, 16)
  return `The task that started at ${started} UTC failed. ${platformFailure(run.error) ?? messages.failed}`
}

// Whether a password is fake can only be judged by reading it, and it stays out of Slack.
const testPasswordNotice = "The agent wants to type a test password. Check the password and site, then approve or deny it in Moyai."

export class SlackNotices {
  constructor(
    private store: Store,
    private box: SecretBox,
    private workspace: SlackWorkspace,
    private deliver: (installation: string, target: SlackTarget, text: string | WorkspaceReply, sessionId: string, managedBotId?: string, approvalId?: string) => Promise<void | "deferred">,
    private sessions: SlackWorkspaceSessions,
  ) {}

  async decide(installation: string, click: Extract<SlackClick, { kind: "approval" }>) {
    const stale = "This approval is no longer available. Check the session in Moyai."
    const approval = await this.store.getApproval(click.approvalId)
    if (!approval || approval.status !== "pending" || !this.sessions.decideApproval) return stale
    if (approval.toolName === TEST_PASSWORD_TOOL) return testPasswordNotice
    // Bind the click to the original delivery, not the session currently selected in this thread.
    const key = `slack:turn:${approval.runId}:watch`
    const watch = this.box.open<Watch>(key, await this.store.getGatewayGrant(key))
    if (!watch || watch.installation !== installation || watch.webMessages || watch.managedBotId
      || watch.target.channel !== click.channel || (watch.target.threadTs ?? unthreadedDM) !== click.threadTs
      || watch.target.senderId !== click.userId) return stale
    const run = await this.store.getRun(approval.runId)
    const session = await this.store.getSession(approval.sessionId)
    if (!session || session.status === "archived" || run?.sessionId !== session.id || run.finishedAt) return stale
    const sender = await this.workspace.messages.linkedSender(installation, session, click.userId)
    if (!sender || sender.linkId !== watch.linkId) return stale
    try {
      await this.sessions.decideApproval(approval.id, click.approved, session.userId)
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 409) return stale
      throw error
    }
    return click.approved ? "Approved once." : "Denied."
  }

  async watch(tx: Store, runId: string, watch: Watch) {
    await watchTurn(tx, this.box, runId, watch)
  }

  // The live receiver and restart recovery share a claim. Never hold a database
  // transaction while talking to Slack. A lost worker's claim expires.
  async notify(runId: string, notice: TurnNotice) {
    if (notice === "timeout") return // Recovery continues watching for approvals and the result.
    const key = `slack:turn:${runId}:watch`
    const id = randomUUID()
    const followUpSenderId = typeof notice === "object" ? notice.followUpSenderId : undefined
    const kind = typeof notice === "string" ? notice : followUpSenderId
      ? `approval-followup:${notice.approvalId}:${followUpSenderId}` : `approval:${notice.approvalId}`
    let watch: Watch | null = null
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<Watch>(key, raw)
      if (!current || (notice === "completed" && !current.nativeReply)) return null
      if (followUpSenderId && current.target.channel.startsWith("D") && current.target.senderId !== followUpSenderId) return raw
      // Every notice delivers a web turn's messages, so every notice waits out Slack's retry delay for one.
      if ((followUpSenderId || notice === "completed" || notice === "message" || current.webMessages) && (current.retryAt ?? 0) > Date.now()) return raw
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
        // A web follow-up can commit during Slack I/O. The notice is not done until a later pass has seen it.
        if (!followUpSenderId && (current.webMessages?.length ?? 0) > (claimed.webMessages?.length ?? 0)) sent = false
        if (sent && typeof notice === "string" && notice !== "message") return null
        if (sent && notice !== "message") current.sent = [...current.sent ?? [], kind]
        current.through = claimed.through
        current.webThrough = claimed.webThrough
        current.replyPosted = claimed.replyPosted
        current.longWaitThrough = claimed.longWaitThrough
        current.longWaitRetry = claimed.longWaitRetry
        current.pendingDirection = claimed.pendingDirection
        current.issue = claimed.issue
        current.refusal = claimed.refusal
        current.legacyOffset = claimed.legacyOffset
        current.retryAt = claimed.retryAt
        delete current.lease
        return this.box.seal(key, current)
      })
    }
  }

  private async send(runId: string, watch: Watch, notice: Exclude<TurnNotice, "timeout">, renew: () => Promise<void>) {
    const run = await this.store.getRun(runId)
    if (!run || (await this.workspace.current())?.installation !== watch.installation) return
    const session = await this.store.getSession(run.sessionId)
    if (!session || session.status === "archived") return
    const followUpSenderId = typeof notice === "object" ? notice.followUpSenderId : undefined
    // A session synced from the web shares only the owner's messages. One that started in Slack also
    // gets the answers and notices below. Follow-up acknowledgments are independent of mirroring.
    if (watch.webMessages && !followUpSenderId) {
      await shareWebMessages(this.store, this.box, this.workspace, session, run, watch, renew)
      if (!watch.webAnswers) return
    }
    const sender = await this.workspace.messages.linkedSender(watch.installation, session, watch.target.senderId)
    if (sender?.linkId !== watch.linkId) {
      if (watch.nativeReply && (notice === "completed" || notice === "message")) {
        await recordReplyRefusal(this.store, session, runId, watch, "sender_unlinked")
      }
      return
    }
    const notify = (text: string | WorkspaceReply, approvalId?: string) =>
      this.deliver(watch.installation, watch.target, text, session.id, watch.managedBotId, approvalId)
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
      const followUp = "I’ll pick up your messages after the pending approval."
      if (followUpSenderId && followUpSenderId !== watch.target.senderId) {
        return this.deliver(watch.installation, { ...watch.target, senderId: followUpSenderId }, followUp, session.id, watch.managedBotId)
      }
      const preface = followUpSenderId ? followUp + " " : ""
      if (approval.toolName === TEST_PASSWORD_TOOL) return notify(preface + testPasswordNotice, approval.id)
      // ACP supplies toolName from the tool call title, which can include private arguments.
      if (watch.webMessages || watch.managedBotId || !this.sessions.decideApproval || approval.sessionId !== session.id) {
        return notify(preface + "Review the pending approval in Moyai.", approval.id)
      }
      const prompt = `${preface}${approvalReference(approval.id)} needs your approval.`
      const link = this.workspace.sessionLink(session.id)
      return notify({
        text: `${prompt} Approve once or deny in Slack.`,
        blocks: [
          { type: "section", text: { type: "plain_text", text: prompt } },
          ...(link ? [{ type: "context" as const, elements: [{ type: "mrkdwn" as const, text: `Review details in Moyai ${link}` }] }] : []),
          { type: "actions", block_id: `moyai_approval:${watch.target.threadTs ?? unthreadedDM}`, elements: [
            { type: "button", action_id: "approve_once", value: approval.id, style: "primary", text: { type: "plain_text", text: "Approve once" } },
            { type: "button", action_id: "deny", value: approval.id, style: "danger", text: { type: "plain_text", text: "Deny" } },
          ] },
        ],
      }, approval.id)
    } else {
      if (notice !== "failed") return notify(messages[notice])
      return notify(failedModelNotice(run, Boolean(session.botId)) ?? failedNotice(run))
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

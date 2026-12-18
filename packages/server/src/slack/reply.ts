import { canSyncToSlack, type Run, type Session, type SessionEvent } from "@moyai/shared"
import { WebAPIPlatformError } from "@slack/web-api"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"
import { workspaceOutput } from "../workspace/output.js"
import { definitelyRejected, DeliveryError, deliverOnce } from "./delivery.js"
import { SignInRequired } from "../gateway/login.js"
import { checkSyncChannel } from "./sync.js"
import { checkMembership } from "./thread.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"

export type ReplyRefusal =
  | "thread_changed"
  | "participant_unauthorized"
  | "session_changed"
  | "conversation_unlinked"
  | "channel_access"
  | "sender_unlinked"
  | "thread_paused"

export interface Destination {
  managedBotId?: string
  target: SlackTarget
  installation: string
  linkId: string
  cursor: number
  /** Absent on older turns whose output must stay private. */
  nativeReply?: boolean
  /** Only event sequences committed by the authenticated composer may be shared. */
  webMessages?: number[]
  issue?: "missing_scope" | "unavailable"
  refusal?: ReplyRefusal
  through?: number
  pendingDirection?: number
  legacyOffset?: number
}

// A refusal stays silent in Slack: an unverified audience must not learn that
// a reply was withheld. Record it for the session owner and operators instead.
export async function recordReplyRefusal(
  store: Store, session: Pick<Session, "id">, runId: string, watch: Destination, reason: ReplyRefusal, webMessage?: number,
) {
  // A run's answers share one notice. Each web message in it is shared or refused by itself.
  if (watch.refusal && !webMessage) return
  const appended = await store.withSession(session.id, async tx => {
    // Each run has one destination. Serialize the check and append across workers.
    const events = await tx.listEvents(session.id, watch.cursor)
    if (events.some(event => event.runId === runId && event.kind === "status" && event.payload.code === "reply_refused"
      && event.payload.webMessage === webMessage)) {
      return false
    }
    await tx.appendEvent(session.id, runId, "status", {
      message: reason === "thread_paused" ? "Replies are paused in this Slack thread, so your web message was not shared. Mention the bot there to resume."
        : watch.webMessages ? "Your web message could not be shared with this Slack thread."
        : "A Slack reply was withheld because delivery could not be authorized. The full answer stays in this session.",
      code: "reply_refused",
      reason,
      ...(webMessage && { webMessage }),
    })
    return true
  })
  watch.refusal = reason
  // Identifiers only: no message text, Slack channel or sender IDs.
  if (appended) console.warn("Slack reply delivery refused", { sessionId: session.id, runId, reason })
}

// Recheck the audience before each post. A live direction can reach the
// adapter before its event is committed, so include in-flight grants too.
// Returns the refusal reason, or undefined when posting is allowed.
async function postRefusal(
  store: Store, workspace: SlackWorkspace, session: Session, run: Run, watch: Destination,
  source?: Record<string, string>,
): Promise<ReplyRefusal | undefined> {
  const { target, installation, linkId } = watch
  if (watch.managedBotId) {
    if (!source || watch.managedBotId !== session.botId || source.threadTs !== target.threadTs) return "thread_changed"
    const current = await store.getSession(session.id)
    if (!current || current.status === "archived" || current.botId !== session.botId) return "session_changed"
    const grant = await workspace.managed.authorize(current, source)
    if (!grant || grant.installation !== installation) return "conversation_unlinked"
    await checkMembership(grant.client, target.channel, target.senderId)
    return
  }
  const thread = await workspace.threadFor(session)
  if (!thread || thread.installation !== installation || thread.senderId !== target.senderId ||
    thread.channel !== target.channel || thread.threadTs !== target.threadTs) return "thread_changed"
  if (watch.webMessages) {
    if (!thread.threadTs) return "thread_changed"
    if (!thread.channel.startsWith("D")) {
      await checkSyncChannel(await workspace.botClient(installation), thread.workspaceId, thread.senderId, thread.channel)
    }
  } else if (source && source.delivery !== "dm") {
    const bot = await workspace.botClient(installation)
    try {
      await checkMembership(bot, thread.channel, target.senderId)
    } catch (error) {
      // Older installs can post but cannot list members. A signed owner
      // message already identifies its reply thread. An actual denial, a
      // failed lookup or a teammate's direction still requires verification.
      if (!(error instanceof WebAPIPlatformError && error.data.error === "missing_scope"
        && source.delivery === "thread" && target.threadTs && !source.ownerId)) throw error
    }
    const speakers = await workspace.steering.participants(run.id)
    const checked = new Set<string>()
    if (source.ownerId) speakers.push(source)
    for (const speaker of speakers) {
      if (!speaker || !await workspace.steering.authorized(installation, thread.workspaceId, session, speaker, checked)) {
        return "participant_unauthorized"
      }
    }
  }
  const latest = await store.getSession(session.id)
  if (!latest || latest.status === "archived" || latest.userId !== session.userId || latest.teamId !== session.teamId) return "session_changed"
  if (watch.webMessages && (!canSyncToSlack(latest) || (await workspace.current())?.installation !== installation)) return "session_changed"
  const current = await workspace.messages.linkedSender(installation, latest, target.senderId)
  const conversation = target.threadTs ? `${target.channel}:${target.threadTs}` : target.channel
  // A web message is shared under the session's sync as it stands now, so a renewal covers messages still waiting.
  const linked = watch.webMessages ? await workspace.syncsWebMessages(session.id, thread) : current?.linkId === linkId
  if (current && linked && await workspace.messages.ownsConversation(installation, target.senderId, conversation, latest)) return
  return "conversation_unlinked"
}

// A correction can arrive halfway through a message. Wait for the first
// reply that actually started after it, including on replay.
function repliesToDirections(events: SessionEvent[], direction = 0) {
  const replies = new Map<number, "pending" | "answered">
  let started: number | undefined
  for (const event of events) {
    if (event.kind === "user_message" && event.payload.steered) direction = event.seq
    // The runner omits empty segments, so whitespace alone cannot start a reply.
    if (event.kind === "assistant_delta" && typeof event.payload.text === "string" && event.payload.text.trim()) started ??= event.seq
    if (event.kind !== "assistant_segment") continue
    if (direction) {
      const answered = (started ?? event.seq) > direction
      replies.set(event.seq, answered ? "answered" : "pending")
      if (answered) direction = 0
    }
    started = undefined
  }
  return replies
}

export async function replyInPlace(
  store: Store, box: SecretBox, workspace: SlackWorkspace, session: Session, run: Run, watch: Destination,
  renew: () => Promise<void>,
) {
  const { target, installation, linkId } = watch
  if (watch.webMessages) {
    const author = target.channel.startsWith("D") ? "You" : "Session owner"
    for (const seq of watch.webMessages) {
      const [event] = await store.listEvents(session.id, seq - 1, 1, seq)
      if (event?.kind !== "user_message" || event.runId !== run.id || event.payload.userId !== session.userId ||
        event.payload.source || event.payload.automatic || event.payload.background || typeof event.payload.text !== "string") continue
      // Leave space for attribution under Slack's 4,000 character recommendation.
      const parts = event.payload.text.match(/[\s\S]{1,3900}/gu) ?? []
      for (const [index, part] of parts.entries()) {
        if (!await send(seq, index, `${author} · Moyai web\n${part}`)) break
      }
      watch.through = seq
    }
    return
  }

  const start = await store.turnStart(session.id, run.id)
  const source = start?.source as Record<string, string> | undefined
  if (!watch.nativeReply || source?.kind !== "slack" || source.linkId !== linkId ||
    source.channel !== target.channel || (source.ownerId ?? source.senderId) !== target.senderId) return
  const events = (await store.listEvents(session.id, watch.through ?? watch.cursor)).filter(e => e.runId === run.id)
  // Send the opening live. Only completion distinguishes the answer (which can
  // be a question) from another progress update. Approvals travel separately.
  const messages = workspaceOutput(events, watch.through !== undefined)
    .filter(message => typeof message.text === "string" && message.text.trim())
  const replies = repliesToDirections(events, watch.pendingDirection)
  // Claude can look up tools before acknowledging the request. Once work
  // starts, keep progress private even if the agent hasn't spoken yet.
  const first = events.find(event => (event.kind === "tool_call" && event.payload.name !== "ToolSearch")
    || event.kind === "assistant_segment"
    || (event.kind === "assistant_delta" && typeof event.payload.text === "string" && event.payload.text.trim()))
  const opening = watch.through === undefined && watch.legacyOffset === undefined && first?.kind !== "tool_call"
    ? messages[0] : undefined
  for (const message of messages) {
    if (!message.final && replies.get(message.seq) !== "answered" && message !== opening) continue
    const { seq, index, text } = message
    if (index !== undefined && index < (watch.legacyOffset ?? 0)) continue
    if (!await send(seq, index ?? 0, text, source)) return
    if (index === undefined) {
      // A direction can precede the delivery cursor when the opening was
      // already streaming. Preserve it until a later message answers it.
      watch.pendingDirection = replies.get(seq) === "pending" ? seq : undefined
      watch.through = seq
    } else watch.legacyOffset = index + 1
  }

  async function send(seq: number, index: number, text: string, source?: Record<string, string>) {
    let refused: ReplyRefusal | undefined
    try {
      // Fetch credentials before claiming a delivery. A failed refresh
      // cannot have sent anything, so the next worker can safely retry.
      const post = await workspace.prepareReply(watch, session.id)
      const key = `slack:turn:${run.id}:${watch.webMessages ? "web" : "native"}:${seq}:${index}`
      let asleep = false
      const sent = await deliverOnce(store, box, key, { target, text }, async () => {
        // Consume muted output so recovery cannot replay it after a later mention.
        if (asleep) return { channel: target.channel }
        const ts = await post(target, text)
        return { channel: target.channel, ts: ts || undefined }
      }, async () => {
        refused = await postRefusal(store, workspace, session, run, watch, source)
        if (refused) throw new WorkspaceError("Slack delivery refused.", 403)
        await renew()
        if (!watch.managedBotId) asleep = await workspace.steering.asleep(installation, target.channel, target.threadTs)
      })
      // A muted answer stays in the session. The owner must learn that their own message was not shared,
      // and none of its later parts may follow.
      if (watch.webMessages && !sent.ts) {
        await recordReplyRefusal(store, session, run.id, watch, "thread_paused", seq)
        return false
      }
      if (sent.ts && target.threadTs) {
        await store.withSession(session.id, async tx => {
          if (await tx.recordWebhookDelivery(key, "slack")) {
            await tx.appendEvent(session.id, run.id, "conversation_changed", { ts: sent.ts, mirrored: true })
          }
        })
      }
    } catch (error) {
      if (watch.webMessages && (error instanceof DeliveryError || error instanceof SignInRequired ||
        (error instanceof WebAPIPlatformError && definitelyRejected(error)))) {
        await store.appendEvent(session.id, run.id, "status", {
          code: "slack_sync_unavailable", message: "Couldn’t confirm delivery of your web message to Slack.",
        })
        return false
      }
      if (error instanceof WebAPIPlatformError && error.data.error === "missing_scope") {
        watch.issue = "missing_scope"
      } else if (error instanceof WorkspaceError && error.statusCode === 403) {
        await recordReplyRefusal(store, session, run.id, watch, refused ?? "channel_access", watch.webMessages && seq)
        return false
      } else if (error instanceof DeliveryError) {
        watch.issue = "unavailable"
      } else {
        throw error
      }
    }
    return true
  }
}

import { ATTACHMENT_PROMPT, hasVisibleText, Upload, type Run, type Session, type SessionEvent } from "@moyai/shared"
import { WebAPIPlatformError, WebAPIRateLimitedError, type WebClient } from "@slack/web-api"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"
import { repliesToDirections, workspaceOutput } from "../workspace/output.js"
import { DeliveryError, deliverOnce, UnpublishedDeliveryError, type Receipt } from "./delivery.js"
import { SlackAccessDenied } from "./denial.js"
import { postWebFiles } from "./files.js"
import { canSyncTo, postWebMessage, slackConversationId, webFilesComment } from "./sync.js"
import { checkMembership } from "./thread.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"
import { recordRunTiming } from "../telemetry.js"

export type ReplyRefusal =
  | "thread_changed"
  | "participant_unauthorized"
  | "session_changed"
  | "conversation_unlinked"
  | "channel_access"
  | "sender_unlinked"

export interface Destination {
  managedBotId?: string
  target: SlackTarget
  installation: string
  linkId: string
  cursor: number
  /** Absent on older turns whose output must stay private. */
  nativeReply?: boolean
  /** Sequences of the composer's own messages, shared in the session's Slack conversation. */
  webMessages?: number[]
  /** Last of `webMessages` handled. Older records kept this in `through`. */
  webThrough?: number
  /** Set on a web turn in a session that started in Slack: its answers and notices go there too. */
  webAnswers?: boolean
  issue?: "missing_scope" | "unavailable"
  refusal?: ReplyRefusal
  through?: number
  replyPosted?: boolean
  longWaitThrough?: number
  longWaitRetry?: number
  pendingDirection?: number
  legacyOffset?: number
}

// A refusal stays silent in Slack: an unverified audience must not learn that
// a reply was withheld. Record it for the session owner and operators instead.
export async function recordReplyRefusal(
  store: Store, session: Pick<Session, "id">, runId: string, watch: Destination, reason: ReplyRefusal,
) {
  if (watch.refusal) return
  const appended = await store.withSession(session.id, async tx => {
    // Each run has one destination. Serialize the check and append across workers.
    const events = await tx.listEvents(session.id, watch.cursor)
    if (events.some(event => event.runId === runId && event.kind === "status" && event.payload.code === "reply_refused")) {
      return false
    }
    await tx.appendEvent(session.id, runId, "status", {
      message: "A Slack reply was withheld because delivery could not be authorized. The full answer stays in this session.",
      code: "reply_refused",
      reason,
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
  source: Record<string, string>,
): Promise<ReplyRefusal | undefined> {
  const { target, installation, linkId } = watch
  if (watch.managedBotId) {
    if (watch.managedBotId !== session.botId || source.threadTs !== target.threadTs) return "thread_changed"
    const current = await store.getSession(session.id)
    if (!current || current.status === "archived" || current.botId !== session.botId) return "session_changed"
    const grant = await workspace.managed.authorize(current, source)
    if (!grant || grant.installation !== installation) return "conversation_unlinked"
    if (source.delivery !== "dm") await checkMembership(grant.client, target.channel, target.senderId)
    return
  }
  const thread = await workspace.threadFor(session)
  const conversation = slackConversationId(target.channel, target.threadTs)
  if (!thread || thread.installation !== installation || thread.senderId !== target.senderId ||
    thread.channel !== target.channel) return "thread_changed"
  if (slackConversationId(thread.channel, thread.threadTs) !== conversation &&
    (source.delivery !== "dm" || source.threadTs !== target.threadTs ||
      !await workspace.messages.ownsConversation(installation, target.senderId, conversation, session))) return "thread_changed"
  if (source.delivery !== "dm") {
    const anonymous = source.anonymousRoute === "true"
    if (anonymous) {
      if (source.delivery !== "thread" || source.threadTs !== thread.threadTs ||
        run.initiatorSource !== "slack" || run.initiatorUserId != null ||
        !await workspace.steering.anonymousAuthorized(installation, thread.workspaceId, session, source, "delivery")) {
        return "participant_unauthorized"
      }
    } else {
      const bot = await workspace.botClient(installation)
      if (watch.webAnswers) {
        // No signed Slack message vouches for the room, so answers need the same check as the web message.
        if (!await canSyncTo(bot, thread.workspaceId, target.senderId, thread.channel)) return "channel_access"
      } else try {
        await checkMembership(bot, thread.channel, target.senderId)
      } catch (error) {
        // Older installs can post but cannot list members. A signed owner
        // message already identifies its reply thread. An actual denial, a
        // failed lookup or a teammate's direction still requires verification.
        if (!(error instanceof WebAPIPlatformError && error.data.error === "missing_scope"
          && source.delivery === "thread" && target.threadTs && !source.ownerId)) throw error
      }
    }
    const speakers = await workspace.steering.participants(run.id)
    const checked = new Set<string>()
    if (source.ownerId && !anonymous) speakers.push(source)
    for (const speaker of speakers) {
      if (!speaker || !await workspace.steering.authorized(installation, thread.workspaceId, session, speaker, checked)) {
        return "participant_unauthorized"
      }
    }
  }
  const latest = await store.getSession(session.id)
  if (!latest || latest.status === "archived" || latest.userId !== session.userId || latest.teamId !== session.teamId) return "session_changed"
  const current = await workspace.messages.linkedSender(installation, latest, target.senderId)
  if (current?.linkId === linkId && await workspace.messages.ownsConversation(installation, target.senderId, conversation, latest)) return
  return "conversation_unlinked"
}

// A correction can arrive halfway through a message. Wait for the first
// reply that actually started after it, including on replay.
export async function replyInPlace(
  store: Store, box: SecretBox, workspace: SlackWorkspace, session: Session, run: Run, watch: Destination,
  renew: () => Promise<void>,
) {
  const { target, installation, linkId } = watch
  // A web turn has no Slack event. Its watch was bound to the owner's own conversation when it was queued.
  const source = watch.webAnswers
    ? { kind: "slack", linkId, channel: target.channel, senderId: target.senderId,
      delivery: target.channel.startsWith("D") ? "dm" : "thread", ...(target.threadTs && { threadTs: target.threadTs }) } as Record<string, string>
    : (await store.turnStart(session.id, run.id))?.source as Record<string, string> | undefined
  if (!watch.nativeReply || source?.kind !== "slack" || source.linkId !== linkId ||
    source.channel !== target.channel || (source.ownerId ?? source.senderId) !== target.senderId) return
  const events = (await store.listEvents(session.id, watch.through ?? watch.cursor)).filter(e => e.runId === run.id)
  // Send the opening live. Only completion distinguishes the answer (which can
  // be a question) from another progress update. Approvals travel separately.
  const messages = workspaceOutput(events, watch.through !== undefined)
    .filter(message => typeof message.text === "string" && hasVisibleText(message.text))
  const replies = repliesToDirections(events, watch.pendingDirection)
  // Claude can look up tools before acknowledging the request. Once work
  // starts, keep progress private even if the agent hasn't spoken yet.
  const first = events.find(event => (event.kind === "tool_call" && event.payload.name !== "ToolSearch")
    || event.kind === "assistant_segment"
    || (event.kind === "assistant_delta" && typeof event.payload.text === "string" && hasVisibleText(event.payload.text)))
  const opening = watch.through === undefined && watch.legacyOffset === undefined && first?.kind !== "tool_call"
    ? messages[0] : undefined
  const outgoing = messages.filter(message => message.final || replies.get(message.seq) === "answered" || message === opening)
    .map(({ seq, index, text }) => ({ seq, index, text, status: false }))
  const pending = watch.longWaitRetry
  const statusEvents = pending !== undefined && pending > (watch.longWaitThrough ?? 0) &&
    pending <= (watch.through ?? watch.cursor) && !watch.replyPosted && !run.finishedAt
    ? [...await store.listEvents(session.id, pending - 1, 1, pending), ...events]
    : events
  // The agent's own update says more than the generic wait notice.
  const updated = events.some(event => event.kind === "tool_call" && /(?:^|\W|__)send_update$/.test(String(event.payload.name)))
  for (const event of statusEvents) {
    if (event.runId === run.id && event.kind === "status" && event.payload.code === "long_wait" &&
      event.seq > (watch.longWaitThrough ?? 0) && typeof event.payload.message === "string") {
      outgoing.push({ seq: event.seq, index: undefined, text: event.payload.message, status: true })
    }
  }
  for (const { seq, index, text, status } of outgoing.sort((a, b) => a.seq - b.seq)) {
    if (index !== undefined && index < (watch.legacyOffset ?? 0)) continue
    if (status && (watch.replyPosted || updated || (watch.longWaitRetry === seq && run.finishedAt))) {
      watch.longWaitThrough = seq
      continue
    }
    try {
      const refused = await postRefusal(store, workspace, session, run, watch, source)
      if (refused) {
        if (status) {
          watch.longWaitThrough = seq
          continue
        }
        await recordReplyRefusal(store, session, run.id, watch, refused)
        return
      }
      // Fetch credentials before claiming a delivery. A failed refresh
      // cannot have sent anything, so the next worker can safely retry.
      const post = await workspace.prepareReply(installation, session.id, watch.managedBotId)
      await renew()
      const key = `slack:turn:${run.id}:native:${seq}:${index ?? 0}`
      let asleep = false
      const sent = await deliverOnce(store, box, key, { target, text }, async () => {
        // Consume muted output so recovery cannot replay it after a later mention.
        if (asleep) return { channel: target.channel }
        const ts = await post(target, text)
        if (ts) recordRunTiming(store, run, "slack", status ? "progress" : "assistant", Date.now())
        return { channel: target.channel, ts: ts || undefined }
      }, async () => {
        if (!watch.managedBotId) asleep = await workspace.steering.asleep(installation, target.channel, target.threadTs)
      })
      if (sent.ts && !status) watch.replyPosted = true
      if (sent.ts && target.threadTs) {
        await store.appendEvent(session.id, run.id, "conversation_changed", { ts: sent.ts, mirrored: true })
      }
    } catch (error) {
      if (error instanceof WebAPIRateLimitedError) throw error
      if (status) {
        if (watch.longWaitRetry === seq) watch.longWaitThrough = seq
        else watch.longWaitRetry = seq
        continue
      } else if (error instanceof WorkspaceError && error.statusCode === 403) {
        // checkMembership could not place the requester in the channel.
        await recordReplyRefusal(store, session, run.id, watch, "channel_access")
        return
      } else if (error instanceof WebAPIPlatformError && error.data.error === "missing_scope") {
        watch.issue = "missing_scope"
      } else if (error instanceof DeliveryError) {
        watch.issue = "unavailable"
      } else {
        throw error
      }
    }
    if (status) {
      watch.longWaitThrough = seq
      continue
    }
    if (index === undefined) {
      // A direction can precede the delivery cursor when the opening was
      // already streaming. Preserve it until a later message answers it.
      watch.pendingDirection = replies.get(seq) === "pending" ? seq : undefined
      watch.through = seq
    } else watch.legacyOffset = index + 1
  }
}

// Each message is checked against the thread as it stands when it is sent. One
// that cannot be shared stays in Moyai, and the owner is told in the web chat.
export async function shareWebMessages(
  store: Store, box: SecretBox, workspace: SlackWorkspace, session: Session, run: Run, watch: Destination,
  renew: () => Promise<void>,
) {
  const { target, installation } = watch
  const { channel, threadTs, senderId } = target
  const withheld = async (bot: WebClient) => {
    const current = await workspace.current()
    const workspaceId = current?.workspaceId
    if (!workspaceId || current?.installation !== installation || !await workspace.messages.ownsConversation(installation, senderId, slackConversationId(channel, threadTs), session)
      || (!channel.startsWith("D") && !await canSyncTo(bot, workspaceId, senderId, channel))) {
      return "Your web message stayed in Moyai. You and Moyai no longer share this session’s Slack thread."
    }
    if (await workspace.steering.asleep(installation, channel, threadTs)) {
      return "Your web message stayed in Moyai. Replies are paused in the Slack thread. Mention Moyai there to resume."
    }
  }
  // Keeps the web chat from showing the Slack copy beside the original. Slack returns no timestamp for a file post.
  const mirrored = async ({ ts, fileId }: Receipt) => {
    if (ts || fileId) await store.appendEvent(session.id, run.id, "conversation_changed", { ...(ts ? { ts } : { fileId }), mirrored: true })
  }
  // Returns what to tell the owner, or nothing once the message and its files are posted.
  const share = async (seq: number, text: string, uploads: Upload[]) => {
    const key = `slack:turn:${run.id}:web:${seq}`
    let failed = "Slack did not accept or confirm your web message. It may be missing from the Slack thread."
    try {
      const bot = await workspace.botClient(installation)
      const kept = await withheld(bot)
      if (kept) return kept
      await renew()
      if (text) await mirrored(await deliverOnce(store, box, key, { target, text }, () => postWebMessage(bot, target, text, session.id)))
      if (!uploads.length) return
      failed = "Slack did not accept or confirm the files on your web message. They may be missing from the Slack thread."
      const comment = text ? undefined : await webFilesComment(bot, senderId)
      await mirrored(await deliverOnce(store, box, `${key}:files`, { target, uploads }, () =>
        postWebFiles(bot, target, uploads, comment, id => store.attachments.read(session.id, id), async () => {
          if (await withheld(bot)) throw new UnpublishedDeliveryError("The Slack thread is no longer available.", 403)
          await renew()
        })))
    } catch (error) {
      if (!(error instanceof DeliveryError || error instanceof UnpublishedDeliveryError || error instanceof SlackAccessDenied
        || error instanceof WebAPIPlatformError)) throw error
      return failed
    }
  }
  for (const seq of watch.webMessages?.filter(seq => seq > (watch.webThrough ?? watch.through ?? 0)) ?? []) {
    const payload = (await store.listEvents(session.id, seq - 1, 1, seq))[0]?.payload ?? {}
    const uploads = Upload.array().parse(payload.uploads ?? [])
    // The composer fills in this text for a message that has only files. Nobody typed it, so it stays in Moyai.
    const typed = typeof payload.text === "string" && !(uploads.length && payload.text === ATTACHMENT_PROMPT) ? payload.text.trim() : ""
    const kept = (typed || uploads.length) && await share(seq, typed, uploads)
    if (kept) await store.appendEvent(session.id, run.id, "status", { code: "web_message_kept", message: kept })
    watch.webThrough = seq
  }
}

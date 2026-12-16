import type { Run, Session, SessionEvent } from "@moyai/shared"
import { WebAPIPlatformError } from "@slack/web-api"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"
import { workspaceOutput } from "../workspace/output.js"
import { DeliveryError, deliverOnce } from "./delivery.js"
import { checkMembership } from "./thread.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"

export interface Destination {
  target: SlackTarget
  installation: string
  linkId: string
  cursor: number
  /** Absent on older turns whose output must stay private. */
  nativeReply?: boolean
  issue?: "missing_scope" | "unavailable"
  working?: boolean
  through?: number
  pendingDirection?: number
  legacyOffset?: number
}

// Recheck the audience before each post. A live direction can reach the
// adapter before its event is committed, so include in-flight grants too.
async function canPost(
  store: Store, workspace: SlackWorkspace, session: Session, run: Run, watch: Destination,
  source: Record<string, string>,
) {
  const { target, installation, linkId } = watch
  const thread = await workspace.threadFor(session)
  if (!thread || thread.installation !== installation || thread.senderId !== target.senderId ||
    thread.channel !== target.channel || thread.threadTs !== target.threadTs) return false
  if (source.delivery !== "dm") {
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
      if (!speaker || !await workspace.steering.authorized(installation, thread.workspaceId, session, speaker, checked)) return false
    }
  }
  const latest = await store.getSession(session.id)
  if (!latest || latest.status === "archived" || latest.userId !== session.userId || latest.teamId !== session.teamId) return false
  const current = await workspace.messages.linkedSender(installation, latest, target.senderId)
  const conversation = target.threadTs ? `${target.channel}:${target.threadTs}` : target.channel
  return current?.linkId === linkId && workspace.messages.ownsConversation(installation, target.senderId, conversation, latest)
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
  const needsOpening = !watch.working && watch.through === undefined
  // Slack's typing indicator can't carry a link. On a direct request that
  // starts silently with a tool, make the working message the opening.
  const tool = needsOpening && !messages.length && source.intent !== "reply"
    && !events.some(event => event.kind === "assistant_message") && events.find(event => event.kind === "tool_call")
  if (tool) messages.push({ seq: tool.seq, index: undefined, text: "Working…", final: false })
  for (const message of messages) {
    if (!message.final && replies.get(message.seq) !== "answered" && !(needsOpening && message === messages[0])) continue
    const { seq, index, text } = message
    if (index !== undefined && index < (watch.legacyOffset ?? 0)) continue
    try {
      if (!await canPost(store, workspace, session, run, watch, source)) return
      // Fetch credentials before claiming a delivery. A failed refresh
      // cannot have sent anything, so the next worker can safely retry.
      const post = await workspace.prepareReply(installation, session.id)
      await renew()
      const key = `slack:turn:${run.id}:native:${seq}:${index ?? 0}`
      const sent = await deliverOnce(store, box, key, { target, text }, async () => {
        const ts = await post(target, text)
        return { channel: target.channel, ts: ts || undefined }
      })
      if (sent.ts && target.threadTs) {
        await store.appendEvent(session.id, run.id, "conversation_changed", { ts: sent.ts, mirrored: true })
      }
    } catch (error) {
      if (error instanceof WebAPIPlatformError && error.data.error === "missing_scope") {
        watch.issue = "missing_scope"
      } else if (error instanceof WorkspaceError && error.statusCode === 403) {
        return
      } else if (error instanceof DeliveryError) {
        watch.issue = "unavailable"
      } else {
        throw error
      }
    }
    if (tool) watch.working = true
    else if (index === undefined) {
      // A direction can precede the delivery cursor when the opening was
      // already streaming. Preserve it until a later message answers it.
      watch.pendingDirection = replies.get(seq) === "pending" ? seq : undefined
      watch.through = seq
    } else watch.legacyOffset = index + 1
  }
}

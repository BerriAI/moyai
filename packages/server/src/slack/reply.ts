import type { Run, Session } from "@moyai/shared"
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
  through?: number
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
  const messages = workspaceOutput(events, watch.through !== undefined)
  for (const { seq, index, text } of messages) {
    if (index !== undefined && index < (watch.legacyOffset ?? 0)) continue
    if (typeof text !== "string" || !text.trim()) continue
    try {
      if (!await canPost(store, workspace, session, run, watch, source)) return
      // Fetch credentials before claiming a delivery. A failed refresh
      // cannot have sent anything, so the next worker can safely retry.
      const post = await workspace.prepareReply(installation)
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
    if (index === undefined) watch.through = seq
    else watch.legacyOffset = index + 1
  }
}

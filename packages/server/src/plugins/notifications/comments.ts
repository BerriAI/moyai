import { createHash, randomUUID } from "node:crypto"
import {
  MAX_COMMENT_LENGTH, type CommentPayload, type MentionedPerson, type PersonMention, type Session, type SessionEvent,
} from "@moyai/shared"
import { directoryId, findDirectoryUser } from "../../auth/accounts.js"
import type { AuthUser } from "../../auth/auth.js"
import type { Store } from "../../db/store.js"
import { verifiedEmail } from "../../runtime/bot-access.js"
import type { SessionOrchestrator } from "../../runtime/lifecycle.js"
import { notificationStore, type NotificationRecord } from "./store.js"

/** A comment that cannot be posted. The message is shown to the person who wrote it. */
export class CommentRefused extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

// How much of a comment its notification line carries. The whole comment stays in the transcript.
const PREVIEW_LENGTH = 280
const preview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH).replace(/[\uD800-\uDBFF]$/, "")

/** Whether this person was asked into the session. An agent acting for them was not. */
export function askedInto(store: Store, user: AuthUser, session: Pick<Session, "id">) {
  return notificationStore(store).isAsked(session.id, directoryId(user))
}

/**
 * The accounts a message names, checked against its text the way skill and connector mentions are.
 * The same accounts `/api/people` offers: active, with a proven email, and not the sender.
 */
async function mentionedPeople(store: Store, user: AuthUser, text: string, people: PersonMention[]): Promise<MentionedPerson[]> {
  const accounts = await store.listUsers()
  const named: MentionedPerson[] = []
  let cursor = 0
  for (const item of [...people].sort((a, b) => a.start - b.start)) {
    const matches = accounts.filter(account => verifiedEmail(account) === item.email)
    const [account] = matches
    // One answer for every refusal, so it does not say which emails have accounts.
    if (matches.length !== 1 || account.id === user.id || account.id === directoryId(user) || account.grantIds.includes(user.id)) {
      throw new CommentRefused("You can ask in a teammate with an active account, and not yourself.")
    }
    const label = "@" + (account.name || item.email)
    if (item.start < cursor || !text.startsWith(label, item.start)) throw new CommentRefused("Invalid message mention.")
    cursor = item.start + label.length
    named.push({ start: item.start, userId: account.id, name: account.name || item.email })
  }
  return named
}

/**
 * Posts a comment between people. The owner's comment asks in everyone it names, and a reply from someone
 * asked in goes back to the owner. Either way the agent does not run. Returns null for a repeated operation key.
 */
export async function postComment(store: Store, orchestrator: Pick<SessionOrchestrator, "emitEvent">, user: AuthUser, session: Session,
  input: { content: string; people?: PersonMention[]; operationKey?: string }): Promise<SessionEvent | null> {
  const owner = session.userId === user.id
  const me = directoryId(user)
  if (!owner && !await askedInto(store, user, session)) throw new CommentRefused("Session not found", 404)
  if (!owner && input.people?.length) throw new CommentRefused("Only the session's owner can ask people in.", 403)
  if (session.incognito) throw new CommentRefused("Incognito chats stay private, so nobody can be asked in.")
  if (session.botId || session.taskKey) throw new CommentRefused("People can be asked into your own chat sessions only.")
  if (input.content.length > MAX_COMMENT_LENGTH) throw new CommentRefused(`Keep a message to a teammate under ${MAX_COMMENT_LENGTH} characters.`)
  const people = owner ? await mentionedPeople(store, user, input.content, input.people ?? []) : undefined
  const ownerId = owner ? me : (await findDirectoryUser(store, session.userId))?.id ?? session.userId
  const author = { id: me, name: user.name || user.email }
  const key = input.operationKey
    && `comment:${createHash("sha256").update(JSON.stringify([session.id, me, input.operationKey])).digest("hex")}`

  return store.withSession(session.id, async (tx, current) => {
    const notifications = notificationStore(tx)
    // Checked again with the session locked, so a reply cannot land after its writer was removed.
    if (current.incognito || (!owner && !await notifications.isAsked(session.id, me))) throw new CommentRefused("Session not found", 404)
    if (key && !await tx.recordWebhookDelivery(key, "comment")) return null
    const payload: CommentPayload = { text: input.content, author, ...(people && { people }) }
    // Inside a database transaction the store tells other readers itself when it commits.
    const event = tx === store ? await orchestrator.emitEvent(session.id, null, "comment", { ...payload })
      : await tx.appendEvent(session.id, null, "comment", { ...payload })
    const line = (recipientId: string, recipientName: string, kind: NotificationRecord["kind"]): NotificationRecord => ({
      id: `ntf-${randomUUID()}`, sessionId: session.id, recipientId, recipientName, actorId: me, actorName: author.name,
      kind, eventSeq: event.seq, text: preview(input.content),
    })
    if (people) {
      // Naming someone twice in one comment still sends them one line.
      const once = new Map(people.map(person => [person.userId, person.name]))
      await notifications.saveNotifications([...once].map(([id, name]) => line(id, name, "asked")))
    } else {
      await notifications.markAnswered(session.id, me)
      await notifications.saveNotifications([line(ownerId, "", "replied")])
    }
    return event
  })
}

import { z } from "zod"

/** A teammate picked from the composer menu. `start` is where "@Name" begins in the message. */
export const PersonMentionSchema = z.object({
  start: z.number().int().nonnegative(),
  email: z.string().trim().toLowerCase().min(3).max(254),
})
export const PersonMentions = z.array(PersonMentionSchema).max(20)
export type PersonMention = z.infer<typeof PersonMentionSchema>

/** A mention as the transcript keeps it. The name is the directory's, checked against the text when it was sent. */
export interface MentionedPerson { start: number; userId: string; name: string }

/** What a `comment` event carries. People write comments to each other, and the agent never runs on one. */
export interface CommentPayload {
  text: string
  author: { id: string; name: string }
  /** The people this comment asked in. Absent on a reply. */
  people?: MentionedPerson[]
}

/** The longest comment or reply one message may carry. */
export const MAX_COMMENT_LENGTH = 10_000

export type SessionNotificationKind = "asked" | "replied"

/** One line in a person's Notifications tab: they were asked into a session, or someone they asked replied. */
export interface SessionNotification {
  id: string
  kind: SessionNotificationKind
  sessionId: string
  sessionTitle: string
  /** Who asked or replied. */
  from: string
  text: string
  /** The comment to open the session on. */
  eventSeq: number
  createdAt: string
  read: boolean
  /** Whether the person asked has replied since. Always false on a reply. */
  answered: boolean
}

export interface SessionNotifications { notifications: SessionNotification[]; unread: number }

/** Someone asked into a session, and whether they have replied since they were last asked. */
export interface AskedPerson { userId: string; name: string; answered: boolean }

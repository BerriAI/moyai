import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { sql } from "drizzle-orm"
import type { AskedPerson, SessionNotification, SessionNotificationKind } from "@moyai/shared"
import { defineSessionScopedSlice, type MemoryOwner, type MemorySlice } from "../../db/slice.js"
import type { Store } from "../../db/store.js"

/** A notification as it is stored. People are named by their directory ID. */
export interface NotificationRecord {
  id: string
  sessionId: string
  recipientId: string
  recipientName: string
  actorId: string
  actorName: string
  kind: SessionNotificationKind
  eventSeq: number
  text: string
}

/** How many lines one person's Notifications tab lists. The unread count covers every line they have. */
export const NOTIFICATION_PAGE = 100

// Who was asked into which session, and what each person has to read. One line per person, session and
// direction, so asking the same person again moves their line to the new comment and never adds a second.
export interface NotificationStore {
  /**
   * Writes each line, or replaces the one its person already has from the same sender in this session, which is
   * unread and unanswered again. All of them are written or none. Each names a different person.
   */
  saveNotifications(records: NotificationRecord[]): Promise<void>
  /**
   * Newest first, for the person they were sent to only. A line is left out while this sign-in cannot open its
   * session: an incognito session, or a reply about a session a person owns under another of their sign-ins.
   */
  listNotifications(recipientId: string, viewerId: string): Promise<{ notifications: SessionNotification[]; unread: number }>
  /** Marks the named lines read, or all of them without `ids`. Only the recipient's own lines change. */
  markNotificationsRead(recipientId: string, ids?: string[]): Promise<void>
  /** Whether this person was asked into the session and has not been removed since. */
  isAsked(sessionId: string, userId: string): Promise<boolean>
  /** Notes that this person replied to every ask they had in the session. Having replied, they have read it. */
  markAnswered(sessionId: string, userId: string): Promise<void>
  /** The people asked into a session, by name. */
  sessionAsks(sessionId: string): Promise<AskedPerson[]>
  /** Takes back a person's invitation and the line that told them about it. False when they had none. */
  removeAsk(sessionId: string, userId: string): Promise<boolean>
}

// Sorted here, not by the database, so both stores agree whatever the database's collation.
const byName = (people: AskedPerson[]) => people.sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId))

type Row = {
  id: string; kind: SessionNotificationKind; session_id: string; title: string; actor_name: string; text: string
  event_seq: number; created_at: Date | string; read: boolean; answered: boolean
}

class PostgresNotifications implements NotificationStore {
  constructor(private readonly db: NodePgDatabase<Record<string, unknown>>) {}

  async saveNotifications(records: NotificationRecord[]) {
    if (!records.length) return
    const values = records.map(n => sql`(${n.id}, ${n.sessionId}, ${n.recipientId}, ${n.recipientName}, ${n.actorId}, ${n.actorName}, ${n.kind}, ${n.eventSeq}, ${n.text})`)
    await this.db.execute(sql`INSERT INTO session_notifications
        (id, session_id, recipient_id, recipient_name, actor_id, actor_name, kind, event_seq, text)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT (session_id, recipient_id, actor_id, kind) DO UPDATE SET
        recipient_name = excluded.recipient_name, actor_name = excluded.actor_name, event_seq = excluded.event_seq,
        text = excluded.text, created_at = now(), read_at = NULL, answered_at = NULL`)
  }

  async listNotifications(recipientId: string, viewerId: string) {
    const visible = sql`FROM session_notifications n JOIN sessions s ON s.id = n.session_id
      WHERE n.recipient_id = ${recipientId} AND NOT s.incognito AND (n.kind = 'asked' OR s.user_id = ${viewerId})`
    const [{ rows }, count] = await Promise.all([
      this.db.execute<Row>(sql`SELECT n.id, n.kind, n.session_id, s.title, n.actor_name, n.text, n.event_seq, n.created_at,
          n.read_at IS NOT NULL AS read, n.answered_at IS NOT NULL AS answered ${visible}
        ORDER BY n.created_at DESC, n.id LIMIT ${NOTIFICATION_PAGE}`),
      this.db.execute<{ unread: number }>(sql`SELECT count(*)::int AS unread ${visible} AND n.read_at IS NULL`),
    ])
    return {
      notifications: rows.map(row => ({
        id: row.id, kind: row.kind, sessionId: row.session_id, sessionTitle: row.title, from: row.actor_name, text: row.text,
        eventSeq: row.event_seq, createdAt: new Date(row.created_at).toISOString(), read: row.read, answered: row.answered,
      })),
      unread: count.rows[0]?.unread ?? 0,
    }
  }

  async markNotificationsRead(recipientId: string, ids?: string[]) {
    if (ids && !ids.length) return
    const named = ids ? sql`AND id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})` : sql``
    await this.db.execute(sql`UPDATE session_notifications SET read_at = now()
      WHERE recipient_id = ${recipientId} AND read_at IS NULL ${named}`)
  }

  async isAsked(sessionId: string, userId: string) {
    const { rows } = await this.db.execute(sql`SELECT 1 FROM session_notifications
      WHERE session_id = ${sessionId} AND recipient_id = ${userId} AND kind = 'asked' LIMIT 1`)
    return rows.length > 0
  }

  async markAnswered(sessionId: string, userId: string) {
    await this.db.execute(sql`UPDATE session_notifications SET answered_at = now(), read_at = COALESCE(read_at, now())
      WHERE session_id = ${sessionId} AND recipient_id = ${userId} AND kind = 'asked' AND answered_at IS NULL`)
  }

  async sessionAsks(sessionId: string) {
    const { rows } = await this.db.execute<{ user_id: string; name: string; answered: boolean }>(sql`
      SELECT recipient_id AS user_id, (array_agg(recipient_name ORDER BY created_at DESC))[1] AS name, bool_and(answered_at IS NOT NULL) AS answered
      FROM session_notifications WHERE session_id = ${sessionId} AND kind = 'asked'
      GROUP BY recipient_id`)
    return byName(rows.map(row => ({ userId: row.user_id, name: row.name, answered: row.answered })))
  }

  async removeAsk(sessionId: string, userId: string) {
    const removed = await this.db.execute(sql`DELETE FROM session_notifications
      WHERE session_id = ${sessionId} AND recipient_id = ${userId} AND kind = 'asked'`)
    return Boolean(removed.rowCount)
  }
}

type Saved = NotificationRecord & { createdAt: string; readAt: string | null; answeredAt: string | null }

class MemoryNotifications implements NotificationStore, MemorySlice {
  private sessionNotifications = new Map<string, Saved>()

  constructor(private readonly store: MemoryOwner) {}

  snapshot() {
    return { sessionNotifications: this.sessionNotifications }
  }

  restore(snapshot: Record<string, unknown>) {
    Object.assign(this, snapshot)
  }

  sessionDeleted(sessionId: string) {
    for (const [key, saved] of this.sessionNotifications) if (saved.sessionId === sessionId) this.sessionNotifications.delete(key)
  }

  private key(n: Pick<NotificationRecord, "sessionId" | "recipientId" | "actorId" | "kind">) {
    return JSON.stringify([n.sessionId, n.recipientId, n.actorId, n.kind])
  }

  private asks(sessionId: string, userId?: string) {
    return [...this.sessionNotifications.values()].filter(saved => saved.sessionId === sessionId && saved.kind === "asked"
      && (userId === undefined || saved.recipientId === userId))
  }

  async saveNotifications(records: NotificationRecord[]) {
    for (const n of records) {
      const key = this.key(n)
      const id = this.sessionNotifications.get(key)?.id ?? n.id
      // Deleting first moves the line to the end, which is the newest place.
      this.sessionNotifications.delete(key)
      this.sessionNotifications.set(key, { ...n, id, createdAt: new Date().toISOString(), readAt: null, answeredAt: null })
    }
  }

  async listNotifications(recipientId: string, viewerId: string) {
    const sessions = new Map(this.store.sessionsNow().map(session => [session.id, session]))
    const titles = new Map<string, string>()
    const mine = [...this.sessionNotifications.values()].filter(saved => {
      const session = sessions.get(saved.sessionId)
      if (saved.recipientId !== recipientId || !session || session.incognito) return false
      if (saved.kind === "replied" && session.userId !== viewerId) return false
      titles.set(session.id, session.title)
      return true
    }).reverse()
    return {
      notifications: mine.slice(0, NOTIFICATION_PAGE).map(saved => ({
        id: saved.id, kind: saved.kind, sessionId: saved.sessionId, sessionTitle: titles.get(saved.sessionId)!, from: saved.actorName,
        text: saved.text, eventSeq: saved.eventSeq, createdAt: saved.createdAt, read: saved.readAt !== null, answered: saved.answeredAt !== null,
      })),
      unread: mine.filter(saved => saved.readAt === null).length,
    }
  }

  async markNotificationsRead(recipientId: string, ids?: string[]) {
    const named = ids && new Set(ids)
    for (const saved of this.sessionNotifications.values()) {
      if (saved.recipientId === recipientId && saved.readAt === null && (!named || named.has(saved.id))) saved.readAt = new Date().toISOString()
    }
  }

  async isAsked(sessionId: string, userId: string) {
    return this.asks(sessionId, userId).length > 0
  }

  async markAnswered(sessionId: string, userId: string) {
    for (const saved of this.asks(sessionId, userId)) {
      if (saved.answeredAt !== null) continue
      saved.answeredAt = new Date().toISOString()
      saved.readAt ??= saved.answeredAt
    }
  }

  async sessionAsks(sessionId: string) {
    const people = new Map<string, AskedPerson>()
    // Map order is oldest write first, so the last name seen for a person is their newest.
    for (const saved of this.asks(sessionId)) {
      const known = people.get(saved.recipientId)
      people.set(saved.recipientId, { userId: saved.recipientId, name: saved.recipientName, answered: (known?.answered ?? true) && saved.answeredAt !== null })
    }
    return byName([...people.values()])
  }

  async removeAsk(sessionId: string, userId: string) {
    const asks = this.asks(sessionId, userId)
    for (const saved of asks) this.sessionNotifications.delete(this.key(saved))
    return asks.length > 0
  }
}

export const notificationsSlice = defineSessionScopedSlice<NotificationStore>({
  id: "notifications",
  operations: {
    saveNotifications: "write", listNotifications: "read", markNotificationsRead: "write", isAsked: "read",
    markAnswered: "write", sessionAsks: "read", removeAsk: "write",
  },
  postgres: db => new PostgresNotifications(db),
  memory: store => new MemoryNotifications(store),
})

/** The notifications of this store. Inside a store transaction, pass the transaction's store. */
export function notificationStore(store: Pick<Store, "slice">): NotificationStore {
  return store.slice(notificationsSlice)
}

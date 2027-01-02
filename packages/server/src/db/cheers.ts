import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { sql } from "drizzle-orm"
import type { MediaCheer, MediaCheers } from "@moyai/shared"
import { defineSessionScopedSlice, type MemorySlice } from "./slice.js"
import type { Store } from "./store.js"

// Who cheered each picture or video a session showed. One cheer per person per file, deleted with the session.
export interface CheerStore {
  /** Adds or removes one person's cheer on a file. False when it was already as asked, so a repeat changes nothing. */
  setCheer(sessionId: string, file: string, person: MediaCheer, cheered: boolean): Promise<boolean>
  /** Everyone who cheers this file now, in the order they cheered. */
  fileCheers(sessionId: string, file: string): Promise<MediaCheer[]>
  /** The same for every cheered file of the session, by file name. */
  sessionCheers(sessionId: string): Promise<MediaCheers>
}

type Row = { name: string; user_id: string; user_name: string }
const cheer = (row: Pick<Row, "user_id" | "user_name">): MediaCheer => ({ userId: row.user_id, name: row.user_name })

class PostgresCheers implements CheerStore {
  constructor(private readonly db: NodePgDatabase<Record<string, unknown>>) {}

  async setCheer(sessionId: string, file: string, person: MediaCheer, cheered: boolean) {
    const result = cheered
      ? await this.db.execute(sql`INSERT INTO session_cheers (session_id, name, user_id, user_name)
          VALUES (${sessionId}, ${file}, ${person.userId}, ${person.name}) ON CONFLICT DO NOTHING`)
      : await this.db.execute(sql`DELETE FROM session_cheers
          WHERE session_id = ${sessionId} AND name = ${file} AND user_id = ${person.userId}`)
    return Boolean(result.rowCount)
  }

  async fileCheers(sessionId: string, file: string) {
    const { rows } = await this.db.execute<Row>(sql`SELECT user_id, user_name FROM session_cheers
      WHERE session_id = ${sessionId} AND name = ${file} ORDER BY seq`)
    return rows.map(cheer)
  }

  async sessionCheers(sessionId: string) {
    const { rows } = await this.db.execute<Row>(sql`SELECT name, user_id, user_name FROM session_cheers
      WHERE session_id = ${sessionId} ORDER BY seq`)
    const cheers: MediaCheers = {}
    for (const row of rows) (cheers[row.name] ??= []).push(cheer(row))
    return cheers
  }
}

class MemoryCheers implements CheerStore, MemorySlice {
  // Session, then file, then the people who cheer it in the order they did.
  private cheers = new Map<string, Map<string, MediaCheer[]>>()

  snapshot() {
    return { cheers: this.cheers }
  }

  restore(snapshot: Record<string, unknown>) {
    Object.assign(this, snapshot)
  }

  sessionDeleted(sessionId: string) {
    this.cheers.delete(sessionId)
  }

  async setCheer(sessionId: string, file: string, person: MediaCheer, cheered: boolean) {
    const files = this.cheers.get(sessionId) ?? new Map<string, MediaCheer[]>()
    const people = files.get(file) ?? []
    const at = people.findIndex(other => other.userId === person.userId)
    if (cheered === at >= 0) return false
    if (cheered) people.push({ userId: person.userId, name: person.name })
    else people.splice(at, 1)
    if (people.length) files.set(file, people)
    else files.delete(file)
    if (files.size) this.cheers.set(sessionId, files)
    else this.cheers.delete(sessionId)
    return true
  }

  async fileCheers(sessionId: string, file: string) {
    return structuredClone(this.cheers.get(sessionId)?.get(file) ?? [])
  }

  async sessionCheers(sessionId: string) {
    return Object.fromEntries(structuredClone([...this.cheers.get(sessionId) ?? []]))
  }
}

export const cheersSlice = defineSessionScopedSlice<CheerStore>({
  id: "cheers",
  operations: { setCheer: "write", fileCheers: "read", sessionCheers: "read" },
  postgres: db => new PostgresCheers(db),
  memory: () => new MemoryCheers(),
})

/** The cheers of this store. Inside a store transaction, pass the transaction's store. */
export function cheerStore(store: Pick<Store, "slice">): CheerStore {
  return store.slice(cheersSlice)
}

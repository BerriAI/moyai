import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type pg from "pg"
import { MAX_UPLOADS, type Session, type Upload } from "@moyai/shared"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"

type Bytes = { size: number; signal: AbortSignal; read(): Promise<Readable> }
interface Source extends Bytes {
  sessionId: string
  reference: string
}
type Owner = { id: string; teamId: string | null }

type File = { head: Buffer; body: Readable }
export interface AttachmentStore {
  open(source: Source): Promise<File>
  read(sessionId: string, reference: string): Promise<File | undefined>
  // A file attached in the composer is a draft of its uploader until a sent message claims it.
  draft(owner: Owner, file: Upload, bytes: Bytes): Promise<void>
  discard(owner: Owner, id: string): Promise<void>
  claim(session: Session, ids: string[]): Promise<Upload[]>
}

// Several tabs may hold drafts.
const maxDrafts = MAX_UPLOADS * 3
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}
const unavailable = () => fail(409, "An attachment expired or is unavailable. Remove it and attach it again.")
const tooMany = () => fail(429, "Too many pending uploads. Remove unused files or try again later.")

// Validate the declared length before publishing any part of an attachment.
// Stream in bounded chunks without holding a database connection across I/O.
async function ingest(source: Bytes, put: (data: Buffer, seq: number) => Promise<void>) {
  let total = 0, pending = 0, seq = 0
  const chunks: Buffer[] = []
  const flush = async () => {
    await put(Buffer.concat(chunks, pending), seq++)
    chunks.length = pending = 0
  }
  for await (const piece of await source.read()) {
    source.signal.throwIfAborted()
    total += piece.length
    if (total > source.size) throw new Error("Invalid attachment length.")
    chunks.push(piece)
    pending += piece.length
    if (pending >= 1024 * 1024) await flush()
  }
  if (total !== source.size) throw new Error("Incomplete attachment.")
  if (pending) await flush()
  source.signal.throwIfAborted()
  return seq
}

export class PostgresAttachments implements AttachmentStore {
  constructor(private pool: pg.Pool, private db: NodePgDatabase<Record<string, unknown>>) {}

  async draft(owner: Owner, { id, name, size }: Upload, bytes: Bytes) {
    // Abandoned drafts leave whenever anyone attaches a file. No timer is needed.
    await this.pool.query("DELETE FROM web_uploads WHERE created_at < now() - interval '24 hours'")
    const added = await this.pool.query(`INSERT INTO web_uploads (id, owner_id, team_id, name, size)
      SELECT $1, $2, $3, $4, $5 WHERE (SELECT count(*) FROM web_uploads WHERE owner_id = $2) < $6`,
      [id, owner.id, owner.teamId, name, size, maxDrafts])
    if (!added.rowCount) tooMany()
    try {
      const chunks = await ingest(bytes, async (data, seq) => {
        await this.pool.query("INSERT INTO web_upload_chunks (upload_id, seq, data) VALUES ($1, $2, $3)", [id, seq, data])
      })
      await this.pool.query("UPDATE web_uploads SET chunks = $2 WHERE id = $1", [id, chunks])
    } catch (error) {
      await this.pool.query("DELETE FROM web_uploads WHERE id = $1", [id])
      throw error
    }
  }

  async discard(owner: Owner, id: string) {
    await this.pool.query("DELETE FROM web_uploads WHERE id = $1 AND owner_id = $2 AND team_id IS NOT DISTINCT FROM $3",
      [id, owner.id, owner.teamId])
  }

  // Runs in the transaction that queues the turn. A send that fails keeps every draft.
  async claim(session: Session, ids: string[]) {
    const { rows } = await this.db.execute<Upload>(sql`WITH files AS (
      DELETE FROM web_uploads WHERE id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)}) AND chunks IS NOT NULL
        AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId}
      RETURNING id, name, size, chunks
    ), saved AS (
      INSERT INTO session_attachments (session_id, reference, id, size, chunks)
      SELECT ${session.id}, 'web:' || id, id, size, chunks FROM files
    ), copied AS (
      INSERT INTO session_attachment_chunks (attachment_id, seq, data)
      SELECT upload_id, seq, data FROM web_upload_chunks JOIN files ON id = upload_id
    ) SELECT id, name, size::float8 AS size FROM files`)
    return ids.map(id => rows.find(file => file.id === id) ?? unavailable())
  }

  async read(sessionId: string, reference: string) {
    const { rows: [row] } = await this.pool.query<{ id: string; chunks: number }>(
      "SELECT id, chunks FROM session_attachments WHERE session_id = $1 AND reference = $2 AND chunks IS NOT NULL", [sessionId, reference])
    if (row) return this.file(row.id, row.chunks)
  }

  async open(source: Source) {
    const { sessionId, reference, size, signal } = source
    const id = randomUUID()
    for (;;) {
      signal.throwIfAborted()
      const { rows: [current] } = await this.pool.query<{ id: string; size: string; chunks: number | null }>(
        "SELECT id, size, chunks FROM session_attachments WHERE session_id = $1 AND reference = $2", [sessionId, reference])
      if (current?.chunks != null) {
        if (Number(current.size) !== size) throw new Error("Attachment changed.")
        return this.file(current.id, current.chunks)
      }
      if (current) {
        // Another tab, worker or replica is importing this file. Failed
        // imports clean up immediately. Recover abandoned writes after a crash.
        const removed = await this.pool.query(
          "DELETE FROM session_attachments WHERE id = $1 AND chunks IS NULL AND updated_at < now() - interval '2 minutes'", [current.id])
        if (!removed.rowCount) await delay(150, undefined, { signal })
        continue
      }
      const claim = await this.pool.query(
        "INSERT INTO session_attachments (session_id, reference, id, size) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [sessionId, reference, id, size])
      if (claim.rowCount) break
    }
    // Network I/O may wait longer than a chunk interval. Renew ownership
    // independently, without holding a database connection during the read.
    const heartbeat = setInterval(() => {
      void this.pool.query("UPDATE session_attachments SET updated_at = now() WHERE id = $1 AND chunks IS NULL", [id])
        .catch(() => {}) // A lost claim still fails the insert or final publish below.
    }, 30_000)
    try {
      const chunks = await ingest(source, async (data, seq) => {
        await this.pool.query("INSERT INTO session_attachment_chunks (attachment_id, seq, data) VALUES ($1, $2, $3)", [id, seq, data])
      })
      const saved = await this.pool.query("UPDATE session_attachments SET chunks = $2 WHERE id = $1", [id, chunks])
      if (!saved.rowCount) throw new Error("Attachment expired.")
      return this.file(id, chunks)
    } catch (error) {
      await this.pool.query("DELETE FROM session_attachments WHERE id = $1 AND chunks IS NULL", [id])
      throw error
    } finally { clearInterval(heartbeat) }
  }

  private async file(id: string, count: number) {
    const chunk = async (seq: number) => {
      const { rows: [row] } = await this.pool.query<{ data: Buffer }>(
        "SELECT data FROM session_attachment_chunks WHERE attachment_id = $1 AND seq = $2", [id, seq])
      if (!row) throw new Error("Attachment unavailable.")
      return row.data
    }
    const head = count ? await chunk(0) : Buffer.alloc(0)
    async function* read() {
      if (count) yield head
      for (let i = 1; i < count; i++) yield await chunk(i)
    }
    return { head, body: Readable.from(read(), { objectMode: false }) }
  }
}

// A cancelled importer releases its claim. Other readers re-open the file
// with their own authorization and lifetime, just as in the database store.
type Import = Promise<Buffer[] | undefined>

export class MemoryAttachments implements AttachmentStore {
  private sessions = new Map<string, Map<string, Import>>()

  delete(sessionId: string) { this.sessions.delete(sessionId) }

  copyUploads(sessionId: string, targetId: string) {
    const files = this.sessions.get(sessionId)
    if (files) this.sessions.set(targetId, new Map([...files].filter(([key]) => key.startsWith("web:"))))
  }

  private drafts = new Map<string, { owner: Owner; file: Upload; parts?: Buffer[] }>()

  async draft(owner: Owner, file: Upload, bytes: Bytes) {
    if ([...this.drafts.values()].filter(draft => draft.owner.id === owner.id).length >= maxDrafts) tooMany()
    const parts: Buffer[] = []
    this.drafts.set(file.id, { owner, file })
    try {
      await ingest(bytes, async data => { parts.push(data) })
      this.drafts.set(file.id, { owner, file, parts })
    } catch (error) {
      this.drafts.delete(file.id)
      throw error
    }
  }

  async discard(owner: Owner, id: string) {
    const draft = this.drafts.get(id)
    if (draft?.owner.id === owner.id && draft.owner.teamId === owner.teamId) this.drafts.delete(id)
  }

  async claim(session: Session, ids: string[]) {
    const claimed = ids.map(id => {
      const draft = this.drafts.get(id)
      return draft?.parts && draft.owner.id === session.userId && draft.owner.teamId === session.teamId ? draft : unavailable()
    })
    const files = this.sessions.get(session.id) ?? new Map<string, Import>()
    this.sessions.set(session.id, files)
    for (const { file, parts } of claimed) {
      this.drafts.delete(file.id)
      files.set(`web:${file.id}`, Promise.resolve(parts))
    }
    return claimed.map(draft => draft.file)
  }

  async read(sessionId: string, reference: string) {
    const chunks = await this.sessions.get(sessionId)?.get(reference)
    if (chunks) return { head: chunks[0], body: Readable.from(chunks, { objectMode: false }) }
  }

  async open(source: Source): Promise<File> {
    const { sessionId, reference, signal } = source
    signal.throwIfAborted()
    const files = this.sessions.get(sessionId) ?? new Map<string, Import>()
    this.sessions.set(sessionId, files)
    let pending = files.get(reference)
    if (!pending) {
      const parts: Buffer[] = []
      pending = ingest(source, async data => { parts.push(data) }).then(() => parts, error => {
        files.delete(reference)
        if (signal.aborted) return undefined
        throw error
      })
      files.set(reference, pending)
    }
    const chunks = await pending
    signal.throwIfAborted()
    if (this.sessions.get(sessionId) !== files) throw new Error("Attachment expired.")
    if (!chunks) return this.open(source)
    if (chunks.reduce((sum, chunk) => sum + chunk.length, 0) !== source.size) throw new Error("Attachment changed.")
    return { head: chunks[0] ?? Buffer.alloc(0), body: Readable.from(chunks, { objectMode: false }) }
  }
}

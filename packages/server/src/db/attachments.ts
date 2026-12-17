import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type pg from "pg"
import type { Upload } from "@moyai/shared"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"

export type WebUpload = { file: Upload; read: () => Promise<Readable> }

interface Source {
  sessionId: string
  reference: string
  size: number
  signal: AbortSignal
  read(): Promise<Readable>
}

type File = { head: Buffer; body: Readable }
export interface AttachmentStore {
  open(source: Source): Promise<File>
  save(source: Source): Promise<void>
  read(sessionId: string, reference: string): Promise<File | undefined>
}

// Validate the declared length before publishing any part of an attachment.
// Stream in bounded chunks without holding a database connection across I/O.
async function ingest(source: Source, put: (data: Buffer, seq: number) => Promise<void>) {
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

  // Browser uploads have already arrived on disk. Commit their chunks with the turn.
  async save(source: Source) {
    const id = randomUUID()
    await this.db.execute(sql`INSERT INTO session_attachments (session_id, reference, id, size)
      VALUES (${source.sessionId}, ${source.reference}, ${id}, ${source.size})`)
    const chunks = await ingest(source, async (data, seq) => {
      await this.db.execute(sql`INSERT INTO session_attachment_chunks (attachment_id, seq, data) VALUES (${id}, ${seq}, ${data})`)
    })
    await this.db.execute(sql`UPDATE session_attachments SET chunks = ${chunks} WHERE id = ${id}`)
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

  async save(source: Source) { await this.open(source) }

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

import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type pg from "pg"
import type { Upload } from "@moyai/shared"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import type { UploadBucket } from "../runtime/storage.js"

interface Source {
  sessionId: string
  reference: string
  size: number
  signal: AbortSignal
  read(): Promise<Readable>
}

export type UploadedFile = Upload & { data: Buffer }
type File = { head: Buffer; body: Readable }

export interface AttachmentStore {
  open(source: Source): Promise<File>
  save(sessionId: string, files: UploadedFile[]): Promise<Upload[]>
  read(sessionId: string, id: string): Promise<File | undefined>
}

const CHUNK_BYTES = 1024 * 1024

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
    if (pending >= CHUNK_BYTES) await flush()
  }
  if (total !== source.size) throw new Error("Incomplete attachment.")
  if (pending) await flush()
  source.signal.throwIfAborted()
  return seq
}

export class PostgresAttachments implements AttachmentStore {
  bucket?: UploadBucket
  constructor(private pool: pg.Pool, private db: NodePgDatabase<Record<string, unknown>>) {}

  async held(tx: NodePgDatabase<Record<string, unknown>>, sessionId: string) {
    if (!this.bucket) return []
    await tx.execute(sql`SELECT FROM sessions WHERE id = ${sessionId} FOR UPDATE`)
    return (await tx.execute<{ id: string }>(sql`SELECT id FROM web_uploads WHERE session_id = ${sessionId} AND chunks = 0`)).rows
  }

  async sweep(files: { id: string }[]) {
    if (!this.bucket || !files.length) return
    const { rows } = await this.pool.query<{ id: string }>(`SELECT id FROM unnest($1::uuid[]) AS gone(id)
      WHERE NOT EXISTS (SELECT 1 FROM web_uploads WHERE web_uploads.id = gone.id)`, [files.map(file => file.id)])
    await Promise.all(rows.map(({ id }) => this.bucket!.remove(id)
      .catch(error => console.warn("An attachment was not removed from the bucket:", id, error))))
  }

  async save(sessionId: string, files: UploadedFile[]): Promise<Upload[]> {
    const uploaded: string[] = []
    try {
      for (const file of files) {
        if (this.bucket) {
          await this.bucket.put(file.id, file.data)
          uploaded.push(file.id)
          await this.db.execute(sql`INSERT INTO web_uploads (storage_id, id, session_id, name, size, chunks)
            VALUES (${file.id}::uuid, ${file.id}::uuid, ${sessionId}, ${file.name}, ${file.size}, 0)`)
        } else {
          const chunks = Math.ceil(file.data.length / CHUNK_BYTES)
          await this.db.execute(sql`INSERT INTO web_uploads (storage_id, id, session_id, name, size, chunks)
            VALUES (${file.id}::uuid, ${file.id}::uuid, ${sessionId}, ${file.name}, ${file.size}, ${chunks})`)
          for (let seq = 0; seq < chunks; seq++) {
            const slice = file.data.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)
            await this.db.execute(sql`INSERT INTO web_upload_chunks (storage_id, seq, data) VALUES (${file.id}::uuid, ${seq}, ${slice})`)
          }
        }
      }
      return files.map(({ id, name, size }) => ({ id, name, size }))
    } catch (error) {
      if (this.bucket && uploaded.length) {
        await Promise.all(uploaded.map(id => this.bucket!.remove(id).catch(() => {})))
      }
      throw error
    }
  }

  async read(sessionId: string, id: string) {
    const { rows: [row] } = await this.pool.query<{ storage_id: string; chunks: number }>(
      "SELECT storage_id, chunks FROM web_uploads WHERE session_id = $1 AND id = $2", [sessionId, id])
    if (row?.chunks) return this.file(row.storage_id, row.chunks, "SELECT data FROM web_upload_chunks WHERE storage_id = $1 AND seq = $2")
    if (row) return this.bucket?.get(id)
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
    const heartbeat = setInterval(() => {
      void this.pool.query("UPDATE session_attachments SET updated_at = now() WHERE id = $1 AND chunks IS NULL", [id])
        .catch(() => {})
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

  private async file(id: string, count: number, query = "SELECT data FROM session_attachment_chunks WHERE attachment_id = $1 AND seq = $2") {
    const chunk = async (seq: number) => {
      const { rows: [row] } = await this.pool.query<{ data: Buffer }>(query, [id, seq])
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

type Import = Promise<Buffer[] | undefined>

export class MemoryAttachments implements AttachmentStore {
  private sessions = new Map<string, Map<string, Import>>()
  private uploads = new Map<string, { data: Buffer; chats: Set<string> }>()

  delete(sessionId: string) {
    this.sessions.delete(sessionId)
    for (const [id, held] of this.uploads) if (held.chats.delete(sessionId) && !held.chats.size) this.uploads.delete(id)
  }

  copyUploads(sessionId: string, targetId: string) {
    for (const held of this.uploads.values()) if (held.chats.has(sessionId)) held.chats.add(targetId)
  }

  async save(sessionId: string, files: UploadedFile[]): Promise<Upload[]> {
    for (const file of files) this.uploads.set(file.id, { data: file.data, chats: new Set([sessionId]) })
    return files.map(({ id, name, size }) => ({ id, name, size }))
  }

  async read(sessionId: string, id: string) {
    const held = this.uploads.get(id)
    if (held?.chats.has(sessionId)) return { head: held.data.subarray(0, 16), body: Readable.from([held.data], { objectMode: false }) }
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

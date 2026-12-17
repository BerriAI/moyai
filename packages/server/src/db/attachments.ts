import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type pg from "pg"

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
}

// Validate the declared length before publishing any part of an attachment.
// Stream in bounded chunks without holding a database connection across I/O.
export async function* attachmentChunks(body: Readable, size: number, signal?: AbortSignal) {
  const chunkSize = 1024 * 1024
  let total = 0, pending = 0
  const parts: Buffer[] = []
  for await (const piece of body) {
    signal?.throwIfAborted()
    total += piece.length
    if (total > size) throw new Error("Invalid attachment length.")
    let offset = 0
    while (offset < piece.length) {
      const length = Math.min(chunkSize - pending, piece.length - offset)
      parts.push(piece.subarray(offset, offset + length))
      pending += length
      offset += length
      if (pending === chunkSize) {
        yield Buffer.concat(parts, pending)
        parts.length = pending = 0
      }
    }
  }
  if (total !== size) throw new Error("Incomplete attachment.")
  if (pending) yield Buffer.concat(parts, pending)
  signal?.throwIfAborted()
}

async function ingest(source: Source, put: (data: Buffer, seq: number) => Promise<void>) {
  let seq = 0
  for await (const data of attachmentChunks(await source.read(), source.size, source.signal)) await put(data, seq++)
  return seq
}

export async function attachmentFile(count: number, chunk: (seq: number) => Promise<Buffer>) {
  const head = count ? await chunk(0) : Buffer.alloc(0)
  async function* read() {
    if (count) yield head
    for (let i = 1; i < count; i++) yield await chunk(i)
  }
  return { head, body: Readable.from(read(), { objectMode: false }) }
}

export class PostgresAttachments implements AttachmentStore {
  constructor(private pool: pg.Pool) {}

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
    return attachmentFile(count, chunk)
  }
}

// A cancelled importer releases its claim. Other readers re-open the file
// with their own authorization and lifetime, just as in the database store.
type Import = Promise<Buffer[] | undefined>

export class MemoryAttachments implements AttachmentStore {
  private sessions = new Map<string, Map<string, Import>>()

  delete(sessionId: string) { this.sessions.delete(sessionId) }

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

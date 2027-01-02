import { randomUUID } from "node:crypto"
import { assertSnapshot } from "./snapshot.js"
import { Readable } from "node:stream"
import type pg from "pg"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import type { SharedMediaType } from "@moyai/shared"
import type { UploadBucket } from "../runtime/storage.js"
import { exact, type Bytes } from "./attachments.js"

// Media an agent showed in chat with send_file. Bytes live in the upload bucket with S3, otherwise in fixed-size
// database chunks, so a byte range (a video seek) reads only the chunks it overlaps.
export const MEDIA_CHUNK_BYTES = 1024 * 1024

export type MediaRecord = { name: string; mimeType: SharedMediaType; size: number }
export interface MediaSource extends Bytes, MediaRecord {
  sessionId: string
  // Repeating a request returns the media it already saved, so a retried tool call never shows a file twice.
  requestKey: string
}
// published turns true once the chat event that shows the file is written. A retry of a request whose earlier attempt
// saved the bytes but never wrote the event finishes it instead of reporting success for an invisible file.
export type SavedMedia = { media: MediaRecord; created: boolean; published: boolean }
export interface MediaStore {
  save(source: MediaSource): Promise<SavedMedia>
  markPublished(sessionId: string, name: string): Promise<void>
  get(sessionId: string, name: string): Promise<MediaRecord | undefined>
  // An inclusive byte range of a saved file.
  read(sessionId: string, name: string, start: number, end: number): Promise<Readable | undefined>
}

function busy(): never {
  throw Object.assign(new Error("This file is still being saved."), { statusCode: 409 })
}

// Cut the checked bytes at exact chunk boundaries: chunk n holds bytes [n, n + 1) MiB.
async function* chunked(source: Bytes) {
  const pending: Buffer[] = []
  let length = 0
  for await (const piece of exact(source)) {
    pending.push(piece)
    length += piece.length
    while (length >= MEDIA_CHUNK_BYTES) {
      const joined = Buffer.concat(pending, length)
      yield joined.subarray(0, MEDIA_CHUNK_BYTES)
      pending.length = 0
      length -= MEDIA_CHUNK_BYTES
      if (length) pending.push(joined.subarray(MEDIA_CHUNK_BYTES))
    }
  }
  if (length) yield Buffer.concat(pending, length)
}

const bucketKey = (blobId: string) => `media-${blobId}`
const abandoned = "2 minutes"

type Row = { storage_id: string; blob_id: string; mime_type: SharedMediaType; size: string; chunks: number | null; name: string; published: boolean }
const record = (row: Row): MediaRecord => ({ name: row.name, mimeType: row.mime_type, size: Number(row.size) })

export class PostgresMedia implements MediaStore {
  bucket?: UploadBucket
  constructor(private pool: pg.Pool) {}

  async save(source: MediaSource): Promise<SavedMedia> {
    const { sessionId, requestKey, name, mimeType, size, signal } = source
    const blobId = randomUUID()
    let storageId: string | undefined
    for (let attempt = 0; !storageId; attempt++) {
      signal.throwIfAborted()
      const { rows: [inserted] } = await this.pool.query<{ storage_id: string }>(`INSERT INTO session_media
        (blob_id, session_id, name, request_key, mime_type, size) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT DO NOTHING RETURNING storage_id`, [blobId, sessionId, name, requestKey, mimeType, size])
      if (inserted) { storageId = inserted.storage_id; break }
      const { rows: [current] } = await this.pool.query<Row>(
        "SELECT * FROM session_media WHERE session_id = $1 AND request_key = $2", [sessionId, requestKey])
      if (current?.chunks != null) return { media: record(current), created: false, published: current.published }
      // Recover a save abandoned by a crashed replica. Another one still saving keeps its claim.
      const removed = current && await this.pool.query(
        `DELETE FROM session_media WHERE storage_id = $1 AND chunks IS NULL AND created_at < now() - interval '${abandoned}'`,
        [current.storage_id])
      if (attempt || (current && !removed?.rowCount)) busy()
      // The crashed save may have left its object behind. No other row can share an unfinished blob.
      if (current && this.bucket) await this.bucket.remove(bucketKey(current.blob_id)).catch(() => {})
    }
    try {
      let chunks = 0
      if (this.bucket) await this.bucket.put(bucketKey(blobId), size, exact(source), signal)
      else for await (const data of chunked(source)) {
        await this.pool.query("INSERT INTO session_media_chunks (storage_id, seq, data) VALUES ($1, $2, $3)", [storageId, chunks++, data])
      }
      const saved = await this.pool.query("UPDATE session_media SET chunks = $2, created_at = now() WHERE storage_id = $1", [storageId, chunks])
      if (!saved.rowCount) throw new Error("Media expired.")
      return { media: { name, mimeType, size }, created: true, published: false }
    } catch (error) {
      await this.pool.query("DELETE FROM session_media WHERE storage_id = $1 AND chunks IS NULL", [storageId])
      if (this.bucket) await this.bucket.remove(bucketKey(blobId)).catch(() => {})
      throw error
    }
  }

  async markPublished(sessionId: string, name: string) {
    await this.pool.query("UPDATE session_media SET published = true WHERE session_id = $1 AND name = $2", [sessionId, name])
  }

  private async row(sessionId: string, name: string) {
    const { rows: [row] } = await this.pool.query<Row>(
      "SELECT * FROM session_media WHERE session_id = $1 AND name = $2 AND chunks IS NOT NULL", [sessionId, name])
    return row
  }

  async get(sessionId: string, name: string) {
    const row = await this.row(sessionId, name)
    return row && record(row)
  }

  async read(sessionId: string, name: string, start: number, end: number) {
    const row = await this.row(sessionId, name)
    if (!row) return
    if (row.chunks === 0) {
      if (!this.bucket) return
      return this.bucket.range(bucketKey(row.blob_id), start, end)
    }
    const pool = this.pool
    async function* read() {
      for (let seq = Math.floor(start / MEDIA_CHUNK_BYTES); seq <= Math.floor(end / MEDIA_CHUNK_BYTES); seq++) {
        const { rows: [chunk] } = await pool.query<{ data: Buffer }>(
          "SELECT data FROM session_media_chunks WHERE storage_id = $1 AND seq = $2", [row.storage_id, seq])
        if (!chunk) throw new Error("Media unavailable.")
        const offset = seq * MEDIA_CHUNK_BYTES
        yield chunk.data.subarray(Math.max(0, start - offset), end - offset + 1)
      }
    }
    return Readable.from(read(), { objectMode: false })
  }

  // A fork shows the same media. In the bucket it shares the source's objects; in the database it copies chunks.
  async copy(db: NodePgDatabase<Record<string, unknown>>, sourceId: string, targetId: string) {
    await db.execute(sql`WITH copies AS (
      INSERT INTO session_media (blob_id, session_id, name, request_key, mime_type, size, chunks, published, created_at)
      SELECT blob_id, ${targetId}, name, request_key, mime_type, size, chunks, published, created_at
      FROM session_media WHERE session_id = ${sourceId} AND chunks IS NOT NULL
      ON CONFLICT DO NOTHING RETURNING storage_id, name
    ) INSERT INTO session_media_chunks (storage_id, seq, data)
      SELECT copies.storage_id, c.seq, c.data FROM copies
      JOIN session_media m ON m.session_id = ${sourceId} AND m.name = copies.name
      JOIN session_media_chunks c ON c.storage_id = m.storage_id`)
  }

  // Runs in the transaction that deletes the chat, after it locks the chat row.
  async held(tx: NodePgDatabase<Record<string, unknown>>, sessionId: string) {
    if (!this.bucket) return []
    return (await tx.execute<{ blob_id: string }>(
      sql`SELECT blob_id FROM session_media WHERE session_id = ${sessionId} AND chunks = 0`)).rows.map(row => row.blob_id)
  }

  // Runs once the rows are deleted. An object goes when no chat, including a fork, still shows it.
  async sweep(blobIds: string[]) {
    if (!this.bucket || !blobIds.length) return
    const { rows } = await this.pool.query<{ id: string }>(`SELECT id FROM unnest($1::uuid[]) AS gone(id)
      WHERE NOT EXISTS (SELECT 1 FROM session_media WHERE blob_id = gone.id)`, [blobIds])
    for (const { id } of rows) {
      await this.bucket.remove(bucketKey(id)).catch(error => console.warn("Media was not removed from the bucket:", id, error))
    }
  }
}

type MemoryFile = { media: MediaRecord; requestKey: string; bytes?: Buffer; published: boolean }

export class MemoryMedia implements MediaStore {
  snapshot() {
    return { sessions: new Map([...this.sessions].map(([id, files]) => [id,
      new Map([...files].filter(([, file]) => file.bytes))])) }
  }

  restore(snapshot: unknown) {
    assertSnapshot(this.snapshot(), snapshot)
    this.sessions = snapshot.sessions
  }

  private sessions = new Map<string, Map<string, MemoryFile>>()

  // Reserve the request before streaming, so overlapping uploads share the session's map and the same request
  // cannot save twice.
  async save(source: MediaSource): Promise<SavedMedia> {
    const { sessionId, requestKey, name, mimeType, size } = source
    let files = this.sessions.get(sessionId)
    if (!files) this.sessions.set(sessionId, files = new Map())
    for (const file of files.values()) {
      if (file.requestKey !== requestKey) continue
      if (!file.bytes) busy()
      return { media: file.media, created: false, published: file.published }
    }
    const file: MemoryFile = { media: { name, mimeType, size }, requestKey, published: false }
    files.set(name, file)
    try {
      const parts: Buffer[] = []
      for await (const piece of exact(source)) parts.push(piece)
      file.bytes = Buffer.concat(parts)
    } catch (error) {
      if (files.get(name) === file) files.delete(name)
      throw error
    }
    return { media: file.media, created: true, published: false }
  }

  async markPublished(sessionId: string, name: string) {
    const file = this.sessions.get(sessionId)?.get(name)
    if (file) file.published = true
  }

  private file(sessionId: string, name: string) {
    const file = this.sessions.get(sessionId)?.get(name)
    return file?.bytes ? { ...file, bytes: file.bytes } : undefined
  }

  async get(sessionId: string, name: string) {
    return this.file(sessionId, name)?.media
  }

  async read(sessionId: string, name: string, start: number, end: number) {
    const file = this.file(sessionId, name)
    if (file) return Readable.from([file.bytes.subarray(start, end + 1)], { objectMode: false })
  }

  copy(sourceId: string, targetId: string) {
    const files = this.sessions.get(sourceId)
    if (files) this.sessions.set(targetId, new Map([...files].filter(([, file]) => file.bytes)))
  }

  delete(sessionId: string) {
    this.sessions.delete(sessionId)
  }
}

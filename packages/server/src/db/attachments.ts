import { randomUUID } from "node:crypto"
import { assertSnapshot } from "./snapshot.js"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type pg from "pg"
import { MAX_UPLOADS, UPLOAD_DRAFT_LIFETIME_MS, type Session, type Upload } from "@moyai/shared"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import type { UploadBucket } from "../runtime/storage.js"

export type Bytes = { size: number; signal: AbortSignal; read(): Promise<Readable> }
interface Source extends Bytes {
  sessionId: string
  reference: string
}
type Owner = { id: string; teamId: string | null }

type File = { head: Buffer; body: Readable }
// A staged draft is one the server prepared for a message it sends itself, such as files a parent session
// shares with a child. It neither counts toward nor is replaced by the person's composer drafts; it still
// expires after a day if the message never claims it.
export type DraftOptions = { staged?: boolean }
export interface AttachmentStore {
  open(source: Source): Promise<File>
  // A file attached in the composer is a draft of its uploader until a sent message claims it for the session.
  draft(owner: Owner, file: Upload, bytes: Bytes, options?: DraftOptions): Promise<void>
  discard(owner: Owner, id: string): Promise<void>
  claim(session: Session, ids: string[]): Promise<Upload[]>
  read(sessionId: string, id: string): Promise<File | undefined>
  readImport(sessionId: string, reference: string): Promise<File | undefined>
}

// A closed tab cannot remove its drafts. Each person keeps their newest drafts for a day: a new file is never
// refused, and replaces the oldest once it has loaded. Files still loading are counted apart, so a rejected
// or stopped file replaces nothing. Several tabs may hold drafts.
const maxDrafts = MAX_UPLOADS * 3
const draftLifetime = UPLOAD_DRAFT_LIFETIME_MS
function unavailable(): never {
  throw Object.assign(new Error("An attachment expired or is unavailable. Remove it and attach it again."), { statusCode: 409 })
}

// Validate the declared length before publishing any part of an attachment. The last piece waits until the
// whole file has passed its checks: a bucket keeps a file as soon as it holds every byte.
export async function* exact(source: Bytes) {
  let total = 0, last: Buffer | undefined
  for await (const piece of await source.read()) {
    source.signal.throwIfAborted()
    total += piece.length
    if (total > source.size) throw new Error("Invalid attachment length.")
    if (last) yield last
    last = piece
  }
  if (total !== source.size) throw new Error("Incomplete attachment.")
  if (last) yield last
}

// Stream in bounded chunks without holding a database connection across I/O.
async function ingest(source: Bytes, put: (data: Buffer, seq: number) => Promise<void>) {
  let pending = 0, seq = 0
  const chunks: Buffer[] = []
  const flush = async () => {
    await put(Buffer.concat(chunks, pending), seq++)
    chunks.length = pending = 0
  }
  for await (const piece of exact(source)) {
    chunks.push(piece)
    pending += piece.length
    if (pending >= 1024 * 1024) await flush()
  }
  if (pending) await flush()
  source.signal.throwIfAborted()
  return seq
}

export class PostgresAttachments implements AttachmentStore {
  // With a bucket, a file's row stays here and its bytes go there: such a row has no chunks.
  bucket?: UploadBucket
  constructor(private pool: pg.Pool, private db: NodePgDatabase<Record<string, unknown>>) {}

  // Runs in the transaction that deletes the chat, and locks the chat before listing its files: a Send that is
  // attaching one more has finished by then, or fails.
  async held(tx: NodePgDatabase<Record<string, unknown>>, sessionId: string) {
    if (!this.bucket) return []
    await tx.execute(sql`SELECT FROM sessions WHERE id = ${sessionId} FOR UPDATE`)
    return (await tx.execute<{ id: string }>(sql`SELECT id FROM web_uploads WHERE session_id = ${sessionId} AND chunks = 0`)).rows
  }

  // Runs once the rows are deleted, so a failure leaves bytes nothing points to and never a file without bytes.
  // A fork shares its source's bytes: they go when no chat holds the file. A fork locks its source chat, so that
  // chat cannot be deleted before the fork's own rows can be seen here.
  async sweep(files: { id: string }[]) {
    if (!this.bucket || !files.length) return
    const { rows } = await this.pool.query<{ id: string }>(`SELECT id FROM unnest($1::uuid[]) AS gone(id)
      WHERE NOT EXISTS (SELECT 1 FROM web_uploads WHERE web_uploads.id = gone.id)`, [files.map(file => file.id)])
    for (let at = 0; at < rows.length; at += 16) {
      await Promise.all(rows.slice(at, at + 16).map(({ id }) => this.bucket!.remove(id)
        .catch(error => console.warn("An attachment was not removed from the bucket:", id, error))))
    }
  }

  // Runs after each file starts and after it has loaded. Whichever runs last sees every file, so no lock is needed.
  // A file that finishes loading while this waits on its row is kept: the match includes whether it has loaded.
  private async trim(owner: Owner) {
    const { rows } = await this.pool.query<{ id: string }>(`DELETE FROM web_uploads WHERE session_id IS NULL AND (
      created_at < now() - $2 * interval '1 second' OR (storage_id, chunks IS NULL) IN (SELECT storage_id, loading FROM (
        SELECT storage_id, chunks IS NULL AS loading, row_number() OVER (PARTITION BY chunks IS NULL ORDER BY created_at DESC, storage_id) AS place
        FROM web_uploads WHERE session_id IS NULL AND owner_id = $1 AND NOT staged) placed WHERE place > $3)) RETURNING id`, [owner.id, draftLifetime / 1000, maxDrafts])
    await this.sweep(rows)
  }

  async draft(owner: Owner, { id, name, size }: Upload, bytes: Bytes, { staged = false }: DraftOptions = {}) {
    await this.pool.query("INSERT INTO web_uploads (storage_id, id, owner_id, team_id, name, size, staged) VALUES ($1, $1, $2, $3, $4, $5, $6)",
      [id, owner.id, owner.teamId, name, size, staged])
    try {
      await this.trim(owner)
      if (this.bucket) await this.bucket.put(id, size, exact(bytes), bytes.signal)
      const chunks = this.bucket ? 0 : await ingest(bytes, async (data, seq) => {
        await this.pool.query("INSERT INTO web_upload_chunks (storage_id, seq, data) VALUES ($1, $2, $3)", [id, seq, data])
      })
      // A file's day, and its place among the person's newest, start when it has loaded.
      const saved = await this.pool.query("UPDATE web_uploads SET chunks = $2, created_at = now() WHERE storage_id = $1 AND session_id IS NULL", [id, chunks])
      if (!saved.rowCount) unavailable()
      await this.trim(owner)
    } catch (error) {
      await this.pool.query("DELETE FROM web_uploads WHERE storage_id = $1 AND session_id IS NULL", [id])
      await this.sweep([{ id }])
      // A draft replaced while it was still arriving has no row left to hold its next chunk.
      if ((error as { code?: string }).code === "23503") unavailable()
      throw error
    }
  }

  async discard(owner: Owner, id: string) {
    const { rows } = await this.pool.query<{ id: string }>(`DELETE FROM web_uploads WHERE id = $1 AND session_id IS NULL
      AND owner_id = $2 AND team_id IS NOT DISTINCT FROM $3 RETURNING id`, [id, owner.id, owner.teamId])
    await this.sweep(rows)
  }

  // Runs in the transaction that queues the turn, and moves no bytes. A send that fails keeps every draft.
  async claim(session: Session, ids: string[]) {
    const { rows } = await this.db.execute<Upload>(sql`UPDATE web_uploads SET session_id = ${session.id}
      WHERE session_id IS NULL AND chunks IS NOT NULL AND id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
        AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId}
      RETURNING id, name, size::float8 AS size`)
    return ids.map(id => rows.find(file => file.id === id) ?? unavailable())
  }

  async read(sessionId: string, id: string) {
    const { rows: [row] } = await this.pool.query<{ storage_id: string; chunks: number }>(
      "SELECT storage_id, chunks FROM web_uploads WHERE session_id = $1 AND id = $2", [sessionId, id])
    if (row?.chunks) return this.file(row.storage_id, row.chunks, "SELECT data FROM web_upload_chunks WHERE storage_id = $1 AND seq = $2")
    if (row) return this.bucket?.get(id)
  }

  async readImport(sessionId: string, reference: string) {
    const { rows: [row] } = await this.pool.query<{ id: string; chunks: number }>(
      "SELECT id, chunks FROM session_attachments WHERE session_id = $1 AND reference = $2 AND chunks IS NOT NULL",
      [sessionId, reference])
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

// A cancelled importer releases its claim. Other readers re-open the file
// with their own authorization and lifetime, just as in the database store.
type Import = Promise<Buffer[] | undefined>

export class MemoryAttachments implements AttachmentStore {
  // Completed imports persist; the promises coordinating an import stay in this process.
  private completed = new Map<string, Map<string, Buffer[]>>()

  snapshot() {
    return { completed: this.completed, uploads: new Map([...this.uploads].filter(([, upload]) => upload.parts)) }
  }

  restore(snapshot: unknown) {
    assertSnapshot(this.snapshot(), snapshot)
    this.completed = snapshot.completed
    this.uploads = snapshot.uploads
    this.sessions = new Map([...this.completed].map(([id, files]) => [id,
      new Map([...files].map(([reference, parts]) => [reference, Promise.resolve(parts)]))]))
  }

  private sessions = new Map<string, Map<string, Import>>()

  private uploads = new Map<string, { owner: Owner; file: Upload; created: number; parts?: Buffer[]; chats: Set<string>; staged?: boolean }>()

  // Nothing here can undo a failed send. A chat that never got a message gives back the files it took: they are unsent again.
  delete(sessionId: string, unsent: boolean) {
    this.sessions.delete(sessionId)
    this.completed.delete(sessionId)
    for (const [id, held] of this.uploads) if (held.chats.delete(sessionId) && !unsent && !held.chats.size) this.uploads.delete(id)
  }

  // PostgreSQL claims files in the transaction that queues the turn, so a send that fails gives them back
  // unsent. Admission here is not transactional: undo this send's claim the same way.
  release(sessionId: string, ids: string[]) {
    for (const id of ids) this.uploads.get(id)?.chats.delete(sessionId)
  }

  copyUploads(sessionId: string, targetId: string) {
    for (const held of this.uploads.values()) if (held.chats.has(sessionId)) held.chats.add(targetId)
  }

  private trim(owner: Owner) {
    const drafts = [...this.uploads].filter(([, held]) => !held.chats.size)
    for (const [id, held] of drafts) if (held.created < Date.now() - draftLifetime) this.uploads.delete(id)
    // The map lists files in the order they started or finished loading.
    for (const loaded of [true, false]) {
      const mine = drafts.filter(([, held]) => held.owner.id === owner.id && !held.staged && !!held.parts === loaded)
      for (const [id] of mine.slice(0, -maxDrafts)) this.uploads.delete(id)
    }
  }

  async draft(owner: Owner, file: Upload, bytes: Bytes, { staged = false }: DraftOptions = {}) {
    const draft = { owner, file, created: Date.now(), chats: new Set<string>(), staged }
    this.uploads.set(file.id, draft)
    this.trim(owner)
    try {
      const parts: Buffer[] = []
      await ingest(bytes, async data => { parts.push(data) })
      if (this.uploads.get(file.id) !== draft) unavailable()
      this.uploads.delete(file.id)
      this.uploads.set(file.id, { ...draft, created: Date.now(), parts })
      this.trim(owner)
    } catch (error) {
      if (this.uploads.get(file.id) === draft) this.uploads.delete(file.id)
      throw error
    }
  }

  async discard(owner: Owner, id: string) {
    const draft = this.uploads.get(id)
    if (draft && !draft.chats.size && draft.owner.id === owner.id && draft.owner.teamId === owner.teamId) this.uploads.delete(id)
  }

  // Checks the whole batch before taking any of it, and takes it without yielding.
  async claim(session: Session, ids: string[]) {
    const files = ids.map(id => {
      const held = this.uploads.get(id)
      if (!held?.parts || held.chats.size || held.owner.id !== session.userId || held.owner.teamId !== session.teamId) unavailable()
      return held
    })
    for (const held of files) held.chats.add(session.id)
    return files.map(held => held.file)
  }

  async read(sessionId: string, id: string) {
    const held = this.uploads.get(id)
    if (held?.parts && held.chats.has(sessionId)) return { head: held.parts[0], body: Readable.from(held.parts, { objectMode: false }) }
  }

  async readImport(sessionId: string, reference: string) {
    const parts = await this.sessions.get(sessionId)?.get(reference)
    if (parts) return { head: parts[0] ?? Buffer.alloc(0), body: Readable.from(parts, { objectMode: false }) }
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
    let completed = this.completed.get(sessionId)
    if (!completed) this.completed.set(sessionId, completed = new Map())
    completed.set(reference, chunks)
    return { head: chunks[0] ?? Buffer.alloc(0), body: Readable.from(chunks, { objectMode: false }) }
  }
}

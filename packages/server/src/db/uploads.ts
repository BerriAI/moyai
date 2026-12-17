import { Readable } from "node:stream"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { MAX_UPLOADS, type Session, type Upload } from "@moyai/shared"
import { attachmentFile } from "./attachments.js"

// Multiple tabs may hold drafts. Once claimed, files live exactly as long as their session.
const maxDrafts = MAX_UPLOADS * 3
const expired = sql`created_at < now() - interval '24 hours'`
type Owner = { id: string; teamId: string | null }
type FileData = { name: string; size: number; head: Buffer; body: Readable }

function unavailable(): never {
  throw Object.assign(new Error("An attachment expired or is unavailable. Remove it and attach it again."), { statusCode: 409 })
}
function checkQuota(count: number) {
  if (count >= maxDrafts) throw Object.assign(new Error("Too many pending uploads. Remove unused files or try again later."), { statusCode: 429 })
}

export interface UploadStore {
  save(owner: Owner, upload: Upload, chunks: AsyncIterable<Buffer>): Promise<void>
  remove(owner: Owner, id: string): Promise<void>
  prune(): Promise<void>
  originalSession(session: Session, id: string): Promise<string | null>
  claim(session: Session, runId: string, ids: string[]): Promise<Upload[]>
  read(sessionId: string, id: string, runId?: string): Promise<FileData | undefined>
  copy(sessionId: string, targetId: string): Promise<void>
}

export class PostgresUploads implements UploadStore {
  constructor(private db: NodePgDatabase<Record<string, unknown>>) {}

  async save(owner: Owner, upload: Upload, chunks: AsyncIterable<Buffer>) {
    await this.db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'uploads:' + owner.id}, 0))`)
      const drafts = await tx.execute(sql`SELECT id FROM web_uploads WHERE session_id IS NULL AND owner_id = ${owner.id} AND NOT (${expired})`)
      checkQuota(drafts.rows.length)
      await tx.execute(sql`INSERT INTO web_uploads (id, storage_id, owner_id, team_id, name, size)
        VALUES (${upload.id}, ${upload.id}, ${owner.id}, ${owner.teamId}, ${upload.name}, ${upload.size})`)
    })
    // Reserve a draft slot before reading, then publish only a complete file.
    try {
      let seq = 0
      for await (const data of chunks) {
        await this.db.execute(sql`INSERT INTO web_upload_chunks (storage_id, seq, data) VALUES (${upload.id}, ${seq++}, ${data})`)
      }
      const result = await this.db.execute(sql`UPDATE web_uploads SET chunks = ${seq} WHERE storage_id = ${upload.id}`)
      if (!result.rowCount) unavailable()
    } catch (error) {
      await this.remove(owner, upload.id)
      throw error
    }
  }

  async remove(owner: Owner, id: string) {
    await this.db.execute(sql`DELETE FROM web_uploads WHERE session_id IS NULL AND id = ${id}
      AND owner_id = ${owner.id} AND team_id IS NOT DISTINCT FROM ${owner.teamId}`)
  }

  async prune() {
    await this.db.execute(sql`DELETE FROM web_uploads WHERE session_id IS NULL AND ${expired}`)
  }

  // The first upload serializes retries of a new session. A transcript copy
  // has no originating run and cannot become the target of a retry.
  async originalSession(session: Session, id: string) {
    const { rows } = await this.db.execute<{ session_id: string | null }>(sql`
      SELECT session_id FROM web_uploads WHERE id = ${id} AND chunks IS NOT NULL AND (session_id IS NULL OR run_id IS NOT NULL)
        AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId} FOR UPDATE`)
    if (!rows.length) unavailable()
    return rows[0].session_id
  }

  // Called in the transaction that enqueues the run. Throwing rolls back the entire batch.
  async claim(session: Session, runId: string, ids: string[]) {
    const result = await this.db.execute<Upload>(sql`UPDATE web_uploads SET session_id = ${session.id}, run_id = ${runId}
      WHERE session_id IS NULL AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId}
        AND chunks IS NOT NULL AND NOT (${expired}) AND id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
      RETURNING id, name, size::float8 AS size`)
    return ids.map(id => result.rows.find(file => file.id === id) ?? unavailable())
  }

  async read(sessionId: string, id: string, runId?: string) {
    const { rows: [file] } = await this.db.execute<{ storage_id: string; name: string; size: number; chunks: number }>(sql`
      SELECT storage_id, name, size::float8 AS size, chunks FROM web_uploads
      WHERE session_id = ${sessionId} AND id = ${id} ${runId ? sql`AND run_id = ${runId}` : sql``}`)
    if (!file) return
    const stream = await attachmentFile(file.chunks, async seq => {
      const { rows: [row] } = await this.db.execute<{ data: Buffer }>(sql`
        SELECT data FROM web_upload_chunks WHERE storage_id = ${file.storage_id} AND seq = ${seq}`)
      if (!row) unavailable()
      return row.data
    })
    return { name: file.name, size: file.size, ...stream }
  }

  async copy(sessionId: string, targetId: string) {
    await this.db.execute(sql`WITH copies AS (
      INSERT INTO web_uploads (id, owner_id, team_id, name, size, chunks, session_id)
      SELECT id, owner_id, team_id, name, size, chunks, ${targetId} FROM web_uploads WHERE session_id = ${sessionId}
      RETURNING id, storage_id
    ) INSERT INTO web_upload_chunks (storage_id, seq, data)
      SELECT copies.storage_id, c.seq, c.data FROM copies JOIN web_uploads u USING (id)
      JOIN web_upload_chunks c ON c.storage_id = u.storage_id WHERE u.session_id = ${sessionId}`)
  }
}

type Draft = { owner: Owner; upload: Upload; parts?: Buffer[]; expires: number }
export class MemoryUploads implements UploadStore {
  private drafts = new Map<string, Draft>()
  private sessions = new Map<string, Map<string, { upload: Upload; parts: Buffer[]; runId?: string }>>()

  async save(owner: Owner, upload: Upload, chunks: AsyncIterable<Buffer>) {
    await this.prune()
    checkQuota([...this.drafts.values()].filter(file => file.owner.id === owner.id).length)
    const draft: Draft = { owner, upload, expires: Date.now() + 86_400_000 }
    this.drafts.set(upload.id, draft)
    try {
      const parts: Buffer[] = []
      for await (const data of chunks) parts.push(data)
      draft.parts = parts
    } catch (error) {
      this.drafts.delete(upload.id)
      throw error
    }
  }

  async remove(owner: Owner, id: string) {
    const draft = this.drafts.get(id)
    if (draft?.owner.id === owner.id && draft.owner.teamId === owner.teamId) this.drafts.delete(id)
  }

  async prune() {
    for (const [id, draft] of this.drafts) if (draft.expires <= Date.now()) this.drafts.delete(id)
  }

  async originalSession(_session: Session, id: string) {
    if (this.drafts.get(id)?.parts) return null
    for (const [sessionId, files] of this.sessions) if (files.get(id)?.runId) return sessionId
    return unavailable()
  }

  async claim(session: Session, runId: string, ids: string[]) {
    const drafts = ids.map(id => {
      const draft = this.drafts.get(id)
      if (!draft?.parts || draft.expires <= Date.now() || draft.owner.id !== session.userId || draft.owner.teamId !== session.teamId) unavailable()
      return { upload: draft.upload, parts: draft.parts }
    })
    const files = this.sessions.get(session.id) ?? new Map()
    for (const { upload, parts } of drafts) {
      this.drafts.delete(upload.id)
      files.set(upload.id, { upload, parts, runId })
    }
    this.sessions.set(session.id, files)
    return drafts.map(file => file.upload)
  }

  async read(sessionId: string, id: string, runId?: string) {
    const file = this.sessions.get(sessionId)?.get(id)
    if (!file || (runId && file.runId !== runId)) return
    return { ...file.upload, head: file.parts[0], body: Readable.from(file.parts, { objectMode: false }) }
  }

  async copy(sessionId: string, targetId: string) {
    const files = this.sessions.get(sessionId)
    if (files) this.sessions.set(targetId, new Map(Array.from(files, ([id, { upload, parts }]) => [id, { upload, parts }])))
  }

  delete(sessionId: string) { this.sessions.delete(sessionId) }
}

import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { MAX_UPLOADS, type Session, type Upload } from "@moyai/shared"

// Multiple tabs may hold drafts. Once claimed, files live exactly as long as their session.
const maxDrafts = MAX_UPLOADS * 3
const expired = sql`created_at < now() - interval '24 hours'`
type Owner = { id: string; teamId: string | null }
type FileData = { name: string; bytes: Buffer }

function unavailable(): never {
  throw Object.assign(new Error("An attachment expired or is unavailable. Remove it and attach it again."), { statusCode: 409 })
}
function checkQuota(count: number) {
  if (count >= maxDrafts) throw Object.assign(new Error("Too many pending uploads. Remove unused files or try again later."), { statusCode: 429 })
}

export interface UploadStore {
  save(owner: Owner, upload: Upload, bytes: Buffer): Promise<void>
  remove(owner: Owner, id: string): Promise<void>
  prune(): Promise<void>
  originalSession(session: Session, id: string): Promise<string | null>
  claim(session: Session, runId: string, ids: string[]): Promise<Upload[]>
  read(sessionId: string, id: string, runId?: string): Promise<FileData | undefined>
  copy(sessionId: string, targetId: string): Promise<void>
}

export class PostgresUploads implements UploadStore {
  constructor(private db: NodePgDatabase<Record<string, unknown>>) {}

  async save(owner: Owner, upload: Upload, bytes: Buffer) {
    await this.db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'uploads:' + owner.id}, 0))`)
      const drafts = await tx.execute(sql`SELECT id FROM web_uploads WHERE session_id IS NULL AND owner_id = ${owner.id} AND NOT (${expired})`)
      checkQuota(drafts.rows.length)
      await tx.execute(sql`INSERT INTO web_uploads (id, owner_id, team_id, name, bytes)
        VALUES (${upload.id}, ${owner.id}, ${owner.teamId}, ${upload.name}, ${bytes})`)
    })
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
      SELECT session_id FROM web_uploads WHERE id = ${id} AND (session_id IS NULL OR run_id IS NOT NULL)
        AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId} FOR UPDATE`)
    if (!rows.length) unavailable()
    return rows[0].session_id
  }

  // Called in the transaction that enqueues the run. Throwing rolls back the entire batch.
  async claim(session: Session, runId: string, ids: string[]) {
    const result = await this.db.execute<Upload>(sql`UPDATE web_uploads SET session_id = ${session.id}, run_id = ${runId}
      WHERE session_id IS NULL AND owner_id = ${session.userId} AND team_id IS NOT DISTINCT FROM ${session.teamId}
        AND NOT (${expired}) AND id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
      RETURNING id, name, octet_length(bytes) AS size`)
    return ids.map(id => result.rows.find(file => file.id === id) ?? unavailable())
  }

  async read(sessionId: string, id: string, runId?: string) {
    const result = await this.db.execute<FileData>(sql`SELECT name, bytes FROM web_uploads
      WHERE session_id = ${sessionId} AND id = ${id} ${runId ? sql`AND run_id = ${runId}` : sql``}`)
    return result.rows[0]
  }

  async copy(sessionId: string, targetId: string) {
    await this.db.execute(sql`INSERT INTO web_uploads (id, owner_id, team_id, name, bytes, session_id)
      SELECT id, owner_id, team_id, name, bytes, ${targetId} FROM web_uploads WHERE session_id = ${sessionId}`)
  }
}

type Draft = { owner: Owner; upload: Upload; bytes: Buffer; expires: number }
export class MemoryUploads implements UploadStore {
  private drafts = new Map<string, Draft>()
  private sessions = new Map<string, Map<string, FileData & { runId?: string }>>()

  async save(owner: Owner, upload: Upload, bytes: Buffer) {
    await this.prune()
    checkQuota([...this.drafts.values()].filter(file => file.owner.id === owner.id).length)
    this.drafts.set(upload.id, { owner, upload, bytes, expires: Date.now() + 86_400_000 })
  }

  async remove(owner: Owner, id: string) {
    const draft = this.drafts.get(id)
    if (draft?.owner.id === owner.id && draft.owner.teamId === owner.teamId) this.drafts.delete(id)
  }

  async prune() {
    for (const [id, draft] of this.drafts) if (draft.expires <= Date.now()) this.drafts.delete(id)
  }

  async originalSession(_session: Session, id: string) {
    if (this.drafts.has(id)) return null
    for (const [sessionId, files] of this.sessions) if (files.get(id)?.runId) return sessionId
    return unavailable()
  }

  async claim(session: Session, runId: string, ids: string[]) {
    const drafts = ids.map(id => {
      const draft = this.drafts.get(id)
      if (!draft || draft.expires <= Date.now() || draft.owner.id !== session.userId || draft.owner.teamId !== session.teamId) unavailable()
      return draft
    })
    const files = this.sessions.get(session.id) ?? new Map()
    for (const { upload, bytes } of drafts) {
      this.drafts.delete(upload.id)
      files.set(upload.id, { name: upload.name, bytes, runId })
    }
    this.sessions.set(session.id, files)
    return drafts.map(file => file.upload)
  }

  async read(sessionId: string, id: string, runId?: string) {
    const file = this.sessions.get(sessionId)?.get(id)
    if (!runId || file?.runId === runId) return file
  }

  async copy(sessionId: string, targetId: string) {
    const files = this.sessions.get(sessionId)
    if (files) this.sessions.set(targetId, new Map(Array.from(files, ([id, { name, bytes }]) => [id, { name, bytes }])))
  }

  delete(sessionId: string) { this.sessions.delete(sessionId) }
}

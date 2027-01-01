import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { sql } from "drizzle-orm"
import { OutcomeDataSchema, type Outcome, type OutcomeData, type OutcomePost } from "@moyai/shared"
import { defineStoreSlice, type MemorySlice } from "../../db/slice.js"
import type { Store } from "../../db/store.js"

export interface OutcomeStore {
  listOutcomes(ownerId?: string): Promise<Outcome[]>
  getOutcome(id: string): Promise<Outcome | null>
  upsertOutcome(outcome: Outcome): Promise<Outcome>
  deleteOutcome(id: string): Promise<boolean>
  getOutcomeData(id: string): Promise<OutcomeData | null>
  // Runs under a row lock so concurrent tool calls never drop each other's writes.
  /**
   * Changes an outcome's data under its lock. `claim` names a piece of work: `fresh` is
   * true only the first time that name is seen, and is saved together with the change.
   */
  updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string): Promise<OutcomeData | null>
  addOutcomePost(post: OutcomePost): Promise<OutcomePost>
  listOutcomePosts(outcomeId: string, limit: number, before?: string): Promise<OutcomePost[]>
}

// Raw drizzle queries return timestamptz as Postgres text ("2026-11-20 09:00:00+00"), not ISO.
function isoTimestamp(value: unknown): string {
  return new Date(value instanceof Date ? value : String(value)).toISOString()
}

function mapOutcome(row: Record<string, unknown>): Outcome {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    botId: String(row.bot_id),
    statement: String(row.statement),
    state: row.state as Outcome["state"],
    automationId: row.automation_id == null ? null : String(row.automation_id),
    cronExpression: row.cron_expression == null ? null : String(row.cron_expression),
    timezone: String(row.timezone),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  }
}

function mapOutcomePost(row: Record<string, unknown>): OutcomePost {
  return {
    id: String(row.id),
    outcomeId: String(row.outcome_id),
    kind: row.kind as OutcomePost["kind"],
    text: String(row.text),
    metricId: row.metric_id == null ? null : String(row.metric_id),
    sessionId: row.session_id == null ? null : String(row.session_id),
    createdAt: isoTimestamp(row.created_at),
  }
}

class PostgresOutcomes implements OutcomeStore {
  constructor(private readonly db: NodePgDatabase<Record<string, unknown>>) {}

  async listOutcomes(ownerId?: string): Promise<Outcome[]> {
    const result = ownerId
      ? await this.db.execute(sql`SELECT * FROM outcomes WHERE owner_id = ${ownerId} ORDER BY created_at DESC`)
      : await this.db.execute(sql`SELECT * FROM outcomes ORDER BY created_at DESC`)
    return result.rows.map(mapOutcome)
  }

  async getOutcome(id: string): Promise<Outcome | null> {
    const result = await this.db.execute(sql`SELECT * FROM outcomes WHERE id = ${id}`)
    return result.rows[0] ? mapOutcome(result.rows[0]) : null
  }

  async upsertOutcome(o: Outcome): Promise<Outcome> {
    await this.db.execute(sql`
      INSERT INTO outcomes (id, owner_id, bot_id, statement, state, automation_id, cron_expression, timezone, created_at, updated_at)
      VALUES (${o.id}, ${o.ownerId}, ${o.botId}, ${o.statement}, ${o.state}, ${o.automationId}, ${o.cronExpression}, ${o.timezone}, ${o.createdAt}, ${o.updatedAt})
      ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, statement = excluded.statement, state = excluded.state,
        automation_id = excluded.automation_id, cron_expression = excluded.cron_expression, timezone = excluded.timezone,
        updated_at = excluded.updated_at`)
    return o
  }

  async deleteOutcome(id: string): Promise<boolean> {
    const result = await this.db.execute(sql`DELETE FROM outcomes WHERE id = ${id} RETURNING id`)
    return result.rows.length > 0
  }

  async getOutcomeData(id: string): Promise<OutcomeData | null> {
    const result = await this.db.execute<{ data: unknown }>(sql`SELECT data FROM outcomes WHERE id = ${id}`)
    return result.rows[0] ? OutcomeDataSchema.parse(result.rows[0].data ?? {}) : null
  }

  async updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string): Promise<OutcomeData | null> {
    return this.db.transaction(async tx => {
      const result = await tx.execute<{ data: unknown }>(sql`SELECT data FROM outcomes WHERE id = ${id} FOR UPDATE`)
      if (!result.rows[0]) return null
      const current = OutcomeDataSchema.parse(result.rows[0].data ?? {})
      const fresh = !claim || (await tx.execute(sql`INSERT INTO outcome_counts (outcome_id, key) VALUES (${id}, ${claim(current)})
        ON CONFLICT DO NOTHING RETURNING key`)).rows.length > 0
      const next = OutcomeDataSchema.parse(update(current, fresh))
      await tx.execute(sql`UPDATE outcomes SET data = ${JSON.stringify(next)}::jsonb WHERE id = ${id}`)
      return next
    })
  }

  async addOutcomePost(post: OutcomePost): Promise<OutcomePost> {
    await this.db.execute(sql`
      INSERT INTO outcome_posts (id, outcome_id, kind, text, metric_id, session_id, created_at)
      VALUES (${post.id}, ${post.outcomeId}, ${post.kind}, ${post.text}, ${post.metricId}, ${post.sessionId}, ${post.createdAt})`)
    return post
  }

  async listOutcomePosts(outcomeId: string, limit: number, before?: string): Promise<OutcomePost[]> {
    const result = before
      ? await this.db.execute(sql`SELECT * FROM outcome_posts WHERE outcome_id = ${outcomeId} AND created_at < ${before}
          ORDER BY created_at DESC, id DESC LIMIT ${limit}`)
      : await this.db.execute(sql`SELECT * FROM outcome_posts WHERE outcome_id = ${outcomeId}
          ORDER BY created_at DESC, id DESC LIMIT ${limit}`)
    return result.rows.map(mapOutcomePost)
  }
}

class MemoryOutcomes implements OutcomeStore, MemorySlice {
  private outcomes = new Map<string, Outcome>()
  private outcomeData = new Map<string, OutcomeData>()
  private outcomeCounts = new Set<string>()
  private outcomePosts: OutcomePost[] = []

  // These field names are the ones the local store file already uses.
  snapshot() {
    return { outcomes: this.outcomes, outcomeData: this.outcomeData, outcomeCounts: this.outcomeCounts, outcomePosts: this.outcomePosts }
  }

  restore(snapshot: Record<string, unknown>) {
    Object.assign(this, snapshot)
  }

  async listOutcomes(ownerId?: string): Promise<Outcome[]> {
    return [...this.outcomes.values()].filter(o => !ownerId || o.ownerId === ownerId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async getOutcome(id: string): Promise<Outcome | null> {
    return this.outcomes.get(id) ?? null
  }

  async upsertOutcome(o: Outcome): Promise<Outcome> {
    const current = this.outcomes.get(o.id)
    this.outcomes.set(o.id, { ...o, createdAt: current?.createdAt ?? o.createdAt })
    if (!this.outcomeData.has(o.id)) this.outcomeData.set(o.id, { metrics: [], dashboards: [] })
    return o
  }

  async deleteOutcome(id: string): Promise<boolean> {
    this.outcomeData.delete(id)
    this.outcomePosts = this.outcomePosts.filter(post => post.outcomeId !== id)
    return this.outcomes.delete(id)
  }

  async getOutcomeData(id: string): Promise<OutcomeData | null> {
    const data = this.outcomeData.get(id)
    return data ? structuredClone(data) : null
  }

  async updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string): Promise<OutcomeData | null> {
    const data = this.outcomeData.get(id)
    if (!data) return null
    const key = claim && JSON.stringify([id, claim(data)])
    const next = OutcomeDataSchema.parse(update(structuredClone(data), !key || !this.outcomeCounts.has(key)))
    if (key) this.outcomeCounts.add(key)
    this.outcomeData.set(id, next)
    return structuredClone(next)
  }

  async addOutcomePost(post: OutcomePost): Promise<OutcomePost> {
    if (!this.outcomes.has(post.outcomeId)) throw new Error(`Outcome ${post.outcomeId} not found`)
    this.outcomePosts.push(post)
    return post
  }

  async listOutcomePosts(outcomeId: string, limit: number, before?: string): Promise<OutcomePost[]> {
    return this.outcomePosts.filter(post => post.outcomeId === outcomeId && (!before || post.createdAt < before))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, limit)
  }
}

export const outcomesSlice = defineStoreSlice<OutcomeStore>({
  id: "outcomes",
  operations: {
    listOutcomes: "read",
    getOutcome: "read",
    upsertOutcome: "write",
    deleteOutcome: "write",
    getOutcomeData: "read",
    updateOutcomeData: "write",
    addOutcomePost: "write",
    listOutcomePosts: "read",
  },
  postgres: db => new PostgresOutcomes(db),
  memory: () => new MemoryOutcomes(),
})

/** The outcomes of this store. Inside a store transaction, pass the transaction's store. */
export function outcomeStore(store: Pick<Store, "slice">): OutcomeStore {
  return store.slice(outcomesSlice)
}

import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { sql } from "drizzle-orm"
import { defineStoreSlice, type MemorySlice } from "../../db/slice.js"
import type { Store } from "../../db/store.js"
import type { Goal, GoalState } from "../../runtime/goals.js"

// Persistent goals, one per session, serialized with the owning session.
export interface GoalStore {
  sessionGoal(sessionId: string): Promise<Goal | null>
  saveGoal(goal: Goal): Promise<void>
  removeGoal(sessionId: string): Promise<void>
  listGoals(states: GoalState[]): Promise<Goal[]>
}

class PostgresGoals implements GoalStore {
  constructor(private readonly db: NodePgDatabase<Record<string, unknown>>) {}

  async sessionGoal(sessionId: string) {
    const { rows } = await this.db.execute<{ payload: Goal }>(
      sql`SELECT payload FROM session_goals WHERE session_id = ${sessionId}`)
    return rows[0]?.payload ?? null
  }

  async saveGoal(goal: Goal) {
    await this.db.execute(sql`INSERT INTO session_goals(session_id, state, payload)
      VALUES (${goal.sessionId}, ${goal.state}, ${JSON.stringify(goal)}::jsonb)
      ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, payload = excluded.payload`)
  }

  async removeGoal(sessionId: string) {
    await this.db.execute(sql`DELETE FROM session_goals WHERE session_id = ${sessionId}`)
  }

  async listGoals(states: GoalState[]) {
    if (!states.length) return []
    const { rows } = await this.db.execute<{ payload: Goal }>(
      sql`SELECT payload FROM session_goals WHERE state IN (${sql.join(states.map(state => sql`${state}`), sql`, `)}) ORDER BY session_id`)
    return rows.map(row => row.payload)
  }
}

class MemoryGoals implements GoalStore, MemorySlice {
  private goals = new Map<string, Goal>()

  // This field name is the one the local store file already uses.
  snapshot() {
    return { goals: this.goals }
  }

  restore(snapshot: Record<string, unknown>) {
    Object.assign(this, snapshot)
  }

  sessionDeleted(sessionId: string) {
    this.goals.delete(sessionId)
  }

  async sessionGoal(sessionId: string) {
    const goal = this.goals.get(sessionId)
    return goal ? structuredClone(goal) : null
  }

  async saveGoal(goal: Goal) { this.goals.set(goal.sessionId, structuredClone(goal)) }

  async removeGoal(sessionId: string) { this.goals.delete(sessionId) }

  async listGoals(states: GoalState[]) {
    return [...this.goals.values()].filter(goal => states.includes(goal.state)).map(goal => structuredClone(goal))
  }
}

export const goalsSlice = defineStoreSlice<GoalStore>({
  id: "goals",
  operations: { sessionGoal: "read", saveGoal: "write", removeGoal: "write", listGoals: "read" },
  sessionScoped: true,
  postgres: db => new PostgresGoals(db),
  memory: () => new MemoryGoals(),
})

/** The goals of this store. Inside a store transaction, pass the transaction's store. */
export function goalStore(store: Pick<Store, "slice">): GoalStore {
  return store.slice(goalsSlice)
}

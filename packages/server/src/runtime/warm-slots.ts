import { randomUUID } from "node:crypto"
import type pg from "pg"

export type WarmSlot = { slot: number; owner: string; sandboxId: string }
type WarmPoolBounds = { min: number; max: number }

const demandWindowMs = 60_000
const postgresTarget = `$2::integer + LEAST($3::integer - $2::integer, (
  SELECT count(*)::integer FROM sandbox_warm_demand AS demand, unnest(demand.allocations) AS allocation
  WHERE demand.pool = $1 AND allocation > statement_timestamp() - ${demandWindowMs} * interval '1 millisecond'
))`

export interface WarmSlots {
  forGeneration?(compatibility: string): WarmSlots
  recordAllocation(limit: number): Promise<void>
  target(bounds: WarmPoolBounds): Promise<number>
  reserve(size: number, holdMs: number, compatibility?: string): Promise<{ slot: number; owner: string } | undefined>
  record(entry: WarmSlot): Promise<boolean>
  publish(entry: WarmSlot, availableMs: number): Promise<boolean>
  take(size: number, compatibility?: string): Promise<WarmSlot | undefined>
  retire(all: boolean, entry?: WarmSlot, preparingOwners?: readonly string[]): Promise<WarmSlot[]>
  trim(bounds: WarmPoolBounds, compatibility?: string): Promise<WarmSlot[]>
  free(entry: Pick<WarmSlot, "slot" | "owner">): Promise<void>
  count(size: number, compatibility?: string): Promise<number>
}

export class PostgresWarmSlots implements WarmSlots {
  private readonly replica = randomUUID()
  constructor(private readonly db: pg.Pool, private readonly pool: string) {}

  forGeneration(compatibility: string) {
    return new PostgresWarmSlots(this.db, `${this.pool}/warm/${compatibility}`)
  }

  async recordAllocation(limit: number) {
    if (limit <= 0) return
    await this.db.query(`
      INSERT INTO sandbox_warm_demand (pool, allocations) VALUES ($1, ARRAY[clock_timestamp()])
      ON CONFLICT (pool) DO UPDATE SET allocations = ARRAY(
        SELECT allocation FROM unnest(array_append(sandbox_warm_demand.allocations, clock_timestamp())) AS allocation
        ORDER BY allocation DESC LIMIT $2
      )`, [this.pool, limit])
  }

  async target({ min, max }: WarmPoolBounds) {
    if (min === max) return min
    const { rows } = await this.db.query<{ target: number }>(
      `SELECT ${postgresTarget} AS target`, [this.pool, min, max])
    return rows[0].target
  }

  async reserve(size: number, holdMs: number, compatibility = "") {
    const owner = randomUUID()
    const { rows } = await this.db.query<{ slot: number }>(`
      INSERT INTO sandbox_warm_slots (pool, slot, owner, expires_at, replica, compatibility)
      SELECT $1, n, $2, clock_timestamp() + $3 * interval '1 millisecond', $5, $6
      FROM generate_series(1, $4::integer) n
      WHERE COALESCE((
        SELECT compatibility FROM sandbox_warm_generations
        WHERE pool = $1 AND activated_at IS NOT NULL
          AND last_seen_at > statement_timestamp() - interval '2 minutes'
        ORDER BY activated_at DESC LIMIT 1
      ), $6) = $6 AND NOT EXISTS (
        SELECT 1 FROM sandbox_warm_slots WHERE pool = $1 AND slot = n AND expires_at > clock_timestamp()
      ) ORDER BY n LIMIT 1
      ON CONFLICT (pool, slot) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at,
        available_until = NULL, sandbox_id = NULL, replica = EXCLUDED.replica, compatibility = EXCLUDED.compatibility
      WHERE sandbox_warm_slots.expires_at <= clock_timestamp()
      RETURNING slot`, [this.pool, owner, holdMs, size, this.replica, compatibility])
    if (rows[0]) return { slot: rows[0].slot, owner }
  }

  async publish(entry: WarmSlot, availableMs: number) {
    const result = await this.db.query(`
      UPDATE sandbox_warm_slots SET available_until = clock_timestamp() + $5 * interval '1 millisecond'
      WHERE pool = $1 AND slot = $2 AND owner = $3 AND sandbox_id = $4 AND expires_at > clock_timestamp()
      RETURNING slot`, [this.pool, entry.slot, entry.owner, entry.sandboxId, availableMs])
    return result.rowCount === 1
  }

  async record(entry: WarmSlot) {
    const result = await this.db.query(`
      UPDATE sandbox_warm_slots SET sandbox_id = $4
      WHERE pool = $1 AND slot = $2 AND owner = $3 AND expires_at > clock_timestamp()`,
      [this.pool, entry.slot, entry.owner, entry.sandboxId])
    return result.rowCount === 1
  }

  async take(size: number, compatibility = "") {
    const { rows } = await this.db.query<WarmSlot>(`
      WITH candidate AS (
        SELECT slot, owner, sandbox_id FROM sandbox_warm_slots
        WHERE pool = $1 AND slot <= $2 AND sandbox_id IS NOT NULL AND expires_at > clock_timestamp()
          AND available_until > clock_timestamp() AND compatibility = $3
        ORDER BY available_until, slot LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM sandbox_warm_slots AS slots USING candidate
      WHERE slots.pool = $1 AND slots.slot = candidate.slot
      RETURNING candidate.slot, candidate.owner, candidate.sandbox_id AS "sandboxId"`, [this.pool, size, compatibility])
    return rows[0]
  }

  async free(entry: Pick<WarmSlot, "slot" | "owner">) {
    await this.db.query(`
      WITH removed AS (
        DELETE FROM sandbox_warm_slots WHERE pool = $1 AND slot = $2 AND owner = $3
      )
      DELETE FROM sandbox_warm_cleanup WHERE pool = $1 AND slot = $2 AND owner = $3`,
    [this.pool, entry.slot, entry.owner])
  }

  async retire(all: boolean, entry?: WarmSlot, preparingOwners: readonly string[] = []) {
    const { rows } = await this.db.query<WarmSlot>(`
      UPDATE sandbox_warm_slots SET available_until = NULL, replica = $2
      WHERE pool = $1 AND sandbox_id IS NOT NULL AND expires_at > clock_timestamp()
        AND ((replica = $2 AND ($3 OR available_until IS NULL OR available_until <= clock_timestamp()))
          OR (NOT $3 AND $4::text IS NULL AND available_until <= clock_timestamp()))
        AND ($4::text IS NULL OR owner = $4)
        AND NOT (owner = ANY($5::text[]))
      RETURNING slot, owner, sandbox_id AS "sandboxId"`, [this.pool, this.replica, all, entry?.owner ?? null, preparingOwners])
    return rows
  }

  async trim({ min, max }: WarmPoolBounds, compatibility = "") {
    const tx = await this.db.connect()
    try {
      await tx.query("BEGIN")
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 747150))", [this.pool])
      // Registration is only a liveness heartbeat. Authority comes from the
      // explicit activation below, so a compatibility key first seen late can
      // register as a desired candidate but never outrank the live pool.
      await tx.query(`
        INSERT INTO sandbox_warm_generations (pool, compatibility, last_seen_at)
        VALUES ($1, $2, clock_timestamp())
        ON CONFLICT (pool, compatibility) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [this.pool, compatibility])
      const { rows: [active] } = await tx.query<{ compatibility: string }>(`
        SELECT compatibility FROM sandbox_warm_generations
        WHERE pool = $1 AND activated_at IS NOT NULL
          AND last_seen_at > statement_timestamp() - interval '2 minutes'
        ORDER BY activated_at DESC LIMIT 1`, [this.pool])
      let retired: WarmSlot[] = []
      // A compatibility hash identifies a spec but doesn't order deployments:
      // cutover is explicit. A desired candidate keeps heartbeating and takes
      // over only after the active generation stops heartbeating (its pods
      // were replaced or rolled back), so a trim never retires a live pool
      // and reserve() never fences the replicas that are still serving it.
      if (!active || active.compatibility === compatibility) {
        // activated_at is a tenure heartbeat, not a first-seen rank: the
        // generation exercising authority refreshes it on every trim, so a
        // deposed key that comes back to life never outranks the incumbent
        // with a stale activation stamp from an earlier takeover.
        await tx.query(`
          UPDATE sandbox_warm_generations SET activated_at = clock_timestamp()
          WHERE pool = $1 AND compatibility = $2`, [this.pool, compatibility])
        retired = await this.trimActive(tx, { min, max }, compatibility)
      }
      await tx.query("COMMIT")
      return retired
    } catch (error) {
      await tx.query("ROLLBACK")
      throw error
    } finally {
      tx.release()
    }
  }

  private async trimActive(tx: pg.PoolClient, { min, max }: WarmPoolBounds, compatibility: string) {
    await tx.query(`
      WITH stale AS (
        SELECT slot, owner FROM sandbox_warm_slots
        WHERE pool = $1 AND compatibility <> $2
          AND (sandbox_id IS NOT NULL OR expires_at <= statement_timestamp())
        FOR UPDATE SKIP LOCKED
      ), removed AS (
        DELETE FROM sandbox_warm_slots AS slots USING stale
        WHERE slots.pool = $1 AND slots.slot = stale.slot AND slots.owner = stale.owner
        RETURNING slots.owner, slots.slot, slots.sandbox_id, slots.expires_at
      )
      INSERT INTO sandbox_warm_cleanup (pool, owner, slot, sandbox_id, expires_at)
      SELECT $1, owner, slot, sandbox_id, expires_at FROM removed
      WHERE sandbox_id IS NOT NULL AND expires_at > statement_timestamp()`, [this.pool, compatibility])
    await tx.query(`
      DELETE FROM sandbox_warm_cleanup WHERE pool = $1 AND expires_at <= statement_timestamp()`, [this.pool])
    const { rows: incompatible } = await tx.query<WarmSlot>(`
      UPDATE sandbox_warm_cleanup SET retry_at = statement_timestamp() + interval '10 seconds'
      WHERE pool = $1 AND retry_at <= statement_timestamp()
      RETURNING slot, owner, sandbox_id AS "sandboxId"`, [this.pool])
    const { rows } = await tx.query<WarmSlot>(`
      WITH surplus AS MATERIALIZED (
        SELECT slot, owner FROM sandbox_warm_slots
        WHERE pool = $1 AND compatibility = $4 AND sandbox_id IS NOT NULL
          AND expires_at > statement_timestamp() AND available_until > statement_timestamp()
        ORDER BY slot OFFSET (${postgresTarget})
      ), locked AS (
        SELECT slots.slot, slots.owner FROM sandbox_warm_slots AS slots
        JOIN surplus USING (slot, owner)
        WHERE slots.pool = $1
          AND slots.expires_at > statement_timestamp() AND slots.available_until > statement_timestamp()
        FOR UPDATE OF slots SKIP LOCKED
      )
      UPDATE sandbox_warm_slots AS slots SET available_until = NULL, replica = $5
      FROM locked WHERE slots.pool = $1 AND slots.slot = locked.slot AND slots.owner = locked.owner
      RETURNING slots.slot, slots.owner, slots.sandbox_id AS "sandboxId"`, [this.pool, min, max, compatibility, this.replica])
    return [...incompatible, ...rows]
  }

  async count(size: number, compatibility = "") {
    const { rows } = await this.db.query<{ count: number }>(`
      SELECT count(*)::integer AS count FROM sandbox_warm_slots
      WHERE pool = $1 AND slot <= $2 AND sandbox_id IS NOT NULL
        AND expires_at > clock_timestamp() AND available_until > clock_timestamp() AND compatibility = $3`, [this.pool, size, compatibility])
    return rows[0].count
  }
}

export class LocalWarmSlots implements WarmSlots {
  private readonly slots = new Map<number, { owner: string; compatibility: string; expiresAt: number; sandboxId?: string; availableUntil?: number }>()
  private allocations: number[] = []

  async recordAllocation(limit: number) {
    if (limit <= 0) return
    this.allocations.push(Date.now())
    if (this.allocations.length > limit) this.allocations.splice(0, this.allocations.length - limit)
  }

  private refillTarget({ min, max }: WarmPoolBounds, now: number) {
    return min + Math.min(max - min, this.allocations.filter(time => time > now - demandWindowMs).length)
  }

  async target(bounds: WarmPoolBounds) {
    return this.refillTarget(bounds, Date.now())
  }

  async reserve(size: number, holdMs: number, compatibility = "") {
    const now = Date.now()
    for (let slot = 1; slot <= size; slot++) {
      if ((this.slots.get(slot)?.expiresAt ?? 0) > now) continue
      const owner = randomUUID()
      this.slots.set(slot, { owner, compatibility, expiresAt: now + holdMs })
      return { slot, owner }
    }
  }

  async publish(entry: WarmSlot, availableMs: number) {
    const slot = this.slots.get(entry.slot)
    if (!slot || slot.owner !== entry.owner || slot.sandboxId !== entry.sandboxId || slot.expiresAt <= Date.now()) return false
    slot.availableUntil = Date.now() + availableMs
    return true
  }

  async record(entry: WarmSlot) {
    const slot = this.slots.get(entry.slot)
    if (!slot || slot.owner !== entry.owner || slot.expiresAt <= Date.now()) return false
    slot.sandboxId = entry.sandboxId
    return true
  }

  async take(size: number, compatibility = "") {
    const now = Date.now()
    for (const [slot, entry] of this.slots) {
      if (slot > size || !entry.sandboxId || entry.expiresAt <= now) continue
      if ((entry.availableUntil ?? 0) <= now || entry.compatibility !== compatibility) continue
      this.slots.delete(slot)
      return { slot, owner: entry.owner, sandboxId: entry.sandboxId }
    }
  }

  async free(entry: Pick<WarmSlot, "slot" | "owner">) {
    if (this.slots.get(entry.slot)?.owner === entry.owner) this.slots.delete(entry.slot)
  }

  async retire(all: boolean, target?: WarmSlot, preparingOwners: readonly string[] = []) {
    const claimed: WarmSlot[] = []
    const now = Date.now()
    for (const [slot, entry] of this.slots) {
      if (!entry.sandboxId || entry.expiresAt <= now || (!all && (entry.availableUntil ?? 0) > now)) continue
      if (target && entry.owner !== target.owner) continue
      if (preparingOwners.includes(entry.owner)) continue
      entry.availableUntil = undefined
      claimed.push({ slot, owner: entry.owner, sandboxId: entry.sandboxId })
    }
    return claimed
  }

  async trim(bounds: WarmPoolBounds, compatibility = "") {
    const now = Date.now()
    const ready = [...this.slots].filter(([, entry]) => entry.sandboxId && entry.expiresAt > now
      && (entry.availableUntil ?? 0) > now && entry.compatibility === compatibility)
    return ready.sort(([a], [b]) => a - b).slice(this.refillTarget(bounds, now)).map(([slot, entry]) => {
      entry.availableUntil = undefined
      return { slot, owner: entry.owner, sandboxId: entry.sandboxId! }
    })
  }

  async count(size: number, compatibility = "") {
    const now = Date.now()
    return [...this.slots].filter(([slot, entry]) => slot <= size && !!entry.sandboxId
      && entry.expiresAt > now && (entry.availableUntil ?? 0) > now && entry.compatibility === compatibility).length
  }
}

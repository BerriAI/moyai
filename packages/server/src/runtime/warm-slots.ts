import { randomUUID } from "node:crypto"
import type pg from "pg"

export type WarmSlot = { slot: number; owner: string; sandboxId: string }

export interface WarmSlots {
  reserve(size: number, holdMs: number, compatibility?: string): Promise<{ slot: number; owner: string } | undefined>
  record(entry: WarmSlot): Promise<boolean>
  publish(entry: WarmSlot, availableMs: number): Promise<boolean>
  take(size: number, compatibility?: string): Promise<WarmSlot | undefined>
  retire(all: boolean, entry?: WarmSlot): Promise<WarmSlot[]>
  free(entry: Pick<WarmSlot, "slot" | "owner">): Promise<void>
  count(size: number, compatibility?: string): Promise<number>
}

export class PostgresWarmSlots implements WarmSlots {
  private readonly replica = randomUUID()
  constructor(private readonly db: pg.Pool, private readonly pool: string) {}

  async reserve(size: number, holdMs: number, compatibility = "") {
    const owner = randomUUID()
    const { rows } = await this.db.query<{ slot: number }>(`
      INSERT INTO sandbox_warm_slots (pool, slot, owner, expires_at, replica, compatibility)
      SELECT $1, n, $2, clock_timestamp() + $3 * interval '1 millisecond', $5, $6
      FROM generate_series(1, $4::integer) n
      WHERE NOT EXISTS (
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
    await this.db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1 AND slot = $2 AND owner = $3",
      [this.pool, entry.slot, entry.owner])
  }

  async retire(all: boolean, entry?: WarmSlot) {
    const { rows } = await this.db.query<WarmSlot>(`
      UPDATE sandbox_warm_slots SET available_until = NULL, replica = $2
      WHERE pool = $1 AND sandbox_id IS NOT NULL AND expires_at > clock_timestamp()
        AND ((replica = $2 AND ($3 OR available_until IS NULL OR available_until <= clock_timestamp()))
          OR (NOT $3 AND $4::text IS NULL AND available_until <= clock_timestamp()))
        AND ($4::text IS NULL OR owner = $4)
      RETURNING slot, owner, sandbox_id AS "sandboxId"`, [this.pool, this.replica, all, entry?.owner ?? null])
    return rows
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

  async retire(all: boolean, target?: WarmSlot) {
    const claimed: WarmSlot[] = []
    const now = Date.now()
    for (const [slot, entry] of this.slots) {
      if (!entry.sandboxId || entry.expiresAt <= now || (!all && (entry.availableUntil ?? 0) > now)) continue
      if (target && entry.owner !== target.owner) continue
      entry.availableUntil = undefined
      claimed.push({ slot, owner: entry.owner, sandboxId: entry.sandboxId })
    }
    return claimed
  }

  async count(size: number, compatibility = "") {
    const now = Date.now()
    return [...this.slots].filter(([slot, entry]) => slot <= size && !!entry.sandboxId
      && entry.expiresAt > now && (entry.availableUntil ?? 0) > now && entry.compatibility === compatibility).length
  }
}

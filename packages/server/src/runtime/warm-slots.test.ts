import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { PostgresStore } from "../db/store.js"

const databaseUrl = process.env.COMMIT_TEST_DATABASE_URL

it("fills the next reserve without blocking or taking the serving generation's slots", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool LIKE $1", [pool + "%"])
    await store.close()
  })
  await store.init()
  const a = store.warmSlots(pool).forGeneration!("old")
  const b = store.warmSlots(pool).forGeneration!("next")
  const anotherB = store.warmSlots(pool).forGeneration!("next")
  const old = { ...(await a.reserve(1, 5000, "old"))!, sandboxId: "old-ready" }
  assert.equal(await a.record(old), true)
  assert.equal(await a.publish(old, 4000), true)
  const next = { ...(await b.reserve(1, 5000, "next"))!, sandboxId: "next-ready" }
  assert.equal(await b.record(next), true)
  assert.equal(await anotherB.reserve(1, 5000, "next"), undefined)
  assert.equal(await b.count(1, "next"), 0)
  assert.equal(await a.count(1, "old"), 1)
  assert.equal(await b.publish(next, 4000), true)
  assert.deepEqual(await anotherB.take(1, "next"), next)
  assert.deepEqual(await a.take(1, "old"), old)
})

it("enforces shared warm capacity and claims each sandbox at most once", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const a = store.warmSlots(pool)
  const b = store.warmSlots(pool)
  const providers = [a, b]
  const reserved = await Promise.all(providers.map(slots => slots.reserve(1, 5000)))
  const winner = reserved.findIndex(Boolean)
  assert.notEqual(winner, -1)
  assert.equal(reserved.filter(Boolean).length, 1)
  const entry = { ...reserved[winner]!, sandboxId: "warm-1" }
  assert.equal(await providers[winner].record(entry), true)
  assert.equal(await b.take(1), undefined)
  assert.equal(await providers[winner].publish(entry, 2500), true)
  assert.equal(await b.take(1, "other-image"), undefined)
  assert.equal(await a.count(1), 1)
  const taken = await Promise.all(providers.map(slots => slots.take(1)))
  assert.deepEqual(taken.filter(Boolean), [entry])
  assert.equal(await b.count(1), 0)

  const next = { ...(await b.reserve(1, 5000))!, sandboxId: "warm-2" }
  await b.record(next)
  await b.publish(next, 2500)
  assert.deepEqual(await a.retire(true), [])
  assert.deepEqual(await b.retire(true), [next])
  assert.deepEqual(await b.retire(false, undefined, [next.owner]), [])
  assert.deepEqual(await b.retire(false), [next])
  assert.equal(await a.take(1), undefined)
  assert.equal(await a.reserve(1, 5000), undefined)
  await b.free(next)
  assert.ok(await a.reserve(1, 5000))
})

it("lets one replica retire expired idle warm sandboxes without taking over active preparations", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const owner = store.warmSlots(pool)
  const survivors = [store.warmSlots(pool), store.warmSlots(pool)]
  const expired = { ...(await owner.reserve(2, 60_000))!, sandboxId: "expired-idle" }
  const preparing = { ...(await owner.reserve(2, 60_000))!, sandboxId: "still-preparing" }
  assert.equal(await owner.record(expired), true)
  assert.equal(await owner.record(preparing), true)
  assert.equal(await owner.publish(expired, 30_000), true)
  assert.deepEqual(await survivors[0].retire(false), [])
  await db.query("UPDATE sandbox_warm_slots SET available_until = clock_timestamp() WHERE pool = $1 AND slot = $2",
    [pool, expired.slot])
  assert.deepEqual(await survivors[0].retire(true), [])
  const retired = await Promise.all(survivors.map(slots => slots.retire(false)))
  assert.deepEqual(retired.flat(), [expired])
  assert.equal(await survivors[0].reserve(2, 60_000), undefined)
  await survivors[retired.findIndex(entries => entries.length)].free(expired)
  assert.equal((await survivors[0].reserve(2, 60_000))?.slot, expired.slot)
  assert.equal(await owner.publish(preparing, 30_000), true)
})

it("shares the hard maximum across replicas with different refill targets", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const a = store.warmSlots(pool)
  const b = store.warmSlots(pool)
  assert.ok(await a.reserve(1, 5000))
  for (let i = 0; i < 3; i++) {
    await Promise.all([a.reserve(3, 5000), b.reserve(3, 5000)])
  }
  assert.equal(await a.reserve(1, 5000), undefined)
  assert.equal(await b.reserve(3, 5000), undefined)
  const result = await db.query("SELECT slot FROM sandbox_warm_slots WHERE pool = $1 ORDER BY slot", [pool])
  assert.deepEqual(result.rows, [{ slot: 1 }, { slot: 2 }, { slot: 3 }])
})

it("trims only ready idle slots above the shared target", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const a = store.warmSlots(pool)
  const b = store.warmSlots(pool)
  const first = { ...(await a.reserve(2, 5000))!, sandboxId: "minimum" }
  const second = { ...(await b.reserve(2, 5000))!, sandboxId: "surplus" }
  await a.record(first)
  await b.record(second)
  await b.publish(second, 2500)
  const bounds = { min: 1, max: 1 }
  assert.deepEqual(await b.trim(bounds), [])
  assert.deepEqual(await a.trim(bounds), [])
  await a.publish(first, 2500)
  const claimant = await db.connect()
  try {
    await claimant.query("BEGIN")
    await claimant.query("SELECT slot FROM sandbox_warm_slots WHERE pool = $1 AND slot = $2 FOR UPDATE", [pool, second.slot])
    assert.deepEqual(await b.trim(bounds), [])
    assert.deepEqual(await a.trim(bounds), [])
  } finally {
    await claimant.query("ROLLBACK")
    claimant.release()
  }
  assert.deepEqual(await a.trim(bounds), [second])
  assert.deepEqual(await b.trim(bounds), [])
  assert.deepEqual(await b.retire(true), [])
  assert.deepEqual(await a.retire(false), [second])
  assert.deepEqual(await b.take(2), first)
})

it("reclaims incompatible capacity across replicas without retiring locked claims or the new generation", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const old = store.warmSlots(pool)
  const replacement = store.warmSlots(pool)
  const bounds = { min: 2, max: 2 }
  assert.deepEqual(await old.trim(bounds, "old"), [])
  const idle = { ...(await old.reserve(2, 60_000, "old"))!, sandboxId: "old-idle" }
  const claimed = { ...(await old.reserve(2, 60_000, "old"))!, sandboxId: "old-claimed" }
  for (const entry of [idle, claimed]) {
    assert.equal(await old.record(entry), true)
    assert.equal(await old.publish(entry, 30_000), true)
  }
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1 AND compatibility = 'old'", [pool])
  const claimant = await db.connect()
  try {
    await claimant.query("BEGIN")
    await claimant.query("SELECT slot FROM sandbox_warm_slots WHERE pool = $1 AND slot = $2 FOR UPDATE", [pool, claimed.slot])
    assert.deepEqual(await replacement.trim(bounds, "new"), [idle])
    await claimant.query("DELETE FROM sandbox_warm_slots WHERE pool = $1 AND slot = $2", [pool, claimed.slot])
    await claimant.query("COMMIT")
  } finally {
    await claimant.query("ROLLBACK")
    claimant.release()
  }
  assert.equal(await old.take(2, "old"), undefined)
  assert.equal(await old.reserve(2, 60_000, "old"), undefined)
  const next = { ...(await replacement.reserve(2, 60_000, "new"))!, sandboxId: "new-idle" }
  assert.equal(next.slot, idle.slot)
  assert.equal(await replacement.record(next), true)
  assert.equal(await replacement.publish(next, 30_000), true)
  assert.deepEqual(await old.trim(bounds, "old"), [])
  const survivor = store.warmSlots(pool)
  assert.deepEqual(await survivor.trim(bounds, "new"), [])
  await db.query("UPDATE sandbox_warm_cleanup SET retry_at = clock_timestamp() WHERE pool = $1", [pool])
  assert.deepEqual(await survivor.trim(bounds, "new"), [idle])
  await survivor.free(idle)
  assert.deepEqual(await survivor.trim(bounds, "new"), [])
  assert.deepEqual(await replacement.take(2, "new"), next)
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1 AND compatibility = 'new'", [pool])
  assert.deepEqual(await old.trim(bounds, "old"), [])
  assert.ok(await old.reserve(2, 60_000, "old"))
})

it("does not let an unregistered compatibility key preempt a live generation", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const live = store.warmSlots(pool)
  const late = store.warmSlots(pool)
  const bounds = { min: 1, max: 1 }
  assert.deepEqual(await live.trim(bounds, "live"), [])
  const entry = { ...(await live.reserve(1, 60_000, "live"))!, sandboxId: "live-idle" }
  assert.equal(await live.record(entry), true)
  assert.equal(await live.publish(entry, 30_000), true)

  assert.deepEqual(await late.trim(bounds, "late"), [])
  assert.equal(await late.reserve(1, 60_000, "late"), undefined)
  assert.deepEqual(await live.take(1, "live"), entry)
  assert.ok(await live.reserve(1, 60_000, "live"))
})

it("keeps incompatible creates without a sandbox ID reserved until expiry", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const old = store.warmSlots(pool)
  const replacement = store.warmSlots(pool)
  const bounds = { min: 1, max: 1 }
  await old.trim(bounds, "old")
  const pending = await old.reserve(1, 60_000, "old")
  assert.ok(pending)
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1 AND compatibility = 'old'", [pool])

  assert.deepEqual(await replacement.trim(bounds, "new"), [])
  assert.equal(await replacement.reserve(1, 60_000, "new"), undefined)
  await db.query("UPDATE sandbox_warm_slots SET expires_at = '-infinity' WHERE pool = $1 AND owner = $2", [pool, pending.owner])
  assert.deepEqual(await replacement.trim(bounds, "new"), [])
  assert.equal((await replacement.reserve(1, 60_000, "new"))?.slot, pending.slot)
})

it("shares bounded recent allocation demand so idle replicas preserve burst capacity", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_demand WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const busy = store.warmSlots(pool)
  const idle = store.warmSlots(pool)
  const otherPool = store.warmSlots(randomUUID())
  const bounds = { min: 1, max: 3 }
  const limit = bounds.max - bounds.min
  assert.equal(await idle.target(bounds), 1)
  await Promise.all(Array.from({ length: 5 }, () => busy.recordAllocation(limit)))
  assert.equal(await idle.target(bounds), 3)
  assert.equal(await otherPool.target(bounds), 1)
  const { rows } = await db.query(
    "SELECT cardinality(allocations) AS count FROM sandbox_warm_demand WHERE pool = $1", [pool])
  assert.equal(rows[0].count, limit)

  const first = { ...(await busy.reserve(await busy.target(bounds), 5000))!, sandboxId: "minimum" }
  const second = { ...(await idle.reserve(await idle.target(bounds), 5000))!, sandboxId: "burst" }
  await busy.record(first)
  await busy.publish(first, 2500)
  await idle.record(second)
  await idle.publish(second, 2500)
  assert.deepEqual(await idle.trim(bounds), [])
  assert.equal(await busy.count(3), 2)

  await db.query(`UPDATE sandbox_warm_demand SET allocations = ARRAY[clock_timestamp() - interval '61 seconds']
    WHERE pool = $1`, [pool])
  assert.equal(await idle.target(bounds), 1)
  assert.deepEqual(await idle.trim(bounds), [second])
  assert.deepEqual(await busy.take(3), first)
})

it("never lets a late first-seen compatibility outrank the generation holding tenure", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const bounds = { min: 1, max: 2 }
  const a = store.warmSlots(pool)
  const b = store.warmSlots(pool)
  const ready = async (slots: typeof a, compatibility: string, sandboxId: string) => {
    const entry = { ...(await slots.reserve(2, 60_000, compatibility))!, sandboxId }
    assert.equal(await slots.record(entry), true)
    assert.equal(await slots.publish(entry, 30_000), true)
    return entry
  }
  assert.deepEqual(await a.trim(bounds, "gen-a"), [])
  const servingA = await ready(a, "gen-a", "a-idle")

  // A late first-seen registration is only a desired candidate: it must not
  // retire the live pool and must stay fenced from its slot space.
  assert.deepEqual(await b.trim(bounds, "gen-b"), [])
  assert.equal(await a.count(2, "gen-a"), 1)
  assert.equal(await b.reserve(2, 60_000, "gen-b"), undefined)

  // Only quiescence hands over the pool: once a stops heartbeating, b takes it.
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1 AND compatibility = 'gen-a'", [pool])
  assert.deepEqual(await b.trim(bounds, "gen-b"), [servingA])
  await b.free(servingA)
  const servingB = await ready(b, "gen-b", "b-idle")

  // And back: after b quiesces, a's trim regains tenure and reclaims the pool.
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1 AND compatibility = 'gen-b'", [pool])
  assert.deepEqual(await a.trim(bounds, "gen-a"), [servingB])
  await a.free(servingB)
  const restoredA = await ready(a, "gen-a", "a-restored")

  // The regression: b revives while a is live. b's first-seen insert order is
  // newer, but tenure wins - b stays a candidate and a's pool is untouched.
  assert.deepEqual(await b.trim(bounds, "gen-b"), [])
  assert.equal(await b.reserve(2, 60_000, "gen-b"), undefined)
  assert.equal(await a.count(2, "gen-a"), 1)
  assert.deepEqual(await a.take(2, "gen-a"), restoredA)
  assert.ok(await a.reserve(2, 60_000, "gen-a"), "the tenured generation is never fenced by a reviving candidate")
})

it("keeps another generation's rollout from dropping ambiguous-create reservation holds", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await store.close()
  })
  await store.init()
  const bare = store.warmSlots(pool)
  const scoped = bare.forGeneration?.("new-spec")
  assert.ok(scoped, "postgres warm slots expose generation-scoped views")
  assert.deepEqual(await bare.trim({ min: 1, max: 2 }, "active-spec"), [])

  // Two in-flight creates in the new generation's isolated slot space: an
  // ambiguous one with no sandbox id yet, and one recorded but unpublished.
  const pendingHold = await scoped.reserve(2, 60_000, "new-spec")
  assert.ok(pendingHold)
  const recorded = { ...(await scoped.reserve(2, 60_000, "new-spec"))!, sandboxId: "inflight-1" }
  assert.equal(await scoped.record(recorded), true)

  // The active generation trims with no demand at all; the other generation's
  // holds are not freed, so both creates can still complete.
  assert.deepEqual(await bare.trim({ min: 0, max: 0 }, "active-spec"), [])
  assert.equal(await scoped.record({ ...pendingHold!, sandboxId: "late-arrival" }), true)
  assert.equal(await scoped.publish(recorded, 30_000), true)
  assert.equal(await scoped.count(2, "new-spec"), 1)
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sandbox_warm_cleanup WHERE pool = $1", [pool])).rows[0].count, 0)

  // In the shared slot space, an unexpired unrecorded hold of another spec
  // survives the active generation's trim until the hold itself lapses.
  await db.query(`INSERT INTO sandbox_warm_slots (pool, slot, owner, replica, compatibility, expires_at)
    VALUES ($1, 1, 'held', 'replica', 'stale-spec', clock_timestamp() + interval '1 minute')`, [pool])
  assert.deepEqual(await bare.trim({ min: 0, max: 0 }, "active-spec"), [])
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sandbox_warm_slots WHERE pool = $1 AND owner = 'held'", [pool])).rows[0].count, 1)
  await db.query("UPDATE sandbox_warm_slots SET expires_at = '-infinity' WHERE pool = $1 AND owner = 'held'", [pool])
  assert.deepEqual(await bare.trim({ min: 0, max: 0 }, "active-spec"), [])
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sandbox_warm_slots WHERE pool = $1 AND owner = 'held'", [pool])).rows[0].count, 0)
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sandbox_warm_cleanup WHERE pool = $1", [pool])).rows[0].count, 0)
})

it("reproduces the rollout miss: an unexpired previous-generation slot blocks a shared slot space, and generation scoping isolates it", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const size = 2
  const old = store.warmSlots(pool)
  for (const name of ["old-1", "old-2"]) {
    const entry = { ...(await old.reserve(size, 60_000, "old-image"))!, sandboxId: name }
    assert.equal(await old.record(entry), true)
    assert.equal(await old.publish(entry, 30_000), true)
  }
  assert.equal(await old.count(size, "old-image"), 2)

  // In the shared slot space, a deployment that changes the image under the
  // same pool key cannot warm at all: reserve() sees every slot number held by
  // an unexpired row regardless of compatibility, while take()/count() demand
  // compatibility - so the new generation reads an empty pool and goes cold.
  const next = store.warmSlots(pool)
  assert.equal(await next.reserve(size, 60_000, "new-image"), undefined)
  assert.equal(await next.count(size, "new-image"), 0)
  assert.equal(await next.take(size, "new-image"), undefined)

  // A generation-scoped slot space gives the new deployment its own slot
  // numbers, so it prewarms its full reserve while the old rows stay ready.
  const scoped = next.forGeneration("new-image")
  for (const name of ["new-1", "new-2"]) {
    const entry = { ...(await scoped.reserve(size, 60_000, "new-image"))!, sandboxId: name }
    assert.equal(await scoped.record(entry), true)
    assert.equal(await scoped.publish(entry, 30_000), true)
  }
  assert.equal(await scoped.count(size, "new-image"), 2)
  assert.equal(await old.count(size, "old-image"), 2, "the previous generation's ready reserve is untouched")
  assert.equal((await old.take(size, "old-image"))?.sandboxId, "old-1")
})

it("drains and acknowledges cleanup queued by a release that used generation partitions", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  const partition = `${pool}/warm/gen-previous`
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [partition])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1", [`${pool}/warm/gen-next`])
    await store.close()
  })
  await store.init()
  const entry = { owner: randomUUID(), slot: 1, sandboxId: "legacy-retirement" }
  await db.query(`
    INSERT INTO sandbox_warm_cleanup (pool, owner, slot, sandbox_id, expires_at)
    VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 minute')`,
  [partition, entry.owner, entry.slot, entry.sandboxId])
  const slots = store.warmSlots(pool).forGeneration("gen-next")
  assert.deepEqual(await slots.trim({ min: 1, max: 1 }, "gen-next"), [entry])
  assert.deepEqual(await slots.trim({ min: 1, max: 1 }, "gen-next"), [])
  await slots.free(entry)
  assert.equal((await db.query("SELECT 1 FROM sandbox_warm_cleanup WHERE pool = $1", [partition])).rowCount, 0)
})

it("prewarms the next generation's minimum while the previous fills every slot, then reclaims quiescent generations", { skip: !databaseUrl }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl, max: 4 })
  const store = new PostgresStore(db)
  const pool = randomUUID()
  t.after(async () => {
    await db.query("DELETE FROM sandbox_warm_slots WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_generations WHERE pool = $1 OR pool LIKE $2", [pool, `${pool}/warm/%`])
    await db.query("DELETE FROM sandbox_warm_cleanup WHERE pool = $1", [pool])
    await db.query("DELETE FROM sandbox_warm_demand WHERE pool = $1", [pool])
    await store.close()
  })
  await store.init()
  const bounds = { min: 2, max: 2 }
  const serving = store.warmSlots(pool).forGeneration("gen-previous")
  const next = store.warmSlots(pool).forGeneration("gen-next")

  // The previous generation heartbeats and fills every slot up to the cap.
  assert.deepEqual(await serving.trim(bounds, "gen-previous"), [])
  const previous = []
  for (const name of ["serving-1", "serving-2"]) {
    const entry = { ...(await serving.reserve(bounds.max, 60_000, "gen-previous"))!, sandboxId: name }
    assert.equal(await serving.record(entry), true)
    assert.equal(await serving.publish(entry, 30_000), true)
    previous.push(entry)
  }
  assert.equal(await serving.reserve(bounds.max, 60_000, "gen-previous"), undefined)
  assert.equal(await serving.count(bounds.max, "gen-previous"), 2)

  // The same slot numbers are free in the next generation's partition, so its
  // whole minimum prewarms without claiming or evicting the previous leases.
  const upcoming = []
  for (const name of ["warming-1", "warming-2"]) {
    const reserved = await next.reserve(bounds.max, 60_000, "gen-next")
    upcoming.push({ ...reserved!, sandboxId: name })
  }
  assert.deepEqual(upcoming.map(entry => entry.slot).sort(), previous.map(entry => entry.slot).sort())
  assert.equal(await next.record(upcoming[0]), true)

  // Counting and taking are per generation: a preparing slot is not ready and
  // the previous generation's ready slots never count for the next one.
  assert.equal(await next.count(bounds.max, "gen-next"), 0)
  assert.equal(await next.take(bounds.max, "gen-next"), undefined)
  assert.equal(await next.take(bounds.max, "gen-previous"), undefined)
  assert.equal(await next.publish(upcoming[0], 30_000), true)
  assert.equal(await next.record(upcoming[1]), true)
  assert.equal(await next.publish(upcoming[1], 30_000), true)
  assert.equal(await next.count(bounds.max, "gen-next"), 2)

  // Demand is shared through the base pool so a new generation refills to the
  // current burst level immediately.
  await serving.recordAllocation(2)
  assert.equal(await next.target({ min: 1, max: 3 }), 2)

  // Retiring and trimming in the next generation leave the live previous
  // generation alone, and the previous generation keeps serving claims.
  assert.deepEqual(await next.retire(false), [])
  assert.deepEqual(await next.trim(bounds, "gen-next"), [])
  assert.equal(await serving.count(bounds.max, "gen-previous"), 2)
  assert.deepEqual(await serving.take(bounds.max, "gen-previous"), previous[0])

  // Once the previous generation stops heartbeating, its leftover sandboxes
  // are reclaimed through the cleanup queue; a legacy pre-partition row with
  // no live registration follows suit while the next generation is untouched.
  await db.query(`INSERT INTO sandbox_warm_slots (pool, slot, owner, replica, compatibility, sandbox_id, expires_at)
    VALUES ($1, 1, 'legacy', 'replica', 'legacy-compat', 'legacy-idle', clock_timestamp() + interval '1 minute')`, [pool])
  await db.query("UPDATE sandbox_warm_generations SET last_seen_at = '-infinity' WHERE pool = $1", [`${pool}/warm/gen-previous`])
  const reclaimed = await next.trim(bounds, "gen-next")
  assert.deepEqual(reclaimed.map(entry => entry.sandboxId).sort(), ["legacy-idle", "serving-2"])
  assert.equal(await next.count(bounds.max, "gen-next"), 2, "the next generation's reserve survives the reclaim")
  for (const entry of reclaimed) await next.free(entry)
  assert.deepEqual(await next.trim(bounds, "gen-next"), [])
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sandbox_warm_slots WHERE pool = $1 OR pool = $2",
    [pool, `${pool}/warm/gen-previous`])).rows[0].count, 0)
})

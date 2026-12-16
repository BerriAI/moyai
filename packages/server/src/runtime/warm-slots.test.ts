import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { PostgresStore } from "../db/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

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
  assert.equal(await a.take(1), undefined)
  assert.equal(await a.reserve(1, 5000), undefined)
  await b.free(next)
  assert.ok(await a.reserve(1, 5000))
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

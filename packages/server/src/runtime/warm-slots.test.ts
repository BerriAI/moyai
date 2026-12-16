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

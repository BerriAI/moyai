import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { PostgresStore } from "./store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// Deadlock regressions: the schema bootstrap must never hold locks on two tables at
// once. A transaction that locks a table the bootstrap reaches late (bots, or rows of
// checkpoint_archives) and then reads one it altered early (sessions) would otherwise
// form a lock cycle, and Postgres aborts one side with 40P01.
async function isolatedDatabase(t: TestContext) {
  const database = `moyai_bootstrap_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  await admin.query(`CREATE DATABASE "${database}"`)
  const isolatedUrl = new URL(databaseUrl!)
  isolatedUrl.pathname = `/${database}`
  const connectionString = isolatedUrl.toString()
  const pool = new pg.Pool({ connectionString })
  const store = new PostgresStore(pool)
  t.after(async () => {
    try {
      await store.close()
    } finally {
      try {
        await admin.query(`DROP DATABASE "${database}"`)
      } finally {
        await admin.end()
      }
    }
  })
  await store.init()
  return { pool, connectionString }
}

it("bootstraps without deadlocking a task admission that holds the bot lock", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  await pool.query("INSERT INTO bots (id, name, owner_id) VALUES ('bot-deadlock', 'b', 'owner')")

  const client = await pool.connect()
  const rival = new PostgresStore(connectionString)
  try {
    // withTaskLock admission: lock the bot, then read sessions by task key.
    await client.query("BEGIN")
    await client.query("SELECT id FROM bots WHERE id = 'bot-deadlock' FOR UPDATE")
    const bootstrapping = rival.init()
    await delay(500)
    const found = await client.query("SELECT id FROM sessions WHERE task_key = 'missing'")
    assert.equal(found.rows.length, 0)
    await client.query("COMMIT")
    await bootstrapping
  } finally {
    client.release(true)
    await rival.close()
  }
})

it("bootstraps without deadlocking a checkpoint sweep that holds archive row locks", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  await pool.query(`INSERT INTO checkpoint_archives (key, generation, bytes, chunks, created_at)
    VALUES ('sweep-deadlock', 'gen', 1, 0, clock_timestamp() - interval '2 days')`)

  const client = await pool.connect()
  const rival = new PostgresStore(connectionString)
  try {
    // PostgresCheckpointStore.sweepBatches: row-lock candidates, then delete them
    // while re-checking references against sessions.
    await client.query("BEGIN")
    await client.query(`SELECT key FROM checkpoint_archives c
      WHERE c.created_at < clock_timestamp() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = c.key)
      ORDER BY c.created_at LIMIT 50 FOR UPDATE SKIP LOCKED`)
    const bootstrapping = rival.init()
    await delay(500)
    const deleted = await client.query(`DELETE FROM checkpoint_archives a
      WHERE a.key = 'sweep-deadlock'
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = a.key)
      RETURNING a.key`)
    assert.equal(deleted.rows.length, 1)
    await client.query("COMMIT")
    await bootstrapping
  } finally {
    client.release(true)
    await rival.close()
  }
})

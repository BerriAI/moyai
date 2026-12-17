import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { PostgresStore } from "./store.js"

const databaseUrl = process.env.COMMIT_TEST_DATABASE_URL

// Deadlock regressions: the schema bootstrap must never hold locks on two tables at
// once. Task admission and checkpoint sweeping take locks in a different order
// from bootstrap; one bootstrap transaction can therefore form a lock cycle.
async function isolatedDatabase(t: TestContext) {
  const database = `commit_bootstrap_${randomUUID().replaceAll("-", "")}`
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

async function waitForBootstrapLock(pool: pg.Pool, client: pg.PoolClient, relation: string) {
  const { rows: [{ pid }] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  const deadline = Date.now() + 5_000
  do {
    const { rows } = await pool.query(`
      SELECT 1 FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid
      WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
        AND l.relation = $2::regclass AND NOT l.granted
        AND $1 = ANY(pg_blocking_pids(a.pid))
    `, [pid, relation])
    if (rows.length) return
    await delay(20)
  } while (Date.now() < deadline)
  assert.fail(`Schema bootstrap did not wait for the test transaction's lock on ${relation}`)
}

async function assertNoBootstrapDeadlocks(pool: pg.Pool) {
  // Flush the bootstrap connection's stats so a successful retry cannot hide a deadlock.
  await pool.query("SELECT pg_stat_force_next_flush()")
  const { rows: [{ deadlocks }] } = await pool.query<{ deadlocks: number }>(`
    SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()
  `)
  assert.equal(deadlocks, 0, "PostgreSQL detected a deadlock (40P01) during schema bootstrap")
}

it("bootstraps without deadlocking a task admission that holds the bot lock", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  await pool.query("INSERT INTO bots (id, name, owner_id) VALUES ('bot-deadlock', 'b', 'owner')")

  const client = await pool.connect()
  const rivalPool = new pg.Pool({ connectionString, max: 1 })
  const rival = new PostgresStore(rivalPool)
  try {
    // withTaskLock admission: lock the bot, then read sessions by task key.
    await client.query("BEGIN")
    await client.query("SELECT id FROM bots WHERE id = 'bot-deadlock' FOR UPDATE")
    const bootstrapping = rival.init()
    await waitForBootstrapLock(pool, client, "bots")
    const found = await client.query("SELECT id FROM sessions WHERE task_key = 'missing'")
    assert.equal(found.rows.length, 0)
    await client.query("COMMIT")
    await bootstrapping
    await assertNoBootstrapDeadlocks(rivalPool)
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
  const rivalPool = new pg.Pool({ connectionString, max: 1 })
  const rival = new PostgresStore(rivalPool)
  try {
    // PostgresCheckpointStore.sweepBatches: row-lock candidates, then delete them
    // while re-checking references against sessions.
    await client.query("BEGIN")
    await client.query(`SELECT key FROM checkpoint_archives c
      WHERE c.created_at < clock_timestamp() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = c.key)
      ORDER BY c.created_at LIMIT 50 FOR UPDATE SKIP LOCKED`)
    const bootstrapping = rival.init()
    await waitForBootstrapLock(pool, client, "sessions")
    const deleted = await client.query(`DELETE FROM checkpoint_archives a
      WHERE a.key = 'sweep-deadlock'
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = a.key)
      RETURNING a.key`)
    assert.equal(deleted.rows.length, 1)
    await client.query("COMMIT")
    await bootstrapping
    await assertNoBootstrapDeadlocks(rivalPool)
  } finally {
    client.release(true)
    await rival.close()
  }
})

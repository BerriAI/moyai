import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { PostgresStore } from "./store.js"
import { outcomeStore } from "../plugins/outcomes/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// Deadlock regressions: the schema bootstrap must never hold locks on two tables at
// once. Task admission and checkpoint sweeping take locks in a different order
// from bootstrap; one bootstrap transaction can therefore form a lock cycle.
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

it("finds one session's approvals without reading every session's", { skip: !databaseUrl }, async t => {
  const { pool } = await isolatedDatabase(t)
  await pool.query(`INSERT INTO approvals (id, session_id, run_id, tool_name, summary)
    SELECT 'approval-' || n, 'sess-' || (n % 500), 'run', 'Bash', 'Run a command' FROM generate_series(1, 5000) n`)
  await pool.query("ANALYZE approvals")
  const { rows } = await pool.query<{ "QUERY PLAN": string }>("EXPLAIN SELECT * FROM approvals WHERE session_id = 'sess-7'")
  const plan = rows.map(row => row["QUERY PLAN"]).join("\n")
  assert.match(plan, /approvals_session/)
  assert.doesNotMatch(plan, /Seq Scan/)
})

it("drops the legacy session feedback table when upgrading", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  assert.equal((await pool.query("SELECT to_regclass('session_feedback') AS legacy")).rows[0].legacy, null)
  await pool.query("CREATE TABLE session_feedback (id TEXT PRIMARY KEY)")
  await pool.query("INSERT INTO session_feedback VALUES ('old-report')")
  const upgraded = new PostgresStore(connectionString)
  t.after(() => upgraded.close())
  await upgraded.init()
  assert.equal((await pool.query("SELECT to_regclass('session_feedback') AS legacy")).rows[0].legacy, null)
})

it("drops retired tools from outcome check-ins, keeps their owner's edits, and lets an outcome have no schedule", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  const dashboards = "Keep one to three simple dashboards current with upsert_dashboard so a person can see how it's going at a glance."
  const feed = "Post to your feed with post_feed when there's something worth saying: what you did, what you're seeing, what's blocking you, or what you learned. Keep posts short and specific."
  const prompt = ["You own this outcome.", dashboards, "Mind the owner's own note.", feed].join("\n")
  await pool.query("INSERT INTO automations (id, name, owner_id, trigger_type, prompt) VALUES ('checkin', 'Outcome', 'owner', 'cron', $1), ('other', 'Mine', 'owner', 'cron', $1), ('edited', 'Outcome', 'owner', 'cron', $2)", [prompt, `You own this outcome.\n${feed}`])
  await pool.query("INSERT INTO outcomes (id, owner_id, bot_id, statement, automation_id, cron_expression) VALUES ('o1', 'owner', 'bot', 'Grow', 'checkin', '0 9 * * *'), ('o3', 'owner', 'bot-3', 'Ship', 'edited', '0 9 * * *')")
  const upgraded = new PostgresStore(connectionString)
  try {
    await upgraded.init()
    const prompts = Object.fromEntries((await pool.query("SELECT id, prompt FROM automations")).rows.map(row => [row.id, row.prompt]))
    assert.equal(prompts.checkin, "You own this outcome.\nMind the owner's own note.")
    assert.equal(prompts.edited, "You own this outcome.")
    assert.equal(prompts.other, prompt, "only an outcome's own check-in changes")
    await pool.query("INSERT INTO outcomes (id, owner_id, bot_id, statement) VALUES ('o2', 'owner', 'bot', 'Answer')")
    assert.equal((await outcomeStore(upgraded).getOutcome("o2"))?.cronExpression, null)
  } finally {
    await upgraded.close()
  }
})

it("backfills only attributable unfinished legacy turns and preserves existing initiators", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  const scenarios = [
    { id: "web", status: "queued", payload: { userId: "actor" }, userId: null, source: "system" },
    { id: "slack", status: "running", payload: { userId: "actor", source: { kind: "slack", senderId: "U1", linkId: "link" } }, userId: null, source: "system" },
    { id: "teammate", status: "queued", payload: { userId: "actor", source: { kind: "slack", senderId: "U2", ownerId: "U1", linkId: "link" } }, userId: null, source: "system" },
    { id: "pr-review", status: "queued", payload: { userId: "actor", text: "Review the pull request." }, userId: null, source: "system" },
    { id: "automatic", status: "queued", payload: { userId: "actor", background: true }, userId: null, source: "system" },
    { id: "completed", status: "completed", payload: { userId: "actor" }, userId: null, source: "system" },
    { id: "unlinked", status: "queued", payload: { source: { kind: "slack", senderId: "U2" } }, userId: null, source: "slack" },
    { id: "existing", status: "queued", payload: { userId: "actor" }, userId: "existing-user", source: "web" },
  ]
  await pool.query(`INSERT INTO sessions (id, user_id, title, harness_id, model_id, blueprint_id, status)
    VALUES ('legacy', 'owner', 'Legacy', 'codex', 'example', 'portable-default', 'idle')`)
  for (const [index, row] of scenarios.entries()) {
    await pool.query(`INSERT INTO runs (id, session_id, operation_key, status, prompt, harness_id, model_id, writer_epoch,
        initiator_user_id, initiator_source)
      VALUES ($1, 'legacy', $1, $2, 'Example', 'codex', 'example', 0, $3, $4)`, [row.id, row.status, row.userId, row.source])
    await pool.query(`INSERT INTO session_commands (id, session_id, run_id, kind, user_id)
      VALUES ($1, 'legacy', $1, 'turn', 'actor')`, [row.id])
    await pool.query(`INSERT INTO session_events (id, session_id, run_id, seq, kind, payload)
      VALUES ($1, 'legacy', $1, $2, 'user_message', $3)`, [row.id, index + 1, row.payload])
  }
  const upgraded = new PostgresStore(connectionString)
  t.after(() => upgraded.close())
  for (let pass = 0; pass < 2; pass++) {
    await upgraded.init()
    const { rows } = await pool.query(`SELECT id, initiator_user_id AS "userId", initiator_source AS source FROM runs ORDER BY id`)
    assert.deepEqual(rows, scenarios.map(row => ({
      id: row.id,
      userId: row.id === "slack" ? "actor" : row.userId,
      source: row.id === "slack" ? "slack" : row.source,
    })).sort((a, b) => a.id.localeCompare(b.id)))
  }
})

it("turns Dot chats and the sessions they started into incognito chats once", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  const add = (id: string, parent: string | null = null) => pool.query(
    "INSERT INTO sessions (id, title, user_id, harness_id, blueprint_id, model_id, parent_session_id) VALUES ($1, 'Chat', 'alex', 'claude-code', 'portable-default', 'example', $2)", [id, parent])
  await add("sess-dot-1")
  await add("sess-child", "sess-dot-1")
  await add("sess-grandchild", "sess-child")
  await add("sess-switched")
  await pool.query("UPDATE sessions SET linked_from_session_id = 'sess-grandchild' WHERE id = 'sess-switched'")
  await add("sess-other")
  const upgrade = async () => {
    const upgraded = new PostgresStore(new pg.Pool({ connectionString }))
    await upgraded.init()
    await upgraded.close()
    const { rows } = await pool.query("SELECT id, incognito, pinned FROM sessions ORDER BY id")
    return rows.map(row => [row.id, row.incognito, row.pinned])
  }
  assert.deepEqual(await upgrade(), [
    ["sess-child", true, false], ["sess-dot-1", true, true], ["sess-grandchild", true, false], ["sess-other", false, false],
    ["sess-switched", true, false],
  ])
  // A later start leaves an unpinned chat unpinned.
  await pool.query("UPDATE sessions SET pinned = FALSE")
  assert.deepEqual((await upgrade()).filter(row => row[2]), [])
})

it("clears the retired memory setting without deleting other app settings", { skip: !databaseUrl }, async t => {
  const { pool, connectionString } = await isolatedDatabase(t)
  const gatewayOptions = { requestTagsEnabled: true }
  await pool.query("INSERT INTO app_settings (key, value) VALUES ($1, $2), ($3, $4)",
    ["hindsight_memory", { entries: [] }, "gateway_options", gatewayOptions])

  const upgraded = new PostgresStore(connectionString)
  try {
    for (let pass = 0; pass < 2; pass++) {
      await upgraded.init()
      assert.equal(await upgraded.getSetting("hindsight_memory"), null)
      assert.deepEqual((await upgraded.getSetting("gateway_options"))?.value, gatewayOptions)
    }
  } finally {
    await upgraded.close()
  }
})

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

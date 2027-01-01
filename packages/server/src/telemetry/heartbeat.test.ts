import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "node:test"
import pg from "pg"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { collectHeartbeat, DeploymentActivity, GatewayUsage, HEARTBEAT_EVENT, HeartbeatPayload, PageUsage, readPageUsage, readTelemetryEnabled, recordPageView, recordGatewayUse, sendHeartbeat, USAGE_KEYS, writeTelemetryEnabled } from "./index.js"

const DAY = 86_400_000

// A database of its own. The heartbeat counts every turn in the deployment, and other test files add turns to the
// shared database while this one runs, so a count is only exact where nothing else writes.
async function ownDatabase(url: string) {
  const name = `moyai_heartbeat_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: url, max: 1 })
  await admin.query(`CREATE DATABASE "${name}"`).catch(async error => {
    await admin.end()
    throw error
  })
  const own = new URL(url)
  // A socket address keeps its directory in the path and names the database in the query.
  if (own.protocol === "socket:") own.searchParams.set("db", name)
  else own.pathname = `/${name}`
  const pool = new pg.Pool({ connectionString: own.toString(), max: 2 })
  const drop = async () => {
    try {
      // A pool reports itself ended before its sockets have closed, and a forced drop would end those as errors.
      for (let attempt = 0; attempt < 100; attempt++) {
        const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 LIMIT 1", [name])
        if (!open.rowCount) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  }
  return { pool, drop }
}

function recorder() {
  const sent: Array<{ url: string; body: Record<string, any> }> = []
  const fetch = (async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === "down.test") return new Response("", { status: 403 })
    sent.push({ url, body: JSON.parse(String(init.body)) })
    return new Response("{}", { status: 200 })
  }) as unknown as typeof globalThis.fetch
  return { sent, fetch }
}

describe("telemetry setting", () => {
  it("is on until an admin turns it off", async () => {
    const store = new MemoryStore()
    assert.equal(await readTelemetryEnabled(store), true)
    await writeTelemetryEnabled(store, false)
    assert.equal(await readTelemetryEnabled(store), false)
  })
})

describe("usage heartbeat", () => {
  it("builds the PostHog capture body from the payload classes", () => {
    const payload = new HeartbeatPayload("dep", "2.0.0", new GatewayUsage(3, false, true), new DeploymentActivity(2, 1, 5, 0, 0, 0, ["codex", "claude"]),
      new PageUsage(new Map([["board", { views: 4, visitors: 2 }]])))
    const event = payload.toCaptureEvent("phc_test", new Date("2026-12-21T00:00:00Z"))
    assert.equal(event.event, HEARTBEAT_EVENT)
    assert.equal(event.distinct_id, "dep")
    assert.deepEqual(event.properties.harnesses, ["claude", "codex"])
    assert.equal(event.properties.uses_ai_gateway, true)
    assert.equal(event.properties.uses_mcp_gateway, false)
    assert.equal(event.properties.uses_skills_gateway, true)
    assert.equal(event.properties.page_views_board, 4)
    assert.equal(event.properties.page_visitors_board, 2)
    assert.equal(event.properties.page_views_knowledge, 0, "unused pages are reported as 0")
    assert.equal(event.properties.$process_person_profile, false)
  })

  it("records gateway use at most once per interval and never throws", async () => {
    const store = new MemoryStore()
    const t0 = Date.parse("2026-12-21T00:00:00Z")
    recordGatewayUse(store, "mcp", t0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await store.getSetting(USAGE_KEYS.mcp))?.value.at, new Date(t0).toISOString())
    recordGatewayUse(store, "mcp", t0 + 60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await store.getSetting(USAGE_KEYS.mcp))?.value.at, new Date(t0).toISOString(), "throttled")
    assert.equal(await store.getSetting(USAGE_KEYS.skills), null, "products are tracked separately")
    const failing = { withDirectoryLock: async () => { throw new Error("db down") } }
    assert.doesNotThrow(() => recordGatewayUse(failing, "skills", t0))
  })

  it("never replaces a newer use saved by another replica", async () => {
    const store = new MemoryStore()
    const newer = "2026-12-21T12:05:00.000Z"
    await store.putSetting(USAGE_KEYS.mcp, { at: newer })
    recordGatewayUse(store, "mcp", Date.parse("2026-12-21T12:00:00Z"))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await store.getSetting(USAGE_KEYS.mcp))?.value.at, newer)
  })

  it("writes the latest throttled use when the interval ends, so the daily window sees it", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const store = new MemoryStore()
    const t0 = Date.parse("2026-12-21T11:55:00Z")
    recordGatewayUse(store, "mcp", t0)
    recordGatewayUse(store, "mcp", t0 + 5 * 60_000)
    recordGatewayUse(store, "mcp", t0 + 10 * 60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await store.getSetting(USAGE_KEYS.mcp))?.value.at, new Date(t0).toISOString())
    t.mock.timers.tick(15 * 60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await store.getSetting(USAGE_KEYS.mcp))?.value.at, new Date(t0 + 10 * 60_000).toISOString())
  })

  it("counts gateway turns and reads MCP and skills use recorded by the relay", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const { pool, drop } = await ownDatabase(database)
    const store = new PostgresStore(pool)
    const session = `hb-${Date.now()}`
    try {
      await store.init()
      await pool.query(
        `INSERT INTO runs (id, session_id, operation_key, status, prompt, harness_id, model_id, writer_epoch, initiator_user_id)
         VALUES ($1, $3, 'a', 'done', 'p', 'claude', 'm', 1, 'u1'), ($2, $3, 'b', 'done', 'p', 'codex', 'm', 1, 'u2')`,
        [`${session}-1`, `${session}-2`, session],
      )
      const since = new Date(Date.now() - DAY)
      await store.putSetting(USAGE_KEYS.mcp, { at: new Date(since.getTime() - 1000).toISOString() })
      await store.putSetting(USAGE_KEYS.skills, null)
      let result = await collectHeartbeat(pool as never, "dep", "2.0.0", since)
      assert.equal(result.gateways.turns, 2)
      assert.ok(result.activity.harnesses.includes("claude") && result.activity.harnesses.includes("codex"))
      assert.equal(result.gateways.usesMcpGateway, false, "use before the window does not count")
      assert.equal(result.gateways.usesSkillsGateway, false, "never used")

      await pool.query(
        `INSERT INTO runs (id, session_id, operation_key, status, prompt, harness_id, model_id, writer_epoch, initiator_user_id)
         VALUES ($1, $2, 'c', 'queued', 'p', 'claude', 'm', 1, 'u3')`,
        [`${session}-3`, session],
      )
      const turns = result.gateways.turns
      result = await collectHeartbeat(pool as never, "dep", "2.0.0", since)
      assert.equal(result.gateways.turns, turns + 1, "a turn counts in the window it was submitted, even if still queued")

      await store.putSetting(USAGE_KEYS.mcp, { at: new Date().toISOString() })
      await store.putSetting(USAGE_KEYS.skills, { at: new Date().toISOString() })
      result = await collectHeartbeat(pool as never, "dep", "2.0.0", since)
      assert.equal(result.gateways.usesMcpGateway, true)
      assert.equal(result.gateways.usesSkillsGateway, true)
    } finally {
      await store.close()
      await drop()
    }
  })

  it("sends the last full day of page totals, then drops older days", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    try {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      const { sent, fetch } = recorder()
      let now = new Date("2001-01-01T12:00:00Z")
      const options = { version: "2.0.0", apiKey: "phc_test", endpoint: "https://example.test", fetch, now: () => now }
      await sendHeartbeat(pool, options)
      const db = pool as never
      await recordPageView(db, "skills", true, new Date("2001-01-01T23:59:00Z"))
      await Promise.all([true, false, true].map(first => recordPageView(db, "board", first, new Date("2001-01-02T00:01:00Z"))))
      await recordPageView(db, "board", true, new Date("2001-01-03T00:01:00Z"))
      now = new Date("2001-01-03T12:00:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      const { properties } = sent[0].body
      assert.equal(properties.page_views_board, 3)
      assert.equal(properties.page_visitors_board, 2)
      assert.equal(properties.page_views_skills, 0, "an earlier day does not count")
      assert.equal((await readPageUsage(db, new Date("2001-01-01T12:00:00Z"))).properties().page_views_skills, 0, "pruned")
      assert.equal((await readPageUsage(db, now)).properties().page_views_board, 1, "today is kept for the next event")
    } finally {
      await pool.query("DELETE FROM page_usage WHERE day < '2002-01-01'")
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })

  it("releases the day when the send fails, so the next check retries", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    try {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      const { sent, fetch } = recorder()
      const start = Date.parse("2026-12-01T12:00:00Z")
      let now = start
      const down = { version: "2.0.0", apiKey: "phc_test", endpoint: "https://down.test", fetch, now: () => new Date(now) }
      await sendHeartbeat(pool, down)
      now = start + DAY
      await assert.rejects(sendHeartbeat(pool, down), /not accepted/)
      const up = { ...down, endpoint: "https://example.test" }
      assert.ok(await sendHeartbeat(pool, up), "retried after the failed send")
      assert.equal(sent.length, 1)
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })

  it("waits a day, sends once per day, and honors the admin toggle", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    try {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      const { sent, fetch } = recorder()
      const start = Date.parse("2026-12-01T12:00:00Z")
      let now = start
      const options = { version: "2.0.0", apiKey: "phc_test", endpoint: "https://example.test", fetch, now: () => new Date(now) }

      assert.equal(await sendHeartbeat(pool, options), undefined, "first start only records the install time")
      now = start + DAY - 1
      assert.equal(await sendHeartbeat(pool, options), undefined, "nothing is sent in the first 24 hours")
      assert.equal(sent.length, 0)

      now = start + DAY
      const properties = await sendHeartbeat(pool, options)
      assert.ok(properties)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].url, "https://example.test/i/v0/e/")
      assert.equal(sent[0].body.event, HEARTBEAT_EVENT)
      assert.equal(sent[0].body.distinct_id, properties.deploymentId)
      assert.equal(sent[0].body.properties.$process_person_profile, false)
      assert.equal(typeof sent[0].body.properties.uses_mcp_gateway, "boolean")

      now = start + DAY + 3_600_000
      assert.equal(await sendHeartbeat(pool, options), undefined, "one event per UTC day")

      await writeTelemetryEnabled(store, false)
      now = start + 3 * DAY
      assert.equal(await sendHeartbeat(pool, options), undefined, "admin turned it off")
      assert.equal(sent.length, 1)

      await writeTelemetryEnabled(store, true)
      await sendHeartbeat(pool, options)
      assert.equal(sent.length, 2)
      assert.equal(sent[1].body.distinct_id, properties.deploymentId, "deployment id is stable")
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })
})

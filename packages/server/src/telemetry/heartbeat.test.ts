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
      // Postgres stamps started_at with its own clock, so leave room for skew with this process.
      const until = new Date(Date.now() + DAY)
      await store.putSetting(USAGE_KEYS.mcp, { at: new Date(since.getTime() - 1000).toISOString() })
      await store.putSetting(USAGE_KEYS.skills, null)
      let result = await collectHeartbeat(pool as never, "dep", "2.0.0", since, until)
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
      result = await collectHeartbeat(pool as never, "dep", "2.0.0", since, until)
      assert.equal(result.gateways.turns, turns + 1, "a turn counts in the window it was submitted, even if still queued")

      await store.putSetting(USAGE_KEYS.mcp, { at: new Date().toISOString() })
      await store.putSetting(USAGE_KEYS.skills, { at: new Date().toISOString() })
      result = await collectHeartbeat(pool as never, "dep", "2.0.0", since, until)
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
      // The next event starts where this one ended, so it picks up exactly that day.
      now = new Date("2001-01-04T12:00:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent[1].body.properties.page_views_board, 1)
      assert.equal(sent[1].body.properties.page_visitors_board, 1)
    } finally {
      await pool.query("DELETE FROM page_usage WHERE day < '2002-01-01'")
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })

  it("resends the same event until the endpoint accepts it", async t => {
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
      const pendingUuid = (await pool.query("SELECT value->'pending'->'event'->>'uuid' AS uuid FROM app_settings WHERE key = 'telemetry.heartbeat'")).rows[0].uuid
      assert.ok(pendingUuid)
      const up = { ...down, endpoint: "https://example.test" }
      // The endpoint stays down for three days; the stored event is delivered as-is.
      now = start + 4 * DAY
      assert.ok(await sendHeartbeat(pool, up), "retried after the failed send")
      assert.equal(sent.length, 1)
      assert.equal(sent[0].body.uuid, pendingUuid, "same event, so PostHog keeps one copy")
      assert.equal(sent[0].body.properties.window_hours, 24)
      // The next window starts where the delayed one ended, so nothing in between is lost.
      now = start + 4 * DAY + 3_600_000
      assert.ok(await sendHeartbeat(pool, up))
      assert.equal(sent[1].body.properties.window_hours, 73)
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })

  it("covers back-to-back windows, so each turn is reported exactly once", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    const session = `hb-window-${Date.now()}`
    const at = (iso: string) => Date.parse(iso)
    try {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await pool.query(
        `INSERT INTO runs (id, session_id, operation_key, status, prompt, harness_id, model_id, writer_epoch, started_at)
         SELECT $1 || '-' || n, $1, 'op-' || n, 'done', 'p', 'claude', 'm', 1, ts
         FROM unnest($2::timestamptz[]) WITH ORDINALITY AS t(ts, n)`,
        [session, ["2025-06-02T11:00:00Z", "2025-06-02T13:00:00Z", "2025-06-03T00:10:00Z", "2025-06-03T01:00:00Z"]],
      )
      const { sent, fetch } = recorder()
      let now = at("2025-06-01T12:00:00Z")
      const options = { version: "2.0.0", apiKey: "phc_test", endpoint: "https://example.test", fetch, now: () => new Date(now) }
      await sendHeartbeat(pool, options)
      await store.putSetting(USAGE_KEYS.mcp, { at: "2025-06-02T11:55:00.000Z" })
      now = at("2025-06-02T12:00:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      // Another replica's delayed write lands an older use that the first window already covered.
      await store.putSetting(USAGE_KEYS.mcp, { at: "2025-06-02T11:49:00.000Z" })
      // The next UTC day's check lands only 12.5 hours later.
      now = at("2025-06-03T00:30:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent.length, 2)
      assert.equal(sent[0].body.properties.turns, 1, "11:00 falls in the first window")
      assert.equal(sent[0].body.properties.window_hours, 24, "the first send covers the last 24 hours")
      assert.equal(sent[1].body.properties.turns, 2, "13:00 and 00:10 fall in the second window; 01:00 is after it")
      assert.equal(sent[1].body.properties.window_hours, 12.5)
      assert.equal(sent[0].body.properties.uses_mcp_gateway, true, "a use just before the send counts")
      assert.equal(sent[1].body.properties.uses_mcp_gateway, false, "and is not reported again")
      // A throttled skills use from 00:15 is written only after that window was claimed.
      await store.putSetting(USAGE_KEYS.skills, { at: "2025-06-03T00:15:00.000Z" })

      // A send interrupted by shutdown is resent as-is, even on the next UTC day, and
      // that day's window is only collected once it is delivered.
      const aborted = new AbortController()
      const abortingFetch = (async () => { aborted.abort(); throw new Error("aborted") }) as unknown as typeof globalThis.fetch
      now = at("2025-06-04T00:30:00Z")
      await assert.rejects(sendHeartbeat(pool, { ...options, fetch: abortingFetch, signal: aborted.signal }))
      now = at("2025-06-05T00:30:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent.length, 3)
      assert.equal(sent[2].body.properties.turns, 1, "01:00 on 06-03 is still reported")
      assert.equal(sent[2].body.properties.window_hours, 24)
      assert.equal(sent[2].body.properties.uses_skills_gateway, true, "a use written late is reported in the next event")
      now = at("2025-06-05T01:30:00Z")
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent.length, 4)
      assert.equal(sent[3].body.properties.turns, 0)
      assert.equal(sent[3].body.properties.window_hours, 25, "starts where the resent window ended")
    } finally {
      await pool.query("DELETE FROM runs WHERE session_id = $1", [session])
      await pool.query("DELETE FROM app_settings WHERE key = ANY($1)", [["telemetry", "telemetry.heartbeat", USAGE_KEYS.mcp, USAGE_KEYS.skills]])
      await store.close()
    }
  })

  it("continues from the last legacy send, so an upgrade neither recounts nor skips turns", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    try {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.putSetting("telemetry.heartbeat", { deploymentId: "legacy", firstSeenAt: "2025-07-01T00:00:00Z", lastSentDay: "2025-07-02" })
      // The old code counted the 24 hours before it claimed the day, when it wrote this row.
      await pool.query("UPDATE app_settings SET updated_at = '2025-07-02T12:00:00Z' WHERE key = 'telemetry.heartbeat'")
      // The legacy send already reported this use and didn't clear it.
      await store.putSetting(USAGE_KEYS.skills, { at: "2025-07-02T11:55:00.000Z" })
      const { sent, fetch } = recorder()
      const options = { version: "2.0.0", apiKey: "phc_test", endpoint: "https://example.test", fetch, now: () => new Date("2025-07-03T12:00:00Z") }
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent[0].body.properties.window_hours, 23.8, "from the legacy send at 07-02 12:00 to 07-03 11:50")
      assert.equal(sent[0].body.properties.uses_skills_gateway, false, "a use before the first window is not reported again")

      // A legacy send long before the upgrade is continued from too, so the gap isn't skipped.
      await pool.query("DELETE FROM app_settings WHERE key = 'telemetry.heartbeat'")
      await store.putSetting("telemetry.heartbeat", { deploymentId: "legacy", firstSeenAt: "2025-07-01T00:00:00Z", lastSentDay: "2025-06-28" })
      await pool.query("UPDATE app_settings SET updated_at = '2025-06-28T12:00:00Z' WHERE key = 'telemetry.heartbeat'")
      assert.ok(await sendHeartbeat(pool, options))
      assert.equal(sent[1].body.properties.window_hours, 119.8, "from 06-28 12:00 to 07-03 11:50")
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key = ANY($1)", [[USAGE_KEYS.mcp, USAGE_KEYS.skills]])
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
      const event = await sendHeartbeat(pool, options)
      assert.ok(event)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].url, "https://example.test/i/v0/e/")
      assert.equal(sent[0].body.event, HEARTBEAT_EVENT)
      assert.equal(sent[0].body.distinct_id, event.distinct_id)
      assert.equal(sent[0].body.properties.$process_person_profile, false)
      assert.equal(typeof sent[0].body.properties.uses_mcp_gateway, "boolean")

      now = start + DAY + 3_600_000
      assert.equal(await sendHeartbeat(pool, options), undefined, "one event per UTC day")

      await writeTelemetryEnabled(store, false)
      now = start + 3 * DAY
      assert.equal(await sendHeartbeat(pool, options), undefined, "admin turned it off")
      assert.equal(sent.length, 1)

      await writeTelemetryEnabled(store, true)
      now = start + 3 * DAY + 3_600_000
      await sendHeartbeat(pool, options)
      assert.equal(sent.length, 2)
      assert.equal(sent[1].body.properties.window_hours, 49, "nothing was sent while off; the next event picks up where the last one ended")
      assert.equal(sent[1].body.distinct_id, event.distinct_id, "deployment id is stable")
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })
})

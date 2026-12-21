import assert from "node:assert/strict"
import { describe, it } from "node:test"
import pg from "pg"
import { MemoryStore, PostgresStore } from "./db/store.js"
import { collectHeartbeat, HEARTBEAT_EVENT, readTelemetryEnabled, sendHeartbeat, writeTelemetryEnabled } from "./usage-heartbeat.js"

const DAY = 86_400_000

function recorder() {
  const sent: Array<{ url: string; body: Record<string, any> }> = []
  const fetch = (async (url: string, init: RequestInit) => {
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
  it("stays idle without a PostHog project key", async () => {
    const pool = { connect: async () => { throw new Error("should not connect") } }
    assert.equal(await sendHeartbeat(pool, { version: "1", apiKey: "" }), undefined)
  })

  it("counts gateway turns, distinct MCP calls and skill loads from Postgres", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = new pg.Pool({ connectionString: database, max: 2 })
    const store = new PostgresStore(pool)
    await store.init()
    const session = `hb-${Date.now()}`
    try {
      await pool.query(
        `INSERT INTO runs (id, session_id, operation_key, status, prompt, harness_id, model_id, writer_epoch, initiator_user_id)
         VALUES ($1, $3, 'a', 'done', 'p', 'claude', 'm', 1, 'u1'), ($2, $3, 'b', 'done', 'p', 'codex', 'm', 1, 'u2')`,
        [`${session}-1`, `${session}-2`, session],
      )
      const events: Array<[string, string]> = [
        ["c1", "mcp__litellm__linear-ListIssues"], ["c1", "mcp__litellm__linear-ListIssues"], // streamed update of one call
        ["c2", "litellm/granola-search"], ["c3", "mcp__skills__load_skill"], ["c4", "Bash"], ["c5", "mcp__slack__send_message"],
      ]
      for (const [seq, [callId, name]] of events.entries()) {
        await pool.query(
          `INSERT INTO session_events (id, session_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, 'tool_call', $5)`,
          [`${session}-e${seq}`, session, `${session}-1`, seq, JSON.stringify({ callId, name })],
        )
      }
      const result = await collectHeartbeat(pool as never, "dep", "2.0.0", new Date(Date.now() - DAY))
      assert.ok(result.ai_gateway_requests >= 2)
      assert.ok(result.harnesses.includes("claude") && result.harnesses.includes("codex"))
      const scoped = await pool.query(
        `SELECT count(*) AS n FROM session_events WHERE session_id <> $1 AND kind = 'tool_call'`, [session])
      if (Number(scoped.rows[0].n) === 0) {
        assert.equal(result.mcp_tool_calls, 2)
        assert.equal(result.skill_loads, 1)
      }
      assert.equal(result.uses_mcp_gateway, true)
      assert.equal(result.uses_skills_gateway, true)
    } finally {
      await pool.query("DELETE FROM session_events WHERE session_id = $1", [session])
      await pool.query("DELETE FROM runs WHERE session_id = $1", [session])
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
      assert.equal(sent[0].body.distinct_id, properties.deployment_id)
      assert.equal(sent[0].body.properties.$process_person_profile, false)
      assert.equal(typeof properties.uses_mcp_gateway, "boolean")

      now = start + DAY + 3_600_000
      assert.equal(await sendHeartbeat(pool, options), undefined, "one event per UTC day")

      await writeTelemetryEnabled(store, false)
      now = start + 3 * DAY
      assert.equal(await sendHeartbeat(pool, options), undefined, "admin turned it off")
      assert.equal(sent.length, 1)

      await writeTelemetryEnabled(store, true)
      await sendHeartbeat(pool, options)
      assert.equal(sent.length, 2)
      assert.equal(sent[1].body.distinct_id, properties.deployment_id, "deployment id is stable")
    } finally {
      await pool.query("DELETE FROM app_settings WHERE key IN ('telemetry', 'telemetry.heartbeat')")
      await store.close()
    }
  })
})

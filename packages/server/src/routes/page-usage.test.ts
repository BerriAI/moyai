import assert from "node:assert/strict"
import { test } from "node:test"
import Fastify from "fastify"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { writeTelemetryEnabled } from "../telemetry/index.js"
import { registerPageUsageRoutes } from "./page-usage.js"

test("counts known pages for signed-in users without storing who they are, and stops when telemetry is off", async t => {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "local", MOYAI_TEMPORAL_ENABLED: "false" })
  const store = new MemoryStore()
  const writes: unknown[][] = []
  const app = Fastify()
  t.after(() => app.close())
  registerPageUsageRoutes(app, config, store, { query: async (_sql: string, values: unknown[]) => { writes.push(values) } } as never)
  const token = signSessionToken({ id: "alice", email: "alice@example.test", name: "Alice", role: "member", teamId: null }, config.sessionSecret)
  const view = async (payload: object, signedIn = true) => (await app.inject({
    method: "POST", url: "/api/usage/page", payload, headers: signedIn ? { authorization: `Bearer ${token}` } : {},
  })).statusCode

  assert.equal(await view({ page: "board", firstToday: true }, false), 401)
  assert.equal(await view({ page: "board", firstToday: true }), 204)
  assert.deepEqual(writes.map(values => values.slice(1)), [["board", 1]])
  assert.match(String(writes[0][0]), /^\d{4}-\d\d-\d\d$/)
  assert.notEqual(await view({ page: "/sessions/private-id", firstToday: true }), 204)
  assert.notEqual(await view({ page: "board", firstToday: true, user: "alice" }), 204)

  await writeTelemetryEnabled(store, false)
  assert.equal(await view({ page: "board", firstToday: false }), 204)
  assert.equal(writes.length, 1)
})

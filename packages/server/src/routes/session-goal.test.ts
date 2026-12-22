import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

async function goalFixture() {
  const store = new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const session = await orchestrator.createSession({ userId: "user-dev", title: "Goal session" })
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
    prompt: "!goal keep main green", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  return { app, orchestrator, store, session, run, close }
}

it("refuses to delete a session with a live goal unless forced", async t => {
  const { app, orchestrator, store, session, run, close } = await goalFixture()
  t.after(async () => { await store.deleteSession(session.id).catch(() => {}); await close() })
  await orchestrator.goals.create(session, run, { objective: "Keep main green", criteria: ["CI green"] })
  const remove = (query = "") => app.inject({ method: "DELETE", url: `/api/sessions/${session.id}${query}` })
  const guarded = await remove()
  assert.equal(guarded.statusCode, 409)
  assert.match(guarded.json().error, /active goal/)
  assert.ok(await store.getSession(session.id), "the guarded session survives")
  // The guard covers every live state, not just active.
  await orchestrator.goals.pause(session)
  assert.equal((await remove()).statusCode, 409)
  assert.equal((await remove("?force=true")).statusCode, 200)
  assert.equal(await store.getSession(session.id), null)
})

it("deletes a session normally once its goal is closed, and controls the goal over PATCH", async t => {
  const { app, orchestrator, store, session, run, close } = await goalFixture()
  t.after(async () => { await store.deleteSession(session.id).catch(() => {}); await close() })
  const control = (op: string) => app.inject({ method: "PATCH", url: `/api/sessions/${session.id}/goal`, payload: { op } })
  assert.equal((await control("pause")).statusCode, 404, "no goal yet")
  await orchestrator.goals.create(session, run, { objective: "Keep main green", criteria: ["CI green"] })
  const paused = await control("pause")
  assert.equal(paused.statusCode, 200)
  assert.equal(paused.json().goal.state, "paused")
  assert.equal((await control("pause")).statusCode, 409, "already paused")
  assert.equal((await control("resume")).json().goal.state, "active")
  // The web card renders per-criterion verification state.
  assert.deepEqual((await control("cancel")).json().goal, null, "a cancelled goal disappears from the session surface")
  assert.equal((await app.inject({ method: "DELETE", url: `/api/sessions/${session.id}` })).statusCode, 200)
})

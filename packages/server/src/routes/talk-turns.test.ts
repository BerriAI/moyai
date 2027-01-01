import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
const talk = [
  { id: "item-1", role: "assistant", text: "Hello there." },
  { id: "item-2", role: "user", text: "What can you do for me today?" },
  { id: "item-3", role: "assistant", text: "I pass your requests to the agent." },
]

it("opens a session with what was said on Home, so a call that asked for no work can still be read back", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const created = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { talk } })
  assert.equal(created.statusCode, 201)
  const { session } = created.json()
  // Named for the first thing the person said, as a typed session is named for its prompt.
  assert.equal(session.title, "What can you do for me today?")
  const events = await server.store.listEvents(session.id)
  assert.deepEqual(events.map(event => [event.kind, event.runId, event.payload]), talk.map(turn => ["talk_turn", null, turn]))
  // Nothing was asked of the agent, so nothing runs.
  assert.deepEqual(await server.store.listRuns(session.id), [])

  // Turns said later in the same call follow, and the session's own events route returns all of them after a reload.
  const more = await server.app.inject({ method: "POST", url: `/api/sessions/${session.id}/talk/turns`,
    payload: { turns: [{ id: "item-4", role: "user", text: "Thanks." }] } })
  assert.equal(more.statusCode, 201)
  const detail = (await server.app.inject(`/api/sessions/${session.id}`)).json()
  assert.deepEqual(detail.events.filter((event: { kind: string }) => event.kind === "talk_turn")
    .map((event: { payload: { id: string } }) => event.payload.id), ["item-1", "item-2", "item-3", "item-4"])
})

it("keeps a bot's chat and a backlog card free of spoken turns, and refuses turns it cannot read", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const backlog = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { talk, boardStage: "backlog", prompt: "Later" } })
  assert.equal(backlog.statusCode, 201)
  assert.deepEqual((await server.store.listEvents(backlog.json().session.id)).filter(event => event.kind === "talk_turn"), [])
  const bad = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { talk: [{ id: "item-1", role: "system", text: "Hello" }] } })
  assert.notEqual(bad.statusCode, 201)
})

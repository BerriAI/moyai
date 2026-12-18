import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { gateway } from "../runtime/credential-gateway.fixture.js"
import { credentialAccess } from "../runtime/delegation-access.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { registerCredentialRoutes } from "./credentials.js"

async function fixture(t: TestContext) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test" })
  const { store, orchestrator, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const litellm = gateway(undefined, store)
  const turns: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const app = Fastify()
  registerCredentialRoutes(app, config, store, { startTurn: async (turn: (typeof turns)[number]) => { turns.push(turn) } } as unknown as SessionOrchestrator, litellm.credentials)
  const session = await orchestrator.createSession({ userId: "user-dev", title: "Orders" })
  await store.updateSession(session.id, { sandboxId: "box-1" })
  const run = await store.createRun({
    id: "run-1", sessionId: session.id, operationKey: "op-1", status: "running", prompt: "read the models", harnessId: "claude-code",
    modelId: "example", sandboxId: "box-1", writerEpoch: session.writerEpoch, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  })
  const ask = (token = credentialAccess(config, run.id).token) => app.inject({ method: "POST", url: `/api/internal/credentials/${run.id}`,
    headers: { authorization: `Bearer ${token}` }, payload: { target: "models", reason: "list the models" } })
  return { app, store, orchestrator, litellm, turns, session, run, ask, path: `/api/sessions/${session.id}/credentials` }
}

test("only the owner reads a session's credentials, and the agent asks with its run's token while that run is active", async t => {
  const { app, store, orchestrator, session, run, ask, path } = await fixture(t)
  const foreign = await orchestrator.createSession({ userId: "sam", title: "Private" })
  assert.equal((await app.inject({ url: `/api/sessions/${foreign.id}/credentials` })).statusCode, 404)
  assert.equal((await ask("wrong")).statusCode, 401)
  assert.deepEqual((await ask()).json(), { status: "pending" })
  const waiting = (await app.inject({ url: `${path}?pending=true` })).json()
  assert.deepEqual([waiting.request.target, waiting.request.run, waiting.attachedCount], ["models", run.id, 0])
  await store.updateSession(session.id, { sandboxId: "box-2" })
  assert.equal((await ask()).statusCode, 403)
  await store.updateSession(session.id, { sandboxId: "box-1" })
  assert.equal((await ask()).statusCode, 200)
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await ask()).statusCode, 403)
  assert.equal((await app.inject({ url: `/api/sessions/${session.id}/credentials` })).json().request.id, waiting.request.id)
})

test("the owner's answer is stored in LiteLLM for this session and continues the agent once its turn has closed", async t => {
  const { app, store, litellm, turns, session, run, ask, path } = await fixture(t)
  await ask()
  const { request } = (await app.inject({ url: `${path}?pending=true` })).json()
  const answer = { name: "Mine", value: "entered-by-the-owner", target: "models", request: request.id }
  assert.equal((await app.inject({ method: "POST", url: path, payload: { ...answer, value: "two\nlines" } })).statusCode, 400)
  const attached = await app.inject({ method: "POST", url: path, payload: answer })
  assert.deepEqual([attached.statusCode, attached.json()], [200, { ok: true }])
  assert.deepEqual([...litellm.rows.values()].map(row => [row.target, row.session]), [["models", session.id]])
  assert.deepEqual(litellm.grants.get("box-1")?.length, 1)
  await sleep(1200)
  assert.equal(turns.length, 0)
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  await sleep(1200)
  assert.deepEqual(turns.map(turn => [turn.sessionId, turn.operationKey, turn.interactive, turn.follows]),
    [[session.id, `credential-${request.id}`, true, run.id]])
  const view = (await app.inject({ url: path })).json()
  assert.deepEqual([view.attached.length, view.request, view.team, JSON.stringify(view).includes("entered-by-the-owner")], [1, undefined, null, false])
})

test("only someone LiteLLM lets save for the organization shares a credential with everyone in it", async t => {
  const { app, litellm, path } = await fixture(t)
  const everyone = { name: "Shared", value: "entered-by-the-owner", target: "models", temporary: false, shared: "organization" }
  assert.equal((await app.inject({ method: "POST", url: path, payload: everyone })).statusCode, 403)
  assert.equal((await app.inject({ url: path })).json().organization, false)
  litellm.organizations.push("north")
  assert.equal((await app.inject({ method: "POST", url: path, payload: everyone })).statusCode, 200)
  assert.deepEqual([...litellm.rows.values()].map(row => [row.organization_id, row.team_id, row.session]), [["north", null, undefined]])
  const view = (await app.inject({ url: path })).json()
  assert.deepEqual([view.organization, view.items.map((item: { shared: string | null }) => item.shared)], [true, ["organization"]])
  assert.equal((await app.inject({ method: "POST", url: path, payload: { ...everyone, shared: "team" } })).statusCode, 200)
  assert.deepEqual([...litellm.rows.values()].map(row => row.organization_id), ["north", null])
})

test("an answer does not continue a turn that failed", async t => {
  const { app, store, turns, run, ask, path } = await fixture(t)
  await ask()
  const { request } = (await app.inject({ url: `${path}?pending=true` })).json()
  assert.equal((await app.inject({ method: "POST", url: path, payload: { name: "Mine", value: "entered-by-the-owner", target: "models", request: request.id } })).statusCode, 200)
  await store.updateRun(run.id, { status: "failed", finishedAt: new Date().toISOString() })
  await sleep(1200)
  assert.equal(turns.length, 0)
})

test("a question from an earlier turn can no longer be answered", async t => {
  const { app, store, litellm, turns, run, ask, path } = await fixture(t)
  await ask()
  const { request } = (await app.inject({ url: `${path}?pending=true` })).json()
  await store.createRun({ ...run, id: "run-2", operationKey: "op-2", startedAt: new Date(Date.now() + 1000).toISOString() })
  const late = await app.inject({ method: "POST", url: path, payload: { name: "Mine", value: "entered-by-the-owner", target: "models", request: request.id } })
  assert.deepEqual([late.statusCode, litellm.rows.size, turns.length], [409, 0, 0])
})

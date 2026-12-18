import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { RunnerTurnRequest } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { ScopedCredentials } from "../gateway/credentials.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { gateway, session, targets } from "./credential-gateway.fixture.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"

const ask = (target: string, resource?: string) => ({ target, resource, reason: "read it" })

test("a single saved credential attaches itself and the sandbox gets only its approved request", async () => {
  const { credentials, grants, synced, save } = gateway()
  const saved = await save("orders")
  assert.equal(await credentials.request(session, "run-1", ask("orders", "42")), "ready")
  assert.deepEqual(grants.get("box-1"), [{ id: saved, resource: "42" }])
  assert.deepEqual(synced.at(-1), { sandbox: "box-1", resolver: "https://gateway.example.com",
    rules: [{ id: saved, host: "staging.example.com", method: "GET", path: "/orders/42" }] })
})

test("two saved matches wait for the owner, and the owner's choice answers the question", async () => {
  const { credentials, grants, save } = gateway()
  await save("models")
  const chosen = await save("models")
  assert.equal(await credentials.request(session, "run-1", ask("models")), "pending")
  assert.deepEqual(grants.get("box-1"), undefined)
  const question = (await credentials.read(session.id)).request!
  await assert.rejects(credentials.attach(session, { id: chosen, request: randomUUID() }), { statusCode: 409 })
  assert.deepEqual((await credentials.attach(session, { id: chosen, request: question.id })).answered, question)
  assert.deepEqual(grants.get("box-1"), [{ id: chosen }])
  assert.equal(await credentials.request(session, "run-1", ask("models")), "ready")
})

test("a removed credential is not reused by itself, and a skipped question is not asked twice in one turn", async () => {
  const { credentials, grants, save } = gateway()
  const saved = await save("models")
  assert.equal(await credentials.request(session, "run-1", ask("models")), "ready")
  await credentials.detach(session, saved)
  assert.deepEqual(grants.get("box-1"), [])
  assert.equal(await credentials.request(session, "run-1", ask("models")), "pending")
  await credentials.skip(session, (await credentials.read(session.id)).request!.id)
  assert.equal(await credentials.request(session, "run-1", ask("models")), "skipped")
  assert.equal(await credentials.request(session, "run-2", ask("models")), "pending")
})

test("a session-only value is deleted when it is replaced and when the session is deleted", async () => {
  const { credentials, rows } = gateway()
  const once = { name: "Mine", target: "models", value: "value", temporary: true }
  await credentials.attach(session, once)
  assert.deepEqual([...rows.values()].map(row => row.session), ["session-1"])
  const [first] = rows.keys()
  await credentials.attach(session, once)
  assert.equal(rows.has(first), false)
  assert.equal(rows.size, 1)
  await credentials.clear(session)
  assert.equal(rows.size, 0)
  assert.deepEqual(await credentials.read(session.id), { attached: [], declined: [] })
})

test("a failed sandbox update changes nothing, so the owner can try again and no new value is left behind", async () => {
  const { credentials, rows, grants, outage } = gateway()
  const once = { name: "Mine", target: "models", value: "value", temporary: true }
  outage.sandbox = true
  await assert.rejects(credentials.attach(session, once), /sandbox unavailable/)
  assert.deepEqual([rows.size, await credentials.read(session.id)], [0, { attached: [], declined: [] }])
  outage.sandbox = false
  await credentials.attach(session, once)
  outage.sandbox = true
  await assert.rejects(credentials.detach(session), /sandbox unavailable/)
  assert.deepEqual([(await credentials.read(session.id)).attached.length, rows.size], [1, 1])
  outage.sandbox = false
  await credentials.detach(session)
  assert.deepEqual([rows.size, grants.get("box-1"), (await credentials.read(session.id)).attached], [0, [], []])
})

test("a turn that is not the owner's own empties the sandbox until the owner's next turn", async () => {
  const { credentials, synced, outage, save } = gateway()
  const paths = () => synced.at(-1)?.rules.map(rule => rule.path)
  outage.sandbox = true
  await assert.rejects(credentials.attach(session, { id: await save("models") }), /sandbox unavailable/)
  assert.deepEqual([paths(), (await credentials.read(session.id)).attached], [["/v1/models"], []])
  outage.sandbox = false
  await credentials.withhold(session)
  assert.deepEqual(paths(), [])
  await credentials.begin(session, "run-1")
  await credentials.request(session, "run-1", ask("models"))
  await credentials.withhold(session)
  assert.deepEqual(paths(), [])
  const emptied = synced.length
  await credentials.attach(session, { name: "Orders", target: "orders", value: "value", temporary: false, resource: "42" })
  assert.equal(synced.length, emptied)
  outage.sandbox = true
  await assert.rejects(credentials.begin(session, "run-2"), /sandbox unavailable/)
  assert.deepEqual(paths(), ["/v1/models", "/orders/42"])
  outage.sandbox = false
  await credentials.withhold(session)
  assert.deepEqual(paths(), [])
  await credentials.begin(session, "run-3")
  assert.deepEqual(paths(), ["/v1/models", "/orders/42"])
  const idle = gateway()
  await idle.credentials.withhold(session)
  assert.deepEqual([idle.synced.map(item => item.rules), idle.grants.size], [[[]], 0])
})

test("changes made in the same step all reach the sandbox and LiteLLM, whichever of them is saved first", async () => {
  const { credentials, grants, synced, save } = gateway()
  const models = await save("models")
  await save("orders")
  assert.deepEqual(await Promise.all([credentials.request(session, "run-1", ask("models")), credentials.request(session, "run-1", ask("orders", "42"))]), ["ready", "ready"])
  assert.deepEqual(synced.at(-1)?.rules.map(rule => rule.path).sort(), ["/orders/42", "/v1/models"])
  await Promise.all([credentials.detach(session), credentials.detach(session, models)])
  assert.deepEqual([grants.get("box-1"), synced.at(-1)?.rules], [[], []])
})

test("a change reaches the sandbox the session has now, whatever the caller read before it was bound", async () => {
  const { credentials, grants, synced, store, save } = gateway()
  const saved = await save("models")
  const unbound = { ...session, sandboxId: null }
  await store.updateSession(session.id, unbound)
  await credentials.attach(unbound, { id: saved })
  assert.equal(synced.length, 0)
  await store.updateSession(session.id, { sandboxId: "box-1" })
  assert.equal(await credentials.request(unbound, "run-1", ask("models")), "ready")
  assert.deepEqual(synced.at(-1)?.rules.map(rule => rule.id), [saved])
  await credentials.detach(unbound, saved)
  assert.deepEqual([grants.get("box-1"), synced.at(-1)?.rules], [[], []])
})

async function orchestrated(t: TestContext) {
  const litellm = gateway()
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID(),
    MOYAI_CREDENTIAL_EGRESS: "registry.npmjs.org" })
  const sandboxes = Object.assign(createSandboxProvider(config), litellm.sandboxes)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({ endpoint: "https://runner.example.test", sandboxId: "box-1", fromWarmPool: false, profile: "portable" as const }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/activity")) return Response.json({ canRelease: false })
    if (String(url).endsWith("/checkpoint") || String(url).endsWith("/reset")) return Response.json({ ok: true })
    turns.push(JSON.parse(String(init?.body)) as RunnerTurnRequest)
    return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
  })
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config, undefined, undefined, litellm.request))
  const { id } = await sessions.createSession({ userId: "alex", harnessId: "codex" })
  const turn = async (input: { interactive?: boolean; follows?: string }) => {
    const { run } = await sessions.startTurn({ sessionId: id, userId: "alex", prompt: "continue", ...input })
    for (let i = 0; i < 400 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    return run
  }
  return { litellm, store, sessions, id, turns, turn }
}

test("only the owner's own turn is offered credentials, and any other turn starts with the sandbox emptied", async t => {
  const { litellm, store, sessions, id, turns, turn } = await orchestrated(t)
  const offered = async (interactive: boolean) => {
    await turn({ interactive })
    return [turns.at(-1)?.credentialAccess?.services.map(service => service.id), litellm.synced.at(-1)?.rules.length]
  }
  assert.deepEqual(await offered(true), [["orders", "models"], undefined])
  await sessions.credentials!.attach((await store.getSession(id))!, { id: await litellm.save("models") })
  assert.deepEqual(await offered(false), [undefined, 0])
  assert.deepEqual(await offered(true), [["orders", "models"], 1])
})

test("a turn that follows another is queued only while that one is still the session's latest", async t => {
  const { store, id, turn } = await orchestrated(t)
  const first = await turn({})
  const second = await turn({ follows: first.id })
  await assert.rejects(turn({ follows: first.id }), { statusCode: 409 })
  assert.deepEqual((await store.listRuns(id)).map(run => run.id), [second.id, first.id])
})

test("a turn start drops what LiteLLM no longer offers and the question an earlier turn asked", async () => {
  const { credentials, rows, grants, save } = gateway()
  const saved = await save("models")
  await credentials.request(session, "run-1", ask("models"))
  await credentials.request(session, "run-1", ask("orders", "42"))
  rows.delete(saved)
  assert.deepEqual(await credentials.begin(session, "run-2"), targets)
  assert.deepEqual(await credentials.read(session.id), { attached: [], declined: [] })
  assert.deepEqual(grants.get("box-1"), [])
  assert.equal(await gateway(null).credentials.begin(session, "run-2"), undefined)
})

test("a turn start keeps a credential the owner attached while it was reading LiteLLM", async t => {
  const { credentials, client, save } = gateway()
  await credentials.attach(session, { id: await save("models") })
  const list = client.list.bind(client)
  t.mock.method(client, "list", async (user: string, within?: string) => {
    const listing = await list(user, within)
    await credentials.attach(session, { name: "Orders", target: "orders", value: "value", temporary: false, resource: "42" })
    return listing
  }, { times: 1 })
  await credentials.begin(session, "run-2")
  assert.deepEqual((await credentials.read(session.id)).attached.map(item => item.target), ["models", "orders"])
})

test("an answer still in flight when a newer turn asks again is refused, and the newer question stays", async t => {
  const { credentials, client, rows } = gateway()
  await credentials.request(session, "run-1", ask("orders", "42"))
  const old = (await credentials.read(session.id)).request!
  const list = client.list.bind(client)
  t.mock.method(client, "list", async (user: string, within?: string) => {
    const listing = await list(user, within)
    await credentials.begin(session, "run-2")
    await credentials.request(session, "run-2", ask("orders", "43"))
    return listing
  }, { times: 1 })
  const answer = { name: "Orders", target: "orders", value: "value", temporary: true, request: old.id }
  await assert.rejects(credentials.attach(session, answer), { statusCode: 409 })
  const { attached, request } = await credentials.read(session.id)
  assert.deepEqual([attached, request?.run, request?.resource, rows.size], [[], "run-2", "43", 0])
})

test("an answer refused after LiteLLM heard of it leaves LiteLLM with what the newer turn uses", async t => {
  const { credentials, client, grants, save } = gateway()
  const [chosen, , model] = [await save("orders"), await save("orders"), await save("models")]
  await credentials.request(session, "run-1", ask("orders", "42"))
  const old = (await credentials.read(session.id)).request!
  const grant = client.grant.bind(client)
  t.mock.method(client, "grant", async (...sent: Parameters<typeof grant>) => {
    await credentials.begin(session, "run-2")
    await credentials.request(session, "run-2", ask("models"))
    return grant(...sent)
  }, { times: 1 })
  await assert.rejects(credentials.attach(session, { id: chosen, request: old.id }), { statusCode: 409 })
  assert.deepEqual(grants.get("box-1"), [{ id: model }])
})

test("a route with {id} needs a resource, other routes refuse one, and an unregistered service is refused", async () => {
  const { credentials } = gateway()
  await assert.rejects(credentials.request(session, "run-1", ask("orders")), { statusCode: 400 })
  await assert.rejects(credentials.request(session, "run-1", ask("models", "42")), { statusCode: 400 })
  await assert.rejects(credentials.request(session, "run-1", ask("payments")), { statusCode: 403 })
})

test("an account without its own gateway sign-in is told to use single sign-on", async () => {
  const shared = new ScopedCredentials(async () => { throw new AccountError("Sign in with single sign-on to test token exchange.", 403) })
  await assert.rejects(shared.list("alex"), { statusCode: 403, message: "Sign in with single sign-on to use credentials." })
  const denied = new ScopedCredentials(async () => Response.json({ detail: "Sign in with a LiteLLM account to use credentials." }, { status: 403 }))
  await assert.rejects(denied.list("alex"), { statusCode: 403 })
})

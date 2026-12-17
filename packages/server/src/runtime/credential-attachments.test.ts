import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import type { Session } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { ScopedCredentials } from "../gateway/credentials.js"
import { gateway, targets } from "./credential-gateway.fixture.js"

const session = { id: "session-1", userId: "alex", teamId: "red", sandboxId: "box-1", status: "idle" } as Session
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
  const { credentials, grants, synced, save } = gateway()
  await save("models")
  await credentials.request(session, "run-1", ask("models"))
  await credentials.withhold(session)
  assert.deepEqual([grants.get("box-1"), synced.at(-1)?.rules], [[], []])
  const updates = synced.length
  await credentials.attach(session, { name: "Orders", target: "orders", value: "value", temporary: false, resource: "42" })
  await credentials.withhold(session)
  assert.equal(synced.length, updates)
  await credentials.begin(session, "run-3")
  assert.deepEqual(synced.at(-1)?.rules.map(rule => rule.path), ["/v1/models", "/orders/42"])
  const idle = gateway()
  await idle.credentials.withhold(session)
  assert.deepEqual([idle.synced, idle.grants.size], [[], 0])
})

test("two requests in the same step both end up in the sandbox", async () => {
  const { credentials, synced, save } = gateway()
  await save("models")
  await save("orders")
  assert.deepEqual(await Promise.all([credentials.request(session, "run-1", ask("models")), credentials.request(session, "run-1", ask("orders", "42"))]), ["ready", "ready"])
  assert.deepEqual(synced.at(-1)?.rules.map(rule => rule.path).sort(), ["/orders/42", "/v1/models"])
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

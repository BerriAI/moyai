import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { attachCredential, resolveCredential, SessionCredentials, type Attachment } from "./credential-attachments.js"

const token: Attachment = { id: "personal", use: "shell", target: "API_TOKEN", temporary: false }
const shared = { ...token, id: "team" }
const temporary = { ...token, id: "temporary", temporary: true }
const connector: Attachment = { ...token, id: "connector", use: "tool" }

function sessions() {
  return new SessionCredentials(new MemoryStore(), {
    url: "http://localhost", signingKey: "a".repeat(32), installation: "test",
  }, "test session secret")
}

test("only a unique saved credential for the exact use and target resolves automatically", async () => {
  await sessions().change("session", "owner", async state => {
    const unrelated = [temporary, connector, { ...token, id: "other", target: "OTHER_TOKEN" }]
    assert.equal(resolveCredential(state, token, unrelated), undefined)
    assert.equal(resolveCredential(state, token, [...unrelated, shared]), shared)
    assert.equal(resolveCredential(state, token, [token, shared]), undefined)
    assert.equal(resolveCredential(state, connector, [token, connector]), connector)
  })
})

test("an authorized attachment wins and a stale one loses its grants before fallback", async () => {
  await sessions().change("session", "owner", async state => {
    attachCredential(state, temporary)
    state.grants.push({ id: "grant", credential: temporary.id, run: "run", expires: Date.now() + 1000 })
    assert.deepEqual(resolveCredential(state, token, [shared, token, temporary]), temporary)
    assert.equal(resolveCredential(state, token, [shared]), shared)
    assert.deepEqual(state.attached, [])
    assert.deepEqual(state.grants, [])
    assert.deepEqual(state.removing, [temporary.id])
  })
})

test("removing a saved credential blocks automatic reuse for that destination in this session only", async () => {
  const credentials = sessions()
  await credentials.change("session", "owner", async state => attachCredential(state, token))
  await credentials.revoke("session", "owner", { remove: token.id })
  await credentials.change("session", "owner", async state => {
    assert.equal(resolveCredential(state, token, [token]), undefined)
    assert.equal(resolveCredential(state, token, [shared]), undefined)
    assert.equal(resolveCredential(state, connector, [connector]), connector)
    attachCredential(state, token)
    assert.deepEqual(resolveCredential(state, token, [token, shared]), token)
  })
  await credentials.change("next", "owner", async state => {
    assert.equal(resolveCredential(state, token, [token]), token)
  })
})

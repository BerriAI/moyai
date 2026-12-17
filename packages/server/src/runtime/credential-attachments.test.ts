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
    publicKey: "test", connection: async () => ({ gatewayId: "local", url: "http://localhost", signingKey: "a".repeat(32), installation: "test" }),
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

test("an authorized attachment wins and losing access blocks silent account changes", async () => {
  await sessions().change("session", "owner", async state => {
    attachCredential(state, temporary)
    state.grants.push({ resolver: "https://gateway.example.com", binding: "grant", credential: temporary.id, run: "run", sandbox: "s", epoch: 1, version: 1,
      host: "staging.example.org", path: "/orders", method: "GET" })
    assert.equal(resolveCredential(state, token, [shared, token, temporary])?.id, temporary.id)
    assert.equal(resolveCredential(state, token, [shared]), undefined)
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
    assert.equal(resolveCredential(state, token, [token, shared])?.id, token.id)
  })
  await credentials.change("next", "owner", async state => {
    assert.equal(resolveCredential(state, token, [token]), token)
  })
})

test("a confirmed alias reuses only its source and requires confirmation after rotation", async () => {
  const saved = { ...token, env: "STRIPE_API_KEY", version: 1, policy: "original" }
  const requested = { ...saved, env: "STRIPE_SECRET_KEY" }
  await sessions().change("session", "owner", async state => {
    assert.equal(resolveCredential(state, requested, [saved]), undefined)
    attachCredential(state, { ...requested, alias: true })
    assert.equal(resolveCredential(state, requested, [saved, shared])?.id, saved.id)
    assert.equal(resolveCredential(state, requested, [{ ...saved, version: 2 }]), undefined)
    assert.equal(resolveCredential(state, requested, [requested]), undefined)
    assert.deepEqual(state.attached, [])
  })
})

test("a changed target policy cannot inherit an attachment or pending continuation", async () => {
  await sessions().change("session", "owner", async state => {
    attachCredential(state, { ...token, policy: "read" })
    state.resume = { id: "prompt", run: "run", credential: token.id, version: 1, deadline: Date.now() + 60000 }
    assert.equal(resolveCredential(state, token, [{ ...token, policy: "write" }]), undefined)
    assert.equal(state.resume, undefined)
    assert.equal(resolveCredential(state, token, [shared]), undefined)
  })
})

test("a gateway outage preserves the removal for retry and blocks access immediately", async () => {
  const credentials = sessions()
  await credentials.change("session", "owner", async state => attachCredential(state, temporary))
  await assert.rejects(credentials.revoke("session", "owner", { remove: temporary.id }), { statusCode: 503 })
  const state = await credentials.read("session")
  assert.deepEqual(state?.attached, [])
  assert.deepEqual(state?.removing, [temporary.id])
  assert.deepEqual(state?.detached, [{ use: "shell", target: temporary.target }])
})


test("replacing an attachment with an alias for the same saved ID revokes the old binding", async () => {
  await sessions().change("session", "owner", async state => {
    attachCredential(state, { ...token, env: "API_KEY" })
    state.grants.push({ resolver: "https://gateway.example.com", binding: "old", credential: token.id, run: "run", sandbox: "s", epoch: 1, version: 1,
      host: "staging.example.org", path: "/orders", method: "GET" })
    attachCredential(state, { ...token, env: "OTHER_KEY", alias: true })
    assert.equal(state.attached.length, 1)
    assert.equal(state.attached[0].env, "OTHER_KEY")
    assert.deepEqual(state.grants, [])
    assert.equal(state.cleanupSandbox, "s")
    assert.deepEqual(state.cleanupHosts, ["staging.example.org"])
    assert.deepEqual(state.removing, [])
  })
})

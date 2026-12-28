import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { ItemFieldType, ItemState } from "@1password/sdk"
import { RunSchema, SessionSchema } from "@moyai/shared"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { SecretBox } from "../workspace/messages.js"
import { OnePasswordSecrets } from "./onepassword.js"

const vaults = Array.from({ length: 5 }, (_, i) => ({ id: `v${i}`, title: `Vault ${i}` }))
const lookup = { vault: "Vault 4", item: "Example", field: "API key" }

async function fixture() {
  const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
  const store = new MemoryStore()
  const now = new Date().toISOString()
  const user = await store.createUser({
    id: "member", name: "Member", role: "member", email: "member@example.test", disabled: false,
    grantIds: [], teamId: null, createdAt: now, lastSignInAt: null, sessionEpoch: 0, passwordHash: null,
  })
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "owner", title: "Shared thread", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, id: "run", sessionId: session.id, operationKey: "turn", initiatorUserId: user.id,
    initiatorSource: "slack", startedAt: now, prompt: "work",
  }))
  const field = { id: "key", title: "API key", value: randomUUID() as string, fieldType: ItemFieldType.Concealed }
  const reader = {
    vaults: { list: async () => vaults },
    items: {
      list: async () => [
        { id: "old", title: "Example", state: ItemState.Archived },
        { id: "active", title: "Example", state: ItemState.Active },
      ],
      get: async (vault: string, item: string) => {
        assert.equal(vault, "v4")
        assert.equal(item, "active")
        return { fields: [field] }
      },
    },
  }
  const secrets = new OnePasswordSecrets(config, store, new SecretBox(config.sessionSecret), async token => {
    if (token === "invalid") throw new Error("Invalid service account")
    return reader
  })
  return { config, secrets, store, session, run, field, reader }
}

test("the saved connection survives a broker restart and a replacement with no vaults", async () => {
  const { config, secrets, store, session, run, field, reader } = await fixture()
  const token = randomUUID()
  await secrets.change(token)
  const restarted = new OnePasswordSecrets(config, store, new SecretBox(config.sessionSecret), async auth => {
    if (auth === token) return reader
    return { ...reader, vaults: { list: async () => [] } }
  })
  assert.equal(await restarted.change(randomUUID()), undefined)
  assert.deepEqual(await restarted.status(), { vaults: vaults.map(v => v.title) })
  const grant = await restarted.forTurn(session, run)
  assert.ok(grant)
  assert.deepEqual(await restarted.request(grant, lookup), { value: field.value })
  await secrets.change(null)
  assert.equal(await restarted.request(grant, lookup), undefined)
})

test("one connection lists five vaults, only reveals the requested field, and sees rotation", async () => {
  const { secrets, store, session, run, field, reader } = await fixture()
  const token = randomUUID()
  assert.equal(await secrets.forTurn(session, run), undefined)
  await secrets.change(token)
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  assert.ok(!(await store.getGatewayGrant("organization:onepassword"))?.includes(token))
  assert.deepEqual(await secrets.status(), { vaults: vaults.map(v => v.title) })
  assert.deepEqual(await secrets.request(grant, {}), { entries: vaults, nextOffset: undefined })
  assert.deepEqual(await secrets.request(grant, { vault: "v4", item: lookup.item }), {
    entries: [{ id: "key", title: "API key" }], nextOffset: undefined,
  })
  assert.deepEqual(await secrets.request(grant, lookup), { value: field.value })
  field.value = randomUUID()
  await assert.rejects(secrets.change("invalid"))
  assert.deepEqual(await secrets.request(grant, lookup), { value: field.value })
  reader.items.list = async () => ["a", "b"].map(id => ({ id, title: "Example", state: ItemState.Active }))
  assert.deepEqual(await secrets.request(grant, lookup), { missing: "item", reason: "ambiguous", ids: ["a", "b"] })
  assert.deepEqual(await secrets.request(grant, { ...lookup, vault: "other" }), { missing: "vault", reason: "not_found" })
})

test("a miss names the level and why it did not resolve", async () => {
  const { secrets, store, session, run, field, reader } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  assert.deepEqual(await secrets.request(grant, { vault: "nope" }), { missing: "vault", reason: "not_found" })
  assert.deepEqual(await secrets.request(grant, { vault: "v4", item: "nope" }), { missing: "item", reason: "not_found" })
  assert.deepEqual(await secrets.request(grant, { ...lookup, field: "nope" }), { missing: "field", reason: "not_found" })
  field.value = ""
  assert.deepEqual(await secrets.request(grant, lookup), { missing: "field", reason: "empty" })
  reader.items.get = async () => ({ fields: [field, { ...field, id: "other" }] })
  assert.deepEqual(await secrets.request(grant, lookup), { missing: "field", reason: "ambiguous", ids: ["key", "other"] })
  reader.vaults.list = async () => ["a", "b"].map(id => ({ id, title: "Shared" }))
  assert.deepEqual(await secrets.request(grant, { vault: "Shared" }), { missing: "vault", reason: "ambiguous", ids: ["a", "b"] })
})

test("the lookup route describes a miss and rejects an item without a vault", async t => {
  const { config, secrets, store, session, run } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  const app = Fastify()
  t.after(() => app.close())
  registerCredentialRoutes(app, config, { onePassword: secrets } as never)
  const post = (payload: object) => app.inject({
    method: "POST", url: "/api/internal/onepassword", headers: { authorization: `Bearer ${grant}` }, payload,
  })
  const miss = await post({ vault: "nope" })
  assert.equal(miss.statusCode, 404)
  assert.deepEqual(miss.json(), { missing: "vault", reason: "not_found" })
  assert.equal((await post({ item: "Example" })).statusCode, 400)
  assert.equal((await post({})).statusCode, 200)
  await store.updateUser("member", { disabled: true })
  assert.equal((await post({ vault: "nope" })).statusCode, 403)
})

test("turn grants stop on replacement, disconnect and loss of the current human's access", async () => {
  const { secrets, store, session, run } = await fixture()
  await secrets.change(randomUUID())
  assert.equal(await secrets.forTurn(session, { ...run, initiatorSource: "automation" }), undefined)
  assert.equal(await secrets.forTurn(session, { ...run, initiatorUserId: null }), undefined)
  const old = await secrets.forTurn(session, run)
  assert.ok(old)
  await secrets.change(randomUUID())
  assert.equal(await secrets.request(old, lookup), undefined)
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  await store.updateUser("member", { disabled: true })
  assert.equal(await secrets.request(grant, lookup), undefined)
  await store.updateUser("member", { disabled: false })
  await secrets.change(null)
  assert.equal(await secrets.request(grant, lookup), undefined)
  assert.deepEqual(await secrets.status(), { vaults: [] })
})

test("a completed turn cannot collect an in-flight field", async () => {
  const { secrets, store, session, run, reader, field } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  reader.items.get = async () => {
    await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
    return { fields: [field] }
  }
  assert.equal(await secrets.request(grant, lookup), undefined)
  assert.equal((await store.getRun(run.id))?.status, "completed")
})

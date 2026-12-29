import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { ItemFieldType, ItemState } from "@1password/sdk"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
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
  const field = { id: "key", title: "API key", value: String(randomUUID()), fieldType: ItemFieldType.Concealed }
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
  const duplicates = ["a", "b"].map(id => ({ id, title: "Example" }))
  assert.deepEqual(await secrets.request(grant, lookup), { missing: "item", entries: duplicates, more: undefined })
  assert.deepEqual(await secrets.request(grant, { ...lookup, vault: "other" }), { missing: "vault", entries: vaults, more: undefined })
})

test("a miss names the level and the titles to pick from, and never a field value", async () => {
  const { secrets, session, run, field, reader } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  // A query that matches nothing is an empty page, not a miss.
  assert.deepEqual(await secrets.request(grant, { query: "nothing" }), { entries: [], nextOffset: undefined })
  assert.deepEqual(await secrets.request(grant, { vault: "Vault 4", query: "nothing" }), { entries: [], nextOffset: undefined })
  // A wrong-case or partial name puts the close titles first without hiding the rest.
  assert.deepEqual(await secrets.request(grant, { vault: "vault 4" }), {
    missing: "vault", entries: [vaults[4], ...vaults.slice(0, 4)], more: undefined,
  })
  assert.deepEqual(await secrets.request(grant, { item: "Example" }), { missing: "vault", entries: vaults, more: undefined })
  assert.deepEqual(await secrets.request(grant, { vault: "v4", item: "example" }), {
    missing: "item", entries: [{ id: "active", title: "Example" }], more: undefined,
  })
  const empty = { id: "blank", title: "Blank", value: "", fieldType: field.fieldType }
  reader.items.get = async () => ({ fields: [field, empty] })
  for (const name of ["Blank", "api key", "nope"]) {
    const missed = await secrets.request(grant, { ...lookup, field: name })
    assert.deepEqual(missed, { missing: "field", entries: [{ id: "key", title: "API key" }], more: undefined })
    assert.ok(!JSON.stringify(missed).includes(field.value))
  }
  reader.items.list = async () => Array.from({ length: 30 }, (_, i) => ({ id: `i${i}`, title: `Item ${i}`, state: ItemState.Active }))
  const many = await secrets.request(grant, { vault: "v4", item: "nope" })
  assert.ok(many && "missing" in many)
  assert.equal(many.entries.length, 20)
  assert.equal(many.more, true)
  // A short incidental title is close to the name, yet the cut-off names are still announced.
  reader.items.list = async () => ["A", ...Array.from({ length: 25 }, (_, i) => `Deploy ${i}`)]
    .map(title => ({ id: title, title, state: ItemState.Active }))
  const incidental = await secrets.request(grant, { vault: "v4", item: "Staging deploy" })
  assert.ok(incidental && "missing" in incidental)
  assert.deepEqual(incidental.entries.slice(0, 2).map(entry => entry.title), ["A", "Deploy 0"])
  assert.equal(incidental.entries.length, 20)
  assert.equal(incidental.more, true)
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

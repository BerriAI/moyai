import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { ItemFieldType, ItemState } from "@1password/sdk"
import { reveal, RunSchema, SessionSchema, type Run, type Session } from "@moyai/shared"
import Fastify from "fastify"
import { registerProxyApiAuthentication } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { SecretBox } from "../workspace/messages.js"
import type { CredentialBroker } from "./broker.js"
import { onePasswordSource } from "./onepassword.js"
import { SecretSources } from "./secret-sources.js"

const vaults = Array.from({ length: 5 }, (_, i) => ({ id: `v${i}`, title: `Vault ${i}` }))
const path = ["Vault 4", "Example", "API key"]
const lookup = { action: "read", source: "onepassword", path } as const

function connection(...args: ConstructorParameters<typeof SecretSources>) {
  const sources = new SecretSources(...args)
  const source = sources.get("onepassword")
  assert.ok(source)
  return {
    sources,
    change: (token: string | null) => source.change(token),
    status: () => source.status(),
    async forTurn(session: Session, run: Run) {
      const [grant] = await sources.forTurn(session, run)
      return grant && reveal(grant.token)
    },
    async request(grant: string, request: Parameters<typeof sources.request>[1]) {
      const result = await sources.request(grant, request)
      if (result && "relayed" in result) return { relayed: { ...result.relayed, value: reveal(result.relayed.value) } }
      return result && "value" in result ? { value: reveal(result.value) } : result
    },
  }
}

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
        return { fields: [field] as (typeof field)[] }
      },
    },
  }
  const secrets = connection(config, store, new SecretBox(config.sessionSecret), [onePasswordSource(async token => {
    if (token === "invalid") throw new Error("Invalid service account")
    return reader
  })])
  return { config, secrets, sources: secrets.sources, store, session, run, field, reader }
}

test("the saved connection survives a broker restart and a replacement with no vaults", async () => {
  const { config, secrets, store, session, run, field, reader } = await fixture()
  const token = randomUUID()
  await secrets.change(token)
  const restarted = connection(config, store, new SecretBox(config.sessionSecret), [onePasswordSource(async auth => {
    if (auth === token) return reader
    return { ...reader, vaults: { list: async () => [] } }
  })])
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
  assert.deepEqual(await secrets.request(grant, { action: "list", source: "onepassword", path: [] }), { entries: vaults, nextOffset: undefined })
  assert.deepEqual(await secrets.request(grant, { action: "list", source: "onepassword", path: ["v4", "Example"] }), {
    entries: [{ id: "key", title: "API key" }], nextOffset: undefined,
  })
  assert.deepEqual(await secrets.request(grant, lookup), { value: field.value })
  assert.deepEqual(await secrets.request(grant, { ...lookup, path: ["other", ...path.slice(1)] }), { missing: true })
  assert.deepEqual(await secrets.request(grant, { ...lookup, path: path.slice(0, 2) }), { missing: true }, "an item is not a field")
  assert.deepEqual(await secrets.request(grant, { ...lookup, path: [...path, "more"] }), { missing: true }, "nothing is below a field")
  field.value = randomUUID()
  await assert.rejects(secrets.change("invalid"))
  assert.deepEqual(await secrets.request(grant, lookup), { value: field.value })
  reader.items.list = async () => ["a", "b"].map(id => ({ id, title: "Example", state: ItemState.Active }))
  assert.deepEqual(await secrets.request(grant, lookup), { missing: true })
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

test("a connection and a turn grant from before the shared interface still work", async () => {
  const { config, secrets, store, session, run, field } = await fixture()
  const box = new SecretBox(config.sessionSecret)
  const saved = { id: "connection", token: "saved fixture", vaults: ["Vault 4"] }
  await store.updateGatewayGrant("organization:onepassword", async () => box.seal("organization:onepassword", saved))
  assert.deepEqual(await secrets.status(), { vaults: ["Vault 4"] })
  const grant = box.seal("onepassword-turn", {
    connectionId: "connection", runId: run.id, userId: "member", sessionId: session.id,
    sandboxId: "sandbox", writerEpoch: 1, expires: Date.now() + 60_000,
  })
  assert.deepEqual(await secrets.request(grant, lookup), { value: field.value })
})

test("a moyai_host field gives every value in its item a host", async () => {
  const { secrets, session, run, field, reader } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  assert.ok(grant)
  const text = (id: string, title: string, value: string) => ({ ...field, id, title, value, fieldType: ItemFieldType.Text })
  const user = text("user", "username", "someone")
  const read = (fields: (typeof field)[], name: string) => {
    reader.items.get = async () => ({ fields })
    return secrets.request(grant, { ...lookup, path: [...path.slice(0, 2), name] })
  }
  const hosted = [user, field, text("host", " Moyai_Host ", "api.example.com")]
  assert.deepEqual(await read(hosted, "API key"), { relayed: { host: "api.example.com", value: field.value } })
  assert.deepEqual(await read(hosted, "username"), { relayed: { host: "api.example.com", value: "someone" } })
  assert.deepEqual(await read([...hosted, text("second", "moyai_host", "api.example.com")], "API key"), { invalidHost: true })
  assert.deepEqual(await read([field, text("host", "moyai_host", "")], "API key"), { invalidHost: true })
  assert.deepEqual(await read([field, text("host", "hostname", "db.example.com")], "API key"), { value: field.value }, "only the Moyai field counts")
})

test("a runner from before the shared interface can still list and read", async () => {
  const { config, secrets, sources, session, run, field } = await fixture()
  await secrets.change(randomUUID())
  const grant = await secrets.forTurn(session, run)
  const app = Fastify()
  registerProxyApiAuthentication(app, config, async () => null)
  registerCredentialRoutes(app, config, { secretSources: sources } as unknown as CredentialBroker)
  const ask = async (payload: object) => {
    const response = await app.inject({
      method: "POST", url: "/api/internal/onepassword", payload, headers: { authorization: `Bearer ${grant}` },
    })
    return response.statusCode === 200 ? response.json() : response.statusCode
  }
  assert.deepEqual(await ask({}), { entries: vaults })
  assert.deepEqual(await ask({ query: "vault 3" }), { entries: [vaults[3]] })
  assert.deepEqual(await ask({ vault: "Vault 4", item: "Example" }), { entries: [{ id: "key", title: "API key" }] })
  assert.deepEqual(await ask({ vault: "Vault 4", item: "Example", field: "API key" }), { value: field.value })
  assert.equal(await ask({ vault: "Vault 4", item: "Example", field: "nope" }), 404)
  assert.equal(await ask({ vault: 4 }), 400)
})

import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { reveal, RunSchema, Secret, SessionSchema } from "@moyai/shared"
import Fastify from "fastify"
import { z } from "zod"
import { registerProxyApiAuthentication, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { SecretBox } from "../workspace/messages.js"
import type { CredentialBroker } from "./broker.js"
import { SecretSources, type SecretSource } from "./secret-sources.js"

type Tree = { [name: string]: Tree | string }

/** A manager with folders of any depth and a two-part sign-in, which 1Password has neither of. */
function folders(id: string, tree: Tree, host?: string): SecretSource {
  const at = (path: string[]) => path.reduce<Tree | string | undefined>(
    (node, name) => typeof node === "object" ? node[name] : undefined, tree)
  return {
    id, label: id.toUpperCase(), levels: ["project", "environment", "folders", "secret"],
    credential: z.object({ clientId: z.string(), clientSecret: z.string() }).transform(parts => JSON.stringify(parts)),
    messages: { credential: "Enter both parts.", empty: "Share a project.", failed: "Could not connect." },
    async connect(credential: Secret) {
      if (JSON.parse(reveal(credential)).clientSecret === "wrong") throw new Error("refused")
      return {
        async list(path) {
          const node = at(path)
          return typeof node === "object" ? Object.entries(node).map(([name, value]) => ({ id: name, title: name, value })) : undefined
        },
        async read(path) {
          const node = at(path)
          return typeof node === "string" ? { value: new Secret(node), host } : undefined
        },
      }
    },
  }
}

async function fixture(sources: SecretSource[]) {
  const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") })
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.createUser({
    id: "member", name: "Member", role: "member", email: "member@example.test", disabled: false,
    grantIds: [], teamId: null, createdAt: now, lastSignInAt: null, sessionEpoch: 0, passwordHash: null,
  })
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "owner", title: "Shared thread", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, id: "run", sessionId: session.id, operationKey: "turn", initiatorUserId: "member",
    initiatorSource: "slack", startedAt: now, prompt: "work",
  }))
  const secretSources = new SecretSources(config, store, new SecretBox(config.sessionSecret), sources)
  const app = Fastify()
  const visitor: { user: AuthUser | null } = { user: null }
  registerProxyApiAuthentication(app, config, async () => visitor.user)
  registerCredentialRoutes(app, config, { secretSources } as unknown as CredentialBroker)
  const ask = async (grant: Secret, payload: object, url = "/api/internal/secrets") => {
    const response = await app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${reveal(grant)}` } })
    return response.statusCode === 200 ? response.json() : response.statusCode
  }
  return { app, visitor, store, session, run, secretSources, ask }
}

const credential = JSON.stringify({ clientId: "id", clientSecret: "right" })

test("a manager with its own depth and sign-in needs only an adapter", async () => {
  const value = randomUUID()
  const { store, session, run, secretSources, ask } = await fixture([folders("vaulty", { shop: { prod: { db: { eu: { password: value } } } } })])
  assert.deepEqual(await secretSources.forTurn(session, run), [], "nothing is offered before an admin connects it")
  assert.deepEqual(await secretSources.get("vaulty")!.change(credential), { vaults: ["shop"] })
  assert.ok(!(await store.getGatewayGrant("organization:vaulty"))?.includes("right"))

  const [grant, ...others] = await secretSources.forTurn(session, run)
  assert.equal(others.length, 0)
  assert.deepEqual({ ...grant, token: undefined }, {
    id: "vaulty", label: "VAULTY", levels: ["project", "environment", "folders", "secret"], token: undefined,
  })
  const list = (...path: string[]) => ask(grant!.token, { action: "list", source: "vaulty", path })
  const read = (...path: string[]) => ask(grant!.token, { action: "read", source: "vaulty", path })
  assert.deepEqual(await list(), { entries: [{ id: "shop", title: "shop" }] })
  assert.deepEqual(await list("shop", "prod", "db", "eu"), { entries: [{ id: "password", title: "password" }] }, "a listing never carries a value")
  assert.deepEqual(await read("shop", "prod", "db", "eu", "password"), { value })
  assert.equal(await read("shop", "prod", "db"), 404)
  assert.equal(await list("elsewhere"), 404)
  assert.equal(await read(), 400)
})

test("a value with a host is answered in a shape an older runner cannot hand to the agent", async () => {
  const answer = async (host: string) => {
    const { session, run, secretSources, ask } = await fixture([folders("vaulty", { a: { key: "one" } }, host)])
    await secretSources.get("vaulty")!.change(credential)
    const [grant] = await secretSources.forTurn(session, run)
    return ask(grant!.token, { action: "read", source: "vaulty", path: ["a", "key"] })
  }
  assert.deepEqual(await answer(" API.example.com:8443 "), { relayed: { host: "api.example.com:8443", value: "one" } })
  for (const host of ["", "https://api.example.com", "api.example.com/v1", "one.example two.example"]) assert.equal(await answer(host), 422, host)
})

test("two connected managers stay apart", async () => {
  const { session, run, secretSources, ask } = await fixture([folders("first", { a: { key: "one" } }), folders("second", { a: { key: "two" } })])
  await secretSources.get("first")!.change(credential)
  await secretSources.get("second")!.change(credential)
  const [first, second] = await secretSources.forTurn(session, run)
  const read = (grant: Secret, source: string) => ask(grant, { action: "read", source, path: ["a", "key"] })
  assert.deepEqual(await read(first!.token, "first"), { value: "one" })
  assert.deepEqual(await read(second!.token, "second"), { value: "two" })
  assert.equal(await read(first!.token, "second"), 403, "a grant opens only its own manager")
  assert.equal(await read(first!.token, "unknown"), 403)
  await secretSources.get("first")!.change(null)
  assert.equal(await read(first!.token, "first"), 403)
  assert.deepEqual(await read(second!.token, "second"), { value: "two" })
  assert.deepEqual((await secretSources.forTurn(session, run)).map(source => source.id), ["second"])
})

test("a refused sign-in keeps the working connection", async () => {
  const { session, run, secretSources, ask } = await fixture([folders("vaulty", { a: { key: "one" } })])
  const source = secretSources.get("vaulty")!
  await source.change(credential)
  await assert.rejects(source.change(JSON.stringify({ clientId: "id", clientSecret: "wrong" })))
  const [grant] = await secretSources.forTurn(session, run)
  assert.deepEqual(await ask(grant!.token, { action: "read", source: "vaulty", path: ["a", "key"] }), { value: "one" })
})

test("a long listing comes in pages and can be filtered", async () => {
  const names = Array.from({ length: 60 }, (_, i) => `key-${String(i).padStart(2, "0")}`)
  const { session, run, secretSources, ask } = await fixture([folders("vaulty", { a: Object.fromEntries(names.map(name => [name, "x"])) })])
  await secretSources.get("vaulty")!.change(credential)
  const [grant] = await secretSources.forTurn(session, run)
  const list = (extra: object) => ask(grant!.token, { action: "list", source: "vaulty", path: ["a"], ...extra })
  const first = await list({})
  assert.equal(first.nextOffset, 50)
  const rest = await list({ offset: 50 })
  assert.equal(rest.nextOffset, undefined)
  assert.deepEqual([...first.entries, ...rest.entries].map(entry => entry.title), names)
  assert.deepEqual((await list({ query: "KEY-07" })).entries.map((entry: { title: string }) => entry.title), ["key-07"])
})

test("an admin connects a manager with its own kind of credential", async () => {
  const { app, visitor, secretSources } = await fixture([folders("vaulty", { a: {} })])
  const put = (token: unknown) => app.inject({ method: "PUT", url: "/api/admin/vaulty", payload: { token } })
  const parts = { clientId: "id", clientSecret: "right" }
  assert.equal((await put(parts)).statusCode, 401)
  visitor.user = { id: "member", email: "member@example.test", name: "Member", role: "member", teamId: "team" }
  assert.equal((await put(parts)).statusCode, 403)
  visitor.user = { ...visitor.user, role: "admin" }
  assert.deepEqual((await put(parts)).json(), { vaults: ["a"] })
  assert.deepEqual((await app.inject("/api/admin/vaulty")).json(), { vaults: ["a"] })
  const wrongShape = await put("one string")
  assert.deepEqual([wrongShape.statusCode, wrongShape.json()], [400, { error: "Enter both parts." }])
  const refused = await put({ ...parts, clientSecret: "wrong" })
  assert.deepEqual([refused.statusCode, refused.json()], [502, { error: "Could not connect." }])
  assert.deepEqual((await put(null)).json(), { vaults: [] })
  assert.deepEqual(await secretSources.get("vaulty")!.status(), { vaults: [] })
})

test("of two admins connecting at once, the one who finishes first wins", async () => {
  const source = folders("vaulty", { a: {} })
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let waiting = true
  const slowFirst: SecretSource = {
    ...source,
    async connect(token) {
      if (waiting) {
        waiting = false
        await held
        return folders("vaulty", { stale: {} }).connect(token)
      }
      return source.connect(token)
    },
  }
  const { secretSources } = await fixture([slowFirst])
  const vaulty = secretSources.get("vaulty")!
  const slow = vaulty.change(credential)
  while (waiting) await new Promise(setImmediate)
  assert.deepEqual(await vaulty.change(credential), { vaults: ["a"] })
  release()
  await assert.rejects(slow, /changed during verification/)
  assert.deepEqual(await vaulty.status(), { vaults: ["a"] })
})

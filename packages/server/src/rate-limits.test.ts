import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import fastifyRateLimit from "@fastify/rate-limit"
import Fastify from "fastify"
import { createAuthenticator, registerProxyApiAuthentication } from "./auth/auth.js"
import { loadConfig } from "./config.js"
import { MemoryStore, PostgresStore } from "./db/store.js"
import { registerAuthenticatedRateLimits } from "./rate-limits.js"

it("isolates same-IP user budgets for metadata, SSE, and turns while limiting anonymous traffic", async t => {
  t.mock.method(Date, "now", () => 60_000)
  const proxySecret = randomUUID()
  const config = loadConfig({ COMMIT_AUTH_MODE: "proxy", COMMIT_AUTH_PROXY_SECRET: proxySecret })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(fastifyRateLimit, { global: false, max: 600, timeWindow: "1 minute" })
  const limitAnonymous = app.rateLimit()
  registerProxyApiAuthentication(app, config, createAuthenticator(config), undefined, limitAnonymous)
  registerAuthenticatedRateLimits(app, config, new MemoryStore(), limitAnonymous)

  app.get("/api/me", async () => ({}))
  app.get("/api/sessions/:id/events", async () => ({}))
  app.post("/api/sessions", async () => ({}))
  app.post("/api/sessions/:id/messages", async () => ({}))
  const user = (name: string) => ({
    "x-commit-auth-secret": proxySecret, "x-commit-user-email": `${name}@example.test`,
  })
  const a = user("a")
  const b = user("b")
  const create = { method: "POST", url: "/api/sessions", headers: a } as const
  const turn = { method: "POST", url: "/api/sessions/test/messages", headers: a } as const
  const stream = { url: "/api/sessions/test/events", headers: a } as const
  const headStream = { method: "HEAD", url: "/api/sessions/test/events", headers: a } as const
  const malformed = { ...create, headers: { ...a, "content-type": "application/json" }, payload: "{" }
  assert.equal((await app.inject({ ...create, payload: { prompt: "Start a turn" } })).statusCode, 200)
  assert.equal((await app.inject({ ...create, payload: { title: "No prompt" } })).statusCode, 200)
  for (let i = 0; i < 2_397; i++) assert.equal((await app.inject({ url: "/api/me", headers: a })).statusCode, 200)
  assert.equal((await app.inject(malformed)).statusCode, 400)
  {
    const rejected = await app.inject({ url: "/api/me", headers: a })
    assert.equal(rejected.statusCode, 429)
    assert.equal(rejected.headers["retry-after"], "60")
    assert.equal((await app.inject({ url: "/api/me", headers: b })).statusCode, 200)
  }
  for (let i = 0; i < 1_199; i++) assert.equal((await app.inject(stream)).statusCode, 200)
  assert.equal((await app.inject(headStream)).statusCode, 200)
  {
    const rejected = await app.inject(stream)
    assert.equal(rejected.statusCode, 429)
    assert.equal(rejected.headers["retry-after"], "60")
    assert.equal((await app.inject({ ...stream, headers: b })).statusCode, 200)
  }

  assert.equal((await app.inject(malformed)).statusCode, 429)
  assert.equal((await app.inject({ ...create, payload: { title: "No prompt" } })).statusCode, 429)
  assert.equal((await app.inject({ ...create, payload: { prompt: "Start a turn" } })).statusCode, 429)
  for (let i = 0; i < 119; i++) assert.equal((await app.inject(turn)).statusCode, 200)
  assert.equal((await app.inject(turn)).statusCode, 429)
  assert.equal((await app.inject({ ...turn, headers: b })).statusCode, 200)

  for (let i = 0; i < 600; i++) {
    const headers = { "x-commit-user-email": `unverified-${i}@example.test` }
    assert.equal((await app.inject({ url: "/api/me", headers })).statusCode, 401)
  }
  const rejected = await app.inject({ url: "/api/me" })
  assert.equal(rejected.statusCode, 429)
  assert.ok(Number(rejected.headers["retry-after"]) > 0)
  assert.equal((await app.inject({ url: "/api/me", remoteAddress: "192.0.2.1" })).statusCode, 401)
  assert.equal((await app.inject({ url: "/api/me", headers: b })).statusCode, 200)
})

it("charges signed-in unmatched API routes against the user's metadata budget instead of the shared anonymous budget", async t => {
  t.mock.method(Date, "now", () => 60_000)
  const proxySecret = randomUUID()
  const config = loadConfig({ COMMIT_AUTH_MODE: "proxy", COMMIT_AUTH_PROXY_SECRET: proxySecret })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(fastifyRateLimit, { global: false, max: 600, timeWindow: "1 minute" })
  const limitAnonymous = app.rateLimit()
  registerProxyApiAuthentication(app, config, createAuthenticator(config), undefined, limitAnonymous)
  registerAuthenticatedRateLimits(app, config, new MemoryStore(), limitAnonymous)

  app.get("/api/me", async () => ({}))

  const headers = {
    "x-commit-auth-secret": proxySecret,
    "x-commit-user-email": "signed-in@example.test",
  }
  for (let i = 0; i < 2_400; i++) {
    const response = await app.inject({ url: `/api/missing?attempt=${i}`, headers })
    assert.equal(response.statusCode, 404)
  }
  {
    const rejected = await app.inject({ url: "/api/missing?attempt=overflow", headers })
    assert.equal(rejected.statusCode, 429)
    assert.equal(rejected.headers["retry-after"], "60")
  }
  assert.equal((await app.inject({ url: "/api/me" })).statusCode, 401)
})

it("enforces a single atomic per-user budget across PostgreSQL store instances", async t => {
  const databaseUrl = process.env.COMMIT_TEST_DATABASE_URL
  if (!databaseUrl) return t.skip("COMMIT_TEST_DATABASE_URL not set")
  const a = new PostgresStore(databaseUrl)
  const b = new PostgresStore(databaseUrl)
  t.after(() => Promise.all([a.close(), b.close()]))
  await a.init()
  const user = randomUUID()
  const now = new Date("2026-01-01T12:00:15Z")
  const spent = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    (i % 2 ? a : b).spendRequestBudget(user, "turn", 8, now)))
  assert.equal(spent.filter(result => result === null).length, 8)
  assert.ok(spent.every(result => result === null || result === 45))
  assert.equal(await b.spendRequestBudget(user, "metadata", 8, now), null)
  assert.equal(await b.spendRequestBudget(randomUUID(), "turn", 8, now), null)
  assert.equal(await b.spendRequestBudget(user, "turn", 8, new Date(now.getTime() + 60_000)), null)
})

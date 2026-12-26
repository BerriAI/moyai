import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { MemoryStore, type Store } from "../db/store.js"
import { actingFor, AgentSessions } from "./agent-sessions.js"

const run = { id: "run-1", sessionId: "chat-1", modelId: "team-model" }
const alice = { teamId: "team-a", email: "alice@example.test" }

interface Call { line: string; token: string; body: any }

/** LiteLLM as this module sees it. `answers` replaces what it says to one path. */
function litellm(t: TestContext, answers: Record<string, () => Response> = {}) {
  const calls: Call[] = []
  let started = 0
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const line = `${init.method ?? "GET"} ${url.pathname}${url.search}`
    calls.push({
      line, token: new Headers(init.headers).get("authorization")!.slice("Bearer ".length),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    })
    const expires_at = new Date(Date.now() + 60 * 60_000).toISOString()
    for (const [start, answer] of Object.entries(answers)) if (line.startsWith(start)) return answer()
    if (line === "GET /v1/models") {
      return Response.json({ data: [{ id: "embed" }, { id: "team-model" }, { id: "art", mode: "image_generation" }, { id: "off", blocked: true }, { id: "openai/*" }] })
    }
    if (line === "GET /v1/mcp/server") return Response.json([{ server_id: "linear" }])
    if (line.startsWith("GET /v1/services")) {
      return Response.json({ services: [{ name: "stripe", url: "https://api.example.test", allow: [], how_to_use: "", status: "ready", connect_url: null }] })
    }
    if (line === "POST /v1/agent_sessions") {
      started++
      return Response.json({ id: `as-${started}`, token: `session-token-${started}`, expires_at }, { status: 201 })
    }
    if (line.endsWith("/renew")) return Response.json({ expires_at })
    return Response.json({})
  })
  return { calls, lines: (start: string) => calls.filter(call => call.line.startsWith(start)) }
}

const sessions = (store: Store, defaultTeam?: string) =>
  new AgentSessions(store, async () => "https://litellm.example.test", { key: "platform-key", defaultTeam, sessionSecret: "<SESSION_SECRET>".repeat(3) })

const call = (from: AgentSessions, acting = alice as Parameters<AgentSessions["request"]>[1]) => from.request(run, acting, "/v1/messages", { method: "POST" })

test("a run gets one session for its person, models, servers and services, whichever replica asks", async t => {
  const gateway = litellm(t)
  const store = new MemoryStore()
  await Promise.all([call(sessions(store)), call(sessions(store))])
  await call(sessions(store))

  const [start, ...more] = gateway.lines("POST /v1/agent_sessions")
  assert.equal(more.length, 0)
  assert.equal(start!.token, "platform-key")
  assert.deepEqual(start!.body, {
    team_id: "team-a", on_behalf_of: { email: "alice@example.test" }, models: ["team-model", "embed", "art"], mcp_servers: ["linear"], services: ["stripe"],
    ttl: "60m", metadata: { run_id: "run-1", session_id: "chat-1" },
  })
  assert.deepEqual(gateway.lines("POST /v1/messages").map(({ token }) => token), Array(3).fill("session-token-1"))
  assert.deepEqual(gateway.lines("GET /v1/services").map(({ line }) => line), ["GET /v1/services?team_id=team-a&email=alice%40example.test"])
})

test("a run for nobody acts for the team, and one without a team for the default team", async t => {
  const gateway = litellm(t)
  await call(sessions(new MemoryStore(), "team-default"), { teamId: null })
  const [{ body }] = gateway.lines("POST /v1/agent_sessions") as [Call]
  assert.equal(body.team_id, "team-default")
  assert.equal("on_behalf_of" in body, false)
  assert.deepEqual(body.models, ["team-model"])
  await assert.rejects(call(sessions(new MemoryStore()), { teamId: null }), /no team/)
})

test("a run's own model is always asked for, within the 200 names LiteLLM takes", async t => {
  const gateway = litellm(t, { "GET /v1/models": () => Response.json({ data: Array.from({ length: 300 }, (_, i) => ({ id: `model-${i}` })) }) })
  await call(sessions(new MemoryStore()))
  const [{ body }] = gateway.lines("POST /v1/agent_sessions") as [Call]
  assert.equal(body.models.length, 200)
  assert.equal(body.models[0], "team-model")
})

test("a person's calls never use the session the same run has for the team, and both end with the run", async t => {
  const gateway = litellm(t)
  const from = sessions(new MemoryStore())
  await call(from, { teamId: "team-a" })
  await call(from)
  assert.deepEqual(gateway.lines("POST /v1/agent_sessions").map(({ body }) => body.on_behalf_of), [undefined, { email: "alice@example.test" }])
  assert.deepEqual(gateway.lines("POST /v1/messages").map(({ token }) => token), ["session-token-1", "session-token-2"])
  await from.end("run-1")
  assert.deepEqual(gateway.lines("DELETE").map(({ line }) => line).sort(), ["DELETE /v1/agent_sessions/as-1", "DELETE /v1/agent_sessions/as-2"])
})

test("a session is renewed in time, and an old one is replaced", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const gateway = litellm(t)
  const from = sessions(new MemoryStore())
  await call(from)
  t.mock.timers.tick(20 * 60_000)
  await call(from)
  assert.equal(gateway.lines("POST /v1/agent_sessions/as-1/renew").length, 0)
  t.mock.timers.tick(20 * 60_000)
  await call(from)
  await call(from)
  assert.equal(gateway.lines("POST /v1/agent_sessions/as-1/renew").length, 1)
  t.mock.timers.tick(61 * 60_000)
  await call(from)
  assert.deepEqual(gateway.lines("POST /v1/messages").map(({ token }) => token), [...Array(4).fill("session-token-1"), "session-token-2"])
})

test("a session an admin ended is not replaced", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  t.mock.method(console, "warn", () => {})
  const gateway = litellm(t, { "POST /v1/agent_sessions/as-1/renew": () => Response.json({ error: { message: "over" } }, { status: 401 }) })
  const from = sessions(new MemoryStore())
  await call(from)
  t.mock.timers.tick(40 * 60_000)
  await call(from)
  assert.equal(gateway.lines("POST /v1/messages").at(-1)!.token, "session-token-1")
  assert.equal(gateway.calls.filter(({ line }) => line === "POST /v1/agent_sessions").length, 1)
})

test("a call fails when LiteLLM starts no session, and never goes out with the platform's key", async t => {
  const gateway = litellm(t, {
    "POST /v1/agent_sessions": () => Response.json({ error: { message: "This person is not in the team" } }, { status: 403 }),
  })
  await assert.rejects(call(sessions(new MemoryStore())), { statusCode: 403, message: /not in the team/ })
  assert.equal(gateway.lines("POST /v1/messages").length, 0)
})

test("the token is stored encrypted, and gone once the run ends", async t => {
  const gateway = litellm(t)
  const store = new MemoryStore()
  const from = sessions(store)
  await call(from)
  const stored = await store.getGatewayGrant("agent-session:run-1:person")
  assert.ok(stored && !stored.includes("session-token"))
  await from.end("run-1")
  await from.end("run-1")
  assert.deepEqual(gateway.lines("DELETE").map(({ line, token }) => [line, token]), [["DELETE /v1/agent_sessions/as-1", "platform-key"]])
  assert.equal(await store.getGatewayGrant("agent-session:run-1:person"), null)
})

test("an email the sign-in provider does not vouch for names nobody", () => {
  assert.deepEqual(actingFor({ email: "alice@example.test", teamId: "team-a" }), alice)
  assert.throws(() => actingFor({ email: "alice@example.test", emailVerified: false, teamId: "team-a" }), { statusCode: 403 })
  assert.throws(() => actingFor({ email: "", teamId: "team-a" }), { statusCode: 403 })
})

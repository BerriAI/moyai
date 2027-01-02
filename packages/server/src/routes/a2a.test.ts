import { createHmac } from "node:crypto"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { BotSchema, RunSchema, SessionSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { TaskRequest } from "../runtime/tasks.js"
import { registerA2ARoutes } from "./a2a.js"
import { botCallbackKey } from "../gateway/agents.js"
import { signDelegation } from "../gateway/a2a-gateway.js"
import { botStore } from "../plugins/bots/store.js"

const timestamp = "2026-12-17T00:00:00.000Z"
const secretEnv = { MOYAI_AUTH_MODE: "dev", MOYAI_A2A_SECRET: ["demo", "a2a", "secret"].join("-") }
const bearer = { authorization: `Bearer ${secretEnv.MOYAI_A2A_SECRET}` }

function bot(patch: Partial<Parameters<typeof BotSchema.parse>[0]> = {}) {
  return BotSchema.parse({
    id: "bot-1", name: "Fixer", description: "Fixes failing tests.", ownerId: "user-dev",
    harnessId: "claude-code", blueprintId: "portable-default", modelId: "anthropic/claude-fable-5",
    systemPrompt: "", maxChildSessions: 5, enabled: true, createdAt: timestamp, updatedAt: timestamp, ...patch,
  })
}

function taskSession(patch: Partial<Parameters<typeof SessionSchema.parse>[0]> = {}) {
  return SessionSchema.parse({
    id: "sess-1", title: "Fixer: do the thing", userId: "user-dev", botId: "bot-1", taskKey: "key-1",
    harnessId: "claude-code", blueprintId: "portable-default", modelId: "anthropic/claude-fable-5",
    lastActiveAt: timestamp, createdAt: timestamp, updatedAt: timestamp, ...patch,
  })
}

function app(store: MemoryStore, options: { env?: Record<string, string>; startTask?: SessionOrchestrator["startTask"] } = {}) {
  const instance = Fastify()
  const orchestrator = {
    startTask: options.startTask ?? (async (input: TaskRequest) => {
      const session = await store.createSession(taskSession({ title: `Fixer: ${input.prompt}` }))
      return { session, deduplicated: false }
    }),
  }
  registerA2ARoutes(instance, loadConfig(options.env ?? secretEnv), store, orchestrator as Pick<SessionOrchestrator, "startTask">)
  return instance
}

function sendMessage(text: string, extra: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0", id: 1, method: "message/send",
    params: { message: { messageId: "msg-1", parts: [{ kind: "text", text }], ...extra } },
  }
}

describe("a2a routes", () => {
  it("rejects a missing or wrong bearer and accepts the configured secret", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const server = app(store)
    const unauthenticated = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", payload: sendMessage("fix it") })
    assert.equal(unauthenticated.statusCode, 401)
    const wrong = await server.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: { authorization: "Bearer nope" }, payload: sendMessage("fix it"),
    })
    assert.equal(wrong.statusCode, 401)
    const ok = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: sendMessage("fix it") })
    assert.equal(ok.statusCode, 200)
  })

  it("refuses to serve without a secret outside isolated dev deployments", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const server = app(store, { env: { MOYAI_AUTH_MODE: "accounts" } })
    const response = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", payload: sendMessage("fix it") })
    assert.equal(response.statusCode, 503)
  })

  it("serves an agent card for an enabled bot and 404s a disabled one", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    await botStore(store).upsertBot(bot({ id: "bot-2", name: "Off", enabled: false }))
    await botStore(store).upsertBot(bot({ id: "bot-3", ownerId: "another-user", visibility: "organization" }))
    const server = app(store, { env: { ...secretEnv, MOYAI_PUBLIC_URL: "https://moyai.example.test/" } })
    const card = await server.inject({ method: "GET", url: "/a2a/bots/bot-1/.well-known/agent-card.json", headers: bearer })
    assert.equal(card.statusCode, 200)
    const body = card.json()
    assert.equal(body.name, "Fixer")
    assert.ok(body.url.endsWith("/a2a/bots/bot-1"))
    assert.equal(body.url, "https://moyai.example.test/a2a/bots/bot-1")
    assert.equal(body.capabilities.streaming, false)
    const disabled = await server.inject({ method: "GET", url: "/a2a/bots/bot-2/.well-known/agent-card.json", headers: bearer })
    assert.equal(disabled.statusCode, 404)
    const otherOwner = await server.inject({ method: "GET", url: "/a2a/bots/bot-3/.well-known/agent-card.json", headers: bearer })
    assert.equal(otherOwner.statusCode, 404)
    const delegate = await server.inject({ method: "POST", url: "/a2a/bots/bot-3", headers: bearer, payload: sendMessage("Review") })
    assert.equal(delegate.statusCode, 404)
  })

  it("advertises the configured A2A URL instead of the public URL", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const server = app(store, { env: {
      ...secretEnv,
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_A2A_ADVERTISED_BASE_URL: "http://moyai.internal:8787/",
    } })
    const card = await server.inject({ method: "GET", url: "/a2a/bots/bot-1/.well-known/agent-card.json", headers: bearer })
    assert.equal(card.statusCode, 200)
    assert.equal(card.json().url, "http://moyai.internal:8787/a2a/bots/bot-1")
  })

  it("starts a bot task from message/send and returns a submitted task", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const requests: TaskRequest[] = []
    const server = app(store, {
      startTask: (async (input: TaskRequest) => {
        requests.push(input)
        const session = await store.createSession(taskSession())
        return { session, deduplicated: false }
      }) as SessionOrchestrator["startTask"],
    })
    const response = await server.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: bearer,
      payload: sendMessage("Fix the flaky auth test"),
    })
    assert.equal(response.statusCode, 200)
    const body = response.json()
    assert.equal(body.result.kind, "task")
    assert.equal(body.result.id, "sess-1")
    assert.equal(body.result.status.state, "submitted")
    assert.equal(requests.length, 1)
    assert.equal(requests[0].prompt, "Fix the flaky auth test")
    assert.equal(requests[0].userId, "user-dev")
    assert.equal(requests[0].operationKey, "a2a:msg-1")
    // Gateway-initiated tasks must never run with the owner's personal interactive grants.
    assert.equal(requests[0].background, true)
  })

  it("rejects continuations, empty prompts, unknown methods, and a full bot", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const busy = app(store, { startTask: (async () => null) as SessionOrchestrator["startTask"] })
    const continuation = await busy.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: sendMessage("more", { taskId: "sess-1" }),
    })
    assert.equal(continuation.json().error.code, -32004)
    const empty = await busy.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: bearer,
      payload: { jsonrpc: "2.0", id: 2, method: "message/send", params: { message: { messageId: "m", parts: [{ kind: "data", data: {} }] } } },
    })
    assert.equal(empty.json().error.code, -32602)
    const unknown = await busy.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: bearer,
      payload: { jsonrpc: "2.0", id: 3, method: "message/stream", params: {} },
    })
    assert.equal(unknown.json().error.code, -32601)
    const full = await busy.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: sendMessage("fix it") })
    assert.equal(full.json().error.code, -32000)
  })

  it("reports task status transitions and the final assistant message through tasks/get", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const session = await store.createSession(taskSession())
    const server = app(store)
    const get = (id: string) => server.inject({
      method: "POST", url: "/a2a/bots/bot-1", headers: bearer,
      payload: { jsonrpc: "2.0", id: 9, method: "tasks/get", params: { id } },
    })

    assert.equal((await get(session.id)).json().result.status.state, "submitted")

    const run = await store.createRun(RunSchema.parse({
      id: "run-1", sessionId: session.id, operationKey: session.taskKey, status: "running",
      prompt: "Fix the flaky auth test", harnessId: "claude-code", modelId: "anthropic/claude-fable-5",
      writerEpoch: 0, startedAt: timestamp,
    }))
    assert.equal((await get(session.id)).json().result.status.state, "working")

    await store.appendEvent(session.id, run.id, "assistant_message", { text: "Fixed. The test passes now." })
    await store.updateRun(run.id, { status: "completed", finishedAt: timestamp })
    const completed = (await get(session.id)).json().result
    assert.equal(completed.status.state, "completed")
    assert.equal(completed.status.message.parts[0].text, "Fixed. The test passes now.")

    await store.updateRun(run.id, { status: "failed", error: "Sandbox unavailable" })
    const failed = (await get(session.id)).json().result
    assert.equal(failed.status.state, "failed")
    assert.equal(failed.status.message.parts[0].text, "Sandbox unavailable")

    // A later follow-up run supersedes the first run's state and answer.
    const followup = await store.createRun(RunSchema.parse({
      id: "run-2", sessionId: session.id, operationKey: "followup-1", status: "running",
      prompt: "Apply the child task result", harnessId: "claude-code", modelId: "anthropic/claude-fable-5",
      writerEpoch: 0, startedAt: "2026-12-17T01:00:00.000Z",
    }))
    assert.equal((await get(session.id)).json().result.status.state, "working")
    await store.appendEvent(session.id, followup.id, "assistant_message", { text: "Follow-up finished." })
    await store.updateRun(followup.id, { status: "completed", finishedAt: "2026-12-17T01:05:00.000Z" })
    const superseded = (await get(session.id)).json().result
    assert.equal(superseded.status.state, "completed")
    assert.equal(superseded.status.message.parts[0].text, "Follow-up finished.")

    assert.equal((await get("sess-missing")).json().error.code, -32001)
  })

  it("hides sessions that are not tasks of the addressed bot", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    await botStore(store).upsertBot(bot({ id: "bot-2", name: "Other" }))
    const chat = await store.createSession(taskSession({ id: "sess-chat", taskKey: null }))
    const foreign = await store.createSession(taskSession({ id: "sess-foreign", botId: "bot-2" }))
    const server = app(store)
    for (const id of [chat.id, foreign.id]) {
      const response = await server.inject({
        method: "POST", url: "/a2a/bots/bot-1", headers: bearer,
        payload: { jsonrpc: "2.0", id: 4, method: "tasks/get", params: { id } },
      })
      assert.equal(response.json().error.code, -32001)
    }
  })
})

describe("gateway-routed delegation assertions", () => {
  const env = {
    MOYAI_AUTH_MODE: "accounts",
    MOYAI_A2A_SECRET: secretEnv.MOYAI_A2A_SECRET,
    MOYAI_SESSION_SECRET: "a2a-route-test-secret-0123456789abcdef",
  }
  const config = loadConfig(env)
  const assertion = {
    ownerId: "user-dev", teamId: null, botId: "bot-1",
    parentSessionId: "sess-parent", parentRunId: "run-parent", messageId: "msg-1",
  }

  function delegated(signed: object) {
    return sendMessage("Check the rollout", { metadata: { moyaiDelegation: signed } })
  }

  it("accepts a provisioned callback key only for its own signed delegation", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const server = app(store, { env })
    const send = (id: string, payload: object) => server.inject({ method: "POST", url: "/a2a/bots/bot-1",
      headers: { authorization: `Bearer ${botCallbackKey(env.MOYAI_A2A_SECRET, id)}` }, payload })
    const payload = delegated(signDelegation(config.sessionSecret, assertion))
    assert.equal((await send("bot-2", payload)).statusCode, 401)
    assert.equal((await send("bot-1", sendMessage("unsigned"))).statusCode, 401)
    assert.equal((await send("bot-1", payload)).json().result.kind, "task")
  })

  it("supplies the owner identity and parent turn from a valid assertion", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    const inputs: TaskRequest[] = []
    const server = app(store, { env, startTask: (async (input: TaskRequest) => {
      inputs.push(input)
      const session = await store.createSession(taskSession({ title: `Fixer: ${input.prompt}` }))
      return { session, deduplicated: false }
    }) as SessionOrchestrator["startTask"] })

    // Without an assertion, accounts mode has no request identity and the bot is hidden.
    const anonymous = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: sendMessage("fix it") })
    assert.equal(anonymous.statusCode, 404)

    const signed = signDelegation(config.sessionSecret, assertion)
    const response = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: delegated(signed) })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().result.kind, "task")
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].userId, "user-dev")
    assert.equal(inputs[0].teamId, null)
    assert.equal(inputs[0].parentSessionId, "sess-parent")
    assert.equal(inputs[0].parentRunId, "run-parent")
    assert.equal(inputs[0].background, true)
    assert.equal(inputs[0].ownerDelegated, undefined)
    assert.equal(inputs[0].operationKey, "a2a:msg-1")
  })

  it("rejects tampered, expired, misaddressed and mismatched assertions without starting a task", async () => {
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    let started = 0
    const server = app(store, { env, startTask: (async () => { started++; throw new Error("unreachable") }) as unknown as SessionOrchestrator["startTask"] })
    const send = (payload: Record<string, unknown>) =>
      server.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload })

    const signed = signDelegation(config.sessionSecret, assertion)
    const tampered = await send(delegated({ ...signed, ownerId: "someone-else" }))
    assert.match(tampered.json().error.message, /Invalid or expired delegation assertion/)
    const expired = await send(delegated(signDelegation(config.sessionSecret, { ...assertion, exp: Math.floor(Date.now() / 1000) - 10 })))
    assert.match(expired.json().error.message, /Invalid or expired delegation assertion/)
    // Signed for another bot: refused even though the signature itself is valid.
    const misaddressed = await send(delegated(signDelegation(config.sessionSecret, { ...assertion, botId: "bot-2" })))
    assert.match(misaddressed.json().error.message, /Invalid or expired delegation assertion/)
    // Assertion signs msg-1 but the envelope sends another messageId.
    const mismatched = await send({
      jsonrpc: "2.0", id: 1, method: "message/send",
      params: { message: { messageId: "msg-other", parts: [{ kind: "text", text: "x" }], metadata: { moyaiDelegation: signed } } },
    })
    assert.match(mismatched.json().error.message, /does not match this message/)
    assert.equal(started, 0)
  })

  it("refuses delegation assertions on a deployment that kept the default session secret", async () => {
    const weakEnv = { MOYAI_AUTH_MODE: "proxy", MOYAI_A2A_SECRET: secretEnv.MOYAI_A2A_SECRET }
    const weakSecret = loadConfig(weakEnv).sessionSecret
    const store = new MemoryStore()
    await botStore(store).upsertBot(bot())
    let started = 0
    const server = app(store, { env: weakEnv, startTask: (async () => { started++; throw new Error("unreachable") }) as unknown as SessionOrchestrator["startTask"] })
    const exp = Math.floor(Date.now() / 1000) + 60
    // Anyone can compute this signature: the default secret is public.
    const sig = createHmac("sha256", `moyai-a2a-delegation-v1:${weakSecret}`).update(JSON.stringify([
      assertion.ownerId, assertion.teamId, assertion.botId, assertion.parentSessionId, assertion.parentRunId, assertion.messageId, exp,
    ])).digest("base64url")
    const forged = await server.inject({ method: "POST", url: "/a2a/bots/bot-1", headers: bearer, payload: delegated({ ...assertion, exp, sig }) })
    assert.match(forged.json().error.message, /Invalid or expired delegation assertion/)
    assert.equal(started, 0)
  })
})

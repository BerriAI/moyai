import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import {
  A2AGatewayOptions,
  A2A_GATEWAY_OPTIONS_KEY,
  DEFAULT_AGENT_TEMPLATE,
  sendGatewayDelegation,
  signDelegation,
  verifyDelegation,
} from "./a2a-gateway.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: "a2a-gateway-test-secret-0123456789abcdef" })

function options() {
  return new A2AGatewayOptions(config, new MemoryStore())
}

const assertion = {
  ownerId: "user-dev",
  teamId: null,
  botId: "bot-2",
  parentSessionId: "sess-1",
  parentRunId: "run-1",
  messageId: "run-1:op-1",
}

describe("a2a gateway options", () => {
  it("defaults to direct delegation and round-trips only the routing policy", async () => {
    const gateway = options()
    assert.equal(await gateway.current(), null)
    assert.deepEqual(await gateway.view(), { enabled: false, agentTemplate: DEFAULT_AGENT_TEMPLATE, updatedAt: null })
    const saved = await gateway.save({ enabled: true, agentTemplate: "team-{botId}" })
    assert.ok(saved.updatedAt)
    assert.deepEqual(await gateway.current(), { agentTemplate: "team-{botId}" })
    await gateway.save({ agentTemplate: null })
    assert.deepEqual(await gateway.current(), { agentTemplate: DEFAULT_AGENT_TEMPLATE })
    await gateway.reset()
    assert.equal(await gateway.current(), null)
  })

  it("rejects separate credentials and destinations and drops old ones on save", async () => {
    const store = new MemoryStore()
    const gateway = new A2AGatewayOptions(config, store)
    for (const extra of [{ url: "https://other.example" }, { apiKey: "shared" }]) {
      await assert.rejects(gateway.save({ enabled: true, ...extra }), /Unrecognized/)
    }
    await store.putSetting(A2A_GATEWAY_OPTIONS_KEY, { url: "https://other.example", apiKeySealed: "old" })
    assert.deepEqual(await gateway.current(), { agentTemplate: DEFAULT_AGENT_TEMPLATE })
    await gateway.save({ enabled: false })
    assert.deepEqual((await store.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value, { enabled: false, agentTemplate: DEFAULT_AGENT_TEMPLATE })
  })

  it("rejects invalid agent templates", async () => {
    const gateway = options()
    await assert.rejects(gateway.save({ agentTemplate: "no-placeholder" }), /\{botId\}/)
    await assert.rejects(gateway.save({ agentTemplate: "a/b-{botId}" }), /may only use/)
    assert.equal(await options().current(), null)
  })

  it("requires a deployment session secret before a gateway is configured or used", async () => {
    for (const env of [{ MOYAI_AUTH_MODE: "dev" }, { MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: "too-short" }]) {
      const weak = loadConfig(env)
      const store = new MemoryStore()
      await assert.rejects(new A2AGatewayOptions(weak, store).save({ enabled: true }), /MOYAI_SESSION_SECRET/)
      assert.equal(await new A2AGatewayOptions(weak, store).current(), null)
      // Saved under a real secret, then the deployment fell back to a weak one.
      await new A2AGatewayOptions(config, store).save({ enabled: true })
      await assert.rejects(new A2AGatewayOptions(weak, store).current(), /MOYAI_SESSION_SECRET/)
    }
  })
})

describe("delegation assertions", () => {
  it("round-trips a signed assertion and rejects tampering and expiry", () => {
    const signed = signDelegation(config.sessionSecret, assertion)
    assert.deepEqual(verifyDelegation(config.sessionSecret, signed), { ...assertion, exp: signed.exp })
    assert.equal(verifyDelegation(config.sessionSecret, { ...signed, ownerId: "someone-else" }), null)
    assert.equal(verifyDelegation(config.sessionSecret, { ...signed, botId: "bot-3" }), null)
    assert.equal(verifyDelegation(config.sessionSecret, { ...signed, sig: signed.sig.slice(1) }), null)
    assert.equal(verifyDelegation("another-secret", signed), null)
    assert.equal(verifyDelegation(config.sessionSecret, "garbage"), null)
    const expired = signDelegation(config.sessionSecret, { ...assertion, exp: Math.floor(Date.now() / 1000) - 1 })
    assert.equal(verifyDelegation(config.sessionSecret, expired), null)
  })

  it("neither signs nor accepts assertions under the default or a short session secret", () => {
    const signed = signDelegation(config.sessionSecret, assertion)
    for (const weak of [loadConfig({ MOYAI_AUTH_MODE: "dev" }).sessionSecret, "too-short"]) {
      assert.throws(() => signDelegation(weak, assertion), /MOYAI_SESSION_SECRET/)
      // A signature that is valid for the weak key is still refused.
      const forged = { ...signed, sig: createHmac("sha256", `moyai-a2a-delegation-v1:${weak}`).update(JSON.stringify([
        signed.ownerId, signed.teamId, signed.botId, signed.parentSessionId, signed.parentRunId, signed.messageId, signed.exp,
      ])).digest("base64url") }
      assert.equal(verifyDelegation(weak, forged), null)
    }
  })
})

describe("sendGatewayDelegation", () => {
  const gateway = { agentTemplate: "moyai-{botId}" }
  const signed = signDelegation(config.sessionSecret, assertion)

  it("posts a message/send to the agent url and returns the created task", async () => {
    let seen: { url: string; init: RequestInit } | undefined
    const result = await sendGatewayDelegation(gateway, signed, "Review the schema", (async (url: unknown, init: RequestInit) => {
      seen = { url: String(url), init }
      return Response.json({ jsonrpc: "2.0", id: signed.messageId, result: { id: "sess-child", status: { state: "submitted" } } })
    }))
    assert.deepEqual(result, { taskId: "sess-child", state: "submitted" })
    assert.equal(seen?.url, "/a2a/moyai-bot-2")
    assert.equal(new Headers(seen?.init.headers).has("authorization"), false)
    const body = JSON.parse(String(seen?.init.body))
    assert.equal(body.method, "message/send")
    assert.equal(body.params.message.kind, "message")
    assert.equal(body.params.message.role, "user")
    assert.equal(body.params.message.messageId, signed.messageId)
    assert.deepEqual(body.params.message.metadata.moyaiDelegation, signed)
    assert.deepEqual(body.params.message.parts, [{ kind: "text", text: "Review the schema" }])
  })

  it("accepts the A2A 1.0 task envelope a gateway returns for agents pinned to 1.0", async () => {
    const result = await sendGatewayDelegation(gateway, signed, "x", (async () => Response.json({
      jsonrpc: "2.0", id: signed.messageId, result: { task: { id: "sess-child", status: { state: "TASK_STATE_INPUT_REQUIRED" } } },
    })))
    assert.deepEqual(result, { taskId: "sess-child", state: "input-required" })
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () =>
        Response.json({ jsonrpc: "2.0", id: 1, result: { message: { messageId: "m" } } }))),
      /unexpected response/,
    )
  })

  it("surfaces gateway refusals and transport failures", async () => {
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () =>
        Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "budget exceeded" } }))),
      /refused the delegation: budget exceeded/,
    )
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () => new Response("nope", { status: 503 }))),
      /HTTP 503/,
    )
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () => { throw new Error("connect ECONNREFUSED") })),
      /could not be reached/,
    )
  })
})

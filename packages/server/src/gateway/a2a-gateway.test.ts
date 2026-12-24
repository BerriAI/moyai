import { describe, it } from "node:test"
import assert from "node:assert/strict"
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

const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: "a2a-gateway-test-secret" })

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
  it("is unconfigured by default and round-trips url, template and sealed key", async () => {
    const gateway = options()
    assert.equal(await gateway.current(), null)
    const view = await gateway.view()
    assert.deepEqual(view, { url: null, agentTemplate: DEFAULT_AGENT_TEMPLATE, hasApiKey: false, updatedAt: null })

    const saved = await gateway.save({ url: "https://litellm.example.test/", agentTemplate: "team-{botId}", apiKey: "sk-secret" })
    assert.equal(saved.url, "https://litellm.example.test")
    assert.equal(saved.agentTemplate, "team-{botId}")
    assert.equal(saved.hasApiKey, true)
    assert.ok(saved.updatedAt)

    const effective = await gateway.current()
    assert.deepEqual(effective, { url: "https://litellm.example.test", agentTemplate: "team-{botId}", apiKey: "sk-secret" })

    // Partial update keeps the saved key and clears only what was asked.
    const kept = await gateway.save({ agentTemplate: null })
    assert.equal(kept.agentTemplate, DEFAULT_AGENT_TEMPLATE)
    assert.equal(kept.hasApiKey, true)
    const cleared = await gateway.save({ apiKey: null })
    assert.equal(cleared.hasApiKey, false)

    const reset = await gateway.reset()
    assert.equal(reset.url, null)
    assert.equal(await gateway.current(), null)
  })

  it("never stores the gateway key in plain text", async () => {
    const store = new MemoryStore()
    const gateway = new A2AGatewayOptions(config, store)
    await gateway.save({ url: "https://litellm.example.test", apiKey: "sk-very-secret" })
    const stored = JSON.stringify((await store.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value)
    assert.ok(!stored.includes("sk-very-secret"))
  })

  it("rejects invalid urls and agent templates", async () => {
    const gateway = options()
    for (const url of ["ftp://gw.example", "https://user:pass@gw.example", "https://gw.example?x=1", "not a url"]) {
      await assert.rejects(gateway.save({ url }), /HTTP or HTTPS base URL/)
    }
    await assert.rejects(gateway.save({ agentTemplate: "no-placeholder" }), /\{botId\}/)
    await assert.rejects(gateway.save({ agentTemplate: "a/b-{botId}" }), /may only use/)
    assert.equal(await options().current(), null)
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
})

describe("sendGatewayDelegation", () => {
  const gateway = { url: "https://litellm.example.test", agentTemplate: "moyai-{botId}", apiKey: "sk-key" }
  const signed = signDelegation(config.sessionSecret, assertion)

  it("posts a message/send to the agent url and returns the created task", async () => {
    let seen: { url: string; init: RequestInit } | undefined
    const result = await sendGatewayDelegation(gateway, signed, "Review the schema", (async (url: unknown, init: RequestInit) => {
      seen = { url: String(url), init }
      return Response.json({ jsonrpc: "2.0", id: signed.messageId, result: { id: "sess-child", status: { state: "submitted" } } })
    }) as typeof fetch)
    assert.deepEqual(result, { taskId: "sess-child", state: "submitted" })
    assert.equal(seen?.url, "https://litellm.example.test/a2a/moyai-bot-2")
    assert.equal((seen?.init.headers as Record<string, string>).authorization, "Bearer sk-key")
    const body = JSON.parse(String(seen?.init.body))
    assert.equal(body.method, "message/send")
    assert.equal(body.params.message.messageId, signed.messageId)
    assert.deepEqual(body.params.message.metadata.moyaiDelegation, signed)
    assert.deepEqual(body.params.message.parts, [{ kind: "text", text: "Review the schema" }])
  })

  it("surfaces gateway refusals and transport failures", async () => {
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () =>
        Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "budget exceeded" } })) as typeof fetch),
      /refused the delegation: budget exceeded/,
    )
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () => new Response("nope", { status: 503 })) as typeof fetch),
      /HTTP 503/,
    )
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () => { throw new Error("connect ECONNREFUSED") }) as typeof fetch),
      /could not be reached/,
    )
  })
})

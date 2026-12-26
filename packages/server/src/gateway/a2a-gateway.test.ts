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

  it("refuses a gateway whose saved key cannot be read instead of calling it without one", async () => {
    const store = new MemoryStore()
    await new A2AGatewayOptions(config, store).save({ url: "https://litellm.example.test", apiKey: "sk-secret" })
    const rotated = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: "a-different-session-secret-0123456789" })
    const gateway = new A2AGatewayOptions(rotated, store)
    assert.equal((await gateway.view()).hasApiKey, true)
    await assert.rejects(gateway.current(), /saved A2A gateway key cannot be read/)
  })

  it("requires a deployment session secret before a gateway is configured or used", async () => {
    for (const env of [{ MOYAI_AUTH_MODE: "dev" }, { MOYAI_AUTH_MODE: "dev", MOYAI_SESSION_SECRET: "too-short" }]) {
      const weak = loadConfig(env)
      const store = new MemoryStore()
      await assert.rejects(new A2AGatewayOptions(weak, store).save({ url: "https://litellm.example.test" }), /MOYAI_SESSION_SECRET/)
      assert.equal(await new A2AGatewayOptions(weak, store).current(), null)
      // A key is never sealed under a weak secret, with or without a URL.
      await assert.rejects(new A2AGatewayOptions(weak, store).save({ apiKey: "sk-gateway" }), /MOYAI_SESSION_SECRET/)
      await assert.rejects(new A2AGatewayOptions(weak, store).save({ url: "", apiKey: "sk-gateway" }), /MOYAI_SESSION_SECRET/)
      assert.equal((await new A2AGatewayOptions(weak, store).view()).hasApiKey, false)
      // Saved under a real secret, then the deployment fell back to a weak one.
      await new A2AGatewayOptions(config, store).save({ url: "https://litellm.example.test" })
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
    assert.equal(body.params.message.kind, "message")
    assert.equal(body.params.message.role, "user")
    assert.equal(body.params.message.messageId, signed.messageId)
    assert.deepEqual(body.params.message.metadata.moyaiDelegation, signed)
    assert.deepEqual(body.params.message.parts, [{ kind: "text", text: "Review the schema" }])
  })

  it("accepts the A2A 1.0 task envelope a gateway returns for agents pinned to 1.0", async () => {
    const result = await sendGatewayDelegation(gateway, signed, "x", (async () => Response.json({
      jsonrpc: "2.0", id: signed.messageId, result: { task: { id: "sess-child", status: { state: "TASK_STATE_INPUT_REQUIRED" } } },
    })) as typeof fetch)
    assert.deepEqual(result, { taskId: "sess-child", state: "input-required" })
    await assert.rejects(
      sendGatewayDelegation(gateway, signed, "x", (async () =>
        Response.json({ jsonrpc: "2.0", id: 1, result: { message: { messageId: "m" } } })) as typeof fetch),
      /unexpected response/,
    )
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

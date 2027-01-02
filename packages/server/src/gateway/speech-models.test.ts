import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { pickSpeechModels } from "@moyai/core"
import { LiteLLMGateway } from "./litellm.js"

const listed = ["anthropic/claude-haiku-5-5", "openai/gpt-realtime", "openai/gpt-realtime-2.1", "openai/gpt-realtime-2.1-mini",
  "openai/gpt-realtime-2025-08-28", "openai/gpt-realtime-translate", "openai/whisper-1", "openai/gpt-4o-mini-transcribe"]

it("picks the speech models from what the gateway lists", () => {
  assert.deepEqual(pickSpeechModels(listed), { talk: "openai/gpt-realtime-2.1", dictation: "openai/gpt-4o-mini-transcribe" })
  assert.deepEqual(pickSpeechModels(["gpt-realtime-2025-08-28", "gpt-realtime-mini", "whisper-1"]), { talk: "gpt-realtime-2025-08-28", dictation: "whisper-1" })
  assert.deepEqual(pickSpeechModels(["anthropic/claude-haiku-5-5"]), { talk: undefined, dictation: undefined })
  // The version decides, not the provider prefix in front of it.
  assert.equal(pickSpeechModels(["openai/gpt-realtime-2", "azure/gpt-realtime-2.1"]).talk, "azure/gpt-realtime-2.1")
})

/** A gateway that lists its models, mints a call secret for the deployment key and answers an offer only for that secret. */
async function gateway(t: TestContext, { models = 200, mint = 200 } = {}) {
  const seen: Array<{ path: string; authorization?: string; type?: string; body: string }> = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const keyed = request.headers.authorization === "Bearer deployment-key"
    seen.push({ path: request.url ?? "", authorization: request.headers.authorization, type: request.headers["content-type"], body: Buffer.concat(chunks).toString("latin1") })
    if (request.url === "/v1/models" && keyed) {
      response.writeHead(models, { "content-type": "application/json" }).end(JSON.stringify({ data: listed.map(id => ({ id })) }))
    } else if (request.url === "/v1/realtime/client_secrets" && keyed) {
      response.writeHead(mint, { "content-type": "application/json" }).end(JSON.stringify({ value: "one-call-secret" }))
    } else if (request.url === "/v1/realtime/calls" && request.headers.authorization === "Bearer one-call-secret") {
      response.writeHead(201, { "content-type": "application/sdp" }).end("v=0 answer")
    } else if (request.url === "/v1/audio/transcriptions" && keyed) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: " Run the auth tests. " }))
    } else response.writeHead(401).end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_KEY: "deployment-key",
    LITELLM_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  })
  return { litellm: new LiteLLMGateway(config), seen, config }
}

it("finds the speech models once and asks again after a failure", async t => {
  const working = await gateway(t)
  assert.deepEqual(await working.litellm.speechModels("user"), { talk: "openai/gpt-realtime-2.1", dictation: "openai/gpt-4o-mini-transcribe" })
  await working.litellm.speechModels("user")
  assert.equal(working.seen.length, 1)
  // Two lookups that overlap share one request and the same answer, also when it fails.
  const failing = await gateway(t, { models: 500 })
  assert.deepEqual(await Promise.all([failing.litellm.speechModels("user"), failing.litellm.speechModels("user")]), [{}, {}])
  assert.equal(failing.seen.length, 1)
  await failing.litellm.speechModels("user")
  assert.equal(failing.seen.length, 2)
})

it("asks again when the gateway key is replaced, which keeps the connection's revision", async t => {
  const { config, seen } = await gateway(t)
  const connection = { url: config.litellmApiUrl, token: "deployment-key", revision: "1" }
  const litellm = new LiteLLMGateway(config, undefined, { current: async () => connection } as unknown as ConstructorParameters<typeof LiteLLMGateway>[2])
  await litellm.speechModels("user")
  await litellm.speechModels("user")
  assert.equal(seen.length, 1)
  connection.token = "another-key"
  await litellm.speechModels("user")
  assert.equal(seen.length, 2)
})

it("opens a call with a secret minted by the deployment key, and only that secret", async t => {
  const { litellm, seen } = await gateway(t)
  assert.equal(await litellm.realtimeCall("user", "v=0 offer", { model: "openai/gpt-realtime-2.1" }), "v=0 answer")
  assert.deepEqual(seen.map(call => [call.path, call.authorization]), [
    ["/v1/realtime/client_secrets", "Bearer deployment-key"], ["/v1/realtime/calls", "Bearer one-call-secret"],
  ])
  assert.deepEqual(JSON.parse(seen[0].body), { session: { model: "openai/gpt-realtime-2.1" } })
  assert.equal(seen[1].body, "v=0 offer")
})

it("says the gateway refused the voice model without opening a call", async t => {
  const { litellm, seen } = await gateway(t, { mint: 403 })
  await assert.rejects(litellm.realtimeCall("user", "v=0 offer", {}), /refused the voice model/)
  assert.equal(seen.length, 1)
})

it("opens no call for someone who has already hung up", async t => {
  const { litellm, seen } = await gateway(t)
  await assert.rejects(litellm.realtimeCall("user", "v=0 offer", {}, AbortSignal.abort()))
  assert.deepEqual(seen.map(call => call.path), ["/v1/realtime/client_secrets"])
})

it("turns one recording into text", async t => {
  const { litellm, seen } = await gateway(t)
  assert.equal(await litellm.transcribe("user", "openai/gpt-4o-mini-transcribe", Buffer.from("opus bytes"), "audio/webm"), "Run the auth tests.")
  assert.match(seen[0].type ?? "", /^multipart\/form-data/)
  assert.match(seen[0].body, /name="model"\r\n\r\nopenai\/gpt-4o-mini-transcribe/)
  assert.match(seen[0].body, /filename="speech\.webm"\r\nContent-Type: audio\/webm/)
  assert.ok(seen[0].body.includes("opus bytes"))
})

it("stays off when the local gateway is turned off", async t => {
  const seen: string[] = []
  const server = createServer((request, response) => { seen.push(request.url ?? ""); response.writeHead(500).end() })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const litellm = new LiteLLMGateway(loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_LOCAL_WORKSPACE: "true", MOYAI_LOCAL_GATEWAY_ENABLED: "false",
    LITELLM_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  }))
  assert.deepEqual(await litellm.speechModels("user"), {})
  await assert.rejects(litellm.realtimeCall("user", "v=0 offer", {}), /turned off/)
  await assert.rejects(litellm.transcribe("user", "whisper-1", Buffer.from("audio"), "audio/webm"), /turned off/)
  assert.deepEqual(seen, [])
})

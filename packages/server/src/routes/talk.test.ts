import assert from "node:assert/strict"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { it, type TestContext } from "node:test"
import Fastify from "fastify"
import { TALK_SEND, TALK_STOP, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerTalkRoutes } from "./talk.js"

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

/** A gateway that mints a call secret for the deployment key and answers an offer only for that secret. */
async function setup(t: TestContext, { model = "openai/gpt-realtime", mint = 200 }: { model?: string; mint?: number } = {}) {
  const seen: Array<{ path: string; authorization?: string; body: string }> = []
  const gateway = createServer(async (request, response) => {
    const body = await read(request)
    seen.push({ path: request.url ?? "", authorization: request.headers.authorization, body })
    if (request.url === "/v1/realtime/client_secrets" && request.headers.authorization === "Bearer deployment-key") {
      response.writeHead(mint, { "content-type": "application/json" }).end(JSON.stringify({ value: "one-call-secret" }))
    } else if (request.url === "/v1/realtime/calls" && request.headers.authorization === "Bearer one-call-secret") {
      response.writeHead(201, { "content-type": "application/sdp" }).end("v=0 answer")
    } else response.writeHead(401).end()
  })
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  t.after(() => gateway.close())
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_KEY: "deployment-key",
    LITELLM_API_BASE: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`, MOYAI_TALK_MODEL: model,
  })
  const sessions: Record<string, Partial<Session>> = {
    mine: { id: "mine", userId: "user-dev", title: "Fix the \"auth\" test\n" },
    theirs: { id: "theirs", userId: "someone-else", title: "Private" },
    bot: { id: "bot", userId: "user-dev", title: "Triage", botId: "bot-1" },
  }
  const app = Fastify()
  t.after(() => app.close())
  registerTalkRoutes(app, config, { getSession: async id => (sessions[id] as Session | undefined) ?? null }, new LiteLLMGateway(config))
  const talk = (id: string, payload: object = { sdp: "v=0 offer" }) => app.inject({ method: "POST", url: `/api/sessions/${id}/talk`, payload })
  return { talk, seen }
}

it("answers an offer with a secret the browser never sees and a session it cannot change", async t => {
  const { talk, seen } = await setup(t)
  const response = await talk("mine")
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { sdp: "v=0 answer" })
  assert.equal(response.headers["cache-control"], "private, no-store")
  assert.deepEqual(seen.map(call => [call.path, call.authorization]), [
    ["/v1/realtime/client_secrets", "Bearer deployment-key"], ["/v1/realtime/calls", "Bearer one-call-secret"],
  ])
  const { session } = JSON.parse(seen[0].body)
  assert.equal(session.model, "openai/gpt-realtime")
  assert.equal(session.audio.output.voice, "cedar")
  assert.deepEqual(session.tools.map((tool: { name: string }) => tool.name), [TALK_SEND, TALK_STOP])
  // The title is quoted in the prompt, so it cannot close the quote or add lines.
  assert.match(session.instructions, /in the session "Fix the auth test"\./)
  assert.equal(seen[1].body, "v=0 offer")
})

it("refuses a teammate's session, a bot's session and anything but an offer", async t => {
  const { talk, seen } = await setup(t)
  for (const id of ["theirs", "bot", "missing"]) assert.equal((await talk(id)).statusCode, 404)
  // The app's error handler answers a rejected body with 400. Bare Fastify reports 500.
  assert.notEqual((await talk("mine", { sdp: "v=0", voice: "alloy" })).statusCode, 200)
  assert.equal(seen.length, 0)
})

it("stays off until a model is named", async t => {
  const { talk, seen } = await setup(t, { model: " " })
  assert.equal((await talk("mine")).statusCode, 404)
  assert.equal(seen.length, 0)
})

it("says the gateway refused the model without opening a call", async t => {
  const { talk, seen } = await setup(t, { mint: 403 })
  const response = await talk("mine")
  assert.equal(response.statusCode, 502)
  assert.match(response.json().message, /refused the voice model/)
  assert.equal(seen.length, 1)
})

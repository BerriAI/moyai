import assert from "node:assert/strict"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { it, type TestContext } from "node:test"
import rateLimit from "@fastify/rate-limit"
import Fastify from "fastify"
import { TALK_SEND, TALK_STOP, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerTalkRoutes } from "./talk.js"

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

const listed = ["anthropic/claude-haiku-5-5", "openai/gpt-realtime", "openai/gpt-realtime-2.1", "openai/gpt-realtime-2.1-mini",
  "openai/gpt-realtime-2025-08-28", "openai/gpt-realtime-translate", "openai/whisper-1", "openai/gpt-4o-mini-transcribe"]

/** A gateway that lists its models, mints a call secret for the deployment key and answers an offer only for that secret. */
async function setup(t: TestContext, { models = listed, mint = 200 }: { models?: string[]; mint?: number } = {}) {
  const seen: Array<{ path: string; authorization?: string; type?: string; body: Buffer }> = []
  const gateway = createServer(async (request, response) => {
    const body = await read(request)
    const keyed = request.headers.authorization === "Bearer deployment-key"
    if (request.url !== "/v1/models") seen.push({ path: request.url ?? "", authorization: request.headers.authorization, type: request.headers["content-type"], body })
    if (request.url === "/v1/models" && keyed) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map(id => ({ id })) }))
    } else if (request.url === "/v1/realtime/client_secrets" && keyed) {
      response.writeHead(mint, { "content-type": "application/json" }).end(JSON.stringify({ value: "one-call-secret" }))
    } else if (request.url === "/v1/realtime/calls" && request.headers.authorization === "Bearer one-call-secret") {
      response.writeHead(201, { "content-type": "application/sdp" }).end("v=0 answer")
    } else response.writeHead(401).end()
  })
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  t.after(() => gateway.close())
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_KEY: "deployment-key",
    LITELLM_API_BASE: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
  })
  const sessions: Record<string, Partial<Session>> = {
    mine: { id: "mine", userId: "user-dev", title: "Fix the \"auth\" test\n" },
    theirs: { id: "theirs", userId: "someone-else", title: "Private" },
    bot: { id: "bot", userId: "user-dev", title: "Triage", botId: "bot-1" },
  }
  const app = Fastify()
  t.after(() => app.close())
  // As the server registers it: off unless a route asks for a limit.
  await app.register(rateLimit, { global: false, max: 600, timeWindow: "1 minute" })
  registerTalkRoutes(app, config, { getSession: async id => (sessions[id] as Session | undefined) ?? null }, new LiteLLMGateway(config))
  const talk = (id?: string, payload: object = { sdp: "v=0 offer" }) =>
    app.inject({ method: "POST", url: id ? `/api/sessions/${id}/talk` : "/api/talk", payload })
  return { app, talk, seen }
}

it("offers speech only when the gateway has the models, with nothing configured", async t => {
  const speech = async (models?: string[]) => (await (await setup(t, { models })).app.inject({ url: "/api/speech" })).json()
  assert.deepEqual(await speech(), { talk: true, dictation: true })
  assert.deepEqual(await speech(["anthropic/claude-haiku-5-5", "openai/whisper-1"]), { talk: false, dictation: true })
})

it("answers an offer with a secret the browser never sees and a session it cannot change", async t => {
  const { talk, seen } = await setup(t)
  const response = await talk("mine")
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { sdp: "v=0 answer" })
  assert.equal(response.headers["cache-control"], "private, no-store")
  assert.deepEqual(seen.map(call => [call.path, call.authorization]), [
    ["/v1/realtime/client_secrets", "Bearer deployment-key"], ["/v1/realtime/calls", "Bearer one-call-secret"],
  ])
  const { session } = JSON.parse(seen[0].body.toString())
  assert.equal(session.model, "openai/gpt-realtime-2.1")
  assert.equal(session.audio.output.voice, "cedar")
  assert.deepEqual(session.tools.map((tool: { name: string }) => tool.name), [TALK_SEND, TALK_STOP])
  // The title is quoted in the prompt, so it cannot close the quote or add lines.
  assert.match(session.instructions, /in the session "Fix the auth test"\./)
  assert.equal(seen[1].body.toString(), "v=0 offer")
})

it("starts a call from Home before any session exists", async t => {
  const { talk, seen } = await setup(t)
  assert.equal((await talk()).statusCode, 200)
  assert.match(JSON.parse(seen[0].body.toString()).session.instructions, /starts a new session with the first request/)
})

it("refuses a teammate's session, a bot's session and anything but an offer", async t => {
  const { talk, seen } = await setup(t)
  for (const id of ["theirs", "bot", "missing"]) assert.equal((await talk(id)).statusCode, 404)
  // The app's error handler answers a rejected body with 400. Bare Fastify reports 500.
  assert.notEqual((await talk("mine", { sdp: "v=0", voice: "alloy" })).statusCode, 200)
  assert.equal(seen.length, 0)
})

it("says so when the gateway has no voice model or refuses it", async t => {
  const none = await setup(t, { models: ["anthropic/claude-haiku-5-5"] })
  assert.equal((await none.talk("mine")).statusCode, 404)
  assert.equal(none.seen.length, 0)
  const refused = await setup(t, { mint: 403 })
  const response = await refused.talk("mine")
  assert.equal(response.statusCode, 502)
  assert.match(response.json().message, /refused the voice model/)
  assert.equal(refused.seen.length, 1)
})

it("limits how often and how much a person can send to open a call", async t => {
  const { talk, seen } = await setup(t)
  // An offer longer than any real one is refused before the gateway is asked.
  assert.notEqual((await talk("mine", { sdp: "v".repeat(20001) })).statusCode, 200)
  assert.equal((await talk("mine", { sdp: "v".repeat(40000) })).statusCode, 413)
  assert.equal(seen.length, 0)
  const statuses = []
  for (let call = 0; call < 21; call++) statuses.push((await talk("mine")).statusCode)
  assert.equal(statuses.filter(status => status === 200).length, 18)
  assert.deepEqual(statuses.slice(18), [429, 429, 429])
})

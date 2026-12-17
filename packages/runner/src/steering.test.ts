import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema } from "@moyai/shared"
import Fastify from "fastify"
import { AcpBridge } from "./acp-bridge.js"
import { registerSteering, TurnSteering } from "./steering.js"

for (const images of [false, true]) test(`ACP negotiates image inputs (${images}) and hands a racing correction back to the host`, { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-steering-"))
  const path = process.env.PATH
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    process.env.PATH = path
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, "moyai-custom-acp"), `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let promptId
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") return send({ id, result: {
    protocolVersion: params.protocolVersion, agentCapabilities: { promptCapabilities: { image: ${images} } }, _meta: { steering: { supported: true } },
  } })
  if (method === "session/new") return send({ id, result: { sessionId: "native" } })
  if (method === "session/prompt" || method === "_session/steering") {
    const expected = ${images} && params.prompt[0].text !== "late"
    if (expected !== (params.prompt[1]?.type === "image" && params.prompt[1]?.mimeType === "image/png")) {
      return send({ id, error: { code: -32602, message: "Unexpected content" } })
    }
  }
  if (method === "session/prompt") {
    promptId = id
    const emit = update => send({ method: "session/update", params: { sessionId: "native", update } })
    const message = (text, messageId) => emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId })
    message("I'm ", "first")
    message("working.", "first")
    message("A separate note.", "second")
    emit({ sessionUpdate: "tool_call", toolCallId: "lookup", title: "private call", kind: "read" })
    emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private thoughts" } })
    emit({ sessionUpdate: "tool_call_update", toolCallId: "lookup", status: "completed", rawOutput: "private result" })
    message("Done.")
    return
  }
  if (method !== "_session/steering") return send({ id, result: {} })
  const valid = params.sessionId === "native" && params.prompt[0].type === "text"
    && params._meta?.steering?.idleBehavior === "promptRequired"
  const text = params.prompt[0].text
  if (text === "late") send({ id: promptId, result: { stopReason: "end_turn" } })
  send({ id, result: { outcome: !valid ? "invalid" : text === "update" ? "injected" : "promptRequired" } })
})
`, { mode: 0o700 })
  process.env.PATH = root + delimiter + path
  const req = RunnerTurnRequestSchema.parse({
    sessionId: "session", runId: "run", writerEpoch: 1, prompt: "begin", modelId: "example", streamMessages: true,
    harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
    gatewayBaseUrl: "https://gateway.example.test", gatewayApiKey: randomUUID(),
    attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
  })
  const inputImages = [{ type: "image" as const, mimeType: "image/png", data: Buffer.from("sample").toString("base64") }]
  const steering = new TurnSteering(req, async prompt => ({ prompt, inputImages }))
  let ready!: () => void
  const streaming = new Promise<void>(resolve => { ready = resolve })
  const messages: string[] = []
  const running = new AcpBridge().runTurn({ ...req, steering, inputImages }, root, controller.signal, event => {
    if (event.type === "message") messages.push(event.text)
    if (event.type === "tool_result") ready()
  })
  await Promise.race([streaming, running])
  assert.deepEqual(messages, ["I'm working.", "A separate note."])
  assert.equal(await steering.submit("1", "update", { messageId: "msg", files: [{ id: "F" }] }), "injected")
  assert.equal(await steering.submit("2", "late"), "promptRequired")
  await running
  assert.deepEqual(messages, ["I'm working.", "A separate note.", "Done."])
  assert.equal(await steering.submit("3", "after"), "promptRequired")
})

for (const harnessId of ["claude-code", "codex"]) test(`steering asks only the Claude adapter to background foreground tasks (${harnessId})`, { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-steering-"))
  const path = process.env.PATH
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    process.env.PATH = path
    await rm(root, { recursive: true, force: true })
  })
  const harness = DEFAULT_HARNESSES.find(h => h.id === harnessId)!
  // The patched Claude adapter is asked to background blocking foreground
  // tasks so the steer reaches the model mid-command; Codex keeps its own
  // steering timing and must see the request unchanged.
  const expectForegroundTasks = harnessId === "claude-code" ? "background" : "undefined"
  await writeFile(join(root, harness.command), `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let promptId
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === "initialize") return send({ id, result: {
    protocolVersion: params.protocolVersion, agentCapabilities: {}, _meta: { steering: { supported: true } },
  } })
  if (method === "session/new") return send({ id, result: { sessionId: "native" } })
  if (method === "session/prompt") {
    promptId = id
    const emit = update => send({ method: "session/update", params: { sessionId: "native", update } })
    emit({ sessionUpdate: "tool_call", toolCallId: "cmd", title: "run command", kind: "execute" })
    emit({ sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed", rawOutput: "ran" })
    return
  }
  if (method !== "_session/steering") return send({ id, result: {} })
  const steering = params._meta?.steering
  const valid = steering?.idleBehavior === "promptRequired"
    && String(steering?.foregroundTasks) === ${JSON.stringify(expectForegroundTasks)}
  send({ id, result: { outcome: valid ? "injected" : "invalid" } })
  send({ id: promptId, result: { stopReason: "end_turn" } })
})
`, { mode: 0o700 })
  process.env.PATH = root + delimiter + path
  const req = RunnerTurnRequestSchema.parse({
    sessionId: "session", runId: "run", writerEpoch: 1, prompt: "begin", modelId: "example", streamMessages: true,
    harness,
    gatewayBaseUrl: "https://gateway.example.test", gatewayApiKey: randomUUID(),
    attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "session",
      "x-moyai-run-id": "run", "x-moyai-harness-id": harness.id },
  })
  const steering = new TurnSteering(req)
  const bridge = new AcpBridge()
  t.after(() => bridge.close())
  let ready!: () => void
  const streaming = new Promise<void>(resolve => { ready = resolve })
  const running = bridge.runTurn({ ...req, steering }, root, controller.signal, event => {
    if (event.type === "tool_result") ready()
  })
  await Promise.race([streaming, running])
  assert.equal(await steering.submit("1", "update"), "injected")
  await running
})

test("steering is bound to an active turn and retries share the same adapter result", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const turn = { runId: "run", writerEpoch: 2, sessionId: "session", steeringKey: randomUUID() }
  const input = new TurnSteering(turn)
  registerSteering(app, () => input)
  const submit = (change = {}, key = turn.steeringKey, runId = "run") => app.inject({
    method: "POST", url: `/turns/${runId}/steer`, headers: { "x-moyai-steering": key },
    payload: { sessionId: turn.sessionId, writerEpoch: 2, text: "update", operationKey: "reply", ...change },
  })
  assert.equal((await submit({}, randomUUID())).statusCode, 403)
  assert.equal((await submit({}, turn.steeringKey, "other")).statusCode, 403)
  assert.equal((await submit({ writerEpoch: 1 })).statusCode, 409)
  assert.equal((await submit({ sessionId: "other" })).statusCode, 409)
  assert.equal((await submit({ modelId: "different" })).statusCode, 400)
  assert.equal((await submit()).json().outcome, "pending")
  const calls: string[] = []
  input.connect(async text => { calls.push(text); return { outcome: "injected" } })
  const replies = await Promise.all([submit(), submit()])
  assert.deepEqual(replies.map(r => r.json().outcome), ["injected", "injected"])
  assert.equal((await submit({ text: "changed" })).json().outcome, "uncertain")
  await input.disconnect()
  assert.equal((await submit()).json().outcome, "injected")
  assert.equal((await submit({ operationKey: "late" })).json().outcome, "promptRequired")
  assert.deepEqual(calls, ["update"])
})

test("only an explicit idle result can fall back to a normal prompt", async () => {
  const input = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 })
  input.connect(async () => ({ outcome: "promptRequired" }))
  assert.equal(await input.submit("idle", "text"), "promptRequired")
  input.connect(async () => ({ outcome: "unknown" }))
  assert.equal(await input.submit("unknown", "text"), "uncertain")
  input.connect(async () => { throw new Error("Disconnected") })
  assert.equal(await input.submit("lost", "text"), "uncertain")
  await input.disconnect()
  assert.equal(await input.submit("lost", "text"), "uncertain")
})

test("an adapter without live input stays busy until the turn ends", async () => {
  const input = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 })
  assert.equal(await input.submit("reply", "update"), "pending")
  await input.disconnect()
  assert.equal(await input.submit("reply", "update"), "promptRequired")
})

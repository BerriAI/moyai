// The process behind fakeHarness(): an ACP agent that replays a script.
import { Readable, Writable } from "node:stream"
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { FakeRequest, FakeTurn } from "./testing.js"

// The folder fakeHarness() made: the script, how far it has played, and the log the test reads.
const dir = process.argv[2]!
const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8")) as { turns: FakeTurn[]; models?: string[] }
const state = {
  nextTurn(): FakeTurn | undefined {
    // Creating a file that must not exist is atomic, so two processes never claim the same turn.
    for (let index = 0; index < script.turns.length; index++) {
      try {
        writeFileSync(join(dir, `turn-${index}.claimed`), "", { flag: "wx" })
        return script.turns[index]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
    }
    return undefined
  },
  record(method: FakeRequest["method"], params: unknown): void {
    appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify({ method, params })}\n`)
  },
}
state.record("launch", { pid: process.pid, cwd: process.cwd(), gateway: process.env.OPENAI_BASE_URL ?? null, model: process.env.MOYAI_MODEL_ID ?? null })

// The selected model is kept in a file, so a session loaded into a new process still shows it.
const selectedModel = join(dir, "model")
function configOptions() {
  const models = script.models ?? []
  if (models.length === 0) return {}
  const currentValue = existsSync(selectedModel) ? readFileSync(selectedModel, "utf8") : models[0]!
  const options = models.map(value => ({ value, name: value }))
  return { configOptions: [{ id: "model", name: "Model", category: "model", type: "select" as const, currentValue, options }] }
}
let cancelled = false

const connection = agent({ name: "moyai-fake-harness" })
  .onRequest(methods.agent.initialize, ({ params }) => {
    state.record("initialize", params)
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }
  })
  // A later turn can come to a new process with the earlier session id. The script carries on from the next turn.
  .onRequest(methods.agent.session.load, ({ params }) => {
    state.record("session/load", params)
    return configOptions()
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    state.record("session/new", params)
    return { sessionId: "fake-session", ...configOptions() }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    state.record("session/set_config_option", params)
    if (params.configId === "model" && typeof params.value === "string") writeFileSync(selectedModel, params.value)
    return { configOptions: configOptions().configOptions ?? [] }
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    state.record("session/cancel", params)
    cancelled = true
  })
  .onRequest("session/set_model", params => params, ({ params }) => {
    state.record("session/set_model", params)
    return {}
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    state.record("session/prompt", params)
    const turn = state.nextTurn()
    if (!turn) throw RequestError.internalError(undefined, "The fake harness has no scripted turn left for this prompt")
    cancelled = false
    for (const step of turn.steps ?? []) {
      // Let a cancel that is on its way arrive, then stop the way a real harness does.
      await new Promise(resolve => setImmediate(resolve))
      if (cancelled) return { stopReason: "cancelled" as const }
      if (typeof step === "object" && "requestPermission" in step) {
        const answer = await client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId, ...step.requestPermission,
        })
        state.record("permission", answer)
        continue
      }
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: typeof step === "string"
          ? { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step } }
          : step,
      })
    }
    // Real adapters put the cause in data.details.
    if (turn.error) throw RequestError.internalError({ details: turn.error })
    return { stopReason: turn.stopReason ?? "end_turn" }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))

await connection.closed

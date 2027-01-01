// The process behind fakeHarness(): an ACP agent that replays a script.
import { Readable, Writable } from "node:stream"
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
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

const connection = agent({ name: "moyai-fake-harness" })
  .onRequest(methods.agent.initialize, ({ params }) => {
    state.record("initialize", params)
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }
  })
  // A later turn can come to a new process with the earlier session id. The script carries on from the next turn.
  .onRequest(methods.agent.session.load, ({ params }) => {
    state.record("session/load", params)
    return {}
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    state.record("session/new", params)
    const [currentValue, ...rest] = script.models ?? []
    if (currentValue === undefined) return { sessionId: "fake-session" }
    const options = [currentValue, ...rest].map(value => ({ value, name: value }))
    return {
      sessionId: "fake-session",
      configOptions: [{ id: "model", name: "Model", category: "model", type: "select" as const, currentValue, options }],
    }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    state.record("session/set_config_option", params)
    return { configOptions: [] }
  })
  .onRequest("session/set_model", params => params, ({ params }) => {
    state.record("session/set_model", params)
    return {}
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    state.record("session/prompt", params)
    const turn = state.nextTurn()
    if (!turn) throw RequestError.internalError(undefined, "The fake harness has no scripted turn left for this prompt")
    for (const step of turn.steps ?? []) {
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

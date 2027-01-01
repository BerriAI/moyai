// The process behind fakeHarness(): an ACP agent that replays a script.
import { Readable, Writable } from "node:stream"
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { FakeRequest, FakeTurn } from "./testing.js"

// The folder fakeHarness() made: the script, how far it has played, and the log the test reads.
const dir = process.argv[2]!
const cursor = join(dir, "cursor")
const state = {
  nextTurn(): FakeTurn | undefined {
    const turns = JSON.parse(readFileSync(join(dir, "turns.json"), "utf8")) as FakeTurn[]
    const index = existsSync(cursor) ? Number(readFileSync(cursor, "utf8")) : 0
    writeFileSync(cursor, String(index + 1))
    return turns[index]
  },
  record(method: FakeRequest["method"], params: unknown): void {
    appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify({ method, params })}\n`)
  },
}
state.record("launch", { pid: process.pid, cwd: process.cwd(), gateway: process.env.MOYAI_LITELLM_BASE_URL ?? null })

const connection = agent({ name: "moyai-fake-harness" })
  .onRequest(methods.agent.initialize, ({ params }) => {
    state.record("initialize", params)
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    state.record("session/new", params)
    return { sessionId: "fake-session" }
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

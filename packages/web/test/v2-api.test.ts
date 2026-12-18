import assert from "node:assert/strict"
import test from "node:test"
import { startBacklogTask } from "../src/v2-api"

const draft = {
  content: "Review @docs",
  mentions: [{ kind: "connector" as const, name: "docs", start: 7 }],
}

test("starting a backlog task sends a model only when specified", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({}))
  await startBacklogTask("task", draft, "selected-model")
  await startBacklogTask("task", draft)

  assert.deepEqual(fetch.mock.calls.map(call => {
    const [path, init] = call.arguments
    return [path, init?.method, JSON.parse(String(init?.body))]
  }), [
    ["/api/sessions/task/messages", "POST", { ...draft, modelId: "selected-model", operationKey: "board-start-task" }],
    ["/api/sessions/task/messages", "POST", { ...draft, operationKey: "board-start-task" }],
  ])
})

test("starting a backlog task propagates a rejected model selection", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Model unavailable" }, { status: 400 }))
  await assert.rejects(startBacklogTask("task", draft, "unavailable-model"), {
    message: "Model unavailable", status: 400,
  })
})

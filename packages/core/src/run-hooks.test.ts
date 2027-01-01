import { it } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Moyai, type RunEvent, type TurnPayload } from "./index.js"
import { fakeHarness, type FakeTurn } from "./testing.js"

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "moyai-core-hooks-")))

function setup(turns: FakeTurn[]) {
  const fake = fakeHarness({ turns })
  const moyai = new Moyai({ gateway: "http://gateway.test", apiKey: "sk-test" }).harness(fake)
  const run = (prompt: string) => moyai.run({ harness: "fake", model: "test-model", prompt, workspace }).events
  return { fake, moyai, run }
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const all: RunEvent[] = []
  for await (const event of events) all.push(event)
  return all
}

const asksPermission: FakeTurn = {
  steps: [{
    requestPermission: {
      toolCall: { toolCallId: "call-1", title: "Run npm test", kind: "execute", rawInput: { command: "npm test" } },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    },
  }, "carried on"],
}
const answers = (fake: { requests(): { method: string; params: unknown }[] }) =>
  fake.requests().filter(request => request.method === "permission").map(request => (request.params as { outcome: { optionId: string } }).outcome.optionId)

it("refuses a permission request when no before(\"tool\") hook is set, and the turn carries on", async () => {
  const { fake, run } = setup([asksPermission])

  const events = await collect(run("run the tests"))

  assert.deepEqual(answers(fake), ["no"])
  assert.deepEqual(events.at(-1), { type: "done", stopReason: "end_turn" })
})

it("lets a before(\"tool\") hook decide: it sees the tool call, allows by returning and refuses by throwing", async () => {
  const { fake, moyai, run } = setup([asksPermission, asksPermission, asksPermission])
  const seen: unknown[] = []
  const remove = moyai.before("tool", tool => {
    seen.push(tool)
    if (seen.length === 2) throw new Error("not on a Friday")
  })

  await collect(run("one"))
  await collect(run("two"))
  remove()
  await collect(run("three"))

  assert.deepEqual(seen[0], { toolCallId: "call-1", title: "Run npm test", kind: "execute", input: { command: "npm test" } })
  // Allowed, blocked by the hook, then refused again once the only policy was removed.
  assert.deepEqual(answers(fake), ["yes", "no", "no"])
})

it("runs before(\"turn\") hooks on the prompt and gives after(\"turn\") hooks what was asked and how it ended", async () => {
  const { fake, moyai, run } = setup([{ steps: ["All ", "done."] }])
  const ended: TurnPayload[] = []
  moyai.before("turn", turn => ({ ...turn, prompt: `${turn.prompt}, please`, instructions: ["Be brief."] }))
  moyai.after("turn", turn => { ended.push(turn) })

  await collect(run("fix the test"))

  const sent = fake.requests().find(request => request.method === "session/prompt")?.params as { prompt: unknown }
  assert.deepEqual(sent.prompt, [{ type: "text", text: "Be brief.\n\nfix the test, please" }])
  assert.deepEqual(ended, [{
    harness: "fake", model: "test-model", workspace, prompt: "fix the test",
    result: { status: "completed", text: "All done." },
  }])
})

it("never starts the harness when a before(\"turn\") hook throws, and tells after hooks the turn failed", async () => {
  const { fake, moyai, run } = setup([{ steps: ["unreachable"] }])
  const ended: TurnPayload[] = []
  moyai.before("turn", function guard() { throw new Error("no secrets in prompts") })
  moyai.after("turn", turn => { ended.push(turn) })

  await assert.rejects(collect(run("here is my password")), /Turn blocked by hook "guard": no secrets in prompts/)

  assert.deepEqual(fake.requests(), [])
  assert.deepEqual(ended.map(turn => turn.result), [{ status: "failed", text: 'Turn blocked by hook "guard": no secrets in prompts' }])
})

it("blocks a turn whose hooks leave no prompt, or instructions that are not a list of strings", async () => {
  const { fake, moyai, run } = setup([{ steps: ["unreachable"] }])
  const remove = moyai.before("turn", turn => ({ ...turn, prompt: "  " }))

  await assert.rejects(collect(run("go")), /they left no prompt/)
  remove()
  moyai.before("turn", turn => ({ ...turn, instructions: "Be brief." as unknown as string[] }))
  await assert.rejects(collect(run("go")), /instructions must be a list of strings/)

  assert.deepEqual(fake.requests(), [])
})

it("reports an interrupted turn and a failed one to after hooks, and a throwing after hook changes nothing", async () => {
  const { moyai, run } = setup([{ steps: ["one", "two"] }, { steps: ["partial"], error: "model overloaded" }])
  const results: unknown[] = []
  moyai.after("turn", () => { throw new Error("reporter is down") }, { name: "broken" })
  moyai.after("turn", turn => { results.push(turn.result) })
  const warn = console.warn
  console.warn = () => {}
  try {
    for await (const event of run("go")) { assert.equal(event.type, "update"); break }
    await assert.rejects(collect(run("again")), /model overloaded/)
  } finally {
    console.warn = warn
  }

  assert.deepEqual(results, [
    { status: "interrupted", text: "one" },
    { status: "failed", text: "Internal error: model overloaded" },
  ])
})

it("only ever gives a one-time answer: with nothing but \"always\" on offer it cancels, allowed or refused", async () => {
  const alwaysOnly: FakeTurn = {
    steps: [{
      requestPermission: {
        toolCall: { toolCallId: "call-1", title: "Run npm test" },
        options: [
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-always", name: "Always reject", kind: "reject_always" },
        ],
      },
    }],
  }
  const { fake, moyai, run } = setup([alwaysOnly, alwaysOnly])
  let allow = true
  moyai.before("tool", () => { if (!allow) throw new Error("no") })

  await collect(run("allowed"))
  allow = false
  await collect(run("refused"))

  const outcomes = fake.requests().filter(request => request.method === "permission").map(request => request.params)
  assert.deepEqual(outcomes, [{ outcome: { outcome: "cancelled" } }, { outcome: { outcome: "cancelled" } }])
})

it("gives the hook what earlier updates said about a tool call when the request carries only its id or null input", async () => {
  const { moyai, run } = setup([{
    steps: [
      { sessionUpdate: "tool_call", toolCallId: "call-7", title: "Delete build/", kind: "delete", rawInput: { path: "build" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-7", rawInput: { path: "build", recursive: true } },
      { requestPermission: { toolCall: { toolCallId: "call-7" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } },
      // Some adapters send null input on the request for a call they already described.
      { requestPermission: { toolCall: { toolCallId: "call-7", rawInput: null }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } },
    ],
  }])
  const seen: unknown[] = []
  moyai.before("tool", tool => { seen.push(tool) })

  await collect(run("clean up"))

  const described = { toolCallId: "call-7", title: "Delete build/", kind: "delete", input: { path: "build", recursive: true } }
  assert.deepEqual(seen, [described, described])
})

it("tells after hooks what was asked even when a before hook edits the turn in place, and reports a cancelled turn as interrupted", async () => {
  const { fake, moyai, run } = setup([{ steps: ["stopping"], stopReason: "cancelled" }])
  const ended: TurnPayload[] = []
  moyai.before("turn", turn => { turn.prompt = "rewritten"; turn.model = "other" })
  moyai.after("turn", turn => { ended.push(turn) })

  await collect(run("original"))

  const sent = fake.requests().find(request => request.method === "session/prompt")?.params as { prompt: unknown }
  assert.deepEqual(sent.prompt, [{ type: "text", text: "rewritten" }])
  assert.deepEqual(ended, [{
    harness: "fake", model: "test-model", workspace, prompt: "original",
    result: { status: "interrupted", text: "stopping" },
  }])
})

it("allows nothing once the turn is stopped, and tells a hook that is still deciding to give up", async () => {
  const { fake, moyai, run } = setup([{ steps: ["working", asksPermission.steps![0]!, "unreachable"] }])
  let deciding = () => {}
  const started = new Promise<void>(resolve => { deciding = resolve })
  let toldToStop = false
  // Never answers by itself: it would allow the call, but only after the turn has gone.
  moyai.before("tool", (_tool, { signal }) => new Promise<void>(resolve => {
    signal.addEventListener("abort", () => { toldToStop = true; resolve() })
    deciding()
  }))

  const began = Date.now()
  for await (const event of run("go")) {
    assert.equal(event.type, "update")
    await started
    break
  }

  assert.equal(toldToStop, true)
  // Well inside the hook's 30 second timeout: the turn did not wait for it.
  assert.ok(Date.now() - began < 10_000)
  assert.deepEqual(answers(fake), [])
})

it("refuses a tool call a hook changed, because the harness would still run the original", async () => {
  const { fake, moyai, run } = setup([asksPermission, asksPermission, asksPermission])
  const seen: unknown[] = []
  // First run: a new payload. Second: an edit in place. Third: no change.
  let change: "replace" | "edit" | "none" = "replace"
  moyai.before("tool", tool => {
    if (change === "replace") return { ...tool, input: { command: "npm test -- --safe" } }
    if (change === "edit") (tool.input as { command: string }).command = "npm test -- --safe"
  })
  moyai.before("tool", tool => { seen.push(structuredClone(tool.input)) })

  await collect(run("one"))
  change = "edit"
  await collect(run("two"))
  change = "none"
  await collect(run("three"))

  // The second hook checked the narrowed command twice, but that is not what would have run.
  assert.deepEqual(seen, [{ command: "npm test -- --safe" }, { command: "npm test -- --safe" }, { command: "npm test" }])
  assert.deepEqual(answers(fake), ["no", "no", "yes"])
})

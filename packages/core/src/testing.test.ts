import { it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { Readable, Writable } from "node:stream"
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk"
import { fakeHarness, type FakeHarness } from "./testing.js"

/** Starts the fake the way any ACP client would, sends one prompt and returns what came back. */
async function prompt(fake: FakeHarness, text: string, model?: string) {
  const child = spawn(fake.launch.executable, fake.launch.args, { stdio: ["pipe", "pipe", "inherit"] })
  const updates: SessionUpdate[] = []
  const connection = client({ name: "test" })
    .onNotification(methods.client.session.update, ({ params }) => { updates.push(params.update) })
    .onRequest(methods.client.session.requestPermission, ({ params }) =>
      ({ outcome: { outcome: "selected" as const, optionId: params.options[0]!.optionId } }))
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
  try {
    await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId, configOptions } = await connection.agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
    const option = configOptions?.find(candidate => candidate.category === "model")
    if (model && option) await connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value: model })
    const { stopReason } = await connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] })
    return { updates, stopReason }
  } finally {
    connection.close()
    child.kill()
  }
}

const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })

it("replays a scripted turn over ACP in order and records what it was asked", async () => {
  const toolCall = { sessionUpdate: "tool_call" as const, toolCallId: "call-1", title: "Read README.md", status: "completed" as const }
  const fake = fakeHarness({ turns: [{ steps: ["Hel", "lo", toolCall], stopReason: "max_tokens" }] })

  assert.deepEqual(await prompt(fake, "say hello"), { updates: [text("Hel"), text("lo"), toolCall], stopReason: "max_tokens" })

  assert.equal(fake.id, "fake")
  assert.deepEqual(fake.requests().map(request => request.method), ["launch", "initialize", "session/new", "session/prompt"])
  assert.deepEqual((fake.requests().at(-1)!.params as { prompt: unknown }).prompt, [{ type: "text", text: "say hello" }])
})

it("plays the next turn for each new process and fails a prompt past the last turn", async () => {
  const fake = fakeHarness({ id: "two-turns", turns: [{ steps: ["first"] }, { steps: ["second"] }] })

  assert.deepEqual(await prompt(fake, "one"), { updates: [text("first")], stopReason: "end_turn" })
  assert.deepEqual(await prompt(fake, "two"), { updates: [text("second")], stopReason: "end_turn" })
  await assert.rejects(prompt(fake, "three"), /no scripted turn left/)
})

it("asks for permission, records the answer, and fails a turn scripted to fail", async () => {
  const options = [{ optionId: "yes", name: "Allow", kind: "allow_once" as const }]
  const fake = fakeHarness({
    turns: [
      { steps: [{ requestPermission: { toolCall: { toolCallId: "call-1", title: "Run npm test" }, options } }, "ran it"] },
      { steps: ["partial"], error: "model overloaded" },
    ],
  })

  assert.deepEqual((await prompt(fake, "run the tests")).updates, [text("ran it")])
  assert.deepEqual(fake.requests().find(request => request.method === "permission")?.params, { outcome: { outcome: "selected", optionId: "yes" } })
  await assert.rejects(prompt(fake, "again"), error => (error as { data?: { details?: string } }).data?.details === "model overloaded")
})

it("gives two processes prompted at once different turns", async () => {
  const fake = fakeHarness({ turns: [{ steps: ["first"] }, { steps: ["second"] }] })

  const replies = await Promise.all([prompt(fake, "one"), prompt(fake, "two")])

  assert.deepEqual(replies.map(reply => reply.updates).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [[text("first")], [text("second")]])
})

it("offers a model option when given models and records the one the client selects", async () => {
  const fake = fakeHarness({ turns: [{ steps: ["ok"] }], models: ["small", "large"] })

  await prompt(fake, "go", "large")

  const selected = fake.requests().find(request => request.method === "session/set_config_option")
  assert.deepEqual(selected?.params, { sessionId: "fake-session", configId: "model", value: "large" })
})

it("removes its temporary files on close", () => {
  const fake = fakeHarness({ turns: [] })
  const dir = fake.launch.args.at(-1)!
  assert.equal(existsSync(dir), true)

  fake.close()

  assert.equal(existsSync(dir), false)
  assert.deepEqual(fake.requests(), [])
})

it("restores a session in a new process and plays the next turn there", async () => {
  const fake = fakeHarness({ turns: [{ steps: ["first"] }, { steps: ["second"] }] })
  await prompt(fake, "one")

  const child = spawn(fake.launch.executable, fake.launch.args, { stdio: ["pipe", "pipe", "inherit"] })
  const updates: SessionUpdate[] = []
  const connection = client({ name: "test" })
    .onNotification(methods.client.session.update, ({ params }) => { updates.push(params.update) })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
  try {
    const { agentCapabilities } = await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    assert.equal(agentCapabilities?.loadSession, true)
    await connection.agent.request(methods.agent.session.load, { sessionId: "fake-session", cwd: process.cwd(), mcpServers: [] })
    await connection.agent.request(methods.agent.session.prompt, { sessionId: "fake-session", prompt: [{ type: "text", text: "two" }] })
  } finally {
    connection.close()
    child.kill()
  }

  assert.deepEqual(updates, [text("second")])
  assert.equal(fake.requests().some(request => request.method === "session/load"), true)
})

it("keeps one exit listener however many fakes are opened and closed", () => {
  const before = process.listenerCount("exit")
  for (let count = 0; count < 20; count++) fakeHarness({ turns: [] }).close()
  assert.ok(process.listenerCount("exit") <= before + 1)
})

import { it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Moyai, type RunEvent } from "./index.js"
import { fakeHarness, type FakeTurn } from "./testing.js"

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "moyai-core-test-")))

const gateway = { gateway: "http://gateway.test", apiKey: "sk-test" }

function setup(turns: FakeTurn[], models?: string[]) {
  const fake = fakeHarness({ turns, models })
  const moyai = new Moyai(gateway).harness(fake)
  const run = (prompt: string) => moyai.run({ harness: "fake", model: "test-model", prompt, workspace }).events
  return { fake, run }
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const all: RunEvent[] = []
  for await (const event of events) all.push(event)
  return all
}

async function waitForExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { process.kill(pid, 0) } catch { return }
    await delay(25)
  }
  assert.fail(`harness process ${pid} is still running`)
}

it("runs one turn with no server and streams the harness's updates in order, then done", async () => {
  const toolCall = { sessionUpdate: "tool_call" as const, toolCallId: "call-1", title: "Read README.md", status: "completed" as const }
  const { fake, run } = setup([{ steps: ["Hel", "lo", toolCall, "."] }])

  const events = await collect(run("say hello"))

  const text = (value: string) => ({ type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } })
  assert.deepEqual(events, [
    text("Hel"), text("lo"), { type: "update", update: toolCall }, text("."),
    { type: "done", stopReason: "end_turn" },
  ])

  // The harness got the workspace, the gateway, the model and the prompt.
  const asked = Object.fromEntries(fake.requests().map(request => [request.method, request.params]))
  assert.deepEqual(asked.launch, { pid: (asked.launch as { pid: number }).pid, cwd: workspace, gateway: "http://gateway.test/v1", model: "test-model" })
  assert.equal((asked["session/new"] as { cwd: string }).cwd, workspace)
  assert.equal((asked["session/set_model"] as { modelId: string }).modelId, "test-model")
  assert.deepEqual((asked["session/prompt"] as { prompt: unknown }).prompt, [{ type: "text", text: "say hello" }])
})

it("keeps a long stream in order", async () => {
  const steps = Array.from({ length: 300 }, (_, index) => `chunk-${index} `)
  const { run } = setup([{ steps }])

  const events = await collect(run("go"))

  assert.equal(events.length, 301)
  assert.deepEqual(
    events.slice(0, -1).map(event => event.type === "update" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text" && event.update.content.text),
    steps,
  )
  assert.deepEqual(events.at(-1), { type: "done", stopReason: "end_turn" })
})

it("plays the next scripted turn on each run and fails a run past the last one", async () => {
  const { run } = setup([{ steps: ["first"] }, { steps: ["second"], stopReason: "max_tokens" }])

  assert.equal((await collect(run("one"))).length, 2)
  assert.deepEqual((await collect(run("two"))).at(-1), { type: "done", stopReason: "max_tokens" })
  await assert.rejects(collect(run("three")), /no scripted turn left/)
})

it("allows a permission request, because core alone has no approval step", async () => {
  const { fake, run } = setup([{
    steps: [{
      requestPermission: {
        toolCall: { toolCallId: "call-1", title: "Run npm test" },
        options: [
          { optionId: "no", name: "Reject", kind: "reject_once" },
          { optionId: "yes", name: "Allow", kind: "allow_once" },
        ],
      },
    }, "ran it"],
  }])

  await collect(run("run the tests"))

  const permission = fake.requests().find(request => request.method === "permission")
  assert.deepEqual(permission?.params, { outcome: { outcome: "selected", optionId: "yes" } })
})

it("delivers the updates sent before a failure, then throws the harness's error", async () => {
  const { run } = setup([{ steps: ["partial"], error: "model overloaded" }])

  const seen: RunEvent[] = []
  await assert.rejects(async () => { for await (const event of run("go")) seen.push(event) }, /model overloaded/)
  assert.equal(seen.length, 1)
})

it("selects the model through the harness's model option when it offers one", async () => {
  const { fake, run } = setup([{ steps: ["ok"] }], ["default-model", "test-model"])

  await collect(run("go"))

  const methods = fake.requests().map(request => request.method)
  assert.deepEqual(methods.slice(-2), ["session/set_config_option", "session/prompt"])
  assert.deepEqual(fake.requests().at(-2)?.params, { sessionId: "fake-session", configId: "model", value: "test-model" })
  assert.equal(methods.includes("session/set_model"), false)
})

it("holds the harness back for a slow reader and still delivers everything in order", async () => {
  const steps = Array.from({ length: 3000 }, (_, index) => `chunk-${index} `)
  const { run } = setup([{ steps }])

  const seen: string[] = []
  for await (const event of run("go")) {
    if (event.type === "update" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text") seen.push(event.update.content.text)
    if (seen.length % 500 === 0) await delay(20)
  }

  assert.deepEqual(seen, steps)
})

it("stops the harness when the consumer leaves the loop early", async () => {
  const { fake, run } = setup([{ steps: ["one", "two", "three"] }, { steps: ["next"] }])

  for await (const event of run("go")) {
    assert.equal(event.type, "update")
    break
  }

  // The loop does not end until the process has gone.
  const { pid } = fake.requests().find(request => request.method === "launch")!.params as { pid: number }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  // A new run starts a fresh process and plays the next turn.
  assert.equal((await collect(run("again"))).length, 2)
})

it("stops what the harness started, even when both ignore the request to stop", async () => {
  const pids = join(workspace, "pids.json")
  const worker = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
  const stubborn = `
    const { spawn } = require("node:child_process"), fs = require("node:fs")
    process.on("SIGTERM", () => {})
    const worker = spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "ignore" })
    fs.writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, worker.pid]))
    fs.closeSync(1)
    setInterval(() => {}, 1000)`
  const moyai = new Moyai(gateway).harness({ id: "stubborn", launch: { executable: process.execPath, args: ["-e", stubborn] } })

  await assert.rejects(collect(moyai.run({ harness: "stubborn", model: "m", prompt: "p", workspace }).events))

  for (const pid of JSON.parse(readFileSync(pids, "utf8")) as number[]) await waitForExit(pid)
})

it("reports a harness that died even when a worker it left behind holds its pipes open, and stops the worker", async () => {
  const pids = join(workspace, "orphan.json")
  const crashed = `
    const worker = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" })
    require("node:fs").writeFileSync(${JSON.stringify(pids)}, JSON.stringify(worker.pid))
    process.exit(3)`
  const moyai = new Moyai(gateway).harness({ id: "crashed", launch: { executable: process.execPath, args: ["-e", crashed] } })

  await assert.rejects(collect(moyai.run({ harness: "crashed", model: "m", prompt: "p", workspace }).events), /Harness 'crashed' exited with code 3/)

  await waitForExit(JSON.parse(readFileSync(pids, "utf8")) as number)
})

it("finishes a turn whose harness exited while a slow reader was still behind", async () => {
  // Writes the whole turn and exits at once. It all fits in the pipe and the queue, so the process is gone before the reader catches up.
  const quick = `
    const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line)
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      else if (method === "session/new") send({ id, result: { sessionId: "s" } })
      else if (method !== "session/prompt") send({ id, error: { code: -32601, message: "Method not found" } })
      else {
        for (let index = 0; index < 1800; index++) send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chunk-" + index } } } })
        send({ id, result: { stopReason: "end_turn" } })
        process.stdout.end(() => process.exit(0))
      }
    })`
  const moyai = new Moyai(gateway).harness({ id: "quick", launch: { executable: process.execPath, args: ["-e", quick] } })

  let count = 0
  for await (const event of moyai.run({ harness: "quick", model: "m", prompt: "p", workspace }).events) {
    if (count++ === 0) await delay(2500)
    if (event.type === "done") assert.equal(count, 1801)
  }
  assert.equal(count, 1801)
})

it("stops the harness when the process running the turn is interrupted", async () => {
  const pidFile = join(workspace, "interrupted.pid")
  const hanging = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
  const script = `
    const { Moyai } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)})
    const moyai = new Moyai({ gateway: "http://gateway.test", apiKey: "k" }).harness({ id: "hanging", launch: { executable: process.execPath, args: ["-e", ${JSON.stringify(hanging)}] } })
    for await (const event of moyai.run({ harness: "hanging", model: "m", prompt: "p", workspace: ${JSON.stringify(workspace)} }).events) {}`
  const runner = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { stdio: "ignore" })
  for (let attempt = 0; !existsSync(pidFile) || readFileSync(pidFile, "utf8") === ""; attempt++) {
    assert.ok(attempt < 400, "the harness never started")
    await delay(25)
  }

  runner.kill("SIGINT")

  assert.deepEqual((await once(runner, "exit")).slice(0, 2), [null, "SIGINT"])
  await waitForExit(Number(readFileSync(pidFile, "utf8")))
})

it("throws for a harness that was never added, and for an instance that points at a server", () => {
  const turn = { harness: "nope", model: "m", prompt: "p", workspace }
  assert.throws(() => new Moyai(gateway).run(turn), /Unknown harness 'nope'/)
  assert.throws(() => new Moyai({ server: "https://moyai.example.test" }).run(turn), /run\(\) needs a gateway/)
})

it("names the harness and its stderr when the process cannot start or dies", async () => {
  const moyai = new Moyai(gateway)
    .harness({ id: "missing", launch: { executable: join(workspace, "no-such-binary"), args: [] } })
    .harness({ id: "dies", launch: { executable: process.execPath, args: ["-e", "console.error('boom'); process.exit(3)"] } })

  await assert.rejects(collect(moyai.run({ harness: "missing", model: "m", prompt: "p", workspace }).events), /Could not start harness 'missing'/)
  await assert.rejects(collect(moyai.run({ harness: "dies", model: "m", prompt: "p", workspace }).events), /Harness 'dies' exited with code 3 before the turn finished: boom/)
})

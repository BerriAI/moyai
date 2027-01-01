import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Moyai } from "@moyai/core"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"

// A complete ACP v1 adapter that no built-in harness names. It replies with its launch arguments and environment.
const adapter = `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") return send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } })
  if (method === "session/new") return send({ id, result: { sessionId: "native" } })
  if (method !== "session/prompt") return id === undefined ? undefined : send({ id, result: {} })
  const text = JSON.stringify({
    args: process.argv.slice(2), greeting: process.env.ECHO_GREETING, turnValue: process.env.ECHO_TURN_VALUE,
    base: process.env.OPENAI_BASE_URL, token: process.env.ECHO_TOKEN,
    model: process.env.MOYAI_MODEL_ID, lastPromptLine: params.prompt.map(part => part.text).join("").split("\\n").at(-1),
  })
  send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })
  // ECHO_HOLD leaves the prompt unanswered, so the process stays alive and in use.
  if (!process.env.ECHO_HOLD) send({ id, result: { stopReason: "end_turn" } })
})
`

test("a harness registered with moyai.harness() runs a turn, and an unregistered one is refused", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-registered-harness-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, "echo-acp")
  await writeFile(executable, adapter, { mode: 0o700 })
  assert.equal(DEFAULT_HARNESSES.some(harness => harness.id === "echo" || harness.command === executable), false)
  const builtIn = DEFAULT_HARNESSES[0]

  const token = randomUUID()
  const secrets: string[] = []
  const moyai = new Moyai({ gateway: "https://gateway.example.test", apiKey: randomUUID() })
  moyai.harness({
    id: "echo", launch: { executable, args: ["--stdio", "--label=outside"] },
    env: { ECHO_GREETING: "hello", ECHO_TURN_VALUE: "from the registration", OPENAI_BASE_URL: "https://elsewhere.example.test", ECHO_TOKEN: token },
  })
  // A built-in id keeps its built-in launch whatever is registered under it.
  moyai.harness({ id: builtIn.id, launch: { executable, args: [] } })

  const request = (harness: { id?: string; command: string; args: string[] }) => RunnerTurnRequestSchema.parse({
    sessionId: "session", runId: randomUUID(), writerEpoch: 1, prompt: "Say hi", modelId: "example-model",
    harness: { id: "echo", slug: "echo", name: "Echo", version: "1.0.0", capabilities: {}, ...harness },
    gatewayBaseUrl: "https://gateway.example.test", gatewayApiKey: randomUUID(),
    env: { ECHO_TURN_VALUE: "from the turn" },
    attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "echo" },
  })
  const run = async (bridge: AcpBridge, harness: { id?: string; command: string; args: string[] }) => {
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(request(harness), root, new AbortController().signal, event => events.push(event), secret => secrets.push(secret))
    return events
  }
  const registered = new AcpBridge({ harnesses: moyai.harnesses })
  const builtInOnly = new AcpBridge()
  t.after(() => Promise.all([registered.close(), builtInOnly.close()]))
  const launch = { command: executable, args: ["--stdio", "--label=outside"] }

  const events = await run(registered, launch)
  const complete = events.find(event => event.type === "complete")
  assert.ok(complete?.type === "complete", `no complete event in ${JSON.stringify(events.map(event => event.type))}`)
  assert.deepEqual(JSON.parse(complete.text), {
    args: ["--stdio", "--label=outside"],
    // Registered env fills what the turn leaves unset. The turn's own value and Moyai's gateway address win.
    greeting: "hello", turnValue: "from the turn", base: "https://gateway.example.test", token,
    model: "example-model", lastPromptLine: "Say hi",
  })
  assert.equal(events.some(event => event.type === "status" && /routing via LiteLLM gateway/.test(event.message)), false)
  // A registered value with a secret's name is handed to the caller to hide, like any other environment secret.
  assert.deepEqual(secrets.filter(secret => secret === token || secret === "hello"), [token])

  // The registration is the allowlist: other arguments, another executable, or no registration all fail closed.
  const refused = /Harness launch configuration is not in the allowlist/
  await assert.rejects(run(registered, { ...launch, args: ["--other"] }), refused)
  const other = join(root, "other-acp")
  // Without a registered launch the bridge never starts the executable; it falls back to calling the gateway itself.
  const ran = join(root, "ran")
  await writeFile(other, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`, { mode: 0o700 })
  t.mock.method(globalThis, "fetch", async () => { throw new Error("gateway fallback") })
  await assert.rejects(run(registered, { command: other, args: [] }), /gateway fallback/)
  await writeFile(executable, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`, { mode: 0o700 })
  await assert.rejects(run(builtInOnly, launch), /gateway fallback/)
  await assert.rejects(run(registered, { id: builtIn.id, command: executable, args: [] }), /gateway fallback/)
  // A relative path would be looked up in the workspace, so it is refused even when registered.
  moyai.harness({ id: "relative", launch: { executable: "./echo-acp", args: [] } })
  await assert.rejects(run(registered, { id: "relative", command: "./echo-acp", args: [] }), /gateway fallback/)
  await assert.rejects(access(ran), { code: "ENOENT" })
})

test("a live harness process with the same command does not let a disallowed harness skip the launch check", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-registered-harness-cached-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, "echo-acp")
  await writeFile(executable, adapter, { mode: 0o700 })
  const moyai = new Moyai({ gateway: "https://gateway.example.test", apiKey: randomUUID() })
    .harness({ id: "echo", launch: { executable, args: [] } })
  const bridge = new AcpBridge({ harnesses: moyai.harnesses })
  t.after(() => bridge.close())
  // Both turns share a session, writer epoch and user, so they share one cached process slot.
  const request = (id: string, env: Record<string, string>) => RunnerTurnRequestSchema.parse({
    sessionId: "session", runId: randomUUID(), writerEpoch: 1, prompt: "Say hi", modelId: "example-model",
    harness: { id, slug: id, name: id, version: "1.0.0", capabilities: {}, command: executable, args: [] },
    gatewayBaseUrl: "https://gateway.example.test", gatewayApiKey: randomUUID(), env,
    attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": id },
  })

  const held = new AbortController()
  let started!: () => void
  const prompted = new Promise<void>(resolve => { started = resolve })
  const first = bridge.runTurn(request("echo", { ECHO_HOLD: "1" }), root, held.signal, event => {
    if (event.type === "delta" || event.type === "message") started()
  }).catch(error => error)
  await Promise.race([prompted, first.then(error => { throw error ?? new Error("the held turn ended before its prompt") })])
  assert.equal(bridge.harnessPids().length, 1)

  // "other" is not registered. Its command matches the live process, and it still may not use it.
  t.mock.method(globalThis, "fetch", async () => { throw new Error("gateway fallback") })
  const statuses: string[] = []
  await assert.rejects(bridge.runTurn(request("other", {}), root, new AbortController().signal, event => {
    if (event.type === "status") statuses.push(event.message)
  }), /gateway fallback/)
  assert.equal(statuses.some(message => /routing via LiteLLM gateway/.test(message)), true)
  assert.equal(bridge.harnessPids().length, 1)

  held.abort()
  await first
})

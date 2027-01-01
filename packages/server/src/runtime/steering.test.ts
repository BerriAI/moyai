import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { HookRunner } from "@moyai/core"
import { createRunnerApp } from "@moyai/runner"
import { INPUT_TRANSFER_TIMEOUT_MS, RunSchema, SessionSchema, type RunnerTurnRequest } from "@moyai/shared"
import { WorkloadIdentity } from "../auth/workload-identity.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SecretBox, WorkspaceAccessRevoked, workspaceDirection } from "../workspace/messages.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { steer, steeringPending, type Direction } from "./steering.js"
import type { TurnHooks, TurnPayload } from "./turn-hooks.js"

test("a teammate's Slack turn is told why a matching workload identity grant was withheld", async t => {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: randomUUID(),
  })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/turns")) {
      turns.push(JSON.parse(String(init.body)) as RunnerTurnRequest)
      return new Response('{"type":"complete","text":"done"}\n')
    }
    return Response.json({ canRelease: true, ok: true })
  })
  const identity = new WorkloadIdentity(config, store)
  const sessions = new SessionOrchestrator(
    config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config), undefined, undefined, identity,
  )
  const session = await sessions.createSession({ userId: "owner", teamId: "team-a" })
  const target = {
    name: "Deployment AWS", provider: "aws" as const, audience: "sts.amazonaws.com", region: "us-west-1",
    roleArn: "arn:aws:iam::123456789012:role/moyai-sessions",
  }

  for (const [userId, teamId, grant, denial] of [
    ["teammate", null, false, "not_session_owner"],
    ["teammate", "team-b", false, undefined],
    ["owner", null, true, undefined],
  ] as const) {
    await identity.save({ enabled: true, targets: [{ ...target, teamId }] })
    const { run } = await sessions.startTurn({
      sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt: "Check AWS",
      initiator: { source: "slack", userId },
    })
    for (let i = 0; i < 100 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    const turn = turns.find(turn => turn.runId === run.id)!
    assert.equal(Boolean(turn.workloadIdentity), grant)
    assert.equal(turn.workloadIdentityDenial, denial)
    if (denial) assert.match(turn.prompt, /session owner must start.*start your own session/i)
    if (grant || denial) {
      assert.match(turn.prompt, /## Cloud access/)
      assert.match(turn.prompt, /Deployment AWS: AWS role arn:aws:iam::123456789012:role\/moyai-sessions \(us-west-1\)/)
    } else {
      assert.doesNotMatch(turn.prompt, /## Cloud access|Deployment AWS/)
    }
    if (grant) assert.match(turn.prompt, /credential_process = .*--region us-west-1.*--profile moyai-cloud/s)
    assert.equal(turn.prompt.includes("aws-credential-process"), grant)
  }
})

async function historyFixture(t: TestContext) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID() })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/activity")) return Response.json({ canRelease: true })
    if (_url.endsWith("/checkpoint") || _url.endsWith("/reset")) return Response.json({ ok: true })
    if (_url.endsWith("/steer")) return Response.json({ outcome: "injected" })
    const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
    turns.push(turn)
    if (turns.length === 1) {
      await sessions.steerTurn({
        sessionId: turn.sessionId, userId, teamId: null, operationKey: "reply", initiatorUserId: userId,
        message: { text: "review it", source }, prompt: "attachment F123\nreview it",
      })
    }
    const event = turns.length === 1 ? { type: "interrupted" } : { type: "complete", text: "done" }
    return new Response(JSON.stringify(event) + "\n")
  })
  const sessions = new SessionOrchestrator(
    config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config), undefined,
    async (_session, run) => {
      if (run.prompt === "revoked") throw new WorkspaceAccessRevoked()
      return undefined
    },
  )
  const userId = "owner"
  const session = await sessions.createSession({ userId, harnessId: "codex" })
  const source = { kind: "slack", senderId: "U1" }
  async function run(sessionId: string, prompt: string, status: string) {
    const { run } = await sessions.startTurn({ sessionId, userId, prompt, message: { text: prompt, source },
      initiator: { source: "slack", userId } })
    for (let i = 0; i < 100 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    assert.equal((await store.getRun(run.id))?.status, status)
  }
  await run(session.id, "started work", "interrupted")
  return { config, turns, sessions, userId, session, source, run, store }
}

test("history and harness handoff keep stopped work but exclude directions rejected before submission", async t => {
  const { turns, sessions, userId, session, run, store } = await historyFixture(t)
  assert.ok(!JSON.stringify(await store.listEvents(session.id)).includes("F123"))
  await run(session.id, "revoked", "failed")
  const next = await sessions.switchHarness({ sessionId: session.id, userId, harnessId: "claude-code" })
  await run(next.id, "continue", "completed")
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[1].history, [
    { role: "user", content: "started work" }, { role: "user", content: "attachment F123\nreview it" },
  ])
  const handoff = turns[1].workspaceFiles[".moyai/handoff-context.md"]
  assert.match(handoff, /started work/)
  assert.match(handoff, /attachment F123/)
  assert.doesNotMatch(handoff, /revoked/)
})

test("Claude Code turns request a visible status before the first tool call", async t => {
  const { turns, sessions, userId, session, run } = await historyFixture(t)
  const next = await sessions.switchHarness({ sessionId: session.id, userId, harnessId: "claude-code" })
  await run(next.id, "continue", "completed")
  const turn = turns.at(-1)!
  assert.equal(turn.harness.id, "claude-code")
  const instructions = turn.workspaceInstructions ?? ""
  assert.match(instructions, /Before your first tool call on a turn, write one short sentence of user-visible status text/)
  assert.match(instructions, /concrete first step, not a generic acknowledgement\. Do this even when calling several tools/)
  assert.match(instructions, /Make the tool call in the same response without waiting/)
  assert.match(instructions, /If you answer without tools, skip the status sentence/)
})

test("history and harness handoff never split a correction from its speaker", async t => {
  const { config, turns, sessions, userId, source, run, store } = await historyFixture(t)
  // Only the authored text is stored in the clear. The accepted prompt can
  // be longer than the remaining space in any of the three transcripts.
  const speaker = { ...source, senderId: "U2", ownerId: "U1" }
  const correction = "change the destination"
  const prompt = workspaceDirection(speaker, "F123".repeat(200) + "\n" + correction)
  const box = new SecretBox(config.sessionSecret)
  for (const padding of [63_965, 63_500, 15_800]) {
    const original = await sessions.createSession({ userId, harnessId: "codex" })
    await store.appendEvent(original.id, null, "user_message", {
      text: correction, source: speaker, steered: box.seal("steer:prompt", { prompt }),
    })
    await store.appendEvent(original.id, null, "assistant_message", { text: "x".repeat(padding) + "recent" })
    const switched = await sessions.switchHarness({ sessionId: original.id, userId, harnessId: "claude-code" })
    await run(switched.id, "continue", "completed")
    const turn = turns.at(-1)!
    const history = turn.history.map(m => m.content).join("\n")
    const handoff = turn.workspaceFiles[".moyai/handoff-context.md"]
    for (const transcript of [history, handoff, turn.prompt]) {
      assert.ok(transcript.includes("recent"))
      assert.ok(!transcript.includes(correction) || transcript.includes(prompt), "correction lost its speaker")
    }
    if (padding === 15_800) assert.ok(history.includes(prompt) && handoff.includes(prompt))
  }
})

async function fixture(privateTurn = false) {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "session", userId: "owner", title: "Session", harnessId: "codex", modelId: "test", blueprintId: "test",
    sandboxId: "sandbox", sandboxEndpoint: "https://runner.example", writerEpoch: 2, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, sessionId: session.id, id: "run", operationKey: "original", prompt: "before", startedAt: now,
    initiatorUserId: session.userId, initiatorSource: "slack",
  }))
  const source = { kind: "slack", channel: "C1", linkId: "link", senderId: "U1" }
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, source: privateTurn ? undefined : source })
  const input: Direction = {
    initiatorUserId: session.userId,
    sessionId: session.id, userId: session.userId, teamId: null, operationKey: "correction",
    prompt: "updated request", message: { text: "correction", source },
  }
  const send = (change: Partial<Direction> = {}) => steer(store, box, { ...input, ...change },
    async () => ({ endpoint: session.sandboxEndpoint! }), () => {})
  return { store, run, session, send, input, box }
}

test("accepted live input is recorded exactly once, even after the run finishes", async t => {
  const { store, run, send } = await fixture()
  const posts = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)), {
      sessionId: run.sessionId, writerEpoch: run.writerEpoch, operationKey: "correction", text: "updated request",
    })
    return Response.json({ outcome: "injected" })
  })
  assert.equal(await send({ onQueued: () => assert.fail("a workspace turn's own watch covers its corrections") }), "injected")
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal(await send(), "injected")
  assert.equal(await send({ operationKey: "new" }), "promptRequired")
  assert.equal(posts.mock.callCount(), 1)
  assert.deepEqual((await store.listEvents(run.sessionId)).map(e => e.payload.text), ["before", "correction"])
})

test("an idle adapter cannot start another prompt until the active run finishes", async t => {
  const { store, run, send } = await fixture()
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "promptRequired" }))
  assert.equal(await send(), "pending")
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal(await send(), "promptRequired")
  assert.equal(posts.mock.callCount(), 1)
})

test("a lost response followed by a different runner cannot start a second prompt", async t => {
  const { store, run, send } = await fixture()
  let attempts = 0
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) throw new Error("Connection closed")
    return new Response(null, { status: 404 })
  })
  assert.equal(await send(), "uncertain")
  assert.equal(await send({ prompt: "different" }), "uncertain")
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal(await send(), "uncertain")
  assert.equal(attempts, 2)
  assert.equal((await store.listEvents(run.sessionId)).length, 1)
})

test("a private run, replaced identity, changed audience or stale writer cannot be steered", async t => {
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  assert.equal(await (await fixture(true)).send(), "pending")
  const { store, run, send, input } = await fixture()
  assert.equal(await send({ userId: "someone else" }), "uncertain")
  for (const key of ["channel", "linkId", "threadTs"]) {
    assert.equal(await send({ message: { text: "updated", source: { ...input.message.source, [key]: "replacement" } } }), "pending")
  }
  await store.updateRun(run.id, { writerEpoch: 1 })
  assert.equal(await send(), "pending")
  assert.equal(posts.mock.callCount(), 0)
})

test("steering carries sealed attachments to the active run without publishing names", async t => {
  const { send, store, session, input, box } = await fixture()
  const inputFiles = { messageId: "1700.123", files: [{ id: "F1", name: "graph.png" }] }
  input.message.source!.inputs = box.seal("workspace:inputs", inputFiles)
  const deadlines = t.mock.method(AbortSignal, "timeout")
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)).inputFiles, inputFiles)
    return Response.json({ outcome: "injected" })
  })
  assert.equal(await send(), "injected")
  assert.ok(deadlines.mock.calls.some(call => call.arguments[0] > INPUT_TRANSFER_TIMEOUT_MS))
  assert.doesNotMatch(JSON.stringify(await store.listEvents(session.id)), /graph\.png/)
})

// --- web interactive steer tests ---

async function webFixture() {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "session", userId: "owner", title: "Session", harnessId: "codex", modelId: "test", blueprintId: "test",
    sandboxId: "sandbox", sandboxEndpoint: "https://runner.example", writerEpoch: 2, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, sessionId: session.id, id: "run", operationKey: "original", prompt: "begin", startedAt: now,
    initiatorUserId: session.userId, initiatorSource: "web",
  }))
  // Web UI turn has no source in the user_message event.
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: "owner" })
  const webInput: Direction = {
    initiatorUserId: session.userId,
    sessionId: session.id, userId: session.userId, teamId: null, operationKey: "follow-up",
    prompt: "web follow-up", message: { text: "web follow-up" }, webFollowup: true, userAuthored: true,
  }
  const send = (change: Partial<Direction> = {}) => steer(store, box, { ...webInput, ...change },
    async () => ({ endpoint: session.sandboxEndpoint! }), () => {})
  return { store, run, session, send, webInput, box }
}

test("interactive web follow-up injects into a running turn without a source check", async t => {
  const { store, run, send, session } = await webFixture()
  t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  assert.equal(await send(), "injected")
  // Event is recorded without a source field.
  const events = await store.listEvents(run.sessionId)
  const steered = events.find(e => e.kind === "user_message" && e.payload.steered)
  assert.ok(steered)
  assert.equal(steered.payload.source, undefined)
  assert.equal(steered.payload.text, "web follow-up")
  const [listed] = await store.listSessions(session.userId, { sidebar: true })
  assert.equal(listed.lastUserMessage?.text, "web follow-up")
})

test("a follow-up that a before hook blocks or changes is not steered into the running turn", async t => {
  const { store, run, send } = await webFixture()
  // The running turn came from a schedule; the follow-up is typed in the web app.
  await store.updateRun(run.id, { initiatorSource: "automation" })
  const sent: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).text)
    return Response.json({ outcome: "injected" })
  })
  const turnHooks: TurnHooks = new HookRunner()
  const seen: TurnPayload[] = []
  turnHooks.before("turn", payload => {
    seen.push(payload)
    if (payload.prompt.includes("secret")) throw new Error("prompts may not mention secrets")
    if (payload.prompt.includes("prod")) return { ...payload, prompt: payload.prompt.replace("prod", "staging") }
    if (payload.prompt.includes("friday")) return { ...payload, instructions: ["Deploys are frozen on Fridays."] }
    if (payload.source !== "web") throw new Error("only people may deploy")
  })
  const steerWith = (prompt: string) => send({ turnHooks, prompt, message: { text: prompt }, operationKey: prompt })

  // Each of these is left to be queued as a turn of its own, where the hooks apply in full.
  for (const prompt of ["print the secret", "deploy to prod", "deploy on friday"]) assert.equal(await steerWith(prompt), "pending")
  assert.deepEqual(sent, [])
  assert.equal(await steerWith("carry on"), "injected")
  assert.deepEqual(sent, ["carry on"])
  assert.deepEqual(seen.at(-1), { sessionId: run.sessionId, runId: run.id, userId: "owner", source: "web", prompt: "carry on" })
  assert.equal((await store.listEvents(run.sessionId)).filter(event => event.payload.steered).length, 1)
})

test("interactive steer returns uncertain on lost acknowledgement and pins to that run", async t => {
  const { store, run, send } = await webFixture()
  let attempts = 0
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) throw new Error("Connection closed")
    return new Response(null, { status: 404 })
  })
  assert.equal(await send(), "uncertain")
  // The original run finishes; no replacement active turn.
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  // Same operationKey is pinned to the old run → still uncertain (no duplicate commit risk).
  assert.equal(await send(), "uncertain")
  // A fresh operationKey with no active run returns promptRequired, not uncertain.
  assert.equal(await send({ operationKey: "new-key" }), "promptRequired")
  assert.equal(attempts, 2)
})

test("interactive steer falls back to pending when adapter returns pending (no steering support)", async t => {
  const { send } = await webFixture()
  t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "pending" }))
  assert.equal(await send(), "pending")
})

test("a pending web retry preserves an earlier settled uncertain steering claim", async t => {
  const { store, run, send, box } = await webFixture()
  let outcome: "uncertain" | "pending" | "injected" = "uncertain"
  t.mock.method(globalThis, "fetch", async () => Response.json({ outcome }))
  assert.equal(await send(), "uncertain")
  assert.equal(await steeringPending(store, box, run.sessionId, run.id), true)
  outcome = "pending"
  assert.equal(await send(), "pending")
  assert.equal(await steeringPending(store, box, run.sessionId, run.id), true)
  outcome = "injected"
  assert.equal(await send(), "injected")
  assert.equal(await steeringPending(store, box, run.sessionId, run.id), false)
})

test("interactive steer is a no-op when the turn has already ended", async t => {
  const { store, run, send } = await webFixture()
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  // No fetch should be made since there is no active running turn.
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  assert.equal(await send(), "promptRequired")
  assert.equal(posts.mock.callCount(), 0)
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

test("a web turn accepts a follow-up through the runner steering endpoint", { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-web-steering-"))
  const path = process.env.PATH
  const runner = createRunnerApp({ workspaceDir: root })
  t.after(async () => {
    try {
      await runner.close()
    } finally {
      process.env.PATH = path
      await rm(root, { recursive: true, force: true })
    }
  })
  await writeFile(join(root, "moyai-custom-acp"), `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let promptId
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") return send({ id, result: {
    protocolVersion: params.protocolVersion, agentCapabilities: {}, _meta: { steering: { supported: true } },
  } })
  if (method === "session/new") return send({ id, result: { sessionId: "native" } })
  if (method === "session/prompt") {
    promptId = id
    return send({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "tool_call", toolCallId: "working", title: "Working", kind: "read",
    } } })
  }
  if (method === "_session/steering" && params.prompt[0]?.text === "web follow-up") {
    send({ id, result: { outcome: "injected" } })
    return send({ id: promptId, result: { stopReason: "end_turn" } })
  }
  if (method === "session/cancel") return send({ id: promptId, result: { stopReason: "cancelled" } })
  send({ id, result: {} })
})
`, { mode: 0o700 })
  process.env.PATH = root + delimiter + path
  const endpoint = await runner.listen({ host: "127.0.0.1", port: 0 })
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: randomUUID(), MOYAI_SANDBOX_ENDPOINTS: endpoint })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint, sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner", harnessId: "custom" })
  let stopWatching!: () => void
  let finish!: () => void
  const terminal = new Promise<void>(resolve => { finish = resolve })
  const started = new Promise<void>((resolve, reject) => {
    stopWatching = sessions.watchEvents(session.id, 0, event => {
      if (event.kind === "tool_call") resolve()
      if (event.kind === "assistant_message" || event.payload.status === "failed" || event.payload.status === "interrupted") {
        finish()
        reject(new Error("The turn finished before steering: " + JSON.stringify(event.payload)))
      }
    }, reject)
  })
  t.after(() => stopWatching())
  const params = { sessionId: session.id, userId: session.userId, teamId: null }
  const first = await sessions.startWebTurn({ ...params, interactive: true, operationKey: "start", prompt: "begin",
    initiator: { source: "web", userId: params.userId } })
  assert.ok(first)
  const { run } = first
  let injected = false
  try {
    await started
    const result = await sessions.steerWebTurn({ ...params, operationKey: "reply", prompt: "web follow-up" })
    assert.equal(result?.outcome, "injected")
    injected = true
    assert.equal(result.activeRun.id, run.id)
  } finally {
    if (!injected && !(await store.getRun(run.id))?.finishedAt) await sessions.interruptSession(session.id)
    await terminal
  }
})

async function queuedTurnFixture(t: TestContext) {
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "true", MOYAI_SESSION_SECRET: randomUUID() })
  const store = new PostgresStore(databaseUrl!)
  const sandboxes = createSandboxProvider(config)
  let sessionId: string | undefined
  t.after(async () => {
    try {
      if (sessionId) await store.deleteSession(sessionId)
    } finally {
      await Promise.all([store.close(), sandboxes.close()])
    }
  })
  await store.init()
  const sessions = new SessionOrchestrator(
    config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config), undefined,
  )
  const session = await sessions.createSession({ userId: "owner", harnessId: "codex" })
  sessionId = session.id
  const params = { sessionId, userId: session.userId, teamId: null, interactive: true,
    initiator: { source: "web" as const, userId: session.userId } }
  const { run: activeRun } = await sessions.startTurn({ ...params, prompt: "active" })
  await store.updateRun(activeRun.id, { status: "running", sandboxId: "sandbox" })
  await store.updateSession(session.id, {
    sandboxId: "sandbox", sandboxEndpoint: "https://runner.example", status: "running",
  })
  return { sessions, session, store, activeRun, params }
}

test("Send now interrupts only the specified active run and only for the FIFO head", { skip: !databaseUrl }, async t => {
  const { sessions, session, store, activeRun, params } = await queuedTurnFixture(t)
  const { run: first } = await sessions.startTurn({ ...params, prompt: "first queued" })
  const { run: later } = await sessions.startTurn({ ...params, prompt: "later queued" })
  const interrupt = { id: `interrupt-${activeRun.id}`, kind: "interrupt", sessionId: session.id, runId: activeRun.id } as const
  assert.equal(await sessions.sendQueuedTurnNow(session.id, activeRun.id, later.id), false)
  assert.equal(await store.hasCommand(interrupt), false)
  assert.equal(await sessions.sendQueuedTurnNow(session.id, activeRun.id, first.id), true)
  assert.equal(await store.hasCommand(interrupt), true)
})

test("Send now is a no-op when the target run was replaced before the request arrived", { skip: !databaseUrl }, async t => {
  const { sessions, session, store, activeRun, params } = await queuedTurnFixture(t)
  const { run: replacement } = await sessions.startTurn({ ...params, prompt: "replacement" })
  const { run: queued } = await sessions.startTurn({ ...params, prompt: "still queued" })
  await store.updateRun(activeRun.id, { status: "completed", finishedAt: new Date().toISOString() })
  await store.updateRun(replacement.id, { status: "running" })
  assert.equal(await sessions.sendQueuedTurnNow(session.id, activeRun.id, replacement.id), false)
  assert.equal(await sessions.sendQueuedTurnNow(session.id, activeRun.id, queued.id), false)
  for (const runId of [activeRun.id, replacement.id]) {
    assert.equal(await store.hasCommand({ id: `interrupt-${runId}`, kind: "interrupt", sessionId: session.id, runId }), false)
  }
  assert.equal((await store.getRun(replacement.id))?.finishedAt, null)
})

test("Send now can interrupt a run waiting for approval", { skip: !databaseUrl }, async t => {
  const { sessions, session, store, activeRun, params } = await queuedTurnFixture(t)
  const { run: queued } = await sessions.startTurn({ ...params, prompt: "queued" })
  await store.updateRun(activeRun.id, { status: "waiting_approval" })
  assert.equal(await sessions.sendQueuedTurnNow(session.id, activeRun.id, queued.id), true)
  assert.equal(await store.hasCommand({
    id: `interrupt-${activeRun.id}`, kind: "interrupt", sessionId: session.id, runId: activeRun.id,
  }), true)
})

test("a web message without a model uses the queued session default rather than steering a different model", { skip: !databaseUrl }, async t => {
  const { sessions, store, activeRun, params } = await queuedTurnFixture(t)
  const nextModel = activeRun.modelId === "gpt-5" ? "gpt-5.1" : "gpt-5"
  await store.updateSession(params.sessionId, { reasoningEffort: "max" })
  const selected = await sessions.startWebTurn({ ...params, modelId: nextModel, operationKey: "select", prompt: "change model" })
  assert.equal(selected?.run.modelId, nextModel)
  assert.equal(selected?.run.reasoningEffort, null)
  assert.equal((await store.getSession(params.sessionId))?.reasoningEffort, null)
  await store.updateSession(params.sessionId, { reasoningEffort: "low" })
  assert.equal((await store.getSession(params.sessionId))?.modelId, nextModel)
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  const followUp = { ...params, operationKey: "follow-up", prompt: "use the selected model" }
  assert.equal(await sessions.steerWebTurn(followUp), undefined)
  assert.equal(posts.mock.callCount(), 0)
  const queued = await sessions.startWebTurn(followUp)
  assert.equal(queued?.run.modelId, nextModel)
  await store.updateSession(params.sessionId, { reasoningEffort: "high" })
  assert.equal((await store.getRun(queued!.run.id))?.reasoningEffort, "low")
})

test("switching back to the active model queues the chosen effort instead of steering", { skip: !databaseUrl }, async t => {
  const { sessions, store, activeRun, params } = await queuedTurnFixture(t)
  const explicit = { ...params, operationKey: "explicit", prompt: "change effort", reasoningEffort: "low" as const }
  assert.equal(await sessions.steerWebTurn(explicit), undefined)
  assert.equal((await sessions.startWebTurn(explicit))?.run.reasoningEffort, "low")
  const other = activeRun.modelId === "gpt-5" ? "gpt-5.1" : "gpt-5"
  await sessions.startWebTurn({ ...params, modelId: other, operationKey: "other", prompt: "switch" })
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  const input = { ...params, modelId: activeRun.modelId, reasoningEffort: "high" as const,
    operationKey: "back", prompt: "switch back" }
  assert.equal(await sessions.steerWebTurn(input), undefined)
  assert.equal(posts.mock.callCount(), 0)
  const queued = await sessions.startWebTurn(input)
  assert.equal(queued?.run.reasoningEffort, "high")
  assert.equal((await store.getSession(params.sessionId))?.reasoningEffort, "high")
  assert.equal((await store.getRun(activeRun.id))?.reasoningEffort, null)
  const followUp = { ...params, operationKey: "follow", prompt: "use saved effort" }
  assert.equal(await sessions.steerWebTurn(followUp), undefined)
  assert.equal(posts.mock.callCount(), 0)
})

test("a web retry queues neither an uncertain nor an accepted steering operation after completion", { skip: !databaseUrl }, async t => {
  const { sessions, store, activeRun, params } = await queuedTurnFixture(t)
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    if (JSON.parse(String(options.body)).operationKey === "uncertain") throw new Error("Lost acknowledgement")
    return Response.json({ outcome: "injected" })
  })
  const accepted = { ...params, prompt: "accepted", operationKey: "accepted" }
  const uncertain = { ...params, prompt: "uncertain", operationKey: "uncertain" }
  assert.equal((await sessions.steerWebTurn(accepted))?.outcome, "injected")
  assert.equal((await sessions.steerWebTurn(uncertain))?.outcome, "uncertain")
  await store.updateRun(activeRun.id, { status: "completed", finishedAt: new Date().toISOString() })
  for (const input of [accepted, uncertain]) {
    assert.equal(await sessions.steerWebTurn(input), undefined)
    assert.equal(await sessions.startWebTurn(input), undefined)
    assert.equal(await store.findRunByOperationKey(params.sessionId, input.operationKey), null)
  }
})

test("a queued web operation key cannot inject into a running turn on retry", { skip: !databaseUrl }, async t => {
  const { sessions, params } = await queuedTurnFixture(t)
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "promptRequired" }))
  const input = { ...params, prompt: "queued", operationKey: "queued" }
  assert.equal((await sessions.steerWebTurn(input))?.outcome, "pending")
  const first = await sessions.startWebTurn(input)
  assert.ok(first)
  assert.equal((await sessions.steerWebTurn(input))?.outcome, "pending")
  const retry = await sessions.startWebTurn(input)
  assert.equal(retry?.run.id, first.run.id)
  assert.equal(retry?.deduplicated, true)
  assert.equal(posts.mock.callCount(), 1)
})

test("a pending web response cannot queue while a retry can still inject", { skip: !databaseUrl }, async t => {
  const { sessions, params, store } = await queuedTurnFixture(t)
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }
  const arrivals = [deferred<void>(), deferred<void>()]
  const outcomes = [deferred<Response>(), deferred<Response>()]
  let requests = 0
  t.mock.method(globalThis, "fetch", async () => {
    const index = requests++
    arrivals[index].resolve()
    return outcomes[index].promise
  })
  const input = { ...params, operationKey: "overlapping", prompt: "one follow-up" }
  const first = sessions.steerWebTurn(input)
  await arrivals[0].promise
  const retry = sessions.steerWebTurn(input)
  await arrivals[1].promise
  outcomes[0].resolve(Response.json({ outcome: "pending" }))
  assert.equal((await first)?.outcome, "pending")
  const queued = await sessions.startWebTurn(input)
  outcomes[1].resolve(Response.json({ outcome: "injected" }))
  assert.equal((await retry)?.outcome, "injected")
  assert.equal(queued, undefined)
  assert.equal(await store.findRunByOperationKey(params.sessionId, input.operationKey), null)
})

test("an interactive follow-up does not steer a workspace conversation", async t => {
  const { store, run, session, send } = await fixture()
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  assert.equal(await send({ webFollowup: true, message: { text: "web follow-up" } }), "pending")
  assert.equal(posts.mock.callCount(), 0)
  assert.equal((await store.listEvents(session.id)).filter(event => event.runId === run.id).length, 1)
})

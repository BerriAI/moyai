// Characterization tests for the runner half of the approval flow, written before the
// core/durable refactor (#2114) and before a before("tool") hook lands on this path.
// They drive the runner only through its HTTP API and a scripted ACP agent, so they
// keep passing when the code behind those two surfaces moves.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { after, before, describe, it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { DEFAULT_HARNESSES, RunnerStreamEventSchema, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { createRunnerApp } from "./index.js"

type PermissionRequest = {
  toolCall: Record<string, unknown>
  options: Array<{ optionId: string; name: string; kind: string }>
  sessionId?: string
}
type Script = { requests: PermissionRequest[]; parallel?: boolean }
type Answer = { outcome: string; optionId?: string }
type ApprovalRequest = Extract<RunnerStreamEvent, { type: "approval_request" }>

// A scripted ACP agent. The prompt is a JSON script of permission requests; the agent sends
// them one after another (or all at once), logs each answer, and then ends the turn.
const agent = `#!${process.execPath}
const fs = require("node:fs")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const waiting = new Map()
let asked = 0
const ask = (sessionId, request) => new Promise(resolve => {
  const id = "permission-" + ++asked
  waiting.set(id, resolve)
  send({ id, method: "session/request_permission", params: {
    sessionId: request.sessionId ?? sessionId, toolCall: request.toolCall, options: request.options,
  } })
})
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === undefined) return void waiting.get(id)?.(result?.outcome)
  if (id === undefined) return
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, systemPrompt: {} } } } })
  }
  if (method === "session/new") return send({ id, result: { sessionId: "native-" + process.pid } })
  if (method !== "session/prompt") return send({ id, result: {} })
  const script = JSON.parse(params.prompt[0].text)
  const record = (index, outcome) =>
    fs.appendFileSync(process.env.APPROVAL_TEST_LOG, JSON.stringify({ run: script.run, index, outcome }) + "\\n")
  if (script.parallel) {
    await Promise.all(script.requests.map((request, index) => ask(params.sessionId, request).then(outcome => record(index, outcome))))
  } else {
    for (const [index, request] of script.requests.entries()) record(index, await ask(params.sessionId, request))
  }
  send({ id, result: { stopReason: "end_turn" } })
})
`

const allow = { optionId: "allow-once", name: "Allow", kind: "allow_once" }
const allowAlways = { optionId: "allow-forever", name: "Always allow", kind: "allow_always" }
const reject = { optionId: "reject-once", name: "Deny", kind: "reject_once" }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe("runner approval flow", () => {
  let root: string
  let log: string
  const originalPath = process.env.PATH
  const [claude] = DEFAULT_HARNESSES

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "moyai-approval-flow-"))
    log = join(root, "answers.log")
    await writeFile(join(root, claude.command), agent, { mode: 0o700 })
    process.env.PATH = [root, originalPath].filter(Boolean).join(delimiter)
  })

  after(async () => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(root, { recursive: true, force: true })
  })

  async function runner(t: TestContext) {
    const app = createRunnerApp({ workspaceDir: root, computer: false })
    t.after(() => app.close())
    const base = await app.listen({ host: "127.0.0.1", port: 0 })
    // A runner serves one session; every turn of a test belongs to it.
    const sessionId = `session-${randomUUID()}`
    const decide = (approvalId: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app.inject({ method: "POST", url: `/approvals/${approvalId}/decide`, payload, headers })

    /** Runs one turn over HTTP and calls onRequest for each approval_request as it is streamed. */
    async function turn(
      script: Script,
      onRequest: (event: ApprovalRequest, seen: ApprovalRequest[]) => Promise<void> | void = () => {},
      permissionMode: "ask" | "yolo" | "unset" = "ask",
      run: string = randomUUID(),
    ) {
      const request = RunnerTurnRequestSchema.parse({
        sessionId, runId: run, writerEpoch: 1, prompt: JSON.stringify({ ...script, run }), harness: claude, modelId: "model",
        gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "<API_KEY>",
        attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": sessionId,
          "x-moyai-run-id": run, "x-moyai-harness-id": claude.id },
        env: { APPROVAL_TEST_LOG: log },
        ...(permissionMode !== "unset" && { permissionMode }),
      })
      const response = await fetch(base + "/turns", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
        signal: AbortSignal.timeout(20_000),
      })
      assert.equal(response.status, 200)
      const events: RunnerStreamEvent[] = []
      const requests: ApprovalRequest[] = []
      let buffer = ""
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        const lines = (buffer + chunk).split("\n")
        buffer = lines.pop()!
        for (const line of lines.filter(Boolean)) {
          const event = RunnerStreamEventSchema.parse(JSON.parse(line))
          events.push(event)
          if (event.type !== "approval_request") continue
          requests.push(event)
          await onRequest(event, requests)
        }
      }
      const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as { run: string; index: number; outcome: Answer })
        .filter(line => line.run === run)
      const answers: Answer[] = []
      for (const line of lines) answers[line.index] = line.outcome
      return { events, requests, answers, runId: run }
    }
    return { app, decide, turn }
  }

  it("streams one approval_request per harness permission request and answers the harness with its one-time allow option", async t => {
    const { decide, turn } = await runner(t)
    const first = { toolCallId: "call-1", title: "Write notes.txt", kind: "edit", status: "pending", rawInput: { path: "notes.txt" } }
    const second = { toolCallId: "call-2", title: "Run tests", kind: "execute" }
    const responses: unknown[] = []
    const { events, requests, answers } = await turn({ requests: [
      { toolCall: first, options: [allowAlways, allow, reject] },
      { toolCall: second, options: [allow, reject] },
    ] }, async event => {
      const decided = await decide(event.approvalId, { approved: true })
      responses.push([decided.statusCode, decided.json()])
    })

    // The event names the tool by its title, summarizes it by its kind, and carries the harness's tool call as input.
    assert.equal(requests.length, 2, "Allow once answers one request; the next one asks again")
    assert.deepEqual(requests.map(({ approvalId: _id, ...event }) => event), [
      { type: "approval_request", toolName: "Write notes.txt", summary: "edit", input: first },
      { type: "approval_request", toolName: "Run tests", summary: "execute", input: second },
    ])
    for (const { approvalId } of requests) assert.match(approvalId, uuid)
    assert.notEqual(requests[0].approvalId, requests[1].approvalId)
    assert.deepEqual(responses, [[200, { ok: true }], [200, { ok: true }]])
    // Never the persistent allow_always option, even when the harness lists it first.
    assert.deepEqual(answers, Array(2).fill({ outcome: "selected", optionId: "allow-once" }))
    assert.equal(events.at(-1)?.type, "complete")
    assert.ok(!events.some(event => event.type === "approval_expired"))
  })

  it("names an untitled request 'permission' and gives a request with no kind the generic summary", async t => {
    const { decide, turn } = await runner(t)
    const toolCall = { toolCallId: "call-bare" }
    const { requests, answers } = await turn({ requests: [{ toolCall, options: [allow] }] },
      async event => void await decide(event.approvalId, { approved: true }))
    assert.deepEqual(requests.map(({ approvalId: _id, ...event }) => event), [
      { type: "approval_request", toolName: "permission", summary: "Harness requested tool permission", input: toolCall },
    ])
    assert.deepEqual(answers, [{ outcome: "selected", optionId: "allow-once" }])
  })

  it("answers a denial with the harness's one-time reject option, and 'always' on a denial does not stop the asking", async t => {
    const { decide, turn } = await runner(t)
    const { requests, answers, events } = await turn({ requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allow, reject] },
    ] }, async (event, seen) => {
      // A denial with always: true must not widen anything.
      const decided = await decide(event.approvalId, seen.length === 1 ? { approved: false, always: true, reason: "not now" } : { approved: true })
      assert.equal(decided.statusCode, 200, decided.body)
    })
    assert.deepEqual(requests.map(event => event.toolName), ["first", "second"])
    assert.deepEqual(answers, [{ outcome: "selected", optionId: "reject-once" }, { outcome: "selected", optionId: "allow-once" }])
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("Always allow answers this request once and stops asking for the rest of the turn", async t => {
    const { decide, turn } = await runner(t)
    const { requests, answers } = await turn({ requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allowAlways, allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allowAlways, allow, reject] },
    ] }, async event => void await decide(event.approvalId, { approved: true, always: true }))
    assert.deepEqual(requests.map(event => event.toolName), ["first"])
    assert.deepEqual(answers, Array(2).fill({ outcome: "selected", optionId: "allow-once" }))
  })

  it("cancels a request that has no one-time allow option, or names another session, without asking anyone", async t => {
    const { turn } = await runner(t)
    const script: Script = { requests: [
      { toolCall: { toolCallId: "call-1", title: "persistent only" }, options: [allowAlways, reject] },
      { toolCall: { toolCallId: "call-2", title: "other session" }, options: [allow, reject], sessionId: "some-other-native-session" },
    ] }
    for (const mode of ["ask", "yolo"] as const) {
      const { requests, answers, events } = await turn(script, () => assert.fail("nobody should be asked"), mode)
      assert.deepEqual(requests, [], mode)
      assert.deepEqual(answers, [{ outcome: "cancelled" }, { outcome: "cancelled" }], mode)
      assert.equal(events.at(-1)?.type, "complete", mode)
    }
  })

  it("grants every request once without an approval_request when the turn does not ask (yolo and the default)", async t => {
    const { turn } = await runner(t)
    const script: Script = { requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allowAlways, allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allow] },
    ] }
    for (const mode of ["yolo", "unset"] as const) {
      const { requests, answers } = await turn(script, () => assert.fail("nobody should be asked"), mode)
      assert.deepEqual(requests, [], mode)
      assert.deepEqual(answers, Array(2).fill({ outcome: "selected", optionId: "allow-once" }), mode)
    }
  })

  it("keeps two requests pending at once and routes each decision to its own request", async t => {
    const { decide, turn } = await runner(t)
    const { requests, answers } = await turn({ parallel: true, requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allow, reject] },
    ] }, async (_event, seen) => {
      if (seen.length < 2) return
      // Decide in reverse order: deny the second, then approve the first.
      const first = seen.find(request => request.toolName === "first")!
      const second = seen.find(request => request.toolName === "second")!
      assert.equal((await decide(second.approvalId, { approved: false })).statusCode, 200)
      assert.equal((await decide(first.approvalId, { approved: true })).statusCode, 200)
    })
    assert.deepEqual(requests.map(event => event.toolName).sort(), ["first", "second"])
    // Answers are indexed by the order the harness asked in, not the order they were decided in.
    assert.deepEqual(answers, [{ outcome: "selected", optionId: "allow-once" }, { outcome: "selected", optionId: "reject-once" }])
  })

  it("decide: 404 for an unknown approval, 200 for a replay of the same decision, 409 for a different one", async t => {
    const { decide, turn } = await runner(t)
    const unknown = await decide(randomUUID(), { approved: true })
    assert.deepEqual([unknown.statusCode, unknown.json()], [404, { ok: false }])

    const replies: Record<string, unknown[]> = {}
    const status = async (name: string, approvalId: string, payload: Record<string, unknown>) => {
      const reply = await decide(approvalId, payload)
      ;(replies[name] ??= []).push([reply.statusCode, reply.json()])
    }
    const approvals: string[] = []
    const { answers } = await turn({ requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allow, reject] },
    ] }, async (event, seen) => {
      approvals.push(event.approvalId)
      if (seen.length === 1) {
        // A malformed decision is refused and leaves the request pending.
        const malformed = await decide(event.approvalId, { approved: "yes" })
        assert.ok(malformed.statusCode >= 400, malformed.body)
        // The approvalId in the URL wins over one in the body, on the decision that reaches the harness.
        await status("approve", event.approvalId, { approvalId: "some-other-approval", approved: true })
        await status("approve", event.approvalId, { approved: true })
        await status("approve", event.approvalId, { approvalId: "some-other-approval", approved: true, reason: "again" })
        await status("approve then deny", event.approvalId, { approved: false })
        await status("approve then always", event.approvalId, { approved: true, always: true })
      } else {
        await status("deny", event.approvalId, { approved: false })
        // "always" means nothing on a denial, so this is the same decision.
        await status("deny", event.approvalId, { approved: false, always: true })
        await status("deny then approve", event.approvalId, { approved: true })
      }
    })
    assert.deepEqual(replies, {
      approve: Array(3).fill([200, { ok: true }]),
      "approve then deny": [[409, { ok: false }]],
      "approve then always": [[409, { ok: false }]],
      deny: Array(2).fill([200, { ok: true }]),
      "deny then approve": [[409, { ok: false }]],
    })
    // Replays and conflicting decisions never reach the harness a second time.
    assert.deepEqual(answers, [{ outcome: "selected", optionId: "allow-once" }, { outcome: "selected", optionId: "reject-once" }])
    assert.equal(approvals.length, 2)
  })

  // Only a runner tool's own question to the owner (askOwner) is bound to the control plane's key.
  it("decides a harness permission request with or without the owner-key header", async t => {
    const { decide, turn } = await runner(t)
    const statuses: number[] = []
    const { answers } = await turn({ requests: [
      { toolCall: { toolCallId: "call-1", title: "first" }, options: [allow, reject] },
      { toolCall: { toolCallId: "call-2", title: "second" }, options: [allow, reject] },
    ] }, async (event, seen) => {
      const headers: Record<string, string> = seen.length === 1 ? {} : { "x-moyai-computer": "not-the-owner-key" }
      statuses.push((await decide(event.approvalId, { approved: true }, headers)).statusCode)
    })
    assert.deepEqual(statuses, [200, 200])
    assert.deepEqual(answers, Array(2).fill({ outcome: "selected", optionId: "allow-once" }))
  })

  it("interrupting a turn cancels its pending request, and the approval can no longer be decided", { timeout: 20_000 }, async t => {
    const { app, decide, turn } = await runner(t)
    let approvalId = ""
    const runId = randomUUID()
    const running = turn({ requests: [{ toolCall: { toolCallId: "call-1", title: "first" }, options: [allow, reject] }] }, event => {
      approvalId = event.approvalId
    }, "ask", runId)
    for (let i = 0; i < 500 && !approvalId; i++) await delay(10)
    assert.ok(approvalId, "the turn asked for approval")
    const interrupted = await app.inject({ method: "POST", url: `/turns/${runId}/interrupt` })
    assert.equal(interrupted.statusCode, 200, interrupted.body)
    const { events, answers } = await running
    assert.deepEqual(answers, [{ outcome: "cancelled" }])
    assert.ok(!events.some(event => event.type === "approval_expired"), "a stopped turn's approvals are expired by the server, not the runner")
    const late = await decide(approvalId, { approved: true })
    assert.deepEqual([late.statusCode, late.json()], [404, { ok: false }])
  })
})

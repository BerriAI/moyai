// Characterization tests for the control-plane half of the approval flow, written before the
// core/durable refactor (#2114) and before a before("tool") hook lands on this path.
// They use the HTTP API, the orchestrator's decideApproval and the session's event log, with
// the runner replaced by a scripted HTTP server, so they keep passing when code moves.
import assert from "node:assert/strict"
import { createServer as createHttpServer, type ServerResponse } from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createRunnerApp } from "@moyai/runner"
import { DEFAULT_HARNESSES, type Approval, type RunnerTurnRequest, type SessionEvent } from "@moyai/shared"
import { signSessionToken } from "./auth/auth.js"
import { loadConfig } from "./config.js"
import { createServer } from "./index.js"
import { runnerBindKeys } from "./runtime/runner-bind.fixture.js"

const owner = "user-dev"

/**
 * Cleanup that is registered before the first resource exists, so a failed setup still releases
 * what it created. Steps run newest first, and a failing step does not skip the rest.
 */
function cleanupAfter(t: TestContext) {
  const steps: Array<() => unknown> = []
  t.after(async () => {
    const errors: unknown[] = []
    for (const step of steps.reverse()) await Promise.resolve().then(step).catch(error => errors.push(error))
    if (errors.length) throw errors[0]
  })
  return (step: () => unknown) => void steps.push(step)
}

type Decision = { approvalId: string; body: Record<string, unknown>; ownerKey: unknown }

/** One asking session on a server whose runner is a scripted HTTP server. */
async function fixture(t: TestContext) {
  const cleanup = cleanupAfter(t)
  const turns: Array<{ runId: string; permissionMode?: string; computerKey?: string }> = []
  const decisions: Decision[] = []
  const acknowledged: string[] = []
  const streams = new Map<string, ServerResponse>()
  // What the runner answers to the next decisions, in order. Empty means 200.
  const decideStatuses: number[] = []
  const runner = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}
    const decide = /^\/approvals\/([^/]+)\/decide$/.exec(req.url ?? "")
    if (decide) {
      decisions.push({ approvalId: decodeURIComponent(decide[1]), body, ownerKey: req.headers["x-moyai-computer"] })
      const status = decideStatuses.shift() ?? 200
      return void res.writeHead(status).end(JSON.stringify({ ok: status === 200 }))
    }
    const expiry = /^\/turns\/[^/]+\/approvals\/([^/]+)\/acknowledge-expiry$/.exec(req.url ?? "")
    if (expiry) {
      acknowledged.push(decodeURIComponent(expiry[1]))
      return void res.writeHead(204).end()
    }
    if (req.url !== "/turns") return void res.end(req.url === "/activity" ? JSON.stringify({ canRelease: true }) : "{}")
    turns.push(body)
    res.writeHead(200, { "content-type": "application/x-ndjson" })
    res.flushHeaders()
    streams.set(body.runId, res)
  })
  cleanup(() => new Promise<void>(resolve => {
    runner.close(() => resolve())
    runner.closeAllConnections()
  }))
  await new Promise<void>(resolve => runner.listen(0, "127.0.0.1", resolve))
  const address = runner.address()
  assert.ok(address && typeof address !== "string")
  const config = loadConfig({
    MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_SANDBOX_ENDPOINTS: `http://127.0.0.1:${address.port}`,
  })
  const server = await createServer({ config })
  cleanup(() => server.close())
  cleanup(() => {
    for (const stream of streams.values()) if (!stream.writableEnded) stream.end(JSON.stringify({ type: "complete", text: "Done" }) + "\n")
  })
  const { app, store } = server
  const session = await server.orchestrator.createSession({ userId: owner })
  const patched = await app.inject({ method: "PATCH", url: `/api/sessions/${session.id}`, payload: { permissionMode: "ask" } })
  assert.equal(patched.statusCode, 200, patched.body)

  const until = async <T>(read: () => Promise<T | undefined | null | false>, what: string): Promise<T> => {
    for (let i = 0; i < 500; i++) {
      const value = await read()
      if (value) return value
      await delay(10)
    }
    return assert.fail(`Timed out waiting for ${what}`)
  }
  /** Starts a turn and returns once the runner holds its stream open. */
  const start = async (content = "Do the work") => {
    const submitted = await app.inject({ method: "POST", url: `/api/sessions/${session.id}/messages`, payload: { content } })
    assert.equal(submitted.statusCode, 202, submitted.body)
    const runId = submitted.json().run.id as string
    const stream = await until(async () => streams.get(runId), "the runner turn")
    const emit = (event: Record<string, unknown>) => void stream.write(JSON.stringify(event) + "\n")
    /** The harness asks for permission; resolves once the approval is stored. */
    const ask = async (approvalId: string, request: Record<string, unknown> = {}) => {
      emit({ type: "approval_request", approvalId, toolName: "Write notes.txt", summary: "edit", input: { path: "notes.txt" }, ...request })
      return until(async () => store.getApproval(approvalId), `approval ${approvalId}`)
    }
    const complete = async () => {
      stream.end(JSON.stringify({ type: "complete", text: "Done" }) + "\n")
      await until(async () => (await store.getRun(runId))?.finishedAt, "the run to finish")
    }
    return { runId, emit, ask, complete }
  }
  const decide = (approvalId: string, payload: unknown, cookies?: Record<string, string>) =>
    app.inject({ method: "POST", url: `/api/approvals/${approvalId}/decide`, payload: payload as Record<string, unknown>, cookies })
  /** The session's approval events as stored, in order, without ids and timestamps. */
  const approvalEvents = async () => (await store.listEvents(session.id))
    .filter((event: SessionEvent) => event.kind.startsWith("approval_"))
    .map((event: SessionEvent) => ({ kind: event.kind, runId: event.runId, payload: JSON.parse(JSON.stringify(event.payload)) }))
  const statuses = async (runId: string) =>
    [(await store.getSession(session.id))?.status, (await store.getRun(runId))?.status]
  /** Signs in as somebody other than the session owner. */
  const as = (id: string, role: "admin" | "member" = "member") => ({
    moyai_session: signSessionToken({ id, email: `${id}@example.com`, name: id, role, teamId: "team-default" }, config.sessionSecret),
  })
  return { ...server, session, turns, decisions, acknowledged, decideStatuses, start, decide, approvalEvents, statuses, until, as }
}

const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

describe("approval flow on the control plane", () => {
  it("a harness permission request becomes a pending approval, an approval_request event, and a turn waiting for approval", async t => {
    const { app, store, session, start, approvalEvents, statuses } = await fixture(t)
    const turn = await start()
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])

    const input = { toolCallId: "call-1", title: "Write notes.txt", kind: "edit", rawInput: { path: "notes.txt" } }
    const approval = await turn.ask("ap-request", { input })
    const { createdAt, ...stored } = approval
    assert.deepEqual(JSON.parse(JSON.stringify(stored)), {
      id: "ap-request", sessionId: session.id, runId: turn.runId, toolName: "Write notes.txt", summary: "edit", input,
      status: "pending", decidedBy: null, decidedAt: null,
    })
    assert.match(createdAt, isoTime)
    assert.deepEqual(await statuses(turn.runId), ["waiting_approval", "waiting_approval"])
    // The event is the runner's event, minus its type.
    assert.deepEqual(await approvalEvents(), [{
      kind: "approval_request", runId: turn.runId,
      payload: { approvalId: "ap-request", toolName: "Write notes.txt", summary: "edit", input },
    }])

    // The owner sees it in both places a client reads approvals from.
    const listed = await app.inject({ url: `/api/approvals?sessionId=${session.id}` })
    assert.deepEqual((listed.json().approvals as Approval[]).map(a => [a.id, a.status]), [["ap-request", "pending"]])
    const detail = await app.inject({ url: `/api/sessions/${session.id}` })
    assert.deepEqual((detail.json().approvals as Approval[]).map(a => [a.id, a.status]), [["ap-request", "pending"]])
    assert.deepEqual((await store.listPendingApprovals([session.id])).map(a => a.id), ["ap-request"])
  })

  it("approving once tells the runner, records who decided, resumes the turn, and keeps the session asking", async t => {
    const { store, session, turns, decisions, start, decide, approvalEvents, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-approve")

    const decided = await decide("ap-approve", { approved: true })
    assert.equal(decided.statusCode, 200, decided.body)
    const { approval } = decided.json() as { approval: Approval }
    assert.deepEqual([approval.id, approval.status, approval.decidedBy, approval.always], ["ap-approve", "approved", owner, false])
    assert.match(approval.decidedAt ?? "", isoTime)
    assert.deepEqual(await store.getApproval("ap-approve"), approval)

    // The runner hears the decision exactly once, with the key only the control plane holds for this turn.
    assert.equal(turns.at(-1)?.permissionMode, "ask")
    assert.ok(turns.at(-1)?.computerKey)
    assert.deepEqual(decisions, [{
      approvalId: "ap-approve", body: { approvalId: "ap-approve", approved: true, always: false }, ownerKey: turns.at(-1)?.computerKey,
    }])
    assert.deepEqual((await approvalEvents()).at(-1), {
      kind: "approval_decision", runId: turn.runId, payload: { approvalId: "ap-approve", approved: true, decidedBy: owner },
    })
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])
    assert.equal((await store.getSession(session.id))?.permissionMode, "ask")

    await turn.complete()
    assert.equal((await store.getApproval("ap-approve"))?.status, "approved", "finishing the turn leaves a decided approval alone")
  })

  it("denying tells the runner with the reason, never switches the session to yolo, and lets the turn carry on", async t => {
    const { store, session, decisions, start, decide, approvalEvents, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-deny")

    // "always" on a denial is dropped rather than refused.
    const decided = await decide("ap-deny", { approved: false, always: true, reason: "Not that file" })
    assert.equal(decided.statusCode, 200, decided.body)
    const { approval } = decided.json() as { approval: Approval }
    assert.deepEqual([approval.status, approval.decidedBy, approval.always], ["denied", owner, false])
    assert.deepEqual(decisions.map(decision => decision.body), [
      { approvalId: "ap-deny", approved: false, always: false, reason: "Not that file" },
    ])
    assert.deepEqual((await approvalEvents()).at(-1), {
      kind: "approval_decision", runId: turn.runId,
      payload: { approvalId: "ap-deny", approved: false, decidedBy: owner, reason: "Not that file" },
    })
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])
    assert.equal((await store.getSession(session.id))?.permissionMode, "ask")
  })

  it("an approval is decided once: a second decision is refused with 409 and never reaches the runner", async t => {
    const { store, decisions, start, decide, approvalEvents } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-once")
    assert.equal((await decide("ap-once", { approved: true })).statusCode, 200)

    for (const payload of [{ approved: false }, { approved: true }, { approved: true, always: true }]) {
      const again = await decide("ap-once", payload)
      assert.deepEqual([again.statusCode, again.json().error], [409, "Approval already decided"], JSON.stringify(payload))
    }
    assert.equal(decisions.length, 1)
    assert.equal((await store.getApproval("ap-once"))?.status, "approved")
    assert.deepEqual((await approvalEvents()).map(event => event.kind), ["approval_request", "approval_decision"])
  })

  it("refuses a decision that is not a boolean, and one for an approval that does not exist, without touching the runner", async t => {
    const { store, decisions, start, decide, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-validate")

    for (const payload of [{}, { approved: "true" }, { approved: 1 }, { approved: null }]) {
      const refused = await decide("ap-validate", payload)
      assert.deepEqual([refused.statusCode, refused.json().error], [400, "Expected a boolean approval decision"], JSON.stringify(payload))
    }
    const always = await decide("ap-validate", { approved: true, always: "yes" })
    assert.deepEqual([always.statusCode, always.json().error], [400, "Expected a boolean always flag"])
    const missing = await decide("ap-does-not-exist", { approved: true })
    assert.deepEqual([missing.statusCode, missing.json().error], [404, "Session not found"])

    assert.deepEqual(decisions, [])
    assert.equal((await store.getApproval("ap-validate"))?.status, "pending")
    assert.deepEqual(await statuses(turn.runId), ["waiting_approval", "waiting_approval"])
  })

  it("only the session's owner can decide or see its approvals over HTTP; anyone else, admin or not, gets 404", async t => {
    const { app, store, session, decisions, start, decide, approvalEvents, as } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-owner-only")

    for (const cookies of [as("teammate"), as("another-admin", "admin")]) {
      for (const payload of [{ approved: true }, { approved: false }, { approved: true, always: true }]) {
        const refused = await decide("ap-owner-only", payload, cookies)
        assert.deepEqual([refused.statusCode, refused.json()], [404, { error: "Session not found" }])
      }
      const listed = await app.inject({ url: "/api/approvals", cookies })
      assert.deepEqual([listed.statusCode, listed.json()], [200, { approvals: [] }])
      const scoped = await app.inject({ url: `/api/approvals?sessionId=${session.id}`, cookies })
      assert.deepEqual([scoped.statusCode, scoped.json()], [200, { approvals: [] }])
      const detail = await app.inject({ url: `/api/sessions/${session.id}`, cookies })
      assert.equal(detail.statusCode, 404)
    }
    assert.deepEqual(decisions, [], "a refused decision never reaches the runner")
    assert.equal((await store.getApproval("ap-owner-only"))?.status, "pending")
    assert.deepEqual((await approvalEvents()).map(event => event.kind), ["approval_request"])

    // The owner still can.
    const decided = await decide("ap-owner-only", { approved: true })
    assert.equal(decided.statusCode, 200, decided.body)
    assert.equal(decided.json().approval.decidedBy, owner)
    await turn.complete()
  })

  it("decideApproval itself does not check who is deciding: it records the user it is given (callers must check)", async t => {
    const { orchestrator, decisions, start, approvalEvents } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-trusted-caller")

    const approval = await orchestrator.decideApproval("ap-trusted-caller", true, "someone-the-caller-vouched-for")
    assert.deepEqual([approval.status, approval.decidedBy], ["approved", "someone-the-caller-vouched-for"])
    assert.equal(decisions.length, 1)
    assert.deepEqual((await approvalEvents()).at(-1)?.payload,
      { approvalId: "ap-trusted-caller", approved: true, decidedBy: "someone-the-caller-vouched-for" })

    await assert.rejects(orchestrator.decideApproval("ap-unknown", true, owner),
      (error: Error & { statusCode?: number }) => error.statusCode === 404 && /Approval ap-unknown not found/.test(error.message))
    await assert.rejects(orchestrator.decideApproval("ap-trusted-caller", false, owner),
      (error: Error & { statusCode?: number }) => error.statusCode === 409 && error.message === "Approval already decided")
  })

  it("a turn with two pending approvals keeps waiting until both are decided", async t => {
    const { store, session, decisions, start, decide, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-first")
    await turn.ask("ap-second", { toolName: "Run tests", summary: "execute" })
    assert.deepEqual((await store.listPendingApprovals([session.id])).map(a => a.id).sort(), ["ap-first", "ap-second"])

    assert.equal((await decide("ap-second", { approved: false })).statusCode, 200)
    assert.deepEqual(await statuses(turn.runId), ["waiting_approval", "waiting_approval"])
    assert.deepEqual((await store.listPendingApprovals([session.id])).map(a => a.id), ["ap-first"])

    assert.equal((await decide("ap-first", { approved: true })).statusCode, 200)
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])
    assert.deepEqual(decisions.map(decision => [decision.approvalId, decision.body.approved]), [["ap-second", false], ["ap-first", true]])
  })

  it("a decision the runner fails to take is rolled back to pending, writes no decision event, and can be retried", async t => {
    const { store, decisions, decideStatuses, start, decide, approvalEvents, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-retry")

    decideStatuses.push(500)
    const failed = await decide("ap-retry", { approved: true })
    assert.equal(failed.statusCode, 500, failed.body)
    const rolledBack = await store.getApproval("ap-retry")
    assert.deepEqual([rolledBack?.status, rolledBack?.decidedBy, rolledBack?.decidedAt, rolledBack?.always], ["pending", null, null, false])
    assert.deepEqual(await statuses(turn.runId), ["waiting_approval", "waiting_approval"])
    assert.deepEqual((await approvalEvents()).map(event => event.kind), ["approval_request"])

    // The owner may change their mind on the retry.
    const retried = await decide("ap-retry", { approved: false })
    assert.equal(retried.statusCode, 200, retried.body)
    assert.equal((await store.getApproval("ap-retry"))?.status, "denied")
    assert.deepEqual(decisions.map(decision => decision.body.approved), [true, false])
    assert.deepEqual((await approvalEvents()).map(event => event.kind), ["approval_request", "approval_decision"])
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])
  })

  it("a decision the runner no longer knows (404) expires the approval instead of reopening it", async t => {
    const { store, decideStatuses, start, decide, approvalEvents, statuses } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-gone")

    decideStatuses.push(404)
    const failed = await decide("ap-gone", { approved: true })
    assert.equal(failed.statusCode, 500, failed.body)
    const expired = await store.getApproval("ap-gone")
    assert.deepEqual([expired?.status, expired?.decidedBy, expired?.decidedAt], ["expired", null, null])
    assert.deepEqual(await approvalEvents(), [
      { kind: "approval_request", runId: turn.runId, payload: { approvalId: "ap-gone", toolName: "Write notes.txt", summary: "edit", input: { path: "notes.txt" } } },
      { kind: "approval_expired", runId: turn.runId, payload: { approvalId: "ap-gone" } },
    ])
    assert.deepEqual(await statuses(turn.runId), ["running", "running"])
    const late = await decide("ap-gone", { approved: true })
    assert.deepEqual([late.statusCode, late.json().error], [409, "Approval already decided"])
  })

  it("an approval the runner reports expired is marked expired, acknowledged to the runner, and can no longer be decided", async t => {
    const { store, decisions, acknowledged, start, decide, approvalEvents, statuses, until } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-expire")

    turn.emit({ type: "approval_expired", approvalId: "ap-expire" })
    await until(async () => acknowledged.length > 0, "the expiry acknowledgement")
    assert.deepEqual(acknowledged, ["ap-expire"])
    const expired = await store.getApproval("ap-expire")
    assert.deepEqual([expired?.status, expired?.decidedBy, expired?.decidedAt], ["expired", null, null])
    assert.deepEqual((await approvalEvents()).at(-1), { kind: "approval_expired", runId: turn.runId, payload: { approvalId: "ap-expire" } })
    assert.deepEqual(await statuses(turn.runId), ["running", "running"], "the turn carries on after an expiry")

    const late = await decide("ap-expire", { approved: true })
    assert.deepEqual([late.statusCode, late.json().error], [409, "Approval already decided"])
    assert.deepEqual(decisions, [])
    await turn.complete()
    assert.equal((await store.getRun(turn.runId))?.status, "completed")
  })

  it("an approval still pending when its turn ends expires, writes no expiry event, and answers a late decision with 409", async t => {
    const { app, store, session, decisions, start, decide, approvalEvents } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-left-over")
    await turn.complete()

    assert.equal((await store.getApproval("ap-left-over"))?.status, "expired")
    assert.deepEqual((await approvalEvents()).map(event => event.kind), ["approval_request"])
    assert.deepEqual(await store.listPendingApprovals([session.id]), [])
    const listed = await app.inject({ url: `/api/approvals?sessionId=${session.id}` })
    assert.deepEqual((listed.json().approvals as Approval[]).map(a => [a.id, a.status]), [["ap-left-over", "expired"]])
    const late = await decide("ap-left-over", { approved: true })
    assert.deepEqual([late.statusCode, late.json().error], [409, "Approval already decided"])
    assert.deepEqual(decisions, [])
  })

  it("Always allow is told to the runner, stored on the approval and the event, and switches the session to yolo", async t => {
    const { store, session, decisions, start, decide, approvalEvents } = await fixture(t)
    const turn = await start()
    await turn.ask("ap-always")

    const decided = await decide("ap-always", { approved: true, always: true })
    assert.equal(decided.statusCode, 200, decided.body)
    assert.deepEqual([decided.json().approval.status, decided.json().approval.always], ["approved", true])
    assert.deepEqual(decisions.map(decision => decision.body), [{ approvalId: "ap-always", approved: true, always: true }])
    assert.deepEqual((await approvalEvents()).at(-1)?.payload, { approvalId: "ap-always", approved: true, always: true, decidedBy: owner })
    assert.equal((await store.getSession(session.id))?.permissionMode, "yolo")
  })
})

// A scripted ACP agent: it asks permission for each tool named in the prompt (comma separated),
// one after another, logs the answer it gets, and then ends the turn.
const agent = `#!${process.execPath}
const fs = require("node:fs")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const waiting = new Map()
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === undefined) return void waiting.get(id)?.(result?.outcome)
  if (id === undefined) return
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, systemPrompt: {} } } } })
  }
  if (method === "session/new") return send({ id, result: { sessionId: "native-" + process.pid } })
  if (method !== "session/prompt") return send({ id, result: {} })
  const tools = params.prompt.map(block => block.text ?? "").join("").split("\\n").at(-1).split(",")
  for (const tool of tools) {
    const outcome = await new Promise(resolve => {
      waiting.set("permission-" + tool, resolve)
      send({ id: "permission-" + tool, method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { toolCallId: "call-" + tool, title: tool, kind: "execute" },
        options: [{ optionId: "allow-forever", name: "Always", kind: "allow_always" },
          { optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Deny", kind: "reject_once" }],
      } })
    })
    fs.appendFileSync(process.env.APPROVAL_TEST_LOG, JSON.stringify({ tool, outcome }) + "\\n")
  }
  send({ id, result: { stopReason: "end_turn" } })
})
`

describe("approval flow end to end: control plane, real runner, scripted harness", () => {
  it("the harness asks, the owner decides over HTTP, and the harness gets exactly that answer", { timeout: 60_000 }, async t => {
    const cleanup = cleanupAfter(t)
    const root = await mkdtemp(join(tmpdir(), "moyai-approval-e2e-"))
    const log = join(root, "answers.log")
    const [claude] = DEFAULT_HARNESSES
    cleanup(() => rm(root, { recursive: true, force: true }))
    await writeFile(join(root, claude.command), agent, { mode: 0o700 })
    const originalPath = process.env.PATH
    cleanup(() => {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    })
    process.env.PATH = [root, originalPath].filter(Boolean).join(delimiter)
    const { privateKey, publicKey } = runnerBindKeys()
    // Binding a session resets the workspace, so the agent and its log live beside it.
    const runner = createRunnerApp({ workspaceDir: join(root, "workspace"), computer: false, bindPublicKey: publicKey })
    cleanup(() => runner.close())
    runner.addHook("preHandler", async request => {
      if (request.method !== "POST" || request.url !== "/turns") return
      const turn = request.body as RunnerTurnRequest
      turn.env = { ...turn.env, APPROVAL_TEST_LOG: log }
    })
    const endpoint = await runner.listen({ host: "127.0.0.1", port: 0 })
    const server = await createServer({
      config: loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local",
        MOYAI_LOCAL_CHECKPOINT_DIR: join(root, "checkpoints"), MOYAI_SANDBOX_ENDPOINTS: endpoint,
        MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey }),
    })
    cleanup(() => server.close())
    const { app, store } = server
    const session = await server.orchestrator.createSession({ userId: owner, harnessId: claude.id })
    const patched = await app.inject({ method: "PATCH", url: `/api/sessions/${session.id}`, payload: { permissionMode: "ask" } })
    assert.equal(patched.statusCode, 200, patched.body)
    const submitted = await app.inject({
      method: "POST", url: `/api/sessions/${session.id}/messages`, payload: { content: "edit,push,deploy" },
    })
    assert.equal(submitted.statusCode, 202, submitted.body)
    const runId = submitted.json().run.id as string

    /** Waits for the pending approval of one tool, as the owner's client would by reading the session. */
    const pending = async (tool: string) => {
      for (let i = 0; i < 2000; i++) {
        const run = await store.getRun(runId)
        assert.equal(run?.finishedAt, null, `the turn ended before asking about ${tool}: ${run?.error}`)
        const detail = await app.inject({ url: `/api/sessions/${session.id}` })
        const found = (detail.json().approvals as Approval[]).find(a => a.toolName === tool && a.status === "pending")
        if (found) return found
        await delay(10)
      }
      return assert.fail(`The harness never asked about ${tool}`)
    }
    const decide = async (tool: string, payload: Record<string, unknown>) => {
      const approval = await pending(tool)
      assert.equal((await store.getRun(runId))?.status, "waiting_approval")
      const decided = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/decide`, payload })
      assert.equal(decided.statusCode, 200, decided.body)
      return approval
    }
    const edit = await decide("edit", { approved: true })
    assert.deepEqual([edit.summary, edit.input.toolCallId, edit.input.title], ["execute", "call-edit", "edit"])
    await decide("push", { approved: false, reason: "Not yet" })
    await decide("deploy", { approved: true })

    for (let i = 0; i < 2000 && !(await store.getRun(runId))?.finishedAt; i++) await delay(10)
    const run = await store.getRun(runId)
    assert.equal(run?.status, "completed", run?.error ?? undefined)
    const answers = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(answers, [
      { tool: "edit", outcome: { outcome: "selected", optionId: "allow-once" } },
      { tool: "push", outcome: { outcome: "selected", optionId: "reject-once" } },
      { tool: "deploy", outcome: { outcome: "selected", optionId: "allow-once" } },
    ])
    const events = (await store.listEvents(session.id)).filter(event => event.kind.startsWith("approval_"))
    assert.deepEqual(events.map(event => [event.kind, event.payload.toolName ?? event.payload.approved]), [
      ["approval_request", "edit"], ["approval_decision", true],
      ["approval_request", "push"], ["approval_decision", false],
      ["approval_request", "deploy"], ["approval_decision", true],
    ])
    assert.deepEqual((await store.listApprovals(session.id)).map(a => a.status).sort(), ["approved", "approved", "denied"])
  })
})

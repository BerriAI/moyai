import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from "@slack/web-api"
import { ApprovalSchema, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerSlackRoutes } from "../routes/slack.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SlackTools } from "./access.js"
import { registerSlackTools } from "./tools.js"
import { SlackWorkspace } from "./workspace.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long",
  MOYAI_PUBLIC_URL: "https://moyai.example",
})
const actor = { userId: "owner", teamId: "team" }
const appCredentials = { clientId: "example-id", clientSecret: "example-secret", signingSecret: "example-signature" }

async function fixture(t: TestContext) {
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const sends: Record<string, unknown>[] = []
  const controls = {
    tooLong: false, reject: false, timeout: false, missingScope: false,
    member: true, unavailable: false, unlinkOnRead: false, leaveOnRead: false,
  }
  const notices: string[] = []
  const turns: RunnerTurnRequest[] = []
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://runner.example/turns")
    const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
    turns.push(turn)
    await done
    return new Response(JSON.stringify({ type: "complete", text: "Private result " + turn.slackToken }) + "\n")
  })
  const sessions = new SessionOrchestrator(
    config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config), undefined,
    async (...args) => {
      if (controls.unavailable) throw new Error("MCP unavailable")
      return tools.forTurn(...args)
    },
  )
  const workspace = new SlackWorkspace(
    store, config, sessions, undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "example-bot" }), undefined,
    async (_token, _target, text) => { notices.push(text) },
    async () => {}, async () => {},
  )
  const tools: SlackTools = new SlackTools(store, config.sessionSecret, workspace)
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  registerSlackTools(app, tools)
  t.after(async () => { finish(); await workspace.close(); await app.close(); await sandboxes.close() })
  await workspace.saveApp(null, appCredentials)
  const { url, stateCookie } = await workspace.startOAuth("admin")
  await workspace.completeOAuth("admin", "example", new URL(url).searchParams.get("state")!, stateCookie)
  const { installation } = (await workspace.current())!
  let seq = 0
  const dm = (text: string) => workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: `1700.${++seq}`, text },
  })
  const link = async () => {
    await dm("link")
    await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId: actor.teamId }, false)
  }
  await link()
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: Record<string, unknown>) => {
    if (controls.unavailable) throw new Error("private Slack diagnostic")
    switch (method) {
      case "users.conversations": return { ok: true, channels: [{ id: "C1", name: "dev" }, { id: "C2", name: "private" }] }
      case "conversations.info": return { ok: true, channel: {
        id: args.channel, is_member: args.channel !== "C3", is_mpim: args.channel === "G1", is_channel: true,
      } }
      case "conversations.members": return args.cursor
        ? { ok: true, members: controls.member && args.channel !== "C2" ? ["U2"] : [] }
        : { ok: true, members: ["U1"], response_metadata: { next_cursor: "next" } }
      case "conversations.replies":
        if (controls.unlinkOnRead) await dm("unlink")
        if (controls.leaveOnRead) controls.member = false
        return { ok: true, messages: [{ ts: args.ts, user: "U3", text: "Thread context" }] }
      case "chat.postMessage":
        if (controls.missingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        if (controls.reject) throw new WebAPIRateLimitedError(15)
        if (controls.tooLong) throw new WebAPIPlatformError({ ok: false, error: "msg_too_long" })
        sends.push(args)
        if (controls.timeout) throw new Error("network failure")
        return { ok: true, ts: `1800.${sends.length}` }
      default: throw new Error("Unexpected method")
    }
  })
  async function start(fromSlack = true, interactive = true) {
    if (fromSlack) {
      const payload = JSON.stringify({ type: "event_callback", event_id: "E1", team_id: "T1", event: {
        type: "app_mention", channel_type: "channel", channel: "C1", user: "U2", ts: "1700.123", text: "<@U1> check",
      } })
      const timestamp = String(Math.floor(Date.now() / 1000))
      const sig = createHmac("sha256", appCredentials.signingSecret).update(`v0:${timestamp}:${payload}`).digest("hex")
      const response = await app.inject({ method: "POST", url: "/hooks/slack/events", payload, headers: {
        "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + sig,
      } })
      assert.equal(response.statusCode, 200)
    } else {
      const session = await sessions.createSession({ ...actor, title: "Slack · imitation" })
      await sessions.startTurn({ ...actor, sessionId: session.id, interactive, operationKey: "C1:1700.123", prompt: "web" })
    }
    for (let i = 0; i < 100 && !turns.length; i++) await delay(2)
    assert.equal(turns.length, 1)
    return turns[0]
  }
  const rpc = (id: number, name: string, args: object, token = turns[0].slackToken, server = app) => server.inject({
    method: "POST", url: "/api/internal/slack",
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { id, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } },
  })
  async function call(id: number, name: string, args: object) {
    const response = await rpc(id, name, args)
    assert.equal(response.statusCode, 200)
    return response.json().result as { isError?: boolean; content: { text: string }[] }
  }
  async function complete() {
    finish()
    const { runId, sessionId } = turns[0]
    for (let i = 0; i < 100 && !(await store.getRun(runId))?.finishedAt; i++) await delay(2)
    assert.equal((await store.getRun(runId))?.status, "completed")
    return store.listEvents(sessionId)
  }
  return { store, start, complete, workspace, sessions, call, rpc, sends, notices, link, controls }
}

test("a signed mention binds one thread, replay across servers posts once and private output stays private", async t => {
  const { store, start, complete, workspace, call, rpc, sends, notices } = await fixture(t)
  const turn = await start()
  assert.ok(turn.slackToken)
  assert.equal(turn.replyServer, "slack")
  assert.match(turn.prompt, /came from Slack/)
  assert.equal((await rpc(1, "read_thread", {}, "wrong")).statusCode, 403)
  assert.match((await call(1, "read_thread", {})).content[0].text, /Thread context/)
  assert.match((await call(8, "read_thread", { threadTs: "1700.999" })).content[0].text, /1700.999/)
  assert.ok((await call(9, "read_thread", { channel: "C4", threadTs: "1700.999" })).isError)
  assert.ok((await call(2, "send_message", { channel: "C4", text: "wrong" })).isError)
  assert.ok((await call(3, "send_message", { threadTs: "1700.999", text: "wrong" })).isError)
  const message = { text: "**ready**" }
  const replica = Fastify()
  t.after(() => replica.close())
  registerSlackTools(replica, new SlackTools(store, config.sessionSecret, workspace))
  const first = await call(4, "send_message", message)
  assert.equal(first.isError, undefined)
  assert.deepEqual((await rpc(4, "send_message", message, turn.slackToken, replica)).json().result, first)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].channel, "C1")
  assert.equal(sends[0].thread_ts, "1700.123")
  assert.equal(sends[0].text, "\u200b*ready*\u200b")
  assert.ok((await call(4, "send_message", { text: "changed" })).isError)
  await call(5, "send_message", message)
  const events = await complete()
  assert.equal(JSON.stringify(events).includes(turn.slackToken), false)
  assert.equal(sends.length, 2)
  assert.deepEqual(notices, [])
  assert.equal((await rpc(6, "send_message", message)).statusCode, 403)
})

test("web turns require explicit, shared channels even with a Slack-like session title and operation key", async t => {
  const { start, call, controls, sends, complete } = await fixture(t)
  const turn = await start(false)
  assert.equal(turn.replyServer, undefined)
  assert.match(turn.prompt, /private Moyai chat/)
  assert.deepEqual(JSON.parse((await call(1, "list_channels", {})).content[0].text).channels, [{ id: "C1", name: "dev" }])
  for (const channel of [undefined, "D1", "G1", "C2", "C3"]) {
    assert.ok((await call(2, "send_message", { channel, text: "wrong" })).isError)
  }
  const message = { channel: "C1", text: "post" }
  await call(3, "send_message", message)
  controls.member = false
  assert.ok((await call(4, "send_message", message)).isError)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].thread_ts, undefined)
  controls.unavailable = true
  const failed = await call(5, "list_channels", {})
  assert.ok(failed.isError)
  assert.doesNotMatch(JSON.stringify(failed), /private Slack diagnostic/)
  await complete()
})

test("a definitive rate limit allows retry but a lost response cannot duplicate an accepted post", async t => {
  const { start, call, controls, sends } = await fixture(t)
  await start()
  const post = (id: number) => call(id, "send_message", { text: "update" })
  controls.reject = true
  assert.match((await post(1)).content[0].text, /15 seconds/)
  controls.reject = false
  await post(1)
  controls.tooLong = true
  assert.match((await post(2)).content[0].text, /too long/)
  controls.tooLong = false
  controls.missingScope = true
  assert.match((await post(2)).content[0].text, /reinstall/)
  controls.missingScope = false
  controls.timeout = true
  assert.match((await post(2)).content[0].text, /unconfirmed/)
  controls.timeout = false
  assert.match((await post(2)).content[0].text, /unconfirmed/)
  assert.equal(sends.length, 2)
})

test("revoking a link during a read discards its result and relinking cannot revive the old turn", async t => {
  const { start, controls, call, rpc, link } = await fixture(t)
  await start()
  controls.unlinkOnRead = true
  const result = await call(1, "read_thread", {})
  assert.ok(result.isError)
  assert.doesNotMatch(JSON.stringify(result), /Thread context/)
  await link()
  assert.equal((await rpc(2, "send_message", { text: "late" })).statusCode, 403)
})

test("a replaced sandbox loses access", async t => {
  const { store, start, rpc } = await fixture(t)
  const turn = await start(false)
  await store.incrementWriterEpoch(turn.sessionId)
  assert.equal((await rpc(1, "list_channels", {})).statusCode, 403)
})

test("leaving a channel during a read discards the result", async t => {
  const { start, controls, call } = await fixture(t)
  await start()
  controls.leaveOnRead = true
  const result = await call(1, "read_thread", {})
  assert.ok(result.isError)
  assert.doesNotMatch(JSON.stringify(result), /Thread context/)
})

test("unattended work never receives Slack tools", async t => {
  const { start, complete, sends } = await fixture(t)
  assert.equal((await start(false, false)).slackToken, undefined)
  await complete()
  assert.deepEqual(sends, [])
})

test("bot sessions cannot receive or reuse personal Slack tools", async t => {
  const { store, start, rpc, workspace } = await fixture(t)
  const { sessionId, runId, slackToken } = await start(false)
  assert.ok(slackToken)
  const tools = new SlackTools(store, config.sessionSecret, workspace)
  const run = (await store.getRun(runId))!
  for (const change of [{ botId: "bot" }, { botId: null, isBotChat: true }]) {
    await store.updateSession(sessionId, change)
    const session = (await store.getSession(sessionId))!
    const grant = await tools.forTurn(session, run, { ...actor, interactive: true }, undefined)
    assert.equal(Boolean(grant), false)
    assert.equal((await rpc(1, "list_channels", {})).statusCode, 403)
  }
})

test("an unavailable Slack integration cannot prevent a private turn", async t => {
  const { start, complete, controls, sends } = await fixture(t)
  controls.unavailable = true
  assert.equal((await start(false)).slackToken, undefined)
  await complete()
  assert.deepEqual(sends, [])
})

function recovery(t: TestContext, store: MemoryStore, sessions: SessionOrchestrator) {
  const privateNotices: string[] = []
  let failNext = false
  const replica = () => new SlackWorkspace(
    store, config, sessions, undefined, undefined, undefined, undefined,
    async () => { assert.fail("No public notices") },
    async (_token, target, text) => {
      assert.equal(target.senderId, "U2")
      assert.equal(target.channel, "C1")
      if (failNext) { failNext = false; throw new Error("Slack was unavailable") }
      privateNotices.push(text)
    },
  )
  const worker = replica(), other = replica()
  t.after(async () => { await worker.close(); await other.close() })
  return { worker, other, privateNotices, rejectNext() { failNext = true } }
}

test("after restart, approval notices remain private, deduplicated and independent of posting", async t => {
  const { store, start, workspace, sessions, call, sends, complete } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const { worker, other, privateNotices } = recovery(t, store, sessions)
  await store.createApproval(ApprovalSchema.parse({
    id: "approval", runId, sessionId, toolName: "private tool", summary: "private details", createdAt: new Date().toISOString(),
  }))
  await Promise.all([worker.recover(), other.recover()])
  await worker.recover()
  assert.equal(privateNotices.length, 1)
  assert.match(privateNotices[0], /pending approval/)
  assert.doesNotMatch(privateNotices[0], /private tool|private details/)
  assert.deepEqual(sends, [])
  assert.match((await call(1, "read_thread", {})).content[0].text, /Thread context/)
  const message = { text: "still working" }
  await call(2, "send_message", message)
  await worker.recover()
  await call(2, "send_message", message)
  assert.equal(sends.length, 1)
  assert.deepEqual((await store.listGatewayGrants("slack:turn:")).map(row => row.key.split(":")[3]).sort(), ["delivery", "watch"])
  await complete()
  await other.recover()
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
  assert.equal(privateNotices.length, 1)
})

for (const status of ["failed", "interrupted", "completed"] as const) {
  test(`after restart, ${status} without a reply tool notifies only the original requester once`, async t => {
    const { store, start, workspace, sessions, sends, controls } = await fixture(t)
    controls.unavailable = true
    const { sessionId, runId, slackToken } = await start()
    assert.equal(slackToken, undefined)
    await workspace.close()
    const { worker, other, privateNotices, rejectNext } = recovery(t, store, sessions)
    await store.appendEvent(sessionId, runId, "status", { code: "reply_unavailable", message: "Private diagnostic" })
    await store.updateRun(runId, { status, error: "Private reason", finishedAt: new Date().toISOString() })
    rejectNext()
    await worker.recover()
    assert.deepEqual(privateNotices, [])
    await Promise.all([worker.recover(), other.recover()])
    await worker.recover()
    assert.equal(privateNotices.length, 1)
    assert.match(privateNotices[0], status === "completed" ? /couldn’t reply/ : new RegExp(status))
    assert.doesNotMatch(privateNotices[0], /Private/)
    assert.deepEqual(sends, [])
    assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
  })
}

test("after restart, a slow run notifies once and a normal completion stays silent", async t => {
  const { store, start, workspace, sessions, complete } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const { worker, other, privateNotices } = recovery(t, store, sessions)
  await store.updateRun(runId, { startedAt: new Date(Date.now() - 61 * 60_000).toISOString() })
  await Promise.all([worker.recover(), other.recover()])
  await worker.recover()
  await store.appendEvent(sessionId, "another-run", "status", { code: "reply_unavailable" })
  await complete()
  await worker.recover()
  assert.equal(privateNotices.length, 1)
  assert.match(privateNotices[0], /longer than expected/)
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
})

test("recovery never replays a notice to a replaced profile", async t => {
  const { store, start, link, sessions, complete } = await fixture(t)
  const { runId, sessionId } = await start()
  await link()
  await store.createApproval(ApprovalSchema.parse({
    id: "stale", runId, sessionId, toolName: "private", summary: "private", createdAt: new Date().toISOString(),
  }))
  const notices: string[] = []
  const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => { notices.push(text) })
  t.after(() => worker.close())
  await worker.recover()
  assert.deepEqual(notices, [])
  await complete()
  await worker.recover()
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
})

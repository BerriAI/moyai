import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { request } from "node:http"
import { Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import sharp from "sharp"
import { fetch as fetchHttp, Pool } from "undici"
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from "@slack/web-api"
import { context, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { AutomationSchema, BotSchema, ApprovalSchema, TEST_PASSWORD_TOOL, type RunnerStreamEvent, type RunnerTurnRequest } from "@moyai/shared"
import { registerProxyApiAuthentication, signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerSlackRoutes } from "../routes/slack.js"
import { SessionOrchestrator, toolFirstProgress } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { registerHttpTelemetry } from "../telemetry.js"
import { SlackNotices } from "./notices.js"
import { SecretBox, WorkspaceError, type SenderLogin, type WorkspaceReply } from "../workspace/messages.js"
import { slackBlocks } from "./cards.js"
import { SlackTools } from "./access.js"
import { registerSlackFiles } from "./files.js"
import { workspaceReply } from "../workspace/reply.js"
import { slackThreadContext, threadMessage } from "./thread.js"
import { registerSlackTools } from "./tools.js"
import { deliverSlackReply, formatSlackReply, SlackWorkspace } from "./workspace.js"
import { botStore } from "../plugins/bots/store.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long",
  MOYAI_PUBLIC_URL: "https://moyai.example",
})
const actor = { userId: "owner", teamId: "team" }
const appCredentials = { clientId: "example-id", clientSecret: "example-secret", signingSecret: "example-signature" }

async function fixture(
  t: TestContext, attachment?: { id: string; name: string; url_private: string }, origin: "dm" | "channel" = "channel",
  login?: SenderLogin, allowTools = false,
) {
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const sends: Record<string, unknown>[] = []
  const controls = {
    authors: [] as Array<{ username?: string; icon_url?: string } | undefined>,
    ephemeralAuthors: [] as Array<{ username?: string; icon_url?: string } | undefined>,
    nativeReplies: [] as Array<{ target: Parameters<typeof deliverSlackReply>[1]; text: string }>,
    ephemeralReplies: [] as Array<{ target: Parameters<typeof deliverSlackReply>[1]; text: string }>,
    manifests: [] as unknown[],
    updatedApps: [] as unknown[],
    manifestUpdates: [] as unknown[],
    permissionsUpdated: false,
    loseUpdateResponse: false,
    joined: [] as unknown[],
    // The app each write went out through, and the channels a managed bot is missing from.
    writers: [] as Array<{ method: string; token?: string }>,
    botAbsent: new Set<string>(), botMissingScope: false, botRateLimited: false,
    workspaceAbsent: new Set<string>(), readers: [] as Array<string | undefined>,
    memberReads: [] as Array<string | undefined>,
    replyReaders: [] as Array<string | undefined>,
    directoryReaders: [] as Array<string | undefined>, managedDirectoryMissingScope: false,
    botUnseen: new Set<string>(), infos: [] as string[],
    managedApproval: false,
    platformError: undefined as { method: string; code: string } | undefined,
    beforeExport: undefined as (() => Promise<void>) | undefined,
    beforeInstall: undefined as (() => Promise<void>) | undefined,
    channels: new Map<string, Record<string, unknown>>(),
    afterHistory: undefined as (() => void) | undefined,
    reads: [] as string[],
    history: [] as Record<string, unknown>[],
    historyArgs: [] as Record<string, unknown>[],
    replies: [] as Record<string, unknown>[],
    user: {} as Record<string, unknown>, directoryError: undefined as string | undefined,
    tooLong: false, reject: false, timeout: false, missingScope: false,
    member: true, unavailable: false, unlinkOnRead: false, leaveOnRead: false,
    stream: [] as RunnerStreamEvent[], question: "check", offlineTools: false,
    body: undefined as ReadableStream<Uint8Array> | undefined,
    teammate: false, lookup: async () => {}, missingMembershipScope: false,
    profile: undefined as Record<string, unknown> | undefined,
    beforeMembers: async (_channel: string) => {},
  }
  const notices: string[] = []
  const turns: RunnerTurnRequest[] = []
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://runner.example/turns")
    const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
    turns.push(turn)
    if (controls.body) return new Response(controls.body)
    await done
    const events = controls.stream.length ? controls.stream : [{ type: "complete", text: "" }]
    return new Response(events.map(event => JSON.stringify(event) + "\n").join(""))
  })
  const gateway = new LiteLLMGateway(config)
  const sessions = new SessionOrchestrator(
    config, store, sandboxes, createCheckpointStorage(config), gateway, undefined,
    async (...args) => {
      if (controls.unavailable || controls.offlineTools) throw new Error("MCP unavailable")
      return tools.forTurn(...args)
    },
  )
  const workspace = new SlackWorkspace(
    store, config, sessions, login,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "example-bot" }), undefined,
    async (token, target, text, link, blocks, author) => {
      notices.push(text)
      controls.nativeReplies.push({ target, text })
      controls.authors.push(author)
      if (token === "example-managed") return deliverSlackReply(token, target, text, link, blocks, author)
      return "1800.100"
    },
    async (_token, target, text, _link, _blocks, author) => {
      controls.ephemeralReplies.push({ target, text })
      controls.ephemeralAuthors.push(author)
    }, async () => {},
  )
  const tools: SlackTools = new SlackTools(store, config.sessionSecret, workspace)
  const app = Fastify()
  registerHttpTelemetry(app)
  registerSlackRoutes(app, config, workspace)
  registerSlackTools(app, tools)
  registerSlackFiles(app, tools)
  t.after(async () => { finish(); await workspace.close(); await app.close(); await sandboxes.close() })
  await workspace.saveApp(null, appCredentials)
  const { url, stateCookie } = await workspace.startOAuth("admin")
  await workspace.completeOAuth("admin", "example", new URL(url).searchParams.get("state")!, stateCookie)
  const { installation } = (await workspace.current())!
  let seq = 0
  const dm = (text: string, user = "U2") => workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user, ts: `1700.${++seq}`, text },
  })
  const link = async () => {
    await dm("link")
    await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId: actor.teamId }, allowTools, allowTools)
  }
  await link()
  async function join(runId: string, teamId = "team") {
    controls.teammate = true
    await dm("link", "U3")
    await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: "teammate", teamId }, false)
    await workspace.messages.setPreferences(installation, { id: actor.userId, teamId: actor.teamId }, { allowOrganization: true })
    const teammate = await workspace.messages.profile(installation, "U3")
    const route = await workspace.steering.route({
      installation, channel: "C1", threadTs: "1700.123", ts: "1700.124", userId: "U3",
      isChannelReply: true, isMention: false, direct: false, message: { id: "C1:1700.124", text: "continue", metadata: {} },
    }, "T1", teammate!)
    assert.ok(route && typeof route !== "string" && route.beforeSubmit && route.source)
    await route.beforeSubmit(runId)
    return route.source
  }
  const files = {
    uploadThread: "1700.123", thread: "1700.123", ts: "1700.123", size: 4,
    uploadUrl: "https://files.slack.com/upload/example",
    posts: [] as Record<string, unknown>[], shareChecks: 0, pendingShareChecks: 0, realShareCheck: false,
    ticketError: undefined as string | undefined,
  }
  const apiCall = WebClient.prototype.apiCall
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: Record<string, unknown>) {
    if (controls.unavailable) throw new Error("private Slack diagnostic")
    if (method === controls.platformError?.method) throw new WebAPIPlatformError({ ok: false, error: controls.platformError.code })
    const managed = this.token === "example-managed"
    if (method.startsWith("files.") || method === "chat.postMessage") controls.writers.push({ method, token: this.token })
    if (managed && controls.botMissingScope && method.startsWith("files.")) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
    if (managed && method === "conversations.info" && controls.botRateLimited) throw new WebAPIRateLimitedError(15)
    if (method === "conversations.info") controls.infos.push(String(args.channel))
    if (managed && method === "conversations.info" && controls.botUnseen.has(String(args.channel))) {
      throw new WebAPIPlatformError({ ok: false, error: "channel_not_found" })
    }
    if (managed && method === "conversations.info" && controls.botAbsent.has(String(args.channel))) {
      return { ok: true, channel: { id: args.channel, is_channel: true, is_member: false } }
    }
    // Slack hides private channels from an app outside them.
    if (!managed && method === "conversations.info" && controls.workspaceAbsent.has(String(args.channel))
      && controls.channels.get(String(args.channel))?.is_private) throw new WebAPIPlatformError({ ok: false, error: "channel_not_found" })
    if (!managed && method === "conversations.info" && controls.workspaceAbsent.has(String(args.channel))) {
      return { ok: true, channel: {
        id: args.channel, is_member: false, is_channel: true, context_team_id: "T1",
        is_archived: false, is_private: false, is_shared: false, is_ext_shared: false,
        ...controls.channels.get(String(args.channel)),
      } }
    }
    switch (method) {
      case "oauth.v2.access": return { ok: true, team: { id: "T1" }, authed_user: {
        id: "U2", access_token: "example-manager", scope: "app_configurations:write,managed_apps:install,app_configurations:read",
      } }
      case "apps.manifest.create":
        controls.manifests.push(args.manifest)
        return { ok: true, app_id: "A42", credentials: { signing_secret: "example-bot-signing" } }
      case "apps.manifest.export":
        await controls.beforeExport?.()
        return { ok: true, manifest: { display_information: { name: "Docs" } } }
      case "apps.manifest.update":
        controls.updatedApps.push(args.app_id)
        controls.manifestUpdates.push(args.manifest)
        if (controls.loseUpdateResponse) throw new Error("Connection closed after Slack updated the app")
        return { ok: true, app_id: args.app_id, permissions_updated: controls.permissionsUpdated }
      case "conversations.join":
        controls.joined.push(args.channel)
        return { ok: true, channel: { id: args.channel } }
      case "conversations.list": return { ok: true, channels: [
        { id: "C1", name: "dev", is_member: true }, { id: "C3", name: "docs", is_member: false },
        { id: "C4", name: "private", is_private: true }, { id: "C5", name: "external", is_shared: true },
      ] }
      case "apps.managedInstall":
        await controls.beforeInstall?.()
        if (controls.managedApproval) throw new WebAPIPlatformError({ ok: false, error: "app_approval_request_eligible" })
        return { ok: true, team_id: "T1", api_access_tokens: { bot_access_token: "example-managed" } }
      case "auth.test": return { ok: true, team_id: "T1", user_id: "U42" }
      case "users.conversations": return { ok: true, channels: [
        { id: "C1", name: "dev" }, { id: "C2", name: "private" }, ...controls.channels.values(),
      ] }
      case "users.list":
        controls.directoryReaders.push(this.token)
        if (managed && controls.managedDirectoryMissingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        if (controls.directoryError) throw new WebAPIPlatformError({ ok: false, error: controls.directoryError })
        if (args.cursor === "crowd") return { ok: true, members: Array.from({ length: 30 }, (_, i) => (
          { id: `U10${i}`, team_id: "T1", name: `crew-${i}`, real_name: `Crew ${i}` }
        )) }
        if (args.cursor) return { ok: true, members: [
          { id: "U9", team_id: "T1", name: "yassin.h", real_name: "Yassin Hamid", profile: { display_name: "yaz" } },
          { id: "U8", team_id: "T1", name: "gone", real_name: "Yassin Former", deleted: true },
          { id: "UB", team_id: "T1", name: "helper", real_name: "Helper", is_bot: true, profile: { display_name: "Yassin Helper" } },
          { id: "US", team_id: "T2", name: "guest", real_name: "Yassin Guest" },
        ] }
        return { ok: true, members: [
          { id: "U1", team_id: "T1", name: "moe", real_name: "Moe Berri", profile: { display_name: "moe" } },
        ], response_metadata: { next_cursor: "directory-2" } }
      case "users.info":
        controls.directoryReaders.push(this.token)
        if (managed && controls.managedDirectoryMissingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        await controls.lookup()
        return { ok: true, user: { id: args.user, team_id: "T1", profile: controls.profile, ...controls.user } }
      case "conversations.info": return { ok: true, channel: {
        id: args.channel, name: args.channel === "C1" ? "dev" : undefined,
        is_member: args.channel !== "C3" && (managed || !controls.workspaceAbsent.has(String(args.channel))),
        is_mpim: args.channel === "G1", is_channel: true,
        context_team_id: "T1", is_archived: false, is_private: args.channel === "C4", is_shared: false, is_ext_shared: false,
        ...controls.channels.get(String(args.channel)),
      } }
      case "conversations.members":
        controls.memberReads.push(this.token)
        await controls.beforeMembers(String(args.channel))
        if (controls.missingMembershipScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        return args.cursor
          ? { ok: true, members: controls.member && args.channel !== "C2" ? ["U2"] : [] }
          : { ok: true, members: controls.teammate ? ["U1", "U3"] : ["U1"], response_metadata: { next_cursor: "next" } }
      case "conversations.history":
        if (!managed && controls.workspaceAbsent.has(String(args.channel))) throw new WebAPIPlatformError({ ok: false, error: "not_in_channel" })
        controls.reads.push(String(args.channel))
        controls.readers.push(this.token)
        controls.historyArgs.push(args)
        controls.afterHistory?.()
        if (controls.history.length) return {
          ok: true, messages: controls.history, response_metadata: { next_cursor: args.cursor ? "" : "older:page" },
        }
        return { ok: true, messages: [{ ts: "1700.202", user: "U3", text: "Search evidence" }] }
      case "conversations.replies":
        controls.readers.push(this.token as string | undefined)
        controls.replyReaders.push(this.token)
        if (!managed && controls.workspaceAbsent.has(String(args.channel))) throw new WebAPIPlatformError({ ok: false, error: "not_in_channel" })
        if (controls.unlinkOnRead) await dm("unlink")
        if (controls.leaveOnRead) controls.member = false
        if (controls.replies.length) return { ok: true, messages: controls.replies }
        return { ok: true, messages: [{ ts: args.ts, user: "U3", text: "Thread context", files: attachment ? [attachment] : [] }] }
      case "files.info":
        if (controls.missingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        if (args.file === "F2") {
          if (files.realShareCheck) return apiCall.call(this, method, args)
          if (++files.shareChecks <= files.pendingShareChecks) return { ok: true, file: { id: "F2" } }
          return { ok: true, file: { id: "F2", shares: { public: {
            C1: [{ ts: "1700.999", thread_ts: files.uploadThread }],
          } } } }
        }
        return { ok: true, file: { ...attachment, size: files.size, shares: { private: {
          [origin === "dm" ? "D1" : "C1"]: [{ ts: files.ts, thread_ts: files.thread }],
        } } } }
      case "files.getUploadURLExternal":
        if (controls.missingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        if (files.ticketError) throw new WebAPIPlatformError({ ok: false, error: files.ticketError })
        return { ok: true, file_id: "F2", upload_url: files.uploadUrl }
      case "files.completeUploadExternal":
        files.posts.push(args)
        if (controls.timeout) throw new Error("private network error")
        return { ok: true, files: [{ id: "F2" }] }
      case "chat.postMessage":
        if (controls.missingScope) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
        if (controls.reject) throw new WebAPIRateLimitedError(15)
        if (controls.tooLong) throw new WebAPIPlatformError({ ok: false, error: "msg_too_long" })
        sends.push(args)
        if (controls.timeout) throw new Error("network failure")
        return { ok: true, ts: `1800.${sends.length}` }
      case "reactions.add": return { ok: true }
      default: throw new Error("Unexpected method")
    }
  })
  async function receive(event: Record<string, unknown>, eventId = "E1") {
    const payload = JSON.stringify({ type: "event_callback", event_id: eventId, team_id: "T1", event })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const sig = createHmac("sha256", appCredentials.signingSecret).update(`v0:${timestamp}:${payload}`).digest("hex")
    const response = await app.inject({ method: "POST", url: "/hooks/slack/events", payload, headers: {
      "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + sig,
    } })
    assert.equal(response.statusCode, 200)
  }
  async function start(fromSlack = true, interactive = true) {
    if (fromSlack) {
      await receive({
        ...(origin === "dm" ? { type: "message", channel_type: "im", channel: "D1" }
          : { type: "app_mention", channel_type: "channel", channel: "C1" }),
        user: "U2", ts: "1700.123",
        ...(attachment ? { subtype: "file_share", files: [attachment] } : { text: "<@U1> " + controls.question }),
      })
    } else {
      const session = await sessions.createSession({ ...actor, title: "Slack · imitation" })
      await sessions.startTurn({ ...actor, sessionId: session.id, interactive, operationKey: "C1:1700.123", prompt: "web",
        initiator: interactive ? { source: "web", userId: actor.userId } : undefined })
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
  async function complete({ runId, sessionId } = turns[0]) {
    finish()
    for (let i = 0; i < 100 && !(await store.getRun(runId))?.finishedAt; i++) await delay(2)
    assert.equal((await store.getRun(runId))?.status, "completed")
    return store.listEvents(sessionId)
  }
  return { store, gateway, start, complete, workspace, sessions, call, rpc, sends, notices, link, join, controls, app, files, tools, turns, receive }
}

test("Slack tools classify platform access denials without exposing provider codes", async t => {
  const { start, call, controls } = await fixture(t)
  await start(false)
  for (const [i, [error, expected]] of [
    ["token_revoked", "access_denied"],
    ["invalid_auth", "access_denied"],
    ["access_denied", "access_denied"],
    ["missing_scope", "missing_scope"],
    ["internal_error", "unavailable"],
  ].entries()) {
    controls.directoryError = error
    const response = await call(i + 1, "find_user", { query: "Moe" })
    assert.equal(response.isError, true)
    const [carrier, guidance] = response.content[0].text.split("\n")
    assert.equal(carrier, "Moyai tool error: slack." + expected, error)
    assert.ok(!guidance.includes(error))
  }
})

test("web Slack reads skip Slack after a channel membership denial in the same run", async t => {
  const { start, call, controls, complete, sessions, turns, rpc } = await fixture(t)
  const turn = await start(false)
  const args = { channel: "C3", query: "evidence" }
  const first = await call(1, "search_messages", args)
  const checks = controls.infos.length
  assert.ok(checks > 0)
  const second = await call(2, "search_messages", args)
  assert.equal(controls.infos.length, checks, "repeated read must not call Slack again")
  for (const [response, cached] of [[first, false], [second, true]] as const) {
    assert.notEqual(response.isError, true)
    const result = JSON.parse(response.content[0].text)
    assert.deepEqual(
      { outcome: result.outcome, reason: result.reason, channel: result.channel, cached: result.cached },
      { outcome: "channel_membership_required", reason: "not_in_channel", channel: "C3", cached },
    )
    assert.match(result.message, /Do not retry reading this channel in this run/)
  }
  const thread = await call(3, "read_thread", { channel: "C3", threadTs: "1700.202" })
  assert.notEqual(thread.isError, true)
  assert.equal(JSON.parse(thread.content[0].text).cached, true)
  assert.equal(controls.infos.length, checks)
  const other = await call(4, "search_messages", { ...args, channel: "C5" })
  assert.equal(JSON.parse(other.content[0].text).matches.length, 1)

  await complete()
  controls.channels.set("C3", { is_member: true })
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  controls.body = stream.readable
  const writer = stream.writable.getWriter()
  t.after(() => writer.close())
  await sessions.startTurn({ ...actor, sessionId: turn.sessionId, interactive: true, operationKey: "new-turn", prompt: "web",
    initiator: { source: "web", userId: actor.userId } })
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(2)
  assert.ok(turns[1]?.slackToken)
  const response = await rpc(5, "search_messages", args, turns[1].slackToken)
  assert.equal(response.statusCode, 200)
  const fresh = response.json().result
  assert.equal(JSON.parse(fresh.content[0].text).matches.length, 1)
})

test("Slack history latches a platform membership denial for the originating channel", async t => {
  const { start, call, controls } = await fixture(t)
  await start()
  controls.platformError = { method: "conversations.history", code: "not_in_channel" }
  const denied = await call(1, "read_channel_history", {})
  assert.notEqual(denied.isError, true)
  assert.deepEqual(
    JSON.parse(denied.content[0].text),
    {
      outcome: "channel_membership_required", reason: "not_in_channel", channel: "C1", cached: false,
      message: "The Slack app isn’t in that channel. Ask someone there to add it with /invite. Do not retry reading this channel in this run. Use another channel if appropriate.",
    },
  )
  controls.platformError = undefined
  const checks = controls.infos.length
  const search = await call(2, "search_messages", { query: "evidence" })
  assert.notEqual(search.isError, true)
  assert.equal(JSON.parse(search.content[0].text).cached, true)
  assert.equal(controls.infos.length, checks)
})

test("an originating channel membership denial does not latch a different Slack channel", async t => {
  const { start, call, controls } = await fixture(t)
  await start()
  controls.channels.set("C1", { is_member: false })
  assert.equal((await call(1, "search_messages", { channel: "C5", query: "evidence" })).isError, true)
  controls.channels.delete("C1")
  const response = await call(2, "search_messages", { channel: "C5", query: "evidence" })
  assert.equal(JSON.parse(response.content[0].text).matches.length, 1)
})

test("Slack tools name why a conversation is unreachable and what to do next", async t => {
  const { start, call, controls } = await fixture(t)
  await start(false)
  let id = 0
  const check = async (name: string, args: object, expected: string, guidance: RegExp) => {
    const response = await call(++id, name, args)
    assert.equal(response.isError, true)
    const [carrier, message] = response.content[0].text.split("\n")
    assert.equal(carrier, "Moyai tool error: slack." + expected)
    assert.match(message, guidance)
    if (controls.platformError) assert.ok(!message.includes(controls.platformError.code))
  }
  const search = (channel: string) => ({ channel, query: "evidence" })
  const thread = (channel: string) => ({ channel, threadTs: "1700.202" })

  await check("search_messages", search("C2"), "requester_not_in_channel", /join/)
  controls.platformError = { method: "conversations.info", code: "channel_not_found" }
  await check("search_messages", search("C5"), "channel_not_found", /channel ID/)
  controls.platformError = { method: "conversations.replies", code: "thread_not_found" }
  await check("read_thread", thread("C5"), "thread_not_found", /root/)
  for (const code of ["invalid_auth", "token_revoked"]) {
    controls.platformError = { method: "conversations.info", code }
    await check("search_messages", search("C5"), "access_denied", /reconnect Slack/)
  }
  controls.platformError = { method: "conversations.info", code: "restricted_action" }
  await check("search_messages", search("C5"), "access_denied", /Slack admin/)
  controls.platformError = undefined
  controls.channels.set("C5", { is_archived: true })
  await check("search_messages", search("C5"), "access_denied", /archived/)
})

test("Slack tools tell a channel policy denial apart from a missing invite", async t => {
  const { start, call, controls } = await fixture(t)
  await start()
  controls.channels.set("C3", { is_private: true })
  const private_ = await call(1, "search_messages", { channel: "C3", query: "evidence" })
  assert.equal(private_.content[0].text.split("\n")[0], "Moyai tool error: slack.access_denied")
  assert.match(private_.content[0].text, /only public channels/)
  assert.doesNotMatch(private_.content[0].text, /\/invite/)
  controls.channels.set("C1", { is_ext_shared: true })
  const shared = await call(2, "search_messages", { channel: "C5", query: "evidence" })
  assert.match(shared.content[0].text, /shared outside the workspace, so other channels/)
})

test("Slack tools classify installation loss after access validation as access denied", async t => {
  const { start, call, workspace } = await fixture(t)
  await start(false)
  const botClient = workspace.botClient.bind(workspace)
  t.mock.method(workspace, "botClient", () => botClient("replaced-installation"))

  const response = await call(1, "list_channels", {})
  assert.equal(response.isError, true)
  assert.equal(response.content[0].text, "Moyai tool error: slack.access_denied\nSlack is disconnected.")
})

test("signed Slack callbacks emit private-safe decision spans and matching logs", async t => {
  const { app, complete, turns, workspace, sessions, store } = await fixture(t)
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    context.disable()
    trace.disable()
    await provider.shutdown()
  })
  const info = t.mock.method(console, "info", () => {})
  const warn = t.mock.method(console, "warn", () => {})
  const address = await app.listen({ host: "127.0.0.1", port: 0 })
  const privateText = "this Slack message must stay private"
  const mention = { type: "app_mention", channel: "C1", channel_type: "channel", user: "U2", ts: "1777.123", text: "<@U1> " + privateText }
  const callback = (event: object, event_id = "Ev1") => ({ type: "event_callback", team_id: "T1", event_id, event })
  const send = async (body: object, retry?: number, valid = true) => {
    const payload = JSON.stringify(body)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = createHmac("sha256", valid ? appCredentials.signingSecret : "wrong").update(`v0:${timestamp}:${payload}`).digest("hex")
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(address + "/hooks/slack/events", { method: "POST", headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(payload),
        "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + signature,
        ...(retry === undefined ? {} : { "x-slack-retry-num": retry }),
      } }, res => {
        res.resume()
        res.on("end", () => resolve(res.statusCode))
      })
      req.on("error", reject)
      req.end(payload)
    })
  }
  assert.equal(await send(callback(mention), undefined, false), 401)
  assert.equal(await send({ type: "url_verification", challenge: privateText }), 200)
  assert.equal(await send({ type: "app_uninstalled", event_id: "Ev9" }), 200)
  assert.equal(await send(callback({ ...mention, type: "reaction_added" }, "Ev2")), 200)
  assert.equal(await send(callback({ ...mention, type: "message" }, "Ev3")), 200)
  assert.equal(await send(callback({ ...mention, bot_id: "B1" }, "Ev4")), 200)
  const startTurn = sessions.startTurn.bind(sessions)
  let releaseDispatch!: () => void
  const dispatchGate = new Promise<void>(resolve => { releaseDispatch = resolve })
  t.mock.method(sessions, "startTurn", async (...args: Parameters<typeof startTurn>) => {
    const result = await startTurn(...args)
    await dispatchGate
    return result
  })
  try {
    assert.equal(await send(callback(mention)), 200)
    assert.equal(await send(callback(mention), 1), 200)
    for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
    assert.equal(turns.length, 1)
    const spans = exporter.getFinishedSpans()
    const runStart = spans.find(s => s.name === "moyai.session.run.start")
    assert.ok(runStart)
    const sameTrace = spans.filter(s => s.spanContext().traceId === runStart.spanContext().traceId)
    assert.ok(!sameTrace.some(s => s.name === "moyai.slack.inbox.dispatch"))
    const dispatch = sameTrace.find(s => s.name === "moyai.slack.inbox.dispatch.start")
    assert.ok(dispatch, "dispatch parent should be exported while dispatch is still running")
    const webhook = sameTrace.find(s => s.name === "POST /hooks/slack/events.start")
    assert.ok(webhook)
    assert.equal(dispatch.parentSpanId, webhook.spanContext().spanId)
    const acquired = sameTrace.find(s => s.name === "moyai.slack.inbox.decision" && s.attributes["slack.disposition"] === "lease_acquired")
    assert.ok(acquired)
    assert.equal(acquired.parentSpanId, dispatch.spanContext().spanId)
    assert.equal(runStart.parentSpanId, dispatch.spanContext().spanId)
  } finally {
    releaseDispatch()
  }
  await complete()
  assert.equal(await send(callback({ ...mention, user: "U3", ts: "1777.124" }, "Ev5")), 200)
  assert.equal(await send(callback({ ...mention, type: "message", user: "U4", ts: "1777.125", thread_ts: mention.ts, text: privateText }, "Ev6")), 200)
  assert.equal(await send(callback({ ...mention, type: "message", subtype: "message_changed",
    ts: "1777.126", message: { ts: mention.ts, text: "changed" }, previous_message: mention }, "Ev7")), 200)
  t.mock.method(sessions, "startTurn", async () => { throw new TypeError(privateText + appCredentials.signingSecret) })
  assert.equal(await send(callback({ ...mention, ts: "1777.127" }, "Ev8")), 200)
  const decisions = () => exporter.getFinishedSpans().filter(span => span.name === "moyai.slack.inbox.decision")
  for (let i = 0; i < 100 && !decisions().some(span => span.attributes["slack.reason"] === "dispatch_error"); i++) await delay(5)
  t.mock.method(store, "listGatewayGrants", async () => { throw new TypeError(privateText) })
  workspace.start()
  for (let i = 0; i < 100 && !decisions().some(span => span.attributes["slack.reason"] === "recovery_error"); i++) await delay(5)
  const attrs = decisions().map(span => span.attributes)
  const logs = [...info.mock.calls, ...warn.mock.calls].map(({ arguments: args }) => String(args[0]))
    .filter(line => line.startsWith('{"message":"Slack inbox decision"')).map(line => JSON.parse(line))
  const expectDecision = (disposition: string, reason: string) => {
    const attributes = attrs.find(a => a["slack.disposition"] === disposition && a["slack.reason"] === reason)
    assert.ok(attributes, `${disposition}: ${reason}`)
    assert.deepEqual(logs.find(line => Object.entries(attributes).every(([key, value]) => line[key] === value)),
      { message: "Slack inbox decision", ...attributes })
    return attributes
  }
  for (const [disposition, reason] of [
    ["rejected", "invalid_signature"], ["filtered", "url_verification"], ["filtered", "unsupported_event_type"],
    ["filtered", "not_mention_or_dm"], ["filtered", "bot_author"], ["stored", "received"], ["lease_acquired", "received"],
    ["notice_sent", "sender_unlinked"], ["ignored", "sender_unlinked"], ["cancelled", "edit_or_delete"],
  ]) expectDecision(disposition, reason)
  assert.equal(expectDecision("deduped", "duplicate_message")["slack.retry_num"], 1)
  assert.ok(attrs.some(a => a["slack.event.id"] === "Ev9"
    && a["slack.disposition"] === "filtered" && a["slack.reason"] === "unsupported_event_type"))
  const admitted = expectDecision("admitted", "turn_queued")
  assert.equal(admitted["moyai.run_id"], turns[0].runId)
  assert.equal(admitted["moyai.session_id"], turns[0].sessionId)
  assert.equal(expectDecision("failed", "dispatch_error")["error.type"], "TypeError")
  assert.equal(expectDecision("failed", "recovery_error")["error.type"], "TypeError")
  const spans = exporter.getFinishedSpans()
  for (const decision of decisions().filter(s => ["stored", "deduped", "admitted", "filtered"].includes(String(s.attributes["slack.disposition"])))) {
    assert.ok(spans.some(span => span.name === "POST /hooks/slack/events" && span.spanContext().traceId === decision.spanContext().traceId))
  }
  const output = JSON.stringify({ attrs, logs })
  assert.ok(!output.includes(privateText))
  assert.ok(!output.includes(appCredentials.signingSecret))
  if (process.env.MOYAI_SHOW_SLACK_DECISIONS === "1") {
    for (const attributes of attrs) t.diagnostic(JSON.stringify({ span: "moyai.slack.inbox.decision", ...attributes }))
    for (const log of logs) t.diagnostic(JSON.stringify(log))
  }
})

test("signed Slack callbacks preserve the status of settings failures", async t => {
  const { app, store } = await fixture(t)
  await store.updateGatewayGrant("slack:workspace", async () => "unreadable settings")
  const warn = t.mock.method(console, "warn", () => {})
  const payload = JSON.stringify({ type: "event_callback" })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac("sha256", appCredentials.signingSecret).update(`v0:${timestamp}:${payload}`).digest("hex")
  const response = await app.inject({ method: "POST", url: "/hooks/slack/events", payload, headers: {
    "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + signature,
  } })
  assert.equal(response.statusCode, 503)
  assert.match(response.json().message, /Could not decrypt Slack settings/)
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(String(call.arguments[0]))), [{
    message: "Slack inbox decision", "slack.disposition": "failed", "slack.reason": "webhook_error",
    "error.type": "WorkspaceError",
  }])
})

test("file-only history retains visible names even when Slack omits a file ID", () => {
  const file = { name: "R&amp;D.txt", preview: "private snippet" }
  const plain = threadMessage({ ts: "1.2", files: [file] }, "U1")
  assert.equal(plain?.text, file.name)
  assert.equal(plain?.files, undefined)
  const linked = threadMessage({ ts: "1.2", files: [{ ...file, id: "F1" }] }, "U1")
  assert.equal(linked?.text, "")
  assert.deepEqual(linked?.files, [{ id: "F1", name: file.name }])
})

test("a shared message keeps its permalink and quoted text as a share ref", () => {
  const attachments = [
    { from_url: "https://example.slack.com/archives/C1/p123", author_name: "ana", text: "the original message", ts: "123.456" },
    { title_link: "http://insecure.example.com", text: "" }, // no https link and no text: dropped
    { fallback: "x".repeat(600) },
    { from_url: "https://a.example.com/" + "y".repeat(700), author_name: "b".repeat(200), text: "long url dropped" },
  ]
  const message = threadMessage({ ts: "1.2", text: "can we address this gap?", attachments }, "U1")
  assert.equal(message?.text, "can we address this gap?")
  assert.deepEqual(message?.shares?.[0], {
    url: "https://example.slack.com/archives/C1/p123", author: "ana", text: "the original message",
  })
  assert.equal(message?.shares?.length, 3)
  assert.equal(message?.shares?.[1].text?.length, 501)
  // Oversized URLs are dropped and authors truncated so shares stay bounded.
  assert.deepEqual(message?.shares?.[2], { author: "b".repeat(120), text: "long url dropped" })
  // A forward with no typed comment is still a visible message.
  const bare = threadMessage({ ts: "1.3", attachments: [attachments[0]] }, "U1")
  assert.equal(bare?.text, "")
  assert.equal(bare?.shares?.length, 1)
})

test("Slack history trims large forwards per message and keeps the surrounding conversation", async () => {
  const attachments = Array.from({ length: 5 }, (_, n) => ({
    from_url: `https://example.com/${n}/${"x".repeat(365)}`, text: "q".repeat(500),
  }))
  const forwards = ["11", "12", "13"].map(ts => ({ ts, user: "U1", text: "forward", attachments }))
  const messages = [{ ts: "10", user: "U1", text: "before" }, ...forwards, { ts: "14", user: "U1", text: "after" }]
  const client = new WebClient(undefined, { fetch: async () => Response.json({ ok: true, messages }) })
  const history = await slackThreadContext(client, "C1", "10", "15", "U1")
  assert.ok(history)
  assert.match(history, /Partial history · earliest visible timestamp 10/)
  assert.ok(history.includes('"before"') && history.includes('"after"'))
  for (const forward of forwards) {
    const line = history.split("\n").find(line => line.startsWith(`> [${forward.ts}]`))
    assert.ok(line)
    assert.ok(line.length <= 2_000)
    assert.ok(line.includes(attachments[0].from_url) && line.includes(attachments[1].from_url))
    assert.ok(!line.includes(attachments[2].from_url))
  }
})

test("older runners replay only the opening and result after a worker restart", async t => {
  const { store, start, complete, workspace, sessions, controls, notices } = await fixture(t)
  controls.question = "what prs do i have open"
  controls.stream = [
    { type: "delta", text: "Checking the catalog." },
    { type: "tool_call", callId: "1", name: "catalog", input: {} },
    { type: "tool_result", callId: "1", output: "private details", isError: false },
    { type: "delta", text: "Retrying." },
    { type: "tool_call", callId: "2", name: "search", input: {} },
    { type: "tool_result", callId: "2", output: "private results", isError: false },
    { type: "delta", text: "You have " }, { type: "delta", text: "92 open PRs." },
    { type: "complete", text: "Checking the catalog.Retrying.You have 92 open PRs." },
  ]
  const { sessionId } = await start()
  await workspace.close()
  await complete()
  assert.equal(notices.length, 0)
  const replica = () => new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, target, text) => {
      assert.deepEqual(target, { channel: "C1", threadTs: "1700.123", senderId: "U2" })
      notices.push(text)
      return "1800.100"
    })
  const a = replica(), b = replica()
  t.after(async () => { await a.close(); await b.close() })
  await Promise.all([a.recover(), b.recover()])
  await a.recover()
  assert.deepEqual(notices, ["Checking the catalog.", "You have 92 open PRs."])
  const events = await store.listEvents(sessionId)
  assert.ok(events.some(e => e.kind === "assistant_message" && String(e.payload.text).includes("Retrying.")))
  assert.deepEqual(events.filter(e => e.payload.mirrored).map(e => e.payload.ts), Array(2).fill("1800.100"))
})

test("tool discovery preserves the live opening and final answer across recovery", async t => {
  const { store, controls, start, complete, workspace, notices } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  await start() // Redelivery of the same signed Slack event.
  emit({ type: "tool_call", callId: "search", name: "ToolSearch", input: {} })
  emit({ type: "tool_result", callId: "search", output: "private tools", isError: false })
  emit({ type: "delta", text: "Looking" })
  emit({ type: "delta", text: " now." })
  emit({ type: "message", text: "Looking now." })
  emit({ type: "tool_call", callId: "read", name: "private tool", input: {} })
  for (let i = 0; !notices.length && i < 100; i++) await delay(5)
  assert.equal((await store.getRun(runId))?.status, "running")
  assert.deepEqual(notices, ["Looking now."])
  await workspace.recover()
  emit({ type: "tool_result", callId: "read", output: "private results", isError: false })
  emit({ type: "message", text: "Looking now." })
  emit({ type: "tool_call", callId: "test", name: "test", input: {} })
  emit({ type: "message", text: "Running tests." })
  emit({ type: "status", code: "long_wait", message: "Waiting for tests." })
  for (let i = 0; i < 100; i++) {
    if ((await store.listEvents(sessionId)).some(e => e.payload.text === "Running tests.")) break
    await delay(5)
  }
  await workspace.recover()
  assert.deepEqual(notices, ["Looking now."])
  emit({ type: "tool_result", callId: "test", output: "private results", isError: false })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Looking now.Looking now.Running tests.Done." })
  stream.close()
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, ["Looking now.", "Done."])
})

test("a long wait posts a live status after a silent tool and private narration, without replacing the final answer", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    await provider.shutdown()
    trace.disable()
    context.disable()
  })
  const { store, controls, start, complete, workspace, notices } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  emit({ type: "tool_call", callId: "start", name: "Bash", input: {} })
  emit({ type: "tool_result", callId: "start", output: "private results", isError: false })
  emit({ type: "delta", text: "The task is running." })
  emit({ type: "message", text: "The task is running." })
  emit({ type: "tool_call", callId: "wait", name: "wait_for_task", input: {} })
  const message = "I’m waiting for the background task to finish."
  emit({ type: "status", code: "long_wait", message })
  for (let i = 0; !notices.length && i < 100; i++) await delay(5)
  assert.equal((await store.getRun(runId))?.status, "running")
  assert.deepEqual(notices, [message])
  await workspace.recover()
  await workspace.recover()
  assert.equal((await store.listEvents(sessionId, 0)).filter(event =>
    event.runId === runId && event.kind === "conversation_changed" && event.payload.mirrored).length, 1)
  emit({ type: "delta", text: "Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, [message, "Done."])
  const timings = exporter.getFinishedSpans().filter(span => span.name === "moyai.run.first_visible_reply")
  assert.equal(timings.length, 1)
  assert.equal(timings[0].attributes["moyai.reply.surface"], "slack")
  assert.equal(timings[0].attributes["moyai.reply.kind"], "progress")
  assert.equal(timings[0].attributes["moyai.run_id"], runId)
})

test("a rejected long-wait status retries once without marking the final reply unavailable", async t => {
  const { store, controls, start, complete, workspace, notices } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const message = "Waiting for the background task."
  const prepareReply = workspace.prepareReply.bind(workspace)
  let attempts = 0
  t.mock.method(workspace, "prepareReply", async (...args: Parameters<typeof workspace.prepareReply>) => {
    const post = await prepareReply(...args)
    return async (target: Parameters<typeof post>[0], text: string) => {
      if (text === message) {
        attempts++
        if (attempts === 1) throw new WorkspaceError("Slack channel access is unavailable.", 403)
        throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
      }
      return post(target, text)
    }
  })
  const { runId, sessionId } = await start()
  emit({ type: "tool_call", callId: "wait", name: "wait_for_task", input: {} })
  emit({ type: "status", code: "long_wait", message })
  for (let i = 0; attempts < 2 && i < 100; i++) {
    await workspace.recover()
    await delay(5)
  }
  await workspace.recover()
  assert.equal(attempts, 2)
  assert.equal((await store.getRun(runId))?.status, "running")
  emit({ type: "delta", text: "Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
  await workspace.recover()
  assert.equal(attempts, 2)
  assert.deepEqual(notices, ["Done."])
  assert.deepEqual(controls.ephemeralAuthors, [])
  assert.ok(!(await store.listEvents(sessionId)).some(event => event.kind === "status" &&
    ["reply_refused", "reply_unavailable"].includes(String(event.payload.code))))
})

function shrinkToolFirstProgress(t: TestContext) {
  const saved = { ...toolFirstProgress }
  Object.assign(toolFirstProgress, { deadlineMs: 50, serverGraceMs: 25 })
  t.after(() => { Object.assign(toolFirstProgress, saved) })
}

test("the server reports tool-first progress once when the runner never does", async t => {
  shrinkToolFirstProgress(t)
  const { store, controls, start, complete, workspace, notices } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  // A runner build that predates progressDeadline looks up tools and works silently.
  emit({ type: "tool_call", callId: "search", name: "ToolSearch", input: {} })
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  const waits = async () => (await store.listEvents(sessionId)).filter(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait")
  for (let i = 0; !(await waits()).length && i < 200; i++) await delay(5)
  assert.deepEqual((await waits()).map(event => event.payload.message), ["I’m running a command."])
  await workspace.recover()
  assert.deepEqual(notices, ["I’m running a command."])
  emit({ type: "tool_call", callId: "edit", name: "Edit", input: {} })
  await delay(150)
  assert.equal((await waits()).length, 1, "later silent tool calls must not repeat the notice")
  emit({ type: "delta", text: "Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, ["I’m running a command.", "Done."])
})

test("a busy silent tool with slow commits still gets tool-first progress on time", async t => {
  shrinkToolFirstProgress(t)
  const { store, controls, start, complete } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const { runId, sessionId } = await start()
  const appendEvent = store.appendEvent.bind(store)
  t.mock.method(store, "appendEvent", async (...args: Parameters<typeof store.appendEvent>) => {
    if (args[2] === "tool_call") await delay(20)
    return appendEvent(...args)
  })
  // One burst of tool calls that takes far longer to save than the deadline.
  const calls = Array.from({ length: 40 }, (_, index): RunnerStreamEvent =>
    ({ type: "tool_call", callId: `run-${index}`, name: "Bash", input: {} }))
  stream.enqueue(Buffer.from(calls.map(event => JSON.stringify(event) + "\n").join("")))
  const events = () => store.listEvents(sessionId)
  const waits = async () => (await events()).filter(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait")
  for (let i = 0; !(await waits()).length && i < 400; i++) await delay(5)
  assert.equal((await waits()).length, 1)
  const saved = async () => (await events()).filter(event => event.runId === runId && event.kind === "tool_call").length
  assert.ok(await saved() < calls.length, "the notice must not wait for the burst to be saved")
  for (let i = 0; await saved() < calls.length && i < 400; i++) await delay(5)
  stream.enqueue(Buffer.from(JSON.stringify({ type: "complete", text: "Done." }) + "\n"))
  stream.close()
  await complete()
})

test("a turn that speaks before its tools never gets server tool-first progress", async t => {
  shrinkToolFirstProgress(t)
  const { store, controls, start, complete } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  emit({ type: "delta", text: "Checking the repo." })
  emit({ type: "message", text: "Checking the repo." })
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  await delay(200)
  assert.ok(!(await store.listEvents(sessionId)).some(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait"))
  emit({ type: "delta", text: " Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Checking the repo. Done." })
  stream.close()
  await complete()
})

test("a runner that reports its own tool-first progress keeps the only notice", async t => {
  shrinkToolFirstProgress(t)
  const { store, controls, start, complete } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  emit({ type: "status", code: "long_wait", message: "I’m running a command." })
  await delay(200)
  const waits = (await store.listEvents(sessionId)).filter(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait")
  assert.equal(waits.length, 1, "the server fallback must stand down for a runner that honors progressDeadline")
  emit({ type: "delta", text: "Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
})

test("a late runner notice identical to the server fallback is dropped, distinct ones still flow", async t => {
  shrinkToolFirstProgress(t)
  const { store, controls, start, complete } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { runId, sessionId } = await start()
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  const waits = async () => (await store.listEvents(sessionId)).filter(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait")
  for (let i = 0; !(await waits()).length && i < 200; i++) await delay(5)
  assert.deepEqual((await waits()).map(event => event.payload.message), ["I’m running a command."])
  // A slow runner that still honors progressDeadline repeats the fallback word for word.
  emit({ type: "status", code: "long_wait", message: "I’m running a command." })
  await delay(150)
  assert.equal((await waits()).length, 1, "the word-for-word runner repeat of the fallback must be dropped")
  // Distinct runner notices (a background wait, a compaction) still flow.
  emit({ type: "status", code: "long_wait", message: "I’m waiting on a background task." })
  for (let i = 0; (await waits()).length < 2 && i < 200; i++) await delay(5)
  assert.deepEqual((await waits()).map(event => event.payload.message),
    ["I’m running a command.", "I’m waiting on a background task."])
  emit({ type: "delta", text: "Done." })
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
})

test("a failed wait status can retry after the reply cursor advances without a visible reply", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "Done." }]
  const { sessionId, runId } = await start()
  await workspace.close()
  const message = "Waiting for the background task."
  const attempts: string[] = []
  const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => {
      attempts.push(text)
      if (attempts.length === 1 || text === "Still running.") {
        throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
      }
      return "1800.100"
    },
  )
  t.after(() => worker.close())
  await store.appendEvent(sessionId, runId, "tool_call", { name: "wait_for_task" })
  await store.appendEvent(sessionId, runId, "status", { code: "long_wait", message })
  await store.appendEvent(sessionId, runId, "user_message", { text: "Still running?", steered: "accepted" })
  await store.appendEvent(sessionId, runId, "assistant_segment", { text: "Still running." })
  await worker.recover()
  assert.deepEqual(attempts, [message, "Still running."])
  await worker.recover()
  await worker.recover()
  assert.deepEqual(attempts, [message, "Still running.", message])
  await complete()
})

test("a rate-limited long-wait status waits for Slack's retry delay", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "Done." }]
  const { sessionId, runId } = await start()
  await workspace.close()
  const message = "Waiting for the background task."
  const attempts: string[] = [], posts: string[] = [], privateNotices: string[] = []
  const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => {
      attempts.push(text)
      if (attempts.length === 1) throw new WebAPIRateLimitedError(10)
      posts.push(text)
      return "1800.100"
    },
    async (_token, _target, text) => { privateNotices.push(text) },
  )
  t.after(() => worker.close())
  await store.appendEvent(sessionId, runId, "tool_call", { name: "wait_for_task" })
  await store.appendEvent(sessionId, runId, "status", { code: "long_wait", message })
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  await worker.recover()
  t.mock.timers.tick(9_999)
  await worker.recover()
  assert.deepEqual(attempts, [message])
  t.mock.timers.tick(1)
  await worker.recover()
  assert.deepEqual(attempts, [message, message])
  assert.deepEqual(posts, [message])
  await complete()
  await worker.recover()
  assert.deepEqual(posts, [message, "Done."])
  assert.deepEqual(privateNotices, [])
})

test("a live correction gets its own reply, skipping narration already in flight", async t => {
  const { store, start, workspace, sessions, complete, controls, notices } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => { notices.push(text) })
  t.after(() => worker.close())
  const emit = (kind: "assistant_delta" | "assistant_segment" | "user_message", text: string) =>
    store.appendEvent(sessionId, runId, kind, { text, ...(kind === "user_message" && { steered: "accepted" }) })
  await emit("assistant_segment", "Checking.")
  await worker.recover()
  await emit("assistant_delta", "Reading files.")
  await emit("user_message", "What are you doing?")
  await emit("assistant_segment", "Reading files.")
  await emit("assistant_delta", "I’m checking the order of events.")
  await emit("assistant_segment", "I’m checking the order of events.")
  await emit("assistant_segment", "Now running tests.")
  await worker.recover()
  assert.deepEqual(notices, ["Checking.", "I’m checking the order of events."])
  controls.stream = [{ type: "message", text: "Fixed." }, { type: "complete", text: "Fixed." }]
  await complete()
  await worker.recover()
  assert.deepEqual(notices, ["Checking.", "I’m checking the order of events.", "Fixed."])
})

for (const during of ["opening", "whitespace"] as const) {
  test(`an interruption during ${during} does not hide the response after recovery`, async t => {
    const { store, start, workspace, sessions, notices, complete, controls } = await fixture(t)
    const { runId, sessionId } = await start()
    await workspace.close()
    const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async (_token, _target, text) => { notices.push(text) })
    t.after(() => worker.close())
    const emit = (kind: "assistant_delta" | "assistant_segment" | "user_message", text: string) =>
      store.appendEvent(sessionId, runId, kind, { text, ...(kind === "user_message" && { steered: "accepted" }) })
    if (during === "whitespace") {
      await emit("assistant_segment", "Checking.")
      await worker.recover()
      await emit("assistant_delta", "  \n")
      await store.appendEvent(sessionId, runId, "tool_call", { name: "Read", callId: "1" })
    } else {
      await emit("assistant_delta", "Checking.")
    }
    await emit("user_message", "What are you doing?")
    if (during === "opening") await emit("assistant_segment", "Checking.")
    await worker.recover()
    assert.deepEqual(notices, ["Checking."])
    await emit("assistant_delta", "I’m checking the layout.")
    await emit("assistant_segment", "I’m checking the layout.")
    await emit("assistant_segment", "Running tests.")
    await worker.recover()
    await worker.recover()
    assert.deepEqual(notices, ["Checking.", "I’m checking the layout."])
    controls.stream = [{ type: "message", text: "Fixed." }, { type: "complete", text: "Fixed." }]
    await complete()
    await worker.recover()
    assert.deepEqual(notices, ["Checking.", "I’m checking the layout.", "Fixed."])
  })
}

test("a silent start posts nothing until the result, including after recovery", async t => {
  const { store, start, workspace, sessions, complete, controls, sends } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const worker = new SlackWorkspace(store, config, sessions)
  t.after(() => worker.close())
  await store.appendEvent(sessionId, runId, "tool_call", { callId: "search", name: "ToolSearch" })
  await store.appendEvent(sessionId, runId, "tool_call", { callId: "1", name: "Read" })
  await worker.recover()
  const link = `<${new URL(config.publicUrl).origin}/sessions/${sessionId}|[↗︎]>`
  assert.equal(sends.length, 0)
  await store.appendEvent(sessionId, runId, "assistant_segment", { text: "Running tests." })
  await worker.recover()
  assert.equal(sends.length, 0)
  controls.stream = [{ type: "message", text: "Done." }, { type: "complete", text: "Running tests. Done." }]
  await complete()
  await worker.recover()
  assert.deepEqual(sends.map(s => s.text), [`Done. ${link}`])
})

test("a signed greeting gets just the model’s answer, including after recovery", async t => {
  const { start, complete, controls, workspace, notices } = await fixture(t)
  controls.question = "hey"
  controls.stream = [{ type: "message", text: "Hey!" }, { type: "complete", text: "Hey!" }]
  const turn = await start()
  assert.match(turn.prompt, /Answer greetings and quick questions in a single message/)
  assert.match(turn.prompt, /Before your first tool call on a task,.*one short line/)
  await workspace.recover()
  assert.deepEqual(notices, [])
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, ["Hey!"])
})

test("a completed question reaches the thread with a session link and no progress or previews", async t => {
  const { store, controls, start, complete, workspace, sessions, sends } = await fixture(t)
  controls.stream = [
    { type: "message", text: "Checking." },
    { type: "message", text: "Running tests." },
    { type: "message", text: "Which branch should I use?" },
    { type: "complete", text: "Checking. Running tests. Which branch should I use?" },
  ]
  const { sessionId } = await start()
  await workspace.close()
  const events = await complete()
  const worker = new SlackWorkspace(store, config, sessions)
  t.after(() => worker.close())
  await worker.recover()
  await worker.recover()
  const link = `<${new URL(config.publicUrl).origin}/sessions/${sessionId}|[↗︎]>`
  assert.deepEqual(sends, ["Checking.", "Which branch should I use?"].map(text => ({
    channel: "C1", thread_ts: "1700.123", text: `${text} ${link}`, unfurl_links: false, unfurl_media: false,
  })))
  assert.equal(events.find(e => e.kind === "assistant_message")?.payload.text, "Checking. Running tests. Which branch should I use?")
})

test("a cleanup tool after a distinct final answer still delivers the answer once", async t => {
  const { controls, start, complete, workspace, notices } = await fixture(t)
  const segments = ["Checking.", "Found it."]
  controls.stream = [
    { type: "message", text: "Checking." },
    { type: "message", text: "Found it." },
    { type: "tool_call", callId: "cleanup", name: "cleanup", input: {} },
    { type: "complete", text: "Found it.", segments },
  ]
  await start()
  await complete()
  await workspace.recover()
  await workspace.recover()
  assert.deepEqual(notices, segments)
})

test("a turn ending on a tool keeps the joined transcript in Moyai", async t => {
  const { controls, start, complete, workspace, notices } = await fixture(t)
  controls.stream = [
    { type: "message", text: "Checking." },
    { type: "message", text: "Running tests." },
    { type: "tool_call", callId: "test", name: "test", input: {} },
    { type: "tool_result", callId: "test", output: "private", isError: false },
    { type: "complete", text: "Checking. Running tests." },
  ]
  await start()
  const events = await complete()
  await workspace.recover()
  assert.deepEqual(notices, ["Checking."])
  assert.equal(events.find(e => e.kind === "assistant_message")?.payload.text, "Checking. Running tests.")
})

test("a blank reply after a tool does not replay earlier narration after recovery", async t => {
  const { controls, start, complete, workspace, notices } = await fixture(t)
  controls.stream = [
    { type: "tool_call", callId: "1", name: "history", input: {} },
    { type: "message", text: "Reading." },
    { type: "message", text: "Checking the thread." },
    { type: "tool_call", callId: "2", name: "read", input: {} },
    { type: "delta", text: " \n" },
    { type: "complete", text: "Checking the thread.", segments: ["Reading.", "Checking the thread."] },
  ]
  await start()
  await complete()
  await workspace.recover()
  await workspace.recover()
  assert.deepEqual(notices, [])
})

function mention(workspace: SlackWorkspace, ts: string, text: string) {
  return workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "app_mention", channel_type: "channel", channel: "C1", user: "U2",
      thread_ts: "1700.123", ts, text: "<@U1> " + text },
  })
}

test("sleep blocks tool posts only to the paused thread until a new tag", async t => {
  const { workspace, start, sends, call } = await fixture(t)
  await start(false)
  await mention(workspace, "1700.124", "!model")
  await mention(workspace, "1700.125", "sleep")
  const post = (id: number, threadTs: string) => call(id, "send_message", { channel: "C1", threadTs, text: "Update" })
  assert.ok((await post(1, "1700.123")).isError)
  assert.equal((await post(2, "1700.999")).isError, undefined)
  await mention(workspace, "1700.126", "!help")
  assert.equal((await post(1, "1700.123")).isError, undefined)
  assert.deepEqual(sends.map(sent => sent.thread_ts), ["1700.999", "1700.123"])
})

test("sleep defers a pending approval until resume and delivers it once", async t => {
  const { workspace, start, store, sessions } = await fixture(t)
  const { runId, sessionId } = await start()
  await mention(workspace, "1700.124", "sleep")
  await store.createApproval(ApprovalSchema.parse({
    id: "approval", runId, sessionId, toolName: "test", summary: "test", createdAt: new Date().toISOString(),
  }))
  const { worker, other, privateNotices } = recovery(t, store, sessions)
  await worker.recover()
  assert.equal(privateNotices.length, 0)
  await mention(workspace, "1700.125", "!help")
  await other.recover()
  await worker.recover()
  assert.equal(privateNotices.length, 1)
  assertApprovalNotice(privateNotices[0])
})

test("sleep suppresses a running turn's replies during live delivery and recovery", async t => {
  const { workspace, start, complete, controls, notices, store } = await fixture(t)
  controls.stream = [{ type: "complete", text: "Done" }]
  await start()
  await mention(workspace, "1700.124", "sleep")
  await complete()
  await workspace.recover()
  await workspace.recover()
  assert.deepEqual(notices, [])
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
})

test("queued turns keep their original delivery contract", () => {
  assert.equal(workspaceReply(undefined), undefined)
  const pending = workspaceReply({ kind: "slack", senderId: "U2" })
  assert.equal(pending?.streamMessages, undefined)
  assert.equal(pending?.replyServer, "slack")
  assert.match(pending!.instructions, /send_message/)
})

for (const outcome of ["rate limit", "ambiguous", "too long"] as const) {
  test(`native delivery handles a ${outcome} response across restart`, async t => {
    const { store, controls, start, complete, workspace, sessions } = await fixture(t)
    controls.stream = [{ type: "complete", text: "Results" }]
    await start()
    await workspace.close()
    await complete()
    const posts: string[] = [], privateNotices: string[] = []
    let attempts = 0
    const worker = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async (_token, _target, text) => {
        attempts++
        if (attempts === 1 && outcome === "rate limit") throw new WebAPIRateLimitedError(0)
        if (outcome === "too long") throw new WebAPIPlatformError({ ok: false, error: "msg_too_long" })
        posts.push(text)
        if (outcome === "ambiguous") throw new Error("lost network response")
        return "1800.100"
      },
      async (_token, _target, text) => { privateNotices.push(text) },
    )
    t.after(() => worker.close())
    await worker.recover()
    await worker.recover()
    await worker.recover()
    assert.equal(attempts, outcome === "rate limit" ? 2 : 1)
    assert.deepEqual(posts, outcome === "too long" ? [] : ["Results"])
    assert.equal(privateNotices.length, outcome === "rate limit" ? 0 : 1)
    assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
  })
}

for (const failure of ["too long", "uncertain", "missing scope"] as const) {
  test(`a ${failure} update cannot stall later replies or spam failure notices`, async t => {
    const { store, start, workspace, sessions, complete, controls } = await fixture(t)
    controls.stream = [{ type: "complete", text: "First.Second." }]
    const { sessionId, runId } = await start()
    await workspace.close()
    const attempts: string[] = [], notices: string[] = []
    const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async (_token, _target, text) => {
        attempts.push(text)
        if (text === "First.") {
          if (failure === "uncertain") throw new Error("lost response")
          throw new WebAPIPlatformError({ ok: false, error: failure === "too long" ? "msg_too_long" : "missing_scope" })
        }
        return "1800.102"
      },
      async (_token, _target, text) => { notices.push(text) },
    )
    t.after(() => replica.close())
    await store.appendEvent(sessionId, runId, "assistant_segment", { text: "First." })
    await replica.recover()
    await replica.recover()
    assert.deepEqual(attempts, ["First."])
    assert.deepEqual(notices, [])
    await store.appendEvent(sessionId, runId, "assistant_segment", { text: "Second." })
    await replica.recover()
    assert.deepEqual(attempts, ["First."])
    assert.deepEqual(notices, [])
    await complete()
    await replica.recover()
    await replica.recover()
    assert.deepEqual(attempts, ["First.", "Second."])
    assert.equal(notices.length, 1)
    assert.match(notices[0], failure === "missing scope" ? /reinstall/ : /confirm delivery/)
  })
}

test("a failure before sending a message leaves no claim and recovery can retry", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "Results" }]
  const { runId } = await start()
  await workspace.close()
  await complete()
  const attempts: string[] = []
  const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => { attempts.push(text) })
  t.after(() => replica.close())
  const prepare = t.mock.method(replica, "prepareReply", async () => { throw new Error("refresh unavailable") })
  await replica.recover()
  assert.deepEqual(await store.listGatewayGrants(`slack:turn:${runId}:native:`), [])
  prepare.mock.restore()
  await replica.recover()
  await replica.recover()
  assert.deepEqual(attempts, ["Results"])
})

test("a second worker cannot skip a slow in-flight post or send a false failure notice", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "One. Two.", segments: ["One.", "Two."] }]
  await start()
  await workspace.close()
  await complete()
  const posts: string[] = [], notices: string[] = []
  let ready!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { ready = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const replica = () => new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => {
      posts.push(text)
      if (text === "One.") { ready(); await held }
    }, async (_token, _target, text) => { notices.push(text) })
  const first = replica(), other = replica()
  t.after(async () => { await first.close(); await other.close() })
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() })
  const recovery = first.recover()
  await started
  try {
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(30_000)
      await new Promise(resolve => setImmediate(resolve))
    }
    await other.recover()
    assert.deepEqual(posts, ["One."])
  } finally {
    release()
    await recovery
  }
  await other.recover()
  assert.deepEqual(posts, ["One.", "Two."])
  assert.deepEqual(notices, [])
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
})

for (const removed of [false, true]) {
  test(`a failed speaker lookup retries after recovery and rechecks access (removed: ${removed})`, async t => {
    const { store, start, workspace, sessions, complete, controls, join } = await fixture(t)
    controls.stream = [{ type: "complete", text: "Answer" }]
    const { runId } = await start()
    await join(runId)
    await workspace.close()
    await complete()
    const posts: string[] = []
    const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async (_token, _target, text) => { posts.push(text) })
    t.after(() => replica.close())
    controls.lookup = async () => {
      throw removed ? new WebAPIRateLimitedError(0) : new Error("Slack temporarily offline")
    }
    await replica.recover()
    assert.deepEqual(posts, [])
    assert.ok(await store.getGatewayGrant(`slack:turn:${runId}:watch`))
    controls.teammate = !removed
    controls.lookup = async () => {}
    await replica.recover()
    await replica.recover()
    assert.deepEqual(posts, removed ? [] : ["Answer"])
    assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
  })
}

test("a legacy completion resumes at the original final index after rate limiting", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "One. Progress. Two.", segments: ["One.", "Progress.", "Two.", " "] }]
  await start()
  await workspace.close()
  await complete()
  const attempts: string[] = []
  const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
    async (_token, _target, text) => {
      attempts.push(text)
      if (attempts.length === 2) throw new WebAPIRateLimitedError(0)
    })
  t.after(() => replica.close())
  await replica.recover()
  await replica.recover()
  assert.deepEqual(attempts, ["One.", "Two.", "Two."])
})

for (const origin of ["channel", "dm"] as const) {
  test(`a signed ${origin} request can answer without a Slack MCP`, async t => {
    const { start, complete, controls, workspace, notices } = await fixture(t, undefined, origin)
    controls.offlineTools = true
    controls.stream = [{ type: "complete", text: "Hello." }]
    const turn = await start()
    assert.equal(turn.slackToken, undefined)
    assert.equal(turn.streamMessages, true)
    assert.match(turn.prompt, /Skip progress updates/)
    assert.match(turn.workspaceInstructions ?? "", /Answer like a teammate/)
    assert.match(turn.prompt, /leave the reply blank/)
    assert.match(turn.prompt, /attach the screenshot or recording directly with send_file/)
    assert.match(turn.workspaceInstructions ?? "", /Keep tables and long output in the attached file instead of the chat unless asked/)
    assert.match(turn.prompt, origin === "dm" ? /direct message/ : /shared thread/)
    await complete()
    await workspace.recover()
    assert.deepEqual(notices, ["Hello."])
  })
}

for (const reason of ["silence", "left", "relinked", "web", "unconfirmed", "rejected"] as const) {
  test(`native delivery handles ${reason} without duplicate or misplaced replies`, async t => {
    const { start, complete, controls, workspace, link, call, sends, notices } = await fixture(t)
    controls.stream = [{ type: "complete", text: reason === "silence" ? "  " : "Result" }]
    controls.question = "Post an update to <#C5>."
    await start(reason !== "web")
    if (reason === "left") controls.member = false
    if (reason === "relinked") await link()
    if (reason === "unconfirmed" || reason === "rejected") {
      controls.timeout = reason === "unconfirmed"
      controls.reject = reason === "rejected"
      assert.ok((await call(1, "send_message", { channel: "C5", text: "sent" })).isError)
    }
    await complete()
    await workspace.recover()
    assert.deepEqual(notices, reason === "rejected" || reason === "unconfirmed" ? ["Result"] : [])
    assert.equal(sends.length, reason === "unconfirmed" ? 1 : 0)
  })
}

for (const scenario of ["live", "restarted", "teammate"] as const) {
  test(`a signed mention without channel read access keeps replies in place (${scenario})`, async t => {
    const { start, complete, workspace, controls, join, store, sessions, notices, rpc } = await fixture(t)
    controls.question = "hi"
    controls.stream = [{ type: "complete", text: "Hi!" }]
    const { runId, sessionId } = await start()
    if (scenario === "teammate") await join(runId)
    controls.missingMembershipScope = true
    const read = await rpc(1, "read_thread", {})
    assert.ok(read.statusCode === 403 || read.json().result.isError)
    if (scenario === "live") {
      await complete()
      await workspace.recover()
      assert.deepEqual(notices, ["Hi!"])
      return
    }

    await workspace.close()
    await complete()
    const posts: string[] = []
    const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async (_token, target, text) => {
        assert.deepEqual(target, { channel: "C1", threadTs: "1700.123", senderId: "U2" })
        posts.push(text)
        return "1800.100"
      },
      async (_token, _target, text) => { notices.push(text) },
    )
    t.after(() => replica.close())
    const installation = (await replica.current())!.installation
    assert.ok(await replica.messages.isLinked(installation, actor.userId))
    assert.equal((await replica.threadFor((await store.getSession(sessionId))!))?.senderId, "U2")
    await replica.recover()
    await replica.recover()
    assert.deepEqual(posts, scenario === "teammate" ? [] : ["Hi!"])
    assert.equal(notices.length, scenario === "teammate" ? 1 : 0)
  })
}

for (const scenario of ["live", "restarted"] as const) {
  test(`a reply refused by the membership guard stays out of Slack and records one reason (${scenario})`, async t => {
    const { start, complete, workspace, controls, store, sessions, notices, sends } = await fixture(t)
    const warns: unknown[][] = []
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args) })
    controls.stream = [{ type: "message", text: "Hi!" }, { type: "complete", text: "Hi!" }]
    // The signed mention is accepted and the run completes, but Slack never
    // lists the requester among the channel members when the reply goes out.
    controls.member = false
    const { runId, sessionId } = await start()
    if (scenario === "live") {
      await complete()
      await workspace.recover()
    } else {
      await workspace.close()
      await complete()
      const replica = new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
        async () => { assert.fail("Unexpected public delivery") },
        async () => { assert.fail("Unexpected private notice") })
      t.after(() => replica.close())
      await replica.recover()
      await replica.recover()
    }
    assert.deepEqual(notices, [])
    assert.deepEqual(sends, [])
    const refusals = (await store.listEvents(sessionId)).filter(e => e.kind === "status" && e.payload.code === "reply_refused")
    assert.equal(refusals.length, 1)
    assert.equal(refusals[0].runId, runId)
    assert.equal(refusals[0].payload.reason, "channel_access")
    assert.match(String(refusals[0].payload.message), /withheld/)
    assert.doesNotMatch(JSON.stringify(refusals[0].payload), /Hi!|C1|U2/)
    const logged = warns.filter(args => args[0] === "Slack reply delivery refused")
    assert.equal(logged.length, 1)
    assert.deepEqual(logged[0][1], { sessionId, runId, reason: "channel_access" })
    assert.doesNotMatch(JSON.stringify(logged), /Hi!|C1|U2/)
  })
}

for (const failure of ["append", "release"] as const) {
  test(`a restarted Slack notifier records exactly one refusal after a failed ${failure}`, async t => {
    const { start, complete, workspace, controls, store, sessions, notices, sends } = await fixture(t)
    controls.member = false
    controls.stream = [{ type: "complete", text: "Result" }]
    const { runId, sessionId } = await start()
    await workspace.close()
    await complete()

    const replica = () => new SlackWorkspace(store, config, sessions, undefined, undefined, undefined, undefined,
      async () => { assert.fail("Unexpected public delivery") },
      async () => { assert.fail("Unexpected private notice") })
    const first = replica()
    t.after(() => first.close())
    const appendEvent = store.appendEvent.bind(store)
    const updateGatewayGrant = store.updateGatewayGrant.bind(store)
    const watchKey = `slack:turn:${runId}:watch`
    let appended = false
    let failed = false
    t.mock.method(store, "appendEvent", async (...args: Parameters<MemoryStore["appendEvent"]>) => {
      if (args[3].code !== "reply_refused") return appendEvent(...args)
      if (failure === "append" && !failed) {
        failed = true
        throw new Error("Refusal write failed")
      }
      const event = await appendEvent(...args)
      appended = true
      return event
    })
    t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<MemoryStore["updateGatewayGrant"]>) => {
      if (failure === "release" && args[0] === watchKey && appended && !failed) {
        failed = true
        throw new Error("Worker lost after committing refusal")
      }
      await updateGatewayGrant(...args)
    })
    t.mock.method(console, "warn", () => {})
    const refusals = async () => (await store.listEvents(sessionId))
      .filter(event => event.runId === runId && event.kind === "status" && event.payload.code === "reply_refused")
    await first.recover()
    assert.equal(failed, true)
    assert.equal((await refusals()).length, failure === "append" ? 0 : 1)
    await first.close()

    const later = Date.now() + 61_000
    t.mock.method(Date, "now", () => later)
    const restarted = replica()
    t.after(() => restarted.close())
    await restarted.recover()
    assert.deepEqual((await refusals()).map(event => event.payload.reason), ["channel_access"])
    assert.deepEqual(notices, [])
    assert.deepEqual(sends, [])
  })
}

for (const outcome of ["reply", "blank", "org access revoked", "channel membership revoked", "thread asleep", "thread resumed"] as const) {
  test(`anonymous Slack follow-up: ${outcome}`, async t => {
    const { start, complete, workspace, controls, store, receive, turns } = await fixture(t, undefined, "channel", {
      hasActiveGrant: async id => id === actor.userId,
      account: async id => ({
        user: { id, teamId: actor.teamId, email: "", name: "Owner", role: "member" }, revision: "test-sign-in",
      }),
    }, true)
    const first = await start()
    assert.ok(first.slackToken)
    await complete()
    controls.nativeReplies.length = 0
    const { installation } = (await workspace.current())!
    controls.teammate = true
    let response!: ReadableStreamDefaultController<Uint8Array>
    controls.body = new ReadableStream({ start(controller) { response = controller } })
    let closed = false
    const finish = (text: string) => {
      if (closed) return
      closed = true
      response.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", text }) + "\n"))
      response.close()
    }
    t.after(() => finish(""))

    await receive({
      type: "message", channel_type: "channel", channel: "C1", user: "U3",
      thread_ts: "1700.123", ts: "1700.124", text: "What should we check next?",
    }, "E2")
    for (let i = 0; i < 100 && (turns.length < 2 || !controls.ephemeralReplies.length); i++) await delay(5)
    assert.equal(turns.length, 2)
    const turn = turns[1]
    assert.equal(turn.sessionId, first.sessionId)
    assert.equal((await store.getRun(turn.runId))?.initiatorUserId, null)
    assert.equal(turn.slackToken, undefined)
    assert.equal(turn.sessionLookup, undefined)
    assert.equal(controls.ephemeralReplies.length, 1)
    assert.deepEqual(controls.ephemeralReplies[0].target, { channel: "C1", threadTs: "1700.123", senderId: "U3" })
    assert.match(controls.ephemeralReplies[0].text, /Sign in if prompted and confirm the link/)

    if (outcome === "org access revoked") {
      await workspace.messages.setPreferences(installation, { id: actor.userId, teamId: actor.teamId }, { allowOrganization: false })
    }
    if (outcome === "channel membership revoked") controls.teammate = false
    if (outcome === "thread asleep" || outcome === "thread resumed") {
      const control = (text: string, eventId: string, ts: string) => receive({
        type: "app_mention", channel_type: "channel", channel: "C1", user: "U2",
        thread_ts: "1700.123", ts, text: `<@U1> ${text}`,
      }, eventId)
      const asleep = () => workspace.steering.asleep(installation, "C1", "1700.123")
      await control("sleep", "E3", "1700.125")
      for (let i = 0; i < 100 && !await asleep(); i++) await delay(5)
      assert.equal(await asleep(), true)
      if (outcome === "thread resumed") {
        await control("!help", "E4", "1700.126")
        for (let i = 0; i < 100 && await asleep(); i++) await delay(5)
        assert.equal(await asleep(), false)
      }
    }
    finish(outcome === "blank" ? " " : "Check the logs.")
    await complete(turn)
    await workspace.recover()

    assert.deepEqual(controls.nativeReplies, outcome === "reply" || outcome === "thread resumed" ? [{
      target: { channel: "C1", threadTs: "1700.123", senderId: "U2" }, text: "Check the logs.",
    }] : [])
    const refusals = (await store.listEvents(turn.sessionId))
      .filter(event => event.runId === turn.runId && event.kind === "status" && event.payload.code === "reply_refused")
    assert.deepEqual(refusals.map(event => event.payload.reason),
      outcome.endsWith("revoked") ? ["participant_unauthorized"] : [])
  })
}

test("a reply after the requester relinks is withheld with its reason recorded", async t => {
  const { start, complete, workspace, controls, store, link, notices, sends } = await fixture(t)
  controls.stream = [{ type: "complete", text: "Result" }]
  const { runId, sessionId } = await start()
  await link() // Rotates the requester's linkId while the turn is running.
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, [])
  assert.deepEqual(sends, [])
  const refusals = (await store.listEvents(sessionId)).filter(e => e.kind === "status" && e.payload.code === "reply_refused")
  assert.equal(refusals.length, 1)
  assert.equal(refusals[0].runId, runId)
  assert.equal(refusals[0].payload.reason, "sender_unlinked")
  assert.doesNotMatch(JSON.stringify(refusals[0].payload), /Result|C1|U2/)
})

test("a signed DM saves only attachment references without fetching private DM history", async t => {
  const attachment = { id: "F2", name: "review.pdf", url_private: "https://files.example.com/private" }
  const { start, complete, workspace } = await fixture(t, attachment, "dm")
  const turn = await start()
  const authored = (await complete()).find(event => event.kind === "user_message")!
  assert.deepEqual(authored.payload.files, [{ id: "F2", name: "review.pdf" }])
  assert.equal(JSON.stringify(authored).includes(attachment.url_private), false)
  const page = await workspace.sessionThread({ id: actor.userId, teamId: actor.teamId }, turn.sessionId)
  assert.deepEqual(page.messages, [])
})

test("Slack downloads verify every redirect and never send credentials to delivery hosts", async t => {
  const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
  const { start, app, controls } = await fixture(t, attachment)
  const turn = await start()
  const download = () => app.inject({
    method: "POST", url: "/api/internal/slack/download",
    headers: { authorization: "Bearer " + turn.slackToken }, payload: { fileId: "F1" },
  })
  const hops = [
    "download/plot.png", "https://files-edge.slack.com/example", "https://files-origin.slack.com/example",
    "https://downloads.slack-edge.com/example", "https://slack-files.com/example",
  ]
  const calls: [string, boolean][] = []
  let cancelled = 0
  let revoke = false
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, "manual")
    calls.push([url.hostname, new Headers(init.headers).has("authorization")])
    const location = hops.shift()
    if (location) return new Response(new ReadableStream({ cancel() { cancelled++ } }), {
      status: 302, headers: { location },
    })
    if (revoke) controls.member = false
    return new Response("plot")
  })
  const result = await download()
  assert.equal(result.rawPayload.toString(), "plot")
  assert.deepEqual(calls, [
    ["files.slack.com", true], ["files.slack.com", true],
    ["files-edge.slack.com", false], ["files-origin.slack.com", false],
    ["downloads.slack-edge.com", false], ["slack-files.com", false],
  ])
  assert.equal(cancelled, 5)
  for (const target of ["https://files.slack.com.example.org/demo", "http://slack-files.com/demo", "https://example.org"]) {
    calls.length = 0
    hops.push("https://slack-files.com/example", target)
    assert.equal((await download()).statusCode, 403)
    assert.deepEqual(calls, [["files.slack.com", true], ["slack-files.com", false]])
  }
  hops.push("https://slack-files.com/example", attachment.url_private)
  revoke = true
  assert.equal((await download()).statusCode, 403)
  assert.deepEqual(calls.at(-1), ["files.slack.com", false])
})

test("Slack avatar downloads require a run grant in every authenticated deployment", async t => {
  const { start, controls, tools } = await fixture(t)
  const turn = await start()
  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  const png = Buffer.from("89504e470d0a1a0a", "hex")
  t.mock.method(globalThis, "fetch", async () => new Response(png))
  for (const authMode of ["accounts", "litellm", "proxy"] as const) {
    const server = Fastify()
    t.after(() => server.close())
    registerProxyApiAuthentication(server, { ...config, authMode }, async () => null)
    registerSlackFiles(server, tools)
    const avatar = (token?: string) => server.inject({
      method: "POST", url: "/api/internal/slack/avatar",
      headers: token ? { authorization: "Bearer " + token } : {},
      payload: { user: "U2" },
    })
    assert.equal((await avatar(turn.slackToken)).statusCode, 200, authMode)
    assert.equal((await avatar()).statusCode, 403, authMode)
  }
})

for (const fromSlack of [false, true]) {
  test(`Slack avatar downloads recheck ${fromSlack ? "channel membership" : "web grants"} after transfer`, async t => {
    const { start, app, controls, store } = await fixture(t)
    const turn = await start(fromSlack)
    controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
    const png = Buffer.from("89504e470d0a1a0a", "hex")
    const avatar = () => app.inject({
      method: "POST", url: "/api/internal/slack/avatar",
      headers: { authorization: "Bearer " + turn.slackToken }, payload: { user: "U2" },
    })
    let revoke = false
    t.mock.method(globalThis, "fetch", async () => {
      if (revoke) {
        if (fromSlack) controls.member = false
        else await store.incrementWriterEpoch(turn.sessionId)
      }
      return new Response(png)
    })
    assert.deepEqual((await avatar()).rawPayload, png)
    revoke = true
    assert.equal((await avatar()).statusCode, 403)
  })
}

test("Slack avatar downloads can finish authorization after the transfer deadline", async t => {
  const { start, app, controls } = await fixture(t)
  const turn = await start()
  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  const png = Buffer.from("89504e470d0a1a0a", "hex")
  t.mock.method(globalThis, "fetch", async () => {
    controls.beforeMembers = async () => { deadline.abort() }
    return new Response(png)
  })
  const result = await app.inject({
    method: "POST", url: "/api/internal/slack/avatar",
    headers: { authorization: "Bearer " + turn.slackToken }, payload: { user: "U2" },
  })
  assert.equal(deadline.signal.aborted, true)
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.rawPayload, png)
})

test("Slack avatar downloads cancel a stalled image stream at the deadline", async t => {
  const { start, app, controls } = await fixture(t)
  const turn = await start()
  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  let cancelled = false
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("89504e470d0a1a0a", "hex"))
      setImmediate(() => deadline.abort())
    },
    cancel() { cancelled = true },
  })))
  const result = await app.inject({
    method: "POST", url: "/api/internal/slack/avatar",
    headers: { authorization: "Bearer " + turn.slackToken }, payload: { user: "U2" },
  })
  assert.equal(result.statusCode, 502)
  assert.equal(cancelled, true)
})

test("An unexplained Slack file failure names its cause on the span without the host", async t => {
  const { start, app, controls } = await fixture(t)
  const turn = await start()
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    context.disable()
    trace.disable()
    await provider.shutdown()
  })
  const avatar = async () => {
    exporter.reset()
    const response = await app.inject({
      method: "POST", url: "/api/internal/slack/avatar",
      headers: { authorization: "Bearer " + turn.slackToken }, payload: { user: "U2" },
    })
    const span = exporter.getFinishedSpans().find(span => span.name === "POST /api/internal/slack/avatar")
    assert.ok(span)
    return { status: response.statusCode, attributes: span.attributes }
  }
  controls.profile = { image_512: "https://secure.gravatar.com/avatar/example.jpg" }
  let failure: unknown = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Connect Timeout Error (attempted address: secure.gravatar.com:443)"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
    }),
  })
  t.mock.method(globalThis, "fetch", async () => { throw failure })
  const unreachable = await avatar()
  assert.equal(unreachable.status, 502)
  assert.equal(unreachable.attributes["moyai.slack.file_failure"], "TypeError:UND_ERR_CONNECT_TIMEOUT")
  assert.doesNotMatch(JSON.stringify(unreachable.attributes), /gravatar|fetch failed|Connect Timeout/i)

  failure = Object.assign(new Error("secure.gravatar.com"), { name: "secure.gravatar.com", code: "not a code" })
  assert.equal((await avatar()).attributes["moyai.slack.file_failure"], "Error")
  failure = "secure.gravatar.com"
  assert.equal((await avatar()).attributes["moyai.slack.file_failure"], "unknown")

  controls.profile = { image_512: "https://files.slack.com/files-pri/example/plot.png" }
  const refused = await avatar()
  assert.equal(refused.status, 403)
  assert.equal(refused.attributes["moyai.slack.file_failure"], undefined, "a recognised refusal is not a failure")
})

test("Slack avatar downloads verify every host and raster content and never send credentials", async t => {
  const { start, app, controls } = await fixture(t)
  const turn = await start()
  const avatar = (user = "U2") => app.inject({
    method: "POST", url: "/api/internal/slack/avatar",
    headers: { authorization: "Bearer " + turn.slackToken }, payload: { user },
  })
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("avatar")])
  const hops: string[] = []
  const calls: [string, boolean][] = []
  let body: Buffer | string | ReadableStream<Uint8Array> = png
  let oversize = false
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, "manual")
    calls.push([url.href, new Headers(init.headers).has("authorization")])
    const location = hops.shift()
    if (location) return new Response(null, { status: 302, headers: { location } })
    return new Response(body, oversize ? { headers: { "content-length": String(17 * 1024 * 1024) } } : undefined)
  })
  controls.profile = { image_512: "https://avatars.slack-edge.com/example-512.png" }
  hops.push("https://secure.gravatar.com/avatar/example", "https://a.slack-edge.com/default.png")
  const image = await avatar()
  assert.equal(image.statusCode, 200)
  assert.deepEqual(image.rawPayload, png)
  assert.equal(image.headers["x-moyai-extension"], ".png")
  assert.equal(image.headers["cache-control"], "private, no-store")
  assert.deepEqual(calls, [
    ["https://avatars.slack-edge.com/example-512.png", false],
    ["https://secure.gravatar.com/avatar/example", false],
    ["https://a.slack-edge.com/default.png", false],
  ])

  calls.length = 0
  controls.profile = {
    image_512: "https://avatars.slack-edge.com/example-512.png",
    image_original: "https://avatars.slack-edge.com/original.jpg",
  }
  assert.equal((await avatar()).statusCode, 200)
  assert.deepEqual(calls, [["https://avatars.slack-edge.com/original.jpg", false]])

  calls.length = 0
  controls.profile = { image_512: "https://files.slack.com/files-pri/example/plot.png" }
  assert.equal((await avatar()).statusCode, 403)
  assert.equal(calls.length, 0, "disallowed hosts are never contacted")

  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  hops.push("https://example.org/avatar.png")
  assert.equal((await avatar()).statusCode, 403)

  body = "<html>sign in</html>"
  assert.equal((await avatar()).statusCode, 403, "non-raster content is rejected")
  body = png
  oversize = true
  assert.equal((await avatar()).statusCode, 403)
  oversize = false

  let cancelled = false
  body = new ReadableStream({
    start(controller) {
      controller.enqueue(png)
      controller.enqueue(new Uint8Array(16 * 1024 * 1024))
    },
    cancel() { cancelled = true },
  })
  assert.equal((await avatar()).statusCode, 403, "enforce the limit without content-length")
  assert.equal(cancelled, true)

  controls.profile = {}
  assert.equal((await avatar()).statusCode, 403)
  assert.equal((await avatar("plain-text")).statusCode, 400)
  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  controls.lookup = async () => { throw new WebAPIPlatformError({ ok: false, error: "user_not_found" }) }
  assert.equal((await avatar()).statusCode, 404)
})

test("Slack upload denials return and trace only a safe reason", async t => {
  const { app, start, complete, workspace, controls, files } = await fixture(t)
  const turn = await start()
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    context.disable()
    trace.disable()
    await provider.shutdown()
  })
  let requestId = 0
  const check = async (reason: string, target: object = {}, token = turn.slackToken) => {
    exporter.reset()
    const metadata = Buffer.from(JSON.stringify({ requestId: ++requestId, filename: "private-name.png", text: "private comment", ...target }))
    const payload = Buffer.concat([metadata, Buffer.from("plot")])
    const response = await app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: {
        authorization: "Bearer " + token, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
      },
    })
    assert.equal(response.statusCode, 403)
    assert.deepEqual(response.json(), { reason })
    const span = exporter.getFinishedSpans().find(span => span.name === "POST /api/internal/slack/upload")
    assert.equal(span?.attributes["moyai.slack.upload_denial"], reason)
    assert.doesNotMatch(JSON.stringify(span?.attributes), /private-name|private comment|authorization/i)
  }

  await check("destination_mismatch", { channel: "C2" })
  await check("destination_mismatch", { threadTs: "1700.999" })
  await check("invalid_grant", {}, "invalid")
  controls.member = false
  await check("channel_access_denied")
  controls.member = true
  let paused = true
  t.mock.method(workspace.steering, "asleep", async () => paused)
  await check("thread_paused")
  paused = false
  files.uploadUrl = "https://blocked.example/upload/file"
  await check("upload_url_rejected")
  t.mock.method(workspace.messages, "linkedSender", async () => null)
  await check("access_denied")
  await complete()
  await check("turn_inactive")
  assert.equal(files.posts.length, 0)
})

for (const [status, reason] of [[403, "destination_mismatch"], [400, "invalid_framing"]] as const) {
  test(`a streaming Slack upload can succeed immediately after an early ${status}`, async t => {
    const { app, start, files } = await fixture(t)
    const { slackToken } = await start()
    const address = await app.listen({ host: "127.0.0.1", port: 0 })
    const pool = new Pool(address, { connections: 1 })
    t.after(() => pool.destroy())
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      assert.equal(url.hostname, "files.slack.com")
      assert.equal((await new Request(url, init).arrayBuffer()).byteLength, 4)
      return new Response("ok")
    })
    const upload = (metadata: Buffer, length: number, body: AsyncIterable<Buffer>, size: number, signal: AbortSignal) =>
      fetchHttp(address + "/api/internal/slack/upload", {
        method: "POST", dispatcher: pool, duplex: "half", signal, body,
        headers: {
          authorization: "Bearer " + slackToken, "content-type": "application/vnd.moyai.slack-file",
          "content-length": String(metadata.length + size), "x-moyai-upload-length": String(length),
        },
      })
    const rejected = Buffer.from(JSON.stringify({ requestId: 1, filename: "plot.png", channel: "C2" }))
    const chunkSize = 128 * 1024
    const firstUpload = new AbortController()
    t.after(() => firstUpload.abort())
    const firstSignal = AbortSignal.any([firstUpload.signal, AbortSignal.timeout(5_000)])
    async function* slowFile() {
      yield rejected
      for (let i = 0; i < 4; i++) {
        await delay(1_000, undefined, { signal: firstSignal })
        yield Buffer.alloc(chunkSize)
      }
    }
    const first = await upload(rejected, status === 400 ? 0 : rejected.length, slowFile(), 4 * chunkSize, firstSignal)
    assert.equal(first.status, status)
    assert.deepEqual(await first.json(), { reason })

    const accepted = Buffer.from(JSON.stringify({ requestId: 2, filename: "plot.png" }))
    async function* smallFile() {
      yield accepted
      yield Buffer.from("plot")
    }
    const second = await upload(accepted, accepted.length, smallFile(), 4, AbortSignal.timeout(3_000))
    assert.equal(second.status, 200)
    assert.deepEqual(await second.json(), { channel: "C1", fileId: "F2" })
    assert.equal(files.posts.length, 1)
    assert.equal(first.headers.get("connection"), "close")
  })
}

test("Invalid Slack uploads report their rejected preflight without exposing request values", async t => {
  const { app, start, files } = await fixture(t)
  const turn = await start(false)
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    context.disable()
    trace.disable()
    await provider.shutdown()
  })
  const valid = JSON.stringify({ requestId: 1, filename: "private-name.png", text: "private comment" })
  assert.equal(turn.slackOrigin, false)
  for (const [reason, metadata, length, contentType] of [
    ["invalid_framing", valid, 0],
    ["invalid_framing", valid, Buffer.byteLength(valid) + 10],
    ["invalid_metadata", '{"filename":"private-name.png"', undefined],
    ["invalid_metadata", JSON.stringify({ filename: ".private-name.png", requestId: 1 }), undefined],
    ["invalid_destination", valid, undefined],
    ["invalid_framing", '{"filename":"private-name.png"', undefined, "application/json"],
  ] as const) {
    exporter.reset()
    const payload = Buffer.from(metadata + "plot")
    const response = await app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: {
        authorization: "Bearer " + turn.slackToken, "content-type": contentType ?? "application/vnd.moyai.slack-file",
        "content-length": String(payload.length), "x-moyai-upload-length": String(length ?? Buffer.byteLength(metadata)),
      },
    })
    assert.equal(response.statusCode, 400, reason)
    assert.deepEqual(response.json(), { reason })
    assert.equal(response.headers.connection, "close", reason)
    const span = exporter.getFinishedSpans().find(span => span.name === "POST /api/internal/slack/upload")
    assert.equal(span?.attributes["moyai.slack.upload_invalid"], reason)
    assert.equal(span?.attributes["moyai.slack.upload_stage"], undefined)
    assert.doesNotMatch(JSON.stringify(span?.attributes), /private-name|private comment|authorization/i)
  }
  assert.equal(files.posts.length, 0)
})

test("Slack upload failures before publication are reported and safe to retry", async t => {
  const { app, start, files, controls } = await fixture(t)
  const turn = await start()
  const upload = (requestId: number) => {
    const metadata = Buffer.from(JSON.stringify({ requestId, filename: "plot.png" }))
    const payload = Buffer.concat([metadata, Buffer.from("plot")])
    return app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: {
        authorization: "Bearer " + turn.slackToken, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
      },
    })
  }
  let timedOut = true
  let staged = false
  let failRecheck = false
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, "files.slack.com")
    if (timedOut) {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("private diagnostic"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }) })
    }
    assert.equal(await new Request(url, init).text(), "plot")
    staged = true
    return new Response("ok")
  })
  controls.beforeMembers = async () => {
    if (staged && failRecheck) throw new DOMException("private diagnostic", "TimeoutError")
  }

  const transfer = await upload(1)
  assert.equal(transfer.statusCode, 504)
  assert.equal(transfer.headers["x-moyai-slack-upload-error"], "transfer_timeout")
  assert.equal(transfer.body, "")
  assert.equal(files.posts.length, 0)
  timedOut = false
  assert.equal((await upload(1)).statusCode, 200)
  assert.equal(files.posts.length, 1)

  staged = false
  failRecheck = true
  const recheck = await upload(2)
  assert.equal(recheck.statusCode, 502)
  assert.equal(recheck.headers["x-moyai-slack-upload-error"], "permission_check_failed")
  assert.equal(recheck.body, "")
  assert.equal(files.posts.length, 1)
  failRecheck = false
  assert.equal((await upload(2)).statusCode, 200)
  assert.equal(files.posts.length, 2)
})

test("Slack upload request ID conflicts are reported without publishing twice", async t => {
  const { app, start, files } = await fixture(t)
  const turn = await start()
  const transfer = t.mock.method(globalThis, "fetch", async () => new Response("ok"))
  const upload = (filename: string) => {
    const metadata = JSON.stringify({ requestId: 1, filename })
    return app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload: Buffer.from(metadata + "plot"),
      headers: {
        authorization: "Bearer " + turn.slackToken, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(Buffer.byteLength(metadata) + 4), "x-moyai-upload-length": String(Buffer.byteLength(metadata)),
      },
    })
  }
  files.ticketError = "invalid_arguments"
  const rejection = await upload("plot.png")
  assert.equal(rejection.statusCode, 400)
  assert.deepEqual(rejection.json(), { reason: "slack_rejected" })
  files.ticketError = undefined
  assert.equal((await upload("plot.png")).statusCode, 200)
  assert.equal((await upload("plot.png")).statusCode, 200)
  const conflict = await upload("another-plot.png")
  assert.equal(conflict.statusCode, 400)
  assert.deepEqual(conflict.json(), { reason: "request_id_conflict" })
  assert.equal(transfer.mock.callCount(), 1)
  assert.equal(files.posts.length, 1)
})

test("Slack uploads wait for the thread share without publishing again", async t => {
  const { app, start, files } = await fixture(t)
  const turn = await start()
  const metadata = Buffer.from(JSON.stringify({ requestId: 1, filename: "plot.png" }))
  const payload = Buffer.concat([metadata, Buffer.from("plot")])
  files.pendingShareChecks = 2
  const transfer = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, "files.slack.com")
    assert.equal(await new Request(url, init).text(), "plot")
    return new Response("ok")
  })

  const response = await app.inject({
    method: "POST", url: "/api/internal/slack/upload", payload,
    headers: {
      authorization: "Bearer " + turn.slackToken, "content-type": "application/vnd.moyai.slack-file",
      "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
    },
  })

  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { channel: "C1", fileId: "F2" })
  assert.equal(files.shareChecks, 3)
  assert.equal(transfer.mock.callCount(), 1)
  assert.equal(files.posts.length, 1)
})

test("a requested file posts at the channel root and obeys later corrections", async t => {
  const { app, start, files, store, sends } = await fixture(t)
  const { slackToken, sessionId, runId } = await start()
  let duringTransfer = async () => {}
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    await new Request(url, init).text()
    await duringTransfer()
    return new Response("ok")
  })
  const upload = async (requestId: number, target: object) => {
    const metadata = Buffer.from(JSON.stringify({ requestId, filename: "plot.png", text: "Shipped", ...target }))
    const payload = Buffer.concat([metadata, Buffer.from("plot")])
    return (await app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: {
        authorization: "Bearer " + slackToken, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
      },
    })).statusCode
  }

  assert.equal(await upload(1, { topLevel: true, threadTs: "1700.123" }), 403)
  assert.equal(await upload(2, { topLevel: true, channel: "C5" }), 403)
  assert.equal(files.posts.length, 0)
  assert.equal(await upload(3, { topLevel: true }), 409, "a thread share does not prove a root post")
  files.uploadThread = ""
  assert.equal(await upload(3, { topLevel: true }), 200)
  assert.equal(files.posts.length, 1)
  assert.equal(files.posts[0].channel_id, "C1")
  assert.equal("thread_ts" in files.posts[0], false)
  assert.equal(files.posts[0].initial_comment, "Shipped")

  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  const correct = async (ts: string) => {
    await store.appendEvent(sessionId, runId, "user_message", { source: { ...source, ts }, text: "Use <#C5> instead." })
  }
  await correct("1700.125")
  assert.equal(await upload(4, { topLevel: true }), 403)
  assert.equal(files.posts.length, 1)
  assert.equal(await upload(5, { topLevel: true, requestTs: "1700.125" }), 200)
  assert.equal(files.posts.length, 2)
  duringTransfer = () => correct("1700.126")
  assert.equal(await upload(6, { topLevel: true, requestTs: "1700.125" }), 403)
  assert.equal(files.posts.length, 2, "a correction during the transfer stops publication")
  assert.equal(sends.length, 0)
})

test("Slack uploads wait past 2s for large-file shares to appear without publishing again", async t => {
  const { app, start, files } = await fixture(t)
  const turn = await start()
  const metadata = Buffer.from(JSON.stringify({ requestId: 1, filename: "large.png" }))
  const payload = Buffer.concat([metadata, Buffer.from("large-png")])
  files.pendingShareChecks = 4
  const transfer = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, "files.slack.com")
    assert.equal(await new Request(url, init).text(), "large-png")
    return new Response("ok")
  })

  const response = await app.inject({
    method: "POST", url: "/api/internal/slack/upload", payload,
    headers: {
      authorization: "Bearer " + turn.slackToken, "content-type": "application/vnd.moyai.slack-file",
      "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
    },
  })

  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { channel: "C1", fileId: "F2" })
  assert.equal(files.shareChecks, 5)
  assert.equal(transfer.mock.callCount(), 1)
  assert.equal(files.posts.length, 1)
})

test("Slack uploads cancel a stalled share check at the verification deadline", { timeout: 5_000 }, async t => {
  const { app, start, files } = await fixture(t)
  const turn = await start()
  const metadata = Buffer.from(JSON.stringify({ requestId: 1, filename: "plot.png" }))
  const payload = Buffer.concat([metadata, Buffer.from("plot")])
  files.realShareCheck = true
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout
  const clock = t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 10_000 ? deadline.signal : timeout(ms))
  const requests: string[] = []
  let cancelled = false
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    const { pathname } = new URL(url)
    requests.push(pathname)
    if (pathname === "/upload/example") {
      assert.equal(await new Request(url, init).text(), "plot")
      return new Response("ok")
    }
    assert.equal(pathname, "/api/files.info")
    const signal = init.signal
    assert.ok(signal)
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => {
        cancelled = true
        reject(signal.reason)
      }, { once: true })
      queueMicrotask(() => deadline.abort())
    })
  })

  const response = await app.inject({
    method: "POST", url: "/api/internal/slack/upload", payload,
    headers: {
      authorization: "Bearer " + turn.slackToken, "content-type": "application/vnd.moyai.slack-file",
      "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
    },
  })

  assert.equal(response.statusCode, 409)
  assert.ok(clock.mock.calls.some(call => call.arguments[0] === 10_000))
  assert.equal(cancelled, true)
  assert.deepEqual(requests, ["/upload/example", "/api/files.info"])
  assert.equal(files.posts.length, 1)
})

test("signed file-only mentions and thread history expose references and support explicit uploads", async t => {
  const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
  const { start, complete, app, files, controls, call, sends } = await fixture(t, attachment)
  const turn = await start()
  const read = await call(1, "read_thread", {})
  for (const text of [turn.prompt, read.content[0].text]) {
    assert.match(text, /"id":"F1","name":"plot.png"/)
    assert.doesNotMatch(text, /files-pri|url_private/)
  }
  const headers = { authorization: "Bearer " + turn.slackToken }
  const download = (payload: object = {}) => app.inject({
    method: "POST", url: "/api/internal/slack/download", headers, payload: { fileId: "F1", ...payload },
  })
  const upload = (requestId: number, target: object = {}, length?: number) => {
    const meta = Buffer.from(JSON.stringify({ requestId, filename: "clip.mp4", text: "Demo", ...target }))
    const bytes = Buffer.from("demo")
    // Split the metadata and coalesce its final byte with the file.
    const payload = Readable.from([meta.subarray(0, -1), Buffer.concat([meta.subarray(-1), bytes])])
    return app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: { ...headers, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(meta.length + bytes.length), "x-moyai-upload-length": String(length ?? meta.length) },
    })
  }
  const transferred: string[] = []
  let revoke = false
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, url.href === attachment.url_private ? "manual" : "error")
    transferred.push(url.pathname)
    if (url.href === attachment.url_private) {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer example-bot")
      return new Response("plot")
    }
    assert.equal(url.href, "https://files.slack.com/upload/example")
    assert.equal(new Headers(init.headers).has("authorization"), false)
    // Exercise the same body checks as Node fetch, including partially consumed streams.
    assert.equal(await new Request(url, init).text(), "demo")
    if (revoke) controls.member = false
    return new Response("ok")
  })
  assert.equal((await download({ channel: "C4" })).statusCode, 403)
  assert.equal((await download({ channel: "D2" })).statusCode, 403)
  assert.equal((await download({ fileId: "F3" })).statusCode, 403)
  files.thread = "1700.000"
  assert.equal((await download()).statusCode, 403)
  files.thread = "1700.123"
  attachment.url_private = "https://other.example.test/files-pri/example"
  assert.equal((await download()).statusCode, 403)
  attachment.url_private = "https://files.slack.com/files-pri/example/plot.png"
  assert.equal(transferred.length, 0)
  files.thread = "1700.000"
  const other = { threadTs: files.thread }
  assert.equal((await download(other)).rawPayload.toString(), "plot")
  assert.equal((await upload(1, other)).statusCode, 403)
  files.thread = "1700.123"
  const image = await download()
  assert.equal(image.rawPayload.toString(), "plot")
  assert.equal(image.headers["x-moyai-extension"], ".png")
  assert.equal(image.headers["cache-control"], "private, no-store")
  assert.equal(files.posts.length, 0)
  controls.missingScope = true
  assert.equal((await download()).statusCode, 424)
  assert.equal((await upload(1)).statusCode, 424)
  controls.missingScope = false
  assert.equal((await upload(1, { channel: "C2" })).statusCode, 403)
  assert.equal((await upload(1, { filename: "../clip" })).statusCode, 400)
  for (const length of [0, -1, 1, 0.5, NaN, 2 ** 30]) {
    assert.equal((await upload(1, {}, length)).statusCode, 400)
  }
  const caption = { text: "工具".repeat(4_000) }
  const sent = await upload(1, caption)
  assert.equal(sent.statusCode, 200)
  assert.deepEqual(sent.json(), { channel: "C1", fileId: "F2" })
  assert.deepEqual((await upload(1, caption)).json(), sent.json())
  assert.equal(files.posts.length, 1)
  assert.equal(files.posts[0].channel_id, "C1")
  assert.equal(files.posts[0].thread_ts, "1700.123")
  assert.equal(files.posts[0].initial_comment, `${caption.text} <${new URL(config.publicUrl).origin}/sessions/${turn.sessionId}|[↗︎]>`)
  files.uploadThread = "1700.456"
  assert.equal((await upload(2)).statusCode, 409, "a file ID alone does not prove a thread share")
  assert.equal((await upload(2)).statusCode, 409)
  assert.equal(files.posts.length, 2)
  files.uploadThread = "1700.123"
  assert.equal((await upload(2)).statusCode, 200, "recheck a late share without publishing again")
  assert.equal(files.posts.length, 2)
  controls.timeout = true
  assert.equal((await upload(3)).statusCode, 200, "Slack shared the file before the response was lost")
  files.uploadThread = "1700.456"
  assert.equal((await upload(4)).statusCode, 409)
  assert.equal((await upload(4)).statusCode, 409)
  assert.equal(files.posts.length, 4)
  controls.timeout = false
  revoke = true
  const revoked = await upload(5)
  assert.equal(revoked.statusCode, 403)
  assert.deepEqual(revoked.json(), { reason: "channel_access_denied" })
  assert.equal(files.posts.length, 4)
  assert.equal(transferred.length, 7)
  const authored = (await complete()).find(event => event.kind === "user_message")!
  assert.equal(authored.payload.files, undefined)
  assert.equal((await download()).statusCode, 403)
  assert.equal((await upload(4)).statusCode, 403)
  assert.equal(sends.length, 0)
})

test("send_message posts a Markdown table as a native table and leaves other text alone", async t => {
  const { start, call, sends, controls } = await fixture(t)
  controls.question = "Post the summary in <#C5|release>."
  await start()
  const text = "**Summary**\n\n| Issue | Link |\n|---|---|\n| Login | [PR](https://example.com/pull/1) |\n\nDone."
  assert.equal((await call(1, "send_message", { channel: "C5", text })).isError, undefined)
  assert.equal((await call(2, "send_message", { channel: "C5", text: "No table, `a | b`." })).isError, undefined)
  assert.equal(sends.length, 2)
  const blocks = sends[0].blocks as Array<{ type: string; text?: { text: string }; column_settings?: unknown; rows?: unknown[][] }>
  assert.deepEqual(blocks.map(block => block.type), ["section", "table", "section"])
  assert.deepEqual([blocks[0].text?.text, blocks[2].text?.text], ["\u200b*Summary*\u200b", "Done."])
  assert.deepEqual(blocks[1].column_settings, [{ is_wrapped: true }, { is_wrapped: true }])
  assert.deepEqual(blocks[1].rows?.[1][1], { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
    { type: "link", url: "https://example.com/pull/1", text: "PR" },
  ] }] })
  assert.equal(sends[0].text, formatSlackReply(text))
  assert.equal(sends[1].text, "No table, `a | b`.")
  assert.equal("blocks" in sends[1], false)
})

test("explicit sends replay once and never suppress a later assistant message", async t => {
  const { store, start, complete, workspace, call, rpc, sends, notices, controls } = await fixture(t)
  controls.question = "Start a new thread in <#C5|release>."
  const turn = await start()
  assert.ok(turn.slackToken)
  assert.equal(turn.slackOrigin, true)
  assert.equal(turn.replyServer, undefined)
  assert.match(turn.prompt, /Skip progress updates/)
  controls.stream = [{ type: "complete", text: "Results " + turn.slackToken }]
  assert.equal((await rpc(1, "read_thread", {}, "wrong")).statusCode, 403)
  assert.match((await call(1, "read_thread", {})).content[0].text, /Thread context/)
  assert.match((await call(8, "read_thread", { threadTs: "1700.999" })).content[0].text, /1700.999/)
  assert.ok((await call(9, "read_thread", { channel: "C4", threadTs: "1700.999" })).isError)
  assert.ok((await call(2, "send_message", { channel: "C4", text: "wrong" })).isError)
  assert.ok((await call(3, "send_message", { threadTs: "1700.999", text: "wrong" })).isError)
  const message = { channel: "C5", text: "**ready**" }
  const replica = Fastify()
  t.after(() => replica.close())
  registerSlackTools(replica, new SlackTools(store, config.sessionSecret, workspace))
  const first = await call(4, "send_message", message)
  assert.equal(first.isError, undefined)
  assert.deepEqual((await rpc(4, "send_message", message, turn.slackToken, replica)).json().result, first)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].channel, "C5")
  assert.equal(sends[0].thread_ts, undefined)
  assert.equal(sends[0].text, "\u200b*ready*\u200b")
  assert.ok((await call(4, "send_message", { ...message, text: "changed" })).isError)
  await call(5, "send_message", message)
  const events = await complete()
  assert.equal(JSON.stringify(events).includes(turn.slackToken), false)
  assert.equal(sends.length, 2)
  await workspace.recover()
  assert.deepEqual(notices, ["Results [REDACTED]"])
  assert.equal((await rpc(6, "send_message", message)).statusCode, 403)
})

for (const origin of ["channel", "dm"] as const) {
  test(`plain text is the only reply path in a native Slack ${origin}`, async t => {
    const { start, call, controls, sends, complete, workspace, notices } = await fixture(t, undefined, origin)
    controls.stream = [{ type: "complete", text: "Done." }]
    const turn = await start()
    assert.match(turn.prompt, /1 or 2 short, plain sentences/)
    assert.match(turn.prompt, /answer, result, or blocker/)
    assert.match(turn.prompt, /most useful link/)
    assert.match(turn.prompt, /recap of tests or counts/)
    assert.match(turn.prompt, /restating the request/)
    assert.match(turn.prompt, /narration after the opening acknowledgement/)
    assert.match(turn.prompt, /caveat that changes what the reader should do/)
    assert.match(turn.prompt, /Before your first tool call on a task, first tell the user what you’ll do in one short line/)
    for (const command of ["!model", "!agent", "!harness", "!allow", "!revoke", "!help", "!commands"]) {
      assert.ok(turn.prompt.includes(command), `Slack turn prompt missing ${command}`)
    }
    for (const target of [{}, { channel: "D1" }, { channel: "C3" }, { threadTs: "1700.123" }]) {
      assert.ok((await call(1, "send_message", { ...target, text: "Done." })).isError)
    }
    if (origin === "dm") assert.ok((await call(1, "send_message", { channel: "C2", text: "Done." })).isError)
    await complete()
    await workspace.recover()
    assert.deepEqual(sends, [])
    assert.deepEqual(notices, ["Done."])
  })
}

for (const origin of ["channel", "dm"] as const) {
  test(`send_update posts progress in the originating Slack ${origin} without replacing the answer`, async t => {
    const { start, call, controls, sends, complete, workspace, notices } = await fixture(t, undefined, origin)
    controls.stream = [{ type: "complete", text: "Done." }]
    const turn = await start()
    assert.match(turn.prompt, /use send_update at key points/)
    const text = "Tests pass. Recording the demo now."
    assert.equal((await call(1, "send_update", { text })).isError, undefined)
    await call(1, "send_update", { text })
    assert.equal(sends.length, 1, "a replay must not post twice")
    assert.equal(sends[0].channel, origin === "dm" ? "D1" : "C1")
    if (origin === "channel") assert.equal(sends[0].thread_ts, "1700.123")
    assert.equal(sends[0].text, text)
    assert.ok((await call(2, "send_update", { text, channel: "C5" })).isError)
    assert.ok((await call(3, "send_update", { text: "x".repeat(301) })).isError)
    assert.equal(sends.length, 1)
    await complete()
    await workspace.recover()
    assert.deepEqual(notices, ["Done."])
  })
}

test("send_update stops when the requester leaves the channel", async t => {
  const { start, call, controls, sends } = await fixture(t)
  await start()
  controls.member = false
  assert.ok((await call(1, "send_update", { text: "Still going." })).isError)
  assert.deepEqual(sends, [])
})

test("send_update cannot ping the channel", async t => {
  const { start, call, sends } = await fixture(t)
  await start()
  await call(1, "send_update", { text: "<!channel> <!here> <!subteam^S1> Tests pass." })
  assert.equal(sends[0].text, "&lt;!channel&gt; &lt;!here&gt; &lt;!subteam^S1&gt; Tests pass.")
})

for (const delivered of [true, false]) test(`${delivered ? "a delivered update replaces" : "a rejected update keeps"} the generic wait notice`, async t => {
  const { store, controls, start, call, complete, workspace, notices } = await fixture(t)
  let stream!: ReadableStreamDefaultController<Uint8Array>
  controls.body = new ReadableStream({ start(controller) { stream = controller } })
  const emit = (event: RunnerStreamEvent) => stream.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  const { sessionId } = await start()
  emit({ type: "tool_call", callId: "update", name: "mcp__slack__send_update", input: {} })
  const update = await call(1, "send_update", { text: delivered ? "Tests are running." : "x".repeat(301) })
  assert.equal(Boolean(update.isError), !delivered)
  emit({ type: "tool_call", callId: "wait", name: "wait_for_task", input: {} })
  emit({ type: "status", code: "long_wait", message: "I’m waiting for the background task to finish." })
  for (let i = 0; i < 100; i++) {
    if ((await store.listEvents(sessionId)).some(event => event.payload.code === "long_wait")) break
    await delay(5)
  }
  await workspace.recover()
  const wait = delivered ? [] : ["I’m waiting for the background task to finish."]
  assert.deepEqual(notices, wait)
  emit({ type: "message", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream.close()
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, [...wait, "Done."])
  assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
})

test("the runner can resolve 'above' without a keyword, including after a live follow-up", async t => {
  const { start, store, call, controls } = await fixture(t)
  controls.question = "Look at the message above"
  const { prompt, sessionId, runId } = await start()
  assert.match(prompt, /channel C1, threadTs 1700\.123, message ts 1700\.123/)
  assert.match(prompt, /read_channel_history with no arguments/)
  assert.match(prompt, /After any live follow-up, .*requestTs/)
  assert.match(prompt, /search_messages/)
  assert.match(prompt, /bare @Moyai .* is a greeting/)
  assert.deepEqual(controls.reads, [])
  controls.history = [
    { ts: "1700.124", text: "later" }, { ts: "1700.123", text: "current" },
    { ts: "1700.122", user: "U2", text: "<@U1>", metadata: { private: true } },
    { ts: "1700.121", text: "(aside) ignore" }, { ts: "1700.120", text: "deleted", subtype: "tombstone" },
  ]
  const read = (id: number) => call(id, "read_channel_history", {})
  assert.ok((await call(1, "read_channel_history", { channel: "C5" })).isError)
  const page = JSON.parse((await read(2)).content[0].text)
  assert.deepEqual(page.messages, [{ ts: "1700.122", threadTs: "1700.122", author: "U2", senderId: "U2", text: "@Moyai" }])
  assert.equal(controls.historyArgs[0].latest, "1700.123")
  assert.equal(controls.historyArgs[0].inclusive, false)
  const more = () => call(5, "read_channel_history", { cursor: page.nextCursor })
  assert.equal((await more()).isError, undefined)
  assert.equal(controls.historyArgs[1].cursor, "older:page")
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", { source: { ...source, ts: "1700.125" }, text: "Check again" })
  assert.ok((await more()).isError)
  assert.equal(controls.historyArgs.length, 2)
  assert.equal(JSON.parse((await read(3)).content[0].text).messages[0].text, "later")
  assert.deepEqual(controls.reads, ["C1", "C1", "C1"])
  controls.afterHistory = () => { controls.member = false }
  const revoked = await read(4)
  assert.ok(revoked.isError)
  assert.doesNotMatch(revoked.content[0].text, /later/)
})

for (const origin of ["web", "dm"] as const) {
  test(origin + " has no implicit channel history", async t => {
    const { start, call, controls } = await fixture(t, undefined, "dm")
    const { prompt } = await start(origin !== "web")
    assert.doesNotMatch(prompt, /read_channel_history/)
    assert.ok((await call(1, "read_channel_history", {})).isError)
    assert.deepEqual(controls.reads, [])
  })
}

test("a poll can start in the current channel without a tag and its replies can be read", async t => {
  const { start, call, controls, sends } = await fixture(t)
  controls.question = "Send an @here poll in the main channel"
  const turn = await start()
  assert.match(turn.prompt, /<!here>/)
  const poll = { channel: "C1", text: "@here Vote in the thread\n1. Red\n2. Blue" }
  const receipt = JSON.parse((await call(1, "send_message", poll)).content[0].text)
  await call(1, "send_message", poll)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].channel, "C1")
  assert.equal(sends[0].thread_ts, undefined)
  assert.match(String(sends[0].text), /^<!here> Vote in the thread/)
  controls.replies = [
    { ts: receipt.ts, user: "U1", text: sends[0].text },
    { ts: "1800.101", thread_ts: receipt.ts, user: "U3", text: "2" },
    { ts: "1800.102", thread_ts: "1700.123", user: "U4", text: "1" },
  ]
  const votes = await call(2, "read_thread", { threadTs: receipt.ts })
  assert.deepEqual(JSON.parse(votes.content[0].text).messages.map((m: { text: string }) => m.text), [sends[0].text, "2"])
  assert.ok((await call(3, "send_message", { ...poll, channel: "C3" })).isError)
})

test("a leading here alert accepts sentence punctuation without rewriting longer names", async t => {
  const { start, call, sends, controls } = await fixture(t)
  controls.question = "Post an @here alert"
  await start()
  const cases = [
    ["@here. Please vote", "<!here>. Please vote"],
    ["@here?", "<!here>?"],
    ["@here.example", "@here.example"],
    ["@hereafter", "@hereafter"],
  ]
  for (const [i, [text, expected]] of cases.entries()) {
    assert.equal((await call(i + 1, "send_message", { channel: "C1", text })).isError, undefined)
    assert.equal(sends[i].text, expected)
  }
})

test("shared turns can post locally but cannot redirect to another channel or DM", async t => {
  const { start, join, call, sends, store } = await fixture(t)
  const { runId, sessionId } = await start()
  await join(runId)
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", {
    source: { ...source, senderId: "U3", ownerId: "U2", ts: "1700.124" }, text: "Post in this channel",
  })
  const post = (channel: string) => call(1, "send_message", { channel, text: "The @here example" })
  for (const id of ["C5", "U2", "U3"]) assert.ok((await post(id)).isError)
  // A correction can redirect by name alone, so a local post must cite it.
  assert.ok((await post("C1")).isError)
  assert.equal((await call(2, "send_message", { channel: "C1", text: "The @here example", requestTs: "1700.124" })).isError, undefined)
  assert.equal(sends[0].text, "The @here example")
})

test("a teammate can select a tagged member channel but never a DM", async t => {
  const { start, join, call, sends, store } = await fixture(t)
  const { runId, sessionId } = await start()
  await join(runId)
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", {
    source: { ...source, senderId: "U3", ownerId: "U2", ts: "1700.125" }, text: "Cross-post this in <#C5> and DM <@U2>",
  })
  assert.ok((await call(1, "send_message", { channel: "U2", text: "Update" })).isError)
  assert.ok((await call(2, "send_message", { channel: "C6", text: "Update" })).isError)
  assert.equal((await call(3, "send_message", { channel: "C5", text: "Update" })).isError, undefined)
  assert.deepEqual(sends.map(s => s.channel), ["C5"])
})

test("Slack DMs use active workspace user IDs, never another DM conversation ID", async t => {
  const { start, controls, call, sends } = await fixture(t)
  controls.question = "DM <@U3> the results and send me a copy"
  await start()
  const dm = (id: number, channel: string) => call(id, "send_message", { channel, text: "@here is a literal example" })
  for (const id of ["D2", "U4", "U1"]) assert.ok((await dm(1, id)).isError)
  for (const user of [{ team_id: "T2" }, { is_bot: true }, { deleted: true }, { is_restricted: true }]) {
    controls.user = user
    assert.ok((await dm(1, "U3")).isError)
  }
  controls.user = {}
  for (const [id, channel] of [[1, "U3"], [1, "U3"], [2, "U2"]] as const) {
    assert.equal((await dm(id, channel)).isError, undefined)
  }
  assert.deepEqual(sends.map(s => s.channel), ["U3", "U2"])
  assert.equal(sends[0].text, "@here is a literal example")
  assert.equal(sends[0].thread_ts, undefined)
})

test("older grants still use send_message for their original thread only", async t => {
  const { start, rpc, sends } = await fixture(t)
  const turn = await start()
  const box = new SecretBox(config.sessionSecret)
  const grant = box.open<{ nativeReply?: boolean }>("slack:run", turn.slackToken)
  assert.ok(grant?.nativeReply)
  delete grant.nativeReply
  const legacy = box.seal("slack:run", grant)
  assert.ok((await rpc(1, "send_message", { channel: "C5", text: "No" }, legacy)).json().result.isError)
  assert.equal((await rpc(2, "send_message", { text: "Yes" }, legacy)).json().result.isError, undefined)
  assert.deepEqual(sends.map(m => [m.channel, m.thread_ts]), [["C1", "1700.123"]])
})

test("missing membership scope permits a native owner reply but never a new post", async t => {
  const { start, call, controls, sends, complete, workspace, notices } = await fixture(t)
  controls.question = "Start a new thread in <#C5>."
  controls.stream = [{ type: "complete", text: "I need channel access to start that thread." }]
  await start()
  controls.missingMembershipScope = true
  assert.ok((await call(1, "send_message", { channel: "C5", text: "Update" })).isError)
  await complete()
  await workspace.recover()
  assert.deepEqual(sends, [])
  assert.deepEqual(notices, ["I need channel access to start that thread."])
})

test("a channel mentioned for context does not block posting in the current channel", async t => {
  const { start, call, controls, sends, store } = await fixture(t)
  controls.question = "Summarize <#C5|release> and post the result here"
  const { sessionId, runId } = await start()
  assert.equal((await call(1, "send_message", { channel: "C1", text: "Summary" })).isError, undefined)
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", {
    source: { ...source, ts: "1700.124" }, text: "Also summarize <#C6> here in dev",
  })
  assert.ok((await call(2, "send_message", { channel: "C1", text: "Next summary" })).isError)
  const post = (channel: string, requestTs: string) => call(2, "send_message", { channel, text: "Next summary", requestTs })
  assert.ok((await post("C1", "1700.123")).isError)
  assert.ok((await post("C5", "1700.124")).isError)
  assert.equal((await post("C1", "1700.124")).isError, undefined)
  assert.deepEqual(sends.map(s => s.channel), ["C1", "C1"])
})

test("an owner can select a new thread in the current channel and redirect it with a live correction", async t => {
  const { store, start, call, controls, sends } = await fixture(t)
  controls.question = "Post in <#C1> as a new thread."
  const { sessionId, runId } = await start()
  const post = (channel: string, threadTs?: string) => call(1, "send_message", { channel, text: "Update", threadTs })
  assert.ok((await post("C1", "1700.123")).isError)
  assert.ok((await post("C1", "1700.999")).isError)
  assert.ok((await post("C5")).isError)
  assert.equal((await post("C1")).isError, undefined)
  const { source } = (await store.turnStart(sessionId, runId))!
  await store.appendEvent(sessionId, runId, "user_message", { source, text: "Use <#C5> instead." })
  assert.ok((await call(2, "send_message", { channel: "C1", text: "Update" })).isError)
  assert.equal((await call(3, "send_message", { channel: "C5", text: "Update" })).isError, undefined)
  assert.deepEqual(sends.map(m => [m.channel, m.thread_ts]), [["C1", undefined], ["C5", undefined]])
})

for (const change of ["owner correction", "teammate steering"] as const) {
  test(`a confirmed delivery survives ${change} without authorizing a new post`, async t => {
    const { start, controls, call, join, sends, store } = await fixture(t)
    controls.question = "Post in <#C5>."
    const { sessionId, runId } = await start()
    const message = { channel: "C5", text: "Ready." }
    const sent = await call(1, "send_message", message)
    assert.equal(sent.isError, undefined)
    if (change === "owner correction") {
      const { source } = (await store.turnStart(sessionId, runId))!
      await store.appendEvent(sessionId, runId, "user_message", { source, text: "Stop posting." })
    } else {
      await join(runId)
      const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
      await store.appendEvent(sessionId, runId, "user_message", {
        source: { ...source, senderId: "U3", ownerId: "U2", ts: "1700.125" }, text: "continue",
      })
    }
    assert.deepEqual(await call(1, "send_message", message), sent)
    assert.ok((await call(1, "send_message", { ...message, text: "Changed." })).isError)
    assert.ok((await call(2, "send_message", message)).isError)
    assert.equal(sends.length, 1)
  })
}

test("a Slack correction with tool admission enabled still steers its workspace turn", async t => {
  const { start, sessions, store } = await fixture(t)
  const { sessionId, runId } = await start()
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  const admission = { ...actor, sessionId, interactive: true, initiatorUserId: actor.userId }
  const text = "Use the original branch."

  assert.equal(await sessions.steerTurn({
    ...admission, operationKey: "correction", prompt: text, message: { source, text },
  }), "injected")
  assert.equal(posts.mock.callCount(), 1)
})

for (const outcome of ["injected", "uncertain", "pending"] as const) {
  test(`a live correction blocks new posts until the runner settles it (${outcome})`, async t => {
    const { start, call, controls, sends, sessions, store } = await fixture(t)
    controls.question = "Post in <#C1>."
    const { sessionId, runId } = await start()
    const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
    const post = (id: number, channel: string) => call(id, "send_message", { channel, text: "Result" })
    const during: boolean[] = []
    t.mock.method(globalThis, "fetch", async () => {
      for (const channel of ["C1", "C5"]) during.push(Boolean((await post(1, channel)).isError))
      return Response.json({ outcome })
    })
    const text = "Use <#C5> instead."
    assert.equal(await sessions.steerTurn({
      ...actor, sessionId, initiatorUserId: actor.userId, operationKey: "redirect", prompt: text, message: { source, text },
    }), outcome)
    assert.deepEqual(during, [true, true])
    assert.equal(sends.length, 0)
    for (const channel of ["C1", "C5"]) {
      const allowed = outcome === "injected" ? channel === "C5" : outcome === "pending" && channel === "C1"
      assert.equal(Boolean((await post(2, channel)).isError), !allowed)
    }
    assert.deepEqual(sends.map(s => s.channel), outcome === "uncertain" ? [] : [outcome === "injected" ? "C5" : "C1"])
  })
}

test("a failed authority check before sending leaves the same request safe to retry", async t => {
  const { start, call, controls, sends, store } = await fixture(t)
  controls.question = "Post in <#C5>."
  const { runId } = await start()
  const latest = store.latestUserMessage.bind(store)
  let failed = false
  t.mock.method(store, "latestUserMessage", async (...args: Parameters<typeof latest>) => {
    if (!failed && (await store.listGatewayGrants(`slack:turn:${runId}:delivery:`)).length) {
      failed = true
      throw new Error("database unavailable")
    }
    return latest(...args)
  })
  const post = () => call(1, "send_message", { channel: "C5", text: "Ready." })
  assert.ok((await post()).isError)
  assert.equal(failed, true)
  assert.deepEqual(sends, [])
  assert.equal((await post()).isError, undefined)
  assert.equal((await post()).isError, undefined)
  assert.equal(sends.length, 1)
})

test("new conversations require owner and app membership in local channels", async t => {
  const { start, call, controls, sends } = await fixture(t)
  controls.question = "Post in <#C2> <#C3> <#C5> <#G1>."
  await start()
  const post = (channel: string) => call(1, "send_message", { channel, text: "Update" })
  for (const channel of ["C2", "C3", "G1"]) assert.ok((await post(channel)).isError)
  for (const channel of ["C1", "C5"]) {
    controls.channels.set(channel, { is_ext_shared: true })
    assert.ok((await post("C5")).isError)
    controls.channels.clear()
  }
  assert.deepEqual(sends, [])
})

for (const question of ["post in team-eng", "Share it in #team-eng please", "Team-Eng gets the PR link", "Post in “#team-eng”."]) {
  test(`a channel named without a tag can receive a cross-post: ${question}`, async t => {
    const { start, call, controls, sends } = await fixture(t)
    controls.channels.set("C5", { name: "team-eng" })
    controls.question = question
    await start()
    assert.equal((await call(1, "send_message", { channel: "C5", text: "PR" })).isError, undefined)
    assert.deepEqual(sends.map(s => [s.channel, s.thread_ts]), [["C5", undefined]])
  })
}

for (const [question, why] of [
  ["post in eng", "a partial name"],
  ["post in team-engineering", "a longer name"],
  ["post it to the team", "no channel name"],
  ["post in team-eng and <#C6>", "a tag that names another channel"],
] as const) {
  test(`a teammate's untagged cross-post is refused for ${why}`, async t => {
    const { start, join, call, controls, sends, store } = await fixture(t)
    controls.channels.set("C5", { name: "team-eng" })
    const { sessionId, runId } = await start()
    await join(runId)
    const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
    await store.appendEvent(sessionId, runId, "user_message", {
      source: { ...source, senderId: "U3", ownerId: "U2", ts: "1700.125" }, text: question,
    })
    assert.ok((await call(1, "send_message", { channel: "C5", text: "PR", requestTs: "1700.125" })).isError)
    assert.deepEqual(sends, [])
  })
}

for (const [question, why] of [
  ["see https://team-eng.example.com/builds", "a URL"],
  ["email bob@team-eng.io about it", "an email address"],
  ["check /opt/team-eng/bin first", "a filesystem path"],
  ["check team-eng/.github first", "a hidden directory path"],
  ["check team-eng/../bin first", "a relative path"],
  ["check team-eng/ first", "a directory name"],
  ["see https://example.com/?q=team-eng", "a query parameter"],
  ["curl team-eng:8080 for the status", "a host and port"],
] as const) {
  test(`a channel name inside ${why} does not authorize a teammate's cross-post`, async t => {
    const { start, join, call, controls, sends, store } = await fixture(t)
    controls.channels.set("C5", { name: "team-eng" })
    const { sessionId, runId } = await start()
    await join(runId)
    const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
    await store.appendEvent(sessionId, runId, "user_message", {
      source: { ...source, senderId: "U3", ownerId: "U2", ts: "1700.125" }, text: question,
    })
    assert.ok((await call(1, "send_message", { channel: "C5", text: "PR", requestTs: "1700.125" })).isError)
    assert.deepEqual(sends, [])
  })
}

for (const question of ["do it", "post it to the team", "post in eng"]) {
  test(`the owner can cross-post without spelling out the channel: ${question}`, async t => {
    const { start, call, controls, sends } = await fixture(t)
    controls.channels.set("C5", { name: "team-eng" })
    controls.channels.set("C6", { name: "alerts" })
    controls.question = question
    await start()
    // The app is not in C3 and the owner is not in C2.
    for (const channel of ["C3", "C2"]) assert.ok((await call(1, "send_message", { channel, text: "Alert" })).isError)
    for (const [id, channel] of [[2, "C5"], [3, "C6"]] as const) {
      assert.equal((await call(id, "send_message", { channel, text: "Alert" })).isError, undefined)
    }
    assert.deepEqual(sends.map(s => [s.channel, s.thread_ts]), [["C5", undefined], ["C6", undefined]])
  })
}

test("the owner's live confirmation must be cited to post in an unnamed channel", async t => {
  const { start, call, controls, sends, store } = await fixture(t)
  controls.channels.set("C5", { name: "team-eng" })
  controls.question = "Draft an alert"
  const { sessionId, runId } = await start()
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", { source: { ...source, ts: "1700.124" }, text: "post it" })
  const post = (id: number, requestTs?: string) => call(id, "send_message", { channel: "C5", text: "Alert", requestTs })
  assert.match((await post(1)).content[0].text, /requestTs/)
  assert.ok((await post(2, "1700.123")).isError)
  assert.equal((await post(3, "1700.124")).isError, undefined)
  assert.deepEqual(sends.map(s => s.channel), ["C5"])
})

for (const operationKey of ["delegation-result:child", "session-wake:timer"]) {
  test(`an automatic turn still needs a named channel (${operationKey})`, async t => {
    const { start, rpc, controls, sends, store, tools } = await fixture(t)
    controls.channels.set("C5", { name: "team-eng" })
    controls.question = "do it"
    const { sessionId, runId } = await start()
    const session = (await store.getSession(sessionId))!
    const run = (await store.getRun(runId))!
    const { source } = (await store.turnStart(sessionId, runId))!
    const workspace = await tools.forTurn(session, { ...run, operationKey }, { ...actor, interactive: false }, source as Record<string, string>)
    assert.ok(workspace?.slackToken)
    const result = (await rpc(1, "send_message", { channel: "C5", text: "Alert" }, workspace.slackToken)).json().result
    assert.ok(result.isError)
    assert.deepEqual(sends, [])
  })
}

test("a turn in a session that started in Slack is told how a file reaches the reader", async t => {
  const { start, store, tools } = await fixture(t, undefined, "dm")
  const { sessionId, runId } = await start()
  const session = (await store.getSession(sessionId))!
  const run = (await store.getRun(runId))!
  const { source } = (await store.turnStart(sessionId, runId))!
  // Every reply delivered to the conversation, including a goal check with no Slack tools.
  assert.match(workspaceReply(source)!.instructions, /A file is in this conversation only when a send_file result confirms it was posted here\. attach_file shows a file only in the Moyai web chat and returns a link to it: .* put that link in your reply\. Never call a file attached without one of the two\./)
  // A goal check or web follow-up that runs as a private chat, while the requester reads in Slack.
  const web = await tools.forTurn(session, { ...run, initiatorSource: "web" }, { ...actor, interactive: true }, undefined)
  assert.match(web!.instructions, /private Moyai chat/)
  assert.match(web!.instructions, /linked to a Slack conversation, where the requester may read your reply\. attach_file does not post there: upload a file they need with send_file, or put the link attach_file returns in your reply\. Never call a file attached without one of the two\./)
  // A scheduled wake in a DM has no Slack file tool, so the link is all the reader can get.
  const wake = await tools.forTurn(session, { ...run, operationKey: "session-wake:timer" }, { ...actor, interactive: false }, source as Record<string, string>)
  assert.equal(wake!.slackToken, undefined)
  assert.match(wake!.instructions, /Files can't be shared in Slack on this turn: .* and give the link attach_file returns\./)
})

test("sentence punctuation after a named channel still reads as a request", async t => {
  const { start, call, controls, sends } = await fixture(t)
  controls.channels.set("C5", { name: "team-eng" })
  controls.question = "Post the PR in team-eng."
  await start()
  assert.equal((await call(1, "send_message", { channel: "C5", text: "PR" })).isError, undefined)
  assert.deepEqual(sends.map(s => [s.channel, s.thread_ts]), [["C5", undefined]])
})

test("a named redirect refuses the post planned for the original channel", async t => {
  const { start, call, controls, sends, store } = await fixture(t)
  controls.channels.set("C5", { name: "team-eng" })
  controls.question = "Post the PR link in this channel."
  const { sessionId, runId } = await start()
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  await store.appendEvent(sessionId, runId, "user_message", {
    source: { ...source, ts: "1700.124" }, text: "Use team-eng instead.",
  })
  // The pending original-channel post must not slip out after the correction.
  assert.ok((await call(1, "send_message", { channel: "C1", text: "PR" })).isError)
  assert.equal((await call(2, "send_message", { channel: "C5", text: "PR" })).isError, undefined)
  // Citing the correction explicitly keeps the original channel reachable.
  assert.equal((await call(3, "send_message", { channel: "C1", text: "PR", requestTs: "1700.124" })).isError, undefined)
  assert.deepEqual(sends.map(s => [s.channel, s.thread_ts]), [["C5", undefined], ["C1", undefined]])
})

test("a named channel still requires app and requester membership", async t => {
  const { start, call, controls, sends } = await fixture(t)
  controls.channels.set("C3", { name: "team-eng" })
  controls.channels.set("C2", { name: "private" })
  controls.question = "post in team-eng, then private"
  await start()
  for (const channel of ["C3", "C2"]) assert.ok((await call(1, "send_message", { channel, text: "PR" })).isError)
  assert.deepEqual(sends, [])
})

test("start_thread posts a root message and starts a session the requester owns", async t => {
  const { start, call, rpc, controls, sends, turns, workspace, store } = await fixture(t)
  controls.question = "Start a thread in <#C5> about the rollout"
  await start()
  // Only a channel tagged or named in the request qualifies.
  const denied = await call(1, "start_thread", { channel: "C6", text: "Rollout kickoff" })
  assert.ok(denied.isError)
  assert.match(denied.content[0].text, /^Moyai tool error: slack\.access_denied\n/)
  const result = await call(2, "start_thread", { channel: "C5", text: "Rollout kickoff" })
  assert.equal(result.isError, undefined)
  const receipt = JSON.parse(result.content[0].text) as { channel: string; ts: string }
  assert.equal(receipt.channel, "C5")
  assert.deepEqual(sends.map(s => [s.channel, s.thread_ts]), [["C5", undefined]])
  for (let i = 0; i < 500 && turns.length < 2; i++) await delay(10)
  assert.equal(turns.length, 2)
  assert.match(turns[1].prompt, /Rollout kickoff/)
  const { installation } = (await workspace.current())!
  const session = await workspace.messages.conversationSession(installation, "U2", actor.userId, `C5:${receipt.ts}`)
  assert.ok(session)
  assert.equal(session.userId, actor.userId)
  assert.notEqual(session.id, turns[0].sessionId)
  // A replay returns the same receipt without a second post or session.
  const replay = await call(2, "start_thread", { channel: "C5", text: "Rollout kickoff" })
  assert.equal(replay.isError, undefined)
  assert.equal((JSON.parse(replay.content[0].text) as { ts: string }).ts, receipt.ts)
  assert.equal(sends.length, 1)
  assert.equal(turns.length, 2)
  // The agent-authored opening grants the new session no destination authority.
  const blocked = (await rpc(1, "send_message", { channel: "C5", text: "Update" }, turns[1].slackToken)).json().result as { isError?: boolean; content: { text: string }[] }
  assert.ok(blocked.isError)
  assert.match(blocked.content[0].text, /agent-authored/)
  assert.ok((await rpc(2, "start_thread", { channel: "C5", text: "Chain" }, turns[1].slackToken)).json().result.isError)
  assert.equal(sends.length, 1)
  // A person's reply in the new thread restores destination authority.
  const { sessionId, runId } = turns[1]
  const source = (await store.turnStart(sessionId, runId))!.source as Record<string, string>
  assert.equal(source.agentAuthored, "true")
  const { agentAuthored: _, ...human } = source
  await store.appendEvent(sessionId, runId, "user_message", {
    source: { ...human, ts: "1800.9" }, text: "Post an update in <#C1> too",
  })
  assert.equal((await rpc(3, "send_message", { channel: "C1", text: "Update" }, turns[1].slackToken)).json().result.isError, undefined)
  assert.deepEqual(sends.map(s => s.channel), ["C5", "C1"])
})

test("an agent-authored opener is a prompt, never a settings command", async t => {
  const { start, call, controls, turns } = await fixture(t)
  controls.question = "Start a thread in <#C5> and switch there"
  await start()
  assert.equal((await call(1, "start_thread", { channel: "C5", text: "use sonnet" })).isError, undefined)
  for (let i = 0; i < 500 && turns.length < 2; i++) await delay(10)
  assert.equal(turns.length, 2)
  assert.match(turns[1].prompt, /use sonnet/)
})

test("recovery settles a posted thread whose session start was interrupted", async t => {
  const { start, call, controls, sends, turns, workspace } = await fixture(t)
  controls.question = "Start a thread in <#C5>"
  await start()
  const failing = t.mock.method(workspace, "startAgentThread", async () => { throw new Error("replica stopped") })
  assert.ok((await call(1, "start_thread", { channel: "C5", text: "Rollout kickoff" })).isError)
  assert.equal(sends.length, 1)
  assert.equal(turns.length, 1)
  // Reusing the interrupted request ID with another payload posts nothing and
  // leaves the pending intent intact.
  assert.ok((await call(1, "start_thread", { channel: "C5", text: "Different" })).isError)
  assert.equal(sends.length, 1)
  failing.mock.restore()
  await workspace.recover()
  for (let i = 0; i < 500 && turns.length < 2; i++) await delay(10)
  assert.equal(turns.length, 2)
  assert.match(turns[1].prompt, /Rollout kickoff/)
  // The settled intent is gone; another recovery pass starts nothing new.
  await workspace.recover()
  await delay(20)
  assert.equal(turns.length, 2)
  // A reused request ID never pairs an intent with another action's receipt,
  // even when the other action posted the identical channel and text.
  assert.equal((await call(3, "send_message", { channel: "C1", text: "Note" })).isError, undefined)
  assert.ok((await call(3, "start_thread", { channel: "C5", text: "Mismatched" })).isError)
  assert.equal((await call(4, "send_message", { channel: "C5", text: "Twin" })).isError, undefined)
  assert.ok((await call(4, "start_thread", { channel: "C5", text: "Twin" })).isError)
  await workspace.recover()
  await delay(20)
  assert.equal(turns.length, 2)
  assert.deepEqual(sends.map(s => s.channel), ["C5", "C1", "C5"])
})

test("start_thread from a bot's Slack thread posts through the bot's own app", async t => {
  const { app, store, workspace, sessions, turns, controls, call, rpc } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0456", name: "Oncall", ownerId: owner.id, createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  const payload = JSON.stringify({
    type: "event_callback", api_app_id: "A42", team_id: "T1",
    event: {
      type: "app_mention", channel_type: "channel", user: "U2", channel: "C1",
      ts: "1700.321", thread_ts: "1700.321", text: "<@U42> Start a thread in <#C5> about the alert",
    },
  })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const sig = createHmac("sha256", "example-bot-signing").update(`v0:${timestamp}:${payload}`).digest("hex")
  await app.inject({ method: "POST", url: "/hooks/slack/events?bot=" + bot.id, payload, headers: {
    "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + sig,
  } })
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  assert.equal(turns.length, 1)
  assert.ok(turns[0].slackToken)
  const result = await call(1, "start_thread", { channel: "C5", text: "Alert RCA" })
  assert.equal(result.isError, undefined)
  const receipt = JSON.parse(result.content[0].text) as { channel: string; ts: string }
  // The root post went out through the bot's own app, never the workspace app.
  assert.equal(controls.writers.filter(write => write.method === "chat.postMessage").at(-1)?.token, "example-managed")
  // The new session binds the bot's own conversation, so its replies and
  // steering keep routing through the bot's app.
  for (let i = 0; i < 500 && turns.length < 2; i++) await delay(10)
  assert.equal(turns.length, 2)
  assert.match(turns[1].prompt, /Alert RCA/)
  // The bot-written opener is no person's request: it grants the new session
  // no destination authority and cannot chain another thread.
  const next = async (id: number, name: string) =>
    (await rpc(id, name, { channel: "C5", text: "Chain" }, turns[1].slackToken)).json().result as { isError?: boolean; content: { text: string }[] }
  const blocked = await next(1, "send_message")
  assert.ok(blocked.isError)
  assert.match(blocked.content[0].text, /agent-authored/)
  assert.ok((await next(2, "start_thread")).isError)
  const { installation } = (await workspace.current())!
  const session = await workspace.messages.conversationSession(installation, "U2", actor.userId, `${bot.id}/C5/${receipt.ts}`)
  assert.ok(session)
  assert.notEqual(session.id, turns[0].sessionId)
})

test("a teammate who already joined does not block an owner-tagged cross-post", async t => {
  const { start, call, join, controls, sends } = await fixture(t)
  controls.question = "Post in <#C5>."
  const { runId } = await start()
  await join(runId)
  assert.equal((await call(1, "send_message", { channel: "C5", text: "Update" })).isError, undefined)
  assert.deepEqual(sends.map(s => s.channel), ["C5"])
})

for (const when of ["during lookup", "while claiming delivery"]) {
  test(`a teammate joining ${when} cannot redirect the owner's turn`, async t => {
    const { start, call, join, controls, sends, store } = await fixture(t)
    controls.question = "Post in <#C5>."
    const { runId } = await start()
    if (when === "during lookup") {
      controls.beforeMembers = async channel => {
        if (channel === "C5" && !controls.teammate) await join(runId)
      }
    } else {
      const update = store.updateGatewayGrant.bind(store)
      t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof update>) => {
        if (!controls.teammate && args[0].includes(":delivery:")) await join(runId)
        return update(...args)
      })
    }
    assert.ok((await call(1, "send_message", { channel: "C5", text: "Update" })).isError)
    assert.equal(controls.teammate, true)
    assert.deepEqual(sends, [])
  })
}

test("web turns require explicit, shared channels even with a Slack-like session title and operation key", async t => {
  const { start, call, controls, sends, complete, app } = await fixture(t)
  const turn = await start(false)
  assert.equal(turn.replyServer, undefined)
  assert.match(turn.prompt, /private Moyai chat/)
  assert.match(turn.prompt, /Post only if the task calls for sending to an authorized Slack destination/)
  assert.match(turn.prompt, /search_messages has no default channel here, so pass it a channel ID from that list/)
  const listed = await app.inject({
    method: "POST", url: "/api/internal/slack",
    headers: { authorization: "Bearer " + turn.slackToken, accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
  })
  assert.equal(listed.statusCode, 200)
  assert.match(listed.body, /when the task calls for Slack delivery/)
  assert.match(turn.workspaceInstructions ?? "", /Answer like a teammate/)
  assert.doesNotMatch(turn.prompt, /leave the reply blank/)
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

test("find_user resolves local active members by any name without deleted or external accounts", async t => {
  const { start, call, complete, controls } = await fixture(t)
  await start()
  // Yassin is on the second directory page: the scan follows the cursor past the non-matching page.
  const yassin = JSON.parse((await call(1, "find_user", { query: "Yassin" })).content[0].text)
  assert.deepEqual(yassin.members, [{ id: "U9", name: "yaz" }, { id: "UB", name: "Yassin Helper", bot: true }])
  assert.equal(yassin.nextCursor, undefined)
  const byHandle = JSON.parse((await call(2, "find_user", { query: "yassin.h" })).content[0].text)
  assert.deepEqual(byHandle.members, [{ id: "U9", name: "yaz" }])
  // A first-page match stops the scan and hands back the cursor for the rest of the directory.
  const moe = JSON.parse((await call(3, "find_user", { query: "moe" })).content[0].text)
  assert.deepEqual(moe.members, [{ id: "U1", name: "moe" }])
  assert.equal(moe.nextCursor, "directory-2")
  // Every match on a scanned page is returned: a cap would hide people the cursor then skips.
  const crowd = JSON.parse((await call(4, "find_user", { query: "crew", cursor: "crowd" })).content[0].text)
  assert.equal(crowd.members.length, 30)
  assert.equal(crowd.nextCursor, undefined)
  const nobody = JSON.parse((await call(5, "find_user", { query: "zelda" })).content[0].text)
  assert.deepEqual(nobody.members, [])
  controls.unavailable = true
  const failed = await call(6, "find_user", { query: "moe" })
  assert.ok(failed.isError)
  assert.doesNotMatch(JSON.stringify(failed), /private Slack diagnostic/)
  await complete()
})

test("a definitive rate limit allows retry but a lost response cannot duplicate an accepted post", async t => {
  const { start, call, controls, sends } = await fixture(t)
  controls.question = "Post an update to <#C5>."
  await start()
  const post = (id: number) => call(id, "send_message", { channel: "C5", text: "update" })
  controls.reject = true
  assert.match((await post(1)).content[0].text, /^Moyai tool error: slack\.rate_limited\n.*15 seconds/)
  controls.reject = false
  await post(1)
  controls.tooLong = true
  assert.match((await post(2)).content[0].text, /too long/)
  controls.tooLong = false
  controls.missingScope = true
  assert.match((await post(2)).content[0].text, /^Moyai tool error: slack\.missing_scope\n.*reinstall/)
  controls.missingScope = false
  controls.timeout = true
  assert.match((await post(2)).content[0].text, /^Moyai tool error: slack\.delivery_unconfirmed\n.*unconfirmed/)
  controls.timeout = false
  assert.match((await post(2)).content[0].text, /unconfirmed/)
  assert.equal(sends.length, 2)
})

test("a still-linked Slack turn recovers after the same account signs in again", async t => {
  let revision = "first-sign-in"
  const senderRevision = revision
  let signedIn = true
  const { start, rpc } = await fixture(t, undefined, "channel", {
    hasActiveGrant: async (userId, expected) => signedIn && userId === actor.userId && expected === senderRevision,
    account: async (id, expected, scope) => {
      assert.equal(id, actor.userId)
      assert.ok(expected === undefined || expected === senderRevision)
      assert.equal(scope, "sender")
      return { user: { id, teamId: actor.teamId, email: "", name: "Owner", role: "member" }, revision, senderRevision }
    },
  })
  const { slackToken } = await start(false)
  assert.ok(slackToken)
  const read = (id: number) => rpc(id, "list_channels", {})
  assert.equal((await read(1)).statusCode, 200)
  signedIn = false
  assert.equal((await read(2)).statusCode, 403)
  revision = "second-sign-in"
  signedIn = true
  const recovered = await read(3)
  assert.equal(recovered.statusCode, 200)
  assert.match(recovered.json().result.content[0].text, /"name":"dev"/)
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

test("an unverified bot identity cannot receive or reuse personal Slack tools", async t => {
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

test("discovering another channel does not authorize a post", async t => {
  const { start, call, controls, sends, complete } = await fixture(t)
  controls.channels.set("C4", { id: "C4", name: "private", is_private: true })
  controls.channels.set("C5", { id: "C5", name: "release" })
  controls.channels.set("C6", { id: "C6", name: "partner", is_ext_shared: true })
  await start()
  const listed = await call(1, "list_channels", {})
  assert.deepEqual(JSON.parse(listed.content[0].text).channels, [{ id: "C1", name: "dev" }, { id: "C5", name: "release" }])
  const target = { channel: "C5", threadTs: "1700.202" }
  assert.match((await call(2, "search_messages", { channel: target.channel, query: "evidence" })).content[0].text, /Search evidence/)
  assert.match((await call(3, "read_thread", target)).content[0].text, /Thread context/)
  assert.ok((await call(4, "send_message", { ...target, text: "wrong destination" })).isError)
  assert.deepEqual(sends, [])
  await complete()
})

test("cross-channel reads require known local channels and current membership on both sides", async t => {
  const { start, call, controls, complete } = await fixture(t)
  await start()
  const query = { channel: "C5", query: "evidence" }
  const inaccessible = await call(0, "read_thread", { channel: "C4", threadTs: "1700.202" })
  assert.equal(inaccessible.isError, true)
  assert.match(inaccessible.content[0].text, /^Moyai tool error: slack\.access_denied\n/)
  for (const id of ["C1", "C5"]) {
    for (const change of [
      { is_archived: true }, { is_ext_shared: true }, { is_shared: true },
      { is_pending_ext_shared: true }, { context_team_id: "T2" }, { context_team_id: undefined },
      { shared_team_ids: ["T1", "T2"] }, { is_private: undefined }, { is_ext_shared: undefined },
    ]) {
      controls.channels.set(id, change)
      assert.ok((await call(1, "search_messages", query)).isError)
      assert.ok((await call(2, "read_thread", { channel: "C5", threadTs: "1700.202" })).isError)
    }
    controls.channels.clear()
  }
  for (const channel of ["C2", "C4", "G1"]) {
    assert.ok((await call(3, "search_messages", { ...query, channel })).isError)
  }
  const unjoined = await call(3, "search_messages", { ...query, channel: "C3" })
  assert.notEqual(unjoined.isError, true)
  assert.equal(JSON.parse(unjoined.content[0].text).reason, "not_in_channel")
  assert.deepEqual(controls.reads, [])
  controls.channels.set("C1", { is_private: true })
  assert.match((await call(4, "search_messages", query)).content[0].text, /Search evidence/)
  controls.afterHistory = () => controls.channels.set("C1", { is_ext_shared: true })
  const revoked = await call(5, "search_messages", query)
  assert.ok(revoked.isError)
  assert.doesNotMatch(revoked.content[0].text, /Search evidence/)
  assert.match((await call(6, "read_thread", {})).content[0].text, /Thread context/)
  controls.channels.set("C5", { id: "C5", name: "release" })
  const listed = await call(7, "list_channels", {})
  assert.deepEqual(JSON.parse(listed.content[0].text).channels, [{ id: "C1", name: "dev" }])
  controls.channels.set("C1", { is_member: false })
  assert.ok((await call(8, "search_messages", query)).isError)
  assert.ok((await call(9, "read_thread", { channel: "C5", threadTs: "1700.202" })).isError)
  controls.channels.set("C1", {})
  controls.channels.set("C5", { is_member: false })
  const denied = await call(10, "search_messages", query)
  assert.notEqual(denied.isError, true)
  assert.equal(JSON.parse(denied.content[0].text).cached, false)
  const cached = await call(11, "read_thread", { channel: "C5", threadTs: "1700.202" })
  assert.notEqual(cached.isError, true)
  assert.equal(JSON.parse(cached.content[0].text).cached, true)
  await complete()
})

test("private web requests can still find and read shared private channels", async t => {
  const { start, call, controls, complete } = await fixture(t)
  controls.channels.set("C4", { id: "C4", name: "incident", is_private: true })
  await start(false)
  const page = await call(1, "list_channels", { query: "INC" })
  assert.deepEqual(JSON.parse(page.content[0].text).channels, [{ id: "C4", name: "incident" }])
  assert.match((await call(2, "search_messages", { channel: "C4", query: "evidence" })).content[0].text, /Search evidence/)
  await complete()
})

test("an additional requester in a sealed turn must also belong to the channel", async t => {
  const { start, rpc, controls, complete } = await fixture(t)
  const turn = await start()
  const box = new SecretBox(config.sessionSecret)
  const grant = box.open<object>("slack:run", turn.slackToken)
  assert.ok(grant)
  const authorization = box.seal("slack:run", { ...grant, participant: { senderId: "U3" } })
  const result = await rpc(1, "search_messages", { channel: "C5", query: "evidence" }, authorization)
  assert.ok(result.statusCode === 403 || result.json().result.isError)
  assert.deepEqual(controls.reads, [])
  await complete()
})

test("scopes a teammate's Slack grant to their linked account even when the session has another team", async t => {
  const { start, complete, store, tools, workspace, join, rpc, sends } = await fixture(t)
  const { sessionId, runId } = await start()
  const route = await join(runId, "teammate-team")
  const session = (await store.getSession(sessionId))!
  const run = (await store.getRun(runId))!
  const source = { ...(await store.turnStart(sessionId, runId))!.source as Record<string, string>, ...route,
    senderId: "U3", ts: "1700.124" }
  const profile = workspace.messages.profile.bind(workspace.messages)
  t.mock.method(workspace.messages, "profile", async (installation: string, senderId: string) => {
    const linked = await profile(installation, senderId)
    return senderId === "U3" && linked ? { ...linked, allowChannelTools: true } : linked
  })
  const participantRun = { ...run, initiatorUserId: "teammate" }
  const getRun = store.getRun.bind(store)
  const getParticipantRun = t.mock.method(store, "getRun", (id: string) => id === runId ? Promise.resolve(participantRun) : getRun(id))
  const grant = await tools.forTurn(session, participantRun, { ...actor, interactive: false }, source)
  assert.ok(grant?.slackToken)
  await assert.rejects(tools.forTurn(session, run, { ...actor, interactive: false }, source))
  await store.appendEvent(sessionId, runId, "user_message", { source, text: "Post in this channel" })
  // A correction can redirect by name alone, so a local post must cite it.
  const posted = await rpc(1, "send_message", { channel: "C1", text: "Teammate update", requestTs: "1700.124" }, grant.slackToken)
  assert.equal(posted.statusCode, 200, posted.body)
  assert.equal(posted.json().result.isError, undefined, posted.body)
  assert.equal(sends.at(-1)?.text, "Teammate update")
  getParticipantRun.mock.restore()
  await complete()
})

test("search reuses the active turn and both members’ channel access", async t => {
  const { start, call, controls, complete } = await fixture(t)
  await start()
  const query = { query: "evidence" }
  const page = await call(1, "search_messages", query)
  assert.match(page.content[0].text, /Search evidence/)
  assert.ok((await call(2, "search_messages", { ...query, channel: "C4" })).isError)
  controls.member = false
  assert.ok((await call(3, "search_messages", query)).isError)
  await complete()
})

function assertApprovalNotice(notice: WorkspaceReply) {
  assert.match(notice.text, /needs your approval/)
  const actions = slackBlocks(notice).blocks?.find(block => block.type === "actions")
  assert.deepEqual(actions?.elements.map(element => element.action_id), ["approve_once", "deny"])
}

function recovery(t: TestContext, store: MemoryStore, sessions: SessionOrchestrator) {
  const privateNotices: WorkspaceReply[] = []
  let failNext = false
  const replica = () => new SlackWorkspace(
    store, config, sessions, undefined, undefined, undefined, undefined,
    async () => { assert.fail("No public notices") },
    async (_token, target, text, _link, blocks) => {
      assert.equal(target.senderId, "U2")
      assert.equal(target.channel, "C1")
      if (failNext) { failNext = false; throw new Error("Slack was unavailable") }
      privateNotices.push({ text, blocks })
    },
  )
  const worker = replica(), other = replica()
  t.after(async () => { await worker.close(); await other.close() })
  return { worker, other, privateNotices, rejectNext() { failNext = true } }
}

test("concurrent approval cards identify the same requests as the session without sharing tool titles", async t => {
  const { store, start, workspace, sessions } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const { worker, privateNotices } = recovery(t, store, sessions)
  const ids = ["12345678-abcd-4000-8000-000000000001", "12345678-ef01-4000-8000-000000000002"]
  for (const id of ids) await store.createApproval(ApprovalSchema.parse({
    id, runId, sessionId, toolName: "private.csv", summary: "private details", createdAt: new Date().toISOString(),
  }))
  await worker.recover()
  assert.equal(privateNotices.length, 2)
  for (const id of ids) {
    const reference = `Tool request #${id.slice(0, 13)}`
    const notice = privateNotices.find(item => item.text.includes(reference))
    assert.ok(notice)
    assert.doesNotMatch(JSON.stringify(notice), /private\.csv|private details/)
    const blocks = slackBlocks(notice).blocks
    const section = blocks?.find(block => block.type === "section")
    assert.ok(section?.text?.text.includes(reference))
    const actions = blocks?.find(block => block.type === "actions")
    assert.deepEqual(actions?.elements.map(element => element.type === "button" && element.value), [id, id])
  }
})

test("a test password is approved in Moyai, never blindly from Slack", async t => {
  const { store, start, workspace, sessions } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const decide = t.mock.method(sessions, "decideApproval", async () => { assert.fail("Slack must not decide a test password") })
  const { worker, privateNotices } = recovery(t, store, sessions)
  const approval = await store.createApproval(ApprovalSchema.parse({
    id: "12345678-abcd-4000-8000-000000000003", runId, sessionId, toolName: TEST_PASSWORD_TOOL,
    summary: 'Type "made-up" into the password field on http://localhost:4000.', createdAt: new Date().toISOString(),
  }))
  await worker.recover()
  assert.equal(privateNotices.length, 1)
  assert.match(privateNotices[0].text, /test password.*in Moyai/)
  assert.doesNotMatch(JSON.stringify(privateNotices), /made-up|localhost|approve_once/)

  // An older card or a forged click cannot answer it either.
  const notices = new SlackNotices(store, new SecretBox(config.sessionSecret), worker, async () => {}, sessions)
  const answer = await notices.decide((await worker.current())!.installation, {
    kind: "approval", approvalId: approval.id, approved: true, teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.123",
  } as Parameters<SlackNotices["decide"]>[1])
  assert.match(answer, /in Moyai/)
  assert.equal(decide.mock.callCount(), 0)
  assert.equal((await store.getApproval(approval.id))?.status, "pending")
})

test("channel approval posts log the Slack API result under the approval ID", async t => {
  const { store, start, workspace, sessions } = await fixture(t)
  const { runId, sessionId } = await start()
  await workspace.close()
  const worker = new SlackWorkspace(store, config, sessions)
  t.after(() => worker.close())
  const info = t.mock.method(console, "info", (_line: string) => {})
  const warn = t.mock.method(console, "warn", (_line: string) => {})
  const apiCall = WebClient.prototype.apiCall
  let attempts = 0
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: Record<string, unknown>) {
    if (method !== "chat.postEphemeral") return apiCall.call(this, method, args)
    const failure = { ok: false, error: "user_not_in_channel", detail: "private detail" }
    if (attempts++ === 0) throw new WebAPIPlatformError(failure)
    return { ok: true, message_ts: "1800.101" }
  })
  const id = "12345678-abcd-4000-8000-000000000001"
  await store.createApproval(ApprovalSchema.parse({
    id, runId, sessionId, toolName: "private.csv", summary: "private details", createdAt: new Date().toISOString(),
  }))
  await worker.recover()
  await worker.recover()
  await worker.recover()
  assert.equal(attempts, 2)
  const results = (calls: typeof info.mock.calls) => calls.map(call => JSON.parse(call.arguments[0]))
    .filter(log => log["moyai.approval_id"] === id)
  const common = { message: "Slack approval post result", "moyai.approval_id": id, "slack.post.method": "chat.postEphemeral" }
  assert.deepEqual(results(warn.mock.calls), [
    { ...common, "slack.post.outcome": "failed", "error.type": "WebAPIPlatformError", "slack.api.error": "user_not_in_channel" },
  ])
  assert.deepEqual(results(info.mock.calls), [{ ...common, "slack.post.outcome": "accepted" }])
})

test("after restart, approval notices remain private, deduplicated and independent of posting", async t => {
  const { store, start, workspace, sessions, call, sends, complete, controls } = await fixture(t)
  controls.question = "Post progress in <#C1> as a new thread."
  const { runId, sessionId } = await start()
  await workspace.close()
  const { worker, other, privateNotices } = recovery(t, store, sessions)
  await store.createApproval(ApprovalSchema.parse({
    id: "approval", runId, sessionId, toolName: "private.csv", summary: "private details", createdAt: new Date().toISOString(),
  }))
  await Promise.all([worker.recover(), other.recover()])
  await worker.recover()
  assert.equal(privateNotices.length, 1)
  assertApprovalNotice(privateNotices[0])
  assert.doesNotMatch(JSON.stringify(privateNotices[0]), /private\.csv|private details/)
  assert.deepEqual(sends, [])
  assert.match((await call(1, "read_thread", {})).content[0].text, /Thread context/)
  const message = { channel: "C1", text: "still working" }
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
    assert.equal(privateNotices.length, 0)
    await Promise.all([worker.recover(), other.recover()])
    await worker.recover()
    assert.equal(privateNotices.length, 1)
    assert.match(privateNotices[0].text, status === "completed" ? /couldn’t confirm delivery/ : new RegExp(status))
    assert.doesNotMatch(JSON.stringify(privateNotices[0]), /Private/)
    assert.deepEqual(sends, [])
    assert.deepEqual(await store.listGatewayGrants("slack:turn:"), [])
  })
}

test("a slow run keeps its watch without sending an automatic progress message", async t => {
  const { store, start, workspace, sessions, complete, controls } = await fixture(t)
  controls.stream = [{ type: "complete", text: "" }]
  const { runId, sessionId } = await start()
  await workspace.close()
  const { worker, other, privateNotices } = recovery(t, store, sessions)
  await store.updateRun(runId, { startedAt: new Date(Date.now() - 61 * 60_000).toISOString() })
  await Promise.all([worker.recover(), other.recover()])
  await worker.recover()
  await store.appendEvent(sessionId, "another-run", "status", { code: "reply_unavailable" })
  await complete()
  await worker.recover()
  assert.deepEqual(privateNotices, [])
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

for (const origin of ["dm", "channel"] as const) {
  test(`a signed ${origin} shares one scoped original between the runner and transcript`, async t => {
    const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
    const { start, complete, app, controls, files, workspace } = await fixture(t, attachment, origin)
    const turn = await start()
    const messageId = "1700.123"
    assert.deepEqual(turn.inputFiles, { messageId, files: [{ id: "F1", name: "plot.png" }] })
    const bytes = Buffer.from("89504e470d0a1a0a", "hex")
    files.size = bytes.length
    let reads = 0
    t.mock.method(globalThis, "fetch", async () => {
      reads++
      await delay(5)
      return new Response(bytes)
    })
    const stage = () => app.inject({
      method: "POST", url: "/api/internal/slack/attachments",
      headers: { authorization: "Bearer " + turn.slackToken }, payload: { messageId, fileId: "F1" },
    })
    const open = (id = actor.userId, ts = messageId, teamId = actor.teamId) => {
      const user = { id, teamId, role: "member" as const, name: "Example", email: "owner@example.com" }
      return app.inject({ url: `/api/integrations/slack/threads/${turn.sessionId}/files/${ts}/F1`,
        headers: { authorization: "Bearer " + signSessionToken(user, config.sessionSecret) } })
    }
    assert.equal((await open("other")).statusCode, 404)
    assert.equal((await open(actor.userId, messageId, "other")).statusCode, 404)
    assert.ok([403, 404].includes((await open(actor.userId, "1700.99")).statusCode))
    controls.missingScope = true
    assert.equal((await stage()).statusCode, 424)
    assert.equal((await open()).statusCode, 424)
    controls.missingScope = false
    assert.equal(reads, 0)
    const oauth = await workspace.startOAuth("admin")
    await workspace.completeOAuth("admin", "example", new URL(oauth.url).searchParams.get("state")!, oauth.stateCookie)
    const [first, second] = await Promise.all([open(), stage()])
    for (const response of [first, second]) {
      assert.equal(response.statusCode, 200)
      assert.equal(response.headers["content-type"], "image/png")
      assert.equal(response.headers["cache-control"], "private, no-store")
      assert.equal(response.headers["x-content-type-options"], "nosniff")
      assert.deepEqual(response.rawPayload, bytes)
    }
    await complete()
    assert.equal((await stage()).statusCode, 403)
    assert.equal((await open()).statusCode, 200)
    files.ts = "1700.999"
    assert.equal((await open()).statusCode, 403)
    files.ts = messageId
    if (origin === "channel") {
      controls.member = false
      assert.equal((await open()).statusCode, 403)
    }
    assert.equal(reads, 1)
  })
}

test("a file extension cannot make active content an inline preview", async t => {
  const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
  const { start, app } = await fixture(t, attachment)
  const turn = await start()
  t.mock.method(globalThis, "fetch", async () => new Response("<svg"))
  const response = await app.inject({
    method: "POST", url: "/api/internal/slack/attachments", headers: { authorization: "Bearer " + turn.slackToken },
    payload: { messageId: "1700.123", fileId: "F1" },
  })
  assert.equal(response.headers["content-type"], "application/octet-stream")
  assert.equal(response.headers["content-disposition"], "attachment")
})

test("incoming files use the active run grant in every authenticated deployment", async t => {
  const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
  const { start, tools, workspace } = await fixture(t, attachment)
  const turn = await start()
  t.mock.method(globalThis, "fetch", async () => new Response("plot"))
  for (const authMode of ["accounts", "litellm", "proxy"] as const) {
    const server = Fastify()
    t.after(() => server.close())
    const settings = { ...config, authMode }
    registerProxyApiAuthentication(server, settings, async () => null)
    registerSlackRoutes(server, settings, workspace)
    registerSlackFiles(server, tools)
    const stage = (token?: string) => server.inject({
      method: "POST", url: "/api/internal/slack/attachments",
      headers: token ? { authorization: "Bearer " + token } : {},
      payload: { fileId: "F1", messageId: "1700.123" },
    })
    const browser = await server.inject({ url: `/api/integrations/slack/threads/${turn.sessionId}/files/1700.123/F1` })
    assert.equal(browser.statusCode, 401)
    assert.equal((await stage(turn.slackToken)).statusCode, 200, authMode)
    assert.equal((await stage()).statusCode, 403)
  }
})

test("Slack connector consent resumes with fresh, scoped tools without another message", async t => {
  const { store, gateway, sessions, turns, complete, start, workspace, controls, rpc, sends } = await fixture(t, undefined, "channel", {
    hasActiveGrant: async id => id === actor.userId,
    account: async id => ({
      user: { id, teamId: actor.teamId, email: "", name: "Owner", role: "member" }, revision: "test-sign-in",
    }),
  }, true)
  const first = await start()
  const { sessionId, runId: originRunId } = first
  const source = (await store.turnStart(sessionId, originRunId))!.source as Record<string, string>
  await complete()
  const delegated = new LiteLLMGateway(config, {
    account: async (id: string) => ({ revision: "test-sign-in", user: { subject: id } }),
    publicUrl: config.publicUrl,
    seal: (purpose: string, value: { userId: string; connectorId?: string }) =>
      `${purpose}:${value.userId}:${value.connectorId}`,
  } as unknown as NonNullable<LiteLLMGateway["login"]>)
  t.mock.method(gateway, "runnerAccess", delegated.runnerAccess.bind(delegated))
  const replies: string[] = []
  t.mock.method(workspace, "prepareReply", async () => async (target: object, text: string) => {
    assert.deepEqual(target, { channel: "C1", threadTs: "1700.123", senderId: "U2" })
    replies.push(text)
    return "1800.100"
  })
  let finish!: () => void
  controls.body = new ReadableStream({ start(controller) {
    finish = () => {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", text: "Updated the issue." }) + "\n"))
      controller.close()
    }
  } })
  const consent = {
    id: "consent", sessionId, originRunId, ...actor, connectorId: "linear",
    slack: { linkId: source.linkId, senderId: source.senderId },
    prompt: "Continue the waiting task.", dueAt: new Date().toISOString(),
  }
  await store.saveWake(consent)
  await sessions.wakes.tick()
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
  const wake = turns[1]
  assert.equal(wake.gatewayMcpToken, "run-mcp:owner:linear")
  assert.ok(wake.gatewayMcpScope)
  assert.equal(wake.slackScope, "wake")
  assert.equal(wake.gatewayScriptToken, undefined)
  assert.equal(wake.orchestration, undefined)
  assert.equal(wake.sessionLookup, undefined)
  assert.deepEqual(wake.personalSecrets, {})
  assert.match(wake.prompt, /use send_update at key points/)
  const update = (await rpc(1, "send_update", { text: "Issue read. Writing the fix now." }, wake.slackToken)).json().result
  assert.equal(update.isError, undefined)
  assert.deepEqual(sends.map(({ channel, thread_ts }) => ({ channel, thread_ts })), [{ channel: "C1", thread_ts: "1700.123" }])
  finish()
  await complete(wake)
  await workspace.recover()
  assert.ok(replies.includes("Updated the issue."))

  await store.saveWake({ ...consent, id: "stale", slack: { ...consent.slack, linkId: "previous-link" } })
  await sessions.wakes.tick()
  assert.deepEqual(await store.sessionWakes({ sessionId }), [])
  assert.equal(turns.length, 2)
})

test("a turn resumed by connector consent posts proof files in its own Slack thread only", async t => {
  const { app, store, sessions, turns, complete, start, controls, files } = await fixture(t, undefined, "channel", {
    hasActiveGrant: async id => id === actor.userId,
    account: async id => ({
      user: { id, teamId: actor.teamId, email: "", name: "Owner", role: "member" }, revision: "test-sign-in",
    }),
  }, true)
  const { sessionId, runId: originRunId } = await start()
  const source = (await store.turnStart(sessionId, originRunId))!.source as Record<string, string>
  await complete()
  let finish!: () => void
  controls.body = new ReadableStream({ start(controller) {
    finish = () => {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", text: "Done." }) + "\n"))
      controller.close()
    }
  } })
  await store.saveWake({
    id: "consent", sessionId, originRunId, ...actor, connectorId: "linear",
    slack: { linkId: source.linkId, senderId: source.senderId },
    prompt: "Continue the waiting task.", dueAt: new Date().toISOString(),
  })
  await sessions.wakes.tick()
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
  const wake = turns[1]
  assert.equal(wake.slackScope, "wake")
  const runnerFetch = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    if (new URL(url).hostname !== "files.slack.com") return runnerFetch(url, init)
    await new Request(url, init).text()
    return new Response("ok")
  })
  const post = (path: string, payload: Buffer | object, headers: Record<string, string>) => app.inject({
    method: "POST", url: "/api/internal/slack/" + path, payload, headers: { authorization: "Bearer " + wake.slackToken, ...headers },
  })
  const upload = (requestId: number, target: object = {}) => {
    const metadata = Buffer.from(JSON.stringify({ requestId, filename: "demo.mp4", text: "<!channel> Proof", ...target }))
    const payload = Buffer.concat([metadata, Buffer.from("clip")])
    return post("upload", payload, {
      "content-type": "application/vnd.moyai.slack-file",
      "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
    })
  }
  const sent = await upload(1)
  assert.equal(sent.statusCode, 200, sent.body)
  assert.match(wake.prompt, /upload it to this thread with send_file/)
  assert.deepEqual(sent.json(), { channel: "C1", fileId: "F2" })
  assert.equal(files.posts.length, 1)
  assert.equal(files.posts[0].channel_id, "C1")
  assert.equal(files.posts[0].thread_ts, "1700.123")
  assert.match(String(files.posts[0].initial_comment), /^&lt;!channel&gt; Proof/, "an automatic turn never broadcasts")
  for (const [i, target] of [{ topLevel: true }, { channel: "C5" }, { threadTs: "1600.1" }].entries()) {
    const refused = await upload(i + 2, target)
    assert.equal(refused.statusCode, 403)
    assert.deepEqual(refused.json(), { reason: "destination_mismatch" })
  }
  assert.equal(files.posts.length, 1)
  assert.equal((await post("download", { fileId: "F1" }, {})).statusCode, 403)
  assert.equal((await post("avatar", { user: "U3" }, {})).statusCode, 403)
  finish()
  await complete(wake)
  assert.equal((await upload(9)).statusCode, 403, "the grant ends with the turn")
})

for (const origin of ["channel", "dm"] as const) {
  test(`an owner-scheduled ${origin} timer retains the linked sender's tools`, async t => {
    const { store, sessions, turns, complete, start, controls, rpc, sends } = await fixture(t, undefined, origin, {
      hasActiveGrant: async id => id === actor.userId,
      account: async id => ({
        user: { id, teamId: actor.teamId, email: "", name: "Owner", role: "member" }, revision: "test-sign-in",
      }),
    }, true)
    controls.stream = [{ type: "complete", text: "Checked." }]
    controls.question = origin === "dm" ? "Schedule a check for <#C5>." : "Schedule a check for <#C6>."
    const first = await start()
    assert.ok(first.slackToken)
    const session = (await store.getSession(first.sessionId))!
    if (origin === "channel") {
      const { source } = (await store.turnStart(session.id, first.runId))!
      await store.appendEvent(session.id, first.runId, "user_message", {
        source: { ...source as Record<string, string>, ts: "1700.125" }, text: "Send the results to <#C5> instead.",
      })
    }
    await sessions.wakes.schedule(session, (await store.getRun(first.runId))!, "Send results to <#C6> and <@U3>", { delaySeconds: 30 })
    await complete()
    let finish = () => {}
    t.after(() => finish())
    const hold = () => {
      controls.body = new ReadableStream({ start(controller) {
        finish = () => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", text: "Done." }) + "\n"))
          controller.close()
          finish = () => {}
        }
      } })
    }
    hold()
    await sessions.wakes.tick(new Date(Date.now() + 60_000))
    for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
    const wake = turns[1]
    assert.equal(wake.sessionId, first.sessionId)
    assert.equal(wake.initiatorUserId, actor.userId)
    assert.equal((await store.getRun(wake.runId))?.initiatorSource, "slack")
    assert.ok(wake.slackToken)
    assert.equal(wake.slackScope, first.slackScope)
    assert.ok(wake.sessionLookup)
    // The owner tagged C5. The saved task text cannot authorize another recipient.
    const post = async (id: number, channel: string) =>
      (await rpc(id, "send_message", { channel, text: "Checked." }, wake.slackToken)).json().result
    assert.ok((await post(1, "C6")).isError)
    assert.ok((await post(2, "U3")).isError)
    assert.equal((await post(3, "C5")).isError, undefined)
    assert.deepEqual(sends.map(s => s.channel), ["C5"])

    // A timer this wake schedules keeps the same tools and the same recipients.
    await sessions.wakes.schedule(session, (await store.getRun(wake.runId))!, "Send results to <#C6>", { delaySeconds: 30 })
    finish()
    for (let i = 0; i < 200 && !(await store.getRun(wake.runId))?.finishedAt; i++) await delay(5)
    hold()
    await sessions.wakes.tick(new Date(Date.now() + 120_000))
    for (let i = 0; i < 100 && turns.length < 3; i++) await delay(5)
    const chained = turns[2]
    assert.equal(chained.initiatorUserId, actor.userId)
    assert.ok(chained.slackToken)
    assert.equal(chained.slackScope, first.slackScope)
    const send = async (id: number, channel: string) =>
      (await rpc(id, "send_message", { channel, text: "Checked again." }, chained.slackToken)).json().result
    assert.ok((await send(4, "C6")).isError)
    assert.equal((await send(5, "C5")).isError, undefined)
  })
}

test("a Slack channel timer waits for its destination without granting Slack tools", async t => {
  const { app, store, sessions, turns, complete, start, controls, workspace } = await fixture(t)
  const replies: string[] = []
  t.mock.method(workspace, "prepareReply", async () => async (target: { channel: string; threadTs?: string; senderId: string }, text: string) => {
    assert.deepEqual(target, { channel: "C1", threadTs: "1700.123", senderId: "U2" })
    replies.push(text)
    return "1800.100"
  })
  controls.channels.set("C2", { id: "C2", name: "other" })
  controls.stream = [{ type: "complete", text: "Checked." }]
  const first = await start()
  const session = (await store.getSession(first.sessionId))!
  await sessions.wakes.schedule(session, (await store.getRun(first.runId))!, "Check CI", { delaySeconds: 30 })
  await complete()
  const settings = await store.getGatewayGrant("slack:workspace")
  await store.updateGatewayGrant("slack:workspace", async () => null)
  const due = new Date(Date.now() + 60_000)
  await sessions.wakes.tick(due)
  assert.equal((await store.sessionWakes({ sessionId: first.sessionId })).length, 1)
  assert.equal(turns.length, 1)
  await store.updateGatewayGrant("slack:workspace", async () => settings)
  let released = false
  let release!: () => void
  controls.body = new ReadableStream({
    start(controller) {
      release = () => {
        if (released) return
        released = true
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", text: "Timer result." }) + "\n"))
        controller.close()
      }
    },
  })
  t.after(() => release())
  await sessions.wakes.tick(due)
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
  const wakeTurn = turns[1]
  assert.equal(wakeTurn.sessionId, session.id)
  assert.equal((await store.getRun(wakeTurn.runId))?.initiatorUserId, null)
  assert.equal((await store.getRun(wakeTurn.runId))?.initiatorSource, "system")
  assert.equal(wakeTurn.streamMessages, true)
  assert.equal(wakeTurn.slackToken, undefined)
  assert.equal(wakeTurn.slackScope, undefined)
  assert.ok(wakeTurn.prompt.includes("not new authorization"))
  assert.ok(wakeTurn.prompt.includes("shared thread"))
  assert.deepEqual(await store.sessionWakes({ sessionId: first.sessionId }), [])
  const listed = await app.inject({
    method: "POST", url: "/api/internal/slack",
    headers: { accept: "application/json, text/event-stream" },
    payload: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
  })
  assert.equal(listed.statusCode, 403)
  release()
  for (let i = 0; i < 100 && !(await store.getRun(wakeTurn.runId))?.finishedAt; i++) await delay(5)
  assert.equal((await store.getRun(wakeTurn.runId))?.status, "completed")
  await workspace.recover()
  assert.ok(replies.includes("Timer result."))
})

test("a Slack DM timer keeps slackToken unset", async t => {
  const { store, sessions, turns, complete, start, controls } = await fixture(t, undefined, "dm")
  controls.stream = [{ type: "complete", text: "Checked." }]
  const first = await start()
  const session = (await store.getSession(first.sessionId))!
  await sessions.wakes.schedule(session, (await store.getRun(first.runId))!, "Check later", { delaySeconds: 30 })
  await complete()
  await sessions.wakes.tick(new Date(Date.now() + 60_000))
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
  assert.equal(turns[1].sessionId, session.id)
  assert.equal(turns[1].slackToken, undefined)
  assert.equal(turns[1].slackScope, undefined)
})

test("older managed Slack installs can still post without the customization scope", async t => {
  const sent: Record<string, unknown>[] = []
  const missingScope = { ok: false, error: "missing_scope", needed: "chat:write.customize" }
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: Record<string, unknown>) => {
    assert.equal(method, "chat.postMessage")
    sent.push(args)
    if (args.icon_url) throw new WebAPIPlatformError(missingScope)
    return { ok: true, ts: "1800.100" }
  })
  const author = { username: "Docs Bot", icon_url: "https://moyai.example/avatar.png" }
  const target = { channel: "C1", senderId: "U2", threadTs: "1700.123" }
  assert.equal(await deliverSlackReply("example-managed", target, "Done.", undefined, undefined, author), "1800.100")
  assert.equal(sent.length, 2)
  assert.equal(sent[0].icon_url, author.icon_url)
  assert.equal(sent[1].icon_url, undefined)
  assert.equal(sent[1].username, undefined)
})

test("legacy managed manifest migration preserves Slack settings and only reinstalls once across replicas", async t => {
  const { store, workspace, sessions } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0123", name: "Docs Bot", ownerId: owner.id, createdAt: now, updatedAt: now,
  }))
  const { installation } = (await workspace.current())!
  const box = new SecretBox(config.sessionSecret)
  const key = `slack:managed:${installation}:${bot.id}`
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    appId: "A42", signingSecret: "example-bot-signing", name: bot.name, botToken: "example-managed", botUserId: "U42",
  }))
  const legacy = {
    display_information: { name: "Slack-specific name" },
    oauth_config: { scopes: { bot: ["chat:write", "files:read"] } },
    settings: { event_subscriptions: {
      request_url: `https://moyai.example/hooks/slack/bots/${bot.id}`, bot_events: ["app_mention", "message.groups"],
    } },
  }
  const calls: string[] = []
  let approvalRequired = true
  const approvalUrl = "https://slack.com/oauth/v2/authorize?team=T1"
  const previous = WebClient.prototype.apiCall
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: Record<string, unknown>) {
    if (method === "oauth.v2.access") return previous.call(this, method, args)
    calls.push(method)
    if (method === "apps.manifest.export") return { ok: true, manifest: legacy }
    if (method === "apps.manifest.update") {
      assert.deepEqual(args.manifest, {
        ...legacy, oauth_config: { scopes: { bot: ["chat:write", "files:read", "chat:write.customize"] } },
        settings: { event_subscriptions: {
          ...legacy.settings.event_subscriptions, request_url: `https://moyai.example/hooks/slack/events?bot=${bot.id}`,
        } },
      })
      return { ok: true, permissions_updated: true }
    }
    if (method === "apps.managedInstall" && approvalRequired) {
      const denied = { ok: false, error: "app_approval_request_eligible", oauth_authorize_url: approvalUrl }
      throw new WebAPIPlatformError(denied)
    }
    return previous.call(this, method, args)
  })
  assert.equal((await workspace.managed.status(owner, bot.id)).reauthorize, true)
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth && auth.cookie)
  const replica = new SlackWorkspace(store, config, sessions)
  t.after(() => replica.close())
  const [result] = await Promise.all([
    workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie),
    replica.managed.status(owner, bot.id),
  ])
  assert.deepEqual(result, { sessionId: chat.id, url: approvalUrl })
  assert.equal((await workspace.managed.get(installation, bot.id))?.botToken, "example-managed")
  approvalRequired = false
  assert.deepEqual(await workspace.managed.start(owner, bot.id, chat.id), { name: bot.name, appId: "A42" })
  assert.equal((await replica.managed.status(owner, bot.id)).reauthorize, false)
  assert.deepEqual(calls, ["apps.manifest.export", "apps.manifest.update", "apps.managedInstall", "apps.managedInstall", "auth.test"])
})

test("opening Slack settings and reauthorizing share one in-flight managed migration", async t => {
  const { store, workspace, sessions, controls } = await fixture(t)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0123", name: "Docs Bot", ownerId: owner.id, createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth && auth.cookie)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  const { installation } = (await workspace.current())!
  const key = `slack:managed:${installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    appId: "A42", signingSecret: "example-bot-signing", name: bot.name, botToken: "example-managed",
    botUserId: "U42", manifestUrl: `https://moyai.example/hooks/slack/events?bot=${bot.id}`, reinstall: true,
  }))
  let enter!: () => void
  const entering = new Promise<void>(resolve => { enter = resolve })
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  t.after(() => release())
  let installs = 0
  controls.beforeInstall = async () => {
    installs++
    enter()
    await released
  }
  const status = await workspace.managed.status(owner, bot.id)
  await entering
  const replica = new SlackWorkspace(store, config, sessions)
  t.after(() => replica.close())
  const start = workspace.managed.start(owner, bot.id, chat.id)
  const nonce = new URL(auth.url).searchParams.get("state")!
  const callback = workspace.managed.complete(owner, "example-local", nonce, auth.cookie)
  let firstPoll!: () => void
  const polling = new Promise<void>(resolve => { firstPoll = resolve })
  let secondPoll!: () => void
  const repolling = new Promise<void>(resolve => { secondPoll = resolve })
  let attempts = 0
  const updateGrant = store.updateGatewayGrant.bind(store)
  t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof updateGrant>) => {
    try {
      await updateGrant(...args)
    } finally {
      if (args[0] === key) {
        attempts++
        if (attempts === 1) firstPoll()
        if (attempts === 2) secondPoll()
      }
    }
  })
  const remoteCallback = replica.managed.complete(owner, "example-remote", nonce, auth.cookie)
  const results = Promise.all([start, callback, remoteCallback])
  const settled = Promise.race([start, callback, remoteCallback]).then(() => true, () => true)
  void results.catch(() => {})
  try {
    assert.equal(status.migrating, true)
    assert.equal((await workspace.managed.status(owner, bot.id)).migrating, true)
    assert.equal((await replica.managed.status(owner, bot.id, true)).migrating, true)
    assert.equal(await Promise.race([settled, delay(0, false)]), false)
    assert.equal(await Promise.race([settled, polling.then(() => false)]), false)
    t.mock.timers.tick(6_000)
    assert.equal(await Promise.race([settled, repolling.then(() => delay(0, false))]), false)
  } finally {
    release()
  }
  const installed = { name: bot.name, appId: "A42" }
  assert.deepEqual(await results, [installed, { sessionId: chat.id, ...installed }, { sessionId: chat.id, ...installed }])
  const finished = await workspace.managed.status(owner, bot.id, true)
  assert.equal(finished.migrating, false)
  assert.equal(finished.reauthorize, false)
  assert.equal(installs, 1)
})

test("managed bot installation and signed mentions keep public threads separate from private chat", async t => {
  const { app, store, workspace, sessions, turns, complete, controls, notices, sends } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0123", name: "Docs Bot", ownerId: owner.id, harnessId: "codex",
    avatarIcon: "fox", avatarColor: "violet",
    systemPrompt: "Check spelling carefully.", createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  await assert.rejects(workspace.managed.start({ ...owner, id: "other" }, bot.id, chat.id))
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await assert.rejects(workspace.managed.complete(owner, "example", "wrong", auth.cookie))
  const state = new URL(auth.url).searchParams.get("state")!
  controls.managedApproval = true
  let competing: unknown
  controls.beforeInstall = async () => {
    controls.beforeInstall = undefined
    competing = await workspace.managed.start(owner, bot.id, chat.id).catch(error => error)
  }
  await assert.rejects(workspace.managed.complete(owner, "example", state, auth.cookie), /admin approval/)
  assert.match(String(competing), /already being added/)
  controls.managedApproval = false
  assert.deepEqual(await workspace.managed.start(owner, bot.id, chat.id), { name: bot.name, appId: "A42" })
  assert.deepEqual(await workspace.managed.start(owner, bot.id, chat.id), { name: bot.name, appId: "A42" })
  assert.equal((await workspace.managed.status(owner, bot.id)).appId, "A42")
  assert.equal(controls.manifests.length, 1)
  const manifest = controls.manifests[0] as {
    settings: { event_subscriptions: { bot_events: string[]; request_url: string } }
    oauth_config: { scopes: { bot: string[] } }
  }
  assert.deepEqual(manifest.oauth_config.scopes.bot, [
    "app_mentions:read", "chat:write", "im:history", "channels:history", "groups:history",
    "channels:read", "groups:read", "channels:join", "files:read", "files:write", "users:read", "reactions:write",
    "chat:write.customize",
  ])
  assert.deepEqual(manifest.settings.event_subscriptions.bot_events, ["app_mention", "message.im", "message.channels", "message.groups"])
  const events = new URL(manifest.settings.event_subscriptions.request_url)
  assert.equal(events.pathname, "/hooks/slack/events")
  assert.equal(events.searchParams.get("bot"), bot.id)
  const webhook = events.pathname + events.search
  const legacyWebhook = "/hooks/slack/bots/" + bot.id
  const inject = (url: string, body: object, key: string) => {
    const payload = JSON.stringify(body)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const sig = createHmac("sha256", key).update(`v0:${timestamp}:${payload}`).digest("hex")
    return app.inject({ method: "POST", url, payload, headers: {
      "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + sig,
    } })
  }
  const challenge = { type: "url_verification", challenge: "example-challenge" }
  assert.deepEqual((await inject(webhook, challenge, "example-bot-signing")).json(), { challenge: challenge.challenge })
  assert.equal((await inject(webhook, challenge, appCredentials.signingSecret)).statusCode, 401)
  assert.equal((await inject(webhook + "&bot=" + bot.id, challenge, "example-bot-signing")).statusCode, 401)
  assert.equal((await inject("/hooks/slack/events?bot=", challenge, appCredentials.signingSecret)).statusCode, 401)
  assert.equal((await inject(legacyWebhook, challenge, "example-bot-signing")).statusCode, 200)
  const send = async (type: string, key = "example-bot-signing", appId = "A42", ts = "1700.123", text = "<@U42> Check the docs", user = "U2") => {
    const res = await inject(webhook, {
      type: "event_callback", api_app_id: appId, team_id: "T1",
      event: { type, channel_type: "channel", user, channel: "C1", ts, thread_ts: "1700.123", text },
    }, key)
    return res.statusCode
  }
  assert.equal(await send("app_mention", appCredentials.signingSecret), 401)
  assert.equal(await send("app_mention", undefined, "A99"), 200)
  assert.equal(await send("message"), 200)
  const installation = (await workspace.current())!.installation
  const dm = { type: "message", channel: "D2", channel_type: "im", user: "U2", text: "Original request" }
  const notify = (event: object, appId = "A42") => inject(webhook, {
    type: "event_callback", api_app_id: appId, team_id: "T1", event_id: "EvDM", event,
  }, "example-bot-signing")
  for (const subtype of ["message_changed", "message_deleted"]) {
    const ts = subtype === "message_changed" ? "1700.201" : "1700.202"
    const previous = { ...dm, ts }
    const change = {
      ...dm, subtype, previous_message: previous,
      ...(subtype === "message_changed" ? { message: { ...previous, text: "Revised request" } } : { deleted_ts: ts }),
    }
    const key = `slack:incoming:${installation}:${bot.id}:D2:${ts}`
    const other = `slack:incoming:${installation}:bot-abcd:D2:${ts}`
    await store.updateGatewayGrant(key, async () => "pending")
    await store.updateGatewayGrant(other, async () => "another bot")
    await notify(change, "A99")
    assert.equal(await store.getGatewayGrant(key), "pending")
    await notify(change)
    assert.ok(!await store.getGatewayGrant(key))
    assert.equal(await store.getGatewayGrant(other), "another bot")
    await store.updateGatewayGrant(other, async () => null)
    await notify(previous)
    assert.ok(!await store.getGatewayGrant(key))
  }
  assert.equal((await store.listSessions()).length, 1)
  controls.stream = [{ type: "message", text: "Done." }, { type: "complete", text: "Done." }]
  assert.equal(await send("app_mention"), 200)
  assert.equal(await send("app_mention"), 200)
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  assert.equal(turns.length, 1)
  const turn = turns[0]
  assert.notEqual(turn.sessionId, chat.id)
  assert.ok(turn.prompt.includes(bot.systemPrompt))
  assert.ok(turn.prompt.includes("Check the docs"))
  // The owner's own turn in the bot's thread gets their Slack tools, like their other Slack threads.
  assert.ok(turn.slackToken)
  const thread = (await store.getSession(turn.sessionId))!
  const original = (await store.getRun(turn.runId))!
  await sessions.wakes.schedule(thread, original, "Check again in this thread.", { delaySeconds: 60 })
  // A web request cannot piggyback on the open Slack turn to publish a task result.
  await assert.rejects(sessions.startTask({
    ...actor, bot, parentSessionId: turn.sessionId, prompt: "Private web request",
  }), /originating turn/)
  const parent = (await store.getSession(turn.sessionId))!
  const settings = { title: "Review spelling", harnessId: parent.harnessId, blueprintId: parent.blueprintId, modelId: parent.modelId }
  const deferred = await sessions.prepareBotChild(parent, bot, settings)
  const prepared = await sessions.prepareBotChild(parent, bot, settings)
  const child = await sessions.startWebTurn({
    ...actor, sessionId: prepared.id, parentRunId: turn.runId, prompt: "Check spelling", operationKey: "spelling",
  })
  assert.ok(child)
  for (let i = 0; i < 100 && turns.length < 2; i++) await delay(5)
  assert.equal(turns[1]?.sessionId, prepared.id)
  assert.ok(turns[1].prompt.includes(bot.systemPrompt))
  for (const request of turns) {
    assert.equal(request.sessionLookup, undefined)
    assert.equal(request.computerKey, undefined)
  }
  // A worker has no Slack conversation of its own and gets no Slack tools.
  assert.equal(turns[1].slackToken, undefined)
  await complete()
  for (let i = 0; i < 100 && turns.length < 3; i++) await delay(5)
  assert.equal(turns[2]?.sessionId, turn.sessionId)
  assert.ok(turns[2].prompt.includes("Done."))
  assert.ok(turns[2].prompt.includes("shared thread"))
  for (let i = 0; i < 100 && !(await store.getRun(turns[2].runId))?.finishedAt; i++) await delay(5)
  await workspace.recover()
  await workspace.recover()
  assert.deepEqual(notices, ["Done.", "Done."])
  const firstAuthor = controls.authors.find(Boolean)
  assert.equal(firstAuthor?.username, bot.name)
  assert.ok(firstAuthor?.icon_url)
  assert.deepEqual(controls.authors.slice(-2), [firstAuthor, firstAuthor])
  assert.deepEqual(sends.map(({ username, icon_url }) => ({ username, icon_url })), [firstAuthor, firstAuthor])
  assert.equal(await send("app_mention", undefined, undefined, "1700.125", "<@U42> Check the docs", "U3"), 200)
  for (let i = 0; i < 100 && !controls.ephemeralAuthors.length; i++) await delay(5)
  assert.deepEqual(controls.ephemeralAuthors, [firstAuthor])
  const image = new URL(firstAuthor.icon_url)
  assert.equal(image.origin, new URL(config.publicUrl).origin)
  assert.match(image.pathname, /^\/hooks\/slack\/events\/avatar\//)
  const avatar = await app.inject({ method: "GET", url: image.pathname + image.search })
  assert.equal(avatar.statusCode, 200)
  assert.equal(avatar.headers["content-type"], "image/png")
  assert.deepEqual(avatar.rawPayload.subarray(0, 8), Buffer.from("89504e470d0a1a0a", "hex"))
  assert.equal(avatar.rawPayload.readUInt32BE(16), 512)
  assert.equal(avatar.rawPayload.readUInt32BE(20), 512)
  const { data: pixels, info: pixelInfo } = await sharp(avatar.rawPayload).raw().toBuffer({ resolveWithObject: true })
  assert.equal(pixelInfo.channels, 3)
  const insetPixel = (60 * pixelInfo.width + 60) * pixelInfo.channels
  assert.deepEqual(Array.from(pixels.subarray(insetPixel, insetPixel + 3)), [0xb7, 0xa4, 0xeb])
  const forged = new URL(image)
  forged.searchParams.set("sig", "0".repeat(64))
  assert.equal((await app.inject({ method: "GET", url: forged.pathname + forged.search })).statusCode, 404)
  forged.searchParams.delete("sig")
  assert.equal((await app.inject({ method: "GET", url: forged.pathname + forged.search })).statusCode, 404)
  await botStore(store).upsertBot({ ...bot, enabled: false })
  assert.equal((await app.inject({ method: "GET", url: image.pathname + image.search })).statusCode, 404)
  await botStore(store).upsertBot(bot)
  // Setting commands get an answer from the bot, never a turn or a changed model.
  const answered = controls.ephemeralAuthors.length
  const started = turns.length
  assert.equal(await send("app_mention", undefined, undefined, "1700.126", "<@U42> !model gpt-6"), 200)
  for (let i = 0; i < 100 && controls.ephemeralAuthors.length === answered; i++) await delay(5)
  assert.equal(controls.ephemeralAuthors.length, answered + 1)
  assert.equal(turns.length, started)
  assert.equal((await store.getSession(turn.sessionId))!.modelId, thread.modelId)
  assert.equal(await send("app_mention", undefined, undefined, "1700.127", "<@U42> !pin"), 200)
  for (let i = 0; i < 100 && controls.ephemeralAuthors.length === answered + 1; i++) await delay(5)
  assert.equal(controls.ephemeralAuthors.length, answered + 2)
  assert.equal((await store.getSession(turn.sessionId))!.pinned, true)
  assert.equal(turns.length, started)
  assert.equal(await send("app_mention", undefined, undefined, "1700.128", "<@U42> !stop"), 200)
  for (let i = 0; i < 100 && controls.ephemeralAuthors.length === answered + 2; i++) await delay(5)
  assert.equal(controls.ephemeralAuthors.length, answered + 3)
  assert.equal(turns.length, started)
  // After the Slack turn ends, a private message cannot start a task that
  // silently loses its destination or publishes to a past thread.
  await assert.rejects(sessions.startWebTurn({
    ...actor, sessionId: deferred.id, operationKey: "private", prompt: "Private",
  }), /originating turn/)
  await assert.rejects(sessions.startWebTurn({
    ...actor, sessionId: deferred.id, parentRunId: turn.runId, operationKey: "late", prompt: "Late",
  }), /turn has ended/)
  assert.deepEqual(await store.listRuns(deferred.id), [])
  await send("app_mention", undefined, undefined, "1700.124", "<@U42>")
  for (let i = 0; i < 100 && turns.length < 4; i++) await delay(5)
  assert.equal(turns[3]?.sessionId, turn.sessionId)
  assert.ok(turns[3].prompt.endsWith("<@U42>"))
  assert.ok(turns[3].slackToken)
  for (let i = 0; i < 100 && !(await store.getRun(turns[3].runId))?.finishedAt; i++) await delay(5)
  await workspace.recover()
  const before = notices.length
  await sessions.wakes.tick(new Date(Date.now() + 90_000))
  for (let i = 0; i < 100 && turns.length < 5; i++) await delay(5)
  const scheduled = turns[4]
  assert.equal(scheduled.sessionId, thread.id)
  assert.ok(scheduled.prompt.includes("Check again in this thread."))
  assert.ok(scheduled.prompt.includes("shared thread"))
  assert.equal(scheduled.slackToken, undefined)
  for (let i = 0; i < 100 && !(await store.getRun(scheduled.runId))?.finishedAt; i++) await delay(5)
  await workspace.recover()
  await workspace.recover()
  assert.deepEqual(notices.slice(before), ["Done."])
})

test("a managed bot shares files and channel posts through its own app, and stops rather than posting as Moyai", async t => {
  const { app, store, workspace, sessions, turns, controls, files, sends, rpc } = await fixture(t, undefined, "channel", undefined, true)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0456", name: "Docs Bot", ownerId: owner.id, harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  await store.createUser({
    id: owner.id, email: "owner@example.com", name: "Owner", role: "member", teamId: owner.teamId,
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  await workspace.handleEvent({ type: "event_callback", team_id: "T1", api_app_id: "A42", event: {
    type: "app_mention", channel_type: "channel", user: "U2", channel: "C1", ts: "1700.123", text: "<@U42> Post the result here",
  } }, (await workspace.current())!, bot.id)
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  const { slackToken } = turns[0]
  assert.ok(slackToken)
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    await new Request(url, init).text()
    return new Response("ok")
  })
  let requestId = 0
  const upload = (target: object) => {
    const metadata = Buffer.from(JSON.stringify({ requestId: `file-${++requestId}`, filename: "plot.png", text: "Shipped", ...target }))
    const payload = Buffer.concat([metadata, Buffer.from("plot")])
    return app.inject({
      method: "POST", url: "/api/internal/slack/upload", payload,
      headers: {
        authorization: "Bearer " + slackToken, "content-type": "application/vnd.moyai.slack-file",
        "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
      },
    })
  }
  const post = async (id: number) =>
    (await rpc(id, "send_message", { channel: "C1", text: "Shipped" }, slackToken)).json().result as { isError?: boolean; content: { text: string }[] }
  const onlyBot = () => controls.writers.length > 0 && controls.writers.every(({ token }) => token === "example-managed")
  controls.writers.length = 0

  assert.equal((await post(1)).isError, undefined)
  assert.equal(sends.at(-1)?.username, bot.name)
  assert.ok(sends.at(-1)?.icon_url)
  assert.equal((await upload({})).statusCode, 200)
  assert.equal(files.posts.at(-1)?.thread_ts, "1700.123")
  files.uploadThread = ""
  assert.equal((await upload({ topLevel: true })).statusCode, 200)
  assert.equal(files.posts.at(-1)?.thread_ts, undefined)
  assert.ok(onlyBot())
  assert.deepEqual([...new Set(controls.writers.map(({ method }) => method))].sort(), [
    "chat.postMessage", "files.completeUploadExternal", "files.getUploadURLExternal", "files.info",
  ])

  const published = () => [files.posts.length, sends.length]
  const before = published()
  controls.botMissingScope = true
  const outdated = await upload({ topLevel: true })
  assert.equal(outdated.statusCode, 403)
  assert.deepEqual(outdated.json(), { reason: "bot_update_required" })
  controls.botMissingScope = false
  controls.botAbsent.add("C1")
  assert.deepEqual((await upload({ topLevel: true })).json(), { reason: "bot_not_in_channel" })
  assert.deepEqual((await upload({})).json(), { reason: "bot_not_in_channel" })
  const refused = await post(2)
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /isn’t in that Slack channel/)
  assert.deepEqual(published(), before)
  assert.ok(onlyBot())
  // Adding the bot makes the same request safe to retry.
  controls.botAbsent.clear()
  assert.equal((await post(2)).isError, undefined)

  // A bot predating file sharing is repaired from the owner's stored
  // authorization instead of waiting for a manual update in Slack.
  const { installation } = (await workspace.current())!
  const key = `slack:managed:${installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  const { filesEnabled, ...older } = (await workspace.managed.get(installation, bot.id))!
  assert.equal(filesEnabled, true)
  await store.updateGatewayGrant(key, async () => box.seal(key, older))
  const updates = controls.manifestUpdates.length
  // Text posts never need the file scopes and must not trigger a repair.
  assert.equal((await post(3)).isError, undefined)
  assert.equal(controls.manifestUpdates.length, updates)
  assert.equal((await upload({ topLevel: true })).statusCode, 200)
  assert.ok(controls.manifestUpdates.length > updates, "the repair must update the app manifest")
  assert.deepEqual((controls.manifestUpdates.at(-1) as { oauth_config: { scopes: { bot: string[] } } }).oauth_config.scopes.bot
    .filter(scope => scope.startsWith("files:")), ["files:read", "files:write"])
  assert.equal((await workspace.managed.get(installation, bot.id))!.filesEnabled, true)

  // A bot that already shares files but predates the directory scopes needs no
  // repair: the upload never waits on, or fails with, that separate update.
  const { directoryEnabled, ...predating } = (await workspace.managed.get(installation, bot.id))!
  assert.equal(directoryEnabled, true)
  await store.updateGatewayGrant(key, async () => box.seal(key, predating))
  controls.managedApproval = true
  const repaired = controls.manifestUpdates.length
  assert.equal(await workspace.managed.repairFiles(installation, bot.id), true)
  assert.equal((await upload({ topLevel: true })).statusCode, 200)
  assert.equal(controls.manifestUpdates.length, repaired)
  assert.equal((await workspace.managed.get(installation, bot.id))!.directoryEnabled, undefined)
})

test("a managed bot's thread never depends on the workspace app's sleep state or membership", async t => {
  const { app, store, workspace, sessions, turns, controls, sends, rpc } = await fixture(t, undefined, "channel", undefined, true)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0789", name: "Docs Bot", ownerId: owner.id, harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  await store.createUser({
    id: owner.id, email: "owner@example.com", name: "Owner", role: "member", teamId: owner.teamId,
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  await workspace.handleEvent({ type: "event_callback", team_id: "T1", api_app_id: "A42", event: {
    type: "app_mention", channel_type: "channel", user: "U2", channel: "C1", ts: "1700.123", text: "<@U42> Share the plot here",
  } }, (await workspace.current())!, bot.id)
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  const { slackToken, sessionId, runId } = turns[0]
  assert.ok(slackToken)
  // Muting @Moyai in the same Slack thread mutes the workspace app's session
  // there, never the bot's own posts, which deliver as the bot's app.
  t.mock.method(workspace.steering, "asleep", async () => true)
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    await new Request(url, init).text()
    return new Response("ok")
  })
  const metadata = Buffer.from(JSON.stringify({ requestId: "file-1", filename: "plot.png", text: "Shipped" }))
  const payload = Buffer.concat([metadata, Buffer.from("plot")])
  const upload = await app.inject({
    method: "POST", url: "/api/internal/slack/upload", payload,
    headers: {
      authorization: "Bearer " + slackToken, "content-type": "application/vnd.moyai.slack-file",
      "content-length": String(payload.length), "x-moyai-upload-length": String(metadata.length),
    },
  })
  assert.equal(upload.statusCode, 200)
  const post = async (id: number) =>
    (await rpc(id, "send_update", { text: "Plot shared, writing the summary" }, slackToken)).json().result as { isError?: boolean; content: { text: string }[] }
  const first = await post(1)
  assert.equal(first.isError, undefined, first.content[0].text)
  assert.equal(sends.at(-1)?.username, bot.name)
  // A credential handoff notice reaches the bot's thread through the bot's own
  // app: membership is checked with its token and the ephemeral carries its name.
  const session = (await store.getSession(sessionId))!
  const run = (await store.getRun(runId))!
  controls.memberReads.length = 0
  await workspace.notifyCredentialHandoff(session, run, "Approve pr abc in a fresh message.")
  assert.deepEqual([...new Set(controls.memberReads)], ["example-managed"])
  assert.deepEqual(controls.ephemeralReplies.at(-1), {
    target: { channel: "C1", threadTs: "1700.123", senderId: "U2" }, text: "Approve pr abc in a fresh message.",
  })
  assert.equal(controls.ephemeralAuthors.at(-1)?.username, bot.name)
  // The bypass follows the app that posts, not the bot grant: once the bot's
  // own app is gone the same post would leave as Moyai, so the sleep holds.
  const { installation } = (await workspace.current())!
  await store.updateGatewayGrant(`slack:managed:${installation}:${bot.id}`, async () => null)
  const posted = sends.length
  const paused = await post(2)
  assert.equal(paused.isError, true, paused.content[0].text)
  assert.match(paused.content[0].text, /paused/)
  assert.equal(sends.length, posted)
})

test("ordinary sessions still post as Moyai", async t => {
  const { start, call, controls, sends } = await fixture(t)
  await start()
  assert.equal((await call(1, "send_message", { channel: "C1", text: "Shipped" })).isError, undefined)
  assert.equal(sends[0].username, undefined)
  assert.ok(controls.writers.every(({ token }) => token === "example-bot"))
})

test("a managed bot's thread stays readable when the workspace app is not in its channel", async t => {
  const { app, store, workspace, sessions, turns, controls, rpc } = await fixture(t, undefined, "channel", undefined, true)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0789", name: "Docs Bot", ownerId: owner.id, harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  await store.createUser({
    id: owner.id, email: "owner@example.com", name: "Owner", role: "member", teamId: owner.teamId,
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  // The bot's app received the mention in a channel the workspace app was never invited to.
  controls.workspaceAbsent.add("C1")
  await workspace.handleEvent({ type: "event_callback", team_id: "T1", api_app_id: "A42", event: {
    type: "app_mention", channel_type: "channel", user: "U2", channel: "C1", ts: "1700.123", text: "<@U42> Summarize this thread",
  } }, (await workspace.current())!, bot.id)
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  const { slackToken } = turns[0]
  assert.ok(slackToken)
  const call = async (id: number, name: string, args: object) =>
    (await rpc(id, name, args, slackToken)).json().result as { isError?: boolean; content: { text: string }[] }
  const thread = await call(1, "read_thread", {})
  assert.equal(thread.isError, undefined, thread.content[0].text)
  assert.match(thread.content[0].text, /Thread context/)
  const history = await call(2, "read_channel_history", {})
  assert.equal(history.isError, undefined, history.content[0].text)
  const found = await call(3, "search_messages", { query: "evidence" })
  assert.equal(found.isError, undefined, found.content[0].text)
  assert.match(found.content[0].text, /Search evidence/)
  // Every history read went out through the bot's own app.
  assert.ok(controls.readers.length >= 3)
  assert.ok(controls.readers.every(token => token === "example-managed"))

  // Profile lookups stay on the workspace app, which has the scope for them.
  controls.profile = { image_512: "https://avatars.slack-edge.com/example.png" }
  t.mock.method(globalThis, "fetch", async () => new Response(Buffer.from("89504e470d0a1a0a", "hex")))
  const avatar = await app.inject({
    method: "POST", url: "/api/internal/slack/avatar", headers: { authorization: "Bearer " + slackToken }, payload: { user: "U3" },
  })
  assert.equal(avatar.statusCode, 200, avatar.body)

  controls.channels.set("C1", { is_private: true })
  assert.equal((await call(4, "read_thread", {})).isError, undefined)

  // The bot's app does not widen access: the requester must still be a member.
  controls.member = false
  assert.match((await call(5, "read_thread", {})).content[0].text, /slack\.requester_not_in_channel/)
  controls.member = true

  // With the workspace app present, reads stay on it whatever the bot's app can do.
  controls.workspaceAbsent.clear()
  controls.readers.length = 0
  assert.equal((await call(7, "read_thread", {})).isError, undefined)
  assert.deepEqual([...new Set(controls.readers)], ["example-bot"])

  // With neither app in the channel, the answer says what fixes it. Checked last: it ends reads there for the run.
  controls.workspaceAbsent.add("C1")
  controls.botAbsent.add("C1")
  const absent = JSON.parse((await call(8, "read_thread", {})).content[0].text)
  assert.equal(absent.reason, "bot_not_in_channel")
  assert.match(absent.message, /Ask its owner to add it/)
})

test("one approval installs the bot, then upgrades, renames and channel joins reuse it", async t => {
  const { store, workspace, sessions, controls } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-af01", name: "Docs", ownerId: owner.id, harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const managed = workspace.managed
  const auth = await managed.start(owner, bot.id, chat.id, "install")
  assert.ok("url" in auth)
  const params = new URL(auth.url).searchParams
  assert.equal(params.get("redirect_uri"), "https://moyai.example/api/integrations/slack/bots/callback")
  assert.equal(params.get("team"), "T1")
  assert.equal(params.get("user_scope"), "app_configurations:write,managed_apps:install,app_configurations:read")
  assert.ok(!params.get("scope"))
  await managed.complete(owner, "example", params.get("state")!, auth.cookie)
  const installedStatus = await managed.status(owner, bot.id)
  assert.equal(installedStatus.authorized, true)
  assert.equal(installedStatus.name, "Docs", "one approval authorizes and installs")
  assert.equal(controls.manifests.length, 1)
  const key = `slack:managed:${(await workspace.current())!.installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    appId: "A42", botToken: "legacy", signingSecret: "existing", botUserId: "U42", name: bot.name,
    manifestUrl: `https://moyai.example/hooks/slack/events?bot=${bot.id}`,
  }))
  assert.equal((await managed.status(owner, bot.id)).needsUpdate, true)
  await managed.start(owner, bot.id, chat.id, "install")
  assert.deepEqual(controls.updatedApps, ["A42"])
  assert.equal((await managed.status(owner, bot.id)).needsUpdate, false)
  // Bots that already handle DMs but predate file sharing are asked to update once.
  const { installation } = (await workspace.current())!
  const { filesEnabled, ...older } = (await managed.get(installation, bot.id))!
  assert.equal(filesEnabled, true)
  assert.equal(older.messagesEnabled, true)
  await store.updateGatewayGrant(key, async () => box.seal(key, older))
  assert.equal((await managed.status(owner, bot.id)).needsUpdate, true)
  assert.equal(controls.updatedApps.length, 1, "opening settings must not add permissions by itself")
  await managed.start(owner, bot.id, chat.id, "install")
  assert.deepEqual((controls.manifestUpdates.at(-1) as { oauth_config: { scopes: { bot: string[] } } }).oauth_config.scopes.bot
    .filter(scope => scope.startsWith("files:")), ["files:read", "files:write"])
  assert.equal((await managed.status(owner, bot.id)).needsUpdate, false)
  assert.deepEqual(await managed.choices(owner, bot.id, "channels"), [
    { id: "C1", name: "dev", joined: true }, { id: "C3", name: "docs", joined: false },
  ])
  assert.deepEqual((await managed.choices(owner, bot.id, "members")).map(user => user.id), ["U1", "U9"])
  const access = { ...(await managed.status(owner, bot.id)).access!, members: ["U3"], allowedChannels: ["C3", "C4", "C5"] }
  await assert.rejects(managed.saveAccess({ ...owner, id: "other" }, bot.id, access), /unavailable/)
  await managed.saveAccess(owner, bot.id, access)
  await assert.rejects(managed.saveAccess(owner, bot.id, access), /changed/)
  controls.channels.set("C5", { is_ext_shared: true })
  await assert.rejects(managed.join(owner, bot.id, "C4"), /public channel/)
  await assert.rejects(managed.join(owner, bot.id, "C5"), /public channel/)
  // A channel picker opened before a rename can submit while the install claim is live.
  controls.beforeExport = () => managed.join(owner, bot.id, "C3")
  controls.managedApproval = true
  await managed.start(owner, bot.id, chat.id, "install", "Docs Helper")
  controls.beforeExport = undefined
  assert.deepEqual(controls.joined, ["C3"])
  const status = await managed.status(owner, bot.id)
  assert.equal(status.name, "Docs Helper")
  assert.equal(status.hasJoined, true)
  assert.deepEqual(status.access?.allowedChannels, access.allowedChannels)
  // A rename can also repair a changed event URL. Slack only reports the change once.
  controls.permissionsUpdated = true
  await assert.rejects(managed.start(owner, bot.id, chat.id, "install", "Help Desk"), /admin approval/)
  assert.equal((await managed.status(owner, bot.id)).needsUpdate, true)
  const revoked = await managed.saveAccess(owner, bot.id, { ...status.access!, audience: "owner", members: [] })
  await assert.rejects(managed.saveAccess(owner, bot.id, status.access!), /changed/)
  controls.permissionsUpdated = false
  controls.managedApproval = false
  await managed.start(owner, bot.id, chat.id, "install")
  const updated = await managed.status(owner, bot.id)
  assert.equal(updated.needsUpdate, false)
  assert.equal(updated.name, "Help Desk")
  assert.deepEqual(updated.access, revoked)
  assert.equal(controls.manifests.length, 1)
})

test("an older approval still counts, and is only renewed when a change needs it", async t => {
  const { store, workspace, sessions, controls } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-af03", name: "Docs", ownerId: owner.id, createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const { managed } = workspace
  const approve = async (started: Awaited<ReturnType<typeof managed.start>>) => {
    assert.ok("url" in started && started.cookie)
    await managed.complete(owner, "example", new URL(started.url).searchParams.get("state")!, started.cookie)
  }
  await approve(await managed.start(owner, bot.id, chat.id, "install"))
  const key = `slack:manager:${(await workspace.current())!.installation}:${owner.id}`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async raw => box.seal(key, { ...box.open<object>(key, raw), manifestRead: false }))
  const status = await managed.status(owner, bot.id)
  assert.equal(status.authorized, true, "installing must not undo the approval")
  assert.equal(status.needsUpdate, false)
  // Renaming needs the newer permission, so it asks once and finishes the rename itself.
  const updates = controls.manifestUpdates.length
  await approve(await managed.start(owner, bot.id, chat.id, "install", "Docs Helper"))
  assert.equal((await managed.status(owner, bot.id)).name, "Docs Helper")
  assert.equal(controls.manifestUpdates.length, updates + 1)
  // Archiving stops the bot, not its owner's say over who it is shared with.
  await botStore(store).upsertBot({ ...bot, enabled: false })
  const archived = await managed.status(owner, bot.id)
  assert.deepEqual((await managed.saveAccess(owner, bot.id, { ...archived.access!, members: [] })).members, [])
  await assert.rejects(managed.choices(owner, bot.id, "channels"), /unavailable/)
  await assert.rejects(managed.status({ ...owner, id: "other" }, bot.id), /unavailable/)
})

test("a bot's access setting decides who can use it in Slack", async t => {
  const { store, workspace, controls } = await fixture(t)
  const now = new Date().toISOString()
  const settings = (await workspace.current())!
  await store.createUser({
    id: "teammate", email: "sam@example.test", name: "Sam", role: "member", teamId: "team", passwordHash: "example", disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const bot = BotSchema.parse({ id: "bot-aaa1", name: "Docs", ownerId: actor.userId, createdAt: now, updatedAt: now })
  const admit = (change: object, access?: object) => workspace.managed.admit(settings,
    { appId: "A42", signingSecret: "x", name: "Docs", ...(access && { access: { revision: null, audience: "shared", members: [], allowedChannels: [], ...access } }) } as never,
    { ...bot, ...change }, { userId: "teammate", teamId: "team" }, "U3")
  controls.teammate = true
  assert.equal(await admit({}), false, "only the owner by default")
  assert.equal(await admit({ visibility: "organization" }), true, "everyone means everyone")
  assert.equal(await admit({ visibility: "private", chatGuests: [{ userId: "teammate", email: "sam@example.test" }] }), true)
  assert.equal(await admit({ visibility: "private", chatGuests: [{ userId: "someone", email: "else@example.test" }] }), false)
  assert.equal(await admit({}, { members: ["U3"] }), true, "people added in Slack before keep access")
  assert.equal(await admit({ visibility: "organization" }, { audience: "owner" }), false, "a Slack-only limit still holds")
  assert.equal(await admit({ visibility: "organization", enabled: false }), false)
  controls.user = { team_id: "T2" }
  assert.equal(await admit({ visibility: "organization" }), false, "guests from other workspaces stay out")
  controls.user = {}
  // An app with users:read checks its own audience; a refused scope falls back to the workspace app.
  const own = (access?: object) => workspace.managed.admit(settings,
    { appId: "A42", signingSecret: "x", name: "Docs", botToken: "example-managed", directoryEnabled: true,
      ...(access && { access: { revision: null, audience: "shared", members: [], allowedChannels: [], ...access } }) } as never,
    { ...bot, visibility: "organization" }, { userId: "teammate", teamId: "team" }, "U3")
  controls.directoryReaders.length = 0
  assert.equal(await own(), true)
  assert.deepEqual(controls.directoryReaders, ["example-managed"])
  controls.managedDirectoryMissingScope = true
  controls.directoryReaders.length = 0
  assert.equal(await own(), true, "a refused directory scope still admits through the workspace app")
  assert.deepEqual(controls.directoryReaders, ["example-managed", "example-bot"])
})

test("managed app retries a lost manifest response and preserves revocations across live and expired claims", async t => {
  const { store, workspace, sessions, controls } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-af02", name: "Docs", ownerId: owner.id, createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const { managed } = workspace
  const auth = await managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth && auth.cookie)
  await managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  const settings = (await workspace.current())!
  const key = `slack:managed:${settings.installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  const expire = async () => {
    const app = await managed.get(settings.installation, bot.id)
    await store.updateGatewayGrant(key, async () => box.seal(key, { app, claim: "stale", expires: 0 }))
  }
  const initial = (await managed.status(owner, bot.id)).access!
  await expire()
  const shared = await managed.saveAccess(owner, bot.id, { ...initial, members: ["U3"] })
  await expire()
  await managed.start(owner, bot.id, chat.id, "install", bot.name)
  assert.ok(!("claim" in box.open<object>(key, await store.getGatewayGrant(key))!))
  controls.loseUpdateResponse = true
  await assert.rejects(managed.start(owner, bot.id, chat.id, "install", "New name"), /Couldn’t install/)
  assert.equal((await managed.status(owner, bot.id, true)).needsUpdate, true)
  controls.loseUpdateResponse = false
  let installs = 0
  controls.beforeInstall = async () => {
    installs++
    await managed.saveAccess(owner, bot.id, { ...shared, members: [] })
  }
  await managed.start(owner, bot.id, chat.id, "install", "New name")
  assert.equal(installs, 1)
  const status = await managed.status(owner, bot.id)
  assert.equal(status.needsUpdate, false)
  assert.deepEqual(status.access?.members, [])
  assert.equal((await managed.delivery(settings.installation, bot.id))?.author?.username, "New name")
})

test("managed DMs and thread follow-ups belong to the shared sender and honor revocation", async t => {
  const { store, workspace, sessions, turns, complete, controls, notices } = await fixture(t)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-aaa1", name: "Docs", ownerId: owner.id, harnessId: "codex",
    systemPrompt: "Explain the docs.", createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const managed = workspace.managed
  const auth = await managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  const settings = (await workspace.current())!
  const event = { type: "message", channel_type: "im", user: "U3", channel: "D3", ts: "1800.101", text: "link" }
  await workspace.handleEvent({ type: "event_callback", team_id: "T1", event })
  await workspace.messages.link(settings.installation, notices.pop()!.split("`")[1], { id: "teammate", teamId: "team" }, false)
  controls.teammate = true
  controls.stream = [{ type: "message", text: "Answer." }, { type: "complete", text: "Answer." }]
  async function send(changes: Partial<typeof event> & { thread_ts?: string; subtype?: string; files?: { id: string }[] }) {
    await workspace.handleEvent({
      type: "event_callback", team_id: "T1", api_app_id: "A42", event: { ...event, text: "Check docs", ...changes },
    }, settings, bot.id)
  }
  await send({ ts: "1800.102" })
  for (let i = 0; i < 100 && !notices.length; i++) await delay(5)
  assert.match(notices.pop()!, /give you access/)
  assert.equal(turns.length, 0)
  const current = (await managed.status(owner, bot.id)).access!
  const shared = await managed.saveAccess(owner, bot.id, { ...current, members: ["U3"] })
  await send({ ts: "1800.103" })
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  assert.equal(turns.length, 1)
  const dm = (await store.getSession(turns[0].sessionId))!
  assert.equal(dm.userId, "teammate")
  assert.equal(dm.botId, bot.id)
  assert.notEqual(dm.id, chat.id)
  assert.ok(turns[0].prompt.includes("direct message"))
  assert.ok(turns[0].prompt.includes(bot.systemPrompt))
  assert.equal(turns[0].slackToken, undefined)
  const revoked = await managed.saveAccess(owner, bot.id, { ...shared, audience: "owner" })
  await complete()
  await workspace.recover()
  assert.deepEqual(notices, [])
  await managed.saveAccess(owner, bot.id, { ...revoked, audience: "shared" })
  await send({ ts: "1800.104", thread_ts: "1800.103" })
  for (let i = 0; i < 100 && !notices.length; i++) await delay(5)
  assert.deepEqual(notices, ["Answer."])
  assert.equal(turns[1].sessionId, dm.id)
  const room = { channel: "C1", channel_type: "channel", thread_ts: "1800.200" }
  await send({ ...room, ts: "1800.201" })
  await send({ ...room, type: "app_mention", ts: "1800.202", text: "<@U42> Help" })
  for (let i = 0; i < 100 && notices.length < 2; i++) await delay(5)
  await send({ ...room, ts: "1800.203", user: "U2" })
  await send({ ...room, ts: "1800.204" })
  for (let i = 0; i < 100 && notices.length < 3; i++) await delay(5)
  assert.equal(turns.length, 4)
  assert.notEqual(turns[2].sessionId, dm.id)
  assert.equal(turns[2].sessionId, turns[3].sessionId)
  assert.deepEqual(notices, ["Answer.", "Answer.", "Answer."])
  await send({ ts: "1800.205", subtype: "message_changed" })
  await send({ ...room, ts: "1800.206", subtype: "message_deleted" })
  await send({ ts: "1800.207", thread_ts: "1800.103", subtype: "file_share", text: "Check the attachment", files: [{ id: "F1" }] })
  for (let i = 0; i < 100 && notices.length < 4; i++) await delay(5)
  await send({ ...room, ts: "1800.208", subtype: "thread_broadcast", text: "Broadcast follow-up" })
  for (let i = 0; i < 100 && notices.length < 5; i++) await delay(5)
  assert.equal(turns.length, 6)
  assert.equal(turns[4].sessionId, dm.id)
  assert.match(turns[4].prompt, /Check the attachment/)
  assert.equal(turns[5].sessionId, turns[2].sessionId)
  assert.match(turns[5].prompt, /Broadcast follow-up/)
  // Match workspace Slack routing: DM threads are distinct from the main DM.
  await send({ ts: "1800.209", thread_ts: "1800.104" })
  for (let i = 0; i < 100 && notices.length < 6; i++) await delay(5)
  await send({ ts: "1800.210", thread_ts: "1800.104" })
  for (let i = 0; i < 100 && notices.length < 7; i++) await delay(5)
  assert.notEqual(turns[6].sessionId, dm.id)
  assert.equal(turns[7].sessionId, turns[6].sessionId)
})

test("an automation's task turn posts to Slack as its creator, only where the creator belongs", async t => {
  const { store, sessions, turns, rpc, sends, workspace, notices } = await fixture(t)
  // Automation sessions take the deployment's team, so link the creator there.
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const now = new Date().toISOString()
  const automation = AutomationSchema.parse({
    id: "auto-slack", name: "Nightly", ownerId: actor.userId, triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "Post the summary in dev", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  const [turn] = turns
  assert.equal((await store.getRun(turn.runId))?.initiatorSource, "automation")
  assert.ok(turn.slackToken)
  assert.match(turn.prompt, /private Moyai chat/)
  const refused = async (id: number, channel: string) => {
    const response = await rpc(id, "send_message", { channel, text: "summary" }, turn.slackToken)
    return response.statusCode !== 200 || response.json().result.isError === true
  }
  assert.equal(await refused(1, "C1"), false)
  assert.deepEqual(sends.map(send => [send.channel, send.thread_ts]), [["C1", undefined]])
  // Not a channel the creator shares with the bot, and not a direct message.
  assert.equal(await refused(2, "C2"), true)
  assert.equal(await refused(3, "D1"), true)
  // Every call rechecks the stored creator.
  await store.updateUser(actor.userId, { disabled: true })
  assert.equal(await refused(4, "C1"), true)
  assert.equal(sends.length, 1)
})

test("a child turn delegated from the automation task turn posts to Slack as the creator", async t => {
  const { store, sessions, turns, rpc, sends, workspace, notices } = await fixture(t)
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const now = new Date().toISOString()
  const automation = AutomationSchema.parse({
    id: "auto-slack", name: "Nightly", ownerId: actor.userId, triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "Drive the tickets", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  const parentRun = (await store.getRun(turns[0].runId))!
  // The worker's turn carries the grant delegated by the admitted automation
  // task turn, the way orchestration's create_session records it.
  const child = await sessions.createSession({ userId: actor.userId, teamId, parentSessionId: parentRun.sessionId, title: "Worker" })
  await sessions.startWebTurn({
    sessionId: child.id, prompt: "Post the summary", operationKey: "orch-create-worker",
    userId: actor.userId, teamId, interactive: false, background: true,
    initiator: { source: "web", userId: actor.userId },
    taskOrigin: { parentRunId: parentRun.id, delegateMcp: true, agentStarted: true, automationId: automation.id },
  })
  for (let i = 0; i < 200 && turns.length < 2; i++) await delay(5)
  const turn = turns[1]
  assert.equal((await store.getRun(turn.runId))?.initiatorSource, "web")
  assert.ok(turn.slackToken)
  const refused = async (id: number, channel: string) => {
    const response = await rpc(id, "send_message", { channel, text: "summary" }, turn.slackToken)
    return response.statusCode !== 200 || response.json().result.isError === true
  }
  assert.equal(await refused(1, "C1"), false)
  assert.deepEqual(sends.map(send => [send.channel, send.thread_ts]), [["C1", undefined]])
  // Not a channel the creator shares with the bot.
  assert.equal(await refused(2, "C2"), true)
  // Every call rechecks the automation behind the delegated grant.
  await store.deleteAutomation(automation.id)
  assert.equal(await refused(3, "C1"), true)
  assert.equal(sends.length, 1)
})

test("a bot automation's task turn posts through the bot's own Slack app, only where the bot is", async t => {
  const { store, sessions, turns, rpc, sends, workspace, notices, controls, complete, call } = await fixture(t)
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-aaa1", name: "Docs", ownerId: actor.userId, createdAt: now, updatedAt: now,
  }))
  // Install the bot's own managed Slack app. Nobody picks channels for it: being in one is enough.
  const owner = { id: actor.userId, teamId: actor.teamId }
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  controls.botAbsent.add("C6")
  // Automation sessions take the deployment's team, so link the creator there.
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const automation = AutomationSchema.parse({
    id: "auto-bot-slack", name: "Nightly", ownerId: actor.userId, botId: bot.id, triggerType: "cron",
    cronExpression: "0 9 * * *", prompt: "Post the summary in dev", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, bot, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  const [turn] = turns
  assert.equal((await store.getRun(turn.runId))?.initiatorSource, "automation")
  assert.ok(turn.slackToken)
  assert.match(turn.prompt, /own Slack app/)
  const refused = async (id: number, channel: string) => {
    const response = await rpc(id, "send_message", { channel, text: "summary" }, turn.slackToken)
    return response.statusCode !== 200 || response.json().result.isError === true
  }
  assert.equal(await refused(1, "C1"), false)
  // The post went out through the bot's app, authored as the bot, never the workspace app.
  assert.deepEqual(controls.writers.filter(write => write.method === "chat.postMessage").map(write => write.token), ["example-managed"])
  assert.equal(sends[0].username, "Docs")
  // Channel listings show only channels the bot, the workspace app and the owner all share.
  const listed = await call(2, "list_channels", {})
  assert.equal(listed.isError, undefined)
  assert.deepEqual(JSON.parse(listed.content[0].text).channels, [{ id: "C1", name: "dev" }])
  // A channel the creator could reach, but one the bot isn't in. Never a DM.
  assert.equal(await refused(3, "C6"), true)
  assert.equal(await refused(4, "D1"), true)
  // The bot's app must be in the channel; the workspace app cannot stand in.
  controls.botAbsent.add("C1")
  const read = await call(9, "search_messages", { channel: "C1", query: "evidence" })
  assert.notEqual(read.isError, true)
  assert.equal(JSON.parse(read.content[0].text).reason, "bot_not_in_channel")
  const failure = async (id: number) => (await rpc(id, "send_message", { channel: "C1", text: "summary" }, turn.slackToken))
    .json().result.content[0].text as string
  assert.match(await failure(5), /^Moyai tool error: slack\.not_in_channel\nThis bot’s Slack app/)
  controls.botAbsent.delete("C1")
  controls.botRateLimited = true
  assert.match(await failure(6), /^Moyai tool error: slack\.rate_limited\n/)
  controls.botRateLimited = false
  // Every call rechecks the automation behind the grant.
  await store.deleteAutomation(automation.id)
  assert.equal(await refused(8, "C1"), true)
  await store.upsertAutomation(automation)
  assert.equal(sends.length, 1)
  // A scheduled wake in the automation session is not the admitted task turn.
  const session = (await store.getSession(turn.sessionId))!
  await sessions.wakes.schedule(session, (await store.getRun(turn.runId))!, "Check later", { delaySeconds: 30 })
  await complete()
  await sessions.wakes.tick(new Date(Date.now() + 60_000))
  for (let i = 0; i < 200 && turns.length < 2; i++) await delay(5)
  assert.equal(turns[1].sessionId, turn.sessionId)
  assert.equal(turns[1].slackToken, undefined)
})

test("inviting a bot's own Slack app to a channel grants reads there without the workspace app", async t => {
  const { store, sessions, turns, workspace, notices, controls, call } = await fixture(t)
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-aaa1", name: "Docs", ownerId: actor.userId, createdAt: now, updatedAt: now,
  }))
  const owner = { id: actor.userId, teamId: actor.teamId }
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  // Someone invited the bot's app to #alerts. The workspace app is not a member.
  controls.channels.set("C7", { id: "C7", name: "alerts" })
  controls.workspaceAbsent.add("C7")
  // The bot's app still lists a channel Slack no longer shows it.
  controls.channels.set("C8", { id: "C8", name: "stale" })
  controls.workspaceAbsent.add("C8")
  controls.botUnseen.add("C8")
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const automation = AutomationSchema.parse({
    id: "auto-bot-slack", name: "Nightly", ownerId: actor.userId, botId: bot.id, triggerType: "cron",
    cronExpression: "0 9 * * *", prompt: "Summarize alerts", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, bot, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  assert.ok(turns[0].slackToken)
  // The bot-only channel is listed alongside the shared one.
  const listed = await call(1, "list_channels", {})
  assert.equal(listed.isError, undefined)
  assert.deepEqual(JSON.parse(listed.content[0].text).channels, [{ id: "C1", name: "dev" }, { id: "C7", name: "alerts" }])
  // A name filter skips the other channels before any lookup.
  controls.infos.length = 0
  const named = await call(4, "list_channels", { query: "aler" })
  assert.deepEqual(JSON.parse(named.content[0].text).channels, [{ id: "C7", name: "alerts" }])
  assert.deepEqual(new Set(controls.infos), new Set(["C7"]))
  // Reads in that channel go through the bot's own app.
  const found = await call(2, "search_messages", { query: "evidence", channel: "C7" })
  assert.equal(found.isError, undefined)
  assert.equal(JSON.parse(found.content[0].text).matches.length, 1)
  assert.deepEqual(controls.readers, ["example-managed"])
  // Removing the bot's app from the channel ends the access.
  controls.botAbsent.add("C7")
  const gone = await call(3, "search_messages", { query: "evidence", channel: "C7" })
  assert.equal(JSON.parse(gone.content[0].text).reason, "bot_not_in_channel")
})

test("the web chat reads a bot session's thread and attachments through the bot's own app", async t => {
  const attachment = { id: "F1", name: "plot.png", url_private: "https://files.slack.com/files-pri/example/plot.png" }
  const { app, store, sessions, workspace, turns, controls } = await fixture(t, attachment)
  const owner = { id: actor.userId, teamId: actor.teamId }
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-0456", name: "Docs Bot", ownerId: owner.id, harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  // Only the bot's own app is a member of the channel, not the workspace app.
  controls.workspaceAbsent.add("C1")
  await workspace.handleEvent({ type: "event_callback", team_id: "T1", api_app_id: "A42", event: {
    type: "app_mention", channel_type: "channel", user: "U2", channel: "C1", ts: "1700.123", text: "<@U42> Summarize this thread",
  } }, (await workspace.current())!, bot.id)
  for (let i = 0; i < 100 && !turns.length; i++) await delay(5)
  assert.equal(turns.length, 1)
  const sessionId = turns[0].sessionId
  assert.equal((await store.getSession(sessionId))!.botId, bot.id)

  // The web chat discovers the bot session's thread, so it asks for the page below.
  assert.ok((await workspace.sessionIds(owner)).includes(sessionId))
  const page = await workspace.sessionThread(owner, sessionId)
  assert.equal(page.channel, "C1")
  assert.equal(page.threadTs, "1700.123")
  assert.equal(page.channelName, "dev")
  assert.equal(page.botUserId, "U42")
  assert.equal(page.webMessages, undefined)
  assert.deepEqual(page.messages.map(message => message.text), ["Thread context"])
  assert.deepEqual(page.turns, { "1700.123": turns[0].runId })
  // Every thread read went out through the bot's own app.
  assert.deepEqual([...new Set(controls.replyReaders)], ["example-managed"])
  // Names are optional: a workspace token that cannot refresh does not hide the thread the bot's app read.
  const refresh = t.mock.method(workspace as unknown as { activeBotToken(): Promise<string | null> }, "activeBotToken",
    async () => { throw new Error("refresh failed") })
  const unnamed = await workspace.sessionThread(owner, sessionId)
  assert.deepEqual(unnamed.messages.map(message => message.text), ["Thread context"])
  assert.ok(refresh.mock.callCount() > 0)
  refresh.mock.restore()
  // Another account cannot read the bot's thread.
  await assert.rejects(workspace.sessionThread({ id: "other", teamId: actor.teamId }, sessionId), { statusCode: 404 })

  // Attachments in the bot's thread resolve and download through its app too.
  t.mock.method(globalThis, "fetch", async () => new Response("plot"))
  const open = (id = actor.userId) => app.inject({
    url: `/api/integrations/slack/threads/${sessionId}/files/1700.123/F1`,
    headers: { authorization: "Bearer " + signSessionToken(
      { id, teamId: actor.teamId, role: "member", name: "Example", email: "owner@example.com" }, config.sessionSecret) },
  })
  assert.equal((await open("other")).statusCode, 404)
  const response = await open()
  assert.equal(response.statusCode, 200)
  assert.equal(response.rawPayload.toString(), "plot")
  const fileReads = controls.writers.filter(write => write.method === "files.info")
  assert.ok(fileReads.length > 0)
  assert.ok(fileReads.every(write => write.token === "example-managed"))

  // The credential handoff notice reaches the thread through the bot's app as well.
  const session = (await store.getSession(sessionId))!
  const run = (await store.getRun(turns[0].runId))!
  await workspace.notifyCredentialHandoff(session, run, "Approve the credential handoff in Moyai.")
  assert.equal(controls.ephemeralAuthors.at(-1)?.username, bot.name)
  assert.match(controls.ephemeralReplies.at(-1)!.text, /credential handoff/)
})

test("a bot-app turn reads the Slack directory as the bot's own app, falling back before users:read", async t => {
  const { store, sessions, turns, workspace, notices, controls, call } = await fixture(t)
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-aaa1", name: "Docs", ownerId: actor.userId, createdAt: now, updatedAt: now,
  }))
  const owner = { id: actor.userId, teamId: actor.teamId }
  const chat = await sessions.createSession({ ...actor, botId: bot.id, isBotChat: true })
  const auth = await workspace.managed.start(owner, bot.id, chat.id)
  assert.ok("url" in auth)
  await workspace.managed.complete(owner, "example", new URL(auth.url).searchParams.get("state")!, auth.cookie)
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const automation = AutomationSchema.parse({
    id: "auto-bot-slack", name: "Nightly", ownerId: actor.userId, botId: bot.id, triggerType: "cron",
    cronExpression: "0 9 * * *", prompt: "Summarize alerts", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, bot, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  assert.ok(turns[0].slackToken)
  controls.directoryReaders.length = 0
  const found = await call(1, "find_user", { query: "moe" })
  assert.equal(found.isError, undefined)
  assert.deepEqual(JSON.parse(found.content[0].text).members, [{ id: "U1", name: "moe" }])
  assert.deepEqual(controls.directoryReaders, ["example-managed"])
  // An app installed before users:read answers the same read through the workspace app.
  controls.managedDirectoryMissingScope = true
  controls.directoryReaders.length = 0
  const fallback = await call(2, "find_user", { query: "moe" })
  assert.equal(fallback.isError, undefined)
  assert.deepEqual(JSON.parse(fallback.content[0].text).members, [{ id: "U1", name: "moe" }])
  assert.deepEqual(controls.directoryReaders, ["example-managed", "example-bot"])
})

test("a bot automation turn without an authorized Slack app gets no Slack tools", async t => {
  const { store, sessions, turns, workspace, notices } = await fixture(t)
  const teamId = "team-default"
  await store.createUser({
    id: actor.userId, email: "owner@example.test", name: "Owner", role: "member", teamId, passwordHash: null, disabled: false,
    sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  const { installation } = (await workspace.current())!
  await workspace.handleEvent({
    type: "event_callback", team_id: "T1",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U2", ts: "1700.9001", text: "link" },
  })
  await workspace.messages.link(installation, notices.pop()!.split("`")[1], { id: actor.userId, teamId }, false, false)
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-aaa1", name: "Docs", ownerId: actor.userId, createdAt: now, updatedAt: now,
  }))
  const automation = AutomationSchema.parse({
    id: "auto-bot-slack", name: "Nightly", ownerId: actor.userId, botId: bot.id, triggerType: "cron",
    cronExpression: "0 9 * * *", prompt: "Post the summary in dev", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  assert.ok(await sessions.startTask({ automation, bot, userId: actor.userId, prompt: automation.prompt }))
  for (let i = 0; i < 200 && !turns.length; i++) await delay(5)
  const [turn] = turns
  assert.equal((await store.getRun(turn.runId))?.initiatorSource, "automation")
  assert.equal(turn.slackToken, undefined)
})

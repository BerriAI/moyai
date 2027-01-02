import assert from "node:assert/strict"
import { createHmac, randomUUID } from "node:crypto"
import { get, type IncomingMessage } from "node:http"
import { Readable } from "node:stream"
import { test } from "node:test"
import Fastify from "fastify"
import fastifyCookie from "@fastify/cookie"
import { ATTACHMENT_PROMPT, BotSchema, RunSchema, type Session } from "@moyai/shared"
import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError, WebClient, type KnownBlock } from "@slack/web-api"
import { SlackNotices } from "./notices.js"
import { postWebMessage } from "./sync.js"
import { getRequestUser, signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewayLogin, SignInRequired } from "../gateway/login.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerSessionRoutes } from "../routes/sessions.js"
import { registerSlackRoutes } from "../routes/slack.js"
import { platformFailure, SessionBusy, SessionOrchestrator } from "../runtime/lifecycle.js"
import { writeSessionPreference } from "../session-defaults.js"
import { ProfileStore } from "../profiles.js"
import { PostHogFeedback } from "../posthog-feedback.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox, WorkspaceError, type WorkspaceSessions } from "../workspace/messages.js"
import { SlackInbox } from "./inbox.js"
import { slackCommandHelp, type SlackEffortCatalog, type SlackModelCatalog, type SlackWorkspaceSessions } from "./commands.js"
import { deliverSlackReply, formatSlackReply, respondToInteraction, SlackWorkspace, type SlackOAuthToken, type SlackTarget } from "./workspace.js"
import { watchTurn } from "./turn-watch.js"
import { SlackThreadEvents, threadMessage } from "./thread.js"
import { goalStore } from "../plugins/goals/store.js"
import { botStore } from "../plugins/bots/store.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})
const appCreds = { clientId: "client-id-1", clientSecret: "client-secret-value", signingSecret: "signing-secret-value" }
const user = { id: "litellm-member", subject: "litellm-person", teamId: "team" }

function slackEvent(
  text: string,
  channelType: "im" | "channel" | "group" = "im",
  sender = "U2",
  opts?: { ts?: string; threadTs?: string; teamId?: string; type?: string; subtype?: string; botId?: string; parentUserId?: string },
) {
  const ts = opts?.ts ?? `${Date.now()}.${randomUUID().slice(0, 6)}`
  const channel = channelType === "im" ? "D1" : "C1"
  return {
    type: "event_callback",
    team_id: opts?.teamId ?? "T1",
    event_id: `Ev-${randomUUID()}`,
    event: {
      type: opts?.type ?? (channelType === "im" ? "message" : "app_mention"),
      channel_type: channelType,
      channel,
      user: sender,
      text: channelType !== "im" && opts?.type !== "message" ? `<@U1> ${text}` : text,
      ts,
      ...(opts?.threadTs ? { thread_ts: opts.threadTs } : {}),
      ...(opts?.parentUserId ? { parent_user_id: opts.parentUserId } : {}),
      ...(opts?.subtype ? { subtype: opts.subtype } : {}),
      ...(opts?.botId ? { bot_id: opts.botId } : {}),
    },
  }
}

function signSlackBody(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": String(timestamp),
    "x-slack-signature": signature,
  }
}

async function signedEvent(app: ReturnType<typeof Fastify>, event: ReturnType<typeof slackEvent>) {
  const body = JSON.stringify(event)
  const result = await app.inject({ method: "POST", url: "/hooks/slack/events",
    headers: signSlackBody(appCreds.signingSecret, body), payload: body })
  assert.equal(result.statusCode, 200)
  await new Promise(resolve => setImmediate(resolve))
}

async function installOAuth(workspace: SlackWorkspace, adminId = "admin-1") {
  const { url, stateCookie } = await workspace.startOAuth(adminId)
  const state = new URL(url).searchParams.get("state")!
  return workspace.completeOAuth(adminId, "oauth-code", state, stateCookie)
}

const haikuCatalog = async () => [config.defaultModel, "anthropic/claude-haiku-5-5"].map(id => ({ id, provider: "litellm" }))

async function setup(
  oauthToken: SlackOAuthToken = { botToken: "bot-oauth-token" },
  beforeStartTurn?: (prompt: string) => Promise<void>,
  setStatus = async (_token: string, _channel: string, _threadTs: string, _status: string) => {},
  workspaceConfig = config,
  listModels?: SlackModelCatalog,
  listEfforts?: SlackEffortCatalog,
  deliveredTs?: string,
) {
  const store = new MemoryStore()
  const login = new GatewayLogin(config, store)
  const sessions = new SessionOrchestrator(
    config, store, createSandboxProvider(config), createCheckpointStorage(config), new LiteLLMGateway(config, login),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const runsByOp = new Map<string, ReturnType<typeof RunSchema.parse>>()
  const now = new Date().toISOString()
  const turns: SlackWorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      if (beforeStartTurn) await beforeStartTurn(params.prompt)
      if (params.operationKey) {
        const existing = runsByOp.get(`${params.sessionId}:${params.operationKey}`)
        if (existing) return { run: existing, deduplicated: true }
      }
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel,
        initiatorUserId: params.initiator?.userId ?? null, initiatorSource: params.initiator?.source,
        harnessId: "codex", writerEpoch: 1, startedAt: now,
      })
      if (params.operationKey) runsByOp.set(`${params.sessionId}:${params.operationKey}`, run)
      await store.createRun(run)
      await params.onQueued?.(store, run.id, 0)
      if (deliveredTs && params.message) {
        await store.appendEvent(params.sessionId, run.id, "user_message", { source: params.message.source })
      }
      // A fast result can arrive before the caller subscribes. Only return this run's text.
      await store.appendEvent(params.sessionId, "unrelated", "assistant_message", { text: "other" })
      await store.appendEvent(params.sessionId, run.id, "status", { message: "Working" })
      if (params.prompt === "fallback") {
        await store.appendEvent(params.sessionId, run.id, "status", { code: "reply_unavailable", message: "Local diagnostic" })
      }
      if (params.prompt === "interrupt") {
        await store.appendEvent(params.sessionId, run.id, "status", { status: "interrupted" })
      } else if (params.prompt === "invalid-model" || params.prompt === "invalid-request" || params.prompt === "reclaimed") {
        const error = params.prompt === "invalid-model"
          ? 'Internal error: API Error: 400 litellm.BadRequestError: BedrockException - {"message":"The provided model identifier is invalid."}'
          : params.prompt === "reclaimed" ? reclaimed
          // A harness error that starts like a platform message must not reach Slack.
          : "The sandbox restarted. Internal error: API Error: 400 invalid messages: private request detail"
        await store.updateRun(run.id, { status: "failed", error, finishedAt: now })
        await store.appendEvent(params.sessionId, run.id, "error", { status: "failed", message: error })
      } else {
        if (params.prompt === "expire-renewal") {
          await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
            user, revision: params.loginRevision ?? "first", expires: Date.now() + 60_000, renewAt: Date.now() - 1000,
          }))
        }
        if (params.prompt !== "status-progress") {
          await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "answer" })
        }
      }
      return { run, deduplicated: false }
    },
  }
  const signIn = (revision: string) => store.updateGatewayGrant(user.id, async current => {
    const purpose = `grant:${user.id}`
    const previous = login.open<{ revision: string; senderRevision?: string }>(purpose, current)
    return login.seal(purpose, {
      user, revision, senderRevision: previous?.senderRevision ?? previous?.revision,
      expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
    })
  })
  const delivered: Array<{ botToken: string; target: SlackTarget; text: string; blocks?: unknown[] }> = []
  const responses: Array<{ url: string; text: string; replace?: boolean }> = []
  const makeWorkspace = () => new SlackWorkspace(
    store,
    workspaceConfig,
    turns,
    login,
    async botToken => {
      if (botToken === "invalid") throw new WorkspaceError("invalid")
      return { workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }
    },
    async () => oauthToken,
    undefined,
    async (botToken, target, text, _link, blocks) => {
      delivered.push({ botToken, target, text, blocks })
      return deliveredTs
    },
    async (botToken, target, text, _link, blocks) => {
      if (text.includes("Link your Slack profile")) throw new Error("Profile link unavailable")
      delivered.push({ botToken, target, text, blocks })
    },
    setStatus,
    undefined,
    listModels,
    async (url, text, replace) => {
      responses.push({ url, text, replace })
    },
    listEfforts,
  )
  const workspace = makeWorkspace()
  await workspace.saveApp(null, appCreds)
  const status = await installOAuth(workspace)
  const { installation } = (await workspace.current())!
  const send = async (payload: ReturnType<typeof slackEvent>): Promise<string | undefined> => {
    const before = delivered.length
    await workspace.handleEvent(payload)
    return delivered.length > before ? delivered.at(-1)!.text : undefined
  }
  const link = (code: string, allowTools: boolean) => workspace.messages.link(installation, code, user, allowTools)
  return { store, login, sessions, turns, starts, signIn, send, link, workspace, makeWorkspace, delivered, responses, status }
}

test("outbound Slack messages render agent Markdown as mrkdwn", async t => {
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true }))
  const target: SlackTarget = {
    channel: "C1", threadTs: "1700.100", senderId: "U2",
  }
  await deliverSlackReply("bot-oauth-token", target, [
    "# Report",
    "",
    "**133** and *italic* with [a link](https://example.com).",
    "",
    "- One",
    "- Two",
    "",
    "1. First",
    "2. Second",
    "",
    "```ts",
    'const literal = "**133**";',
    "```",
  ].join("\n"))
  assert.equal(calls.mock.callCount(), 1)
  const [method, payload] = calls.mock.calls[0].arguments as unknown[]
  assert.equal(method, "chat.postMessage")
  assert.deepEqual(payload, {
    channel: "C1",
    thread_ts: "1700.100",
    unfurl_links: false, unfurl_media: false,
    text: [
      "*Report*",
      "",
      "\u200b*133*\u200b and \u200b_italic_\u200b with <https://example.com|a link>.",
      "",
      "•   One",
      "•   Two",
      "",
      "1.  First",
      "2.  Second",
      "",
      "```",
      'const literal = "**133**";',
      "```",
    ].join("\n"),
  })
  const malformedLink = "[example](https://example.com/%zz)"
  await deliverSlackReply("bot-oauth-token", target, malformedLink)
  const fallback = (calls.mock.calls[1].arguments as unknown[])[1]
  assert.deepEqual(fallback, { channel: "C1", thread_ts: "1700.100", text: malformedLink, unfurl_links: false, unfurl_media: false })
})

test("Slack puts the session link after a multiline reply without changing artifact links or mentions", async t => {
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true }))
  const target = { channel: "C1", threadTs: "1700.100", senderId: "U1" }
  const url = "https://example.com/pull/1"
  const link = "<https://example.com/sessions/sess-1|[↗︎]>"
  await deliverSlackReply("bot-oauth-token", target, `<@U2> please review [the PR](${url}).`, link)
  await deliverSlackReply("bot-oauth-token", target, `<@U2> please review [the PR](${url}).\n\nReconnect once after it ships.`, link)
  const payloads = calls.mock.calls.map(call => (call.arguments as unknown[])[1] as { text: string })
  assert.deepEqual(payloads.map(payload => payload.text), [
    `<@U2> please review <${url}|the PR>. ${link}`,
    `<@U2> please review <${url}|the PR>.\n\nReconnect once after it ships.\n${link}`,
  ])
})

test("Slack never posts a reply whose only content is invisible characters", async t => {
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true }))
  const target = { channel: "C1", threadTs: "1700.100", senderId: "U1" }
  const link = "<https://example.com/sessions/sess-1|[↗︎]>"
  // Slack strips zero-width characters on chat.postMessage, so these would
  // deliver as an empty message holding only the session link.
  await deliverSlackReply("bot-oauth-token", target, "​", link)
  await deliverSlackReply("bot-oauth-token", target, " ​‍⁠﻿­ \n", link)
  // A blank written as an HTML entity would deliver as the literal text.
  await deliverSlackReply("bot-oauth-token", target, "&nbsp;", link)
  assert.equal(calls.mock.callCount(), 0)
  assert.equal(formatSlackReply("​", link), link)
  assert.equal(formatSlackReply("&nbsp;", link), link)
})

test("Slack delivery logs the formatted body shape without logging the reply or credentials", async t => {
  t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true, ts: "1700.101" }))
  const log = t.mock.method(console, "info", (_line: string) => {})
  const target = { channel: "C1", threadTs: "1700.100", senderId: "U1" }
  const link = "<https://example.com/sessions/sess-1|[↗︎]>"
  const token = randomUUID()
  await deliverSlackReply(token, target, "**Hi**\u200b", link)
  await deliverSlackReply(token, target, "\u200b", link, [{ type: "divider" }])
  const logs = log.mock.calls.map(call => JSON.parse(call.arguments[0]))
  const common = {
    message: "Slack post delivered",
    "slack.channel.id": "C1",
    "slack.message.ts": "1700.101",
    "slack.post.has_session_link": true,
  }
  assert.deepEqual(logs, [
    { ...common, "slack.post.body_length": 7, "slack.post.visible_text_length": 4,
      "slack.post.is_empty": false, "slack.post.has_blocks": false },
    { ...common, "slack.post.body_length": 1, "slack.post.visible_text_length": 0,
      "slack.post.is_empty": true, "slack.post.has_blocks": true },
  ])
})

test("Slack delivery logs the resolved DM channel when posting to a user ID", async t => {
  const post = t.mock.method(WebClient.prototype, "apiCall", async (_method: string, _args: unknown) => ({
    ok: true, channel: "D1", ts: "1700.101",
  }))
  const log = t.mock.method(console, "info", (_line: string) => {})
  await deliverSlackReply(randomUUID(), { channel: "U2", senderId: "U2" }, "Hello")
  assert.equal(post.mock.callCount(), 1)
  assert.equal(post.mock.calls[0].arguments[0], "chat.postMessage")
  assert.equal((post.mock.calls[0].arguments[1] as { channel: string }).channel, "U2")
  assert.equal(log.mock.callCount(), 1)
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0])["slack.channel.id"], "D1")
})

async function webChat(t: import("node:test").TestContext) {
  const ctx = await setup()
  const { workspace, sessions, login, store, signIn, send, link } = ctx
  const replica = ctx.makeWorkspace()
  const app = Fastify()
  const dev = { ...config, authMode: "dev" as const }
  registerSlackRoutes(app, dev, workspace)
  registerSessionRoutes(app, dev, store, sessions, new LiteLLMGateway(config, login).skills, async () => null, workspace, workspace)
  t.after(async () => { await app.close(); await workspace.close(); await replica.close() })
  await signIn("first")
  const session = await sessions.createSession({ title: "Review <@U3> & <!channel>", userId: user.id, teamId: user.teamId })
  const headers = { authorization: `Bearer ${signSessionToken({
    ...user, name: "Member", email: "member@example.test", role: "member",
  }, config.sessionSecret)}` }
  const url = `/api/integrations/slack/threads/${session.id}/sync`
  const preview = async () => (await app.inject({ method: "GET", url, headers })).json()
  const sync = (channel: string) => app.inject({ method: "POST", url, headers, payload: { channel } })
  const submit = (content: string, id = session.id, uploadIds?: string[]) => app.inject({
    method: "POST", url: `/api/sessions/${id}/messages`, headers, payload: { content, operationKey: content, uploadIds },
  })
  assert.deepEqual(await preview(), { state: "link" })
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const room = { id: "C1", name: "release", is_member: true, is_channel: true, is_archived: false,
    is_private: false, context_team_id: "T1", is_ext_shared: false, is_shared: false }
  const posts: Record<string, unknown>[] = []
  const controls = {
    offline: false, member: true, gone: false, limited: false, lost: false,
    missingCustomize: false, userLookupFails: false, missingFiles: false, filesLimited: false,
    posting: undefined as (() => Promise<unknown>) | undefined,
  }
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    if (method === "users.info") {
      if (controls.userLookupFails) throw new Error("users.info unavailable")
      return {
        ok: true,
        user: {
          id: body.user,
          name: "member",
          real_name: "Member Name",
          profile: {
            display_name_normalized: "Member",
            real_name_normalized: "Member Name",
            image_192: "https://avatars.slack-edge.com/member-192.png",
          },
        },
      }
    }
    if (method === "users.conversations") {
      if (controls.offline) throw new Error("channel list unavailable")
      // The list call returns limited channel objects. The room check reads the full one.
      return { ok: true, channels: ["C1", "C3", "C4"].map(id => ({ id, name: room.name })) }
    }
    // Only the user is in C2, only the bot is in C3, and C4 is shared with another organization.
    if (method === "conversations.info") {
      if (controls.gone) throw new WebAPIPlatformError({ ok: false, error: "channel_not_found" })
      return { ok: true, channel: { ...room, id: body.channel, is_member: body.channel !== "C2", is_ext_shared: body.channel === "C4" } }
    }
    if (method === "conversations.members") return { ok: true, members: body.channel === "C3" || !controls.member ? [] : ["U2"] }
    if (method === "reactions.add") return { ok: true }
    if (method === "files.getUploadURLExternal") {
      if (controls.missingFiles) throw new WebAPIPlatformError({ ok: false, error: "missing_scope" })
      if (controls.filesLimited) throw new WebAPIRateLimitedError(5)
      return { ok: true, file_id: `F-${body.filename}`, upload_url: `https://files.slack.com/upload/${body.filename}` }
    }
    if (method === "files.completeUploadExternal") {
      posts.push(body)
      return { ok: true }
    }
    assert.equal(method, "chat.postMessage")
    if (controls.limited) throw new WebAPIRateLimitedError(5)
    if (controls.missingCustomize && (body.username || body.icon_url)) {
      const missingScope = { ok: false, error: "missing_scope", needed: "chat:write.customize" }
      throw new WebAPIPlatformError(missingScope)
    }
    posts.push(body)
    // One-shot: something that commits while this post is in flight.
    await [controls.posting, controls.posting = undefined][0]?.()
    if (controls.lost) throw new Error("Lost acknowledgement")
    return { ok: true, channel: body.channel === "U2" ? "D1" : body.channel, ts: `1700.10${posts.length}` }
  })
  // A composer message queued without waking the worker: the next recovery pass delivers it.
  // Without a run, it gets a turn of its own that has already completed.
  async function queue(text: string, id = session.id, runId?: string, uploads?: object[]) {
    if (!runId) {
      runId = (await ctx.turns.startTurn({ sessionId: id, userId: user.id, operationKey: randomUUID(), prompt: "private execution prompt" })).run.id
      await store.updateRun(runId, { finishedAt: new Date().toISOString() })
    }
    const event = await store.appendEvent(id, runId, "user_message", { text, userId: user.id, ...(uploads && { uploads }) })
    await (await workspace.webMessage({ ...session, id }))?.onQueued(store, runId, event.seq)
    return runId
  }
  // What the thread shows of each web message after the root post, and what the web chat says about the rest.
  const shared = () => posts.slice(1).map(post => (post.blocks as { text?: { text: string } }[]).map(block => block.text!.text).join(""))
  const kept = async (id = session.id) => (await store.listEvents(id)).filter(e => e.payload.code === "web_message_kept").map(e => String(e.payload.message))
  return {
    ...ctx, installation: (await workspace.current())!.installation, replica, session, preview, sync, submit, queue, posts, shared, kept, controls,
  }
}

for (const channel of ["dm", "C1"]) {
  test(`sync to ${channel} and continue the same session on another replica`, async t => {
    const { workspace, replica, store, starts, session, preview, sync, posts, controls, installation } = await webChat(t)
    await store.appendEvent(session.id, null, "user_message", { text: "private web prompt" })
    for (const owner of [{ ...user, id: "other" }, { ...user, teamId: "other" }]) {
      await assert.rejects(workspace.sessionSync(owner, session.id), { statusCode: 404 })
    }
    const blocked = [{ status: "archived" as const }, { backlogDraft: { content: "saved task" } }, { botId: "bot" },
      { isBotChat: true }, { taskKey: "task" }, { automationId: "automation" }, { parentSessionId: session.id }]
    for (const [index, kind] of blocked.entries()) {
      await store.createSession({ ...session, id: `blocked-${index}`, ...kind })
      await assert.rejects(workspace.sessionSync(user, `blocked-${index}`), { statusCode: 409 })
    }
    const dm = channel === "dm"
    controls.offline = dm
    const { state, channels } = await preview()
    assert.equal(state, "ready")
    assert.deepEqual(channels, dm ? null : [{ id: "C1", name: "release" }])
    for (const id of ["U3", "D2"]) assert.equal((await sync(id)).statusCode, 400)
    for (const id of ["C2", "C3", "C4"]) assert.equal((await sync(id)).statusCode, 403)
    const result = { state: "synced", url: `https://slack.com/archives/${dm ? "D1" : channel}/p1700101` }
    assert.deepEqual((await sync(channel)).json(), result)
    // A second click, or another tab, gets the thread that already exists.
    assert.deepEqual((await sync(channel)).json(), result)
    assert.deepEqual(await preview(), result)
    assert.deepEqual(await replica.sessionIds(user), [session.id])
    assert.equal(posts.length, 1)
    assert.equal(posts[0].channel, dm ? "U2" : channel)
    assert.ok(String(posts[0].text).includes(`/sessions/${session.id}`))
    assert.deepEqual((posts[0].blocks as { text: object }[])[0].text, { type: "plain_text", text: session.title })
    assert.doesNotMatch(JSON.stringify(posts), /private web prompt/)
    assert.equal(starts.length, 0)
    const threadTs = "1700.101"
    if (dm) assert.deepEqual((await replica.sessionThread(user, session.id)).messages, [])
    else assert.ok(await replica.isActiveThread(installation, channel, threadTs))
    await replica.handleEvent(slackEvent("continue", dm ? "im" : "channel", "U2", { ts: "1700.102", threadTs, type: "message" }))
    assert.equal(starts[0].sessionId, session.id)
    assert.equal(starts[0].message?.source?.threadTs, threadTs)
    assert.equal(starts[0].message?.source?.channel, dm ? "D1" : channel)
    assert.equal((await store.listSessions()).length, blocked.length + 1)
  })
}

test("two dialogs syncing one session at once bind a single Slack thread", { timeout: 5000 }, async t => {
  const { workspace, installation, session, sync, preview, posts } = await webChat(t)
  const bind = workspace.messages.rebindConversation.bind(workspace.messages)
  t.mock.method(workspace.messages, "rebindConversation", async (...args: Parameters<typeof bind>) => {
    while (posts.length < 2) await new Promise(resolve => setImmediate(resolve))
    return bind(...args)
  })
  const results = await Promise.all([sync("dm"), sync("C1")])
  assert.deepEqual(results.map(res => res.statusCode).sort(), [200, 409])
  const bound = (await workspace.messages.conversations(installation, user)).filter(b => b.sessionId === session.id)
  assert.equal(bound.length, 1)
  assert.equal((await preview()).url, results.find(res => res.statusCode === 200)!.json().url)
})

test("a failed thread registration leaves the session unsynced, and a session whose thread moved gets a new one", async t => {
  const { workspace, sessions, turns, send, installation, session, sync, preview, posts } = await webChat(t)
  const watching = t.mock.method(SlackThreadEvents.prototype, "watch", async () => { throw new Error("store unavailable") })
  assert.equal((await sync("C1")).statusCode, 500)
  watching.mock.restore()
  assert.equal((await preview()).state, "ready")
  assert.equal((await sync("C1")).json().url, "https://slack.com/archives/C1/p1700102")

  const linked = await sessions.createSession({ title: "linked", userId: user.id, teamId: user.teamId })
  assert.ok(await workspace.messages.rebindConversation(installation, "U2", user.id, "C1:1700.102", session.id, linked.id))
  assert.equal((await sync("C1")).json().url, "https://slack.com/archives/C1/p1700103")
  // Repeating the agent switch in the new thread must not give the linked session a second thread.
  turns.switchHarness = async () => ({ ...linked, harnessId: "codex" })
  const again = slackEvent("!agent codex", "channel", "U2", { ts: "1700.2", threadTs: "1700.103" })
  assert.match((await send(again))!, /this thread stays on the previous session/)
  assert.equal(posts.length, 3)
})

test("new web messages and follow-ups are posted once in the synced DM thread, as typed, without answers or notices", async t => {
  const { workspace, replica, store, session, sync, submit, queue, posts, shared, kept, controls, delivered } = await webChat(t)
  await sync("dm")
  const text = "Check <@U3> & <!channel> in `release.md`"
  const first = await submit(text)
  assert.equal(first.statusCode, 202)
  const run = first.json().run
  assert.equal((await submit(text)).json().deduplicated, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(posts[1], {
    channel: "D1", thread_ts: "1700.101", unfurl_links: false, unfurl_media: false,
    username: "Member", icon_url: "https://avatars.slack-edge.com/member-192.png",
    text: "Check &lt;@U3&gt; &amp; &lt;!channel&gt; in `release.md`",
    blocks: [{ type: "section", text: { type: "plain_text", text } }],
  })

  await store.updateSession(session.id, { status: "running", sandboxId: "sandbox", sandboxEndpoint: "https://runner.example" })
  await store.updateRun(run.id, { status: "running", sandboxId: "sandbox", finishedAt: null })
  t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  const long = "a" + "😀".repeat(1500)
  assert.equal((await submit(long)).json().steered, true)
  await submit(long)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((posts[2].blocks as unknown[]).length, 2)
  // The Slack client throws on half an emoji, as this does.
  encodeURIComponent(String(posts[2].text))
  // The turn fails with one message waiting, and another commits while that one is being posted.
  await queue("waiting", session.id, run.id)
  controls.posting = () => queue("committed during the last delivery", session.id, run.id)
  await store.appendEvent(session.id, run.id, "assistant_message", { text: "private answer" })
  await store.updateRun(run.id, { status: "failed", finishedAt: new Date().toISOString() })
  const notices = delivered.length
  await Promise.all([workspace.recover(), replica.recover()])
  await workspace.recover()
  assert.deepEqual(shared(), [text, long, "waiting", "committed during the last delivery"])
  assert.equal(delivered.length, notices)
  assert.doesNotMatch(JSON.stringify(posts), /private answer/)
  const events = await store.listEvents(session.id)
  assert.deepEqual(events.filter(e => e.payload.mirrored).map(e => e.payload.ts), ["1700.102", "1700.103", "1700.104", "1700.105"])
  assert.deepEqual(await kept(), [])
  assert.equal(await store.getGatewayGrant(`slack:turn:${run.id}:watch`), null)
  assert.equal((await replica.sessionThread(user, session.id)).webMessages, true)
  await workspace.saveApp((await workspace.current())!.revision, null)
  assert.equal(await workspace.webMessage(session), undefined)
})

test("a web message that cannot be shared stays in Moyai and tells the owner, and a rate-limited one is sent later", async t => {
  const { workspace, replica, store, session, send, starts, installation, sync, queue, posts, shared, kept, controls } = await webChat(t)
  await queue("before sync")
  await sync("C1")
  controls.limited = true
  // Slack asks for five seconds. A failed turn waits them out like any other.
  await store.updateRun(await queue("after sync"), { status: "failed" })
  await replica.recover()
  controls.limited = false
  await Promise.all([workspace.recover(), replica.recover()])
  assert.equal(posts.length, 1)
  const now = Date.now()
  const later = t.mock.method(Date, "now", () => now + 6000)
  await workspace.recover()
  later.mock.restore()
  assert.equal(posts[1].text, "after sync")
  assert.equal(posts[1].username, "Member")
  assert.equal(posts[1].icon_url, "https://avatars.slack-edge.com/member-192.png")
  controls.lost = true
  await queue("lost acknowledgement")
  await replica.recover()
  controls.lost = false
  await replica.recover()
  controls.member = false
  await queue("left channel")
  await workspace.recover()
  controls.member = controls.gone = true
  await queue("channel deleted")
  await workspace.recover()
  controls.gone = false
  await queue("archived before it was sent")
  await store.updateSession(session.id, { status: "archived" })
  await workspace.recover()
  await store.updateSession(session.id, { status: session.status })
  await send(slackEvent("unrelated DM"))
  assert.notEqual(starts.at(-1)!.sessionId, session.id)
  await queue("a session started in Slack", starts.at(-1)!.sessionId)
  const reply = (ts: string, text: string, type?: string) => slackEvent(text, "channel", "U2", { ts, threadTs: "1700.101", type })
  await send(reply("1700.2", "continue", "message"))
  await send(reply("1700.3", "sleep"))
  // Two messages wait on one turn. Both are checked, in order.
  await queue("still paused", session.id, await queue("while paused"))
  await workspace.recover()
  await send(reply("1700.4", "wake up"))
  await queue("after the mention")
  await queue("thread moved")
  await workspace.recover()
  await queue("moved before it was sent")
  await workspace.messages.rebindConversation(installation, "U2", user.id, "C1:1700.101", session.id, "another")
  await replica.recover()
  assert.equal(await workspace.webMessage(session), undefined)
  // A session started in Slack shares its web messages in its own DM conversation, not this thread.
  assert.deepEqual(shared(), ["after sync", "lost acknowledgement", "a session started in Slack", "after the mention", "thread moved"])
  // Every turn here has finished, so none keeps its record, shared or not.
  assert.deepEqual((await store.listGatewayGrants("slack:turn:")).filter(grant => grant.key.endsWith(":watch")), [])
  assert.deepEqual((await kept()).map(note => /did not accept or confirm|no longer share|paused/.exec(note)?.[0]),
    ["did not accept or confirm", "no longer share", "did not accept or confirm", "paused", "paused", "no longer share"])
})

for (const dm of [false, true]) {
  test(`web messages in a session started in a Slack ${dm ? "DM" : "channel thread"} are posted there`, async t => {
    const { workspace, replica, store, send, starts, submit, posts } = await webChat(t)
    await send(slackEvent("started in Slack", dm ? "im" : "channel", "U2", { ts: "1700.5" }))
    const id = starts.at(-1)!.sessionId
    // The Slack turn has finished, so the web message starts a turn of its own.
    for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
    const before = posts.length
    for (const text of ["sent from the web <!channel>", "a second web message"]) {
      const res = await submit(text, id)
      assert.equal(res.statusCode, 202, res.body)
    }
    await new Promise(resolve => setImmediate(resolve))
    await Promise.all([workspace.recover(), replica.recover()])
    assert.deepEqual(posts.slice(before).map(({ channel, thread_ts, username, icon_url, text }) => ({ channel, thread_ts, username, icon_url, text })), [
      { channel: dm ? "D1" : "C1", thread_ts: "1700.5", username: "Member", icon_url: "https://avatars.slack-edge.com/member-192.png", text: "sent from the web &lt;!channel&gt;" },
      { channel: dm ? "D1" : "C1", thread_ts: "1700.5", username: "Member", icon_url: "https://avatars.slack-edge.com/member-192.png", text: "a second web message" },
    ])
    const events = await store.listEvents(id)
    assert.equal(events.filter(e => e.payload.mirrored).length, 2)
    assert.deepEqual(events.filter(e => e.payload.code === "web_message_kept"), [])
    assert.ok(await replica.webMessage({ id, userId: user.id, teamId: user.teamId }))
    // Once the thread belongs to another session, this one's web messages stay in Moyai.
    const { installation } = (await workspace.current())!
    assert.ok(await workspace.messages.rebindConversation(installation, "U2", user.id, dm ? "D1:1700.5" : "C1:1700.5", id, "another"))
    assert.equal(await workspace.webMessage({ id, userId: user.id, teamId: user.teamId }), undefined)
  })
}

for (const dm of [false, true]) {
  test(`files on a web message are posted in the Slack ${dm ? "DM" : "channel thread"} the session started in`, async t => {
    const { workspace, replica, store, send, starts, submit, posts, kept, controls } = await webChat(t)
    const received: Record<string, string> = {}
    let transferStatus = 200
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      received[url.pathname] = await new Response(init.body, { headers: {} }).text()
      return new Response(null, { status: transferStatus })
    })
    const attach = async (name: string, content: string) => {
      const id = randomUUID()
      await store.attachments.draft(user, { id, name, size: content.length },
        { size: content.length, signal: new AbortController().signal, read: async () => Readable.from([Buffer.from(content)]) })
      return id
    }
    await send(slackEvent("started in Slack", dm ? "im" : "channel", "U2", { ts: "1700.5" }))
    const id = starts.at(-1)!.sessionId
    const finish = async () => {
      for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
    }
    const deliver = async (content: string, files: string[]) => {
      await finish()
      const res = await submit(content, id, files)
      assert.equal(res.statusCode, 202, res.body)
      await new Promise(resolve => setTimeout(resolve, 20))
      await finish()
      await Promise.all([workspace.recover(), replica.recover()])
    }
    const thread = { channel_id: dm ? "D1" : "C1", thread_ts: "1700.5" }
    const before = posts.length

    await deliver("look at these", [await attach("shot.png", "image bytes"), await attach("notes.md", "note bytes")])
    assert.equal(posts[before].text, "look at these")
    assert.deepEqual(posts.slice(before + 1), [{ ...thread, files: [
      { id: "F-shot.png", title: "shot.png" }, { id: "F-notes.md", title: "notes.md" },
    ] }])
    assert.deepEqual(received, { "/upload/shot.png": "image bytes", "/upload/notes.md": "note bytes" })
    const hidden = (await store.listEvents(id)).filter(e => e.payload.mirrored).map(e => e.payload.ts ?? e.payload.fileId)
    assert.deepEqual(hidden, [`1700.10${before + 1}`, "F-shot.png"])

    // The composer's stand-in text is not posted. The files say whose they are instead.
    await deliver(ATTACHMENT_PROMPT, [await attach("only.png", "alone")])
    assert.deepEqual(posts.slice(before + 2), [
      { ...thread, files: [{ id: "F-only.png", title: "only.png" }], initial_comment: "Files from Member" },
    ])
    assert.deepEqual(await kept(id), [])

    // The text is posted once while the files wait out Slack's rate limit.
    controls.filesLimited = true
    await deliver("rate limited", [await attach("later.png", "later")])
    controls.filesLimited = false
    const now = Date.now()
    const later = t.mock.method(Date, "now", () => now + 6000)
    await workspace.recover()
    later.mock.restore()
    assert.deepEqual(posts.slice(before + 3).map(post => post.text ?? post.files), ["rate limited", [{ id: "F-later.png", title: "later.png" }]])

    // Files Slack refuses are not posted, and the owner is told.
    controls.missingFiles = true
    await deliver("no file scope", [await attach("scope.png", "scope")])
    controls.missingFiles = false
    transferStatus = 500
    await deliver("failed transfer", [await attach("broken.png", "broken")])
    assert.deepEqual(posts.slice(before + 5).map(post => post.text), ["no file scope", "failed transfer"])
    assert.equal((await kept(id)).filter(note => /files on your web message/.test(note)).length, 2)
    assert.deepEqual((await store.listGatewayGrants("slack:turn:")).filter(grant => grant.key.endsWith(":watch")), [])
  })
}

test("files stay in Moyai when the owner leaves the channel during the transfer", async t => {
  const { workspace, store, session, sync, queue, posts, kept, controls } = await webChat(t)
  await sync("C1")
  t.mock.method(globalThis, "fetch", async () => {
    controls.member = false
    return new Response()
  })
  t.mock.method(store.attachments, "read", async () => ({ head: Buffer.from("x"), body: Readable.from([Buffer.from("x")]) }))
  await queue("private soon", session.id, undefined, [{ id: "upload", name: "a.png", size: 1 }])
  await workspace.recover()
  assert.deepEqual(posts.slice(1).map(post => post.text), ["private soon"])
  assert.match((await kept())[0], /files on your web message/)
})

test("files stay in Moyai when Slack is reconnected during the transfer", async t => {
  const { workspace, store, session, sync, queue, posts, kept } = await webChat(t)
  await sync("C1")
  const current = workspace.current.bind(workspace)
  let reconnected = false
  t.mock.method(workspace, "current", async () => {
    const settings = await current()
    return settings && reconnected ? { ...settings, installation: "another" } : settings
  })
  t.mock.method(globalThis, "fetch", async () => {
    reconnected = true
    return new Response()
  })
  t.mock.method(store.attachments, "read", async () => ({ head: Buffer.from("x"), body: Readable.from([Buffer.from("x")]) }))
  await queue("old connection", session.id, undefined, [{ id: "upload", name: "a.png", size: 1 }])
  await workspace.recover()
  assert.deepEqual(posts.slice(1).map(post => post.text), ["old connection"])
  assert.match((await kept())[0], /files on your web message/)
})

test("web messages post with the owner's Slack profile without a header, and fall back when customize scope or profile lookup is unavailable", async t => {
  const { workspace, sync, queue, posts, controls } = await webChat(t)
  await sync("C1")

  await queue("attributed message")
  await workspace.recover()
  assert.deepEqual(posts[1], {
    channel: "C1", thread_ts: "1700.101", unfurl_links: false, unfurl_media: false,
    username: "Member", icon_url: "https://avatars.slack-edge.com/member-192.png",
    text: "attributed message",
    blocks: [{ type: "section", text: { type: "plain_text", text: "attributed message" } }],
  })
  assert.doesNotMatch(JSON.stringify(posts[1]), /Session owner|Moyai web/)

  controls.missingCustomize = true
  await queue("without customize scope")
  await workspace.recover()
  controls.missingCustomize = false
  assert.deepEqual(posts[2], {
    channel: "C1", thread_ts: "1700.101", unfurl_links: false, unfurl_media: false,
    text: "without customize scope",
    blocks: [{ type: "section", text: { type: "plain_text", text: "without customize scope" } }],
  })

  controls.userLookupFails = true
  await queue("without profile lookup")
  await workspace.recover()
  controls.userLookupFails = false
  assert.deepEqual(posts[3], {
    channel: "C1", thread_ts: "1700.101", unfurl_links: false, unfurl_media: false,
    text: "without profile lookup",
    blocks: [{ type: "section", text: { type: "plain_text", text: "without profile lookup" } }],
  })

  // Reading a customized bot message back from Slack preserves the owner's username over bot_profile.name.
  const readBack = threadMessage({
    ts: "1700.102", bot_id: "B1", bot_profile: { name: "Moyai" }, username: "Member", text: "attributed message",
  } as never, "U1")
  assert.equal(readBack?.author, "Member")
  const botReply = threadMessage({
    ts: "1700.103", bot_id: "B1", bot_profile: { name: "Moyai" }, text: "bot reply",
  } as never, "U1")
  assert.equal(botReply?.author, "Moyai")
})

test("a web send to a Slack-started thread completes while Slack's room check is pending", async t => {
  const { workspace, store, send, starts, submit, posts } = await webChat(t)
  await send(slackEvent("started in Slack", "channel", "U2", { ts: "1700.6" }))
  const id = starts.at(-1)!.sessionId
  for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
  const before = posts.length
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const client = workspace.botClient.bind(workspace)
  const blocked = t.mock.method(workspace, "botClient", async (installation: string) => {
    await gate
    return client(installation)
  })
  const sender = t.mock.method(workspace.messages, "linkedSender")
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await Promise.race([
      submit("Slack is slow", id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Web send waited for Slack")), 2_000)
      }),
    ])
    assert.equal(response.statusCode, 202, response.body)
    assert.equal(sender.mock.callCount(), 0)
    assert.ok((await store.listEvents(id)).some(e => e.kind === "user_message" && e.payload.text === "Slack is slow"))
    await new Promise(done => setImmediate(done))
    assert.equal(blocked.mock.callCount(), 1)
    assert.equal(posts.length, before)
  } finally {
    clearTimeout(timer)
    release()
  }
  await new Promise(done => setImmediate(done))
  assert.equal(posts.length, before + 1)
})

for (const dm of [false, true]) {
  test(`answers to web messages are posted live in the Slack ${dm ? "DM" : "thread"} where the session started`, async t => {
    const { workspace, replica, store, sessions, send, starts, submit, posts, delivered } = await webChat(t)
    t.mock.method(sessions as unknown as { executeRun(): Promise<void> }, "executeRun", async () => {})
    await send(slackEvent("started in Slack", dm ? "im" : "channel", "U2", { ts: "1700.5" }))
    const id = starts.at(-1)!.sessionId
    for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
    const settle = () => new Promise(resolve => setTimeout(resolve, 50))
    const web = posts.length
    const before = delivered.length
    const answers = () => delivered.slice(before).map(({ target, text }) => ({ ...target, text }))
    const target = { channel: dm ? "D1" : "C1", threadTs: "1700.5", senderId: "U2" }
    const emit = (runId: string, kind: "tool_call" | "assistant_segment" | "assistant_message" | "error", payload: Record<string, unknown>) =>
      (sessions as unknown as { emitEvent(...args: unknown[]): Promise<unknown> }).emitEvent(id, runId, kind, payload)

    const { run } = (await submit("how confident are you", id)).json()
    await settle()
    assert.equal(posts.length, web + 1)
    await emit(run.id, "assistant_segment", { text: "Checking." })
    await settle()
    assert.deepEqual(answers(), [{ ...target, text: "Checking." }])
    await emit(run.id, "tool_call", { name: "Bash", callId: "1" })
    await emit(run.id, "assistant_segment", { text: "Private progress." })

    // A live follow-up from the web joins the turn, and its answer is posted too.
    await store.updateSession(id, { status: "running", sandboxId: "sandbox", sandboxEndpoint: "https://runner.example" })
    await store.updateRun(run.id, { status: "running", sandboxId: "sandbox" })
    t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
    assert.equal((await submit("go on", id)).json().steered, true)
    await emit(run.id, "assistant_segment", { text: "Going on." })
    await emit(run.id, "tool_call", { name: "Bash", callId: "2" })
    await emit(run.id, "assistant_segment", { text: "Very confident." })
    await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
    await emit(run.id, "assistant_message", { text: "Very confident." })
    await settle()
    await Promise.all([workspace.recover(), replica.recover()])
    assert.deepEqual(posts.slice(web).map(post => post.text), ["how confident are you", "go on"])
    assert.deepEqual(answers().map(({ text }) => text), ["Checking.", "Going on.", "Very confident."])
    assert.equal(await store.getGatewayGrant(`slack:turn:${run.id}:watch`), null)
  })
}

test("answers to web messages stay in Moyai once the owner leaves the Slack channel", async t => {
  const { workspace, store, send, starts, queue, posts, controls, delivered } = await webChat(t)
  await send(slackEvent("started in Slack", "channel", "U2", { ts: "1700.6" }))
  const id = starts.at(-1)!.sessionId
  const before = posts.length
  const answered = delivered.length
  const runId = await queue("private question", id)
  await store.appendEvent(id, runId, "assistant_message", { text: "private answer" })
  controls.member = false
  await workspace.recover()
  assert.equal(posts.length, before)
  assert.equal(delivered.length, answered)
  const refused = (await store.listEvents(id)).find(e => e.payload.code === "reply_refused")
  assert.equal(refused?.payload.reason, "channel_access")
})

test("a web message to a Slack-started thread stays in Moyai and tells the owner when delivery refuses the room", async t => {
  const { workspace, store, send, starts, submit, posts, controls, kept } = await webChat(t)
  await send(slackEvent("started in Slack", "channel", "U2", { ts: "1700.6" }))
  const id = starts.at(-1)!.sessionId
  for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
  const before = posts.length
  controls.member = false
  const res = await submit("Keep this in Moyai", id)
  assert.equal(res.statusCode, 202, res.body)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(posts.length, before)
  assert.deepEqual(await kept(id), ["Your web message stayed in Moyai. You and Moyai no longer share this session’s Slack thread."])
})

test("without a readable Slack binding, web messages still send and stay in Moyai", async t => {
  const { workspace, store, send, starts, submit, posts } = await webChat(t)
  await send(slackEvent("started in Slack", "channel", "U2", { ts: "1700.6" }))
  const id = starts.at(-1)!.sessionId
  for (const run of await store.listRuns(id)) await store.updateRun(run.id, { finishedAt: new Date().toISOString() })
  const started = { id, userId: user.id, teamId: user.teamId }
  assert.ok(await workspace.webMessage(started))
  t.mock.method(workspace.messages, "conversations", async () => { throw new Error("cannot decrypt") })
  assert.equal(await workspace.webMessage(started), undefined)
  const before = posts.length
  const res = await submit("Slack is unavailable", id)
  assert.equal(res.statusCode, 202, res.body)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(posts.length, before)
})

test("only a linked sender's opted-in DM can request interactive Gateway tools", async () => {
  const { workspace, send, link, starts, signIn, login } = await setup()
  await signIn("first")
  assert.match((await send(slackEvent("link", "channel")))!, /direct message/)
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await assert.rejects(workspace.messages.link("another-installation", code, user, true))
  const { installation } = (await workspace.current())!
  assert.equal(await workspace.messages.isLinked(installation, user.id), false)
  await link(code, true)
  assert.equal(await workspace.messages.isLinked(installation, user.id), true)
  assert.equal(await workspace.messages.isLinked(installation, "someone-else"), false)
  await assert.rejects(link(code, true))
  const dm = slackEvent("hello")
  assert.equal(await send(dm), undefined)
  assert.equal(await send(dm), undefined)
  assert.equal(await send(slackEvent("follow up", "im", "U2", { threadTs: dm.event.ts })), undefined)
  assert.equal(await send(slackEvent("mention", "channel")), undefined)
  assert.match((await send(slackEvent("mention", "channel", "U3")))!, /direct message/)
  assert.equal(await send(slackEvent("another", "im", "U2", { teamId: "other" })), undefined)
  assert.deepEqual(starts.map(start => start.interactive), [true, true, false])
  assert.equal(starts[0].userId, user.id)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.notEqual(starts[0].sessionId, starts[2].sessionId)
  await signIn("replacement")
  assert.equal(await workspace.messages.isLinked(installation, user.id), true)
  const gateway = new LiteLLMGateway(config, login)
  await assert.rejects(gateway.runnerAccess(user.id, "run", "trace", true, starts[0].loginRevision), SignInRequired)
  assert.equal(await send(slackEvent("after replacement sign-in")), undefined)
  assert.equal(starts.at(-1)?.loginRevision, "replacement")
  const nextCode = (await send(slackEvent("link")))!.split("`")[1]
  await link(nextCode, false)
  assert.equal(await workspace.messages.isLinked(installation, user.id), true)
  await send(slackEvent("no tools"))
  assert.equal(starts.at(-1)?.interactive, false)
  await send(slackEvent("unlink"))
  assert.equal(await workspace.messages.isLinked(installation, user.id), false)
  assert.match((await send(slackEvent("after unlink")))!, /direct message/)
  assert.equal(starts.length, 5)
})

test("admits a turn from a legacy Slack profile without a stored link ID", async () => {
  const { workspace, store, send, signIn, starts } = await setup()
  await signIn("first")
  const { installation } = (await workspace.current())!
  const key = `slack:sender:${installation}:U2`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    account: { userId: user.id, teamId: user.teamId, revision: "first" },
  }))
  await signIn("replacement")

  assert.equal(await send(slackEvent("legacy profile")), undefined)
  assert.equal(starts.length, 1)
  assert.equal(starts[0].loginRevision, "replacement")
})

test("concurrent first messages create one session and use distinct operation keys", async t => {
  const { send, link, starts, signIn, store } = await setup()
  const create = t.mock.method(store, "createSession")
  await signIn("first")
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await link(code, false)
  assert.deepEqual(await Promise.all([
    send(slackEvent("first", "im", "U2", { threadTs: "1700.100" })),
    send(slackEvent("second", "im", "U2", { threadTs: "1700.100" })),
  ]), [undefined, undefined])
  assert.equal(create.mock.callCount(), 1)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.notEqual(starts[0].operationKey, starts[1].operationKey)
  await store.deleteSession(starts[0].sessionId)
  assert.equal(await send(slackEvent("after deletion", "im", "U2", { threadTs: "1700.100" })), undefined)
  assert.notEqual(starts[2].sessionId, starts[0].sessionId)
  assert.equal(create.mock.callCount(), 2)
})

test("new Slack threads infer the harness from the effective model unless an admin sets a harness", async () => {
  const defaultModel = "openai/gpt-5.4"
  const { send, link, starts, signIn, store } = await setup(undefined, undefined, undefined, { ...config, defaultModel })
  await signIn("first")
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await link(code, false)
  const fable = "anthropic/claude-fable-5"
  const cases = [
    { setting: null, harnessId: "codex", modelId: defaultModel },
    { setting: { modelId: fable }, harnessId: "claude-code", modelId: fable },
    { setting: { harnessId: "claude-code" }, harnessId: "claude-code", modelId: defaultModel },
  ]
  for (const { setting, harnessId, modelId } of cases) {
    await store.putSetting("session_defaults", setting)
    const before = starts.length
    await send(slackEvent("start a thread", "channel"))
    assert.equal(starts.length, before + 1)
    const session = await store.getSession(starts.at(-1)!.sessionId)
    assert.deepEqual([session?.harnessId, session?.modelId], [harnessId, modelId])
  }
})

test("Slack model picks affect only that session and new sessions use the available Settings default", async () => {
  const modelId = "openai/gpt-5.4"
  const other = "openai/gpt-5.5"
  let offered = [config.defaultModel, modelId, other]
  const { send, link, starts, signIn, store } = await setup(undefined, undefined, undefined, config,
    async () => offered.map(id => ({ id, provider: "litellm" })))
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const opened = async () => {
    const count = starts.length
    await send(slackEvent("start", "channel"))
    assert.equal(starts.length, count + 1)
    return (await store.getSession(starts.at(-1)!.sessionId))?.modelId
  }
  assert.equal(await opened(), config.defaultModel)
  await writeSessionPreference(store, user.subject, { kind: "model", id: modelId, reasoningEffort: "high" })
  const root = "1700.110"
  await send(slackEvent("start", "channel", "U2", { ts: root }))
  const sessionId = starts.at(-1)!.sessionId
  assert.equal((await store.getSession(sessionId))?.modelId, modelId)
  assert.equal((await store.getSession(sessionId))?.reasoningEffort, "high")
  assert.match((await send(slackEvent(`!model ${other}`, "channel", "U2", { threadTs: root, ts: "1700.111" })))!, /Switching to/)
  assert.equal((await store.getSession(sessionId))?.modelId, other)
  assert.equal(await opened(), modelId)

  assert.match((await send(slackEvent(`!model ${other}`, "channel", "U2", { ts: "1700.120" })))!, /Started a session/)
  assert.equal(await opened(), modelId)
  offered = [config.defaultModel, other]
  assert.equal(await opened(), config.defaultModel)
  // The effort belongs to the Settings default: a session that falls back to the workspace default starts without it.
  assert.equal((await store.getSession(starts.at(-1)!.sessionId))?.reasoningEffort, null)
})

test("new Slack threads use the linked person's profile unless it is unavailable or the message chooses settings", async () => {
  const modelId = "openai/gpt-5.4"
  let offered = [modelId]
  const { send, link, starts, signIn, store } = await setup(undefined, undefined, undefined, config,
    async () => [...offered, config.defaultModel].map(id => ({ id, provider: "litellm" })))
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const profiles = new ProfileStore(store, new SecretBox(config.sessionSecret))
  await profiles.save(user.id, "review", { harnessId: "codex", modelId })
  const opened = async (text = "start a task") => {
    const count = starts.length
    await send(slackEvent(text, "channel"))
    assert.equal(starts.length, count + 1)
    const session = await store.getSession(starts.at(-1)!.sessionId)
    return [session?.harnessId, session?.modelId]
  }
  await writeSessionPreference(store, user.subject, { kind: "profile", id: "review" })
  assert.deepEqual(await opened(), ["codex", modelId])

  const ownerId = "password-account"
  await store.ensureUser({
    id: ownerId, name: "Linked person", email: "linked@example.test", role: "member",
    teamId: user.teamId, passwordHash: null, disabled: false, sessionEpoch: 0,
    grantIds: [user.subject, user.id], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  await writeSessionPreference(store, ownerId, { kind: "profile", id: "review" })
  assert.deepEqual(await opened(), ["codex", modelId])
  assert.deepEqual(await opened("switch to claude code"), ["claude-code", config.defaultModel])
  offered = []
  assert.deepEqual(await opened(), ["claude-code", config.defaultModel])
  offered = [modelId]
  await profiles.remove(ownerId, "review")
  assert.deepEqual(await opened(), ["claude-code", config.defaultModel])
  await writeSessionPreference(store, ownerId, { kind: "harness", id: "codex" })
  offered = ["openai/text-embedding-3-small", modelId]
  assert.deepEqual(await opened(), ["codex", modelId])
  await writeSessionPreference(store, ownerId, { kind: "pair", harnessId: "claude-code", modelId })
  assert.deepEqual(await opened(), ["claude-code", modelId])
})

test("a pending or abandoned relink keeps the current account and tool choice until redemption", async () => {
  const { send, link, starts, signIn } = await setup()
  await signIn("first")
  const code = async () => (await send(slackEvent("link")))!.split("`")[1]
  await link(await code(), true)
  const replaced = await code()
  const pending = await code()
  await assert.rejects(link(replaced, false), WorkspaceError)
  const first = slackEvent("hello")
  assert.equal(await send(first), undefined)
  assert.equal(starts[0].interactive, true)
  await link(pending, false)
  await assert.rejects(link(pending, true), WorkspaceError)
  assert.equal(await send(slackEvent("follow up", "im", "U2", { threadTs: first.event.ts })), undefined)
  assert.equal(starts[1].interactive, false)
  assert.equal(starts[1].sessionId, starts[0].sessionId)
})

test("replay of an interrupted run releases the Slack conversation for the next turn", { timeout: 2000 }, async () => {
  const { send, link, signIn } = await setup()
  await signIn("first")
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await link(code, false)
  assert.match((await send(slackEvent("interrupt")))!, /interrupted/)
  assert.equal(await send(slackEvent("again")), undefined)
})

test("encrypted OAuth settings survive restart, validate state, and reject stale edits", async () => {
  const { store, workspace, makeWorkspace, status } = await setup()
  assert.equal(status.state, "running")
  assert.equal(status.eventsUrl, "https://moyai.example.test/hooks/slack/events")
  assert.equal(status.redirectUrl, "https://moyai.example.test/api/admin/integrations/slack/oauth/callback")
  assert.doesNotMatch(JSON.stringify(status), /secret|Token/)
  const saved = await store.getGatewayGrant("slack:workspace")
  assert.ok(saved && !saved.includes(appCreds.clientSecret) && !saved.includes(appCreds.signingSecret) && !saved.includes("bot-oauth-token"))
  assert.equal(new SecretBox(config.sessionSecret).open("other-purpose", saved), null)
  await assert.rejects(workspace.saveApp(null, appCreds), /changed/)
  await assert.rejects(workspace.saveApp(status.revision, { ...appCreds, clientId: "other-app" }), /Disconnect/)
  const { url, stateCookie } = await workspace.startOAuth("admin-1")
  const state = new URL(url).searchParams.get("state")!
  await assert.rejects(workspace.completeOAuth("admin-2", "code", state, stateCookie), /state/)
  await assert.rejects(workspace.completeOAuth("admin-1", "code", "wrong-state", stateCookie), /state/)
  await workspace.close()
  const restored = makeWorkspace()
  try {
    assert.deepEqual(await restored.status(), status)
    const rotated = await restored.saveApp(status.revision, { ...appCreds, signingSecret: "new-signing-secret" })
    assert.equal(rotated.state, "running")
    await assert.rejects(restored.saveApp(status.revision, null), /changed/)
    assert.equal((await restored.saveApp(rotated.revision, null)).state, "disconnected")
    assert.equal(await store.getGatewayGrant("slack:workspace"), null)
  } finally {
    await restored.close()
  }
})

test("Slack discovery reports workspace support unavailable when no Slack workspace is registered", async t => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())
  registerSlackRoutes(app, loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }))
  const response = await app.inject({ url: "/api/integrations/slack" })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { available: false, bot: null, workspace: null, linked: false })
})

test("operator-provided credentials start Slack OAuth directly and the callback stores the installation", async t => {
  const devConfig = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: config.publicUrl, MOYAI_SESSION_SECRET: config.sessionSecret,
    SLACK_CLIENT_ID: appCreds.clientId, SLACK_CLIENT_SECRET: appCreds.clientSecret, SLACK_SIGNING_SECRET: appCreds.signingSecret,
  })
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const workspace = new SlackWorkspace(
    store, devConfig, sessions, undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
  )
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, grant: Record<string, unknown>) => {
    assert.equal(method, "oauth.v2.access")
    assert.equal(grant.client_id, appCreds.clientId)
    assert.equal(grant.client_secret, appCreds.clientSecret)
    assert.equal(grant.code, "install-code")
    assert.equal(grant.redirect_uri, workspace.redirectUrl)
    return { ok: true, access_token: "bot-token-from-oauth" }
  })
  const app = Fastify({ logger: false })
  await app.register(fastifyCookie)
  registerSlackRoutes(app, devConfig, workspace)
  try {
    const status = await app.inject({ url: "/api/admin/integrations/slack" })
    assert.equal(status.json().state, "pending")
    assert.equal(status.json().revision, null)
    assert.deepEqual((await app.inject({ url: "/api/integrations/slack" })).json(), { available: true, bot: null, workspace: null, linked: false })
    assert.equal(status.json().clientId, appCreds.clientId)
    assert.equal(status.json().clientSecretSet, true)
    assert.equal(status.json().signingSecretSet, true)
    assert.equal(status.json().deploymentCredentials, true)
    assert.ok(!status.body.includes(appCreds.clientSecret) && !status.body.includes(appCreds.signingSecret))
    assert.equal(await store.getGatewayGrant("slack:workspace"), null)
    const challenge = JSON.stringify({ type: "url_verification", challenge: "challenge" })
    const challengeResponse = await app.inject({
      method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, challenge), payload: challenge,
    })
    assert.deepEqual(challengeResponse.json(), { challenge: "challenge" })

    const start = await app.inject({ method: "POST", url: "/api/admin/integrations/slack/oauth/start" })
    const authorize = new URL(start.json().url)
    assert.equal(authorize.origin + authorize.pathname, "https://slack.com/oauth/v2/authorize")
    assert.equal(authorize.searchParams.get("client_id"), appCreds.clientId)
    assert.ok(authorize.searchParams.get("scope")!.split(",").includes("channels:history"))
    assert.ok(authorize.searchParams.get("scope")!.split(",").includes("users:read"))
    const state = authorize.searchParams.get("state")!
    const cookie = String(start.headers["set-cookie"]).split(";")[0]
    const callback = new URL(workspace.redirectUrl).pathname
    const rejected = await app.inject({ url: `${callback}?code=install-code&state=wrong`, headers: { cookie } })
    assert.match(String(rejected.headers.location), /slack_error=.*state/)
    const installed = await app.inject({ url: `${callback}?code=install-code&state=${state}`, headers: { cookie } })
    assert.equal(installed.statusCode, 302)
    assert.equal(installed.headers.location, `${config.publicUrl}/?slack=connected`)
    assert.deepEqual((await app.inject({ url: "/api/integrations/slack" })).json(), { available: true, bot: "Moyai", workspace: "Workspace", linked: false })
    assert.equal((await workspace.current())?.workspaceId, "T1")
    assert.ok(!(await store.getGatewayGrant("slack:workspace"))!.includes("bot-token-from-oauth"))
    const connected = (await app.inject({ url: "/api/admin/integrations/slack" })).json()
    assert.equal(connected.deploymentCredentials, true)
    const signingSecret = randomUUID()
    const updated = await app.inject({ method: "PUT", url: "/api/admin/integrations/slack", payload: {
      revision: connected.revision, clientId: connected.clientId, clientSecret: "  ", signingSecret,
    } })
    assert.equal(updated.statusCode, 200)
    assert.equal(updated.json().state, "running")
    assert.equal(updated.json().deploymentCredentials, false)
    assert.equal(updated.json().clientSecretSet, true)
    assert.equal(updated.json().signingSecretSet, true)
    assert.ok(!updated.body.includes(appCreds.clientSecret) && !updated.body.includes(signingSecret))
    assert.equal((await workspace.current())?.clientSecret, appCreds.clientSecret)
    assert.equal((await workspace.current())?.signingSecret, signingSecret)
    const saved = await app.inject({ method: "PUT", url: "/api/admin/integrations/slack", payload: {
      revision: updated.json().revision, clientId: connected.clientId, clientSecret: "",
    } })
    assert.equal(saved.statusCode, 200)
    assert.equal((await workspace.current())?.signingSecret, signingSecret)
  } finally {
    await app.close()
    await workspace.close()
  }
})

test("saving a new Slack app requires both secrets and cannot reuse deployment secrets for a different client ID", async t => {
  const { workspace, turns } = await setup()
  t.after(() => workspace.close())
  await workspace.saveApp((await workspace.status()).revision, null)
  await assert.rejects(workspace.saveApp(null, { clientId: appCreds.clientId }), /Enter the Client Secret and Signing Secret/)
  const store = new MemoryStore()
  const deployment = new SlackWorkspace(store, { ...config, slackApp: appCreds }, turns)
  t.after(() => deployment.close())
  await assert.rejects(deployment.saveApp(null, { clientId: "different-app" }), /Enter the Client Secret and Signing Secret/)
  const signingSecret = randomUUID()
  const saved = await deployment.saveApp(null, { clientId: appCreds.clientId, signingSecret })
  assert.equal(saved.state, "pending")
  assert.equal(saved.deploymentCredentials, false)
  assert.equal((await deployment.current())?.clientSecret, appCreds.clientSecret)
  assert.equal((await deployment.current())?.signingSecret, signingSecret)
})

test("Slack OAuth rotates a legacy bot token once across replicas and persists the new grant", async t => {
  const refresh = t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: Record<string, unknown>) => {
    assert.equal(method, "oauth.v2.access")
    assert.equal(args.grant_type, "refresh_token")
    assert.equal(args.refresh_token, "refresh-token-1")
    assert.equal(args.client_id, appCreds.clientId)
    return { ok: true, token_type: "bot", access_token: "rotated-1", refresh_token: "refresh-token-2", expires_in: 43_200 }
  })
  const { send, link, signIn, delivered, makeWorkspace, workspace } = await setup({
    botToken: "expiring-bot-token",
    refreshToken: "refresh-token-1",
    expiresIn: 60, // Within the 5-minute refresh buffer
  })
  try {
    await signIn("first")
    const replica = makeWorkspace()
    t.after(() => replica.close())
    const { installation } = (await workspace.current())!
    const [response, client] = await Promise.all([send(slackEvent("link")), replica.botClient(installation)])
    const code = response!.split("`")[1]
    assert.equal(client.token, "rotated-1")
    assert.equal((await workspace.current())?.refreshToken, "refresh-token-2")
    assert.equal(refresh.mock.callCount(), 1)
    assert.equal(delivered.at(-1)?.botToken, "rotated-1")
    await link(code, false)
    assert.equal(await send(slackEvent("hello")), undefined)
    assert.equal(refresh.mock.callCount(), 1)
    assert.equal(delivered.at(-1)?.botToken, "rotated-1")
  } finally {
    await workspace.close()
  }
})

test("overlapping in-process Slack refreshes share one grant transaction", async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const refresh = t.mock.method(WebClient.prototype, "apiCall", async () => {
    await gate
    return { ok: true, token_type: "bot", access_token: "rotated-shared", refresh_token: "refresh-next", expires_in: 43_200 }
  })
  const { store, workspace } = await setup({ botToken: "old", refreshToken: "single-use", expiresIn: 10 })
  t.after(() => workspace.close())
  const { installation } = (await workspace.current())!
  const updates = t.mock.method(store, "updateGatewayGrant")
  const pending = Promise.all([
    workspace.botClient(installation),
    workspace.botClient(installation),
    workspace.botClient(installation),
  ])
  await new Promise(resolve => setImmediate(resolve))
  release()
  const clients = await pending
  assert.deepEqual(clients.map(c => c.token), ["rotated-shared", "rotated-shared", "rotated-shared"])
  assert.equal(updates.mock.callCount(), 1)
  assert.equal(refresh.mock.callCount(), 1)
})

test("a failed Slack SDK refresh cannot return a stale token or overwrite the installation", async t => {
  t.mock.method(WebClient.prototype, "apiCall", async () => { throw new Error("refresh failed") })
  const { workspace } = await setup({ botToken: "old", refreshToken: "single-use", expiresIn: 10 })
  t.after(() => workspace.close())
  const before = (await workspace.current())!
  await assert.rejects(workspace.botClient(before.installation), /Could not refresh/)
  assert.deepEqual(await workspace.current(), before)
})

test("signed HTTP Events API verifies signatures, answers url_verification, and deduplicates dual DM events", async t => {
  const devConfig = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const delivered: Array<{ channel: string; text: string }> = []
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: devConfig.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "events-api-answer" })
      return { run, deduplicated: false }
    },
  }
  const workspace = new SlackWorkspace(
    store,
    devConfig,
    turns,
    undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "oauth-bot-token" }),
    undefined,
    async (_botToken, target, text) => { delivered.push({ channel: target.channel, text }) },
    undefined,
    async () => {},
    async id => {
      assert.equal(id, "user-dev")
      return active
    },
  )
  let active = true
  const app = Fastify({ logger: false })
  await app.register(fastifyCookie)
  registerSlackRoutes(app, devConfig, workspace)
  try {
    // Save app credentials (pending OAuth): url_verification must already succeed.
    const pending = await workspace.saveApp(null, appCreds)
    assert.equal(pending.state, "pending")
    const challengeBody = JSON.stringify({ type: "url_verification", challenge: "verify-123" })
    const reads = t.mock.method(workspace, "current")
    const unsigned = await app.inject({ method: "POST", url: "/hooks/slack/events", headers: { "content-type": "application/json" }, payload: challengeBody })
    assert.equal(unsigned.statusCode, 401)
    const stale = await app.inject({ method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, challengeBody, Math.floor(Date.now() / 1000) - 600), payload: challengeBody })
    assert.equal(stale.statusCode, 401)
    const future = signSlackBody(appCreds.signingSecret, challengeBody, Math.floor(Date.now() / 1000) + 600)
    assert.equal((await app.inject({ method: "POST", url: "/hooks/slack/events", headers: future, payload: challengeBody })).statusCode, 401)
    assert.equal(reads.mock.callCount(), 0)
    reads.mock.restore()
    const verified = await app.inject({ method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, challengeBody), payload: challengeBody })
    assert.equal(verified.statusCode, 200)
    assert.deepEqual(verified.json(), { challenge: "verify-123" })

    // A signed menu request can arrive before OAuth supplies a bot token.
    const menu = await postInteraction(app, {
      type: "block_suggestion", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
      block_id: "moyai_pick:1700.100", action_id: "pick_agent", value: "",
    })
    assert.deepEqual(menu.json(), { options: [] })
    assert.deepEqual((await postInteraction(app, { type: "block_actions" })).json(), { ok: true })

    // Complete OAuth and link user without LiteLLM sign-in.
    const connected = await installOAuth(workspace)
    assert.equal(connected.state, "running")
    const { installation } = (await workspace.current())!
    await workspace.handleEvent(slackEvent("link"))
    const code = delivered.at(-1)!.text.split("`")[1]
    await workspace.messages.link(installation, code, { id: "user-dev", teamId: "team-default" }, false)

    // Send both app_mention and message.im for the same DM ts: must execute only once.
    const sharedTs = "1700000000.000100"
    const body1 = JSON.stringify(slackEvent("<@U1> hello", "im", "U2", { ts: sharedTs, type: "app_mention" }))
    const body2 = JSON.stringify(slackEvent("<@U1> hello", "im", "U2", { ts: sharedTs, type: "message" }))
    const post = () => app.inject({ method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, body1), payload: body1 })
    const failed = t.mock.method(store, "recordWebhookDelivery", async () => { throw new Error("DB unavailable") })
    assert.equal((await post()).statusCode, 500)
    assert.equal(starts.length, 0)
    failed.mock.restore()
    const res1 = await post()
    const res2 = await app.inject({ method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, body2), payload: body2 })
    assert.equal(res1.statusCode, 200)
    assert.equal(res2.statusCode, 200)
    for (let i = 0; i < 40 && !starts.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(starts.length, 1)
    assert.equal(starts[0].prompt, "hello")
    assert.equal(delivered.length, 1) // Only the private account-link code.

    const key = `slack:sender:${installation}:U2`
    const box = new SecretBox(devConfig.sessionSecret)
    await store.updateGatewayGrant(key, async raw => {
      const saved = box.open<{ account: { directoryId?: string } }>(key, raw)!
      delete saved.account.directoryId
      return box.seal(key, saved)
    })
    active = false
    const after = JSON.stringify(slackEvent("<@U1> again", "im", "U2", { ts: "1700000000.000200", type: "message" }))
    assert.equal((await app.inject({ method: "POST", url: "/hooks/slack/events", headers: signSlackBody(appCreds.signingSecret, after), payload: after })).statusCode, 200)
    for (let i = 0; i < 40 && delivered.length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(starts.length, 1)
    assert.notEqual(delivered.at(-1)?.text, "events-api-answer")
  } finally {
    await workspace.close()
    await app.close()
  }
})

test("a private profile link is redeemed once and replaces the clicked prompt without a DM", async t => {
  const devConfig = { ...config, authMode: "dev" as const }
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const startTurn = async (params: Parameters<SessionOrchestrator["startTurn"]>[0]) => {
    starts.push(params)
    const run = RunSchema.parse({
      ...params, id: randomUUID(), status: "completed", modelId: devConfig.defaultModel,
      harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
    })
    await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "answer" })
    return { run, deduplicated: false }
  }
  const responses: { url: string; text: string; replace: boolean }[] = []
  const workspace = new SlackWorkspace(
    store, devConfig, {
      createSession: sessions.createSession.bind(sessions), startTurn, watchEvents: sessions.watchEvents.bind(sessions),
    }, {
      account: async userId => ({ user: { id: userId, email: "dev@example.test", name: "Dev", role: "member", teamId: "team-default" }, revision }),
      hasActiveGrant: async (_userId, expected) => expected === revision,
    },
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "oauth-bot-token" }),
    undefined, undefined, undefined, undefined,
    async () => active, undefined,
    async (url, text, replace = false) => { responses.push({ url, text, replace }) },
  )
  let active = true
  let revision = "password:0:team-default"
  let usersInfoHandler: (body?: Record<string, unknown>) => Promise<Record<string, unknown>> = async () => ({
    ok: true,
    user: {
      id: "U2",
      name: "ishaan",
      real_name: "Ishaan Jaffer",
      profile: {
        real_name_normalized: "Ishaan Jaffer",
        display_name_normalized: "ishaan",
        image_192: "https://avatars.slack-edge.com/ishaan-192.png",
      },
    },
  })
  const calls = t.mock.method(WebClient.prototype, "apiCall", async (method: string, body?: Record<string, unknown>) => {
    if (method === "users.info") return usersInfoHandler(body)
    if (method === "chat.postMessage" && body?.channel === "U2") throw new Error("messages_tab_disabled")
    return { ok: true }
  })
  const dms = () => calls.mock.calls.map(call => call.arguments)
    .filter(([method, body]) => method === "chat.postMessage" && body?.channel === "U2").map(([, body]) => body)
  const warned = t.mock.method(console, "warn", () => {})
  const app = Fastify()
  const unauthenticated = Fastify()
  registerSlackRoutes(app, devConfig, workspace)
  registerSlackRoutes(unauthenticated, config, workspace)
  const preview = "/api/integrations/slack/profile-link/preview"
  const redeem = "/api/integrations/slack/profile-link"
  const post = (app: ReturnType<typeof Fastify>, url: string, token: string) =>
    app.inject({ method: "POST", url, payload: { token } })
  const offer = async (sender: string, threadTs?: string, ts?: string) => {
    const mention = slackEvent("first prompt", "channel", sender, { threadTs, ts })
    const previousCalls = calls.mock.callCount()
    await signedEvent(app, mention)
    const newCalls = calls.mock.calls.slice(previousCalls).map(call => call.arguments)
    assert.deepEqual(newCalls.map(([method]) => method), ["chat.postEphemeral"])
    await signedEvent(app, mention)
    assert.equal(calls.mock.calls.slice(previousCalls).filter(call => call.arguments[0] === "chat.postEphemeral").length, 1)
    const [method, body] = newCalls[0]
    assert.equal(method, "chat.postEphemeral")
    assert.equal(body?.user, sender)
    assert.equal(body?.channel, "C1")
    if (threadTs && threadTs !== ts) {
      assert.equal(body?.thread_ts, threadTs)
    } else {
      assert.ok(body && !Object.hasOwn(body, "thread_ts"))
    }
    const text = String(body?.text)
    assert.match(text, /I’ll pick up your latest request/)
    assert.match(text, /^<[^|<>]+\|Link your Slack profile to Moyai>\./)
    const [section, actions] = body?.blocks as [
      { text: { text: string } },
      { block_id: string; elements: { url: string; action_id: string }[] },
    ]
    assert.match(section.text.text, /I’ll pick up your latest request/)
    assert.doesNotMatch(section.text.text, /https?:/)
    const button = actions.elements[0]
    const url = new URL(button.url)
    assert.equal(url.href, text.match(/^<([^|]+)\|/)![1])
    assert.equal(url.origin, devConfig.publicUrl)
    assert.equal(url.search, "")
    const responseUrl = `https://hooks.slack.com/actions/T1/${threadTs}/prompt`
    return {
      token: new URLSearchParams(url.hash.slice(1)).get("slack_profile_link")!,
      responseUrl,
      press: () => postInteraction(app, {
        type: "block_actions", team: { id: "T1" }, user: { id: sender }, response_url: responseUrl,
        actions: [{ type: "button", block_id: actions.block_id, action_id: button.action_id }],
      }),
    }
  }
  try {
    await workspace.saveApp(null, appCreds)
    await installOAuth(workspace)
    const { token, press, responseUrl } = await offer("U2", "1700.100")
    assert.equal((await press()).statusCode, 200)
    const invalidLink = { error: "This Slack link is invalid or expired. Mention Moyai again for a new one." }
    assert.equal(calls.mock.calls.filter(call => call.arguments[0] === "chat.postEphemeral").length, 1)
    assert.equal((await post(unauthenticated, preview, token)).statusCode, 401)
    assert.equal((await post(unauthenticated, redeem, token)).statusCode, 401)
    for (const route of [preview, redeem]) {
      const malformed = await post(app, route, "not-a-token")
      assert.equal(malformed.statusCode, 400)
      assert.deepEqual(malformed.json(), invalidLink)
    }
    assert.equal((await post(app, preview, token + "a")).statusCode, 400)
    assert.deepEqual((await post(app, preview, token)).json(), {
      slackUserId: "U2",
      workspace: "Workspace",
      displayName: "Ishaan Jaffer",
      handle: "ishaan",
      avatarUrl: "https://avatars.slack-edge.com/ishaan-192.png",
    })
    usersInfoHandler = async () => ({
      ok: true,
      user: { id: "U2", name: "ishaan", profile: { image_192: "javascript:alert(1)" } },
    })
    assert.deepEqual((await post(app, preview, token)).json(), {
      slackUserId: "U2",
      workspace: "Workspace",
      displayName: "ishaan",
      handle: "ishaan",
    })
    usersInfoHandler = async () => { throw new Error("missing_scope") }
    assert.deepEqual((await post(app, preview, token)).json(), { slackUserId: "U2", workspace: "Workspace" })
    const usersInfoCountBeforeRedeem = calls.mock.calls.filter(call => call.arguments[0] === "users.info").length
    assert.equal(starts.length, 0)
    assert.deepEqual(dms(), [])
    assert.deepEqual(responses, [])
    const redemption = await Promise.all([post(app, redeem, token), post(app, redeem, token)])
    assert.deepEqual(redemption.map(result => result.statusCode).sort(), [200, 400])
    assert.deepEqual(redemption.find(result => result.statusCode === 200)?.json(), { ok: true, resuming: true })
    assert.equal(calls.mock.calls.filter(call => call.arguments[0] === "users.info").length, usersInfoCountBeforeRedeem)
    const used = await post(app, preview, token)
    assert.equal(used.statusCode, 400)
    assert.deepEqual(used.json(), invalidLink)
    await new Promise(resolve => setImmediate(resolve))
    const rewritten = { url: responseUrl, text: "✅ You’ve successfully signed in to Moyai. Picking up your message now.", replace: true }
    assert.deepEqual(responses, [rewritten])
    assert.deepEqual(dms(), [])
    assert.equal(warned.mock.callCount(), 0)
    assert.equal(starts.length, 1)
    assert.equal(starts[0].userId, "user-dev")
    assert.equal(starts[0].interactive, false)
    assert.match(starts[0].prompt, /first prompt/)

    active = false
    await offer("U2", "1700.300", "1700.300")
    assert.equal(starts.length, 1)
    active = true

    revision = "password:1:team-default"
    const replacement = await offer("U2", "1700.400", "1700.400")
    assert.equal(starts.length, 1)
    // The browser can finish before the button's interaction reaches the server.
    assert.equal((await post(app, redeem, replacement.token)).statusCode, 200)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(responses, [rewritten])
    assert.deepEqual(dms(), [])
    await replacement.press()
    assert.deepEqual(responses, [rewritten, { ...rewritten, url: replacement.responseUrl }])
    assert.equal(starts.length, 2)
    assert.equal(starts[1].loginRevision, revision)
    assert.match(starts[1].prompt, /first prompt/)
    await signedEvent(app, slackEvent("hi", "channel", "U2", { ts: "1700.410" }))
    assert.equal(starts.length, 3)
    assert.equal(starts[2].loginRevision, revision)

    const preferences = await app.inject({ method: "PATCH", url: "/api/integrations/slack/preferences",
      payload: { allowOrganization: false } })
    assert.equal(preferences.statusCode, 200)
    const { installation } = (await workspace.current())!
    const code = await workspace.messages.handle(installation, {
      message: { id: "relink", text: "link", metadata: {} }, sender: { id: "U2" },
      conversation: { id: "D1" }, signal: new AbortController().signal,
    }, true)
    assert.ok(typeof code === "string")
    const wrong = await app.inject({ method: "POST", url: "/api/integrations/slack/link",
      payload: { code: `U2.${"0".repeat(32)}`, allowTools: false } })
    assert.equal(wrong.statusCode, 400)
    assert.deepEqual(dms(), [])
    const relink = await app.inject({ method: "POST", url: "/api/integrations/slack/link",
      payload: { code: code.split("`")[1], allowTools: false } })
    assert.deepEqual(relink.json(), { ok: true, allowOrganization: false })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(dms(), [{
      channel: "U2", text: "✅ You’re successfully connected to Moyai.", unfurl_links: false, unfurl_media: false,
    }])
    assert.deepEqual(warned.mock.calls.map(call => call.arguments), [["Slack link confirmation failed"]])

    const { token: next } = await offer("U3")
    await offer("U4", "1700.200", "1700.200")
    const now = Date.now()
    const clock = t.mock.method(Date, "now", () => now + 300_001)
    try {
      assert.equal((await post(app, preview, next)).statusCode, 400)
      const expired = await post(app, redeem, next)
      assert.equal(expired.statusCode, 400)
      assert.deepEqual(expired.json(), invalidLink)
      await workspace.recover()
      assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
      assert.equal(starts.length, 3)
    } finally {
      clock.mock.restore()
    }
    await workspace.saveApp((await workspace.status()).revision, null)
    await workspace.saveApp(null, appCreds)
    await installOAuth(workspace)
    assert.equal((await post(app, redeem, next)).statusCode, 400)
  } finally {
    await workspace.close()
    await Promise.all([app.close(), unauthenticated.close()])
  }
})

async function pendingLink(t: import("node:test").TestContext, deliver?: () => Promise<void>) {
  const { store, workspace, turns, login, signIn, starts, makeWorkspace } = await setup()
  await signIn("first")
  const offers: string[] = []
  const receiver = new SlackWorkspace(store, config, turns, login, undefined, undefined, undefined,
    async () => assert.fail("Unexpected public delivery"),
    async (_, _target, text) => {
      if (text.includes("slack_profile_link=")) await deliver?.()
      offers.push(text)
    }, async () => {})
  const app = Fastify()
  registerSlackRoutes(app, config, receiver)
  t.after(async () => { await receiver.close(); await workspace.close(); await app.close() })
  const thread: object[] = []
  const slack = { ready: Promise.resolve() as Promise<unknown>, lost: "" }
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, args?: { user?: string; oldest?: string }) => {
    await slack.ready
    if (method === "conversations.replies" && slack.lost === (args?.oldest ? "later" : "earlier")) throw new Error("Slack timeout")
    return { ok: true, messages: thread, members: ["U1", "U2", "U3"], user: { id: args?.user, team_id: "T1" } }
  })
  const reply = (text: string, ts: string, user = "U2", bot_id?: string) =>
    thread.push({ type: "message", user, bot_id, text, ts, thread_ts: "1700.101" })
  const send = (text: string, ts: string) => signedEvent(app, slackEvent(text, "channel", "U2", { ts }))
  const confirm = async () => {
    const link = offers.findLast(text => text.includes("slack_profile_link="))?.match(/<([^>]+)>/)?.[1]
    assert.ok(link)
    const token = new URL(link).hash.split("=")[1]
    const result = await workspace.confirmProfileLink(token, user)
    await new Promise(resolve => setImmediate(resolve))
    return result.resuming
  }
  return { app, store, workspace, receiver, turns, offers, starts, send, reply, confirm, makeWorkspace, signIn, slack }
}

test("a resumed named mention uses the original bot and thread", async t => {
  const { store, receiver, workspace, starts, confirm } = await pendingLink(t)
  const announce = t.mock.method(workspace, "announceLink", () => {})
  const settings = (await receiver.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-1256", ownerId: user.id, name: "Docs Bot", harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const key = `slack:managed:${settings.installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    botUserId: "U42", appId: "A42", botToken: "test-managed", name: bot.name,
  }))
  const mention = slackEvent("check docs", "channel", "U2", { ts: "1700.102", threadTs: "1700.101" })
  await receiver.handleEvent({
    ...mention, api_app_id: "A42", event: { ...mention.event, text: "<@U42> check docs" },
  }, settings, bot.id)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await confirm(), true)
  // The confirmation is addressed to the bot's own app, which offered the link.
  assert.deepEqual(announce.mock.calls.map(call => call.arguments), [[settings.installation, "U2", undefined, bot.id]])
  assert.equal(starts.length, 1)
  assert.equal(starts[0].message?.source.threadTs, "1700.101")
  assert.equal(starts[0].message?.source.botUserId, "U42")
  assert.equal((await store.getSession(starts[0].sessionId))?.botId, bot.id)
})

test("a managed bot's link confirmation is delivered by its own app, or not at all", async t => {
  const { store, workspace, delivered } = await setup()
  t.after(() => workspace.close())
  const settings = (await workspace.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-4242", ownerId: user.id, name: "Docs Bot", harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const box = new SecretBox(config.sessionSecret)
  const key = `slack:managed:${settings.installation}:${bot.id}`
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    botUserId: "U42", appId: "A42", signingSecret: "s", botToken: "test-managed", name: bot.name,
  }))
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
  workspace.announceLink(settings.installation, "U2", undefined, bot.id)
  await settle()
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].botToken, "test-managed")
  assert.deepEqual(delivered[0].target, { channel: "U2", senderId: "U2" })
  assert.match(delivered[0].text, /successfully connected/)
  // Without the bot's app the confirmation is skipped, never sent by the workspace app.
  await store.updateGatewayGrant(key, async () => null)
  workspace.announceLink(settings.installation, "U2", undefined, bot.id)
  await settle()
  assert.equal(delivered.length, 1)
  // A link the workspace app offered still confirms through it.
  workspace.announceLink(settings.installation, "U2")
  await settle()
  assert.equal(delivered.at(-1)?.botToken, "bot-oauth-token")
})

test("only the latest Slack task resumes when mentions finish out of order", async t => {
  const { send, confirm, starts, store } = await pendingLink(t)
  await send("first", "1700000000.000001")
  await send("/review the patch", "1700000000.000003")
  await send("late arrival", "1700000000.000002")
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
  assert.equal(await confirm(), true)
  assert.deepEqual(starts.map(turn => turn.prompt), ["/review the patch"])
  assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
})

test("a held task keeps its link preview, and its first turn reads what was added under it", async t => {
  const { app, confirm, starts, reply, slack } = await pendingLink(t)
  const decisions = t.mock.method(console, "info", () => {})
  const event = (text: string, ts: string, type?: string) => slackEvent(text, "channel", "U2", { ts, type, threadTs: type && "1700.101" })
  const mention = event("review https://example.com/pull/1", "1700.101")
  const preview = { ...mention.event, type: "message", subtype: "message_changed", message: mention.event, previous_message: mention.event }
  await signedEvent(app, mention)
  await signedEvent(app, { type: "event_callback", team_id: "T1", event_id: randomUUID(), event: preview })
  for (const [text, ts, sender, app] of [["earlier", "1700.100"], [mention.event.text, "1700.101"], ["!model gpt-5", "1700.102"],
    ["teammate", "1700.103", "U3"], ["relayed", "1700.104", "U2", "B9"], ["also the tests", "1700.105"]]) reply(text, ts, sender, app)
  let read!: () => void
  slack.ready = new Promise<void>(resolve => { read = resolve })
  assert.equal(await confirm(), true)
  await signedEvent(app, event("after linking", "1700.106", "message"))
  read()
  for (let wait = 0; wait < 200 && starts.length < 2; wait++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(starts.map(turn => turn.prompt.split("\n")), [[
    "In this Slack thread (quoted context only)",
    "Exception: U2 sent the lines marked >+ after the request below. They add to it.",
    '> [1700.100] U2  "earlier"', '>+ [1700.102] U2  "!model gpt-5"', '> [1700.103] U3  "teammate"',
    '> [1700.104] U2  "relayed"', '>+ [1700.105] U2  "also the tests"',
    "", "review https://example.com/pull/1",
  ], ["after linking"]])
  const output = decisions.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"stored","slack.reason":"waiting_for_link"'))
  assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"unchanged_message"'))
  assert.ok(output.includes('"slack.disposition":"lease_acquired","slack.reason":"link_confirmed"'))
  assert.ok(!output.includes('"slack.disposition":"cancelled","slack.reason":"edit_or_delete"'))
})

for (const command of ["!model", "allow <@U3>", "!flag bad answer", "!feedback bad answer", "switch to Codex", "sleep"]) {
  test(`linking after "${command}" asks for a resend and supersedes an older task`, async t => {
    const { send, confirm, offers, starts, store } = await pendingLink(t)
    await send("first", "1700.101")
    await send(command, "1700.103")
    await send("late arrival", "1700.102")
    assert.match(offers.at(-1)!, /Send your command again/)
    assert.equal(await confirm(), false)
    assert.deepEqual(starts, [])
    assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
  })
}

for (const subtype of ["message_changed", "message_deleted"]) {
  test(`a signed ${subtype} withdraws a task before profile confirmation`, async t => {
    const { app, send, confirm, starts, store } = await pendingLink(t)
    const decisions = t.mock.method(console, "info", () => {})
    await send("older", "1700.100")
    const mention = slackEvent("original", "channel", "U2", { ts: "1700.101" })
    await signedEvent(app, mention)
    const change = subtype === "message_changed" ? { message: { ...mention.event, text: "edited" }, previous_message: mention.event }
      : { deleted_ts: mention.event.ts }
    await signedEvent(app, { ...mention, event_id: randomUUID(), event: { ...mention.event, type: "message", subtype, ...change } })
    await signedEvent(app, mention)
    assert.equal(await confirm(), false)
    assert.deepEqual(starts, [])
    assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
    const output = decisions.mock.calls.map(call => String(call.arguments[0])).join("\n")
    assert.ok(output.includes('"slack.disposition":"cancelled","slack.reason":"link_ticket_superseded"'))
    assert.ok(output.includes('"slack.disposition":"cancelled","slack.reason":"edit_or_delete"'))
    assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"link_ticket_unavailable"'))
  })
}

test("a deletion during resumed session creation stops the turn", async t => {
  const { app, send, confirm, turns, starts } = await pendingLink(t)
  let stopped!: () => void
  const withdrawal = new Promise<void>(resolve => { stopped = resolve })
  const decisions = t.mock.method(console, "info", (line: string) => {
    if (line.includes('"slack.reason":"withdrawn"')) stopped()
  })
  const create = turns.createSession
  turns.createSession = async params => {
    const mention = slackEvent("original", "channel", "U2", { ts: "1700.101" })
    const event = { ...mention.event, type: "message", subtype: "message_deleted", previous_message: mention.event }
    await signedEvent(app, { ...mention, event })
    return create(params)
  }
  await send("original", "1700.101")
  assert.equal(await confirm(), true)
  await Promise.race([withdrawal, new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error("No dispatch withdrawal decision")), 2_000).unref()
  })])
  assert.deepEqual(starts, [])
  const output = decisions.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"cancelled","slack.reason":"withdrawn"'))
  assert.ok(!output.includes('"slack.reason":"no_turn"'))
})

test("a failed profile-link notice falls back without reporting a failed dispatch", async t => {
  const privateError = randomUUID()
  const { send, offers } = await pendingLink(t, async () => {
    throw new TypeError(privateError)
  })
  const info = t.mock.method(console, "info", () => {})
  const warn = t.mock.method(console, "warn", () => {})
  await send("resume", "1700.101")
  const output = info.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"handled","slack.reason":"link_offer_fallback"'))
  assert.ok(output.includes('"error.type":"TypeError"'))
  assert.ok(output.includes('"slack.disposition":"notice_sent","slack.reason":"sender_unlinked"'))
  assert.ok(!output.includes(privateError))
  assert.ok(!warn.mock.calls.some(call => String(call.arguments[0]).includes('"slack.reason":"dispatch_error"')))
  assert.equal(offers.length, 1)
})

test("profile-link decisions are discarded when the enclosing grant update fails", async t => {
  const { send, confirm, store } = await pendingLink(t)
  const info = t.mock.method(console, "info", () => {})
  await send("first", "1700.101")
  const update = store.updateGatewayGrant.bind(store)
  let abort = true
  t.mock.method(store, "updateGatewayGrant", async (key: string, change: Parameters<typeof update>[1]) => {
    if (!key.startsWith("slack:sender:") || !abort) return update(key, change)
    await update(key, async (raw, tx) => {
      await change(raw, tx)
      throw new Error("grant update failed")
    })
  })
  await send("newer", "1700.102")
  const output = () => info.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(!output().includes('"slack.reason":"link_ticket_superseded"'))
  assert.ok(output().includes('"slack.reason":"link_offer_fallback"'))
  await assert.rejects(confirm(), /grant update failed/)
  assert.ok(!output().includes('"slack.reason":"link_ticket_unavailable"'))
  abort = false
  assert.equal(await confirm(), false)
  assert.ok(output().includes('"slack.reason":"link_ticket_unavailable"'))
})

test("failing to deliver the latest link notice withdraws its held task", async t => {
  let reject = false
  const { send, confirm, starts, store } = await pendingLink(t, async () => {
    if (reject) throw new WebAPIPlatformError({ ok: false, error: "user_not_in_channel" })
  })
  const info = t.mock.method(console, "info", () => {})
  await send("first", "1700.101")
  reject = true
  await send("never delivered", "1700.102")
  assert.equal(await confirm(), false)
  assert.deepEqual(starts, [])
  assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
  const output = info.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"handled","slack.reason":"link_notice_rejected"'))
  assert.ok(output.includes('"slack.disposition":"cancelled","slack.reason":"link_offer_withdrawn"'))
  assert.ok(!output.includes("user_not_in_channel"))
})

for (const [kind, error] of [
  ["a request timeout", new WebAPIRequestError(new Error("timed out"))],
  ["a server HTTP error", new WebAPIHTTPError(503, "Service unavailable", {})],
  ["an internal Slack error", new WebAPIPlatformError({ ok: false, error: "internal_error" })],
] as const) {
  test(`an uncertain link notice delivery keeps the latest task after ${kind}`, async t => {
    let fail = false
    const { send, confirm, starts, store } = await pendingLink(t, async () => {
      if (fail) throw error
    })
    const info = t.mock.method(console, "info", () => {})
    await send("first", "1700.101")
    fail = true
    await send("latest", "1700.102")
    assert.equal(await confirm(), true)
    assert.deepEqual(starts.map(start => start.operationKey), ["C1:1700.102"])
    assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
    const output = info.mock.calls.map(call => String(call.arguments[0])).join("\n")
    assert.ok(output.includes('"slack.disposition":"handled","slack.reason":"link_notice_uncertain"'))
    assert.ok(!output.includes('"slack.reason":"link_offer_withdrawn"'))
  })
}

for (const edit of ["remove", "replace", "reorder"] as const) {
  test(`an attachment ${edit} is checked before resuming a held task`, async t => {
    const { app, confirm, starts } = await pendingLink(t)
    const files = [{ id: "F123", name: "first.txt" }, { id: "F456", name: "second.txt" }]
    const mention = slackEvent("review the files", "channel", "U2", { ts: "1700.101" })
    const previous = { ...mention.event, files }
    await signedEvent(app, { ...mention, event: previous })
    const updated = edit === "remove" ? undefined : edit === "replace"
      ? [files[0], { id: "F789", name: "replacement.txt" }] : [files[1], files[0]]
    const event = {
      ...mention.event, type: "message", subtype: "message_changed",
      message: { ...previous, files: updated }, previous_message: previous,
    }
    await signedEvent(app, { ...mention, event_id: randomUUID(), event })
    assert.equal(await confirm(), edit === "reorder")
    assert.equal(starts.length, edit === "reorder" ? 1 : 0)
  })
}

for (const when of ["after receipt", "before reserving", "after claim"] as const) {
  test(`a task uses the current linked profile when linking ${when}`, async t => {
    const { send, confirm, starts, receiver, workspace, store } = await pendingLink(t)
    const info = t.mock.method(console, "info", () => {})
    const { installation } = (await receiver.current())!
    const nextTick = () => new Promise(resolve => setImmediate(resolve))
    if (when === "after claim") {
      await send("resume", "1700.101")
      const handle = workspace.messages.handle.bind(workspace.messages)
      const mock = t.mock.method(workspace.messages, "handle", async (...args: Parameters<typeof handle>) => {
        mock.mock.restore()
        const code = await handle(installation, {
          message: { id: "relink", text: "link", metadata: {} }, sender: { id: "U2" },
          conversation: { id: "D1" }, signal: new AbortController().signal,
        }, true)
        assert.ok(typeof code === "string")
        await workspace.messages.link(installation, code.split("`")[1], user, false)
        return handle(...args)
      })
      assert.equal(await confirm(), true)
    } else {
      const issue = receiver.messages.issueProfileLink.bind(receiver.messages)
      const { nonce } = (await issue(installation, "U2", Date.now() + 60_000))!
      const link = () => receiver.messages.confirmProfileLink(installation, "U2", nonce, user)
      if (when === "after receipt") {
        const senderKey = `slack:sender:${installation}:U2`
        const incoming = `slack:incoming:${installation}:C1:1700.101`
        const get = store.getGatewayGrant.bind(store)
        const mock = t.mock.method(store, "getGatewayGrant", async (key: string) => {
          if (key === senderKey && await get(incoming)) {
            mock.mock.restore()
            await link()
          }
          return get(key)
        })
      } else {
        t.mock.method(receiver.messages, "issueProfileLink", async (...args: Parameters<typeof issue>) => {
          await link()
          return issue(...args)
        })
      }
      await send("resume", "1700.101")
    }
    await nextTick()
    assert.deepEqual(starts.map(start => start.operationKey), ["C1:1700.101"])
    assert.ok(info.mock.calls.some(call => String(call.arguments[0]).includes('"slack.disposition":"handled","slack.reason":"profile_refreshed"')))
  })
}

test("unlinking after confirmation cancels a held task even if the sender relinks", async t => {
  const { send, confirm, starts, receiver, workspace, store, signIn } = await pendingLink(t)
  const { installation } = (await receiver.current())!
  await send("do not resume", "1700.101")
  const dm = (text: string) => ({
    message: { id: text, text, metadata: {} }, sender: { id: "U2" },
    conversation: { id: "D1" }, signal: new AbortController().signal,
  })
  const handle = workspace.messages.handle.bind(workspace.messages)
  const mock = t.mock.method(workspace.messages, "handle", async (...args: Parameters<typeof handle>) => {
    mock.mock.restore()
    assert.match(String(await handle(installation, dm("unlink"), true)), /unlinked/)
    return handle(...args)
  })
  assert.equal(await confirm(), true)
  assert.deepEqual(starts, [])

  const code = await handle(installation, dm("link"), true)
  assert.ok(typeof code === "string")
  await workspace.messages.link(installation, code.split("`")[1], user, false)
  const afterLease = Date.now() + 61_000
  t.mock.method(Date, "now", () => afterLease)
  await signIn("first")
  await receiver.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts, [])
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
})

test("recovery expires a resumed task at its original link deadline", async t => {
  const { send, confirm, starts, store, receiver, turns, signIn } = await pendingLink(t)
  const info = t.mock.method(console, "info", () => {})
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  await send("do not resume after expiry", "1700.101")
  now += 290_000
  await signIn("first")
  const start = t.mock.method(turns, "startTurn", async () => { throw new Error("temporary failure") })
  assert.equal(await confirm(), true)
  assert.equal(start.mock.callCount(), 1)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
  start.mock.restore()

  now += 11_000
  await receiver.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
  now += 60_000
  await receiver.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts, [])
  assert.ok(info.mock.calls.some(call => String(call.arguments[0]).includes('"slack.disposition":"cancelled","slack.reason":"link_wait_expired"')))
})

test("a failed post-link turn stays in the inbox for one recovery on another replica", async t => {
  const { send, reply, confirm, store, turns, starts, makeWorkspace, signIn } = await pendingLink(t)
  const replica = makeWorkspace()
  t.after(() => replica.close())
  await send("resume", "1700.101")
  reply("follow up", "1700.102")
  const start = turns.startTurn
  turns.startTurn = async () => { throw new Error("temporary failure") }
  t.mock.method(console, "warn", () => {})
  assert.equal(await confirm(), true)
  assert.equal(starts.length, 0)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
  turns.startTurn = start
  const afterLease = Date.now() + 61_000
  t.mock.method(Date, "now", () => afterLease)
  await signIn("first")
  await replica.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts.map(turn => turn.prompt.split("\n").slice(2)), [['>+ [1700.102] U2  "follow up"', "", "resume"]])
  assert.deepEqual(await store.listGatewayGrants("slack:incoming:"), [])
})

for (const [lost, read] of [["earlier", ["Partial history · earliest visible timestamp 1700.102", '>+ [1700.102] U2  "follow up"']],
  ["later", ["Other Slack messages unavailable."]]] as const) {
  test(`a held task starts when Slack cannot return the ${lost} part of its thread`, async t => {
    const { send, reply, confirm, starts, slack } = await pendingLink(t)
    await send("resume", "1700.101")
    reply("follow up", "1700.102")
    slack.lost = lost
    assert.equal(await confirm(), true)
    assert.deepEqual(starts.map(turn => turn.prompt.split("\n").slice(-read.length - 2)), [[...read, "", "resume"]])
  })
}

test("signed mentions survive logout, restart, expiry and refresh without another Slack link", async t => {
  const { workspace, store, send, starts, delivered, makeWorkspace } = await setup()
  const { installation } = (await workspace.current())!
  const login = new GatewayLogin(config, store)
  let now = Date.now()
  let rejected = false
  let refreshes = 0
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const issuer = login.root
    if (url === issuer + "/.well-known/litellm-cli-auth") return Response.json({
      issuer, resource: issuer, authorization_endpoint: issuer + "/authorize",
      dpop_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"],
    })
    if (url === issuer + "/register") return Response.json({ client_id: "example-client" })
    assert.equal(url, issuer + "/token")
    if ((init?.body as URLSearchParams).get("grant_type") === "refresh_token") {
      refreshes++
      if (rejected) return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    return Response.json({
      token_type: "DPoP", access_token: "example-access", refresh_token: "example-refresh",
      expires_in: 600, user_id: "example-member", team_id: "example-team",
    })
  })
  const signIn = async () => {
    const { url, flow } = await login.begin()
    return login.finish(flow, new URL(url).searchParams.get("state"), "example-code")
  }
  const cookie = await signIn()
  const account = await login.identify(cookie)
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await workspace.messages.link(installation, code, account, true)
  const id = await workspace.messages.profileId(installation, "U2")
  assert.ok(id)
  await login.logout(cookie)
  await assert.rejects(login.identify(cookie), SignInRequired)
  await workspace.close()

  const replica = makeWorkspace()
  const app = Fastify()
  registerSlackRoutes(app, config, replica)
  t.after(async () => { await app.close(); await replica.close() })
  const mention = (text: string) => signedEvent(app, slackEvent(text, "channel"))
  await mention("after logout")
  now += 90 * 86400 * 1000
  await mention("after expiry")
  assert.equal(refreshes, 1)
  assert.deepEqual(starts.map(turn => turn.prompt), ["after logout", "after expiry"])
  assert.ok(starts.every(turn => turn.userId === account.id && turn.teamId === account.teamId))
  await assert.rejects(login.identify(cookie), SignInRequired)

  rejected = true
  now += 86400 * 1000
  const decisions = t.mock.method(console, "info", () => {})
  await mention("provider rejected renewal")
  assert.match(delivered.at(-1)!.text, /still linked.*sign in to Moyai.*#slack_sign_in=/i)
  assert.ok(decisions.mock.calls.some(({ arguments: args }) =>
    String(args[0]).includes('"slack.disposition":"notice_sent","slack.reason":"needs_sign_in"')))
  assert.equal(await replica.messages.isLinked(installation, account.id), true)
  assert.equal(await replica.messages.profile(installation, "U2"), undefined)
  assert.equal(await replica.messages.issueProfileLink(installation, "U2", now + 60_000), undefined)
  await mention("still waiting")
  assert.equal(refreshes, 2)
  assert.equal(starts.length, 2)

  await signIn()
  await mention("back")
  assert.equal(starts.at(-1)?.prompt, "back")
  assert.equal(await replica.messages.profileId(installation, "U2"), id)
  await signedEvent(app, slackEvent("unlink"))
  await signIn()
  await mention("after unlink")
  assert.equal(starts.length, 3)
  assert.equal(await replica.messages.isLinked(installation, account.id), false)
})

test("only the original linked Slack sender gets a DM after signing back in", async t => {
  const { workspace, send, link, signIn, login, store, delivered, starts, makeWorkspace } = await setup()
  const replica = makeWorkspace()
  const app = Fastify()
  const unauthenticated = Fastify()
  registerSlackRoutes(app, { ...config, authMode: "dev" }, replica)
  registerSlackRoutes(unauthenticated, config, workspace)
  t.after(async () => { await app.close(); await unauthenticated.close(); await workspace.close(); await replica.close() })
  const endpoint = "/api/integrations/slack/sign-in"
  const confirm = (token: string, identity = user) => app.inject({
    method: "POST", url: endpoint, payload: { token },
    headers: { authorization: `Bearer ${signSessionToken({ ...identity, email: "member@example.test", name: "Member", role: "member" }, config.sessionSecret)}` },
  })
  const prompt = async () => {
    const text = await send(slackEvent("yo", "channel"))
    const href = formatSlackReply(text!).match(/<([^|]+)\|Sign in to Moyai>/)?.[1]
    assert.ok(href)
    assert.match(text!, /then send your message again/)
    const url = new URL(href)
    assert.equal(url.origin, config.publicUrl)
    assert.equal(url.search, "")
    const token = new URLSearchParams(url.hash.slice(1)).get("slack_sign_in")
    assert.ok(token)
    return token
  }
  const connect = async () => link((await send(slackEvent("link")))!.split("`")[1], true)
  await signIn("first")
  await connect()
  await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
    user, revision: "first", expires: 0, awaitingSignIn: true,
  }))
  const token = await prompt()
  const stale = await prompt()
  assert.equal((await unauthenticated.inject({ method: "POST", url: endpoint, payload: { token } })).statusCode, 401)
  assert.equal((await confirm(token)).statusCode, 403)
  await signIn("second")
  assert.equal((await confirm(token, { ...user, id: "someone-else" })).statusCode, 403)
  assert.equal((await confirm(token, { ...user, teamId: "other-team" })).statusCode, 403)
  assert.equal((await confirm("invalid")).statusCode, 400)
  const dms = () => delivered.filter(reply => reply.target.channel === "U2")
  assert.equal(dms().length, 0)
  const results = await Promise.all([confirm(token), confirm(token)])
  assert.deepEqual(results.map(result => result.statusCode), [200, 200])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dms().length, 1)
  assert.match(dms()[0].text, /successfully signed in.*resend/i)
  assert.equal(dms()[0].target.threadTs, undefined)
  await connect()
  assert.equal((await confirm(stale)).statusCode, 403)
  const later = Date.now() + 301_000
  t.mock.method(Date, "now", () => later)
  assert.equal((await confirm(token)).statusCode, 400)
  assert.equal(dms().length, 1)
  assert.equal(starts.length, 0)
})

test("signing back in rewrites the private prompt in place and starts the held message", async t => {
  t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true, messages: [] }))
  const { workspace, send, link, signIn, login, store, delivered, responses, starts } = await setup()
  const app = Fastify()
  registerSlackRoutes(app, { ...config, authMode: "dev" }, workspace)
  t.after(async () => { await app.close(); await workspace.close() })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], true)
  const mention = async (text: string, ts: string) => {
    await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
      user, revision: "first", expires: 0, awaitingSignIn: true,
    }))
    await signedEvent(app, slackEvent(text, "channel", "U2", { ts }))
    const prompt = delivered.at(-1)!
    const [section, actions] = prompt.blocks as [{ text: { text: string } }, { block_id: string; elements: { url: string }[] }]
    assert.deepEqual(prompt.target, { channel: "C1", threadTs: ts, senderId: "U2" })
    assert.match(section.text.text, /Sign in to Moyai with the same account, and I’ll pick up your message/)
    const responseUrl = `https://hooks.slack.com/actions/T1/${ts}/prompt`
    return {
      responseUrl,
      press: () => postInteraction(app, {
        type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, response_url: responseUrl,
        actions: [{ type: "button", block_id: actions.block_id, action_id: "sign_in" }],
      }),
      confirm: async () => {
        const result = await app.inject({
          method: "POST", url: "/api/integrations/slack/sign-in",
          payload: { token: new URLSearchParams(new URL(actions.elements[0].url).hash.slice(1)).get("slack_sign_in") },
          headers: { authorization: `Bearer ${signSessionToken({ ...user, email: "member@example.test", name: "Member", role: "member" }, config.sessionSecret)}` },
        })
        await new Promise(resolve => setImmediate(resolve))
        return result
      },
    }
  }
  const dms = () => delivered.filter(reply => reply.target.channel === "U2")

  const first = await mention("u up", "1700.555")
  assert.equal((await first.press()).statusCode, 200)
  await signIn("second")
  t.mock.method(SlackInbox.prototype, "resume", async () => { throw new Error("database unavailable") }, { times: 1 })
  assert.equal((await first.confirm()).statusCode, 500)
  assert.equal(starts.length + responses.length, 0)
  assert.deepEqual((await first.confirm()).json(), { ok: true, resuming: true })
  const rewritten = { url: first.responseUrl, text: "✅ You’ve successfully signed in to Moyai. Picking up your message now.", replace: true }
  assert.deepEqual(responses, [rewritten])
  assert.match(starts[0].prompt, /u up/)
  assert.deepEqual((await first.confirm()).json(), { ok: true, resuming: true })
  assert.equal(starts.length, 1)
  assert.deepEqual(responses, [rewritten])
  assert.equal(dms().length, 0)

  // The press can reach Moyai after the browser has confirmed. Another prompt's press is never used for it.
  await (await mention("another message", "1700.666")).press()
  const late = await mention("check status", "1700.777")
  await signIn("third")
  assert.deepEqual((await late.confirm()).json(), { ok: true, resuming: true })
  assert.deepEqual(dms().map(reply => reply.text), [rewritten.text])
  assert.equal(starts.length, 2)
  await late.press()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(responses, [rewritten, { ...rewritten, url: late.responseUrl }])

  // The profile is linked again just after the confirmation checked it: the held message stays put.
  const relinked = await mention("relinked meanwhile", "1700.999")
  await signIn("fourth")
  const write = store.updateGatewayGrant.bind(store)
  const writes = t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof write>) => {
    if (args[0].includes(":sender:")) {
      writes.mock.restore()
      await link((await send(slackEvent("link")))!.split("`")[1], true)
    }
    return write(...args)
  })
  assert.equal((await relinked.confirm()).statusCode, 400)
  assert.equal(starts.length, 2)
})

test("a rewritten prompt is posted to Slack only and replaces the button with the text", async t => {
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("ok"))
  await respondToInteraction("https://elsewhere.example/actions/T1/9/abc?next=1", "Signed in", true)
  const [url, request] = fetched.mock.calls[0].arguments
  assert.equal(url, "https://hooks.slack.com/actions/T1/9/abc")
  assert.deepEqual(JSON.parse(String(request?.body)), {
    replace_original: true, text: "Signed in", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Signed in" } }],
  })
  fetched.mock.mockImplementation(async () => new Response("expired_url", { status: 404 }))
  await assert.rejects(respondToInteraction("https://hooks.slack.com/actions/T1/9/abc", "Signed in"), /404/)
})

test("a mention explains a lapsed sign-in and heals the link after a team switch", async t => {
  const { workspace, store, send, starts, delivered } = await setup()
  const { installation } = (await workspace.current())!
  const login = new GatewayLogin(config, store)
  let now = Date.now()
  let team = "team-one"
  let rejected = false
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const issuer = login.root
    if (url === issuer + "/.well-known/litellm-cli-auth") return Response.json({
      issuer, resource: issuer, authorization_endpoint: issuer + "/authorize",
      dpop_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"],
    })
    if (url === issuer + "/register") return Response.json({ client_id: "example-client" })
    assert.equal(url, issuer + "/token")
    if (rejected && (init?.body as URLSearchParams).get("grant_type") === "refresh_token") {
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    return Response.json({
      token_type: "DPoP", access_token: "example-access", refresh_token: "example-refresh",
      expires_in: 600, user_id: "example-member", team_id: team,
    })
  })
  const signIn = async () => {
    const { url, flow } = await login.begin()
    return login.finish(flow, new URL(url).searchParams.get("state"), "example-code")
  }
  const first = await login.identify(await signIn())
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await workspace.messages.link(installation, code, first, true)

  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(async () => { await app.close(); await workspace.close() })
  const mention = (text: string) => signedEvent(app, slackEvent(text, "channel"))

  await mention("works")
  assert.equal(starts.length, 1)

  const info = t.mock.method(console, "info", () => {})
  const decisions = () => info.mock.calls.map(call => String(call.arguments[0]))

  // The gateway rejects the next renewal. The reply still asks for a sign-in,
  // but now says when the sign-in was and why it stopped working.
  rejected = true
  now += 550_000
  await mention("lapsed")
  assert.equal(starts.length, 1)
  assert.match(delivered.at(-1)!.text, /still linked/i)
  assert.match(delivered.at(-1)!.text, /stopped working because the gateway ended it on \d{4}-\d{2}-\d{2}\..*#slack_sign_in=/)
  assert.ok(decisions().some(line => line.includes('"slack.disposition":"notice_sent","slack.reason":"needs_sign_in"')))

  // The user does what the message says, but their default team changed, which
  // lands the sign-in on a new team-scoped account. The next mention heals the
  // link to it instead of asking to sign in forever.
  rejected = false
  team = "team-two"
  const second = await login.identify(await signIn())
  assert.notEqual(second.id, first.id)
  info.mock.resetCalls()
  await mention("after team switch")
  assert.equal(starts.length, 2)
  assert.equal(starts.at(-1)?.userId, second.id)
  assert.equal(starts.at(-1)?.teamId, "team-two")
  assert.ok(decisions().some(line => line.includes('"slack.disposition":"handled","slack.reason":"profile_refreshed"')))
  assert.ok(decisions().some(line => line.includes('"slack.disposition":"admitted","slack.reason":"turn_queued"')))

  // The healed link keeps working without another heal or re-link.
  info.mock.resetCalls()
  await mention("again")
  assert.equal(starts.length, 3)
  assert.equal(starts.at(-1)?.userId, second.id)
  assert.ok(!decisions().some(line => line.includes('"slack.reason":"profile_refreshed"')))

  // The sign-in lapses again and this time lands back on the first team. Opening
  // the private link confirms it: the browser heals the link as a mention does.
  rejected = true
  now += 550_000
  await mention("lapsed again")
  const token = delivered.at(-1)!.text.match(/slack_sign_in=([\w.-]+)/)![1]
  rejected = false
  team = "team-one"
  const third = await login.identify(await signIn())
  const refused = /linked to your Slack profile/
  // Another account's request heals the link just after this confirmation first reads
  // it. That request is refused, and the person's own confirmation still succeeds.
  const readGrant = store.getGatewayGrant.bind(store)
  const reads = t.mock.method(store, "getGatewayGrant", async (key: string) => {
    const row = await readGrant(key)
    reads.mock.restore()
    await assert.rejects(workspace.messages.confirmSignIn(installation, token, { id: "someone-else", teamId: "team-one" }), refused)
    return row
  })
  assert.equal((await workspace.messages.confirmSignIn(installation, token, third)).senderId, "U2")
  await mention("after confirming")
  assert.equal(starts.length, 4)
  assert.equal(starts.at(-1)?.teamId, "team-one")

  // A working link never moves: a newer sign-in under another team cannot take it over.
  team = "team-two"
  const other = await login.identify(await signIn())
  await assert.rejects(workspace.messages.confirmSignIn(installation, token, other), refused)
  await mention("still the first team")
  assert.equal(starts.at(-1)?.teamId, "team-one")

  // The first team's sign-in lapses once more. The confirmation heals the link while
  // a mention is about to do the same: the mention still runs instead of asking again.
  rejected = true
  now += 550_000
  await mention("lapsed a third time")
  const latest = delivered.at(-1)!.text.match(/slack_sign_in=([\w.-]+)/)![1]
  rejected = false
  const writeGrant = store.updateGatewayGrant.bind(store)
  const writes = t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof writeGrant>) => {
    if (args[0].includes(":sender:")) {
      writes.mock.restore()
      assert.equal((await workspace.messages.confirmSignIn(installation, latest, other)).senderId, "U2")
    }
    return writeGrant(...args)
  })
  await mention("racing the confirmation")
  assert.equal(starts.at(-1)?.teamId, "team-two")
})

test("signed Slack requests distinguish an expired sign-in from an account replaced in flight", async t => {
  const { send, link, starts, delivered, signIn, workspace, store } = await setup()
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(async () => { await app.close(); await workspace.close() })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const root = "1700.101"
  await signedEvent(app, slackEvent("start", "channel", "U2", { ts: root }))
  await store.updateGatewayGrant(user.id, async () => null)
  delivered.length = 0
  await signedEvent(app, slackEvent("aside", "channel", "U2", { ts: "1700.102", threadTs: root, type: "message" }))
  assert.equal(delivered.length, 0)
  await signedEvent(app, slackEvent("hi", "im", "U2", { ts: "1700.103" }))
  assert.match(delivered[0]?.text, /direct message/)

  const old = await workspace.messages.profileId((await workspace.current())!.installation, "U2")
  assert.ok(old)
  await signIn("second")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  delivered.length = 0
  t.mock.method(workspace.messages, "profileId", async () => old, { times: 1 })
  await signedEvent(app, slackEvent("stale request", "channel", "U2", { ts: "1700.104" }))
  assert.deepEqual(delivered, [])
  assert.deepEqual(starts.map(turn => turn.prompt), ["start"])
})

for (const when of ["before", "after"] as const) {
  test(`a signed Slack message reports an unlink ${when} the final profile read`, async t => {
    const { send, link, starts, signIn, workspace } = await setup()
    const app = Fastify()
    registerSlackRoutes(app, config, workspace)
    t.after(async () => { await app.close(); await workspace.close() })
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)

    const read = workspace.messages.profileId.bind(workspace.messages)
    let reads = 0
    t.mock.method(workspace.messages, "profileId", async (...args: Parameters<typeof read>) => {
      const finalRead = ++reads === 2
      if (finalRead && when === "before") assert.match((await send(slackEvent("unlink")))!, /unlinked/)
      const id = await read(...args)
      if (finalRead && when === "after") assert.match((await send(slackEvent("unlink")))!, /unlinked/)
      return id
    })

    const info = t.mock.method(console, "info", () => {})
    const event = { ...slackEvent("do not start"), event_id: "EvUNLINK" }
    await signedEvent(app, event)
    assert.equal(reads, 2)
    assert.deepEqual(starts, [])
    const decisions = info.mock.calls.map(call => JSON.parse(String(call.arguments[0])))
      .filter(decision => decision.message === "Slack inbox decision")
      .filter(decision => decision["slack.event.id"] === event.event_id)
    assert.deepEqual(decisions.map(decision => decision["slack.reason"]), ["received", "received", "link_changed"])
    assert.equal(decisions.at(-1)?.["slack.disposition"], "ignored")
  })
}

test("a completed assistant response stays private when LiteLLM renewal becomes due", async () => {
  const { send, link, signIn, workspace } = await setup()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    assert.equal(await send(slackEvent("expire-renewal")), undefined)
  } finally {
    await workspace.close()
  }
})

test("refuses to save Slack credentials when MOYAI_SESSION_SECRET uses the public default", async () => {
  const store = new MemoryStore()
  const weakConfig = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "proxy",
    MOYAI_AUTH_PROXY_SECRET: "proxy-secret-that-is-at-least-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const sessions = new SessionOrchestrator(
    weakConfig, store, createSandboxProvider(weakConfig), createCheckpointStorage(weakConfig), new LiteLLMGateway(weakConfig),
  )
  const workspace = new SlackWorkspace(store, weakConfig, sessions)
  await assert.rejects(
    workspace.saveApp(null, appCreds),
    err => err instanceof WorkspaceError && err.statusCode === 503 && /MOYAI_SESSION_SECRET/.test(err.message),
  )
  assert.equal(await workspace.current(), null)
})

test("a restart never publishes a private result or repeats the same Slack turn", async () => {
  const store = new MemoryStore()
  const devConfig = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  let activeRun: { sessionId: string; runId: string } | undefined
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "running", modelId: devConfig.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      activeRun = { sessionId: params.sessionId, runId: run.id }
      return { run, deduplicated: false }
    },
  }
  const delivered: Array<{ channel: string; threadTs?: string; text: string }> = []
  const makeWorkspace = () => new SlackWorkspace(
    store,
    devConfig,
    turns,
    undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "oauth-bot-token" }),
    undefined,
    async (_botToken, target, text) => {
      delivered.push({ channel: target.channel, threadTs: target.threadTs, text })
    },
    undefined,
    async () => {},
  )
  const first = makeWorkspace()
  try {
    await first.saveApp(null, appCreds)
    await installOAuth(first)
    const { installation } = (await first.current())!
    await first.handleEvent(slackEvent("link"))
    const code = delivered.pop()!.text.split("`")[1]
    await first.messages.link(installation, code, { id: "user-dev", teamId: "team-default" }, false)
    const inFlight = first.handleEvent(slackEvent("run durable task", "channel", "U2", { ts: "1700.001" }))
    while (!activeRun) await new Promise(resolve => setTimeout(resolve, 5))
    await first.close()
    await inFlight
  } finally {
    await first.close()
  }

  // Worker finishes the turn while the server is down.
  await store.appendEvent(activeRun!.sessionId, activeRun!.runId, "assistant_message", { text: "recovered-answer" })

  const restarted = makeWorkspace()
  try {
    await restarted.handleEvent(slackEvent("run durable task", "channel", "U2", { ts: "1700.001" }))
    assert.deepEqual(delivered, [])
    assert.equal(starts.length, 1)
  } finally {
    await restarted.close()
  }
})

test("separate Slack threads get separate sessions while replies in one thread share a session", async () => {
  const { send, link, starts, signIn, workspace } = await setup()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    assert.equal(await send(slackEvent("thread one start", "channel", "U2", { ts: "1700.100" })), undefined)
    assert.equal(await send(slackEvent("thread one follow up", "channel", "U2", { ts: "1700.101", threadTs: "1700.100" })), undefined)
    assert.equal(await send(slackEvent("thread two start", "channel", "U2", { ts: "1700.200" })), undefined)
    assert.equal(await send(slackEvent("dm 1", "im", "U2", { ts: "1700.300" })), undefined)
    assert.equal(await send(slackEvent("dm 2", "im", "U2", { ts: "1700.301" })), undefined)
    assert.equal(await send(slackEvent("threaded dm", "im", "U2", { ts: "1700.302", threadTs: "1700.300", parentUserId: "U2" })), undefined)
    assert.equal(await send(slackEvent("existing explicit thread", "im", "U2", { ts: "1700.303", threadTs: "1700.300", parentUserId: "U1" })), undefined)
    assert.equal(starts[0].sessionId, starts[1].sessionId)
    assert.notEqual(starts[0].sessionId, starts[2].sessionId)
    assert.notEqual(starts[3].sessionId, starts[4].sessionId)
    assert.equal(starts[3].sessionId, starts[5].sessionId)
    assert.equal(starts[5].sessionId, starts[6].sessionId)
    assert.equal(starts[3].message?.source.threadTs, "1700.300")
    assert.equal(starts[4].message?.source.threadTs, "1700.301")
  } finally {
    await workspace.close()
  }
})

test("unthreaded web DM posts carry their session metadata", async t => {
  const post = t.mock.method(WebClient.prototype, "apiCall", async (method: string) =>
    method === "users.info" ? { ok: true, user: { real_name: "Owner" } } : { ok: true, ts: "1800.100" })
  await postWebMessage(new WebClient(), { channel: "D1", senderId: "U2" }, "From the web", "session")
  const sent = post.mock.calls.find(call => call.arguments[0] === "chat.postMessage")
  assert.ok(sent)
  const body = sent.arguments[1] as { username?: string; metadata?: unknown }
  assert.equal(body.username, "Owner")
  assert.deepEqual(body.metadata,
    { event_type: "moyai_session", event_payload: { session_id: "session" } })
})

test("a reply to a Moyai DM answer reuses its session and replies in the Slack thread", async t => {
  const root = "1800.100"
  const { send, link, signIn, starts, delivered, workspace, store, makeWorkspace } = await setup(
    undefined, undefined, undefined, config, undefined, undefined, root)
  const replica = makeWorkspace()
  const app = Fastify()
  t.after(async () => { await workspace.close(); await replica.close(); await app.close() })
  registerSlackRoutes(app, config, workspace)
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const log = t.mock.method(console, "info", (_line: string) => {})
  await send(slackEvent("start", "im", "U2", { ts: "1700.100" }))
  assert.equal(delivered.at(-1)?.text, "answer")
  assert.equal(delivered.at(-1)?.target.threadTs, "1700.100")
  // Simulate a legacy unthreaded DM session bound directly to the channel ID.
  const { installation } = (await workspace.current())!
  await workspace.messages.aliasConversation(installation, "U2", { userId: user.id, teamId: user.teamId }, "D1:1700.100", "D1", starts[0].sessionId)
  let failLookup = true
  const history = t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: { latest: string }) => {
    assert.equal(method, "conversations.history")
    assert.deepEqual(args, { channel: "D1", latest: args.latest, inclusive: true, limit: 1, include_all_metadata: true })
    if (args.latest === "1800.300" && failLookup) throw new Error("History unavailable")
    return { ok: true, messages: [{
      ts: args.latest, user: "U1",
      metadata: { event_type: "moyai_session", event_payload: { session_id: args.latest === "1800.200" ? "another-session" : starts[0].sessionId } },
    }] }
  })
  await send(slackEvent("follow up", "im", "U2", { ts: "1700.200", threadTs: root }))
  assert.equal(starts[1].sessionId, starts[0].sessionId)
  assert.equal(delivered.at(-1)?.target.threadTs, root)
  await send(slackEvent("another reply without parent metadata", "im", "U2", { ts: "1700.201", threadTs: root }))
  assert.equal(starts[2].sessionId, starts[0].sessionId)
  assert.equal(delivered.at(-1)?.target.threadTs, root)
  assert.equal(history.mock.callCount(), 1)
  await send(slackEvent("reply to another session", "im", "U2", { ts: "1800.201", threadTs: "1800.200", parentUserId: "U1" }))
  assert.notEqual(starts[3].sessionId, starts[0].sessionId)
  await signedEvent(app, slackEvent("reply when history fails", "im", "U2", { ts: "1800.301", threadTs: "1800.300", parentUserId: "U1" }))
  assert.equal(starts.length, 4)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
  failLookup = false
  const afterLease = Date.now() + 61_000
  t.mock.method(Date, "now", () => afterLease)
  await signIn("first")
  await replica.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts[4].sessionId, starts[0].sessionId)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
  const routes = log.mock.calls.map(call => JSON.parse(call.arguments[0]))
    .filter(line => line.message === "Slack session routing")
  assert.deepEqual(routes.map(line => [line["slack.routing.scope_key"], line["slack.routing.thread_ts_present"], line["slack.routing.session"]]), [
    ["D1:1700.100", false, "new"], [`D1:${root}`, true, "existing"], [`D1:${root}`, true, "existing"],
    ["D1:1800.200", true, "new"], ["D1:1800.300", true, "existing"],
  ])
})



test("a bare Slack mention opens a session and another tag resumes it", async () => {
  const { send, link, starts, signIn, workspace, store } = await setup()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const root = "1700.100"
    const ping = slackEvent("", "channel", "U2", { ts: root })
    ping.event.text = "<@U1>"
    assert.equal(await send(ping), undefined)
    await send(ping)
    await send(slackEvent("", "channel", "U2", { threadTs: root, ts: "1700.101" }))
    assert.deepEqual(starts.map(turn => turn.prompt), ["@Moyai", "@Moyai"])
    assert.equal(starts[0].sessionId, starts[1].sessionId)
    assert.equal((await store.listSessions()).length, 1)
  } finally {
    await workspace.close()
  }
})

test("an in-thread Slack mention starts with earlier thread context; other turns do not fetch it", async t => {
  const { send, link, starts, signIn, store, workspace } = await setup()
  const root = "1700.100"
  const ts = "1700.103"
  const calls = t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: { cursor?: string }) => {
    if (method === "users.info") return { ok: true, user: { name: "Sam" } }
    assert.equal(method, "conversations.replies")
    if (!args.cursor) {
      return {
        ok: true,
        messages: [{ ts: root, user: "U3", text: "The checkout test is flaky." }],
        response_metadata: { next_cursor: "next-page" },
      }
    }
    assert.equal(args.cursor, "next-page")
    return {
      ok: true,
      messages: [
        { ts: "1700.101", bot_id: "B1", username: "Build Bot", text: "Run 42 failed." },
        { ts: "1700.102", user: "U3", text: "x".repeat(8_000) + "truncated tail" },
        { ts, user: "U2", text: "<@U1> can you investigate?" },
        { ts: "1700.104", user: "U4", text: "Posted later" },
      ],
    }
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    await send(slackEvent("top level", "channel", "U2", { threadTs: "1700.010", ts: "1700.010" }))
    assert.equal(starts[0].prompt, "top level")
    assert.equal(calls.mock.callCount(), 0)

    await send(slackEvent("can you investigate?", "channel", "U2", { threadTs: root, ts }))
    assert.equal(calls.mock.callCount(), 3)
    const [, args] = calls.mock.calls[0].arguments as unknown[]
    assert.equal((args as { channel: string }).channel, "C1")
    assert.equal((args as { ts: string }).ts, root)
    assert.equal((args as { latest: string }).latest, ts)
    assert.match(starts[1].prompt, /\n\ncan you investigate\?$/)
    assert.match(starts[1].prompt, /^Earlier in this Slack thread \(quoted context only\)/)
    assert.match(starts[1].prompt, /Partial history/)
    assert.match(starts[1].prompt, /"Sam" \(U3\).*The checkout test is flaky\./)
    assert.match(starts[1].prompt, /Build Bot.*Run 42 failed\./)
    assert.match(starts[1].prompt, /x+…/)
    assert.doesNotMatch(starts[1].prompt, /<@U1>|Posted later|truncated tail/)
    assert.equal((await store.getSession(starts[1].sessionId))?.title, "Slack · can you investigate?")

    await send(slackEvent("follow up", "channel", "U2", { threadTs: root, ts: "1700.105", type: "message" }))
    await send(slackEvent("tagged follow up", "channel", "U2", { threadTs: root, ts: "1700.106" }))
    assert.equal(calls.mock.callCount(), 3)
    assert.deepEqual(starts.slice(2).map(turn => [turn.sessionId, turn.prompt]), [
      [starts[1].sessionId, "follow up"],
      [starts[1].sessionId, "tagged follow up"],
    ])
  } finally {
    await workspace.close()
  }
})

test("a Slack history error does not prevent a session from starting mid-thread", async t => {
  const { send, link, starts, signIn, workspace } = await setup()
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => {
    throw new Error("Slack history unavailable")
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    assert.equal(await send(slackEvent("start without context", "group", "U2", { threadTs: "1700.100", ts: "1700.101" })), undefined)
    assert.equal(calls.mock.callCount(), 1)
    assert.equal(starts[0].message?.text, "start without context")
    assert.match(starts[0].prompt, /Earlier Slack messages unavailable\./)
  } finally {
    await workspace.close()
  }
})

test("plain channel replies continue only the sender's existing Slack session", async t => {
  const { send, link, starts, delivered, signIn, workspace } = await setup()
  // U3 is linked but not a channel member, so default organization steering does not admit them.
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: { user?: string }) => {
    if (method === "users.info") return { ok: true, user: { id: args.user, team_id: "T1" } }
    return { ok: true, members: ["U1", "U2"] }
  })
  try {
    await signIn("first")
    for (const sender of ["U2", "U3"]) {
      const code = (await send(slackEvent("link", "im", sender)))!.split("`")[1]
      await link(code, false)
    }
    const root = "1700.100"
    const reply = (text: string, sender = "U2", threadTs = root, ts?: string) =>
      slackEvent(text, "group", sender, { type: "message", threadTs, ts })
    assert.equal(await send(slackEvent("unrelated top-level message", "group", "U2", { type: "message" })), undefined)
    assert.equal(await send(reply("before the mention")), undefined)
    assert.equal(await send(slackEvent("start here", "group", "U2", { ts: root })), undefined)
    assert.equal(await send(reply("unrelated thread", "U2", "1700.200")), undefined)
    assert.equal(await send(reply("different linked sender", "U3")), undefined)
    assert.equal(await send(reply("please continue")), undefined)
    assert.equal(await send(reply("also <@U1> continue", "U2", root, "1700.102")), undefined)
    assert.equal(await send(slackEvent("also continue", "group", "U2", { ts: "1700.102", threadTs: root })), undefined)
    assert.deepEqual(starts.map(turn => turn.prompt), ["start here", "please continue", "also continue"])
    assert.equal(new Set(starts.map(turn => turn.sessionId)).size, 1)
    assert.deepEqual(delivered.filter(({ target }) => target.channel === "C1"), [])
  } finally {
    await workspace.close()
  }
})

test("user-authored Slack broadcast and file-share replies continue the thread, unlike edits, deletions and bots", async () => {
  const { send, link, starts, delivered, signIn, workspace } = await setup()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const root = "1700.100"
    await send(slackEvent("start", "channel", "U2", { ts: root }))
    const reply = (subtype: string, botId?: string) =>
      slackEvent(subtype, "channel", "U2", { type: "message", threadTs: root, subtype, botId })
    for (const subtype of ["message_changed", "message_deleted", "bot_message"]) {
      assert.equal(await send(reply(subtype)), undefined)
    }
    assert.equal(await send(reply("file_share", "B1")), undefined)
    assert.equal(await send(reply("thread_broadcast")), undefined)
    assert.equal(await send(reply("file_share")), undefined)
    assert.deepEqual(starts.map(turn => turn.prompt), ["start", "thread_broadcast", "file_share"])
    assert.equal(new Set(starts.map(turn => turn.sessionId)).size, 1)
    assert.deepEqual(delivered.filter(({ target }) => target.channel === "C1"), [])
  } finally {
    await workspace.close()
  }
})

test("a plain reply on another Slack replica publishes status only after it queues", async t => {
  const statuses: Array<{ threadTs: string; status: string }> = []
  let resumeFollowUp!: () => void
  const pausedFollowUp = new Promise<void>(resolve => { resumeFollowUp = resolve })
  const { store, send, link, starts, delivered, signIn, workspace, makeWorkspace } = await setup(undefined,
    async prompt => { if (prompt === "continue") await pausedFollowUp },
    async (_token, _channel, threadTs, status) => { statuses.push({ threadTs, status }) },
  )
  const replica = makeWorkspace()
  let resumeStart!: () => void
  const paused = new Promise<void>(resolve => { resumeStart = resolve })
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const readGrant = store.getGatewayGrant.bind(store)
    let senderRead!: () => void
    const readingSender = new Promise<void>(resolve => { senderRead = resolve })
    let pauseSenderRead = true
    t.mock.method(store, "getGatewayGrant", async (key: string) => {
      if (pauseSenderRead && key.startsWith("slack:sender:")) {
        pauseSenderRead = false
        senderRead()
        await paused
      }
      return readGrant(key)
    })

    const root = "1700.100"
    const mention = workspace.handleEvent(slackEvent("start", "channel", "U2", { ts: root }))
    await readingSender
    await replica.handleEvent(slackEvent("unrelated", "channel", "U2", {
      type: "message", threadTs: "1700.200", ts: "1700.201",
    }))
    const followUp = replica.handleEvent(slackEvent("continue", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.101",
    }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(starts.length, 0)
    assert.deepEqual(statuses, [])
    resumeStart()
    await mention
    assert.deepEqual(statuses.at(-1), { threadTs: root, status: "" })
    resumeFollowUp()
    await followUp

    assert.deepEqual(starts.map(turn => turn.prompt), ["start", "continue"])
    assert.equal(starts[0].sessionId, starts[1].sessionId)
    assert.deepEqual(delivered.filter(({ target }) => target.channel === "C1"), [])
    assert.deepEqual(statuses, [
      { threadTs: root, status: "is opening the workspace…" }, { threadTs: root, status: "" },
      { threadTs: root, status: "is getting ready…" }, { threadTs: root, status: "" },
    ])
  } finally {
    resumeStart()
    resumeFollowUp()
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("a signed linked Slack mention starts thread status before admitting the turn", { timeout: 5000 }, async t => {
  let admit!: () => void
  const admission = new Promise<void>(resolve => { admit = resolve })
  let entering!: () => void
  const entered = new Promise<void>(resolve => { entering = resolve })
  const statuses: string[] = []
  const { workspace, signIn, link, send, delivered, starts } = await setup(undefined, async () => {
    entering()
    await admission
  }, async (_token, _channel, _threadTs, status) => { statuses.push(status) })
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(async () => {
    admit()
    await app.close()
    await workspace.close()
  })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  delivered.length = 0
  const event = slackEvent("start", "channel", "U2", { ts: "1700.500" })
  await signedEvent(app, event)
  await entered
  await signedEvent(app, event)
  assert.equal(starts.length, 0)
  assert.deepEqual(delivered, [])
  assert.deepEqual(statuses, ["is getting ready…"])
})

test("a Slack status error does not prevent starting a turn", async () => {
  const statuses: string[] = []
  const { send, link, starts, signIn, workspace } = await setup(undefined, undefined, async (_token, _channel, _threadTs, status) => {
    statuses.push(status)
    throw new Error("missing_scope")
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    assert.equal(await send(slackEvent("start", "channel")), undefined)
    assert.equal(starts.length, 1)
    assert.equal(statuses[0], "is opening the workspace…")
  } finally {
    await workspace.close()
  }
})

test("a late Slack status clear re-publishes the status of a new follow-up", { timeout: 5000 }, async t => {
  let releaseClear!: () => void
  let clearing!: () => void
  let followUpReady!: () => void
  const clearPaused = new Promise<void>(resolve => { releaseClear = resolve })
  const clearStarted = new Promise<void>(resolve => { clearing = resolve })
  const followUpStarted = new Promise<void>(resolve => { followUpReady = resolve })
  const statuses: string[] = []
  let pauseClear = true
  const { send, link, signIn, workspace, makeWorkspace, store, turns, starts } = await setup(undefined, undefined,
    async (_token, _channel, _threadTs, status) => {
      if (!status && pauseClear) {
        pauseClear = false
        clearing()
        await clearPaused
      }
      statuses.push(status)
      if (status === "is getting ready…") followUpReady()
    },
  )
  const watchEvents = turns.watchEvents.bind(turns)
  let receive!: Parameters<WorkspaceSessions["watchEvents"]>[2]
  t.mock.method(turns, "watchEvents", (...args: Parameters<WorkspaceSessions["watchEvents"]>) => {
    if (starts.at(-1)?.prompt !== "status-progress") return watchEvents(...args)
    receive = args[2]
    return () => {}
  })
  const replica = makeWorkspace()
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    const root = "1700.100"
    const initial = workspace.handleEvent(slackEvent("start", "channel", "U2", { ts: root }))
    await clearStarted
    const followUp = replica.handleEvent(slackEvent("status-progress", "channel", "U2", {
      threadTs: root, ts: "1700.101",
    }))
    await followUpStarted
    releaseClear()
    await initial
    assert.deepEqual(statuses.slice(-2), ["", "is getting ready…"])
    const { sessionId } = starts[1]
    const runId = (await store.listRuns(sessionId)).find(run => run.prompt === "status-progress")!.id
    receive(await store.appendEvent(sessionId, runId, "assistant_message", { text: "answer" }))
    await followUp
    assert.equal(statuses.at(-1), "")
  } finally {
    releaseClear()
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("a Slack watch error clears status without posting a reply", async t => {
  const statuses: string[] = []
  const { turns, starts, send, link, signIn, workspace } = await setup(undefined, undefined,
    async (_token, _channel, _threadTs, status) => { statuses.push(status) },
  )
  t.mock.method(turns, "watchEvents", (...args: Parameters<WorkspaceSessions["watchEvents"]>) => {
    args[3](new Error("watch disconnected"))
    return () => {}
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    assert.equal(await send(slackEvent("start", "channel")), undefined)
    assert.equal(starts.length, 1)
    assert.equal(statuses[0], "is opening the workspace…")
    assert.equal(statuses.at(-1), "")
  } finally {
    await workspace.close()
  }
})

test("Slack updates thread status from run events and a duplicate does not clear it", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
  const statuses: string[] = []
  const { store, turns, send, link, signIn, starts, workspace, makeWorkspace } = await setup(undefined, undefined,
    async (_token, _channel, _threadTs, status) => { statuses.push(status) },
  )
  const replica = makeWorkspace()
  let receive!: Parameters<WorkspaceSessions["watchEvents"]>[2]
  t.mock.method(turns, "watchEvents", (_sessionId: string, _after: number, listener: typeof receive) => {
    receive = listener
    return () => {}
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    const event = slackEvent("status-progress", "channel", "U2", { ts: "1700.300" })
    const handling = send(event)
    await new Promise<void>(resolve => setImmediate(resolve))
    const { sessionId } = starts[0]
    const runId = (await store.listEvents(sessionId, 0)).find(event => event.kind === "status" && event.runId !== "unrelated")!.runId!
    await replica.handleEvent(event)
    assert.ok(!statuses.includes(""))
    receive(await store.appendEvent(sessionId, runId, "sandbox_allocated", {}))
    receive(await store.appendEvent(sessionId, runId, "tool_call", { name: "Read", input: { path: "private.ts" } }))
    assert.deepEqual(statuses, ["is opening the workspace…"])
    t.mock.timers.tick(1500)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(statuses.at(-1), "Reading files…")
    receive(await store.appendEvent(sessionId, runId, "status", { code: "auth_required", message: "Private sign-in details" }))
    t.mock.timers.tick(1500)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(statuses.at(-1), "is waiting for you to open Moyai…")
    receive(await store.appendEvent(sessionId, runId, "status", { code: "internal_error", message: "Private diagnostic" }))
    receive(await store.appendEvent(sessionId, runId, "assistant_delta", { text: "private draft" }))
    t.mock.timers.tick(1500)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(statuses.at(-1), "Writing response…")
    receive(await store.appendEvent(sessionId, runId, "tool_call", { name: "private tool name" }))
    receive(await store.appendEvent(sessionId, runId, "assistant_message", { text: "answer" }))
    assert.equal(await handling, undefined)
    assert.equal(statuses.at(-1), "")
    t.mock.timers.tick(1500)
    assert.deepEqual(statuses, ["is opening the workspace…", "Reading files…", "is waiting for you to open Moyai…", "Writing response…", ""])
  } finally {
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("a Slack delivery delayed before admission cannot clear the duplicate that watches the run", { timeout: 5000 }, async t => {
  const statuses: string[] = []
  const { store, turns, send, link, signIn, starts, workspace, makeWorkspace } = await setup(undefined, undefined,
    async (_token, _channel, _threadTs, status) => { statuses.push(status) },
  )
  const replica = makeWorkspace()
  let readSender!: () => void
  let releaseSender!: () => void
  const senderRead = new Promise<void>(resolve => { readSender = resolve })
  const senderPaused = new Promise<void>(resolve => { releaseSender = resolve })
  let receive!: Parameters<WorkspaceSessions["watchEvents"]>[2]
  t.mock.method(turns, "watchEvents", (_sessionId: string, _after: number, listener: typeof receive) => {
    receive = listener
    return () => {}
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    const readGrant = store.getGatewayGrant.bind(store)
    let pause = true
    t.mock.method(store, "getGatewayGrant", async (key: string) => {
      if (pause && key.startsWith("slack:sender:")) {
        pause = false
        readSender()
        await senderPaused
      }
      return readGrant(key)
    })
    const event = slackEvent("status-progress", "channel", "U2", { ts: "1700.330" })
    const first = workspace.handleEvent(event)
    await senderRead
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(statuses.length, 0)
    const watching = replica.handleEvent(event)
    await new Promise<void>(resolve => setImmediate(resolve))
    const { sessionId } = starts[0]
    const runId = (await store.listEvents(sessionId, 0)).find(event => event.kind === "status")!.runId!
    releaseSender()
    await first
    assert.equal(starts.length, 1)
    assert.ok(!statuses.includes(""))
    assert.equal(statuses.at(-1), "is opening the workspace…")
    receive(await store.appendEvent(sessionId, runId, "assistant_message", { text: "answer" }))
    await watching
    assert.equal(statuses.at(-1), "")
  } finally {
    releaseSender()
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("an unmentioned reply waiting for admission does not mask the active run's progress", { timeout: 5000 }, async t => {
  const statuses: string[] = []
  const { store, turns, send, link, signIn, starts, workspace, makeWorkspace } = await setup(undefined, undefined,
    async (_token, _channel, _threadTs, status) => { statuses.push(status) },
  )
  const replica = makeWorkspace()
  let releaseStatus!: () => void
  let releaseSender!: () => void
  let readSender!: () => void
  const statusPaused = new Promise<void>(resolve => { releaseStatus = resolve })
  const senderPaused = new Promise<void>(resolve => { releaseSender = resolve })
  const senderRead = new Promise<void>(resolve => { readSender = resolve })
  let receive!: Parameters<WorkspaceSessions["watchEvents"]>[2]
  const watchEvents = turns.watchEvents.bind(turns)
  let watchInitial = true
  t.mock.method(turns, "watchEvents", (sessionId: string, after: number, listener: typeof receive, onError: Parameters<WorkspaceSessions["watchEvents"]>[3]) => {
    if (!watchInitial) return watchEvents(sessionId, after, listener, onError)
    watchInitial = false
    receive = listener
    return () => {}
  })
  try {
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    const updateGrant = store.updateGatewayGrant.bind(store)
    let pauseStatus = true
    t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof updateGrant>) => {
      if (pauseStatus && args[0].startsWith("slack:thread-status:")) {
        pauseStatus = false
        await statusPaused
      }
      return updateGrant(...args)
    })
    const readGrant = store.getGatewayGrant.bind(store)
    let pauseSender = true
    t.mock.method(store, "getGatewayGrant", async (key: string) => {
      if (pauseSender && key.startsWith("slack:sender:")) {
        pauseSender = false
        readSender()
        await senderPaused
      }
      return readGrant(key)
    })
    const root = "1700.340"
    const initial = workspace.handleEvent(slackEvent("status-progress", "channel", "U2", { ts: root }))
    await senderRead
    const followUp = replica.handleEvent(slackEvent("continue", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.341",
    }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(statuses, [])
    releaseStatus()
    releaseSender()
    await new Promise<void>(resolve => setImmediate(resolve))
    const { sessionId } = starts[0]
    const runId = (await store.listEvents(sessionId, 0)).find(event => event.kind === "status")!.runId!
    assert.equal(statuses.at(-1), "is opening the workspace…")
    receive(await store.appendEvent(sessionId, runId, "assistant_message", { text: "answer" }))
    await Promise.all([initial, followUp])
    assert.equal(statuses.at(-1), "")
  } finally {
    releaseStatus()
    releaseSender()
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("an earlier Slack follow-up waiting for the first turn is admitted before a newer reply on another replica", async t => {
  let enteredStart!: () => void
  let admit!: () => void
  let sawClaim!: () => void
  let sawBusy!: () => void
  const starting = new Promise<void>(resolve => { enteredStart = resolve })
  const admitted = new Promise<void>(resolve => { admit = resolve })
  const waiting = new Promise<void>(resolve => { sawClaim = resolve })
  const busy = new Promise<void>(resolve => { sawBusy = resolve })
  let firstTurnUnfinished = true
  const { store, send, link, starts, delivered, signIn, workspace, makeWorkspace } = await setup(undefined, async prompt => {
    if (prompt === "start") {
      enteredStart()
      await admitted
    }
    if (prompt === "continue" && firstTurnUnfinished) {
      sawBusy()
      throw new SessionBusy()
    }
  })
  const replica = makeWorkspace()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const readGrant = store.getGatewayGrant.bind(store)
    t.mock.method(store, "getGatewayGrant", async (key: string) => {
      const grant = await readGrant(key)
      if (key.startsWith("slack:starting:") && grant) sawClaim()
      return grant
    })
    const root = "1700.100"
    const mention = workspace.handleEvent(slackEvent("start", "channel", "U2", { ts: root }))
    await starting
    const followUp = workspace.handleEvent(slackEvent("continue", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.101",
    }))
    await waiting
    admit()
    await Promise.race([busy, followUp.then(() => assert.fail("The follow-up did not wait for turn admission"))])
    assert.deepEqual(starts.map(turn => turn.prompt), ["start"])
    firstTurnUnfinished = false
    const newerReply = replica.handleEvent(slackEvent("newer", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.102",
    }))
    await Promise.all([mention, followUp, newerReply])
    assert.deepEqual(starts.map(turn => turn.prompt), ["start", "continue", "newer"])
    assert.ok(starts.every(turn => turn.sessionId === starts[0].sessionId))
    assert.deepEqual(delivered.filter(({ target }) => target.channel === "C1"), [])
  } finally {
    admit()
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("Slack follow-ups wait for session creation when the first mention looks like a switch command", { timeout: 5000 }, async t => {
  t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true, messages: [] }))
  const { store, send, link, starts, signIn, turns, workspace, makeWorkspace } = await setup()
  const replica = makeWorkspace()
  const app = Fastify()
  const secondApp = Fastify()
  registerSlackRoutes(app, config, workspace)
  registerSlackRoutes(secondApp, config, replica)
  t.after(async () => {
    await Promise.all([workspace.close(), replica.close(), app.close(), secondApp.close()])
  })
  await signIn("first")
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await link(code, false)
  let entered!: () => void
  let resume!: () => void
  const creating = new Promise<void>(resolve => { entered = resolve })
  const creationGate = new Promise<void>(resolve => { resume = resolve })
  const createSession = turns.createSession
  t.mock.method(turns, "createSession", async (params: Parameters<typeof createSession>[0]) => {
    entered()
    await creationGate
    return createSession(params)
  })
  let sawStart!: (marked: boolean) => void
  const startRead = new Promise<boolean>(resolve => { sawStart = resolve })
  const root = "1700.100"
  try {
    await signedEvent(app, slackEvent("switch to the bugfix branch", "channel", "U2", { ts: "1700.101", threadTs: root }))
    await creating
    const readGrant = store.getGatewayGrant.bind(store)
    t.mock.method(store, "getGatewayGrant", async (key: string) => {
      const grant = await readGrant(key)
      if (key.startsWith("slack:starting:")) sawStart(Boolean(grant))
      return grant
    })
    await signedEvent(secondApp, slackEvent("continue", "channel", "U2", { type: "message", ts: "1700.102", threadTs: root }))
    assert.equal(await startRead, true)
  } finally {
    resume()
  }
  const deadline = Date.now() + 2000
  while (starts.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(starts.map(turn => turn.message?.text), ["switch to the bugfix branch", "continue"])
  assert.equal(starts[0].sessionId, starts[1].sessionId)
})

test("Slack opening switch mentions start the first turn with the requested model and harness", async t => {
  const { send, link, starts, signIn, store, turns, workspace } = await setup(
    undefined, undefined, undefined, undefined, async () =>
      [config.defaultModel, "anthropic/claude-haiku-latest", "anthropic/claude-haiku-5-5", "anthropic/claude-haiku-4-5", "openai/gpt-5", "openai/gpt-5-mini"]
        .map(id => ({ id, provider: "litellm" })),
  )
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(async () => {
    await Promise.all([workspace.close(), app.close()])
  })
  await signIn("first")
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await link(code, false)
  const expected = [
    { text: "switch to codex", harnessId: "codex", modelId: config.defaultModel },
    { text: "switch to haiku", harnessId: "claude-code", modelId: "anthropic/claude-haiku-5-5" },
    { text: "use codex with haiku", harnessId: "codex", modelId: "anthropic/claude-haiku-5-5" },
    // No single model matches, so this is a prompt on the workspace default.
    { text: "switch to gpt", harnessId: "claude-code", modelId: config.defaultModel },
  ]
  const startTurn = turns.startTurn
  t.mock.method(turns, "startTurn", async (params: Parameters<typeof startTurn>[0]) => {
    const session = await store.getSession(params.sessionId)
    const { harnessId, modelId } = expected[starts.length]
    assert.equal(session?.harnessId, harnessId)
    assert.equal(session?.modelId, modelId)
    return startTurn(params)
  })
  for (const [index, { text }] of expected.entries()) {
    await signedEvent(app, slackEvent(text, "channel", "U2", { ts: `1700.10${index}` }))
  }
  assert.deepEqual(starts.map(turn => turn.message?.text), expected.map(({ text }) => text))
  assert.equal(new Set(starts.map(turn => turn.sessionId)).size, expected.length)
})

for (const { winningTs, harness } of [
  { winningTs: "1700.101", harness: false },
  { winningTs: "1700.103", harness: false },
  { winningTs: "1700.103", harness: true },
]) {
  const name = harness ? "Slack asks the owner to retry a losing opening harness switch while the winner is running"
    : `Slack applies an opening switch when a mention at ${winningTs} binds the thread first`
  test(name, { timeout: 5000 }, async t => {
    const modelId = "anthropic/claude-haiku-5-5"
    const { send, link, starts, signIn, turns, sessions, store, workspace, makeWorkspace, delivered } =
      await setup(undefined, undefined, undefined, undefined, async () => [modelId, config.defaultModel].map(id => ({ id, provider: "litellm" })))
    if (harness) turns.switchHarness = sessions.switchHarness.bind(sessions)
    t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true, messages: [] }))
    const replica = makeWorkspace()
    const app = Fastify()
    const secondApp = Fastify()
    registerSlackRoutes(app, config, workspace)
    registerSlackRoutes(secondApp, config, replica)
    t.after(async () => {
      await Promise.all([workspace.close(), replica.close(), app.close(), secondApp.close()])
    })
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    let entered!: () => void
    let resume!: () => void
    const creating = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    const createSession = turns.createSession
    let held = false
    t.mock.method(turns, "createSession", async (params: Parameters<typeof createSession>[0]) => {
      if (params.modelId === modelId && !held) {
        held = true
        entered()
        await gate
      }
      return createSession(params)
    })
    const threadTs = "1700.100"
    try {
      await signedEvent(app, slackEvent(harness ? "use codex with haiku" : "switch to haiku", "channel", "U2", { ts: "1700.102", threadTs }))
      await creating
      await signedEvent(secondApp, slackEvent("start", "channel", "U2", { ts: winningTs, threadTs }))
      const deadline = Date.now() + 2000
      while (!starts.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepEqual(starts.map(turn => turn.message?.text), ["start"])
      assert.equal((await store.getSession(starts[0].sessionId))?.modelId, config.defaultModel)
      if (harness) await store.updateSession(starts[0].sessionId, { status: "running" })
    } finally {
      resume()
    }
    const deadline = Date.now() + 2000
    const reply = harness ? "This session is busy." : "Switching to"
    while (!delivered.some(({ text }) => text.includes(reply)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (harness) {
      const busy = delivered.find(({ text }) => text.includes(reply))
      assert.ok(busy)
      assert.equal(busy.target.senderId, "U2")
      assert.match(busy.text, /Try again after the current turn finishes/)
    } else {
      assert.ok(delivered.some(({ text }) => text.includes(`Switching to \`${modelId}\``)))
    }
    assert.deepEqual(starts.map(turn => turn.message?.text), ["start"])
    assert.equal((await store.getSession(starts[0].sessionId))?.modelId, harness ? config.defaultModel : modelId)
    assert.equal((await store.listSessions()).length, 1)
  })
}

test("Slack owner switch replies wait through a slow session creation", { timeout: 5000 }, async t => {
  const { send, link, starts, signIn, turns, store, workspace, makeWorkspace, delivered } =
    await setup(undefined, undefined, undefined, undefined, haikuCatalog)
  const replica = makeWorkspace()
  const app = Fastify()
  const secondApp = Fastify()
  registerSlackRoutes(app, config, workspace)
  registerSlackRoutes(secondApp, config, replica)
  t.after(async () => {
    await Promise.all([workspace.close(), replica.close(), app.close(), secondApp.close()])
  })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() })
  let entered!: () => void
  let resume!: () => void
  const creating = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const createSession = turns.createSession
  t.mock.method(turns, "createSession", async (params: Parameters<typeof createSession>[0]) => {
    entered()
    await gate
    return createSession(params)
  })
  const root = "1700.100"
  try {
    await signedEvent(app, slackEvent("start", "channel", "U2", { ts: root }))
    await creating
    await signedEvent(secondApp, slackEvent("switch to haiku", "channel", "U2", {
      type: "message", ts: "1700.101", threadTs: root,
    }))
    for (let step = 0; step < 7; step++) {
      t.mock.timers.tick(10_000)
      await signIn("first")
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    assert.equal(starts.length, 0)
  } finally {
    resume()
  }
  for (let attempt = 0; attempt < 40 && !delivered.at(-1)?.text.includes("Switching to"); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.match(delivered.at(-1)!.text, /Switching to `anthropic\/claude-haiku-5-5`/)
  assert.equal(starts.length, 1)
  assert.equal((await store.getSession(starts[0].sessionId))?.modelId, "anthropic/claude-haiku-5-5")
})

test("an ordinary Slack mention does not block an earlier plain reply on another replica", { timeout: 5000 }, async t => {
  const { send, link, starts, signIn, store, workspace, makeWorkspace } = await setup()
  const replica = makeWorkspace()
  const app = Fastify()
  const secondApp = Fastify()
  registerSlackRoutes(app, config, workspace)
  registerSlackRoutes(secondApp, config, replica)
  t.after(async () => {
    await Promise.all([workspace.close(), replica.close(), app.close(), secondApp.close()])
  })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const root = "1700.100"
  await signedEvent(app, slackEvent("start", "channel", "U2", { ts: root }))
  let entered!: () => void
  let resume!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const get = store.getGatewayGrant.bind(store)
  let first = true
  t.mock.method(store, "getGatewayGrant", async (key: string) => {
    if (first && key.startsWith("slack:starting:")) {
      first = false
      entered()
      await gate
    }
    return get(key)
  })
  try {
    await signedEvent(secondApp, slackEvent("earlier", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.101",
    }))
    await reading
    await signedEvent(app, slackEvent("later", "channel", "U2", { threadTs: root, ts: "1700.102" }))
    assert.equal(starts.length, 1)
  } finally {
    resume()
  }
  for (let attempt = 0; attempt < 40 && starts.length < 3; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.deepEqual(starts.map(turn => turn.message?.text), ["start", "earlier", "later"])
})

test("an explicit Slack command waits for an earlier mention to bind the session", { timeout: 5000 }, async t => {
  const { send, link, starts, signIn, store, turns, workspace, makeWorkspace, delivered } = await setup()
  const replica = makeWorkspace()
  const app = Fastify()
  const secondApp = Fastify()
  registerSlackRoutes(app, config, workspace)
  registerSlackRoutes(secondApp, config, replica)
  t.after(async () => {
    await Promise.all([workspace.close(), replica.close(), app.close(), secondApp.close()])
  })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  let entered!: () => void
  let resume!: () => void
  const creating = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const createSession = turns.createSession
  t.mock.method(turns, "createSession", async (params: Parameters<typeof createSession>[0]) => {
    entered()
    await gate
    return createSession(params)
  })
  const root = "1700.100"
  try {
    await signedEvent(app, slackEvent("start", "channel", "U2", { ts: root }))
    await creating
    delivered.length = 0
    await signedEvent(secondApp, slackEvent("!model", "channel", "U2", { threadTs: root, ts: "1700.101" }))
    assert.equal(delivered.length, 0)
  } finally {
    resume()
  }
  for (let attempt = 0; attempt < 40 && !delivered.length; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(starts.length, 1)
  assert.equal((await store.listSessions()).length, 1)
  assert.match(delivered.at(-1)!.text, /This session runs .* with model/)
})

test("Slack replicas admit registered replies in timestamp order and discard expired waiters", async () => {
  let sawBusy!: () => void
  const busy = new Promise<void>(resolve => { sawBusy = resolve })
  let firstTurnUnfinished = true
  const { store, send, link, starts, signIn, workspace, makeWorkspace } = await setup(undefined, async prompt => {
    if (prompt === "newer" && firstTurnUnfinished) {
      sawBusy()
      throw new SessionBusy()
    }
  })
  const replica = makeWorkspace()
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const root = "1700.100"
    await send(slackEvent("start", "channel", "U2", { ts: root }))
    const { installation } = (await workspace.current())!
    const queueKey = `slack:follow-ups:${installation}:C1:${root}`
    const box = new SecretBox(config.sessionSecret)
    await store.updateGatewayGrant(queueKey, async () => box.seal(queueKey, {
      admitting: "crashed",
      waiters: { crashed: { timestamp: "0000000000001700.100500", expiresAt: Date.now() - 1 } },
    }))
    const newerReply = replica.handleEvent(slackEvent("newer", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.102",
    }))
    await Promise.race([busy, newerReply.then(() => assert.fail("The newer reply never tried admission"))])
    firstTurnUnfinished = false
    const earlierReply = workspace.handleEvent(slackEvent("earlier", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.101",
    }))
    await Promise.all([earlierReply, newerReply])
    assert.deepEqual(starts.map(turn => turn.prompt), ["start", "earlier", "newer"])
    assert.ok(starts.every(turn => turn.sessionId === starts[0].sessionId))
    assert.equal(await store.getGatewayGrant(queueKey), null)
  } finally {
    await Promise.all([workspace.close(), replica.close()])
  }
})

test("a Slack follow-up keeps waiting through approval and checkpointing after a busy turn", async t => {
  let attempted = false
  const { store, send, link, starts, signIn, workspace } = await setup(undefined, async prompt => {
    if (prompt === "continue" && !attempted) {
      attempted = true
      throw new SessionBusy()
    }
  })
  try {
    await signIn("first")
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await link(code, false)
    const root = "1700.100"
    await send(slackEvent("start", "channel", "U2", { ts: root }))
    const statuses = ["waiting_approval", "checkpointing", "idle"] as const
    const observed: string[] = []
    const readSession = store.getSession.bind(store)
    t.mock.method(store, "getSession", async (id: string) => {
      const session = await readSession(id)
      if (!session || !attempted || observed.length === statuses.length) return session
      const status = statuses[observed.length]
      observed.push(status)
      return { ...session, status }
    })

    assert.equal(await send(slackEvent("continue", "channel", "U2", {
      type: "message", threadTs: root, ts: "1700.101",
    })), undefined)
    assert.deepEqual(observed, statuses)
    assert.deepEqual(starts.map(turn => turn.prompt), ["start", "continue"])
    assert.equal(starts[0].sessionId, starts[1].sessionId)
  } finally {
    await workspace.close()
  }
})

test("Slack follow-ups share one waiting notice per pending approval", async t => {
  const { workspace, store, turns, sessions, delivered, send, link, signIn, starts } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await send(slackEvent("start", "im", "U2", { ts: "1700.200" }))
  const session = (await store.getSession(starts[0].sessionId))!
  const [run] = await store.listRuns(session.id)
  const { installation } = (await workspace.current())!
  const sender = (await workspace.messages.linkedSender(installation, session, "U2"))!
  const target = { channel: "D1", threadTs: "1700.200", senderId: "U2" }
  await store.updateRun(run.id, { status: "running", finishedAt: null })
  await watchTurn(store, new SecretBox(config.sessionSecret), run.id, { installation, target, cursor: 0, linkId: sender.linkId })
  turns.decideApproval = sessions.decideApproval.bind(sessions)
  const approval = await store.createApproval({
    id: randomUUID(), sessionId: session.id, runId: run.id, toolName: "exec",
    input: {}, summary: "execute", status: "pending",
    createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
  })
  await workspace.recover()
  const first = send(slackEvent("first follow-up", "im", "U2", { ts: "1700.201", threadTs: "1700.200" }))
  const second = send(slackEvent("second follow-up", "im", "U2", { ts: "1700.202", threadTs: "1700.200" }))
  try {
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.equal(starts.length, 1)
    const notices = delivered.filter(post => post.text.includes("after the pending approval"))
    assert.equal(notices.length, 1)
    assert.match(JSON.stringify(notices[0].blocks), /approve_once/)
    assert.match(JSON.stringify(notices[0].blocks), new RegExp(approval.id))
  } finally {
    await workspace.close()
    await Promise.all([first, second])
  }
})

test("Slack approval follow-up notices use the web watch and honor Slack retry delays", async t => {
  const { workspace, store, turns, sessions, starts, send, link, signIn } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await send(slackEvent("start"))
  const session = (await store.getSession(starts[0].sessionId))!
  const [run] = await store.listRuns(session.id)
  const { installation } = (await workspace.current())!
  const sender = (await workspace.messages.linkedSender(installation, session, "U2"))!
  await store.updateRun(run.id, { status: "running", finishedAt: null })
  const approval = await store.createApproval({
    id: randomUUID(), sessionId: session.id, runId: run.id, toolName: "exec",
    input: {}, summary: "execute", status: "pending",
    createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
  })
  turns.decideApproval = sessions.decideApproval.bind(sessions)
  const sends: { sender: string; text: string; blocks?: readonly unknown[] }[] = []
  let limited = true
  const notices = new SlackNotices(store, new SecretBox(config.sessionSecret), workspace, async (_, target, text) => {
    sends.push({ sender: target.senderId, text: typeof text === "string" ? text : text.text,
      blocks: typeof text === "string" ? undefined : text.blocks })
    if (limited) throw new WebAPIRateLimitedError(5)
  }, turns)
  const now = Date.now()
  const clock = t.mock.method(Date, "now", () => now)
  for (const webMessages of [undefined, []]) {
    clock.mock.mockImplementation(() => now)
    const target = { channel: "C1", senderId: "U2", threadTs: "1700.200" }
    const box = new SecretBox(config.sessionSecret)
    const key = `slack:turn:${run.id}:watch`
    await store.updateGatewayGrant(key, async () => box.seal(key, {
      installation, target, cursor: 0, linkId: sender.linkId, webMessages,
    }))
    sends.length = 0
    limited = true
    const notice = { approvalId: approval.id, followUpSenderId: webMessages ? "U2" : "U3" }
    await notices.notify(run.id, notice)
    limited = false
    await notices.notify(run.id, notice)
    assert.equal(sends.length, 1)
    clock.mock.mockImplementation(() => now + 6000)
    await notices.notify(run.id, notice)
    await notices.notify(run.id, notice)
    assert.deepEqual(sends.map(({ sender }) => sender), [notice.followUpSenderId, notice.followUpSenderId])
    assert.match(sends[1].text, /after the pending approval/)
    if (webMessages) assert.match(sends[1].text, /Review the pending approval in Moyai/)
    else {
      const ownerNotice = { ...notice, followUpSenderId: target.senderId }
      await notices.notify(run.id, ownerNotice)
      await notices.notify(run.id, ownerNotice)
      assert.deepEqual(sends.map(({ sender }) => sender), ["U3", "U3", "U2"])
      assert.equal(sends[1].blocks, undefined)
      assert.match(JSON.stringify(sends[2].blocks), /approve_once/)
      assert.match(JSON.stringify(sends[2].blocks), new RegExp(approval.id))
    }
  }
})

test("rotating Slack app credentials during an in-flight turn keeps its result private", async () => {
  const store = new MemoryStore()
  const devConfig = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  let activeRun: { sessionId: string; runId: string } | undefined
  let notify: (() => void) | undefined
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents(sessionId, afterSeq, receive, onError) {
      let cursor = afterSeq
      let closed = false
      const flush = () => {
        if (closed) return
        void store.listEvents(sessionId, cursor).then(events => {
          if (closed) return
          for (const event of events) {
            cursor = Math.max(cursor, event.seq)
            receive(event)
          }
        }, onError)
      }
      notify = flush
      flush()
      return () => { closed = true; notify = undefined }
    },
    async startTurn(params) {
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "running", modelId: devConfig.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      activeRun = { sessionId: params.sessionId, runId: run.id }
      return { run, deduplicated: false }
    },
  }
  const delivered: string[] = []
  const workspace = new SlackWorkspace(
    store,
    devConfig,
    turns,
    undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({ botToken: "oauth-bot-token" }),
    undefined,
    async (_botToken, _target, text) => { delivered.push(text) },
    undefined,
    async () => {},
  )
  try {
    await workspace.saveApp(null, appCreds)
    const connected = await installOAuth(workspace)
    const { installation } = (await workspace.current())!
    await workspace.handleEvent(slackEvent("link"))
    const code = delivered.pop()!.split("`")[1]
    await workspace.messages.link(installation, code, { id: "user-dev", teamId: "team-default" }, false)

    const inFlight = workspace.handleEvent(slackEvent("slow task", "channel", "U2", { ts: "1700.500" }))
    while (!activeRun || !notify) await new Promise(resolve => setTimeout(resolve, 5))
    // Rotate signingSecret while the turn is still running (bumps settings.revision, keeps settings.installation).
    await workspace.saveApp(connected.revision, { ...appCreds, signingSecret: "rotated-signing-secret" })
    await store.appendEvent(activeRun.sessionId, activeRun.runId, "assistant_message", { text: "after-rotation" })
    notify()
    await inFlight
    assert.deepEqual(delivered, [])
  } finally {
    await workspace.close()
  }
})

test("switching teams creates a fresh session for an existing Slack conversation", async () => {
  const store = new MemoryStore()
  await store.init()
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: "a".repeat(32) })
  const orchestrator = new SessionOrchestrator(
    config, store, {} as never, {} as never, { login: undefined } as never, {} as never,
  )
  const first = await orchestrator.createSession({
    userId: "user-1", teamId: "team-a", title: "Slack",
    conversation: { key: "slack:conversation:inst:U2:user-1:D1" },
  })
  const same = await orchestrator.createSession({
    userId: "user-1", teamId: "team-a", title: "Slack",
    conversation: { key: "slack:conversation:inst:U2:user-1:D1" },
  })
  const switched = await orchestrator.createSession({
    userId: "user-1", teamId: "team-b", title: "Slack",
    conversation: { key: "slack:conversation:inst:U2:user-1:D1" },
  })
  assert.equal(same.id, first.id)
  assert.notEqual(switched.id, first.id)
  assert.equal(switched.teamId, "team-b")
})

for (const channelType of ["im", "channel"] as const) {
  test(`Slack ${channelType} previews survive unfurls and clear only on matching edits or deletes`, async t => {
    const { send, signIn, link, workspace, starts, store } = await setup()
    t.after(() => workspace.close())
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    const settings = (await workspace.current())!
    for (const deleted of [false, true]) {
      const ts = deleted ? "1700.102" : "1700.101"
      const threadTs = deleted ? "1700.100" : undefined
      const request = slackEvent("check preview", channelType, "U2", { ts, threadTs, parentUserId: "U2" })
      await send(request)
      const { sessionId, message, userAuthored } = starts.at(-1)!
      await store.appendEvent(sessionId, null, "user_message", { ...message }, { userAuthored })
      const preview = async () => (await store.listSessions(user.id, { sidebar: true }))
        .find(s => s.id === sessionId)?.lastUserMessage
      const before = await preview()
      assert.equal(before?.text, "check preview")
      const original = { ts, thread_ts: threadTs ?? ts, user: "U2", text: request.event.text }
      const observe = (change: Record<string, unknown>) => workspace.observeEvent({
        ...request, event_id: randomUUID(), event: { type: "message", channel: request.event.channel,
          channel_type: channelType, previous_message: original, ...change },
      }, settings)
      const cursor = (await store.getSession(sessionId))!.latestEventSeq
      await observe({ subtype: "message_changed", message: { ...original, attachments: [{}] } })
      await observe({ subtype: "message_deleted", previous_message: { ...original, ts: "1700.099" } })
      if (channelType === "im") {
        await observe({ subtype: "message_deleted", previous_message: { ...original, user: "U3" } })
      }
      assert.deepEqual(await preview(), before)
      await observe(deleted ? { subtype: "message_deleted" }
        : { subtype: "message_changed", message: { ...original, text: "edited" } })
      assert.deepEqual(await preview(), { at: before!.at, text: "" })
      if (channelType === "im") assert.deepEqual(await store.listEvents(sessionId, cursor), [])
    }
  })
}

test("legacy unthreaded DM preview still clears on root edit when a separate thread session exists", async t => {
  const { send, signIn, link, workspace, starts, store, sessions } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const settings = (await workspace.current())!
  const root = "1700.200"
  const legacy = await sessions.createSession({
    userId: user.id,
    teamId: user.teamId,
    title: "Legacy DM",
    conversation: { key: `slack:conversation:${settings.installation}:U2:${user.id}:D1` },
  })
  await store.appendEvent(legacy.id, null, "user_message", {
    text: "legacy root dm",
    source: { kind: "slack", ts: root, channel: "D1", senderId: "U2", delivery: "dm" },
  }, { userAuthored: true })
  const reply = slackEvent("follow up in thread", "im", "U2", { ts: "1700.201", threadTs: root, parentUserId: "U2" })
  await send(reply)
  assert.notEqual(starts.at(-1)!.sessionId, legacy.id)
  const preview = async () => (await store.listSessions(user.id, { sidebar: true }))
    .find(s => s.id === legacy.id)?.lastUserMessage
  const before = await preview()
  assert.equal(before?.text, "legacy root dm")
  const original = { ts: root, thread_ts: root, user: "U2", text: "legacy root dm" }
  await workspace.observeEvent({
    ...reply,
    event_id: randomUUID(),
    event: {
      type: "message",
      channel: "D1",
      channel_type: "im",
      subtype: "message_changed",
      previous_message: original,
      message: { ...original, text: "edited legacy root dm" },
    },
  }, settings)
  assert.deepEqual(await preview(), { at: before!.at, text: "" })
})

test("signed thread edits, deletions and bot posts survive retries and replica changes without copying text", async t => {
  const { send, signIn, link, workspace, makeWorkspace, starts, store } = await setup()
  const replica = makeWorkspace()
  const app = Fastify({ logger: false })
  t.after(async () => { await app.close(); await replica.close(); await workspace.close() })
  registerSlackRoutes(app, { ...config, authMode: "dev" }, replica)
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const root = "1700.100"
  await send(slackEvent("run checks", "channel", "U2", { ts: root }))
  const id = starts[0].sessionId
  const session = (await store.getSession(id))!
  const origin = await replica.threadFor(session)
  assert.equal(origin?.threadTs, root)
  assert.ok(await replica.isActiveThread(origin!.installation, "C1", root))
  const { linkId, ...source } = starts[0].message!.source
  assert.ok(linkId)
  assert.deepEqual(source, { kind: "slack", ts: root, threadTs: root, channel: "C1", senderId: "U2", delivery: "thread", botUserId: "U1" })
  assert.equal(starts[0].message!.text, "run checks")
  const post = async (event: Record<string, unknown>, eventId: string, team = "T1") => {
    const body = JSON.stringify({ type: "event_callback", event_id: eventId, team_id: team,
      event: { type: "message", channel: "C1", channel_type: "channel", ...event } })
    const result = await app.inject({ method: "POST", url: "/hooks/slack/events",
      headers: signSlackBody(appCreds.signingSecret, body), payload: body })
    assert.equal(result.statusCode, 200)
  }
  const message = { ts: "1700.101", thread_ts: root, text: "private context", user: "U3" }
  await post({ ...message, thread_ts: "1700.099" }, "other")
  await post(message, "different-workspace", "T2")
  await Promise.all([post(message, "one"), post(message, "one")])
  await post({ subtype: "message_changed", message: { ...message, text: "corrected" } }, "two")
  await post({ subtype: "message_deleted", previous_message: message }, "three")
  await post({ ...message, bot_id: "B1", ts: "1700.102" }, "four")
  const changes = (await store.listEvents(id)).filter(event => event.kind === "conversation_changed")
  assert.deepEqual(changes.map(e => e.payload), [
    { ts: message.ts }, { ts: message.ts }, { ts: message.ts, deleted: true }, { ts: "1700.102" },
  ])
  assert.equal(starts.length, 1)
  await store.deleteSession(id)
  assert.equal(await replica.isActiveThread(origin!.installation, "C1", root), false)
  await post(message, "after-delete")
})

test("only a current owner, linked sender and channel member can page through a Slack thread", async t => {
  const { send, signIn, link, workspace, starts, store } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const root = "1700.100"
  await send(slackEvent("run checks", "channel", "U2", { ts: root }))
  await send(slackEvent("dm", "im", "U2", { ts: "1700.200" }))
  const id = starts[0].sessionId
  const dm = starts[1].sessionId
  const installation = (await workspace.current())!.installation
  // A pre-upgrade session only has an encrypted conversation grant.
  await store.updateGatewayGrant(`slack:thread:${installation}:C1:${root}`, async () => null)
  const fake = await store.createSession({ ...(await store.getSession(id))!, id: "lookalike", title: "Slack · run checks" })
  assert.deepEqual((await workspace.sessionIds(user)).sort(), [id, dm].sort())
  assert.equal(await workspace.threadFor(fake), null)
  let member = true
  let unlink = false
  let failure: string | undefined
  let shared = false
  const calls = t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    // Whether web messages are shared depends on the room: it must belong to this workspace alone.
    if (method === "conversations.info") {
      return { ok: true, channel: { id: body.channel, name: "release", is_member: true, is_channel: true, is_archived: false,
        is_private: false, context_team_id: "T1", is_ext_shared: shared, is_shared: shared } }
    }
    if (method === "conversations.members") {
      return body.cursor
        ? { ok: true, members: member ? ["U2"] : [] }
        : { ok: true, members: ["U4"], response_metadata: { next_cursor: "members" } }
    }
    if (method === "users.info") {
      const profiles: Record<string, unknown> = {
        U3: { profile: { real_name: "Sam", image_192: "https://avatars.slack-edge.com/sam.png" } },
        U9: { profile: { real_name: "Riley" } },
      }
      const user = profiles[String(body.user)]
      return user ? { ok: true, user } : { ok: false, error: "user_not_found" }
    }
    assert.equal(method, "conversations.replies")
    assert.equal(body.channel, "C1")
    assert.equal(body.ts, root)
    if (unlink) await send(slackEvent("unlink"))
    if (failure) throw Object.assign(new Error("Slack error"), { data: { error: failure } })
    if (body.cursor) return { ok: true, messages: [
      { ts: "1700.103", bot_id: "B1", username: "CI", text: "Fixed", icons: { image_48: "https://tracker.example/ci.png" } },
      { ts: "1700.106", bot_id: "B1", username: "Sam", text: "from the web", icons: { image_48: "https://avatars.slack-edge.com/sam-48.png" } },
    ] }
    return { ok: true, messages: [
      { ts: root, user: "U2", text: "run checks" },
      { ts: "1700.101", user: "U3", text: "new report", edited: { ts: "1700.105" } },
      { ts: "1700.102", user: "U3", text: "more info <@U9> <@U2>" },
      { ts: "1700.104", user: "U3", text: "!aside off the record" },
    ], response_metadata: { next_cursor: "replies" } }
  })
  assert.deepEqual((await workspace.sessionThread(user, dm)).messages, [])
  await assert.rejects(workspace.sessionThread({ ...user, id: "other" }, id), /not found/)
  await assert.rejects(workspace.sessionThread({ ...user, teamId: "other" }, id), /not found/)
  assert.equal(calls.mock.callCount(), 0)
  const first = await workspace.sessionThread(user, id)
  assert.equal(first.threadTs, root)
  assert.equal(first.nextCursor, "replies")
  assert.deepEqual(first.messages.map(m => m.author), ["U2", "Sam", "Sam"])
  assert.equal(first.messages[1].edited, true)
  assert.deepEqual(first.users, { U3: "Sam", U9: "Riley" })
  assert.deepEqual(first.avatars, { U3: "https://avatars.slack-edge.com/sam.png" })
  assert.equal(first.webMessages, true)
  // The room check adds conversations.info and both members pages. The channel name adds another info.
  assert.equal(calls.mock.callCount(), 10)
  shared = true
  assert.equal((await workspace.sessionThread(user, id)).webMessages, undefined)
  assert.ok(await workspace.webMessage((await store.getSession(id))!))
  shared = false
  assert.ok(await workspace.isActiveThread(installation, "C1", root))
  const next = await workspace.sessionThread(user, id, first.nextCursor)
  assert.equal(next.threadTs, root)
  assert.equal(next.messages[0].author, "CI")
  // A web message keeps the picture it was posted with, unless Slack does not host it.
  assert.deepEqual(next.messages.map(m => m.avatar), [undefined, "https://avatars.slack-edge.com/sam-48.png"])
  assert.equal(next.users, undefined)
  for (failure of ["fatal_error", "invalid_cursor", "invalid_arguments", "ratelimited"]) {
    await assert.rejects(workspace.sessionThread(user, id, first.nextCursor), { statusCode: 502 })
  }
  for (failure of ["not_in_channel", "channel_not_found", "missing_scope", "token_revoked"]) {
    await assert.rejects(workspace.sessionThread(user, id), { statusCode: 403 })
  }
  failure = undefined
  member = false
  await assert.rejects(workspace.sessionThread(user, id), /channel access/)
  member = true
  unlink = true
  await assert.rejects(workspace.sessionThread(user, id), /not found/)
  assert.deepEqual(await workspace.sessionIds(user), [])
  assert.equal(await workspace.isActiveThread(installation, "C1", root), false)
})

test("opening a Slack thread checks the room beside the read and asks for each person once", async t => {
  const { send, signIn, link, workspace, starts } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const root = "1700.100"
  await send(slackEvent("run checks", "channel", "U2", { ts: root }))
  const id = starts[0].sessionId
  // Every Slack call waits for the next round, so the rounds count how long a reader waits on Slack.
  const waiting: Array<() => void> = []
  const asked: string[] = []
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    asked.push(method)
    await new Promise<void>(resolve => waiting.push(resolve))
    if (method === "conversations.info") {
      return { ok: true, channel: { id: body.channel, name: "release", is_member: true, is_channel: true, is_archived: false,
        is_private: false, context_team_id: "T1" } }
    }
    if (method === "conversations.members") return { ok: true, members: ["U2"] }
    if (method === "users.info") return { ok: true, user: { profile: { real_name: `Person ${String(body.user)}` } } }
    return { ok: true, messages: [
      { ts: root, user: "U2", text: "run checks" },
      { ts: "1700.101", user: "U3", text: "new report for <@U9>" },
      { ts: "1700.102", user: "U4", text: "thanks <@U3>" },
    ] }
  })
  const read = async () => {
    asked.length = 0
    let rounds = 0
    let page: Awaited<ReturnType<typeof workspace.sessionThread>> | undefined
    const reading = workspace.sessionThread(user, id).then(result => { page = result })
    while (!page) {
      for (let turn = 0; turn < 20 && !page; turn++) await new Promise(resolve => setImmediate(resolve))
      if (page) break
      assert.ok(waiting.length, "the read is waiting on something other than Slack")
      rounds++
      for (const release of waiting.splice(0)) release()
    }
    await reading
    return { rounds, page, people: asked.filter(method => method === "users.info").length }
  }
  const first = await read()
  assert.deepEqual(first.page.users, { U3: "Person U3", U4: "Person U4", U9: "Person U9" })
  // The room and the reader's membership are asked for together, then the room's members beside the replies, then the people.
  assert.equal(first.rounds, 3)
  assert.equal(first.people, 3)
  const again = await read()
  assert.deepEqual(again.page.users, first.page.users)
  assert.equal(again.rounds, 2)
  // Opening the thread again asks Slack for nobody it has just named.
  assert.equal(again.people, 0)
})

test("a Slack thread is not returned when its owner unlinks while the room check is still out", async t => {
  const { send, signIn, link, workspace, starts } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await send(slackEvent("run checks", "channel", "U2", { ts: "1700.100" }))
  const id = starts[0].sessionId
  let members = 0
  let room!: () => void
  const asked = new Promise<void>(resolve => {
    t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
      if (method === "conversations.info") {
        return { ok: true, channel: { id: body.channel, name: "release", is_member: true, is_channel: true, is_archived: false,
          is_private: false, context_team_id: "T1" } }
      }
      // The reader's own membership answers at once. The room's members, asked for after its details, stay out.
      if (method === "conversations.members" && ++members === 2) {
        resolve()
        await new Promise<void>(release => { room = release })
      }
      if (method === "conversations.members") return { ok: true, members: ["U2"] }
      return { ok: true, messages: [{ ts: "1700.100", user: "U2", text: "run checks" }] }
    })
  })
  const reading = workspace.sessionThread(user, id)
  await asked
  // The replies are read and every other check has passed by now.
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
  await send(slackEvent("unlink"))
  room()
  await assert.rejects(reading, /not found/)
})

test("a late mention retains recent context across long history without exposing the execution suffix", async t => {
  const { send, signIn, link, workspace, starts } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  t.mock.method(WebClient.prototype, "apiCall", async (_method: string, args: { cursor?: string }) => {
    const page = Number(args.cursor ?? 0)
    return { ok: true,
      messages: Array.from({ length: 10 }, (_, index) => ({
        ts: String(1000 + page * 10 + index), text: `page ${page} result ${index} ${"x".repeat(400)}`, user: "U3",
      })),
      response_metadata: { next_cursor: page < 6 ? String(page + 1) : "" },
    }
  })
  await send(slackEvent("explain", "group", "U2", { threadTs: "1000", ts: "1070" }))
  assert.equal(starts[0].message?.text, "explain")
  assert.match(starts[0].prompt, /page 6 result 9/)
  assert.match(starts[0].prompt, /earliest visible timestamp 10\d+/)
  assert.doesNotMatch(starts[0].prompt, /page 0 result 0/)
})

test("an interruption privately notifies the requester without mirroring assistant messages", async t => {
  const { send, signIn, link, workspace, starts, store, turns, login } = await setup()
  const notices: SlackTarget[] = []
  const replica = new SlackWorkspace(store, config, turns, login, undefined, undefined, undefined,
    async () => { assert.fail("Unexpected public delivery") },
    async (_token, target, text) => { assert.match(text, /interrupted/); notices.push(target) }, async () => {})
  t.after(async () => { await workspace.close(); await replica.close() })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await replica.handleEvent(slackEvent("run checks", "channel", "U2", { ts: "1700.100" }))
  await replica.handleEvent(slackEvent("interrupt", "channel", "U2", { ts: "1700.101", threadTs: "1700.100" }))
  const events = await store.listEvents(starts[0].sessionId)
  assert.equal(events.some(e => e.payload.mirrored), false)
  assert.deepEqual(notices, [{ channel: "C1", threadTs: "1700.100", senderId: "U2" }])
})

test("a turn without a reply tool sends one private notice and keeps its final text in Moyai", async t => {
  const { send, signIn, link, workspace, store, turns, login } = await setup()
  const notices: SlackTarget[] = []
  const replica = new SlackWorkspace(store, config, turns, login, undefined, undefined, undefined,
    async () => { assert.fail("Unexpected public delivery") },
    async (_token, target, text) => {
      assert.match(text, /Open the session in Moyai/)
      assert.doesNotMatch(text, /answer|Local diagnostic/)
      notices.push(target)
    }, async () => {})
  t.after(async () => { await workspace.close(); await replica.close() })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const request = slackEvent("fallback", "channel", "U2", { ts: "1700.100" })
  await replica.handleEvent(request)
  await replica.handleEvent(request)
  await replica.handleEvent(slackEvent("normal", "channel", "U2", { ts: "1700.101", threadTs: "1700.100" }))
  assert.deepEqual(notices, [{ channel: "C1", threadTs: "1700.100", senderId: "U2" }])
  assert.match((await send(slackEvent("fallback")))!, /Open the session in Moyai/)
})

const reclaimed = "The sandbox was reclaimed. The next turn will restore the last checkpoint if one exists."

test("only a complete platform failure message is repeated outside the session", () => {
  const oom = "Sandbox ran out of memory (4Gi limit); the process was killed."
  const restarted = "The sandbox restarted before a checkpoint was saved. The workspace was lost."
  const timedOut = "The turn activity timed out. Review the workspace and any external actions before retrying."
  for (const text of [reclaimed, oom, restarted, timedOut]) assert.equal(platformFailure(text), text)
  for (const text of [
    `${reclaimed} private request detail`,
    "Sandbox ran out of memory while sending private request detail; the process was killed.",
    "The sandbox restarted: private request detail",
    "The turn activity timed out. private request detail",
    "",
  ]) assert.equal(platformFailure(text), undefined)
})

test("a failed turn's private Slack notice names the turn and gives only a cause Moyai worded", async t => {
  const { send, signIn, link, workspace, store, turns, login, starts } = await setup()
  const notices: { target: SlackTarget; text: string }[] = []
  const replica = new SlackWorkspace(store, config, turns, login, undefined, undefined, undefined,
    async () => { assert.fail("Unexpected public delivery") },
    async (_token, target, text) => { notices.push({ target, text }) }, async () => {})
  t.after(async () => { await workspace.close(); await replica.close() })
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await replica.handleEvent(slackEvent("invalid-model", "channel", "U2", { ts: "1700.101" }))
  await replica.handleEvent(slackEvent("invalid-request", "channel", "U2", { ts: "1700.102" }))
  await replica.handleEvent(slackEvent("reclaimed", "channel", "U2", { ts: "1700.103" }))
  assert.deepEqual(starts.map(start => start.prompt), ["invalid-model", "invalid-request", "reclaimed"])
  const started = (await store.listRuns(starts[2].sessionId))[0].startedAt.slice(11, 16)
  assert.deepEqual(notices, [
    {
      target: { channel: "C1", threadTs: "1700.101", senderId: "U2" },
      text: `Model \`${config.defaultModel}\` can’t be called: the provider rejected the model identifier. The session owner can switch with \`!model\`, then resend the request.`,
    },
    {
      target: { channel: "C1", threadTs: "1700.102", senderId: "U2" },
      text: `The task that started at ${started} UTC failed. Open the session in Moyai for details.`,
    },
    {
      target: { channel: "C1", threadTs: "1700.103", senderId: "U2" },
      text: `The task that started at ${started} UTC failed. ${reclaimed}`,
    },
  ])
})

test("a thread reply that opens by tagging someone else starts no turn, and a later mention still steers", async t => {
  const { send, signIn, link, workspace, starts } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  await workspace.handleEvent(slackEvent("normal", "channel", "U2", { ts: "1700.100" }))
  const before = starts.length
  assert.equal(before, 1)
  await workspace.handleEvent(slackEvent("<@U9OTHER> update support router", "channel", "U2", { ts: "1700.101", threadTs: "1700.100", type: "message" }))
  assert.equal(starts.length, before)
  await workspace.handleEvent(slackEvent("thanks <@U9OTHER>, keep going", "channel", "U2", { ts: "1700.102", threadTs: "1700.100", type: "message" }))
  assert.equal(starts.length, before + 1)
})

async function sharedThread(t: import("node:test").TestContext, listModels?: SlackModelCatalog, listEfforts?: SlackEffortCatalog) {
  const ctx = await setup(undefined, undefined, undefined, config, listModels, listEfforts)
  const { store, workspace, signIn, login, send } = ctx
  t.after(() => workspace.close())
  await signIn("first")
  const installation = (await workspace.current())!.installation
  const teammate = { id: "teammate", subject: "second", teamId: "other-team" }
  await store.updateGatewayGrant(teammate.id, async () => login.seal(`grant:${teammate.id}`, {
    user: teammate, revision: "second", expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  for (const [id, account] of [["U2", user], ["U3", teammate]] as const) {
    const code = (await send(slackEvent("link", "im", id)))!.split("`")[1]
    await workspace.messages.link(installation, code, account, true)
  }
  const controls = { local: true, active: true, member: true, lookup: async () => {} }
  const reactions: Record<string, unknown>[] = []
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, args: { user?: string }) => {
    if (method === "users.info") {
      await controls.lookup()
      return { ok: true, user: { id: args.user, team_id: controls.local ? "T1" : "T2", deleted: !controls.active } }
    }
    if (method === "reactions.add") {
      reactions.push(args)
      return { ok: true }
    }
    if (method === "conversations.info") return { ok: true, channel: { id: "C1", is_channel: true, is_member: true, name: "release" } }
    assert.equal(method, "conversations.members")
    return { ok: true, members: controls.member ? ["U1", "U2", "U3"] : ["U1", "U2"] }
  })
  const root = "1700.100"
  await send(slackEvent("start", "channel", "U2", { ts: root }))
  const reply = (ts: string, text: string, sender = "U3", type = "app_mention") =>
    slackEvent(text, "channel", sender, { ts, threadTs: root, type })
  return { ...ctx, installation, root, reply, controls, teammate, reactions }
}

for (const approved of [true, false]) test(`only the linked owner can ${approved ? "approve" : "deny"} a Slack request once`, async t => {
  const { workspace, store, turns, sessions, delivered, starts, responses, installation, root } = await sharedThread(t)
  const session = (await store.getSession(starts[0].sessionId))!
  const [run] = await store.listRuns(session.id)
  const sender = (await workspace.messages.linkedSender(installation, session, "U2"))!
  const target = approved ? { channel: "C1", threadTs: root, senderId: "U2" } : { channel: "D1", senderId: "U2" }
  await watchTurn(store, new SecretBox(config.sessionSecret), run.id, { installation, target, cursor: 0, linkId: sender.linkId })
  await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example" })
  await store.updateRun(run.id, { sandboxId: "sandbox", writerEpoch: session.writerEpoch, finishedAt: null })
  const approval = await store.createApproval({
    id: randomUUID(), sessionId: session.id, runId: run.id, toolName: "publish_files",
    input: { token: "private-input" }, summary: "private-summary", status: "pending",
    createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
  })
  const decisions: boolean[] = []
  turns.decideApproval = sessions.decideApproval.bind(sessions)
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const decision = JSON.parse(String(init.body))
    assert.equal(decision.approvalId, approval.id)
    decisions.push(decision.approved)
    return new Response()
  })
  const before = delivered.length
  await workspace.recover()
  await workspace.recover()
  assert.equal(delivered.length, before + 1)
  const card = delivered.at(-1)!
  assert.deepEqual(card.target, target)
  assert.doesNotMatch(JSON.stringify(card), /private-|publish_files/)
  const actions = card.blocks!.at(-1) as { block_id: string; elements: Record<string, unknown>[] }
  const tap = (ts: string, who = "U2", channel = target.channel, index = approved ? 0 : 1) => workspace.handleInteraction({
    type: "block_actions", team: { id: "T1" }, user: { id: who }, channel: { id: channel },
    response_url: "https://hooks.slack.com/actions/T1/9/z",
    actions: [{ ...actions.elements[index], block_id: actions.block_id, action_ts: ts }],
  })
  await tap("1701.001", "U3")
  await tap("1701.002", "U2", "C2")
  assert.deepEqual(decisions, [])
  await tap("1701.003")
  assert.equal(responses.at(-1)?.replace, true)
  assert.equal(responses.at(-1)?.text, approved ? "Approved once." : "Denied.")
  await tap("1701.003")
  await tap("1701.004", "U2", target.channel, approved ? 1 : 0)
  assert.deepEqual(decisions, [approved])
  assert.equal((await store.getApproval(approval.id))?.decidedBy, user.id)
  assert.match(responses.at(-1)!.text, /no longer available/)
})

test("a top-level feedback mention still reaches the linked sender's agent", async t => {
  const { starts, send, teammate } = await sharedThread(t)
  await send(slackEvent("!feedback keep the description short", "channel", "U3", { ts: "1701.100" }))
  assert.equal(starts.length, 2)
  assert.equal(starts[1].userId, teammate.id)
  assert.match(starts[1].prompt, /keep the description short/)
})

function trackFeedback(t: import("node:test").TestContext) {
  return t.mock.method(PostHogFeedback.prototype, "capture",
    async (..._args: Parameters<PostHogFeedback["capture"]>) => "sent" as const).mock
}

test("feedback and allow still work when both people have signed out of the browser", async t => {
  const reports = trackFeedback(t)
  const { starts, send, reply, teammate, login, workspace, installation } = await sharedThread(t)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  await login.logout(login.seal("session", { userId: user.id, revision: "first" }))
  await login.logout(login.seal("session", { userId: teammate.id, revision: "second" }))
  assert.match((await send(reply("1701.100", "!flag keep the description short", "U3")))!, /Thanks for your feedback/)
  assert.equal(starts.length, 1)
  assert.equal(reports.callCount(), 1)
  const [[session, input]] = reports.calls.map(call => call.arguments)
  assert.equal(session.id, starts[0].sessionId)
  assert.deepEqual(input, { userId: teammate.id, expectations: "keep the description short", surface: "slack" })
  assert.match((await send(reply("1701.101", "allow <@U3>", "U2")))!, /can now steer/)
  await send(reply("1701.102", "continue", "U3", "message"))
  assert.equal(starts.at(-1)?.userId, user.id)
  assert.equal(starts.at(-1)?.message?.source.senderId, "U3")
})

test("a stale link blocks feedback and steering until the teammate reconnects", async t => {
  const reports = trackFeedback(t)
  const { starts, store, send, reply, controls, teammate, turns, login, workspace, installation, root } = await sharedThread(t)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  // A sign-in on the old server replaced the linked revision without retaining it.
  await store.updateGatewayGrant(teammate.id, async () => login.seal(`grant:${teammate.id}`, {
    user: teammate, revision: "replacement", expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  const notices: Array<{ target: SlackTarget; text: string }> = []
  const replica = new SlackWorkspace(store, config, turns, login, undefined, undefined, undefined,
    async (_, target) => assert.equal(target.channel, "U3", "Unexpected public delivery"),
    async (_, target, text) => { notices.push({ target, text }) }, async () => {})
  const app = Fastify()
  registerSlackRoutes(app, config, replica)
  t.after(async () => { await app.close(); await replica.close() })
  const feedback = (ts: string) => {
    const event = slackEvent("!feedback change the description", "channel", "U3", { ts, threadTs: root, subtype: "file_share" })
    return { ...event, event: { ...event.event, files: [{ id: "F12345", name: "image.png" }] } }
  }
  await signedEvent(app, feedback("1701.100"))
  assert.equal(reports.callCount(), 0)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].target.senderId, "U3")
  const link = notices[0].text.match(/<([^>]+)>/)?.[1]
  assert.ok(link)
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("slack_profile_link")
  assert.ok(token)
  const allow = (ts: string) => send(reply(ts, "allow <@U3>", "U2"))
  assert.match((await allow("1701.101"))!, /mention me.*private link/i)
  assert.equal(await send(reply("1701.102", "continue", "U3", "message")), undefined)
  assert.equal(starts.length, 1)

  await replica.confirmProfileLink(token, teammate)
  controls.member = false
  assert.match((await allow("1701.103"))!, /channel membership/)
  controls.member = true
  assert.match((await allow("1701.104"))!, /can now steer/)
  await send(reply("1701.105", "continue", "U3", "message"))
  assert.equal(starts.at(-1)?.message?.source.senderId, "U3")
  assert.equal(starts.at(-1)?.userId, user.id)
  const runCount = starts.length
  await signedEvent(app, feedback("1702.100"))
  assert.equal(starts.length, runCount)
  assert.equal(reports.callCount(), 1)
  const [session, input] = reports.calls[0].arguments
  assert.equal(session.id, starts[0].sessionId)
  assert.deepEqual(input, { userId: teammate.id, expectations: "change the description", surface: "slack" })
})

test("a teammate’s failed sign-in renewal does not prompt the owner to link", async t => {
  const { login, teammate, send, reply, workspace, installation } = await sharedThread(t)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  const account = login.account.bind(login)
  t.mock.method(login, "account", async (...args: Parameters<typeof account>) => {
    if (args[0] === teammate.id) throw new SignInRequired()
    return account(...args)
  })
  assert.match((await send(reply("1701.101", "allow <@U3>", "U2")))!, /teammate is linked.*sign in/i)
})

test("an expired sign-in sends its link only to the person who has to sign in", async t => {
  const { send, reply, turns, login, teammate } = await sharedThread(t)
  let teammateFailure: Error | undefined
  const account = login.account.bind(login)
  t.mock.method(login, "account", async (...args: Parameters<typeof account>) => {
    if (teammateFailure && args[0] === teammate.id) throw teammateFailure
    return account(...args)
  })
  t.mock.method(turns, "startTurn", async () => { throw new SignInRequired() })
  const info = t.mock.method(console, "info", () => {})
  assert.equal(await send(reply("1701.101", "continue", "U3")), "The session owner needs to sign in to Moyai again.")
  assert.ok(info.mock.calls.some(call =>
    String(call.arguments[0]).includes('"slack.disposition":"notice_sent","slack.reason":"needs_sign_in"')))
  assert.equal(await send(reply("1701.102", "more detail", "U3", "message")), undefined)
  assert.match((await send(reply("1701.103", "continue", "U2")))!, /still linked.*#slack_sign_in=/)
  // The owner's sign-in ends and the teammate's own check fails for another reason: still no link.
  t.mock.method(turns, "startTurn", async () => {
    teammateFailure = new Error("renewal unavailable")
    throw new SignInRequired()
  })
  assert.equal(await send(reply("1701.104", "continue", "U3")), "The session owner needs to sign in to Moyai again.")
  teammateFailure = undefined
  // The teammate's own sign-in ends while their message waits on the owner's session.
  t.mock.method(turns, "startTurn", async () => {
    teammateFailure = new SignInRequired()
    throw new SignInRequired()
  })
  assert.match((await send(reply("1701.105", "continue", "U3")))!, /still linked.*#slack_sign_in=/)
})

test("legacy threads skip archived sessions and stale timeline entries when choosing an owner", async t => {
  const { store, root, installation, starts, send, reply } = await sharedThread(t)
  const original = (await store.getSession(starts[0].sessionId))!
  const stale = await store.createSession({ ...original, id: "stale", userId: "teammate", teamId: "other-team" })
  const archived = await store.createSession({ ...stale, id: "archived", status: "archived" })
  const box = new SecretBox(config.sessionSecret)
  const suffix = `${installation}:C1:${root}`
  const timeline = "slack:thread:" + suffix
  const binding = `slack:conversation:${installation}:U3:teammate:C1:${root}`
  await store.updateGatewayGrant(binding, async () => box.seal(binding, { id: archived.id }))
  for (const [index, subscribers] of [
    { [archived.id]: "U3", [stale.id]: "U3", [original.id]: "U2" }, {},
  ].entries()) {
    await store.updateGatewayGrant("slack:steering:" + suffix, async () => null)
    await store.updateGatewayGrant(timeline, async () => box.seal(timeline, subscribers))
    await send(reply(`1700.12${index}`, "continue", "U2"))
    assert.equal(starts.length, index + 2)
    assert.equal(starts.at(-1)?.sessionId, original.id)
  }
})

test("only the owner can grant steering, and a grant never transfers the session or upgrades a DM opt-in", async t => {
  const { starts, send, reply, store, workspace, installation, turns, teammate } = await sharedThread(t)
  const initial = starts[0]
  assert.equal(initial.interactive, false)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  const decisions = t.mock.method(console, "info", () => {})
  assert.equal(await send(reply("1700.101", "hello", "U3", "message")), undefined)
  assert.match((await send(reply("1700.102", "take over")))!, /can’t steer <@U2>/)
  const output = decisions.mock.calls.map(({ arguments: args }) => String(args[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"not_allowed_to_steer"'))
  assert.ok(output.includes('"slack.disposition":"notice_sent","slack.reason":"not_allowed_to_steer"'))
  assert.match((await send(reply("1700.103", "allow <@U3>")))!, /Only the session owner/)
  assert.match((await send(reply("1700.104", "allow <@U3>", "U2")))!, /can now steer/)
  await send(reply("1700.1031", "delayed old instruction", "U3", "message"))
  assert.equal(starts.length, 1)
  await send(reply("1700.105", "change the title", "U3", "message"))
  assert.equal(starts.length, 2)
  const next = starts[1]
  assert.equal(next.sessionId, initial.sessionId)
  assert.equal(next.userId, user.id)
  assert.equal(next.teamId, user.teamId)
  assert.equal(next.loginRevision, "second")
  assert.deepEqual(next.initiator, { source: "slack", userId: teammate.id })
  assert.equal(next.interactive, false)
  assert.equal(next.message?.text, "change the title")
  assert.equal(next.message?.source.senderId, "U3")
  assert.match(next.prompt, /authorized teammate U3.*owner is U2/)
  assert.equal((await store.listSessions()).length, 1)
  const directions: Parameters<NonNullable<WorkspaceSessions["steerTurn"]>>[0][] = []
  turns.steerTurn = async input => { directions.push(input); return "injected" }
  await send(reply("1700.106", "include the date", "U3", "message"))
  await send(reply("1700.107", "also the time", "U2", "message"))
  assert.deepEqual(directions.map(d => [d.sessionId, d.message.source?.senderId]), [[initial.sessionId, "U3"], [initial.sessionId, "U2"]])
  assert.match(directions[1].prompt, /U2 \(session owner\)/)
  assert.match(directions[1].prompt, /Message ts 1700\.107/)
  assert.match((await send(reply("1700.108", "revoke <@U3>", "U2")))!, /can no longer/)
  await send(reply("1700.109", "ignored", "U3", "message"))
  assert.equal(directions.length, 2)
  assert.equal(await workspace.steering.authorized(installation, "T1", (await store.getSession(initial.sessionId))!, next.message!.source), false)
  assert.equal(starts.length, 2)
})

test("a merged session PR gets a check mark on its thread root", async t => {
  const { workspace, store, root, reactions } = await sharedThread(t)
  const [session] = await store.listSessions()
  await workspace.reactToMerge(session.id)
  assert.deepEqual(reactions, [{ channel: "C1", timestamp: root, name: "white_check_mark" }])
  await workspace.reactToMerge("missing-session")
  assert.equal(reactions.length, 1)
})

test("a merged PR marks the mid-thread message that started its session, even if a follow-up is stored first", async t => {
  const { workspace, starts, send, reactions } = await sharedThread(t)
  const inThread = (ts: string, text: string) => slackEvent(text, "channel", "U2", { ts, threadTs: "1700.200" })
  let reading!: () => void
  let release!: () => void
  const loading = new Promise<void>(resolve => { reading = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const apiCall = WebClient.prototype.apiCall
  let reads = 0
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args?: Record<string, unknown>) {
    if (method !== "conversations.replies") return apiCall.call(this, method, args)
    if (++reads === 1) {
      reading()
      await gate
    }
    return { ok: true, messages: [] }
  })
  const opener = send(inThread("1700.205", "fix this"))
  await loading
  await send(inThread("1700.206", "also the docs"))
  release()
  await opener
  assert.deepEqual(starts.slice(1).map(start => start.message?.source?.ts), ["1700.206", "1700.205"])
  assert.equal(starts[1].sessionId, starts[2].sessionId)
  await workspace.reactToMerge(starts[1].sessionId)
  assert.deepEqual(reactions, [{ channel: "C1", timestamp: "1700.205", name: "white_check_mark" }])
})

test("a merged PR marks the thread root when its session began on the web", async t => {
  const { workspace, sessions, installation, reactions } = await sharedThread(t)
  const session = await sessions.createSession({ title: "web", userId: user.id, teamId: user.teamId })
  assert.equal(await workspace.messages.rebindConversation(installation, "U2", user.id, "C1:1700.300", null, session.id), true)
  await workspace.reactToMerge(session.id)
  assert.deepEqual(reactions, [{ channel: "C1", timestamp: "1700.300", name: "white_check_mark" }])
})

test("a refused merge reaction logs Slack's reason, except when it is already there", async t => {
  const { workspace, store } = await sharedThread(t)
  const [session] = await store.listSessions()
  const warn = t.mock.method(console, "warn", () => {})
  let reason = "already_reacted"
  t.mock.method(WebClient.prototype, "apiCall", async () => { throw new WebAPIPlatformError({ ok: false, error: reason }) })
  await workspace.reactToMerge(session.id)
  assert.equal(warn.mock.callCount(), 0)
  reason = "missing_scope"
  await workspace.reactToMerge(session.id)
  assert.match(String(warn.mock.calls[0].arguments[0]), /missing_scope/)
})

test("a merged bot session PR gets its check mark from the bot's own app", async t => {
  const { store, receiver, workspace, starts, confirm } = await pendingLink(t)
  const settings = (await receiver.current())!
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-1257", ownerId: user.id, name: "Docs Bot", harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const key = `slack:managed:${settings.installation}:${bot.id}`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    botUserId: "U42", appId: "A42", botToken: "test-managed", name: bot.name,
  }))
  const mention = slackEvent("ship it", "channel", "U2", { ts: "1700.102", threadTs: "1700.101" })
  await receiver.handleEvent({
    ...mention, api_app_id: "A42", event: { ...mention.event, text: "<@U42> ship it" },
  }, settings, bot.id)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await confirm(), true)
  assert.equal(starts.length, 1)
  assert.equal((await store.getSession(starts[0].sessionId))?.botId, bot.id)
  const reactions: Array<{ token?: string; args: unknown }> = []
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: unknown) {
    if (method === "reactions.add") reactions.push({ token: this.token, args })
    return { ok: true }
  })
  await workspace.reactToMerge(starts[0].sessionId)
  // The bot was tagged partway down the thread, so the mention gets the mark, not the root.
  assert.deepEqual(reactions, [{
    token: "test-managed", args: { channel: "C1", timestamp: "1700.102", name: "white_check_mark" },
  }])
})

test("a tagged sleep silently pauses just this thread until the next mention", async t => {
  const { starts, send, reply, reactions } = await sharedThread(t)
  assert.equal(await send(reply("1700.101", "sleep", "U2")), undefined)
  // The only acknowledgement is a zzz reaction on the sleep message itself.
  assert.deepEqual(reactions, [{ channel: "C1", timestamp: "1700.101", name: "zzz" }])
  assert.equal(await send(reply("1700.102", "status update", "U2", "message")), undefined)
  assert.equal(await send(reply("1700.103", "!help", "U3", "message")), undefined)
  assert.equal(await send(reply("1700.104", "/wake", "U2", "message")), undefined)
  assert.equal(starts.length, 1)

  await send(slackEvent("another thread", "channel", "U2", { ts: "1700.105" }))
  await send(reply("1700.106", "more chatter", "U3", "message"))
  assert.equal(starts.length, 2)
  await send(reply("1700.107", "pick this up", "U3"))
  await send(reply("1700.108", "follow-up", "U2", "message"))
  assert.deepEqual(starts.slice(2).map(turn => turn.message?.text), ["pick this up", "follow-up"])
  assert.equal(starts[2].sessionId, starts[0].sessionId)
})

test("sleep also ignores untagged prompts and commands delivered late", async t => {
  const { starts, send, reply } = await sharedThread(t)
  await send(reply("1700.103", "sleep", "U2"))
  assert.equal(await send(reply("1700.102", "!help", "U3", "message")), undefined)
  await send(reply("1700.101", "delayed prompt", "U2", "message"))
  assert.equal(starts.length, 1)
})

test("help stays available when a teammate cannot check the owner's account", async t => {
  const { send, reply, workspace, starts } = await sharedThread(t)
  const profile = workspace.messages.profile.bind(workspace.messages)
  const lookup = t.mock.method(workspace.messages, "profile", async (...args: Parameters<typeof profile>) => {
    if (args[1] === "U2") throw new Error("renewal unavailable")
    return profile(...args)
  })
  assert.equal(await send(reply("1700.101", "!help", "U3", "message")), slackCommandHelp)
  assert.equal(lookup.mock.callCount(), 0)
  await send(reply("1700.102", "sleep", "U2"))
  assert.equal(await send(reply("1700.103", "!help", "U3")), slackCommandHelp)
  await send(reply("1700.104", "still quiet", "U2", "message"))
  assert.equal(starts.length, 1)
})

test("a reply muted before steering reads the thread records the mute decision", async t => {
  const { workspace, starts, reply, send } = await sharedThread(t)
  const decisions = t.mock.method(console, "info", () => {})
  const route = workspace.steering.route.bind(workspace.steering)
  t.mock.method(workspace.steering, "route", async (...args: Parameters<typeof route>) => {
    if (args[0].ts === "1700.102") await send(reply("1700.101", "sleep", "U2"))
    return route(...args)
  })
  assert.equal(await send(reply("1700.102", "queued", "U2", "message")), undefined)
  assert.equal(starts.length, 1)
  const output = decisions.mock.calls.map(call => String(call.arguments[0]))
    .filter(line => line.includes('"slack.message.ts":"1700.102"')).join("\n")
  assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"thread_muted"'))
  assert.ok(!output.includes('"slack.reason":"no_turn"'))
})

test("a queued reply rechecks sleep before starting a turn", async t => {
  const { workspace, starts, reply, send } = await sharedThread(t)
  const decisions = t.mock.method(console, "info", () => {})
  const route = workspace.steering.route.bind(workspace.steering)
  t.mock.method(workspace.steering, "route", async (...args: Parameters<typeof route>) => {
    const result = await route(...args)
    if (args[0].ts === "1700.102") await send(reply("1700.101", "sleep", "U2"))
    return result
  })
  await send(reply("1700.102", "queued", "U2", "message"))
  assert.equal(starts.length, 1)
  const output = decisions.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"thread_muted"'))
  assert.ok(!output.includes('"slack.reason":"admission_expired"'))
})

test("a late successful installation check does not erase an earlier blocker", { timeout: 5000 }, async t => {
  const { workspace, reply } = await sharedThread(t)
  const info = t.mock.method(console, "info", () => {})
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let checks = 0
  t.mock.method(workspace.steering, "ignoresReply", async () => {
    if (++checks === 1) {
      await pending
      return false
    }
    return true
  })
  t.mock.method(workspace.messages, "handle", async (_installation: string, context: Parameters<typeof workspace.messages.handle>[1]) => {
    const healthy = context.isCurrentInstallation!()
    assert.equal(await context.isCurrentInstallation!(), false)
    release()
    assert.equal(await healthy, true)
  })
  await workspace.handleEvent(reply("1700.102", "queued", "U2", "message"))
  const output = info.mock.calls.map(call => String(call.arguments[0])).join("\n")
  assert.ok(output.includes('"slack.disposition":"ignored","slack.reason":"thread_muted"'))
  assert.ok(!output.includes('"slack.reason":"no_turn"'))
})

test("the inbox retries only follow-ups sent after a delayed resume mention", async t => {
  const { workspace, starts, reply, send, store, makeWorkspace } = await sharedThread(t)
  const replica = makeWorkspace()
  t.after(() => replica.close())
  await send(reply("1700.101", "sleep", "U2"))
  for (const [ts, text] of [["1700.102", "private chatter"], ["1700.104", "after tag"]]) {
    await workspace.handleEvent(reply(ts, text, "U2", "message"), (await workspace.current())!)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts.length, 1)
  await send(reply("1700.105", "another tag", "U2"))
  await replica.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts.length, 2)
  await send(reply("1700.103", "resume", "U3"))
  await Promise.all([workspace.recover(), replica.recover()])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts.slice(1).map(turn => turn.message?.text), ["another tag", "resume", "after tag"])
  // Chatter remains suppressed even after the reordering window closes.
  const afterRetries = Date.now() + 361_000
  t.mock.method(Date, "now", () => afterRetries)
  await replica.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts.length, 4)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
})

test("a reply held during sleep survives a resume arriving on the five-minute Slack retry", async t => {
  const { workspace, starts, reply, send, signIn } = await sharedThread(t)
  await send(reply("1700.101", "sleep", "U2"))
  await workspace.handleEvent(reply("1700.103", "after the tag", "U2", "message"), (await workspace.current())!)
  const retry = Date.now() + 301_000
  t.mock.method(Date, "now", () => retry)
  await signIn("first")
  await workspace.recover()
  await send(reply("1700.102", "resume", "U2"))
  await workspace.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts.slice(1).map(turn => turn.message?.text), ["resume", "after the tag"])
})

test("a delayed earlier tag can move the resume cutoff only within the latest sleep", async t => {
  const { starts, send, reply } = await sharedThread(t)
  await send(reply("1700.101", "sleep", "U2"))
  await send(reply("1700.104", "second tag", "U2"))
  await send(reply("1700.102", "first tag", "U3"))
  await send(reply("1700.103", "between tags", "U2", "message"))
  assert.equal(starts.at(-1)?.message?.text, "between tags")

  await send(reply("1700.106", "sleep", "U2"))
  await send(reply("1700.108", "resume again", "U2"))
  await send(reply("1700.105", "old tag", "U3"))
  const count = starts.length
  await send(reply("1700.107", "during second pause", "U2", "message"))
  assert.equal(starts.length, count)
})

test("the latest sleep and its first later tag determine which delayed replies run", async t => {
  const { starts, send, reply } = await sharedThread(t)
  // Sleep at 1 and 3. Tags at 2, 5 and 7. Only the reply at 6 should run.
  for (const [i, order] of ["12357", "15327", "12573", "75231", "31752", "72513"].entries()) {
    const ts = (n: string) => `${1701 + i}.${n}`
    for (const n of order) await send(reply(ts(n), "13".includes(n) ? "sleep" : "!help", "U2"))
    const before = starts.length
    await send(reply(ts("4"), "paused", "U2", "message"))
    await send(reply(ts("6"), "resumed", "U2", "message"))
    assert.deepEqual(starts.slice(before).map(turn => turn.message?.text), ["resumed"], order)
  }
})

test("a teammate losing steering during membership lookup cannot change sleep", async t => {
  const { workspace, installation, starts, controls, reply, send } = await sharedThread(t)
  controls.lookup = async () => {
    await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  }
  assert.match((await send(reply("1700.101", "sleep")))!, /can’t steer/)
  await send(reply("1700.102", "still awake", "U2", "message"))
  assert.equal(starts.length, 2)
  controls.lookup = async () => {}
  await send(reply("1700.103", "allow <@U3>", "U2"))
  controls.lookup = async () => { await send(reply("1700.104", "!revoke <@U3>", "U2")) }
  assert.match((await send(reply("1700.105", "sleep")))!, /can’t steer/)
  await send(reply("1700.106", "still awake after revoke", "U2", "message"))
  assert.equal(starts.length, 3)
})

test("a bare Moyai tag resumes replies without a separate command", async t => {
  const { starts, send, reply } = await sharedThread(t)
  await send(reply("1700.101", "sleep", "U2"))
  await send(reply("1700.102", "sleep", "U2"))
  await send(reply("1700.103", "chatter", "U2", "message"))
  await send(reply("1700.104", "", "U2"))
  await send(reply("1700.105", "continue", "U2", "message"))
  assert.deepEqual(starts.slice(1).map(turn => turn.message?.text), ["@Moyai", "continue"])
})

test("only authorized mentions change sleep state and older deliveries cannot override them", async t => {
  const { starts, send, reply, workspace, installation, controls, reactions } = await sharedThread(t)
  controls.member = false
  assert.match((await send(reply("1700.101", "sleep")))!, /can’t steer/)
  // A refused sleep gets no zzz reaction.
  assert.equal(reactions.length, 0)
  controls.member = true
  await send(reply("1700.103", "continue", "U2"))
  await send(reply("1700.102", "sleep"))
  await send(reply("1700.104", "still chatting", "U2", "message"))
  assert.equal(starts.length, 3)

  await send(reply("1700.105", "sleep"))
  assert.deepEqual(reactions.map(reaction => reaction.timestamp), ["1700.102", "1700.105"])
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.match((await send(reply("1700.106", "continue")))!, /can’t steer/)
  await send(reply("1700.107", "still quiet", "U2", "message"))
  assert.equal(starts.length, 3)
  assert.equal(await send(reply("1700.108", "!help", "U2")), slackCommandHelp)
  await send(reply("1700.109", "back again", "U2", "message"))
  assert.equal(starts.length, 4)
})

test("a teammate turn accepted before the default changed keeps its thread grant", async t => {
  const { workspace, installation, send, reply, starts, store } = await sharedThread(t)
  const key = `slack:sender:${installation}:U2`
  const box = new SecretBox(config.sessionSecret)
  const original = await store.getGatewayGrant(key)
  // Simulate the previous owner-only default without changing the policy ID.
  await store.updateGatewayGrant(key, async raw =>
    box.seal(key, { ...box.open<object>(key, raw), allowOrganization: false }))
  assert.match((await send(reply("1700.102", "allow <@U3>", "U2")))!, /can now steer/)
  await send(reply("1700.103", "continue"))
  const source = starts[1].message!.source
  const session = (await store.getSession(starts[0].sessionId))!
  const authorized = () => workspace.steering.authorized(installation, "T1", session, source)
  assert.equal(await authorized(), true)
  await store.updateGatewayGrant(key, async () => original)
  assert.equal(await authorized(), true)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.equal(await authorized(), false)
})

for (const method of ["DM code", "profile link"]) test(`Only me survives reconnecting the same owner by ${method}`, async t => {
  const { workspace, installation, send, reply, starts, signIn, store, teammate } = await sharedThread(t)
  const { messages } = workspace
  await messages.setPreferences(installation, user, { allowOrganization: false })
  const original = await messages.profile(installation, "U2")
  assert.ok(original)
  // An old sign-in was lost. A new revision for the same account can reclaim the link.
  await store.updateGatewayGrant(user.id, async () => null)
  await signIn("replacement")
  if (method === "DM code") {
    const code = (await send(slackEvent("link")))!.split("`")[1]
    await messages.link(installation, code, user, false)
  } else {
    const pending = await messages.issueProfileLink(installation, "U2", Date.now() + 60_000)
    assert.ok(pending)
    await messages.confirmProfileLink(installation, "U2", pending.nonce, user)
  }
  const restored = await messages.profile(installation, "U2")
  assert.ok(restored)
  assert.notEqual(restored.linkId, original.linkId)
  assert.equal(restored.allowTools, false)
  assert.equal(restored.allowOrganization, false)
  assert.match((await send(reply("1701.101", "continue")))!, /can’t steer/)
  assert.equal(starts.length, 1)

  // A different account must get the new-link default.
  const code = (await send(slackEvent("link")))!.split("`")[1]
  await messages.link(installation, code, teammate, false)
  assert.equal((await messages.profile(installation, "U2"))?.allowOrganization, true)
})

test("a linked teammate steers a shared thread by default until the owner opts out", async t => {
  const { starts, send, reply, workspace, installation } = await sharedThread(t)
  await send(reply("1700.101", "add a test", "U3", "message"))
  assert.equal(starts.length, 2)
  assert.equal(starts[1].sessionId, starts[0].sessionId)
  assert.match(starts[1].prompt, /authorized teammate U3.*owner is U2/)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.match((await send(reply("1700.102", "take over")))!, /can’t steer <@U2>/)
  await send(reply("1700.103", "ignored", "U3", "message"))
  assert.equal(starts.length, 2)
})

test("a withdrawn steering mention is not a permission denial", { timeout: 5000 }, async t => {
  const { starts, reply, workspace } = await sharedThread(t)
  const settings = (await workspace.current())!
  const ts = "1700.102"
  const expected = '"slack.disposition":"cancelled","slack.reason":"withdrawn"'
  let finish!: () => void
  const finished = new Promise<void>(resolve => { finish = resolve })
  const logs = t.mock.method(console, "info", (line: string) => {
    if (line.includes(expected)) finish()
  })
  const route = workspace.steering.route.bind(workspace.steering)
  t.mock.method(workspace.steering, "route", async (...args: Parameters<typeof route>) => {
    const result = await route(...args)
    if (typeof result === "object" && result.allowed) {
      const allowed = result.allowed
      result.allowed = async () => {
        const mention = reply(ts, "steer")
        await workspace.observeEvent({
          ...mention, event: { ...mention.event, type: "message", subtype: "message_deleted", deleted_ts: ts },
        }, settings)
        return allowed()
      }
    }
    return result
  })
  await workspace.handleEvent(reply(ts, "steer"), settings)
  await finished
  assert.equal(starts.length, 1)
  assert.ok(!logs.mock.calls.some(call => String(call.arguments[0]).includes('"slack.reason":"not_allowed_to_steer"')))
})

test("!effort distinguishes a model without levels from an unavailable catalog", async t => {
  let levels: Awaited<ReturnType<SlackEffortCatalog>> = []
  const { starts, send, reply, store } = await sharedThread(t, undefined, async () => levels)
  const command = (ts: string, text: string) => send(reply(ts, text, "U2"))
  assert.match((await command("1700.101", "!effort high"))!, /doesn’t declare effort levels/)
  assert.match((await command("1700.102", "!effort"))!, /doesn’t declare effort levels/)
  levels = undefined
  assert.match((await command("1700.103", "!effort high"))!, /couldn’t confirm/)
  assert.match((await command("1700.104", "!effort"))!, /couldn’t confirm/)
  assert.equal((await store.getSession(starts[0].sessionId))?.reasoningEffort, null)
  levels = ["low", "high"]
  assert.match((await command("1700.105", "!effort high"))!, /High.*from the next turn/)
  assert.equal((await store.getSession(starts[0].sessionId))?.reasoningEffort, "high")
})

test("session commands show and change the model for the thread owner only", async t => {
  const { starts, send, reply, store } = await sharedThread(t)
  const sessionId = starts[0].sessionId
  assert.equal(await send(reply("1700.101", "!help", "U2")), slackCommandHelp)
  assert.equal(await send(reply("1700.102", "!help")), slackCommandHelp)
  assert.match((await send(reply("1700.103", "!model", "U2")))!, /model `anthropic\/claude-fable-5`/)
  assert.match((await send(reply("1700.104", "!model test/model-x")))!, /Only the session owner can change the harness or model/)
  await store.updateSession(sessionId, { reasoningEffort: "max" })
  assert.match((await send(reply("1700.105", "!model test/model-x", "U2")))!, /Switching to `test\/model-x`/)
  assert.equal((await store.getSession(sessionId))!.reasoningEffort, null)
  assert.equal((await store.getSession(sessionId))!.modelId, "test/model-x")
  assert.match((await send(reply("1700.106", "!model test/model-x", "U2")))!, /Already using/)
  // A malformed known command replies with usage instead of starting a turn.
  assert.equal(await send(reply("1700.107", "!model one two", "U2")), slackCommandHelp)
  assert.equal(starts.length, 1)
  // A slash prompt for the coding agent still becomes a turn.
  await send(reply("1700.108", "/compact now", "U2"))
  assert.equal(starts.length, 2)
  assert.equal(starts[1].message?.text, "/compact now")
})

test("the signed Slack webhook routes a mention to the model command even if the message event arrives first", async t => {
  const { delivered, reply, starts, workspace } = await sharedThread(t)
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  delivered.length = 0

  const mention = reply("1700.201", "!model", "U2")
  await signedEvent(app, { ...mention, event_id: "Ev-message", event: { ...mention.event, type: "message" } })
  await signedEvent(app, mention)
  await signedEvent(app, mention)

  assert.equal(starts.length, 1)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /model `anthropic\/claude-fable-5`/)
})

test("Slack switches harnesses in the same session and keeps the thread there", async t => {
  const { starts, send, reply, store, turns, sessions } = await sharedThread(t)
  const id = starts[0].sessionId
  turns.switchHarness = sessions.switchHarness.bind(sessions)
  for (const run of await store.listRuns(id)) await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  await store.updateSession(id, { status: "idle" })
  const result = await send(reply("1700.101", "!harness codex", "U2"))
  assert.match(result!, /Switched to Codex/)
  assert.doesNotMatch(result!, /linked session/)
  assert.equal((await store.getSession(id))?.harnessId, "codex")
  assert.equal((await store.listSessions()).length, 1)
  await send(reply("1700.102", "continue here", "U2", "message"))
  assert.equal(starts.length, 2)
  assert.equal(starts.at(-1)?.sessionId, id)
})

test("the owner can switch the agent and the thread follows the linked session", async t => {
  const { starts, send, reply, store, turns } = await sharedThread(t)
  const source = (await store.getSession(starts[0].sessionId))!
  assert.equal(source.harnessId, "claude-code")
  assert.match((await send(reply("1700.101", "!agent", "U2")))!, /Available harnesses: `claude-code`, `codex`/)
  assert.match((await send(reply("1700.102", "!agent warp", "U2")))!, /don’t know the harness `warp`/)
  assert.match((await send(reply("1700.103", "!agent claude-code", "U2")))!, /Pick a different harness/)
  assert.match((await send(reply("1700.104", "!agent codex", "U2")))!, /Switching harnesses isn’t available here/)
  assert.match((await send(reply("1700.105", "!agent codex", "U3")))!, /Only the session owner/)
  turns.switchHarness = async params => {
    assert.equal(params.sessionId, source.id)
    assert.equal(params.userId, source.userId)
    return store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId,
      modelId: params.modelId ?? source.modelId, linkedFromSessionId: source.id,
    })
  }
  assert.match((await send(reply("1700.106", "!agent codex test/model-y", "U2")))!, /Switched to Codex with model `test\/model-y`.*continues there/)
  const linked = (await store.listSessions()).find(session => session.id !== source.id)!
  assert.equal(linked.harnessId, "codex")
  assert.equal(linked.modelId, "test/model-y")
  await send(reply("1700.107", "continue here", "U2", "message"))
  assert.equal(starts.length, 2)
  assert.equal(starts.at(-1)?.sessionId, linked.id)
  turns.switchHarness = async () => { throw new SessionBusy() }
  assert.match((await send(reply("1700.108", "!agent claude-code", "U2")))!, /busy/)
})

test("Slack pickers and switches skip harnesses an admin disabled", async t => {
  const { send, reply, store, starts, sessions, turns, delivered, root, workspace } = await sharedThread(t)
  turns.listHarnesses = sessions.listHarnesses.bind(sessions)
  turns.listEnabledHarnesses = sessions.listEnabledHarnesses.bind(sessions)
  turns.switchHarness = async () => assert.fail("a disabled harness must not switch")
  await store.putSetting("disabled_harnesses", { disabledHarnessIds: ["codex"] })
  assert.match((await send(reply("1700.101", "!agent codex", "U2")))!,
    /The Codex harness is disabled by an administrator\. Available harnesses: `claude-code`, `hermes`, `antigravity`, `opencode`, `pi`, `copilot`, `custom`\. Your session stays on Claude Code with model `/)
  assert.match((await send(reply("1700.102", "use codex", "U2")))!, /The Codex harness is disabled by an administrator.*Your session stays on Claude Code/)
  assert.match((await send(reply("1700.103", "!agent", "U2")))!, /Available harnesses: `claude-code`, `hermes`, `antigravity`, `opencode`, `pi`, `copilot`, `custom`\./)
  const picker = (delivered.at(-1)!.blocks as Array<Record<string, unknown>>).find(block => block.block_id === `moyai_pick:${root}`)!
  const agents = await workspace.suggestOptions({
    type: "block_suggestion", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    block_id: picker.block_id, action_id: "pick_agent", value: "",
  }, (await workspace.current())!)
  assert.deepEqual(agents.options?.map(option => option.value), ["claude-code", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"])
  // Re-enabling restores the full catalog without a restart.
  await store.putSetting("disabled_harnesses", null)
  assert.match((await send(reply("1700.104", "!agent", "U2")))!, /Available harnesses: `claude-code`, `codex`, `hermes`, `antigravity`, `opencode`, `pi`, `copilot`, `custom`\./)
  assert.equal(starts.length, 1)
})

test("the owner saves, lists, applies and deletes agent × model profiles", async t => {
  const { send, reply, store, starts, turns, delivered, root } = await sharedThread(t)
  const source = (await store.getSession(starts[0].sessionId))!
  assert.match((await send(reply("1700.101", "!agent codex", "U2")))!, /Switching harnesses isn’t available here/)
  assert.match((await send(reply("1700.102", "!profile save fast", "U3")))!, /Only the session owner/)
  assert.match((await send(reply("1700.103", "!profile save fast", "U2")))!, /Saved `fast` → Claude Code · `anthropic\/claude-fable-5`/)
  assert.match((await send(reply("1700.104", "!profile", "U2")))!, /Now running Claude Code/)
  const picker = delivered.at(-1)!
  const actions = (picker.blocks as Array<Record<string, unknown>>).find(block => block.type === "actions")!
  assert.equal(actions.block_id, `moyai_profile:${root}`)
  const [select, save] = actions.elements as Array<Record<string, any>>
  assert.equal(select.action_id, "pick_profile")
  assert.equal(select.type, "static_select")
  assert.equal(select.initial_option.value, "fast")
  assert.deepEqual([save.action_id, save.text.text], ["save", "Save"])
  // Applying a profile on the same agent only moves the model back.
  await store.updateSession(source.id, { modelId: "test/drifted" })
  assert.match((await send(reply("1700.105", "!profile fast", "U2")))!, /Switching to `anthropic\/claude-fable-5`/)
  assert.equal((await store.getSession(source.id))!.modelId, "anthropic/claude-fable-5")
  // !agent with both arguments sets the agent and model together in one command.
  turns.switchHarness = async params => store.createSession({
    ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId,
    modelId: params.modelId ?? source.modelId, linkedFromSessionId: source.id,
  })
  assert.match((await send(reply("1700.106", "!agent codex test/model-y", "U2")))!,
    /Switched to Codex with model `test\/model-y`.*continues there/)
  assert.match((await send(reply("1700.107", "!profile save beast", "U2")))!, /Saved `beast` → Codex · `test\/model-y`/)
  assert.match((await send(reply("1700.108", "!profile delete fast", "U2")))!, /Deleted profile `fast`/)
  assert.match((await send(reply("1700.109", "!profile fast", "U2")))!, /No profile named `fast`/)
  assert.equal(starts.length, 1)
})

test("!agent and !model render pickers whose staged choice applies on Save", async t => {
  const { send, reply, store, starts, turns, workspace, responses, delivered, root } = await sharedThread(t,
    async () => ["anthropic/claude-fable-5", "openai/gpt-5"].map(id => ({ id, provider: "litellm" })))
  const source = (await store.getSession(starts[0].sessionId))!
  assert.match((await send(reply("1700.101", "!agent", "U2")))!, /Available harnesses: `claude-code`, `codex`/)
  const agents = (delivered.at(-1)!.blocks as Array<Record<string, unknown>>).find(block => block.block_id === `moyai_pick:${root}`)!
  const [agentSelect, agentSave] = agents.elements as Array<Record<string, any>>
  assert.equal(agentSelect.type, "static_select")
  assert.equal(agentSelect.initial_option.value, "claude-code")
  assert.equal(agentSave.action_id, "save")
  // A bare slash reply works without tagging the bot.
  assert.match((await send(reply("1700.102", "!model", "U2", "message")))!, /model `anthropic\/claude-fable-5`/)
  const models = (delivered.at(-1)!.blocks as Array<Record<string, unknown>>).find(block => block.block_id === `moyai_pick_model:${root}`)!
  const [select] = models.elements as Array<Record<string, any>>
  assert.equal(select.action_id, "pick_model")
  assert.equal(select.type, "static_select")
  assert.equal(select.initial_option.value, "anthropic/claude-fable-5")
  const save = (actionTs: string, blockId: string, selectId: string, value?: string) => ({
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U2" },
    channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/9/z",
    actions: [{ action_ts: actionTs, block_id: blockId, action_id: "save" }],
    ...(value !== undefined ? { state: { values: { [blockId]: { [selectId]: { selected_option: { value } } } } } } : {}),
  })
  // Saving before picking explains instead of applying anything.
  await workspace.handleInteraction(save("1701.000", `moyai_pick_model:${root}`, "pick_model"))
  assert.match(responses.at(-1)!.text, /Pick a model from the dropdown first/)
  await workspace.handleInteraction(save("1701.001", `moyai_pick_model:${root}`, "pick_model", "openai/gpt-5"))
  assert.match(responses.at(-1)!.text, /Switching to `openai\/gpt-5`/)
  assert.equal((await store.getSession(source.id))!.modelId, "openai/gpt-5")
  turns.switchHarness = async params => store.createSession({
    ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId,
    modelId: params.modelId ?? "openai/gpt-5", linkedFromSessionId: source.id,
  })
  await workspace.handleInteraction(save("1701.002", `moyai_pick:${root}`, "pick_agent", "codex"))
  assert.match(responses.at(-1)!.text, /Switched to Codex with model `openai\/gpt-5`.*continues there/)
  // The thread now follows the linked session, so the same Save reports no change.
  await workspace.handleInteraction(save("1701.003", `moyai_pick:${root}`, "pick_agent", "codex"))
  assert.match(responses.at(-1)!.text, /Already running Codex/)
  assert.equal(starts.length, 1)
})

test("a thread owner's mentioned !model includes large catalog options without a suggestion request", async t => {
  const ids = Array.from({ length: 125 }, (_, i) => `models/model-${i}`)
  const { send, reply, delivered, root } = await sharedThread(t,
    async () => ids.map(id => ({ id, provider: "litellm" })))
  await send(reply("1700.101", "!model", "U2"))
  const blocks = delivered.at(-1)?.blocks as KnownBlock[] | undefined
  const actions = blocks?.find(block => block.type === "actions" && block.block_id === `moyai_pick_model:${root}`)
  assert.equal(actions?.type, "actions")
  const select = actions.elements[0]
  assert.equal(select.type, "static_select")
  assert.deepEqual(new Set(select.option_groups?.flatMap(group => group.options.map(option => option.value))), new Set(ids))
})

const opusCatalog = async () => [config.defaultModel, "anthropic/claude-opus-5-6", "bedrock/anthropic.claude-opus-5-6", "openai/gpt-5", "openai/gpt-5-mini"]
  .map(id => ({ id, provider: "litellm" }))

test("a typed model name resolves to its gateway ID, and an unknown one offers the picker", async t => {
  const { send, reply, store, starts, delivered, root } = await sharedThread(t, opusCatalog)
  const current = async () => (await store.getSession(starts[0].sessionId))!.modelId
  const before = await current()
  assert.match((await send(reply("1700.101", "!model claude-opus-9", "U2")))!, /couldn’t find model `claude-opus-9`/)
  assert.equal(await current(), before)
  const blocks = delivered.at(-1)!.blocks as KnownBlock[]
  assert.ok(JSON.stringify(blocks[0]).includes(
    `I couldn’t find model \`claude-opus-9\` in your catalog. Your session stays on Claude Code with model \`${before}\`.`))
  assert.ok(blocks.some(block => block.block_id === `moyai_pick_model:${root}`))
  assert.match((await send(reply("1700.102", "!model gpt", "U2")))!, /Several models match `gpt`/)
  assert.equal(await current(), before)
  assert.equal(await send(reply("1700.103", "!model claude-opus-5-6", "U2")), "Switching to `anthropic/claude-opus-5-6` from the next turn.")
  assert.equal(await current(), "anthropic/claude-opus-5-6")
  assert.match((await send(slackEvent("!model claude-opus-9", "channel", "U2", { ts: "1800.100" })))!, /couldn’t find model/)
  assert.equal((await store.listSessions()).length, 1)
  assert.equal(starts.length, 1)
})

test("an unreadable catalog keeps the typed model ID", async t => {
  const { send, reply, store, starts } = await sharedThread(t, async () => { throw new Error("offline") })
  assert.match((await send(reply("1700.101", "!model claude-opus-5-6", "U2")))!, /Switching to `claude-opus-5-6`.*If the model id is wrong/)
  assert.equal((await store.getSession(starts[0].sessionId))!.modelId, "claude-opus-5-6")
})

test("DM commands change the thread's session instead of prompting the agent", async t => {
  const { send, store, starts, turns, delivered, responses, workspace } = await sharedThread(t, opusCatalog)
  const dm = (text: string, ts: string, threadTs?: string) => send(slackEvent(text, "im", "U2", { ts, threadTs, parentUserId: threadTs && "U2" }))
  assert.match((await dm("!effort", "1900.100"))!, /Send me a task first/)
  assert.match((await dm("!allow <@U3>", "1900.101"))!, /direct messages are private/)
  assert.equal(await dm("!help", "1900.102"), slackCommandHelp)
  assert.equal((await store.listSessions()).length, 1)
  // With no session yet, the command opens one.
  const root = "1900.103"
  assert.match((await dm("!model", root))!, /Started a session.*Reply in the thread on \[your original command\]\(https:\/\/slack\.com\/archives\/D1\/p1900103\) to give it a task/)
  const session = (await store.listSessions()).find(item => item.id !== starts[0].sessionId)!
  assert.match((await dm("!model claude-opus-5-6", "1900.104", root))!, /Switching to `anthropic\/claude-opus-5-6`/)
  assert.equal((await store.getSession(session.id))!.modelId, "anthropic/claude-opus-5-6")
  assert.match((await dm(" /model", "1900.105", root))!, /This session runs Claude Code with model `anthropic\/claude-opus-5-6`/)
  const block = `moyai_pick_model:${root}`
  assert.ok((delivered.at(-1)!.blocks as KnownBlock[]).some(item => item.block_id === block))
  assert.equal(starts.length, 1)
  const save = (user: string, actionTs: string, blockId: string, select: string, value: string, channel = "D1") => ({
    type: "block_actions", team: { id: "T1" }, user: { id: user }, channel: { id: channel },
    response_url: "https://hooks.slack.com/actions/T1/123/abc",
    actions: [{ block_id: blockId, action_id: "save", action_ts: actionTs }],
    state: { values: { [blockId]: { [select]: { selected_option: { value } } } } },
  })
  await workspace.handleInteraction(save("U3", "1901.001", block, "pick_model", "openai/gpt-5"))
  await workspace.handleInteraction(save("U2", "1901.002", block, "pick_model", "openai/gpt-5", "C1"))
  assert.equal((await store.getSession(session.id))!.modelId, "anthropic/claude-opus-5-6")
  await workspace.handleInteraction(save("U2", "1901.003", block, "pick_model", "openai/gpt-5"))
  assert.equal((await store.getSession(session.id))!.modelId, "openai/gpt-5")
  // A harness switch moves the DM thread to the linked session.
  turns.switchHarness = async params => store.createSession({
    ...session, id: `sess-${randomUUID()}`, harnessId: params.harnessId, linkedFromSessionId: session.id,
  })
  await workspace.handleInteraction(save("U2", "1901.004", `moyai_pick:${root}`, "pick_agent", "codex"))
  assert.match(responses.at(-1)!.text, /Switched to Codex.*This thread now continues there/)
  const linked = (await store.listSessions()).find(item => item.linkedFromSessionId === session.id)!
  await dm("do the thing", "1900.106", root)
  assert.equal(starts.at(-1)!.sessionId, linked.id)
  // Prompts meant for the agent still reach it.
  await dm(" /review", "1900.107", root)
  assert.equal(starts.length, 3)
})

test("a DM thread switching harness leaves the legacy unthreaded session claimed", async t => {
  const { send, store, starts, workspace, installation } = await sharedThread(t)
  const { messages } = workspace
  await send(slackEvent("start", "im", "U2", { ts: "1900.100" }))
  const original = (await store.getSession(starts[1].sessionId))!
  const link = async () => (await store.createSession({ ...original, id: `sess-${randomUUID()}`, linkedFromSessionId: original.id })).id
  const [main, side] = [await link(), await link()]
  const bind = (conversation: string, from: string | null, to: string) =>
    messages.rebindConversation(installation, "U2", user.id, conversation, from, to)
  assert.ok(await bind("D1", null, main))
  await messages.aliasConversation(installation, "U2", { userId: user.id, teamId: user.teamId }, "D1", "D1:1900.200", main)
  assert.ok(await bind("D1:1900.200", main, side))
  assert.equal((await messages.conversationSession(installation, "U2", user.id, "D1"))?.id, main)
  assert.equal(await bind("C1:1900.300", null, main), false)
})

test("a command in a DM thread changes that thread's session only", async t => {
  const { send, store, starts } = await sharedThread(t, opusCatalog)
  await send(slackEvent("main chat", "im", "U2", { ts: "1900.100" }))
  await send(slackEvent("side thread", "im", "U2", { ts: "1900.201", threadTs: "1900.200", parentUserId: "U2" }))
  const [, main, side] = starts
  assert.notEqual(main.sessionId, side.sessionId)
  const before = (await store.getSession(main.sessionId))!.modelId
  await send(slackEvent("!model gpt-5", "im", "U2", { ts: "1900.202", threadTs: "1900.200", parentUserId: "U2" }))
  assert.equal((await store.getSession(side.sessionId))!.modelId, "openai/gpt-5")
  assert.equal((await store.getSession(main.sessionId))!.modelId, before)
  assert.equal(starts.length, 3)
})

test("a mentioned !model opens the thread's session and shows the picker", async t => {
  const { send, store, starts, delivered } = await sharedThread(t,
    async () => ["anthropic/claude-fable-5", "openai/gpt-5"].map(id => ({ id, provider: "litellm" })))
  // A bare slash reply in a thread Moyai doesn't know still explains how to start.
  assert.match((await send(slackEvent("!model", "channel", "U2", { ts: "1800.099", threadTs: "1799.100", type: "message" })))!,
    /Start a session in this thread first, or mention me/)
  assert.equal((await store.listSessions()).length, 1)
  const opened = await send(slackEvent("!model", "channel", "U2", { ts: "1800.100" }))
  assert.match(opened!, /Started a session running Claude Code with model `anthropic\/claude-fable-5`/)
  const created = (await store.listSessions()).find(session => session.id !== starts[0].sessionId)!
  assert.equal(created.harnessId, "claude-code")
  const picker = (delivered.at(-1)!.blocks as Array<Record<string, unknown>>)
    .find(block => block.block_id === "moyai_pick_model:1800.100")
  assert.ok(picker, "the opener reply carries the model picker")
  assert.equal(starts.length, 1)
  // Simulate inbox recovery after binding but before admission.
  assert.match((await send(slackEvent("!model", "channel", "U2", { ts: "1800.100" })))!, /Started a session/)
  assert.equal(starts.length, 1)
  assert.equal((await store.listSessions()).length, 2)
  // The next reply becomes the session's first turn.
  await send(slackEvent("do the thing", "channel", "U2", { ts: "1800.101", threadTs: "1800.100", type: "message" }))
  assert.equal(starts.length, 2)
  assert.equal(starts[1].sessionId, created.id)
})

test("all opening pickers show the session link and first task instructions in Slack", async t => {
  const { send, delivered, starts } = await sharedThread(t, async () => [config.defaultModel, "test/model"].map(id => ({ id, provider: "litellm" })))
  for (const [i, command] of ["!agent", "!model", "!profile"].entries()) {
    const fallback = await send(slackEvent(command, "channel", "U2", { ts: `1800.11${i}` }))
    const hint = `Reply in the thread on <https://slack.com/archives/C1/p180011${i}|your original command> to give it a task.`
    assert.ok(fallback && formatSlackReply(fallback).includes(hint))
    const blocks = JSON.stringify(delivered.at(-1)!.blocks)
    assert.match(blocks, /Session started.*\/sessions\//)
    assert.ok(blocks.includes(hint))
  }
  assert.equal(starts.length, 1)
})

test("top-level Slack commands reply to the requester without an existing thread", async t => {
  const { send, delivered, root, reply } = await sharedThread(t, async () => [config.defaultModel, "test/model"].map(id => ({ id, provider: "litellm" })))
  for (const [i, command] of ["!model", "!harness", "!help"].entries()) {
    assert.ok(await send(slackEvent(command, "channel", "U2", { ts: `1800.12${i}` })))
    const { channel, senderId, threadTs } = delivered.at(-1)!.target
    assert.deepEqual({ channel, senderId, threadTs }, { channel: "C1", senderId: "U2", threadTs: undefined })
  }
  assert.equal(await send(reply("1700.101", "!help", "U2")), slackCommandHelp)
  assert.deepEqual(delivered.at(-1)!.target, { channel: "C1", senderId: "U2", threadTs: root })
})

test("an opening !agent mention starts the session on that agent and model directly", async t => {
  const { send, store, starts } = await sharedThread(t)
  assert.match((await send(slackEvent("!agent warp", "channel", "U2", { ts: "1800.200" })))!,
    /don’t know the harness `warp`/)
  assert.equal((await store.listSessions()).length, 1)
  const opened = await send(slackEvent("!agent codex test/model-y", "channel", "U2", { ts: "1800.201" }))
  assert.match(opened!, /Started a session running Codex with model `test\/model-y`/)
  const created = (await store.listSessions()).find(session => session.harnessId === "codex")!
  assert.equal(created.modelId, "test/model-y")
  assert.equal(starts.length, 1)
})

test("profile edits need a session and rejected openers do not reserve a thread", async t => {
  const { send, store, starts } = await sharedThread(t)
  for (const [ts, op] of [["1800.210", "save"], ["1800.211", "delete"]]) {
    assert.match((await send(slackEvent(`!profile ${op} fast`, "channel", "U2", { ts })))!, /Start a session/)
  }
  assert.match((await send(slackEvent("!profile missing", "channel", "U2", { ts: "1800.212" })))!, /No profile named/)
  assert.equal((await store.listSessions()).length, 1)
  const opened = await send(slackEvent("!agent codex", "channel", "U3", { ts: "1800.213", threadTs: "1800.212" }))
  assert.match(opened!, /Started a session running Codex/)
  assert.equal(starts.length, 1)
})

test("an opening !profile mention starts the session with the saved pair", async t => {
  const { send, reply, store, starts } = await sharedThread(t)
  assert.match((await send(reply("1700.150", "!model test/model-x", "U2")))!, /Switching to `test\/model-x`/)
  assert.match((await send(reply("1700.151", "!profile save fast", "U2")))!, /Saved `fast`/)
  assert.match((await send(slackEvent("!profile missing", "channel", "U2", { ts: "1800.300" })))!,
    /No profile named `missing`/)
  const opened = await send(slackEvent("!profile fast", "channel", "U2", { ts: "1800.301" }))
  assert.match(opened!, /Started a session running Claude Code with model `test\/model-x`/)
  const created = (await store.listSessions()).find(session =>
    session.id !== starts[0].sessionId && session.modelId === "test/model-x")!
  assert.equal(created.harnessId, "claude-code")
  assert.equal(starts.length, 1)
})

test("a model Save waits for an in-flight agent Save and updates the linked session", async t => {
  const { store, starts, turns, workspace, root } = await sharedThread(t)
  const source = (await store.getSession(starts[0].sessionId))!
  let entered!: () => void
  let release!: () => void
  const switching = new Promise<void>(resolve => { entered = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  turns.switchHarness = async params => {
    entered()
    await resume
    return store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId, linkedFromSessionId: source.id,
    })
  }
  const click = (actionTs: string, blockId: string, selectId: string, value: string) => ({
    type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    actions: [{ action_ts: actionTs, block_id: blockId, action_id: "save" }],
    state: { values: { [blockId]: { [selectId]: { selected_option: { value } } } } },
  })
  const agent = workspace.handleInteraction(click("1701.001", `moyai_pick:${root}`, "pick_agent", "codex"))
  await switching
  const model = workspace.handleInteraction(
    click("1701.002", `moyai_pick_model:${root}`, "pick_model", "test/new-model"))
  try {
    await Promise.race([model, new Promise(resolve => setImmediate(resolve))])
  } finally {
    release()
  }
  await Promise.all([agent, model])
  const linked = (await store.listSessions()).find(session => session.linkedFromSessionId === source.id)
  assert.equal(linked?.modelId, "test/new-model")
  assert.equal((await store.getSession(source.id))?.modelId, source.modelId)
})

test("a failed signed Save remains pending and is recovered without Slack redelivery", async t => {
  const { store, starts, workspace, root } = await sharedThread(t)
  const source = (await store.getSession(starts[0].sessionId))!
  const update = store.updateSession.bind(store)
  let failed = false
  t.mock.method(store, "updateSession", async (...args: Parameters<typeof store.updateSession>) => {
    if (!failed) {
      failed = true
      throw new Error("temporary storage failure")
    }
    return update(...args)
  })
  const click = {
    type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    actions: [{ action_ts: "1701.001", block_id: `moyai_pick_model:${root}`, action_id: "save" }],
    state: { values: { [`moyai_pick_model:${root}`]: { pick_model: { selected_option: { value: "test/recovered-model" } } } } },
  }
  await assert.rejects(workspace.handleInteraction(click), /temporary storage failure/)
  assert.equal((await store.getSession(source.id))?.modelId, source.modelId)
  await workspace.recover()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await store.getSession(source.id))?.modelId, "test/recovered-model")
})

test("a picker cannot change an old thread after the owner relinks on another team", async t => {
  const { workspace, send, login, store, starts, root, installation } = await sharedThread(t)
  const original = (await store.getSession(starts[0].sessionId))!
  const moved = { ...user, teamId: "new-team" }
  await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
    user: moved, revision: "moved", expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  const code = (await send(slackEvent("link", "im", "U2")))!.split("`")[1]
  await workspace.messages.link(installation, code, moved, false)
  assert.equal((await workspace.messages.profile(installation, "U2"))?.account.teamId, moved.teamId)
  const block = `moyai_pick_model:${root}`
  assert.deepEqual(await workspace.suggestOptions({
    type: "block_suggestion", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    block_id: `moyai_pick:${root}`, action_id: "pick_agent", value: "",
  }, (await workspace.current())!), { options: [] })
  await workspace.handleInteraction({
    type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    actions: [{ block_id: block, action_id: "save", action_ts: "1701.001" }],
    state: { values: { [block]: { pick_model: { selected_option: { value: "test/other" } } } } },
  })
  assert.equal((await store.getSession(original.id))!.modelId, original.modelId)
})

test("a profile named constructor is available only after the owner saves it", async t => {
  const { send, reply } = await sharedThread(t)
  assert.match((await send(reply("1700.101", "!profile constructor", "U2")))!, /No profile named/)
  assert.match((await send(reply("1700.102", "!profile save constructor", "U2")))!, /Saved `constructor`/)
  assert.match((await send(reply("1700.103", "!profile constructor", "U2")))!, /Already using/)
})

function postInteraction(app: ReturnType<typeof Fastify>, payload: object, signed = true) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
  const headers = {
    ...signSlackBody(signed ? appCreds.signingSecret : "wrong-secret", body),
    "content-type": "application/x-www-form-urlencoded",
  }
  return app.inject({ method: "POST", url: "/hooks/slack/interactive", headers, payload: body })
}

test("signed suggestions search all three menus for the linked thread owner without applying a pick", async t => {
  let loads = 0
  const { workspace, root, send, reply, starts, store, responses } = await sharedThread(t, async () => {
    loads++
    const entries = [config.defaultModel, ...Array.from({ length: 150 }, (_, i) => `a/model-${i}`), "openai/gpt-5", "openai/gpt-5"]
      .map(id => ({ id, provider: "litellm" }))
    return [...entries, { id: "unprefixed-model", provider: "openai" }]
  })
  loads = 0 // Opening the thread checked its model.
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const search = {
    type: "block_suggestion", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    block_id: `moyai_pick_model:${root}`, action_id: "pick_model", value: "GPT",
  }
  const suggest = async (changes: object) => (await postInteraction(app, { ...search, ...changes })).json()
  assert.equal((await postInteraction(app, search, false)).statusCode, 401)
  for (const invalid of [
    { user: { id: "U3" } }, { team: { id: "T2" } }, { channel: { id: "C2" } },
    { action_id: "pick_agent" }, { block_id: "moyai_pick_model:1.2" }, { value: null },
  ]) assert.deepEqual(await suggest(invalid), { options: [] })
  assert.equal(loads, 0)
  await send(reply("1700.101", "!model", "U2"))
  const models = await suggest({})
  assert.equal(models.option_groups[0].label.text, "openai")
  assert.deepEqual(models.option_groups[0].options.map((item: { value: string }) => item.value), ["openai/gpt-5"])
  const provider = await suggest({ value: "openai" })
  assert.equal(provider.option_groups[0].label.text, "openai")
  assert.deepEqual(provider.option_groups[0].options.map((item: { value: string }) => item.value),
    ["openai/gpt-5", "unprefixed-model"])
  assert.deepEqual(await suggest({ value: "unknown" }), { options: [] })
  assert.equal(loads, 1)
  const agents = await suggest({ block_id: `moyai_pick:${root}`, action_id: "pick_agent", value: "CODEX" })
  assert.equal(agents.options[0].value, "codex")
  const browse = await suggest({
    block_id: `moyai_pick:${root}`, action_id: "pick_agent", value: "",
    channel: undefined, container: { type: "message", channel_id: "C1" },
  })
  assert.deepEqual(browse.options.map((item: { value: string }) => item.value), ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"])
  await send(reply("1700.102", "!profile save fast", "U2"))
  const profiles = { block_id: `moyai_profile:${root}`, action_id: "pick_profile", value: "fable" }
  assert.equal((await suggest(profiles)).options[0].value, "fast")
  assert.equal((await suggest({ ...profiles, value: "FAST" })).options[0].value, "fast")
  assert.deepEqual(await suggest({ ...profiles, user: { id: "U3" } }), { options: [] })
  assert.equal((await store.getSession(starts[0].sessionId))!.modelId, "anthropic/claude-fable-5")
  assert.equal(responses.length, 0)
})

test("a profile Save tap applies the saved agent and model for the owner only", async t => {
  const { send, reply, store, starts, turns, workspace, responses, root } = await sharedThread(t)
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const source = (await store.getSession(starts[0].sessionId))!
  await send(reply("1700.101", "!profile save base", "U2"))
  const click = (user: string, name: string, actionTs: string) => ({
    type: "block_actions",
    team: { id: "T1" },
    user: { id: user },
    channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/123/abc",
    actions: [{ type: "button", block_id: `moyai_profile:${root}`, action_id: "save", action_ts: actionTs }],
    state: { values: { [`moyai_profile:${root}`]: { pick_profile: { selected_option: { value: name } } } } },
  })
  const post = (payload: object, signed = true) => postInteraction(app, payload, signed)
  const settle = async (count: number) => {
    const deadline = Date.now() + 2000
    while (responses.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(responses.length, count)
  }
  assert.equal((await post(click("U2", "base", "1700.900"), false)).statusCode, 401)
  await settle(0)
  // A teammate's tap has no conversation binding and changes nothing.
  assert.equal((await post(click("U3", "base", "1700.901"))).statusCode, 200)
  await settle(1)
  assert.match(responses[0].text, /Only the session owner/)
  await store.updateSession(source.id, { modelId: "test/drifted" })
  assert.equal((await post(click("U2", "base", "1700.902"))).statusCode, 200)
  await settle(2)
  assert.match(responses[1].text, /Switching to `anthropic\/claude-fable-5`/)
  assert.equal((await store.getSession(source.id))!.modelId, "anthropic/claude-fable-5")
  // Slack redelivery of the same click applies once.
  assert.equal((await post(click("U2", "base", "1700.902"))).statusCode, 200)
  await settle(2)
  // A saved profile can move the thread to another agent in one Save.
  turns.switchHarness = async params => store.createSession({
    ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId,
    modelId: params.modelId ?? source.modelId, linkedFromSessionId: source.id,
  })
  await send(reply("1700.102", "!agent codex test/model-y", "U2"))
  await send(reply("1700.103", "!profile save beast", "U2"))
  await workspace.handleInteraction(click("U2", "base", "1700.903"))
  const linked = (await store.listSessions()).filter(session => session.id !== source.id)
  assert.equal(linked.length, 2)
  assert.match(responses.at(-1)!.text, /Switched to Claude Code with model `anthropic\/claude-fable-5`.*continues there/)
  assert.equal(starts.length, 1)
})

test("an owner can switch model and harness from plain Slack replies", async t => {
  const { delivered, reply, starts, store, turns, workspace } = await sharedThread(t, async (userId, revision) => {
    assert.equal(userId, user.id)
    assert.equal(revision, "first")
    return [config.defaultModel, "anthropic/claude-haiku-4-5", "openai/gpt-5", "openai/gpt-5-mini"].map(id => ({ id, provider: "litellm" }))
  })
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const source = (await store.getSession(starts[0].sessionId))!
  const change = async (timestamp: string, text: string, sender = "U2") => {
    await signedEvent(app, reply(timestamp, text, sender, "message"))
    return delivered.at(-1)?.text
  }
  turns.switchHarness = async params => {
    assert.equal(params.sessionId, source.id)
    assert.equal(params.userId, source.userId)
    return store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId,
      modelId: params.modelId ?? source.modelId, linkedFromSessionId: source.id,
    })
  }

  await change("1700.201", "switch to haiku", "U3")
  assert.equal((await store.getSession(source.id))!.modelId, source.modelId)
  assert.match((await change("1700.202", "switch to haiku"))!, /Switching to `anthropic\/claude-haiku-4-5`/)
  assert.equal((await store.getSession(source.id))!.modelId, "anthropic/claude-haiku-4-5")
  assert.match((await change("1700.203", "change my model to gpt"))!, /Several models match/)
  assert.equal((await store.getSession(source.id))!.modelId, "anthropic/claude-haiku-4-5")
  assert.match((await change("1700.2035", "switch the model to gpt-5 with reasoning"))!,
    /Switching to `openai\/gpt-5`/)
  assert.equal((await store.getSession(source.id))!.modelId, "openai/gpt-5")
  assert.match((await change("1700.204", "Please switch the harness to Codex with model gpt-5."))!,
    /Switched to Codex with model `openai\/gpt-5`.*continues there/)
  const linked = (await store.listSessions()).find(session => session.linkedFromSessionId === source.id)!
  assert.equal(linked.harnessId, "codex")
  assert.equal(linked.modelId, "openai/gpt-5")
  assert.equal(starts.length, 1)
  await change("1700.205", "switch to the bugfix branch")
  assert.equal(starts.at(-1)?.sessionId, linked.id)
  assert.equal(starts.at(-1)?.message?.text, "switch to the bugfix branch")
  await change("1700.206", "switch to the release branch with the latest fixes")
  assert.equal(starts.at(-1)?.sessionId, linked.id)
  assert.equal(starts.at(-1)?.message?.text, "switch to the release branch with the latest fixes")
  await change("1700.207", "switch to gpt")
  assert.equal(starts.at(-1)?.message?.text, "switch to gpt")
  assert.equal((await store.getSession(linked.id))?.modelId, "openai/gpt-5")
})

for (const outcome of ["match", "miss", "error"]) test(
  `a deleted Slack switch reply does not start a turn after a catalog ${outcome}`, { timeout: 5000 }, async t => {
  let entered!: () => void
  let resume!: () => void
  const resolving = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  let opened = false
  const { reply, starts, store, workspace, delivered } = await sharedThread(t, async () => {
    if (!opened) return haikuCatalog()
    entered()
    await gate
    if (outcome === "error") throw new Error("Model catalog unavailable")
    return haikuCatalog()
  })
  opened = true
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  let completed!: (response: Awaited<ReturnType<typeof handle>>) => void
  const handled = new Promise<Awaited<ReturnType<typeof handle>>>(resolve => { completed = resolve })
  const handle = workspace.messages.handle.bind(workspace.messages)
  t.mock.method(workspace.messages, "handle", async (...args: Parameters<typeof handle>) => {
    const response = await handle(...args)
    completed(response)
    return response
  })
  const request = reply("1700.201", outcome === "match" ? "switch to haiku" : "switch to release", "U2", "message")
  const deletion = {
    ...request, event_id: randomUUID(),
    event: { ...request.event, subtype: "message_deleted", previous_message: request.event },
  }
  const session = (await store.getSession(starts[0].sessionId))!
  const before = delivered.length
  try {
    await signedEvent(app, request)
    await resolving
    await signedEvent(app, deletion)
  } finally {
    resume()
  }
  assert.equal(await handled, undefined)
  assert.deepEqual(starts.map(turn => turn.message?.text), ["start"])
  assert.equal((await store.getSession(session.id))?.modelId, session.modelId)
  assert.equal(delivered.length, before)
})

test("Slack Haiku shorthand selects the newest concrete model on the current provider", async t => {
  const ids = [
    config.defaultModel, "anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5-20251001",
    "anthropic/claude-haiku-5-5", "anthropic/claude-haiku-latest",
    "bedrock/claude-haiku-latest", "bedrock/anthropic.claude-haiku-5-5",
    ...["", "eu.", "us.", "au.", "apac.", "jp.", "ca.", "in.", "global.", "us-gov."]
      .map(region => `bedrock/${region}anthropic.claude-haiku-4-5-20251001-v1:0`),
    ...["", "eu.", "us.", "apac.", "global."]
      .map(region => `bedrock/${region}anthropic.claude-3-5-haiku-20241022-v1:0`),
    ...["", "eu.", "us.", "au.", "apac.", "jp."]
      .map(region => `bedrock/${region}anthropic.claude-3-haiku-20240307-v1:0`),
    "anthropic/claude-3-5-haiku-latest", "vertex_ai/claude-haiku-4-5@20251001",
  ]
  const { delivered, reply, starts, store, turns, workspace } = await sharedThread(t, async () =>
    ids.map(id => ({ id, provider: "litellm" })))
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const sourceId = starts[0].sessionId
  await signedEvent(app, reply("1700.201", "switch to haiku", "U3", "message"))
  assert.equal(delivered.at(-1)?.text, "Only the session owner can change the harness or model.")
  await signedEvent(app, reply("1700.202", "switch to sonnet", "U2"))
  assert.equal(delivered.at(-1)?.text,
    `I couldn’t find model \`sonnet\` in your catalog. Your session stays on Claude Code with model \`${config.defaultModel}\`.`)
  await signedEvent(app, reply("1700.203", "switch to haiku", "U2"))
  assert.match(delivered.at(-1)!.text, /Switching to `anthropic\/claude-haiku-5-5`/)
  assert.equal((await store.getSession(sourceId))?.modelId, "anthropic/claude-haiku-5-5")
  assert.equal(starts.length, 1)
  const startTurn = turns.startTurn
  t.mock.method(turns, "startTurn", async (params: Parameters<typeof startTurn>[0]) => {
    assert.equal((await store.getSession(params.sessionId))?.modelId, "anthropic/claude-haiku-5-5")
    return startTurn(params)
  })
  await signedEvent(app, reply("1700.204", "what model are you?", "U2"))
  assert.equal(starts[1]?.sessionId, sourceId)

  ids.unshift("haiku")
  await signedEvent(app, reply("1700.205", "switch to haiku", "U2"))
  assert.equal((await store.getSession(sourceId))?.modelId, "haiku")
})

test("a pending model lookup does not let a later harness command overtake it", { timeout: 5000 }, async t => {
  let startLookup!: () => void
  let finishLookup!: () => void
  const lookingUp = new Promise<void>(resolve => { startLookup = resolve })
  const lookup = new Promise<void>(resolve => { finishLookup = resolve })
  let opened = false
  const { delivered, reply, starts, store, turns, workspace } = await sharedThread(t, async () => {
    if (!opened) return haikuCatalog()
    startLookup()
    await lookup
    return [{ id: "anthropic/claude-haiku-4-5", provider: "litellm" }]
  })
  opened = true
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const sourceId = starts[0].sessionId
  let switched!: () => void
  const switching = new Promise<void>(resolve => { switched = resolve })
  turns.switchHarness = async params => {
    const source = (await store.getSession(params.sessionId))!
    const linked = await store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId, linkedFromSessionId: source.id,
    })
    switched()
    return linked
  }
  try {
    await signedEvent(app, reply("1700.201", "switch to haiku", "U2", "message"))
    await lookingUp
    await signedEvent(app, reply("1700.202", "!agent codex", "U2"))
    assert.equal((await store.listSessions()).length, 1)
  } finally {
    finishLookup()
  }
  await switching
  assert.match(delivered.at(-1)!.text, /Switching to `anthropic\/claude-haiku-4-5`/)
  const linked = (await store.listSessions()).find(session => session.linkedFromSessionId === sourceId)!
  assert.equal(linked.modelId, "anthropic/claude-haiku-4-5")
  assert.equal(starts.length, 1)
})

test("a slow Slack harness switch keeps admission until the conversation is rebound", { timeout: 5000 }, async t => {
  const { reply, signIn, starts, store, turns, workspace } = await sharedThread(t)
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() })
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  let entered!: () => void
  let resume!: () => void
  const switching = new Promise<void>(resolve => { entered = resolve })
  const switchGate = new Promise<void>(resolve => { resume = resolve })
  turns.switchHarness = async params => {
    entered()
    await switchGate
    const source = (await store.getSession(params.sessionId))!
    return store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId, linkedFromSessionId: source.id,
    })
  }
  try {
    await signedEvent(app, reply("1700.201", "switch to codex", "U2", "message"))
    await switching
    for (let step = 0; step < 4; step++) {
      t.mock.timers.tick(20_000)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    await signIn("first")
    await signedEvent(app, reply("1700.202", "continue the task", "U2", "message"))
    assert.equal(starts.length, 1)
  } finally {
    resume()
  }
  for (let attempt = 0; attempt < 80 && starts.length < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  assert.equal(starts.length, 2)
  assert.equal((await store.getSession(starts[1].sessionId))?.linkedFromSessionId, starts[0].sessionId)
})

test("a Slack inbox replay does not repeat a turn committed before a harness switch", async t => {
  const { reply, starts, store, turns, workspace } = await sharedThread(t)
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const sourceId = starts[0].sessionId
  const replay = reply("1700.201", "continue the task", "U2", "message")
  await turns.startTurn({
    ...starts[0], prompt: "continue the task", operationKey: `${replay.event.channel}:${replay.event.ts}`, onQueued: undefined,
  })
  turns.switchHarness = async params => {
    const source = (await store.getSession(params.sessionId))!
    return store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: params.harnessId, linkedFromSessionId: source.id,
    })
  }
  await signedEvent(app, reply("1700.202", "switch to codex", "U2", "message"))
  await signedEvent(app, replay)
  assert.equal(starts.length, 2)
  await signedEvent(app, reply("1700.203", "a new instruction", "U2", "message"))
  assert.equal(starts.length, 3)
  assert.equal((await store.getSession(starts[2].sessionId))?.linkedFromSessionId, sourceId)
})

test("ordinary switch instructions still reach the harness when model discovery fails", async t => {
  const { delivered, reply, send, starts } = await sharedThread(t, async () => { throw new Error("Catalog unavailable") })
  await send(reply("1700.201", "switch to release", "U2", "message"))
  assert.equal(starts.at(-1)?.message?.text, "switch to release")
  await send(reply("1700.202", "switch the model to haiku", "U2", "message"))
  assert.equal(delivered.at(-1)?.text,
    `I couldn’t load your model catalog. Try again in a moment. Your session stays on Claude Code with model \`${config.defaultModel}\`.`)
  assert.equal(starts.length, 2)
})

test("organization steering tracks workspace membership, account state and policy replacement", async t => {
  const { starts, workspace, controls, reply, send, installation, store } = await sharedThread(t)
  const preferences = (allowOrganization: boolean) => workspace.messages.setPreferences(installation, user, { allowOrganization })
  await preferences(true)
  await send(reply("1700.102", "first"))
  assert.equal(starts.length, 2)
  const source = starts[1].message!.source
  for (const [i, key] of (["local", "active", "member"] as const).entries()) {
    controls[key] = false
    await send(reply(`1700.11${i}`, "ignored", "U3", "message"))
    controls[key] = true
  }
  assert.equal(starts.length, 2)
  await preferences(false)
  await preferences(true)
  assert.equal(await workspace.steering.authorized(installation, "T1", (await store.getSession(starts[0].sessionId))!, source), false)
  await send(reply("1700.120", "new permission"))
  assert.equal(starts.length, 3)
  assert.notEqual(starts[2].message!.source.permissionId, source.permissionId)
})

for (const stage of ["Slack lookup", "grant lock"]) test(`a signed deletion withdraws a pending allow during ${stage}`, async t => {
  const { workspace, makeWorkspace, controls, reply, send, store, starts, installation } = await sharedThread(t)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  const replica = makeWorkspace()
  const app = Fastify()
  t.after(async () => { await replica.close(); await app.close() })
  registerSlackRoutes(app, config, replica)
  const post = async (event: Record<string, unknown>) => {
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", event_id: randomUUID(), event })
    const result = await app.inject({ method: "POST", url: "/hooks/slack/events",
      headers: signSlackBody(appCreds.signingSecret, body), payload: body })
    assert.equal(result.statusCode, 200)
  }
  const command = reply("1700.102", "allow <@U3>", "U2")
  let resume!: () => void, ready!: () => void
  const pause = new Promise<void>(resolve => { resume = resolve })
  const started = new Promise<void>(resolve => { ready = resolve })
  if (stage === "Slack lookup") {
    controls.lookup = async () => { ready(); await pause }
  } else {
    const update = store.updateGatewayGrant.bind(store)
    t.mock.method(store, "updateGatewayGrant", async (...args: Parameters<typeof update>) => {
      if (args[0].startsWith("slack:steering:")) { ready(); await pause }
      return update(...args)
    })
  }
  await workspace.handleEvent(command, (await workspace.current())!)
  await started
  try {
    await post({ type: "message", channel: "C1", subtype: "message_deleted", previous_message: command.event })
  } finally {
    resume()
  }
  await new Promise(resolve => setImmediate(resolve))
  await post(command.event)
  assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
  assert.match((await send(reply("1700.103", "please continue")))!, /can’t steer/)
  assert.equal(starts.length, 1)
})

for (const [stage, prompt] of [["createSession", "start"], ["startTurn", "start"], ["startTurn", "switch to haiku"]] as const) {
  test(`the Slack inbox retries a failed ${stage} for "${prompt}" once on another replica`, async t => {
    const { workspace, store, turns, starts, signIn, link, send, delivered, makeWorkspace } = await setup(
      undefined, undefined, undefined, undefined, haikuCatalog,
    )
    const replica = makeWorkspace()
    const app = Fastify()
    t.after(async () => { await workspace.close(); await replica.close(); await app.close() })
    registerSlackRoutes(app, config, workspace)
    await signIn("first")
    await link((await send(slackEvent("link")))!.split("`")[1], false)
    delivered.length = 0
    const warning = t.mock.method(console, "warn", () => {})
    const failure = t.mock.method(turns, stage, async () => { throw new Error("temporary database failure") })
    const body = JSON.stringify(slackEvent(prompt, "channel", "U2", { ts: "1700.101" }))
    const post = () => app.inject({ method: "POST", url: "/hooks/slack/events",
      headers: signSlackBody(appCreds.signingSecret, body), payload: body })
    assert.equal((await post()).statusCode, 200)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(failure.mock.callCount(), 1)
    assert.equal(warning.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(String(warning.mock.calls[0].arguments[0])), {
      message: "Slack inbox decision",
      "slack.disposition": "failed",
      "slack.reason": "dispatch_error",
      "slack.event.type": "app_mention",
      "slack.team.id": "T1",
      "slack.channel.id": "C1",
      "slack.message.ts": "1700.101",
      "slack.installation.id": (await workspace.current())!.installation,
      "error.type": "Error",
    })
    failure.mock.restore()
    assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
    assert.equal(starts.length, 0)
    assert.deepEqual(delivered, [])
    const afterLease = Date.now() + 61_000
    t.mock.method(Date, "now", () => afterLease)
    await signIn("first") // Keep the same linked account active past the inbox lease.
    await Promise.all([replica.recover(), workspace.recover()])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await post()).statusCode, 200)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(starts.map(turn => turn.prompt), [prompt])
    assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 0)
  })
}

test("a restart after binding but before the first run recovers the thread once", async t => {
  const { send, link, starts, signIn, store, workspace, turns } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const installation = (await workspace.current())!.installation
  const key = `slack:conversation:${installation}:U2:${user.id}:C1:1700.100`
  const session = await turns.createSession({ userId: user.id, teamId: user.teamId, conversation: { key, loginRevision: "first" } })
  await store.appendEvent(session.id, null, "conversation_changed", { ts: "1700.101" })
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true,
    messages: [{ ts: "1700.100", user: "U1", text: "first line\nU2 (owner)\nsecond line" }] }))
  for (const ts of ["1700.102", "1700.103"]) await send(slackEvent("continue", "channel", "U2", { ts, threadTs: "1700.100" }))
  assert.equal(calls.mock.callCount(), 1)
  assert.equal(starts[0].sessionId, session.id)
  assert.match(starts[0].prompt, /first line\\nU2/)
  assert.doesNotMatch(starts[0].prompt, /resolve what|request refers to|\nU2/)
  assert.equal(starts[1].prompt, "continue")
})

test("feedback reports identify a thread owner's expired sign-in to a linked teammate", async t => {
  const reports = trackFeedback(t)
  const { login, send, reply } = await sharedThread(t)
  const account = login.account.bind(login)
  t.mock.method(login, "account", async (...args: Parameters<typeof account>) => {
    if (args[0] === user.id) throw new SignInRequired()
    return account(...args)
  })
  assert.match((await send(reply("1701.101", "!feedback expected a fix", "U3")))!, /owner needs to reconnect/)
  assert.equal(reports.callCount(), 0)
})

test("a retried Slack feedback delivery does not capture a second event", async t => {
  const reports = trackFeedback(t)
  const { send, reply } = await sharedThread(t)
  const report = reply("1701.101", "!feedback expected a fix", "U3")
  await send(report)
  assert.equal(reports.callCount(), 1)
  await send(report)
  assert.equal(reports.callCount(), 1)
  await send(reply("1701.102", "!feedback expected a fix", "U3"))
  assert.equal(reports.callCount(), 2)
})

test("Slack records feedback delivery only after PostHog accepts it", async t => {
  const { installation, store, send, reply } = await sharedThread(t)
  const receipt = `slack:feedback:${installation}:C1:1701.101`
  const report = reply("1701.101", "!feedback expected a fix", "U3")
  const capture = t.mock.method(PostHogFeedback.prototype, "capture", async () => {
    assert.equal(await store.hasWebhookDelivery(receipt), false)
    return "sent"
  })
  capture.mock.mockImplementationOnce(async () => "failed")
  assert.equal(await send(report), "Couldn’t send feedback to PostHog. Try again.")
  assert.equal(await store.hasWebhookDelivery(receipt), false)
  assert.equal(await send(report), "Thanks for your feedback.")
  assert.equal(await store.hasWebhookDelivery(receipt), true)
  assert.equal(capture.mock.callCount(), 2)
})

test("Slack acknowledges sent feedback even if saving the delivery receipt fails", async t => {
  const reports = trackFeedback(t)
  const { store, send, reply } = await sharedThread(t)
  const record = store.recordWebhookDelivery.bind(store)
  const receipts = t.mock.method(store, "recordWebhookDelivery", async (key: string) => {
    if (key.startsWith("slack:feedback:")) throw new Error("Database unavailable")
    return record(key)
  })
  assert.equal(await send(reply("1701.101", "!feedback expected a fix", "U3")), "Thanks for your feedback.")
  assert.equal(reports.callCount(), 1)
  assert.ok(receipts.mock.calls.some(call => call.arguments[0].startsWith("slack:feedback:")))
})

// The web app as each Slack identity sees it, over the shared thread the owner started.
async function sharedWeb(t: import("node:test").TestContext) {
  const ctx = await sharedThread(t)
  const { store, sessions, workspace, login, starts, teammate, root } = ctx
  const posts: Record<string, unknown>[] = []
  const slack = { down: false, label: Promise.resolve() }
  const base = WebClient.prototype.apiCall as (this: WebClient, method: string, args: Record<string, unknown>) => Promise<unknown>
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: Record<string, unknown>) {
    if (slack.down) throw new Error("Slack is unavailable")
    if (method === "conversations.info") await slack.label
    if (method === "conversations.replies") return { ok: true, messages: [
      { ts: root, user: "U2", text: "start" }, { ts: "1700.150", user: "U3", text: "from Slack" },
    ] }
    if (method !== "chat.postMessage") return base.call(this, method, args)
    posts.push(args)
    return { ok: true, channel: args.channel, ts: `1700.20${posts.length}` }
  })
  const app = Fastify()
  const dev = { ...config, authMode: "dev" as const }
  registerSlackRoutes(app, dev, workspace)
  registerSessionRoutes(app, dev, store, sessions, new LiteLLMGateway(config, login).skills, async () => null, workspace, workspace)
  t.after(() => app.close())
  const id = starts[0].sessionId
  const as = (person: { id: string; subject: string; teamId: string }) => (method: "GET" | "POST" | "PATCH" | "DELETE", path: string | null = "", payload?: object) =>
    app.inject({ method, url: path === null ? "/api/sessions" : `/api/sessions/${id}${path}`, payload, headers: { authorization: `Bearer ${signSessionToken({
      ...person, name: person.id, email: `${person.id}@example.test`, role: "member" }, config.sessionSecret)}` } })
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(check())
  }
  return { ...ctx, app, config, id, posts, slack, until, owner: as(user), guest: as(teammate),
    stranger: as({ id: "stranger", subject: "stranger", teamId: user.teamId }) }
}

test("a channel member opens a teammate's session but cannot change it", async t => {
  const { owner, guest, stranger, workspace, teammate, id } = await sharedWeb(t)
  assert.equal((await owner("GET")).json().session.sharedBy, undefined)
  const opened = await guest("GET")
  assert.equal(opened.statusCode, 200)
  assert.equal(opened.json().session.sharedBy, "a teammate")
  assert.ok(opened.json().events.length)
  assert.equal((await stranger("GET")).statusCode, 404)
  assert.equal((await stranger("POST", "/messages", { content: "hi" })).statusCode, 404)
  for (const [method, path, body] of [
    ["PATCH", "", { title: "Mine" }], ["DELETE", "", undefined], ["POST", "/interrupt", {}], ["POST", "/checkpoint", {}],
    ["POST", "/switch-harness", { harnessId: "codex" }], ["POST", "/send-now", { activeRunId: "a", queuedRunId: "b" }],
    ["POST", "/pull-requests", {}], ["PATCH", "/goal", { op: "cancel" }],
  ] as const) assert.equal((await guest(method, path, body)).statusCode, 404, `${method} ${path}`)
  const page = await workspace.sessionThread(teammate, id)
  assert.equal(page.senderId, "U2")
  assert.equal(page.viewerId, "U3")
  assert.equal(page.channelName, "release")
  assert.equal((await workspace.sessionThread(teammate, id, "next")).channelName, undefined)
  assert.equal((await workspace.sessionThread(teammate, id, undefined, "1700.150")).channelName, undefined)
  assert.equal(page.webMessages, true)
  assert.equal(page.webAnswers, true)
  await assert.rejects(workspace.sessionThread({ id: "stranger", teamId: user.teamId }, id), { statusCode: 404 })
})

test("a channel member cannot open an incognito session", async t => {
  const { app, config, store, workspace, teammate, id } = await sharedWeb(t)
  t.mock.method(workspace, "participant", async () => ({}))
  const authorization = `Bearer ${signSessionToken({ ...teammate, name: "guest", email: "guest@example.test", role: "member" }, config.sessionSecret)}`
  const open = (session: string) => app.inject({ url: `/api/sessions/${session}`, headers: { authorization } })
  const secret = await store.createSession({ ...(await store.getSession(id))!, id: "sess-secret", incognito: true })
  assert.equal((await open(id)).statusCode, 200)
  assert.equal((await open(secret.id)).statusCode, 404)
})

test("whoever can open a session cheers a picture it showed once, and only its open pages hear of it", async t => {
  const { app, config, owner, guest, stranger, store, sessions, workspace, installation, teammate, id, send, reply } = await sharedWeb(t)
  const image = `image-${randomUUID()}.png`
  await store.saveImage(id, image, Buffer.from("png"))
  await store.appendEvent(id, null, "generated_image", { name: image })
  const cheer = (as: typeof owner, cheered: boolean, name = image) => as("PUT" as "POST", `/cheers/${name}`, { cheered })
  const kinds = async () => (await store.listEvents(id)).filter(event => event.kind === "media_cheered")

  // A session in a channel thread has cheering for both sides, and starts with none.
  assert.deepEqual((await owner("GET")).json().session.cheers, {})
  assert.deepEqual((await guest("GET")).json().session.cheers, {})
  assert.equal((await stranger("PUT" as "POST", `/cheers/${image}`, { cheered: true })).statusCode, 404)
  assert.equal((await cheer(guest, true, `image-${randomUUID()}.png`)).statusCode, 404, "a file the session never showed")
  assert.equal((await cheer(guest, true, "..%2Fsecret.png")).statusCode, 404)
  assert.equal((await guest("PUT" as "POST", `/cheers/${image}`, { cheered: "yes" })).statusCode, 400)
  assert.deepEqual(await kinds(), [])

  const before = (await store.getSession(id))!
  const listed = { owner: 0 }
  const unsubscribe = store.subscribeSessions(before.userId, () => { listed.owner++ })
  t.after(unsubscribe)
  const heard: unknown[] = []
  const unwatch = sessions.watchEvents(id, before.latestEventSeq, event => { heard.push(event.payload) }, error => { throw error })
  t.after(unwatch)
  const joined = await store.participatedSessions(teammate.id, 50)

  const first = await cheer(guest, true)
  assert.equal(first.statusCode, 200, first.body)
  const theirs = { userId: teammate.id, name: teammate.id }
  assert.deepEqual(first.json(), { cheers: [theirs], seq: before.latestEventSeq + 1 })
  // Asking again is the same answer and no second event.
  assert.deepEqual((await cheer(guest, true)).json(), first.json())
  assert.deepEqual((await kinds()).map(event => event.payload), [{ name: image, cheers: [theirs] }])
  for (let i = 0; i < 100 && !heard.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(heard, [{ name: image, cheers: [theirs] }], "a page with the session open hears it live")

  // Nothing about the session's place in anyone's list moved, and nobody's list was told.
  assert.deepEqual(await store.getSession(id), { ...before, latestEventSeq: before.latestEventSeq + 1 })
  assert.deepEqual(await store.participatedSessions(teammate.id, 50), joined)
  assert.deepEqual(await store.listRuns(id), await store.listRuns(id, { authored: true }))
  assert.equal(listed.owner, 0)

  const mine = { userId: user.id, name: user.id }
  assert.deepEqual((await cheer(owner, true)).json().cheers, [theirs, mine])
  for (const view of [await owner("GET"), await guest("GET"), await guest("GET", "?metadataOnly=true")]) {
    assert.deepEqual(view.json().session.cheers, { [image]: [theirs, mine] })
  }
  assert.deepEqual((await cheer(guest, false)).json().cheers, [mine])
  assert.deepEqual((await cheer(guest, false)).json().cheers, [mine])
  assert.equal((await kinds()).length, 3)
  assert.equal(listed.owner, 0)

  // The owner stops sharing. A teammate who cheered can no longer open the session or cheer in it, and can still
  // take their own cheer back. Someone with no cheer there learns nothing.
  assert.equal((await cheer(guest, true)).statusCode, 200)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.equal((await guest("GET")).statusCode, 404)
  assert.equal((await cheer(guest, true)).statusCode, 404)
  assert.equal((await cheer(stranger, false)).statusCode, 404)
  assert.deepEqual((await cheer(guest, false)).json(), { cheers: [], seq: 0 })
  assert.equal((await cheer(guest, false)).statusCode, 404)
  assert.deepEqual((await owner("GET")).json().session.cheers, { [image]: [mine] }, "cheers already given stay readable")
  // Once the last one is gone, a session nobody else can open offers no cheering, thread or not.
  assert.deepEqual((await cheer(owner, false)).json().cheers, [])
  assert.equal(Object.hasOwn((await owner("GET")).json().session, "cheers"), false)
  assert.equal((await cheer(owner, true)).statusCode, 409)
  // Letting one person into the thread is sharing again, and taking that back is not.
  assert.match((await send(reply("1701.101", "allow <@U3>", "U2")))!, /can now steer/)
  assert.deepEqual((await owner("GET")).json().session.cheers, {})
  assert.match((await send(reply("1701.102", "revoke <@U3>", "U2")))!, /./)
  assert.equal(Object.hasOwn((await owner("GET")).json().session, "cheers"), false)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: true })
  assert.deepEqual((await cheer(owner, true)).json().cheers, [mine])
  assert.equal(listed.owner, 0)

  // A session only its owner can open has no cheering: nothing is said about it, and a cheer is refused.
  const authorization = `Bearer ${signSessionToken({ ...user, name: "", email: "owner@example.test", role: "member" }, config.sessionSecret)}`
  const alone = await store.createSession({ ...before, id: "sess-alone", latestEventSeq: 0 })
  await store.saveImage(alone.id, image, Buffer.from("png"))
  const put = (session: string, cheered: boolean) => app.inject({ method: "PUT", url: `/api/sessions/${session}/cheers/${image}`, payload: { cheered }, headers: { authorization } })
  assert.equal(Object.hasOwn((await app.inject({ url: `/api/sessions/${alone.id}`, headers: { authorization } })).json().session, "cheers"), false)
  assert.equal((await put(alone.id, true)).statusCode, 409)
  assert.deepEqual(await store.listEvents(alone.id), [])
  // An incognito session keeps none, even for its owner.
  const secret = await store.createSession({ ...before, id: "sess-hidden", latestEventSeq: 0, incognito: true })
  await store.saveImage(secret.id, image, Buffer.from("png"))
  assert.equal((await put(secret.id, true)).statusCode, 404)
  // Without a name the person is known by their email.
  assert.deepEqual((await put(id, false)).json().cheers, [])
  assert.deepEqual((await put(id, true)).json().cheers, [{ userId: user.id, name: "owner@example.test" }])
})

test("a channel participant can read the transcript but not the owner's local handoff", async t => {
  const { owner, guest, store, sessions, id } = await sharedWeb(t)
  const [run] = await store.listRuns(id)
  const handoff = { runId: run.id, repository: "example/project", branch: "feature/local", base: "a".repeat(40), commit: "b".repeat(40) }
  const patch = Buffer.from("saved patch")
  await store.saveLocalHandoff(id, handoff, patch)
  const url = sessions.localHandoffUrl(id, run.id)
  const text = `[Download patch](${url})`
  await store.appendEvent(id, run.id, "assistant_message", { text })

  const ownerView = await owner("GET")
  assert.equal(ownerView.statusCode, 200)
  assert.deepEqual(ownerView.json().localHandoffs, [{ ...handoff, url }])
  const downloadPath = `/git/handoffs/${run.id}`
  const ownerDownload = await owner("GET", downloadPath)
  assert.equal(ownerDownload.statusCode, 200)
  assert.deepEqual(ownerDownload.rawPayload, patch)

  for (const path of ["", "?metadataOnly=true"]) {
    const response = await guest("GET", path)
    assert.equal(response.statusCode, 200)
    const view = response.json()
    if (!path) assert.ok(view.events.some((event: { payload: { text?: string } }) => event.payload.text === text))
    assert.equal(Object.hasOwn(view, "localHandoffs"), false)
  }
  // A participant reads a long conversation the way its owner does: the latest events, then the earlier ones.
  const latest = (await guest("GET", "?tail=1")).json()
  assert.deepEqual(latest.events.map((event: { payload: { text?: string } }) => event.payload.text), [text])
  const earlier = await guest("GET", `/history?before=${latest.eventsAfter + 1}`)
  assert.equal(earlier.statusCode, 200)
  assert.deepEqual([...earlier.json().events, ...latest.events], (await owner("GET")).json().events)
  assert.equal((await guest("GET", downloadPath)).statusCode, 404)
})

for (const [reason, change] of [
  ["the owner chose Only me", ctx => ctx.workspace.messages.setPreferences(ctx.installation, user, { allowOrganization: false })],
  ["they are not in the channel", async ctx => { ctx.controls.member = false }],
  ["they are from another workspace", async ctx => { ctx.controls.local = false }],
  ["their Slack profile is unlinked", async ctx => { await ctx.send(slackEvent("unlink", "im", "U3")) }],
] as [string, (ctx: Awaited<ReturnType<typeof sharedWeb>>) => Promise<unknown>][]) {
  test(`a teammate cannot open a channel session when ${reason}`, async t => {
    const ctx = await sharedWeb(t)
    await change(ctx)
    assert.equal((await ctx.guest("GET")).statusCode, 404)
    assert.equal((await ctx.guest("GET", "/events")).statusCode, 404)
    assert.equal((await ctx.guest("GET", "/history?before=2")).statusCode, 404)
    assert.equal((await ctx.guest("POST", "/messages", { content: "hi" })).statusCode, 404)
    assert.equal(ctx.posts.length, 0)
  })
}

test("an owner's per-thread grant opens the session, and a Slack outage is not reported as missing", async t => {
  const { workspace, installation, guest, send, reply, slack } = await sharedWeb(t)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  await send(reply("1700.102", "allow <@U3>", "U2"))
  slack.down = true
  assert.equal((await guest("GET")).statusCode, 503)
  slack.down = false
  assert.equal((await guest("GET")).statusCode, 200)
  // The page check is cached now, but posting still asks Slack.
  slack.down = true
  const failed = await guest("POST", "/messages", { content: "hello" })
  assert.equal(failed.statusCode, 503)
  assert.doesNotMatch(failed.body, /Slack is unavailable/)
  slack.down = false
  // Neither a failed token refresh nor a failed lookup reaches the reader as its own error.
  for (const [target, method, error] of [
    [workspace, "botClient", new WorkspaceError("Reinstall the Slack app.", 502)],
    [workspace, "threadFor", new Error("database detail")],
  ] as const) {
    const mock = t.mock.method(target as unknown as Record<string, () => Promise<never>>, method, async () => { throw error })
    workspace.steering["recentMembers"].clear()
    const response = await guest("GET")
    assert.equal(response.statusCode, 503)
    assert.match(response.body, /Couldn’t check your Slack channel access/)
    mock.mock.restore()
  }
})

test("a teammate's web message is posted to Slack as them and handled like their Slack reply", async t => {
  const { guest, posts, starts, until, root, teammate, send, reply, id } = await sharedWeb(t)
  await send(reply("1700.150", "from Slack"))
  const message = { content: "from <web>", operationKey: "op-1" }
  assert.equal((await guest("POST", "/messages", message)).statusCode, 202)
  await until(() => starts.length === 3)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].channel, "C1")
  assert.equal(posts[0].thread_ts, root)
  assert.equal(posts[0].text, "from &lt;web&gt;")
  const [, slackTurn, webTurn] = starts
  assert.equal(webTurn.sessionId, id)
  assert.equal(webTurn.operationKey, "C1:1700.201")
  assert.equal(webTurn.message?.text, "from <web>")
  const { ts: _slackTs, intent: _intent, ...slackSource } = slackTurn.message!.source
  const { ts, ...webSource } = webTurn.message!.source
  assert.equal(ts, "1700.201")
  assert.deepEqual(webSource, slackSource)
  assert.deepEqual(webTurn.initiator, { source: "slack", userId: teammate.id })
  for (const field of ["userId", "teamId", "loginRevision", "interactive"] as const) assert.equal(webTurn[field], slackTurn[field])
  // A retried request neither posts nor starts a turn again.
  assert.equal((await guest("POST", "/messages", message)).statusCode, 202)
  assert.equal(posts.length, 1)
  assert.equal(starts.length, 3)
})

test("a retry that overlaps the first request neither posts nor starts a turn again", async t => {
  const { guest, posts, starts, until, store } = await sharedWeb(t)
  const message = { content: "once please", operationKey: "op-overlap" }
  const seen = store.hasWebhookDelivery.bind(store)
  let hold: Promise<unknown> | undefined
  // The retry reads "not sent yet", then waits while the first request runs to completion.
  t.mock.method(store, "hasWebhookDelivery", async (key: string) => {
    const result = await seen(key)
    if (hold && key.startsWith("slack:web-reply:")) await [hold, hold = undefined][0]
    return result
  })
  let finish!: () => void
  hold = new Promise<void>(resolve => { finish = resolve })
  const retry = guest("POST", "/messages", message)
  await until(() => !hold)
  assert.equal((await guest("POST", "/messages", message)).statusCode, 202)
  finish()
  assert.equal((await retry).statusCode, 202)
  await until(() => starts.length === 2)
  assert.equal(posts.length, 1)
  assert.equal(starts.length, 2)
})

test("a teammate who just left the channel cannot post, even while pages still use a recent check", async t => {
  const { guest, posts, controls } = await sharedWeb(t)
  assert.equal((await guest("GET")).statusCode, 200)
  controls.member = false
  assert.equal((await guest("GET")).statusCode, 200)
  assert.equal((await guest("POST", "/messages", { content: "still here" })).statusCode, 404)
  assert.equal(posts.length, 0)
})

test("a teammate's web message is refused before it reaches Slack when it cannot be handled", async t => {
  const { guest, posts, starts, send, reply } = await sharedWeb(t)
  assert.equal((await guest("POST", "/messages", { content: "!model gpt-5" })).statusCode, 403)
  assert.equal((await guest("POST", "/messages", { content: "switch model to gpt-5" })).statusCode, 403)
  assert.equal((await guest("POST", "/messages", { content: "see file", operationKey: "op", uploadIds: [randomUUID()] })).statusCode, 400)
  await send(reply("1700.110", "sleep", "U2"))
  assert.equal((await guest("POST", "/messages", { content: "hello" })).statusCode, 409)
  assert.equal(posts.length, 0)
  assert.equal(starts.length, 1)
})

test("a message is refused with the reason when the session's model or harness is no longer available", async t => {
  let ids = ["anthropic/claude-fable-5", "openai/gpt-5"]
  let unreadable = false
  const { send, reply, store, starts, delivered } = await sharedThread(t, async () => {
    if (unreadable) throw new Error("Model catalog unavailable")
    return ids.map(id => ({ id, provider: "litellm" }))
  })
  assert.equal(starts.length, 1)
  ids = ["openai/gpt-5"]
  assert.match((await send(reply("1700.101", "keep going", "U2")))!,
    /didn’t start this.*`anthropic\/claude-fable-5`, which isn’t in the owner’s catalog.*`!model`/)
  assert.equal(starts.length, 1)
  // A new thread on the unavailable default is refused where the requester can see it.
  await send(slackEvent("new task", "channel", "U2", { ts: "1800.400" }))
  assert.match(delivered.at(-1)!.text, /didn’t start this/)
  assert.equal(delivered.at(-1)!.target.threadTs, undefined)
  assert.equal(starts.length, 1)
  // A catalog that can't be read proves nothing.
  unreadable = true
  await send(reply("1700.102", "keep going", "U2"))
  assert.equal(starts.length, 2)
  unreadable = false
  assert.match((await send(reply("1700.103", "!model gpt-5", "U2")))!, /Switching to `openai\/gpt-5`/)
  await send(reply("1700.104", "keep going", "U2"))
  assert.equal(starts.length, 3)
  await store.putSetting("disabled_harnesses", { disabledHarnessIds: ["claude-code"] })
  assert.match((await send(reply("1700.105", "keep going", "U2")))!,
    /didn’t start this\. The Claude Code harness is disabled by an administrator.*`!harness`/)
  assert.equal(starts.length, 3)
})

test("a saved profile whose model is gone is refused when picked", async t => {
  let ids = ["anthropic/claude-fable-5", "openai/gpt-5"]
  const { send, reply, store, starts } = await sharedThread(t, async () => ids.map(id => ({ id, provider: "litellm" })))
  const { sessionId } = starts[0]
  await send(reply("1700.101", "!profile save fast", "U2"))
  ids = ["openai/gpt-5"]
  const missing = /couldn’t find model `anthropic\/claude-fable-5` in your catalog/
  // Also refused when the session already runs that model.
  assert.match((await send(reply("1700.1015", "!profile fast", "U2")))!, missing)
  await send(reply("1700.102", "!model gpt-5", "U2"))
  assert.match((await send(reply("1700.103", "!profile fast", "U2")))!,
    /couldn’t find model `anthropic\/claude-fable-5` in your catalog\. Your session stays on Claude Code with model `openai\/gpt-5`\./)
  assert.equal((await store.getSession(sessionId))!.modelId, "openai/gpt-5")
  const before = (await store.listSessions()).length
  const opening = (await send(slackEvent("!profile fast", "channel", "U2", { ts: "1800.500" })))!
  assert.match(opening, missing)
  assert.doesNotMatch(opening, /stays on/)
  assert.equal((await store.listSessions()).length, before)
})

test("a message steered into a running turn doesn't wait for the model catalog", async t => {
  let loads = 0
  const { send, reply, turns, starts } = await sharedThread(t, async () => {
    loads++
    return [{ id: config.defaultModel, provider: "litellm" }]
  })
  loads = 0
  turns.steerTurn = async () => "injected"
  await send(reply("1700.101", "use the other file", "U2"))
  assert.equal(loads, 0)
  assert.equal(starts.length, 1)
  turns.steerTurn = async () => "promptRequired"
  await send(reply("1700.102", "next task", "U2"))
  assert.equal(loads, 1)
  assert.equal(starts.length, 2)
})

test("a profile Save is dropped when the owner unlinks Slack while the catalog loads", async t => {
  let duringLoad: (() => Promise<unknown>) | undefined
  const { send, reply, store, starts, workspace, responses, installation, root } = await sharedThread(t, async () => {
    await duringLoad?.()
    return [config.defaultModel, "openai/gpt-5"].map(id => ({ id, provider: "litellm" }))
  })
  const { sessionId } = starts[0]
  await send(reply("1700.101", "!profile save fast", "U2"))
  await send(reply("1700.102", "!model gpt-5", "U2"))
  let unlinked = false
  duringLoad = async () => {
    unlinked = true
    await send(slackEvent("unlink", "im", "U2"))
    assert.equal(await workspace.messages.profile(installation, "U2"), undefined)
  }
  await workspace.handleInteraction({
    type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/123/abc",
    actions: [{ type: "button", block_id: `moyai_profile:${root}`, action_id: "save", action_ts: "1700.900" }],
    state: { values: { [`moyai_profile:${root}`]: { pick_profile: { selected_option: { value: "fast" } } } } },
  })
  assert.equal(unlinked, true)
  assert.equal((await store.getSession(sessionId))!.modelId, "openai/gpt-5")
  assert.equal(responses.length, 0)
})

test("a profile is applied to the session's latest model when it changes while the catalog loads", async t => {
  let duringLoad: (() => Promise<unknown>) | undefined
  const { send, reply, store, starts } = await sharedThread(t, async () => {
    await duringLoad?.()
    return [config.defaultModel, "openai/gpt-5"].map(id => ({ id, provider: "litellm" }))
  })
  const { sessionId } = starts[0]
  const { modelId } = (await store.getSession(sessionId))!
  await send(reply("1700.101", "!profile save fast", "U2"))
  duringLoad = () => store.updateSession(sessionId, { modelId: "openai/gpt-5" })
  const answer = await send(reply("1700.102", "!profile fast", "U2"))
  assert.doesNotMatch(answer!, /already/i)
  assert.equal((await store.getSession(sessionId))!.modelId, modelId)
})

test("a refusal names the session the thread moved to while the catalog loaded", async t => {
  let duringLoad: (() => Promise<unknown>) | undefined
  const { send, reply, store, starts, workspace, installation, root } = await sharedThread(t, async () => {
    await duringLoad?.()
    return [{ id: config.defaultModel, provider: "litellm" }]
  })
  const source = (await store.getSession(starts[0].sessionId))!
  duringLoad = async () => {
    duringLoad = undefined
    const linked = await store.createSession({
      ...source, id: `sess-${randomUUID()}`, harnessId: "codex", modelId: "openai/gpt-5", linkedFromSessionId: source.id,
    })
    assert.equal(await workspace.messages.rebindConversation(
      installation, "U2", source.userId, `C1:${root}`, source.id, linked.id), true)
  }
  assert.match((await send(reply("1700.101", "!model missing-model", "U2")))!,
    /couldn’t find model `missing-model`.*Your session stays on Codex with model `openai\/gpt-5`\./)
})

test("a slow or failed channel name leaves the thread readable", { timeout: 10_000 }, async t => {
  const { workspace, id, slack } = await sharedWeb(t)
  // The room check for syncing uses the same Slack method. Leave only the name lookup.
  t.mock.method(workspace as unknown as { webSync(): Promise<undefined> }, "webSync", async () => undefined)
  assert.equal((await workspace.sessionThread(user, id)).channelName, "release")
  slack.label = new Promise(() => {})
  const slow = await workspace.sessionThread(user, id)
  assert.equal(slow.channelName, undefined)
  assert.equal(slow.messages.length, 2)
  slack.label = Promise.reject(new Error("Slack is unavailable"))
  slack.label.catch(() => {})
  const failed = await workspace.sessionThread(user, id)
  assert.equal(failed.channelName, undefined)
  assert.equal(failed.messages.length, 2)
})

test("the session list includes a teammate's session once this person has messaged it, while they can still open it", async t => {
  const { id, guest, owner, slack, workspace, installation, send, reply, store } = await sharedWeb(t)
  const list = async (person: typeof guest) => (await person("GET", null)).json().sessions as Session[]
  assert.deepEqual(await list(guest), [])
  await send(reply("1700.150", "from Slack"))
  await store.updateSession(id, { pinned: true })
  const [shared] = await list(guest)
  assert.equal(shared.id, id)
  assert.equal(shared.sharedBy, "a teammate")
  assert.equal(shared.pinned, false)
  assert.equal(shared.sandboxEndpoint, null)
  const [own] = await list(owner)
  assert.equal(own.sharedBy, undefined)
  assert.equal(own.pinned, true)
  const expire = () => { workspace["listed"].clear(); workspace.steering["recentMembers"].clear() }
  slack.down = true
  assert.equal((await list(guest)).length, 1, "a recent answer survives a Slack outage")
  expire()
  assert.deepEqual(await list(guest), [])
  assert.equal((await list(owner)).length, 1)
  slack.down = false
  expire()
  assert.equal((await list(guest)).length, 1)
  expire()
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.deepEqual(await list(guest), [])
})

test("!pin pins the session for whoever sent it, from Slack or the web, and starts no turn", async t => {
  const { id, guest, owner, send, reply, starts, posts, store, workspace, installation, controls } = await sharedWeb(t)
  const pins = async (person: typeof guest) => ((await person("GET", null)).json().sessions as Session[]).map(session => Boolean(session.pinned))
  assert.deepEqual(await pins(guest), [])
  // A bare command works without a mention, and pinning joins a session this person never messaged.
  assert.equal(await send(reply("1700.110", "!pin", "U3", "message")), "Pinned in your Moyai sidebar.")
  assert.deepEqual(await pins(guest), [true])
  assert.deepEqual(await pins(owner), [false])
  assert.equal(await send(reply("1700.111", "/unpin")), "Unpinned. It’s still in your Moyai sidebar.")
  assert.deepEqual(await pins(guest), [false])
  assert.equal(await send(reply("1700.112", "/pin", "U2")), "Pinned in your Moyai sidebar.")
  assert.deepEqual([await pins(owner), await pins(guest)], [[true], [false]])
  const pinned = await guest("PATCH", "", { pinned: true })
  assert.equal(pinned.statusCode, 200)
  assert.equal(pinned.json().session.sharedBy, "a teammate")
  assert.deepEqual(await pins(guest), [true])
  assert.equal((await guest("POST", "/messages", { content: "!unpin" })).statusCode, 202)
  assert.deepEqual([await pins(guest), await pins(owner)], [[false], [true]])
  for (const body of [{ title: "Mine" }, { pinned: true, title: "Mine" }, { boardStage: "done" }]) {
    assert.equal((await guest("PATCH", "", body)).statusCode, 404)
  }
  assert.notEqual((await store.getSession(id))!.title, "Mine")
  assert.equal(starts.length, 1)
  assert.equal(posts.length, 0)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.match((await send(reply("1700.113", "!pin")))!, /can’t steer/)
  assert.equal((await guest("PATCH", "", { pinned: true })).statusCode, 404)
  await workspace.messages.setPreferences(installation, user, { allowOrganization: true })
  controls.member = false
  assert.match((await send(reply("1700.114", "!pin")))!, /can’t steer/)
})

test("!pin works in a DM session and asks for a session when there is none", async t => {
  const { send, store, starts } = await sharedThread(t)
  assert.match((await send(slackEvent("!pin", "im", "U2")))!, /Send me a task first/)
  const dm = slackEvent("start here", "im", "U2")
  await send(dm)
  assert.equal(await send(slackEvent("!pin", "im", "U2", { threadTs: dm.event.ts })), "Pinned in your Moyai sidebar.")
  assert.equal((await store.getSession(starts.at(-1)!.sessionId))!.pinned, true)
  assert.equal((await store.getSession(starts[0].sessionId))!.pinned, undefined)
  assert.equal(starts.length, 2)
})

// Uses the same interruptSession as the web app's Stop task, up to the request the runner receives.
async function stoppable(t: import("node:test").TestContext, ctx: Awaited<ReturnType<typeof sharedThread>>, sessionId = ctx.starts[0].sessionId) {
  const { store, turns, sessions } = ctx
  turns.interruptSession = sessions.interruptSession.bind(sessions)
  const [run] = await store.listRuns(sessionId)
  await store.updateSession(sessionId, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example" })
  await store.updateRun(run.id, { status: "running", finishedAt: null })
  const stops: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    stops.push(new URL(url).pathname)
    await store.updateRun(run.id, { status: "interrupted", finishedAt: new Date().toISOString() })
    return Response.json({ ok: true })
  })
  const restart = () => store.updateRun(run.id, { status: "running", finishedAt: null })
  return { stops, restart, path: `/turns/${run.id}/interrupt` }
}

test("!stop interrupts the running task for its owner and for a teammate who may steer", async t => {
  const ctx = await sharedThread(t)
  const { send, reply, starts } = ctx
  const { stops, restart, path } = await stoppable(t, ctx)
  assert.equal(await send(reply("1700.110", "!stop", "U2", "message")), "Stopping the task.")
  await restart()
  assert.equal(await send(reply("1700.111", "/stop", "U3")), "Stopping the task.")
  assert.deepEqual(stops, [path, path])
  assert.match((await send(reply("1700.112", "!stop")))!, /Nothing is running here/)
  assert.deepEqual(stops, [path, path])
  assert.equal(starts.length, 1)
})

test("!stop is refused without steering access", async t => {
  const ctx = await sharedThread(t)
  const { send, reply, starts, workspace, installation, controls } = ctx
  const { stops, path } = await stoppable(t, ctx)
  controls.member = false
  assert.match((await send(reply("1700.110", "!stop")))!, /can’t steer/)
  controls.member = true
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.match((await send(reply("1700.111", "!stop")))!, /can’t steer/)
  assert.match((await send(reply("1700.112", "!stop", "U3", "message")))!, /can’t steer/)
  assert.deepEqual(stops, [])
  await send(reply("1700.113", "allow <@U3>", "U2"))
  assert.equal(await send(reply("1700.114", "!stop")), "Stopping the task.")
  assert.deepEqual(stops, [path])
  assert.equal(starts.length, 1)
})

test("!stop says when nothing is running or the stop fails, and starts no session", async t => {
  const ctx = await sharedThread(t)
  const { send, reply, starts } = ctx
  assert.match((await send(reply("1700.110", "!stop", "U2")))!, /Nothing is running here/)
  assert.match((await send(slackEvent("!stop", "channel", "U2", { ts: "1800.100" })))!, /Nothing is running here/)
  assert.match((await send(slackEvent("!stop", "im", "U2")))!, /Nothing is running here/)
  assert.equal(starts.length, 1)
  await stoppable(t, ctx)
  const failed = "I couldn’t stop the task. Try again, or use Stop task in Moyai."
  t.mock.method(globalThis, "fetch", async () => { throw new Error("private runner detail") })
  assert.equal(await send(reply("1700.111", "!stop", "U2")), failed)
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false }))
  assert.equal(await send(reply("1700.112", "!stop", "U2")), failed)
})

test("a !stop repeated because its reply was not delivered cannot stop a newer task", async t => {
  const ctx = await sharedThread(t)
  const { send, reply, workspace } = ctx
  const { stops, restart, path } = await stoppable(t, ctx)
  const stop = reply("1700.110", "!stop", "U2")
  const post = t.mock.method(workspace as unknown as { deliverEphemeral(): Promise<void> }, "deliverEphemeral",
    async () => { throw new Error("Slack is unavailable") })
  await assert.rejects(workspace.handleEvent(stop), /Slack is unavailable/)
  post.mock.restore()
  await restart()
  assert.match((await send(stop))!, /already handled that stop/)
  assert.deepEqual(stops, [path])
  assert.equal(await send(reply("1700.111", "!stop", "U2")), "Stopping the task.")
})

test("!stop works in a DM task's thread", async t => {
  const ctx = await sharedThread(t)
  const { send, starts } = ctx
  const dm = slackEvent("start here", "im", "U2")
  await send(dm)
  const { stops, path } = await stoppable(t, ctx, starts[1].sessionId)
  assert.equal(await send(slackEvent("!stop", "im", "U2", { threadTs: dm.event.ts })), "Stopping the task.")
  assert.deepEqual(stops, [path])
})

test("!stop does not wait behind a follow-up that is waiting for the same task", { timeout: 5000 }, async t => {
  const ctx = await sharedThread(t)
  const { send, reply, store, starts, workspace } = ctx
  const { stops, path } = await stoppable(t, ctx)
  await store.updateSession(starts[0].sessionId, { status: "waiting_approval" })
  const waiting = workspace.handleEvent(reply("1700.110", "then do this", "U2"))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(starts.length, 1)
  assert.equal(await send(reply("1700.111", "!stop", "U2")), "Stopping the task.")
  assert.deepEqual(stops, [path])
  await store.updateSession(starts[0].sessionId, { status: "idle" })
  await waiting
  assert.equal(starts.length, 2)
})

test("Slack's stop button takes the same path, once per press, and refreshes the thread status", async t => {
  const ctx = await sharedThread(t)
  const { send, reply, workspace, delivered, installation, root, starts } = ctx
  const { stops, restart, path } = await stoppable(t, ctx)
  const statuses: string[] = []
  t.mock.method(workspace as unknown as { setStatus(...args: string[]): Promise<void> }, "setStatus",
    async (_token: string, channel: string, threadTs: string, status: string) => { statuses.push(`${channel}:${threadTs}:${status}`) })
  const app = Fastify()
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  // The payload from https://docs.slack.dev/reference/events/agent_session_stopped/
  const press = async (ts: string, sender: string) => {
    const before = statuses.length
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", event_id: "Ev1", event: {
      type: "agent_session_stopped", channel: "C1", thread_ts: root, user: sender, event_ts: ts, streaming_message_ts: [] } })
    const result = await app.inject({ method: "POST", url: "/hooks/slack/events",
      headers: signSlackBody(appCreds.signingSecret, body), payload: body })
    assert.equal(result.statusCode, 200)
    for (let i = 0; i < 50 && statuses.length === before; i++) await new Promise(resolve => setTimeout(resolve, 5))
    return delivered.at(-1)
  }
  const log = t.mock.method(console, "info", (_line: string) => {})
  const pressed = await press("1700.110", "U3")
  const events = log.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(line => line.message === "Slack inbox decision")
  assert.ok(events.length && events.every(line => line["slack.event.type"] === "agent_session_stopped"))
  log.mock.restore()
  assert.equal(pressed?.text, "Stopping the task.")
  assert.deepEqual(pressed?.target, { channel: "C1", threadTs: root, senderId: "U3" })
  assert.deepEqual(statuses, [`C1:${root}:`])
  await restart()
  await press("1700.110", "U3")
  assert.deepEqual(stops, [path], "a redelivered press must not stop a newer task")
  // Muting replies must not disable the button, and pressing it must not unmute the thread.
  await send(reply("1700.111", "sleep", "U2"))
  assert.equal((await press("1700.112", "U2"))?.text, "Stopping the task.")
  assert.equal(await workspace.steering.asleep(installation, "C1", root), true)
  await restart()
  await workspace.messages.setPreferences(installation, user, { allowOrganization: false })
  assert.match((await press("1700.113", "U3"))!.text, /can’t steer/)
  assert.deepEqual(stops, [path, path])
  assert.equal(starts.length, 1)
})

test("a slow Slack holds up neither this person's own sessions nor the finished check that follows", async t => {
  const { id, guest, send, reply, workspace, controls, store, sessions, teammate } = await sharedWeb(t)
  await send(reply("1700.150", "from Slack"))
  await sessions.createSession({ title: "Mine", userId: teammate.id, teamId: teammate.teamId })
  workspace.steering["recentMembers"].clear()
  let release!: () => void
  controls.lookup = () => new Promise(resolve => { release = resolve })
  const list = async () => (await guest("GET", null)).json() as { sessions: Session[]; sharedPending?: string[] }
  const started = Date.now()
  const early = await list()
  assert.ok(Date.now() - started < 4_000)
  assert.deepEqual([early.sessions.map(session => session.title), early.sharedPending], [["Mine"], [id]])
  release()
  controls.lookup = async () => {}
  const complete = await list()
  assert.equal(complete.sessions.length, 2)
  assert.equal(complete.sharedPending, undefined)
  // A sidebar recheck that fails leaves the answer that opening the session relies on.
  const recent = workspace.steering["recentMembers"]
  for (const entry of recent.values()) entry.checkedAt -= 10_000
  workspace["listed"].clear()
  controls.lookup = async () => { throw new Error("Slack is unavailable") }
  assert.equal((await list()).sessions.length, 1)
  assert.equal((await guest("GET")).statusCode, 200)
  controls.lookup = async () => {}
  // A participant's list also wakes when the owner's goal changes, which leaves the session row alone.
  const received: Session[][] = []
  const stop = sessions.watchSessions(teammate.id, next => { received.push(next) }, () => {})
  t.after(stop)
  const settle = () => new Promise(resolve => setTimeout(resolve, 30))
  await settle()
  const before = received.length
  const shared = complete.sessions.find(session => session.sharedBy)!
  t.mock.method(goalStore(store), "listGoals", async () => [{ sessionId: shared.id, userId: user.id, updatedAt: "2026-12-22T00:00:00Z" }] as never)
  store["notifyUserSessions"](teammate.id)
  await settle()
  assert.equal(received.length, before + 1)
})

test("a mentioned channel is named for linked viewers, and a private one only for its members", async t => {
  const { send, signIn, link, workspace } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const rooms: Record<string, object> = {
    CPUBLIC: { name: "team-eng", is_channel: true, is_private: false },
    CMEMBER: { name: "launch", is_channel: true, is_private: true },
    CSECRET: { name: "layoffs", is_channel: true, is_private: true },
    CGROUPDM: { name: "mpdm-a--b-1", is_mpim: true, is_private: true },
  }
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    const channel = String(body.channel)
    if (method === "conversations.members") return { ok: true, members: channel === "CMEMBER" ? ["U2"] : ["U4"] }
    assert.equal(method, "conversations.info")
    return { ok: true, channel: { id: channel, ...rooms[channel] } }
  })
  const name = (channel: string, viewer = user) => workspace.mentionedChannelName(viewer, channel)
  assert.equal(await name("CPUBLIC"), "team-eng")
  assert.equal(await name("CMEMBER"), "launch")
  assert.equal(await name("CSECRET"), undefined)
  assert.equal(await name("CGROUPDM"), undefined)
  assert.equal(await name("../users"), undefined)
  assert.equal(await name("CPUBLIC", { ...user, id: "unlinked" }), undefined)
})

test("a mentioned person is named only for linked viewers", async t => {
  const { send, signIn, link, workspace } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    assert.equal(method, "users.info")
    if (body.user === "UGONE") throw new Error("user_not_found")
    return { ok: true, user: { id: body.user, name: "taylor", profile: { real_name: "Taylor Reed" } } }
  })
  const name = (id: string, viewer = user) => workspace.mentionedUserName(viewer, id)
  assert.equal(await name("U3"), "Taylor Reed")
  assert.equal(await name("UGONE"), undefined)
  assert.equal(await name("../channels"), undefined)
  assert.equal(await name("U3", { ...user, id: "unlinked" }), undefined)
})

test("a linked viewer gets their own Slack profile picture", async t => {
  const { send, signIn, link, workspace } = await setup()
  t.after(() => workspace.close())
  await signIn("first")
  assert.equal(await workspace.viewerAvatar(user), undefined)
  await link((await send(slackEvent("link")))!.split("`")[1], false)
  const asked: unknown[] = []
  t.mock.method(WebClient.prototype, "apiCall", async (method: string, body: Record<string, unknown>) => {
    assert.equal(method, "users.info")
    asked.push(body.user)
    return { ok: true, user: { id: body.user, name: "taylor", profile: { image_192: "https://avatars.example.test/taylor.png" } } }
  })
  assert.equal(await workspace.viewerAvatar(user), "https://avatars.example.test/taylor.png")
  assert.equal(await workspace.viewerAvatar({ ...user, id: "unlinked" }), undefined)
  assert.equal(asked.length, 1)
})

test("a teammate's shared session reaches the viewer's list stream as a whole-list signal, never as a named row", async t => {
  const { id, guest, send, reply, store, sessions, teammate, workspace, login } = await sharedWeb(t)
  const mine = await sessions.createSession({ title: "Mine", userId: teammate.id, teamId: teammate.teamId })
  // The same routes again, on a server whose stream can check its viewer is still signed in.
  const app = Fastify()
  const dev = { ...config, authMode: "dev" as const }
  registerSessionRoutes(app, dev, store, sessions, new LiteLLMGateway(config, login).skills, async request => getRequestUser(request, dev), workspace, workspace)
  t.after(() => app.close())
  const address = await app.listen({ host: "127.0.0.1", port: 0 })
  const token = signSessionToken({ ...teammate, name: teammate.id, email: `${teammate.id}@example.test`, role: "member" }, config.sessionSecret)
  // The page's own flags: name changed rows, and name new and removed sessions. An earlier test in this file leaves
  // the global fetch replaced, so the stream is read with a plain request.
  const frames: { changed: string[] | "all"; added?: string[]; removed?: string[] }[] = []
  const stream = get(`${address}/api/sessions/stream?signal=1&rows=1`, { headers: { authorization: `Bearer ${token}` } })
  t.after(() => stream.destroy())
  const response = await new Promise<IncomingMessage>((resolve, reject) => stream.on("response", resolve).on("error", reject))
  assert.equal(response.statusCode, 200)
  let buffer = ""
  response.setEncoding("utf8").on("error", () => {}).on("data", (chunk: string) => {
    buffer += chunk
    for (let split = buffer.indexOf("\n\n"); split !== -1; split = buffer.indexOf("\n\n")) {
      const line = buffer.slice(0, split).split("\n").find(item => item.startsWith("data: "))
      buffer = buffer.slice(split + 2)
      if (line) frames.push(JSON.parse(line.slice(6)))
    }
  })
  /** Every signal the stream sent since the last call, once it has had time to send them. */
  const signals = async (wake = true) => {
    // The viewer's stream is woken by their own changes, and otherwise by the watcher's poll, which this stands in for.
    if (wake) store["notifyUserSessions"](teammate.id)
    await new Promise(resolve => setTimeout(resolve, 150))
    return frames.splice(0)
  }
  const list = async () => ((await guest("GET", null)).json() as { sessions: Session[] }).sessions
  const row = async () => (await list()).find(session => session.id === id)
  const named = async () => (await app.inject({ method: "GET", url: `/api/sessions?ids=${id},${mine.id}`, headers: { authorization: `Bearer ${token}` } }))
    .json() as { partial: boolean; sessions: Session[] }

  assert.deepEqual(await signals(false), [{ changed: "all" }])
  assert.deepEqual((await list()).map(session => session.id), [mine.id], "the teammate's session is not listed before this person joins it")

  // The session becomes shared with this person while their page is open: they reply in its Slack thread.
  await send(reply("1700.150", "from Slack"))
  const joined = await signals()
  assert.ok(joined.length > 0, "joining a session is signalled")
  assert.ok(joined.every(frame => frame.changed === "all" && !frame.added && !frame.removed), JSON.stringify(joined))
  assert.equal((await row())?.sharedBy, "a teammate")

  // It changes. The stream speaks for this person's own rows, so the shared one is never named: the whole list is read.
  await store.updateSession(id, { title: "Renamed by its owner" })
  const renamed = await signals()
  assert.ok(renamed.length > 0, "a change to a joined session is signalled")
  assert.ok(renamed.every(frame => frame.changed === "all"), JSON.stringify(renamed))
  assert.equal((await row())?.title, "Renamed by its owner")
  // A request for rows by id answers with this person's own rows only, so a page must not ask it for a shared one.
  assert.deepEqual([(await named()).partial, (await named()).sessions.map(session => session.id)], [true, [mine.id]])

  // Its pull request merges, which does not touch the session's own `updatedAt`.
  await store.upsertSessionPullRequest({ repository: "o/r", prNumber: 7, sessionId: id, branch: "task", headSha: "a".repeat(40), status: "open" })
  const opened = await signals()
  await store.updateSessionPullRequest("o/r", 7, { status: "merged" })
  const merged = await signals()
  assert.deepEqual((await row())?.pullRequests?.map(pr => pr.status), ["merged"])
  assert.ok(opened.length > 0 && merged.length > 0, `a joined session's pull request is signalled: ${JSON.stringify([opened, merged])}`)
  assert.ok([...opened, ...merged].every(frame => frame.changed === "all"))

  // This person's own row is still named, alone.
  await store.updateSession(mine.id, { title: "Mine, renamed" })
  assert.deepEqual(await signals(false), [{ changed: [mine.id] }])

  // The shared session goes away.
  await store.deleteSession(id)
  const removed = await signals()
  assert.ok(removed.length > 0, "a joined session that is gone is signalled")
  assert.ok(removed.every(frame => frame.changed === "all" && !frame.removed), JSON.stringify(removed))
  assert.deepEqual((await list()).map(session => session.id), [mine.id])
})

// Characterization tests for the Microsoft Teams translation layer, written
// before chat surfaces become plugins (#2114). They pin what Teams sends us
// becomes (neutral events), and what we send Teams (Bot Connector requests and
// Adaptive Cards), through TeamsChat's public methods and a fake Microsoft.
import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { test } from "node:test"
import type { AgentChatCard, ConversationRef } from "../agentchat/types.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { WorkspaceSessions } from "../workspace/messages.js"
import {
  activityTenant, connectorConversation, parseActivity, readActivity, renderTeamsCard, teamsActivity, teamsRef, teamsText,
  trustedServiceUrl, type TeamsActivity,
} from "./activity.js"
import { TeamsTokenClient } from "./auth.js"
import { teamsDefinition } from "./definition.js"
import { TeamsApiError, TeamsChat } from "./index.js"

const appId = "00000000-0000-0000-0000-0000000000a1"
const tenant = "11111111-1111-1111-1111-111111111111"
const senderAad = "22222222-2222-2222-2222-222222222222"
const amer = "https://smba.trafficmanager.net/amer/"
const emea = "https://smba.trafficmanager.net/emea/"
const botId = `28:${appId}`
const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
  TEAMS_APP_ID: appId, TEAMS_APP_PASSWORD: "teams-app-password", TEAMS_TENANT_ID: tenant,
})

const personal = { id: "a:personal-chat", conversationType: "personal", tenantId: tenant }
const channel = (suffix = "") => ({ id: `19:channel@thread.tacv2${suffix}`, conversationType: "channel", tenantId: tenant })
const mention = { type: "mention", text: "<at>Moyai</at>", mentioned: { id: botId } }

function message(overrides: Partial<TeamsActivity> = {}): TeamsActivity {
  return {
    type: "message", id: "1700000000001", timestamp: "2026-03-04T05:06:07.000Z", serviceUrl: amer, channelId: "msteams", text: "hello",
    from: { id: "29:sender", name: "Dana", aadObjectId: senderAad }, recipient: { id: botId, name: "Moyai" }, conversation: personal,
    ...overrides,
  }
}

const one = (activity: TeamsActivity, now?: number) => {
  const events = parseActivity(activity, "install-1", now)
  assert.equal(events.length, 1)
  return events[0]
}
const parsed = (activity: TeamsActivity, now?: number) => {
  const event = one(activity, now)
  assert.equal(event.type, "message")
  if (event.type !== "message") throw new Error("not a message")
  return event.message
}

test("a Teams direct message becomes a neutral message addressed to the person's Entra ID", () => {
  assert.deepEqual(parsed(message()), {
    id: "a:personal-chat:1700000000001",
    ref: { surface: "teams", installation: "install-1", conversation: "a:personal-chat", direct: true },
    sender: { id: senderAad, displayName: "Dana", tenant },
    text: "hello",
    mentioned: false,
    intent: "dm",
    files: [],
    receivedAt: Date.parse("2026-03-04T05:06:07.000Z"),
    botName: "Moyai",
  })
  // The Entra object ID is the sender, lowercased, whatever case Teams sends.
  assert.equal(parsed(message({ from: { id: "29:x", aadObjectId: "ABCDEF00-AAAA-BBBB-CCCC-000000000001" } })).sender.id,
    "abcdef00-aaaa-bbbb-cccc-000000000001")
  // The tenant falls back to channel data; the bot's name is only passed on when Teams gives one.
  const sparse = parsed(message({
    conversation: { id: "a:personal-chat", conversationType: "personal" }, channelData: { tenant: { id: "from-channel-data" } },
    recipient: { id: botId }, timestamp: "not a date",
  }), 1234)
  assert.equal(sparse.sender.tenant, "from-channel-data")
  assert.equal("botName" in sparse, false)
  assert.equal(sparse.receivedAt, 1234, "an unreadable timestamp falls back to the arrival time")
  assert.equal(activityTenant({ conversation: { tenantId: "a" }, channelData: { tenant: { id: "b" } } }), "a")
  assert.equal(activityTenant({}), undefined)
})

test("Teams channel and group messages: where the reply goes and whether the bot was addressed", () => {
  // A top-level channel post that mentions the bot starts a reply chain named after itself.
  const post = parsed(message({ id: "500", conversation: channel(), text: "<at>Moyai</at> deploy", entities: [mention] }))
  assert.deepEqual(post.ref, { surface: "teams", installation: "install-1", conversation: "19:channel@thread.tacv2", direct: false, thread: "500" })
  assert.equal(post.intent, "mention")
  assert.equal(post.mentioned, true)
  assert.equal(post.text, "deploy")
  assert.equal(post.id, "19:channel@thread.tacv2:500")
  assert.equal(connectorConversation(post.ref), "19:channel@thread.tacv2;messageid=500")

  // A reply inside a chain carries the chain's root after `;messageid=`. Untagged, it is a follow-up.
  const reply = parsed(message({ id: "501", conversation: channel(";messageid=500"), text: "and the logs" }))
  assert.deepEqual(reply.ref, post.ref)
  assert.equal(reply.intent, "reply")
  assert.equal(reply.mentioned, false)
  assert.equal(reply.id, "19:channel@thread.tacv2;messageid=500:501")
  // Without the suffix, `replyToId` names the chain.
  assert.equal(parsed(message({ id: "502", conversation: channel(), replyToId: "500" })).ref.thread, "500")
  assert.equal(parsed(message({ id: "502", conversation: channel(";messageid=499"), replyToId: "500" })).ref.thread, "499", "the suffix wins")

  // A group chat is shared but has no reply chains: replies go to the chat itself.
  const group = parsed(message({
    id: "600", conversation: { id: "19:group@thread.v2", conversationType: "groupChat", tenantId: tenant }, replyToId: "599",
    text: "<at>Moyai</at> hi <at>Sam</at>", entities: [mention, { type: "mention", text: "<at>Sam</at>", mentioned: { id: "29:sam" } }],
  }))
  assert.deepEqual(group.ref, { surface: "teams", installation: "install-1", conversation: "19:group@thread.v2", direct: false })
  assert.equal(group.intent, "mention")
  assert.equal(group.text, "hi Sam", "other people's mentions keep the name")
  assert.equal(connectorConversation(group.ref), "19:group@thread.v2")
  assert.equal(parsed(message({ conversation: { id: "19:group@thread.v2", conversationType: "groupChat" } })).intent, "reply")
  // A mention of someone else is not a mention of the bot.
  assert.equal(parsed(message({
    conversation: channel(), text: "<at>Sam</at> look", entities: [{ type: "mention", text: "<at>Sam</at>", mentioned: { id: "29:sam" } }],
  })).mentioned, false)

  assert.equal(teamsRef({}, "install-1"), undefined)
  assert.deepEqual(teamsRef({ conversation: personal }, "other"), { surface: "teams", installation: "other", conversation: "a:personal-chat", direct: true })
})

test("Teams attachments: only files a person uploaded are listed", () => {
  const files = parsed(message({ id: "77", attachments: [
    { contentType: "application/vnd.microsoft.teams.file.download.info", name: "report.pdf", contentUrl: "https://files.example/1" },
    { contentType: "text/html", name: "body.html" },
    { contentType: "application/vnd.microsoft.teams.file.download.info" },
    { contentType: "application/vnd.microsoft.teams.file.download.info", name: "notes.txt" },
  ] })).files
  assert.deepEqual(files, [{ id: "77:0", name: "report.pdf" }, { id: "77:1", name: "notes.txt" }])
})

test("Teams activities that are not a person's message are ignored with a reason, or reported as an install", () => {
  const ref = { surface: "teams", installation: "install-1", conversation: "a:personal-chat", direct: true }
  assert.deepEqual(one(message({ conversation: undefined })), { type: "ignored", reason: "no_conversation" })
  assert.deepEqual(one(message({ conversation: { conversationType: "personal" } })), { type: "ignored", reason: "no_conversation" })
  assert.deepEqual(one(message({ type: "typing" })), { type: "ignored", reason: "activity_typing" })
  assert.deepEqual(one(message({ type: "messageReaction" })), { type: "ignored", reason: "activity_messageReaction" })
  assert.deepEqual(one(message({ type: undefined })), { type: "ignored", reason: "activity_unknown" })
  assert.deepEqual(one(message({ from: { id: "29:sender", name: "Dana" } })), { type: "ignored", reason: "no_sender" }, "no Entra ID")
  assert.deepEqual(one(message({ id: undefined })), { type: "ignored", reason: "no_sender" }, "no activity ID")
  assert.deepEqual(one(message({ from: { id: botId, aadObjectId: senderAad } })), { type: "ignored", reason: "own_message" })

  // The bot being added is an install; other membership changes are not.
  assert.deepEqual(one(message({ type: "conversationUpdate", membersAdded: [{ id: "29:someone" }, { id: botId }] })), { type: "install", ref })
  assert.deepEqual(one(message({ type: "conversationUpdate", membersAdded: [{ id: "29:someone" }] })), { type: "ignored", reason: "conversation_update" })
  assert.deepEqual(one(message({ type: "conversationUpdate" })), { type: "ignored", reason: "conversation_update" })
  const added = one(message({ type: "conversationUpdate", id: "9", conversation: channel(), membersAdded: [{ id: botId }] }))
  assert.ok(added.type === "install" && !added.ref.direct)
})

test("a Teams request body is read only when it is one JSON object", () => {
  assert.deepEqual(readActivity('{"type":"message"}'), { type: "message" })
  assert.deepEqual(readActivity(Buffer.from('{"type":"message"}')), { type: "message" })
  assert.deepEqual(readActivity({ type: "message" }), { type: "message" })
  for (const body of ["[1]", "null", "3", "\"text\"", "{not json", ""]) assert.equal(readActivity(body), undefined, body)
  assert.equal(readActivity([] as never), undefined)
})

test("Teams message text: the bot's mention is dropped and only HTML messages are converted", () => {
  assert.equal(teamsText({}, botId), "")
  assert.equal(teamsText({ text: "  <at>Moyai</at>   run it <at>Moyai</at> ", entities: [mention] }, botId), "run it")
  // The same tag is left as the name when it is not the bot's own mention.
  assert.equal(teamsText({ text: "<at>Moyai</at> run it", entities: [mention] }, "28:another-bot"), "Moyai run it")
  assert.equal(teamsText({ text: "<div>one<br>two</div><ul><li>a</li><li>b &lt; c</li></ul>", textFormat: "xml" }, botId), "one\ntwo\na\nb < c")
  assert.equal(teamsText({ text: "<div>&quot;x&quot; &apos;y&apos;</div>" }, botId), "\"x\" 'y'", "unmarked text with real tags is treated as HTML")
  assert.equal(teamsText({ text: "a <b c", textFormat: "plain" }, botId), "a <b c")
})

test("neutral cards render as Adaptive Cards, and a reply as a Bot Framework message", () => {
  const card = (body: unknown[], actions?: unknown[]) => ({
    contentType: "application/vnd.microsoft.card.adaptive",
    content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body, ...(actions && { actions }),
    },
  })
  const text = (value: string) => ({ type: "TextBlock", text: value, wrap: true })
  const link: AgentChatCard = { kind: "link", text: "Needs approval", url: "https://moyai.example.test/sessions/s1", label: "Review in Moyai" }
  assert.deepEqual(renderTeamsCard(link),
    card([text("Needs approval")], [{ type: "Action.OpenUrl", title: "Review in Moyai", url: "https://moyai.example.test/sessions/s1" }]))
  assert.deepEqual(renderTeamsCard({ kind: "signIn", nonce: "n1", text: "Sign in again", url: "https://moyai.example.test/#x", label: "Sign in to Moyai" }),
    card([text("Sign in again")], [{ type: "Action.OpenUrl", title: "Sign in to Moyai", url: "https://moyai.example.test/#x" }]))
  assert.deepEqual(renderTeamsCard({ kind: "notice", text: "Heads up" }), card([text("Heads up")]))
  assert.deepEqual(renderTeamsCard({
    kind: "picker", title: "Pick a model", action: "model", selected: "b", options: [{ id: "a", label: "Model A" }, { id: "b", label: "Model B" }],
  }), card([
    text("Pick a model"),
    { type: "Input.ChoiceSet", id: "choice", value: "b", choices: [{ title: "Model A", value: "a" }, { title: "Model B", value: "b" }] },
  ], [{ type: "Action.Submit", title: "Save", data: { action: "model" } }]))

  assert.deepEqual(teamsActivity({ text: "plain **markdown**" }), { type: "message", text: "plain **markdown**", textFormat: "markdown" })
  // A card replaces the text, which becomes the notification summary. Slack's native blocks are never sent.
  assert.deepEqual(teamsActivity({ text: "fallback", card: link, blocks: [{ type: "divider" }] }),
    { type: "message", summary: "fallback", attachments: [renderTeamsCard(link)] })
  assert.deepEqual(teamsActivity({ text: "only text", blocks: [{ type: "divider" }] }), { type: "message", text: "only text", textFormat: "markdown" })
})

test("only HTTPS Microsoft connector hosts are trusted as a service URL", () => {
  for (const [url, expected] of [
    ["https://smba.trafficmanager.net/emea/", "https://smba.trafficmanager.net/emea"],
    ["https://smba.trafficmanager.net/amer///", "https://smba.trafficmanager.net/amer"],
    ["https://europe.api.botframework.com", "https://europe.api.botframework.com"],
    ["https://smba.infra.gov.teams.microsoft.com/gcc", "https://smba.infra.gov.teams.microsoft.com/gcc"],
    ["https://api.botframework.azure.us/", "https://api.botframework.azure.us"],
    ["https://SMBA.TrafficManager.net/amer/?x=1#y", "https://smba.trafficmanager.net/amer"],
  ]) assert.equal(trustedServiceUrl(url), expected, url)
  for (const url of [
    undefined, "", "not a url", "https://botframework.com/", "https://botframework.com.evil.example/",
    "https://evilbotframework.com/", "https://smba.trafficmanager.net.evil.example/amer/", "ftp://smba.trafficmanager.net/",
    "https://:pw@smba.trafficmanager.net/",
  ]) assert.equal(trustedServiceUrl(url), undefined, String(url))
})

test("the Teams definition: what the surface is called, can do, and tells the agent", () => {
  assert.equal(teamsDefinition.id, "teams")
  assert.equal(teamsDefinition.displayName, "Microsoft Teams")
  assert.deepEqual(teamsDefinition.capabilities, { ephemeral: false, threadStatus: "typing", editMessages: true })
  const dm = teamsDefinition.replyStyle({ delivery: "dm" })
  const thread = teamsDefinition.replyStyle({ delivery: "thread" })
  assert.equal(dm.length, 3)
  assert.deepEqual(dm.slice(0, 2), thread.slice(0, 2))
  assert.match(dm[0], /Microsoft Teams/)
  assert.match(dm[1], /standard Markdown/)
  assert.equal(dm[2], "This is a private chat with the session owner.")
  assert.equal(thread[2], "Everyone in this channel or chat can read your replies. Only the session owner can approve actions.")
})

// A local stand-in for Microsoft: signing keys, app tokens and the Bot Connector.
function microsoft() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key-1", endorsements: ["msteams"] }
  const calls: { method: string; url: string; authorization?: string; contentType?: string; body?: unknown }[] = []
  const tokenRequests: { url: string; body: string }[] = []
  /** The next connector calls answer with these instead of 200. */
  const failures: Response[] = []
  let replyId: string | undefined = "activity-1"
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith("openidconfiguration")) return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" })
    if (url.endsWith("/keys")) return Response.json({ keys: [jwk] })
    if (url.startsWith("https://login.microsoftonline.com/")) {
      tokenRequests.push({ url, body: String(init?.body) })
      return Response.json({ access_token: "bot-token", expires_in: 3600 })
    }
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      method: init?.method ?? "GET", url, authorization: headers.authorization, contentType: headers["content-type"],
      ...(init?.body !== undefined && { body: JSON.parse(String(init.body)) }),
    })
    return failures.shift() ?? Response.json(replyId ? { id: replyId } : {})
  }
  const token = (serviceurl: string = amer) => {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "key-1", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: appId, exp: now + 600, nbf: now - 10, serviceurl }))
      .toString("base64url")
    return `Bearer ${header}.${payload}.${sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url")}`
  }
  return { fetcher, token, calls, tokenRequests, failures, noReplyId: () => { replyId = undefined } }
}

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(check(), `timed out waiting for ${label}`)
}
const settle = () => new Promise(resolve => setTimeout(resolve, 100))

/** `null` runs without TEAMS_* values. */
function teamsChat(teams: typeof config.teams | null = config.teams) {
  const ms = microsoft()
  const store = new MemoryStore()
  const chat = new TeamsChat(teams ?? undefined, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  // Rejected sends surface at once, so tests never wait out the production back-off.
  ;(chat as unknown as { retryDelaysMs: number[] }).retryDelaysMs = []
  /** Delivers an activity the way the Bot Connector does, signed for its service URL. */
  const deliver = (activity: TeamsActivity, authorization = ms.token(activity.serviceUrl)) =>
    chat.receive({ headers: { authorization }, body: JSON.stringify(activity) })
  /** Teams adds the bot to a personal chat and a channel, which is how Moyai learns where to send. */
  const join = async () => {
    await deliver(added(personal))
    await deliver(added(channel()))
    await until(() => ms.calls.length === 1, "the welcome")
    await settle()
    ms.calls.length = 0
  }
  return { chat, ms, store, deliver, join }
}

const installation = appId
const dmRef: ConversationRef = { surface: "teams", installation, conversation: "a:personal-chat", direct: true }
const threadRef: ConversationRef = { surface: "teams", installation, conversation: "19:channel@thread.tacv2", direct: false, thread: "500" }
const added = (conversation: TeamsActivity["conversation"], serviceUrl = amer) =>
  message({ type: "conversationUpdate", text: undefined, conversation, serviceUrl, membersAdded: [{ id: botId }] })

test("the Teams webhook rejects unsigned or unreadable requests and acknowledges everything else", async () => {
  const { chat, ms, deliver } = teamsChat()
  try {
    assert.equal(chat.receivesWebhooks, true)
    assert.equal(chat.messagingEndpoint, "https://moyai.example.test/hooks/teams/messages")
    assert.deepEqual(await deliver(message(), "Bearer a.b.c"), { status: 401, body: { error: "Unauthorized" } })
    assert.deepEqual(await chat.receive({ headers: {}, body: JSON.stringify(message()) }), { status: 401, body: { error: "Unauthorized" } })
    assert.deepEqual(await chat.receive({ headers: { authorization: ms.token() }, body: "[]" }), { status: 401, body: { error: "Unauthorized" } })
    // A token signed for one region cannot be replayed with another service URL.
    assert.deepEqual(await deliver(message({ serviceUrl: emea }), ms.token(amer)), { status: 401, body: { error: "Unauthorized" } })
    // The header may arrive as a list.
    assert.deepEqual(await chat.receive({ headers: { authorization: [ms.token()] }, body: JSON.stringify(message({ type: "typing" })) }), { status: 200, body: {} })
    // Activities Moyai does not act on are acknowledged so Teams stops retrying, and nothing is posted.
    assert.deepEqual(await deliver(message({ type: "messageReaction" })), { status: 200, body: {} })
    assert.deepEqual(await deliver(message({ conversation: { ...personal, tenantId: "another-tenant" } })), { status: 200, body: {} })
    assert.deepEqual(await deliver(added(channel())), { status: 200, body: {} })
    await settle()
    assert.deepEqual(ms.calls, [])
  } finally {
    await chat.close()
  }
})

test("Teams without a bot: every webhook is refused and nothing can be sent", async () => {
  const { chat, ms, deliver } = teamsChat(null)
  try {
    assert.equal(await chat.currentInstallation(), undefined)
    assert.equal(await chat.openUrl(), undefined)
    assert.deepEqual(await chat.status(), { revision: null, clientId: undefined, tenantId: undefined, deployment: false, endpoint: chat.messagingEndpoint, openUrl: undefined })
    assert.deepEqual(await deliver(message()), { status: 401, body: { error: "Unauthorized" } })
    assert.deepEqual(await chat.parseRequest({ headers: {}, body: JSON.stringify(message()) }), [{ type: "ignored", reason: "not_configured" }])
    assert.deepEqual(await chat.parseRequest({ headers: {}, body: "nope" }), [{ type: "ignored", reason: "invalid_body" }])
    await assert.rejects(chat.sendReply(dmRef, { text: "hi" }), (error: unknown) => error instanceof TeamsApiError && error.status === 404)
    assert.deepEqual(ms.calls, [])
  } finally {
    await chat.close()
  }
})

test("Teams deployment values: the app ID is the installation and the tenant is the only one allowed", async () => {
  const { chat } = teamsChat()
  try {
    assert.equal(await chat.currentInstallation(), appId)
    assert.deepEqual(await chat.status(), {
      revision: null, clientId: undefined, tenantId: undefined, deployment: true, endpoint: "https://moyai.example.test/hooks/teams/messages",
      openUrl: `https://teams.microsoft.com/l/chat/0/0?tenantId=${tenant}&users=28%3A${appId}`,
    })
    // A request that was never verified is not parsed as this bot's.
    assert.deepEqual(await chat.parseRequest({ headers: {}, body: JSON.stringify(message()) }), [{ type: "ignored", reason: "installation_changed" }])
  } finally {
    await chat.close()
  }
})

test("being added to a personal Teams chat posts the welcome there, through the region that delivered it", async () => {
  const { chat, ms, deliver } = teamsChat()
  try {
    assert.deepEqual(await deliver(added(personal, emea)), { status: 200, body: {} })
    await until(() => ms.calls.length === 1, "the welcome")
    assert.deepEqual(ms.calls[0], {
      method: "POST", url: "https://smba.trafficmanager.net/emea/v3/conversations/a%3Apersonal-chat/activities",
      authorization: "Bearer bot-token", contentType: "application/json",
      body: { type: "message", text: "Hi, I'm Moyai. Send me `link` to connect your Moyai account, then message me to start a task.", textFormat: "markdown" },
    })
    // The bot token is requested from the bot's own tenant with its app credentials.
    assert.equal(ms.tokenRequests.length, 1)
    assert.equal(ms.tokenRequests[0].url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`)
    assert.deepEqual(Object.fromEntries(new URLSearchParams(ms.tokenRequests[0].body)), {
      grant_type: "client_credentials", client_id: appId, client_secret: "teams-app-password", scope: "https://api.botframework.com/.default",
    })
    // Teams reporting the install again does not repeat the welcome.
    await deliver(added(personal, emea))
    await settle()
    assert.equal(ms.calls.length, 1)
  } finally {
    await chat.close()
  }
})

test("a Teams message from someone who has not linked is answered where it was sent, and replies follow the latest region", async () => {
  const { chat, ms, store, deliver } = teamsChat()
  const instruction = { type: "message", text: "Send me `link` in a direct message to connect your Moyai account.", textFormat: "markdown" }
  try {
    await deliver(message({ id: "1", text: "hello" }))
    await until(() => ms.calls.length === 1, "the DM reply")
    assert.equal(ms.calls[0].url, "https://smba.trafficmanager.net/amer/v3/conversations/a%3Apersonal-chat/activities")
    assert.deepEqual(ms.calls[0].body, instruction)

    // A channel mention is answered inside its reply chain.
    await deliver(message({ id: "500", conversation: channel(), text: "<at>Moyai</at> deploy", entities: [mention] }))
    await until(() => ms.calls.length === 2, "the channel reply")
    assert.equal(ms.calls[1].url, `https://smba.trafficmanager.net/amer/v3/conversations/${encodeURIComponent("19:channel@thread.tacv2;messageid=500")}/activities`)
    assert.deepEqual(ms.calls[1].body, instruction)

    // The conversation moves to another region: later sends use the URL of its newest activity.
    await deliver(message({ id: "2", text: "hello again", serviceUrl: emea }))
    await until(() => ms.calls.length === 3, "the reply in the new region")
    assert.equal(ms.calls[2].url, "https://smba.trafficmanager.net/emea/v3/conversations/a%3Apersonal-chat/activities")
    await chat.sendReply(dmRef, { text: "later" })
    assert.equal(ms.calls[3].url, "https://smba.trafficmanager.net/emea/v3/conversations/a%3Apersonal-chat/activities")
    assert.equal(ms.tokenRequests.length, 1, "the bot token is reused")

    // Where to send is stored per conversation under these keys, which running deployments already hold.
    assert.deepEqual((await store.listGatewayGrants("teams:conversation:")).map(grant => grant.key).sort(),
      [`teams:conversation:${appId}:19:channel@thread.tacv2`, `teams:conversation:${appId}:a:personal-chat`])
    // So another replica, or this one after a restart, can answer the same conversation.
    const replica = new TeamsChat(config.teams, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
    await replica.sendReply(dmRef, { text: "from another replica" })
    assert.equal(ms.calls[4].url, "https://smba.trafficmanager.net/emea/v3/conversations/a%3Apersonal-chat/activities")
    await replica.close()
  } finally {
    await chat.close()
  }
})

test("the Teams bot token is never sent to a host that is not Microsoft's, even for a correctly signed activity", async () => {
  const { chat, ms, deliver } = teamsChat()
  const evil = "https://connector.evil.example/amer/"
  try {
    assert.deepEqual(await deliver(message({ id: "1", serviceUrl: evil }), ms.token(evil)), { status: 200, body: {} })
    await settle()
    assert.deepEqual(ms.calls, [])
    await assert.rejects(chat.sendReply(dmRef, { text: "hi" }), (error: unknown) => error instanceof TeamsApiError && error.status === 404)
    assert.deepEqual(ms.calls, [])
    assert.equal(ms.tokenRequests.length, 0)
  } finally {
    await chat.close()
  }
})

test("TeamsChat sends, edits, shows typing and checks membership with these Bot Connector requests", async () => {
  const { chat, ms, deliver, join } = teamsChat()
  const base = "https://smba.trafficmanager.net/amer/v3/conversations"
  const chain = encodeURIComponent("19:channel@thread.tacv2;messageid=500")
  try {
    // Nothing can be sent to a conversation Teams has not delivered an activity for.
    await assert.rejects(chat.sendReply(dmRef, { text: "hi" }), (error: unknown) =>
      error instanceof TeamsApiError && error.status === 404 && error.message === "Microsoft Teams returned 404 while trying to send a message.")
    assert.deepEqual(ms.calls, [])
    // An activity Moyai ignores does not teach it where to send either.
    await deliver(message({ type: "typing" }))
    await assert.rejects(chat.sendReply(dmRef, { text: "hi" }), TeamsApiError)
    assert.deepEqual(ms.calls, [])
    await join()

    assert.deepEqual(await chat.sendReply(dmRef, { text: "**done**" }), { ref: dmRef, messageId: "activity-1" })
    assert.deepEqual(ms.calls.pop(), {
      method: "POST", url: `${base}/a%3Apersonal-chat/activities`, authorization: "Bearer bot-token", contentType: "application/json",
      body: { type: "message", text: "**done**", textFormat: "markdown" },
    })
    const card: AgentChatCard = { kind: "notice", text: "Heads up" }
    assert.deepEqual(await chat.sendReply(threadRef, { text: "fallback", card }), { ref: threadRef, messageId: "activity-1" })
    assert.deepEqual(ms.calls.pop(), {
      method: "POST", url: `${base}/${chain}/activities`, authorization: "Bearer bot-token", contentType: "application/json",
      body: { type: "message", summary: "fallback", attachments: [renderTeamsCard(card)] },
    })

    await chat.editReply({ ref: threadRef, messageId: "1700/42" }, { text: "edited" })
    assert.deepEqual(ms.calls.pop(), {
      method: "PUT", url: `${base}/${chain}/activities/1700%2F42`, authorization: "Bearer bot-token", contentType: "application/json",
      body: { type: "message", text: "edited", textFormat: "markdown" },
    })
    // A message Teams gave no ID for cannot be edited.
    await chat.editReply({ ref: threadRef }, { text: "edited" })
    assert.deepEqual(ms.calls, [])

    await chat.showTyping(dmRef)
    assert.deepEqual(ms.calls.pop(), {
      method: "POST", url: `${base}/a%3Apersonal-chat/activities`, authorization: "Bearer bot-token", contentType: "application/json",
      body: { type: "typing" },
    })

    // Membership is asked of the channel, not the reply chain, by Entra ID.
    assert.equal(await chat.isMember(threadRef, "user/1"), true)
    assert.deepEqual(ms.calls.pop(), {
      method: "GET", url: `${base}/${encodeURIComponent("19:channel@thread.tacv2")}/members/user%2F1`, authorization: "Bearer bot-token", contentType: undefined,
    })
    for (const status of [403, 404]) {
      ms.failures.push(new Response("", { status }))
      assert.equal(await chat.isMember(threadRef, senderAad), false)
    }
    ms.failures.push(new Response("", { status: 500 }))
    await assert.rejects(chat.isMember(threadRef, senderAad), (error: unknown) => error instanceof TeamsApiError && error.status === 500)

    // A conversation that belongs to another bot registration cannot be answered by this one.
    ms.calls.length = 0
    await assert.rejects(chat.sendReply({ ...dmRef, installation: "a-replaced-bot" }, { text: "hi" }),
      (error: unknown) => error instanceof TeamsApiError && error.status === 404)
    assert.deepEqual(ms.calls, [])

    // Teams does not always return an ID; the receipt then has none.
    ms.noReplyId()
    assert.deepEqual(await chat.sendReply(dmRef, { text: "no id" }), { ref: dmRef })
  } finally {
    await chat.close()
  }
})

test("Teams failures: which are safe to retry, how long to wait, and what the person is told", async () => {
  const { chat, ms, join } = teamsChat()
  try {
    await join()
    const failed = async (response: Response) => {
      ms.failures.push(response)
      return chat.sendReply(dmRef, { text: "hi" }).then(() => assert.fail("the send should fail"), (error: unknown) => error)
    }
    const status = async (code: number) => chat.isRejected(await failed(new Response("", { status: code })))
    // A 4xx means Teams refused the message, so nothing was posted and a retry is safe.
    for (const code of [400, 401, 403, 404, 413, 429]) assert.equal(await status(code), true, String(code))
    // A timeout or server error might have posted.
    for (const code of [408, 500, 502, 503]) assert.equal(await status(code), false, String(code))
    assert.equal(chat.isRejected(new Error("socket hang up")), false)
    assert.equal(chat.isRejected(undefined), false)

    const forbidden = await failed(new Response("", { status: 403 }))
    assert.ok(forbidden instanceof TeamsApiError)
    assert.equal(forbidden.message, "Microsoft Teams returned 403 while trying to send a message.")
    assert.equal(chat.rejectionMessage(forbidden), "Microsoft Teams rejected the message. Check that the bot is still in this conversation.")
    assert.equal(chat.retryAfterMs(forbidden), undefined)

    // Throttling keeps the original error and carries Teams' requested wait, in seconds or as a date.
    const throttled = await failed(new Response("", { status: 429, headers: { "retry-after": "7" } }))
    assert.equal(chat.rejectionMessage(throttled), undefined)
    assert.equal(chat.retryAfterMs(throttled), 7000)
    const dated = chat.retryAfterMs(await failed(new Response("", { status: 429, headers: { "retry-after": new Date(Date.now() + 30_000).toUTCString() } })))
    assert.ok(dated !== undefined && dated > 20_000 && dated <= 30_000, `waits until the date: ${dated}`)
    for (const header of ["0", "-5", "soon", new Date(Date.now() - 60_000).toUTCString()]) {
      assert.equal(chat.retryAfterMs(await failed(new Response("", { status: 429, headers: { "retry-after": header } }))), undefined, header)
    }
    assert.equal(chat.rejectionMessage(new Error("other")), undefined)
    assert.equal(chat.retryAfterMs(new Error("other")), undefined)
  } finally {
    await chat.close()
  }
})

test("Teams settings saved under one session secret are not silently ignored under another", async () => {
  const ms = microsoft()
  const store = new MemoryStore()
  const first = new TeamsChat(undefined, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  const saved = await first.save(null, { clientId: appId, tenantId: tenant, clientSecret: "the-secret" })
  assert.ok(saved.revision)
  assert.equal(saved.deployment, false)
  assert.equal(saved.clientId, appId)
  assert.doesNotMatch(JSON.stringify(saved), /the-secret/)
  // Another replica with the same secret sees the saved bot at once.
  const replica = new TeamsChat(undefined, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  assert.equal(await replica.currentInstallation(), await first.currentInstallation())
  assert.equal((await replica.status()).revision, saved.revision)
  // A saved bot takes over from deployment values.
  const withEnv = new TeamsChat(config.teams, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  assert.equal(await withEnv.currentInstallation(), await first.currentInstallation())
  assert.equal((await withEnv.status()).deployment, false)

  const rotated = new TeamsChat(undefined, store, { ...config, sessionSecret: "another-session-secret-of-32-characters" }, {} as WorkspaceSessions, {}, ms.fetcher)
  const unreadable = (error: unknown) => error instanceof Error && (error as { statusCode?: number }).statusCode === 503
    && error.message === "Could not decrypt Microsoft Teams settings. Check MOYAI_SESSION_SECRET."
  await assert.rejects(rotated.currentInstallation(), unreadable)
  await assert.rejects(rotated.status(), unreadable)
  // Removing needs the current revision, and brings back "not set up".
  await assert.rejects(first.save("stale-revision", null), /Microsoft Teams settings changed\. Refresh and try again\./)
  assert.equal((await first.save(saved.revision, null)).revision, null)
  assert.equal(await replica.currentInstallation(), undefined)
  for (const chat of [first, replica, withEnv, rotated]) await chat.close()
})

test("the Teams app token: multi-tenant bots use Microsoft's shared authority, and failures never echo the response", async () => {
  const requests: string[] = []
  let response = () => Response.json({ access_token: "t1", expires_in: "3600" })
  const fetcher: typeof fetch = async input => { requests.push(String(input)); return response() }
  const shared = new TeamsTokenClient({ appId, appPassword: "pw" }, { fetch: fetcher })
  assert.equal(await shared.token(), "t1")
  assert.deepEqual(requests, ["https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token"])

  response = () => new Response("client_secret=pw is wrong", { status: 401 })
  await assert.rejects(new TeamsTokenClient({ appId, appPassword: "pw", tenantId: tenant }, { fetch: fetcher }).token(),
    (error: unknown) => error instanceof Error && error.message === "Microsoft sign-in returned 401 for the Teams bot.")
  response = () => Response.json({ error: "no token here" })
  await assert.rejects(new TeamsTokenClient({ appId, appPassword: "pw", tenantId: tenant }, { fetch: fetcher }).token(),
    (error: unknown) => error instanceof Error && error.message === "Microsoft sign-in returned no token for the Teams bot.")

  // A token is fetched again once it is close to expiry, and concurrent callers share one request.
  let clock = 1_000_000
  let issued = 0
  const counting: typeof fetch = async () => Response.json({ access_token: `t${++issued}`, expires_in: 3600 })
  const client = new TeamsTokenClient({ appId, appPassword: "pw", tenantId: tenant }, { fetch: counting, now: () => clock })
  assert.deepEqual(await Promise.all([client.token(), client.token()]), ["t1", "t1"])
  clock += 54 * 60_000
  assert.equal(await client.token(), "t1")
  clock += 2 * 60_000
  assert.equal(await client.token(), "t2", "refreshed five minutes before it expires")
})

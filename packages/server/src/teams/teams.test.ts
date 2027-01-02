import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto"
import { test } from "node:test"
import Fastify from "fastify"
import { RunSchema } from "@moyai/shared"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewayLogin } from "../gateway/login.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { AgentChatRegistry } from "../agentchat/registry.js"
import { registerAgentChatRoutes } from "../routes/agentchat.js"
import { registerTeamsRoutes } from "../routes/teams.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { workspaceReply } from "../workspace/reply.js"
import { SecretBox, WorkspaceAccessRevoked, type WorkspaceSessions } from "../workspace/messages.js"
import { SlackCredentials } from "../credentials/slack.js"
import { deliverOnce, DeliveryError, type AgentChatDeliveryPolicy } from "../agentchat/delivery.js"
import {
  connectorConversation, parseActivity, renderTeamsCard, teamsActivity, teamsText, trustedServiceUrl, type TeamsActivity,
} from "./activity.js"
import { TeamsTokenClient, TeamsTokenVerifier } from "./auth.js"
import { TeamsApiError, TeamsChat } from "./index.js"

const appId = "00000000-0000-0000-0000-0000000000a1"
const tenant = "11111111-1111-1111-1111-111111111111"
const serviceUrl = "https://smba.trafficmanager.net/amer/"
const senderAad = "22222222-2222-2222-2222-222222222222"
const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
  TEAMS_APP_ID: appId, TEAMS_APP_PASSWORD: "teams-app-password", TEAMS_TENANT_ID: tenant,
})
// Route tests authenticate with a bearer session, which directory-backed auth modes do not read.
const routeConfig = { ...config, authMode: "dev" as const }
const user = { id: "litellm-member", subject: "litellm-person", teamId: "team" }

// A local stand-in for Microsoft's signing keys and endpoints.
function botFramework() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const kid = "test-key"
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, endorsements: ["msteams"] }
  const sent: { method: string; url: string; body: Record<string, unknown> }[] = []
  let tokenRequests = 0
  const roster = { member: true, lookups: [] as string[] }
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith("openidconfiguration")) return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" })
    if (url.endsWith("/keys")) return Response.json({ keys: [jwk] })
    if (url.startsWith("https://login.microsoftonline.com/")) {
      tokenRequests++
      return Response.json({ access_token: `bot-token-${tokenRequests}`, expires_in: 3600 })
    }
    if (url.includes("/members/")) {
      roster.lookups.push(url)
      return roster.member ? Response.json({ aadObjectId: senderAad }) : new Response("", { status: 404 })
    }
    if (url.startsWith("https://smba.trafficmanager.net/")) {
      assert.match(String((init?.headers as Record<string, string>).authorization), /^Bearer bot-token-/)
      sent.push({ method: init?.method ?? "GET", url, body: JSON.parse(String(init?.body)) })
      return Response.json({ id: `activity-${sent.length}` })
    }
    return new Response("not found", { status: 404 })
  }
  const token = (claims: Record<string, unknown> = {}, key: KeyObject = privateKey, headerKid = kid) => {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: headerKid, typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({
      iss: "https://api.botframework.com", aud: appId, exp: now + 600, nbf: now - 10, serviceurl: serviceUrl, ...claims,
    })).toString("base64url")
    const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url")
    return `Bearer ${header}.${payload}.${signature}`
  }
  return { fetcher, token, sent, roster, tokenRequests: () => tokenRequests }
}

function activity(text: string, options: Partial<TeamsActivity> & { channel?: boolean; mention?: boolean } = {}): TeamsActivity {
  const { channel, mention, ...rest } = options
  const id = rest.id ?? `${Date.now()}${Math.floor(Math.random() * 1000)}`
  return {
    type: "message", id, timestamp: new Date().toISOString(), serviceUrl, channelId: "msteams",
    text: mention ? `<at>Moyai</at> ${text}` : text,
    from: { id: "29:sender", name: "Dana", aadObjectId: senderAad },
    recipient: { id: `28:${appId}`, name: "Moyai" },
    conversation: channel
      ? { id: `19:channel@thread.tacv2;messageid=${id}`, conversationType: "channel", tenantId: tenant }
      : { id: "a:personal-chat", conversationType: "personal", tenantId: tenant },
    entities: mention ? [{ type: "mention", text: "<at>Moyai</at>", mentioned: { id: `28:${appId}` } }] : [],
    ...rest,
  }
}

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(check(), `timed out waiting for ${label}`)
}

test("Teams tokens: accepts Microsoft-signed tokens for this bot and rejects the rest", async () => {
  const bf = botFramework()
  const verifier = new TeamsTokenVerifier(appId, { fetch: bf.fetcher })
  const ok = { serviceUrl, channelId: "msteams" }
  assert.equal(await verifier.verify(bf.token(), ok), true)
  assert.equal(await verifier.verify(undefined, ok), false)
  assert.equal(await verifier.verify(bf.token({ aud: "another-bot" }), ok), false)
  assert.equal(await verifier.verify(bf.token({ iss: "https://evil.example" }), ok), false)
  assert.equal(await verifier.verify(bf.token({ exp: Math.floor(Date.now() / 1000) - 3600 }), ok), false)
  assert.equal(await verifier.verify(bf.token(), { serviceUrl: "https://attacker.example/", channelId: "msteams" }), false)
  assert.equal(await verifier.verify(bf.token(), { serviceUrl, channelId: "webchat" }), false, "key is not endorsed for this channel")
  assert.equal(await verifier.verify(bf.token(), { serviceUrl }), false, "an endorsed key needs the activity's channel")
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  assert.equal(await verifier.verify(bf.token({}, other), ok), false, "signature from another key")
  assert.equal(await verifier.verify(bf.token({}, undefined, "unknown-kid"), ok), false)
})

test("Teams tokens: a failed key refresh keeps the cached keys and backs off", async () => {
  const bf = botFramework()
  let clock = Date.now()
  let metadataDown = false
  let metadataFetches = 0
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).endsWith("openidconfiguration")) {
      metadataFetches++
      if (metadataDown) return new Response("", { status: 503 })
    }
    return bf.fetcher(input, init)
  }
  // The token's own expiry uses real time; only the verifier's clock moves.
  const verifier = new TeamsTokenVerifier(appId, { fetch: fetcher, now: () => clock })
  const ok = { serviceUrl, channelId: "msteams" }
  assert.equal(await verifier.verify(bf.token(), ok), true)
  assert.equal(metadataFetches, 1)
  metadataDown = true
  clock += 25 * 60 * 60_000
  const token = bf.token({ exp: Math.floor(clock / 1000) + 600, nbf: Math.floor(clock / 1000) - 10 })
  assert.equal(await verifier.verify(token, ok), true, "stale cached key still verifies")
  assert.equal(await verifier.verify(token, ok), true)
  assert.equal(metadataFetches, 2, "no second fetch inside the back-off window")
  clock += 6 * 60_000
  assert.equal(await verifier.verify(bf.token({ exp: Math.floor(clock / 1000) + 600, nbf: Math.floor(clock / 1000) - 10 }), ok), true)
  assert.equal(metadataFetches, 3)
})

test("Teams tokens: requests that arrive while keys load wait for them", async () => {
  const bf = botFramework()
  let metadataFetches = 0
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).endsWith("openidconfiguration")) {
      metadataFetches++
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return bf.fetcher(input, init)
  }
  const verifier = new TeamsTokenVerifier(appId, { fetch: fetcher })
  const ok = { serviceUrl, channelId: "msteams" }
  // After a restart, several webhooks can arrive before the first key load finishes.
  const results = await Promise.all([1, 2, 3].map(() => verifier.verify(bf.token(), ok)))
  assert.deepEqual(results, [true, true, true])
  assert.equal(metadataFetches, 1)
})

test("Teams tokens: the outbound app token is cached", async () => {
  const bf = botFramework()
  const client = new TeamsTokenClient({ appId, appPassword: "secret", tenantId: tenant }, { fetch: bf.fetcher })
  assert.equal(await client.token(), "bot-token-1")
  assert.equal(await client.token(), "bot-token-1")
  assert.equal(bf.tokenRequests(), 1)
})

test("Teams activities: parse mentions, reply chains and DMs into neutral messages", () => {
  const post = activity("deploy the fix", { channel: true, mention: true, id: "1700000000000" })
  const [event] = parseActivity(post, appId)
  assert.equal(event.type, "message")
  if (event.type !== "message") return
  assert.equal(event.message.text, "deploy the fix")
  assert.equal(event.message.intent, "mention")
  assert.deepEqual(event.message.ref, {
    surface: "teams", installation: appId, conversation: "19:channel@thread.tacv2", direct: false, thread: "1700000000000",
  })
  assert.equal(connectorConversation(event.message.ref), "19:channel@thread.tacv2;messageid=1700000000000")
  assert.equal(event.message.sender.id, senderAad)
  // The same activity ID in another conversation is a different message.
  const elsewhere = parseActivity(activity("deploy the fix", {
    id: "1700000000000", mention: true, conversation: { id: "19:other@thread.tacv2", conversationType: "channel", tenantId: tenant },
  }), appId)[0]
  assert.equal(event.message.id, "19:channel@thread.tacv2;messageid=1700000000000:1700000000000")
  // A reply with the same activity ID in another thread of the channel is a different message.
  const otherThread = parseActivity({ ...post, conversation: { ...post.conversation!, id: "19:channel@thread.tacv2;messageid=1600000000000" } }, appId)[0]
  assert.ok(otherThread.type === "message" && otherThread.message.id !== event.message.id)
  assert.ok(elsewhere.type === "message" && elsewhere.message.id !== event.message.id)

  const [dm] = parseActivity(activity("hello"), appId)
  assert.ok(dm.type === "message" && dm.message.intent === "dm" && dm.message.ref.direct && !dm.message.ref.thread)

  const own = activity("echo", { from: { id: `28:${appId}`, aadObjectId: senderAad } })
  assert.deepEqual(parseActivity(own, appId), [{ type: "ignored", reason: "own_message" }])
  assert.equal(parseActivity({ ...activity("x"), type: "conversationUpdate", membersAdded: [{ id: `28:${appId}` }] }, appId)[0].type, "install")
  assert.equal(teamsText({ text: "<p>Hi&nbsp;<b>there</b> &amp; you</p>" }, undefined), "Hi there & you")
  // Plain text reaches the agent as sent: comparisons, entities and code indentation are kept.
  assert.equal(teamsText({ text: "compare a < b && c > d" }, undefined), "compare a < b && c > d")
  assert.equal(teamsText({ text: "def f():\n    return 1  # &amp;" }, undefined), "def f():\n    return 1  # &amp;")
  const mentioned = { text: "<at>Moyai</at> ask <at>Dana</at>:\n  x <  y", entities: [{ type: "mention", text: "<at>Moyai</at>", mentioned: { id: "bot" } }] }
  assert.equal(teamsText(mentioned, "bot"), "ask Dana:\n  x <  y")
  assert.equal(teamsText({ text: "<pre>if x:\n    y()</pre>", textFormat: "xml" }, undefined), "if x:\n    y()")
  // A plain or markdown message that mentions a tag keeps it.
  assert.equal(teamsText({ text: "wrap it in <code>x</code> &amp; done", textFormat: "plain" }, undefined), "wrap it in <code>x</code> &amp; done")
  assert.equal(teamsText({ text: "use <b>bold</b>", textFormat: "markdown" }, undefined), "use <b>bold</b>")
})

test("Teams cards and replies render as Adaptive Cards and markdown", () => {
  const signIn = renderTeamsCard({ kind: "signIn", nonce: "n", url: "https://moyai.example.test/x", text: "Sign in", label: "Sign in to Moyai" })
  assert.equal(signIn.contentType, "application/vnd.microsoft.card.adaptive")
  assert.deepEqual((signIn.content.actions as unknown[])[0], { type: "Action.OpenUrl", title: "Sign in to Moyai", url: "https://moyai.example.test/x" })
  assert.deepEqual(teamsActivity({ text: "**done**" }), { type: "message", text: "**done**", textFormat: "markdown" })
  const withCard = teamsActivity({ text: "fallback", card: { kind: "notice", text: "hi" }, blocks: [{ type: "section" }] })
  assert.equal(withCard.summary, "fallback")
  assert.equal(withCard.attachments?.length, 1)
})

test("Teams connector only sends the bot token to Microsoft hosts", () => {
  assert.equal(trustedServiceUrl("https://smba.trafficmanager.net/amer/"), "https://smba.trafficmanager.net/amer")
  assert.equal(trustedServiceUrl("https://evil.example/amer/"), undefined)
  assert.equal(trustedServiceUrl("http://smba.trafficmanager.net/amer/"), undefined)
  assert.equal(trustedServiceUrl("https://user:pw@smba.trafficmanager.net/"), undefined)
})

test("Teams delivery policy: 4xx releases the key, timeouts and 5xx hold it", async () => {
  const store = new MemoryStore()
  const box = new SecretBox("teams delivery")
  const teams = new TeamsChat(config.teams!, store, config, {} as WorkspaceSessions)
  const teamsDeliveryPolicy: AgentChatDeliveryPolicy = {
    name: teams.displayName, rejected: error => teams.isRejected(error), rejection: error => teams.rejectionMessage(error),
  }
  assert.equal(teams.isRejected(new TeamsApiError(429, "send")), true)
  assert.equal(teams.isRejected(new TeamsApiError(408, "send")), false)
  await assert.rejects(deliverOnce(teamsDeliveryPolicy, store, box, "a", {}, async () => { throw new TeamsApiError(403, "send") }),
    (error: unknown) => error instanceof DeliveryError && /rejected the message/.test(error.message))
  assert.deepEqual(await deliverOnce(teamsDeliveryPolicy, store, box, "a", {}, async () => ({ ok: true })), { ok: true })
  await assert.rejects(deliverOnce(teamsDeliveryPolicy, store, box, "b", {}, async () => { throw new TeamsApiError(502, "send") }),
    (error: unknown) => error instanceof DeliveryError && error.statusCode === 409 && /Check Microsoft Teams/.test(error.message))
})

test("Teams: a failed bot-token fetch leaves the reply safe to retry", async () => {
  const bf = botFramework()
  let signInDown = true
  const fetcher: typeof fetch = async (input, init) =>
    signInDown && String(input).startsWith("https://login.microsoftonline.com/") ? new Response("", { status: 503 }) : bf.fetcher(input, init)
  const store = new MemoryStore()
  const teams = new TeamsChat(config.teams!, store, config, {} as WorkspaceSessions, {}, fetcher)
  const ref = { surface: "teams" as const, installation: appId, conversation: "a:personal-chat", direct: true }
  const internals = teams as unknown as {
    retryDelaysMs: number[]
    rememberConversation(ref: unknown, data: object): Promise<void>
    deliverReply(key: string, ref: unknown, text: string): Promise<unknown>
  }
  internals.retryDelaysMs = []
  await internals.rememberConversation(ref, { serviceUrl })
  await assert.rejects(internals.deliverReply("k", ref, "hello"), /Microsoft sign-in returned 503/)
  signInDown = false
  await internals.deliverReply("k", ref, "hello")
  assert.equal(bf.sent.length, 1)
  await teams.close()
})

test("Teams: a throttled reply waits for Retry-After before trying again", async () => {
  const bf = botFramework()
  const attempts: number[] = []
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).includes("/v3/conversations/") && init?.method === "POST") {
      attempts.push(Date.now())
      if (attempts.length === 1) return new Response("", { status: 429, headers: { "retry-after": "1" } })
    }
    return bf.fetcher(input, init)
  }
  const teams = new TeamsChat(config.teams!, new MemoryStore(), config, {} as WorkspaceSessions, {}, fetcher)
  const ref = { surface: "teams" as const, installation: appId, conversation: "a:personal-chat", direct: true }
  const internals = teams as unknown as {
    retryDelaysMs: number[]
    rememberConversation(ref: unknown, data: object): Promise<void>
    deliverReply(key: string, ref: unknown, text: string): Promise<unknown>
  }
  internals.retryDelaysMs = [0]
  await internals.rememberConversation(ref, { serviceUrl })
  await internals.deliverReply("k", ref, "hello")
  assert.equal(attempts.length, 2)
  assert.ok(attempts[1] - attempts[0] >= 950, `retried after ${attempts[1] - attempts[0]}ms`)
  assert.equal(bf.sent.length, 1)
  await teams.close()
})

test("Teams turns run without Slack tools, but still stop when their own access check fails", async () => {
  const run = { initiatorSource: "teams", operationKey: "op" } as never
  const session = {} as never
  const actor = { userId: "u", teamId: null, interactive: false }
  const teamsSource = { kind: "teams", senderId: senderAad, channel: "a:1", linkId: "l" }
  // Whatever the tools callback returns, a Teams turn gets no Slack token.
  const granted = new SlackCredentials(async () => ({ slackToken: "slack-token", instructions: "use Slack" }))
  assert.equal(await granted.forTurn(session, run, actor, teamsSource), undefined)
  // The callback runs the Teams link check; an unlinked owner's turn is revoked.
  const revoked = new SlackCredentials(async () => { throw new WorkspaceAccessRevoked() })
  await assert.rejects(revoked.forTurn(session, run, actor, teamsSource), WorkspaceAccessRevoked)
  // Slack-sourced turns keep their revocation check.
  await assert.rejects(Promise.resolve(revoked.forTurn(session, { initiatorSource: "slack", operationKey: "op" } as never, actor,
    { kind: "slack", senderId: "U1", channel: "D1", linkId: "l" })), WorkspaceAccessRevoked)
})

test("Teams reply instructions use Teams rules, not Slack's", () => {
  const reply = workspaceReply({ kind: "teams", senderId: senderAad, delivery: "thread", botUserId: "Moyai", channel: "19:c", ts: "1.0" })
  assert.match(reply!.instructions, /Microsoft Teams/)
  assert.doesNotMatch(reply!.instructions, /Slack thread commands|!model/)
})

/** `null` runs without TEAMS_* values. */
function harness(teamsConfig: typeof config.teams | null = config.teams) {
  const store = new MemoryStore()
  const login = new GatewayLogin(config, store)
  const orchestrator = new SessionOrchestrator(
    config, store, createSandboxProvider(config), createCheckpointStorage(config), new LiteLLMGateway(config, login),
  )
  const prompts: string[] = []
  const starts: Parameters<WorkspaceSessions["startTurn"]>[0][] = []
  const sessions: WorkspaceSessions = {
    createSession: orchestrator.createSession.bind(orchestrator),
    watchEvents: orchestrator.watchEvents.bind(orchestrator),
    async startTurn(params) {
      prompts.push(params.prompt)
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1,
        startedAt: new Date().toISOString(),
      })
      await store.createRun(run)
      await params.onQueued?.(store, run.id, 0)
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: `answer to ${params.prompt.split("\n").at(-1)}` })
      return { run, deduplicated: false }
    },
  }
  const bf = botFramework()
  const teams = new TeamsChat(teamsConfig ?? undefined, store, config, sessions, { login }, bf.fetcher)
  const app = Fastify()
  const surfaces = new AgentChatRegistry()
  surfaces.register(teams)
  registerAgentChatRoutes(app, routeConfig, surfaces)
  registerTeamsRoutes(app, routeConfig, teams)
  const post = (body: TeamsActivity, authorization = bf.token()) =>
    app.inject({ method: "POST", url: "/hooks/teams/messages", headers: { authorization }, payload: body })
  // The linked Moyai user is signed in to the gateway.
  const signIn = () => store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
    user, revision: "first", expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  return { app, teams, bf, post, prompts, starts, store, signIn, login }
}

test("Teams end to end: link from a DM, start a session, reply in the same chat", async () => {
  const { app, teams, bf, post, prompts, starts, store, signIn } = harness()
  try {
    await signIn()
    assert.equal((await post(activity("link"), "Bearer nope.nope.nope")).statusCode, 401)
    assert.equal(bf.sent.length, 0)

    assert.equal((await post(activity("link"))).statusCode, 200)
    await until(() => bf.sent.length === 1, "link code")
    assert.equal(bf.sent[0].url, `${serviceUrl}v3/conversations/a%3Apersonal-chat/activities`)
    const code = /`([^`]+)`/.exec(String(bf.sent[0].body.text))?.[1]
    assert.ok(code?.startsWith(`${senderAad}.`), "the bot DMs a private link code")

    const auth = `Bearer ${signSessionToken({ ...user, name: "Member", email: "member@example.test", role: "member" }, config.sessionSecret)}`
    assert.equal((await app.inject({ method: "POST", url: "/api/integrations/teams/link", headers: { authorization: auth }, payload: { code: "bad", allowTools: false } })).statusCode, 400)
    const linked = await app.inject({ method: "POST", url: "/api/integrations/teams/link", headers: { authorization: auth }, payload: { code, allowTools: false } })
    assert.equal(linked.statusCode, 200, linked.body)
    assert.equal((await app.inject({ method: "GET", url: "/api/integrations/teams", headers: { authorization: auth } })).json().linked, true)

    assert.equal((await post(activity("fix the flaky test"))).statusCode, 200)
    await until(() => bf.sent.some(sent => sent.body.text === "answer to fix the flaky test"), "turn reply")
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0], "fix the flaky test")

    // A queued turn keeps the owner's credentials only while the owner stays linked.
    const session = (await store.getSession(starts[0].sessionId))!
    const source = starts[0].message?.source
    await teams.turnAccess(session, source)
    assert.equal((await post(activity("unlink", { id: "unlink-1" }))).statusCode, 200)
    await until(() => bf.sent.some(sent => /unlinked/.test(String(sent.body.text))), "unlink reply")
    await assert.rejects(teams.turnAccess(session, source), WorkspaceAccessRevoked)

    // A different tenant is ignored even with a valid token.
    const foreign = activity("hi", { conversation: { id: "a:other", conversationType: "personal", tenantId: "other-tenant" } })
    const before = bf.sent.length
    assert.equal((await post(foreign)).statusCode, 200)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(bf.sent.length, before)
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams: a web message and its answers are posted in the chat where the session started", async () => {
  const { app, teams, bf, post, starts, store, signIn } = harness()
  try {
    await signIn()
    await post(activity("link"))
    await until(() => bf.sent.length === 1, "link code")
    const code = /`([^`]+)`/.exec(String(bf.sent[0].body.text))![1]
    await teams.messages.link((await teams.currentInstallation())!, code, user, false, false)
    await post(activity("fix the flaky test", { channel: true, mention: true, id: "1700" }))
    await until(() => bf.sent.some(sent => sent.body.text === "answer to fix the flaky test"), "turn reply")
    const session = (await store.getSession(starts[0].sessionId))!
    // The harness starts turns without recording their message, so add it as the engine does.
    await store.appendEvent(session.id, null, "user_message", { text: "fix the flaky test", source: starts[0].message!.source })
    assert.equal(await teams.webMessage({ ...session, userId: "other" }), undefined)
    assert.equal(await teams.webMessage({ ...session, id: "other" }), undefined)

    const ask = async (text: string) => {
      const run = RunSchema.parse({
        id: randomUUID(), sessionId: session.id, operationKey: text, status: "completed", prompt: text,
        modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      await store.createRun(run)
      const event = await store.appendEvent(session.id, run.id, "user_message", { text, userId: user.id })
      const shared = await teams.webMessage(session)
      await shared?.onQueued(store, run.id, event.seq)
      await store.appendEvent(session.id, run.id, "assistant_message", { text: `answer to ${text}` })
      shared?.publish(run.id)
      return shared
    }
    const before = bf.sent.length
    assert.ok(await ask("go on"))
    const messages = () => bf.sent.slice(before).filter(sent => sent.body.type === "message")
    await until(() => messages().length === 2, "web message and answer")
    assert.deepEqual(messages().map(sent => sent.body.text), ["Sent from Moyai:\n\ngo on", "answer to go on"])
    const thread = `${serviceUrl}v3/conversations/${encodeURIComponent("19:channel@thread.tacv2;messageid=1700")}/activities`
    assert.deepEqual([...new Set(messages().map(sent => sent.url))], [thread])

    assert.deepEqual([...new Set(bf.roster.lookups)],
      [`${serviceUrl}v3/conversations/${encodeURIComponent("19:channel@thread.tacv2")}/members/${senderAad}`])

    // The composer's hint follows the current link and membership, for the owner only.
    const shared = async (as = user) => (await app.inject({
      method: "GET", url: `/api/integrations/teams/sessions/${session.id}`,
      headers: { authorization: `Bearer ${signSessionToken({ ...as, name: "Member", email: "member@example.test", role: "member" }, config.sessionSecret)}` },
    })).json().shared
    assert.equal(await shared(), true)
    assert.equal(await shared({ ...user, id: "other" }), false)

    // Once the owner leaves the channel, neither the message nor the answer reaches it.
    bf.roster.member = false
    assert.equal(await shared(), false)
    const posted = messages().length
    const checks = bf.roster.lookups.length
    await ask("after leaving")
    await until(() => bf.roster.lookups.length === checks + 2, "membership checks")
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(messages().length, posted)
    bf.roster.member = true

    // The same holds once the conversation belongs to another session.
    const binding = `teams:conversation:${appId}:${senderAad}:${user.id}:19:channel@thread.tacv2:1700`
    const box = new SecretBox(config.sessionSecret)
    const late = await teams.webMessage(session)
    const saved = await store.getGatewayGrant(binding)
    assert.ok(saved)
    await store.updateGatewayGrant(binding, async () => box.seal(binding, { id: "another" }))
    const [run] = (await store.listRuns(session.id)).slice(-1)
    await late!.onQueued(store, run.id, (await store.appendEvent(session.id, run.id, "user_message", { text: "moved" })).seq)
    late!.publish(run.id)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(messages().length, posted)
    await store.updateGatewayGrant(binding, async () => saved)

    await post(activity("unlink", { id: "unlink-1" }))
    await until(() => bf.sent.some(sent => /unlinked/.test(String(sent.body.text))), "unlink reply")
    assert.equal(await shared(), false)
    assert.equal(await ask("after unlink"), undefined)
  } finally {
    await app.close()
    await teams.close()
  }
})

test("Teams end to end: a signed-out user gets a sign-in card that the web page confirms", async () => {
  const { app, teams, bf, post, prompts, store, signIn, login } = harness()
  try {
    await signIn()
    await post(activity("link"))
    await until(() => bf.sent.length === 1, "link code")
    const code = /`([^`]+)`/.exec(String(bf.sent[0].body.text))![1]
    const auth = `Bearer ${signSessionToken({ ...user, name: "Member", email: "member@example.test", role: "member" }, config.sessionSecret)}`
    const linked = await app.inject({ method: "POST", url: "/api/integrations/teams/link", headers: { authorization: auth }, payload: { code, allowTools: false } })
    assert.equal(linked.statusCode, 200, linked.body)

    // The gateway sign-in lapses: the next DM gets an Adaptive Card button back to Moyai.
    await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
      user, revision: "first", expires: 0, awaitingSignIn: true,
    }))
    await post(activity("deploy it"))
    await until(() => bf.sent.length === 2, "sign-in card")
    const card = (bf.sent[1].body.attachments as { content: { actions: { type: string; url: string }[] } }[])[0].content
    const action = card.actions.find(item => item.type === "Action.OpenUrl")!
    const url = new URL(action.url)
    assert.equal(url.origin, config.publicUrl)
    const token = new URLSearchParams(url.hash.slice(1)).get("teams_sign_in")
    assert.ok(token, "the button opens the web sign-in page for Teams")
    assert.equal(prompts.length, 0)

    const confirm = (value: string) =>
      app.inject({ method: "POST", url: "/api/integrations/teams/sign-in", headers: { authorization: auth }, payload: { token: value } })
    const invalid = await confirm("invalid")
    assert.equal(invalid.statusCode, 400)
    assert.match(invalid.json().error, /This Microsoft Teams link is invalid or expired/)
    await signIn()
    assert.equal((await confirm(token)).statusCode, 200)
    await post(activity("deploy it again"))
    await until(() => prompts.length === 1, "turn after signing back in")
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams end to end: a channel mention from an unlinked person gets the link instruction in its reply chain", async () => {
  const { app, teams, bf, post } = harness()
  try {
    assert.equal((await post(activity("help", { channel: true, mention: true, id: "1700000000001" }))).statusCode, 200)
    await until(() => bf.sent.length === 1, "link instruction")
    assert.match(String(bf.sent[0].body.text), /Send me `link` in a direct message/)
    assert.equal(bf.sent[0].url, `${serviceUrl}v3/conversations/${encodeURIComponent("19:channel@thread.tacv2;messageid=1700000000001")}/activities`)
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams routes do not exist without a bot registration", async () => {
  const app = Fastify()
  registerAgentChatRoutes(app, config, new AgentChatRegistry())
  try {
    assert.equal((await app.inject({ method: "POST", url: "/hooks/teams/messages", payload: {} })).statusCode, 404)
  } finally {
    await app.close()
  }
})

test("Teams set up in Settings: no bot until an admin saves one, then link and reply work without TEAMS_* values", async () => {
  const { app, teams, bf, post, prompts, signIn } = harness(null)
  const session = (role: "admin" | "member") =>
    `Bearer ${signSessionToken({ ...user, name: "Member", email: "member@example.test", role }, config.sessionSecret)}`
  const admin = session("admin")
  const member = session("member")
  const settings = (method: "GET" | "PUT" | "DELETE", payload?: object, authorization = admin) =>
    app.inject({ method, url: "/api/admin/integrations/teams", headers: { authorization }, ...(payload && { payload }) })
  const integration = async () =>
    (await app.inject({ method: "GET", url: "/api/integrations/teams", headers: { authorization: member } })).json()
  try {
    await signIn()
    // Nothing configured: the webhook rejects and the user card stays hidden.
    assert.deepEqual(await integration(), { available: false, linked: false })
    assert.equal((await post(activity("link"))).statusCode, 401)
    assert.equal((await app.inject({ method: "POST", url: "/api/integrations/teams/link", headers: { authorization: member },
      payload: { code: `${senderAad}.${"0".repeat(32)}`, allowTools: false } })).statusCode, 409)
    assert.equal((await settings("GET", undefined, member)).statusCode, 403)
    const empty = (await settings("GET")).json()
    assert.deepEqual(empty, { revision: null, deployment: false, endpoint: "https://moyai.example.test/hooks/teams/messages", oneClick: false })

    // Saving checks the credentials with Microsoft, then takes effect on the running app.
    const credentials = { clientId: appId, tenantId: tenant, clientSecret: "saved-secret" }
    assert.equal((await settings("PUT", { revision: null, ...credentials, clientId: "not-a-guid" })).statusCode, 400)
    const saved = await settings("PUT", { revision: null, ...credentials })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.doesNotMatch(saved.body, /saved-secret/)
    const status = (await settings("GET")).json()
    assert.equal(status.clientId, appId)
    assert.equal(status.tenantId, tenant)
    assert.ok(status.revision)
    assert.doesNotMatch(JSON.stringify(status), /saved-secret/)
    assert.equal((await settings("PUT", { revision: null, ...credentials })).statusCode, 409, "a stale revision is refused")
    assert.equal(status.openUrl, `https://teams.microsoft.com/l/chat/0/0?tenantId=${tenant}&users=28%3A${appId}`)
    assert.deepEqual(await integration(), { available: true, linked: false, openUrl: status.openUrl })

    assert.equal((await post(activity("link"))).statusCode, 200)
    await until(() => bf.sent.length === 1, "link code")
    const code = /`([^`]+)`/.exec(String(bf.sent[0].body.text))![1]
    const linked = await app.inject({ method: "POST", url: "/api/integrations/teams/link", headers: { authorization: member }, payload: { code, allowTools: false } })
    assert.equal(linked.statusCode, 200, linked.body)
    assert.deepEqual(await integration(), { available: true, linked: true, openUrl: status.openUrl })
    assert.equal((await post(activity("fix the flaky test"))).statusCode, 200)
    await until(() => bf.sent.some(sent => sent.body.text === "answer to fix the flaky test"), "turn reply")
    assert.deepEqual(prompts, ["fix the flaky test"])

    // Rotating the secret keeps the link.
    const rotated = await settings("PUT", { revision: status.revision, ...credentials, clientSecret: "rotated-secret" })
    assert.equal(rotated.statusCode, 200, rotated.body)
    assert.deepEqual(await integration(), { available: true, linked: true, openUrl: status.openUrl })

    // Disconnecting makes Teams unavailable again.
    assert.equal((await settings("DELETE", { revision: rotated.json().revision })).statusCode, 200)
    assert.deepEqual(await integration(), { available: false, linked: false })
    assert.equal((await post(activity("hello again"))).statusCode, 401)
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams set up in Settings: Microsoft must accept the credentials before they are saved", async () => {
  const store = new MemoryStore()
  const refused: typeof fetch = async () => new Response("", { status: 401 })
  const teams = new TeamsChat(undefined, store, config, {} as WorkspaceSessions, {}, refused)
  await assert.rejects(teams.save(null, { clientId: appId, tenantId: tenant, clientSecret: "wrong" }), /Microsoft could not verify this bot/)
  assert.equal((await teams.status()).revision, null)
  await teams.close()
})

test("the open link leaves the tenant to Teams when several are allowed", async () => {
  const openUrl = (allowedTenants: string[]) => new TeamsChat({ ...config.teams!, allowedTenants }, new MemoryStore(), config, {} as WorkspaceSessions).openUrl()
  assert.equal(await openUrl([tenant]), `https://teams.microsoft.com/l/chat/0/0?tenantId=${tenant}&users=28%3A${config.teams!.appId}`)
  assert.equal(await openUrl([tenant, "other-tenant"]), `https://teams.microsoft.com/l/chat/0/0?users=28%3A${config.teams!.appId}`)
  assert.equal(await new TeamsChat(undefined, new MemoryStore(), config, {} as WorkspaceSessions).openUrl(), undefined)
})

test("Teams set up in Settings: a different app or tenant needs fresh account links", async () => {
  const bf = botFramework()
  const teams = new TeamsChat(config.teams, new MemoryStore(), config, {} as WorkspaceSessions, {}, bf.fetcher)
  assert.equal(await teams.currentInstallation(), appId, "TEAMS_* values keep the app ID as the installation")
  const first = await teams.save(null, { clientId: appId, tenantId: tenant, clientSecret: "one" })
  const installation = await teams.currentInstallation()
  assert.notEqual(installation, appId)
  const rotated = await teams.save(first.revision, { clientId: appId, tenantId: tenant, clientSecret: "two" })
  assert.equal(await teams.currentInstallation(), installation)
  await teams.save(rotated.revision, { clientId: appId, tenantId: "33333333-3333-3333-3333-333333333333", clientSecret: "two" })
  assert.notEqual(await teams.currentInstallation(), installation)
  await teams.close()
})

test("Teams set up in Settings: a webhook verified for the old bot is not handled under its replacement", async () => {
  const bf = botFramework()
  const teams = new TeamsChat(undefined, new MemoryStore(), config, {} as WorkspaceSessions, {}, bf.fetcher)
  const saved = await teams.save(null, { clientId: appId, tenantId: tenant, clientSecret: "one" })
  const request = { headers: { authorization: bf.token() }, body: JSON.stringify(activity("hello")) }
  assert.equal(await teams.verifyRequest(request), true)
  assert.ok((await teams.parseRequest(request)).some(event => event.type !== "ignored"), "the same bot parses its own request")
  const replayed = { headers: { authorization: bf.token() }, body: JSON.stringify(activity("hello")) }
  assert.equal(await teams.verifyRequest(replayed), true)
  // An admin swaps the tenant while the request is between verification and parsing.
  await teams.save(saved.revision, { clientId: appId, tenantId: "33333333-3333-3333-3333-333333333333", clientSecret: "one" })
  assert.deepEqual(await teams.parseRequest(replayed), [{ type: "ignored", reason: "installation_changed" }])
  const unverified = { headers: {}, body: JSON.stringify(activity("hello")) }
  assert.deepEqual(await teams.parseRequest(unverified), [{ type: "ignored", reason: "installation_changed" }])
  await teams.close()
})

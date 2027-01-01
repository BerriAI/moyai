// Characterization tests for the shared chat loop, written before chat surfaces
// become plugins (#2114). They drive a small fake surface through the registry,
// the shared routes and the real session engine, and assert only what a person
// or the platform can observe: HTTP answers, what the surface is asked to post,
// and what the session layer is asked to run.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import Fastify from "fastify"
import { ATTACHMENT_PROMPT, RunSchema, type SessionEvent, type SessionEventKind } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerAgentChatRoutes } from "../routes/agentchat.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox, WorkspaceAccessRevoked, type WorkspaceSessions } from "../workspace/messages.js"
import { deliverOnce, type AgentChatDeliveryPolicy } from "./delivery.js"
import { defineChatSurface, type AgentChatDefinition } from "./definition.js"
import { AgentChatRegistry } from "./registry.js"
import { AgentChatSurface } from "./surface.js"
import { chatReplyStyle, chatSurfaces } from "./surfaces.js"
import {
  chatSurfaceIds, type AgentChatMessage, type AgentChatReceipt, type AgentChatReply, type ConversationRef, type InboundEvent,
  type RawRequest, type RawResponse,
} from "./types.js"

// Dev auth signs every web request in as this user.
const devUser = { id: "user-dev", teamId: "team-default" }
const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test/",
})

// A surface ID that is not built in, the way a plugin's would be.
const pagerDefinition = defineChatSurface({
  id: "pager" as AgentChatDefinition["id"],
  displayName: "Pager",
  capabilities: { ephemeral: false, threadStatus: "typing", editMessages: false },
  replyStyle: () => [],
})

/** What the fake platform sends: one message, or an install notice. */
interface PagerBody {
  id?: string
  from?: string
  text?: string
  /** A shared conversation; omitted for a direct chat with `from`. */
  room?: string
  thread?: string
  intent?: AgentChatMessage["intent"]
  install?: "dm" | "room" | "removed"
}

/** A complete webhook surface: it only translates, the base class runs the loop. */
class PagerSurface extends AgentChatSurface {
  installation: string | undefined = "pager-bot"
  readonly sent: { ref: ConversationRef; reply: AgentChatReply }[] = []
  readonly typingShown: ConversationRef[] = []
  /** The next sends fail as a definite platform refusal. */
  refuse = 0

  constructor(store: MemoryStore, sessions: WorkspaceSessions, definition: AgentChatDefinition = pagerDefinition) {
    super(definition, store, config, sessions)
    // Rejected sends surface at once, so tests never wait out the production back-off.
    this.retryDelaysMs = []
  }

  override async currentInstallation() { return this.installation }

  async verifyRequest(request: RawRequest) {
    return request.headers.authorization === "Bearer pager"
  }

  async parseRequest(request: RawRequest): Promise<InboundEvent[]> {
    const body = JSON.parse(request.body.toString()) as PagerBody
    const ref: ConversationRef = {
      surface: this.id, installation: this.installation!, conversation: body.room ?? `dm-${body.from}`, direct: !body.room,
      ...(body.thread && { thread: body.thread }),
    }
    if (body.install === "removed") return [{ type: "uninstall", ref }]
    if (body.install) return [{ type: "install", ref: { ...ref, direct: body.install === "dm" } }]
    if (!body.id || !body.from) return [{ type: "ignored", reason: "not_a_message" }]
    const intent = body.intent ?? (ref.direct ? "dm" : "mention")
    return [{ type: "message", message: {
      id: body.id, ref, sender: { id: body.from }, text: body.text ?? "", mentioned: intent === "mention", intent,
      files: [], receivedAt: 1_700_000_000_000,
    } }]
  }

  async sendReply(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    if (this.refuse > 0) {
      this.refuse--
      throw new Error("refused")
    }
    this.sent.push({ ref, reply })
    return { ref, messageId: `m${this.sent.length}` }
  }

  isRejected(error: unknown) {
    return error instanceof Error && error.message === "refused"
  }

  override async showTyping(ref: ConversationRef) {
    this.typingShown.push(ref)
  }

  texts() { return this.sent.map(item => item.reply.text) }
}

type StartTurn = Parameters<WorkspaceSessions["startTurn"]>[0]

/**
 * The session layer the loop talks to. Sessions are created by the real
 * orchestrator; turns are started here, and the test then plays the agent by
 * emitting events, which reach the loop through `watchEvents` as they would live.
 */
function fakeSessions(store: MemoryStore) {
  const orchestrator = new SessionOrchestrator(
    config, store, createSandboxProvider(config), createCheckpointStorage(config), new LiteLLMGateway(config),
  )
  const created: Parameters<WorkspaceSessions["createSession"]>[0][] = []
  const turns: (StartTurn & { runId: string })[] = []
  const watchers = new Set<{ sessionId: string; cursor: number; receive: (event: SessionEvent) => void }>()
  let pumping = Promise.resolve()
  /** Delivers committed events to every watcher, in order and once each. */
  const pump = () => pumping = pumping.then(async () => {
    for (const watcher of [...watchers]) {
      for (const event of await store.listEvents(watcher.sessionId, watcher.cursor)) {
        watcher.cursor = event.seq
        if (watchers.has(watcher)) watcher.receive(event)
      }
    }
  })
  const sessions: WorkspaceSessions = {
    async createSession(params) {
      created.push(params)
      return orchestrator.createSession(params)
    },
    watchEvents(sessionId, cursor, receive) {
      const watcher = { sessionId, cursor, receive }
      watchers.add(watcher)
      void pump()
      return () => { watchers.delete(watcher) }
    },
    async startTurn(params) {
      const run = RunSchema.parse({
        id: randomUUID(), sessionId: params.sessionId, operationKey: params.operationKey, prompt: params.prompt,
        status: "running", modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      await store.createRun(run)
      // Like the orchestrator, record the message with where it came from.
      const message = params.message && await store.appendEvent(params.sessionId, run.id, "user_message", { ...params.message })
      await params.onQueued?.(store, run.id, message?.seq ?? 0)
      turns.push({ ...params, runId: run.id })
      return { run, deduplicated: false }
    },
  }
  /** Plays the agent: appends an event to a running turn and publishes it. */
  const agent = async (turn: { sessionId: string; runId: string }, kind: SessionEventKind, payload: Record<string, unknown>) => {
    await store.appendEvent(turn.sessionId, turn.runId, kind, payload)
    await pump()
  }
  return { sessions, created, turns, agent }
}

async function until(check: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 500 && !await check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(await check(), `timed out waiting for ${label}`)
}

/** Long enough for a fire-and-forget handler to have posted, had it been going to. */
const settle = () => new Promise(resolve => setTimeout(resolve, 100))

function harness(t: TestContext, definition?: AgentChatDefinition) {
  const store = new MemoryStore()
  const { sessions, created, turns, agent } = fakeSessions(store)
  const pager = new PagerSurface(store, sessions, definition)
  const surfaces = new AgentChatRegistry()
  surfaces.register(pager)
  const app = Fastify()
  registerAgentChatRoutes(app, config, surfaces)
  t.after(async () => { await surfaces.close(); await app.close() })
  const hook = (payload: PagerBody, authorization = "Bearer pager") =>
    app.inject({ method: "POST", url: `/hooks/${pager.id}/messages`, headers: { authorization }, payload })
  const api = (method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/integrations/${pager.id}${path}`, ...(payload && { payload }) })
  /** Sends `link` from a direct chat and confirms the code in the web app, as a person would. */
  const link = async (from = "u1") => {
    const before = pager.sent.length
    assert.equal((await hook({ id: `link-${from}-${before}`, from, text: "link" })).statusCode, 200)
    await until(() => pager.sent.length > before, "the link code")
    const code = /`([^`]+)`/.exec(pager.sent.at(-1)!.reply.text)![1]
    const response = await api("POST", "/link", { code, allowTools: false })
    assert.equal(response.statusCode, 200, response.body)
    return code
  }
  return { store, pager, surfaces, app, hook, api, link, agent, created, turns }
}

const dm = (from: string): ConversationRef => ({ surface: pagerDefinition.id, installation: "pager-bot", conversation: `dm-${from}`, direct: true })

test("a surface with an ID that is not built in is served by the shared routes once registered", async t => {
  const { pager, app, hook, api } = harness(t)
  assert.equal(pager.receivesWebhooks, true)
  assert.equal(pager.id, "pager")
  assert.equal(pager.displayName, "Pager")

  // The platform authenticates itself; the surface decides.
  const refused = await hook({ id: "1", from: "u1", text: "link" }, "Bearer wrong")
  assert.equal(refused.statusCode, 401)
  assert.deepEqual(refused.json(), { error: "Unauthorized" })
  for (const payload of ["[1]", "not json"]) {
    const bad = await app.inject({
      method: "POST", url: "/hooks/pager/messages", headers: { authorization: "Bearer pager", "content-type": "application/json" }, payload,
    })
    assert.equal(bad.statusCode, 400)
    assert.deepEqual(bad.json(), { error: "Expected a JSON body." })
  }
  // Events the surface ignores are still acknowledged.
  const ignored = await hook({})
  assert.equal(ignored.statusCode, 200)
  assert.deepEqual(ignored.json(), {})
  await settle()
  assert.deepEqual(pager.sent, [])

  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: false })
  const badCode = await api("POST", "/link", { code: "no-dot", allowTools: false })
  assert.equal(badCode.statusCode, 400)
  assert.deepEqual(badCode.json(), { error: "Paste the private code from your Pager chat with Moyai." })
  // A well-formed code the bot never issued.
  const unknown = await api("POST", "/link", { code: `u1.${"0".repeat(32)}`, allowTools: false })
  assert.equal(unknown.statusCode, 400)
  assert.deepEqual(unknown.json(), { error: "Invalid or expired code. Send link to the bot in a new DM." })
  assert.equal((await api("POST", "/link", { code: `u1.${"0".repeat(32)}`, allowTools: false, extra: 1 })).statusCode, 400)
})

test("a surface's own acknowledgement and open link reach the platform and the web app", async t => {
  const { pager, hook, api } = harness(t)
  pager.ack = (events): RawResponse => ({ status: 202, body: { received: events.length } })
  pager.openUrl = async () => "https://pager.example.test/bot"
  const response = await hook({ id: "1", from: "u1", text: "" })
  assert.equal(response.statusCode, 202)
  assert.deepEqual(response.json(), { received: 1 })
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: false, openUrl: "https://pager.example.test/bot" })
})

test("while a surface has no bot connected, the web app sees it as unavailable and linking is refused", async t => {
  const { pager, api } = harness(t)
  pager.installation = undefined
  assert.deepEqual((await api("GET", "")).json(), { available: false, linked: false })
  const link = await api("POST", "/link", { code: `u1.${"0".repeat(32)}`, allowTools: false })
  assert.equal(link.statusCode, 409)
  assert.deepEqual(link.json(), { error: "Ask an admin to connect Pager first." })
  const signIn = await api("POST", "/sign-in", { token: "abc" })
  assert.equal(signIn.statusCode, 409)
  assert.deepEqual(signIn.json(), { error: "Ask an admin to connect Pager first." })
})

test("a surface that does not take webhooks gets no shared routes", async t => {
  class PushOnly extends AgentChatSurface {
    async sendReply(ref: ConversationRef): Promise<AgentChatReceipt> { return { ref } }
    isRejected() { return false }
  }
  const surface = new PushOnly(pagerDefinition, new MemoryStore(), config, {} as WorkspaceSessions)
  const surfaces = new AgentChatRegistry()
  surfaces.register(surface)
  const app = Fastify()
  registerAgentChatRoutes(app, config, surfaces)
  t.after(async () => { await surfaces.close(); await app.close() })
  assert.equal(surface.receivesWebhooks, false)
  assert.equal((await app.inject({ method: "POST", url: "/hooks/pager/messages", payload: {} })).statusCode, 404)
  assert.equal((await app.inject({ method: "GET", url: "/api/integrations/pager" })).statusCode, 404)
  assert.deepEqual(await surface.receive({ headers: {}, body: "{}" }), { status: 404, body: { error: "Pager does not take webhooks." } })
})

test("account linking: the bot DMs a one-time code, the web app confirms it, and unlink removes it", async t => {
  const { pager, hook, api, link, turns } = harness(t)
  // Someone who is not linked is told how to link, in the conversation they wrote in.
  await hook({ id: "m0", from: "u1", text: "fix the build" })
  await until(() => pager.sent.length === 1, "the link instruction")
  assert.deepEqual(pager.sent[0], { ref: dm("u1"), reply: { text: "Send me `link` in a direct message to connect your Moyai account." } })

  await hook({ id: "m1", from: "u1", text: " Link " })
  await until(() => pager.sent.length === 2, "the link code")
  assert.deepEqual(pager.sent[1].ref, dm("u1"))
  assert.match(pager.sent[1].reply.text,
    /^Open https:\/\/moyai\.example\.test → Settings → Connections → Your accounts → Pager\. Paste this private code within five minutes: `u1\.[0-9a-f]{32}`$/)
  // The platform retries a webhook it thinks was lost: no second code.
  await hook({ id: "m1", from: "u1", text: "link" })
  await settle()
  assert.equal(pager.sent.length, 2)

  const code = /`([^`]+)`/.exec(pager.sent[1].reply.text)![1]
  const linked = await api("POST", "/link", { code, allowTools: false })
  assert.equal(linked.statusCode, 200, linked.body)
  assert.deepEqual(linked.json(), { ok: true, allowOrganization: true })
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: true })
  // A code works once.
  assert.equal((await api("POST", "/link", { code, allowTools: false })).statusCode, 400)
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: true })

  // Today `unlink` gets the same confirmation from someone who never linked.
  await hook({ id: "m2", from: "u2", text: "unlink" })
  await until(() => pager.sent.length === 3, "the unlink reply for an unlinked sender")
  assert.deepEqual(pager.sent[2], { ref: dm("u2"), reply: { text: "Your Pager account is unlinked." } })
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: true })
  await hook({ id: "m3", from: "u1", text: "Unlink" })
  await until(() => pager.sent.length === 4, "the unlink reply")
  assert.deepEqual(pager.sent[3], { ref: dm("u1"), reply: { text: "Your Pager account is unlinked." } })
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: false })
  assert.equal(turns.length, 0)
  // Linking again works with a fresh code.
  assert.notEqual(await link("u1"), code)
  assert.deepEqual((await api("GET", "")).json(), { available: true, linked: true })
})

test("a linked person's first message starts one session and the turn's output is posted back to their chat", async t => {
  const { store, pager, hook, link, agent, created, turns } = harness(t)
  await link("u1")
  const before = pager.sent.length
  assert.equal((await hook({ id: "m1", from: "u1", text: "  fix the flaky test  " })).statusCode, 200)
  await until(() => turns.length === 1, "the first turn")

  // One session, owned by the linked Moyai user and named after the request.
  assert.equal(created.length, 1)
  assert.equal(created[0].userId, devUser.id)
  assert.equal(created[0].teamId, devUser.teamId)
  assert.equal(created[0].title, "Pager · fix the flaky test")
  const [turn] = turns
  const session = (await store.getSession(turn.sessionId))!
  assert.equal(session.userId, devUser.id)
  assert.equal(turn.prompt, "fix the flaky test")
  assert.equal(turn.userId, devUser.id)
  assert.equal(turn.operationKey, "m1", "the platform message ID dedupes the turn")
  assert.deepEqual(turn.initiator, { source: "pager", userId: devUser.id })
  assert.equal(turn.userAuthored, true)
  assert.equal(turn.interactive, false, "no personal tools without a gateway sign-in")
  // The turn records where it came from, so the agent and later web messages can address it.
  const { linkId, ...source } = turn.message!.source as Record<string, string>
  assert.deepEqual(source, { kind: "pager", channel: "dm-u1", ts: "1700000000.000000", senderId: "u1", botUserId: "Pager", delivery: "dm" })
  assert.equal(turn.message!.text, "fix the flaky test")
  assert.equal(linkId, await pager.messages.profileId("pager-bot", "u1"))

  // Typing shows while the turn runs.
  await until(() => pager.typingShown.length > 0, "the typing indicator")
  assert.deepEqual(pager.typingShown[0], dm("u1"))
  assert.equal(pager.sent.length, before, "nothing is posted until the agent speaks")

  // The agent's opening line is posted; progress between tools stays in Moyai.
  await agent(turn, "assistant_segment", { text: "On it." })
  await until(() => pager.sent.length === before + 1, "the opening line")
  await agent(turn, "tool_call", { name: "Bash", callId: "t1" })
  await agent(turn, "assistant_segment", { text: "Private progress." })
  await agent(turn, "assistant_segment", { text: "All green now." })
  await agent(turn, "assistant_message", { text: "All green now." })
  await until(() => pager.sent.length === before + 2, "the final answer")
  await settle()
  assert.deepEqual(pager.sent.slice(before), [
    { ref: dm("u1"), reply: { text: "On it." } },
    { ref: dm("u1"), reply: { text: "All green now." } },
  ])

  // A redelivered webhook for the same message starts nothing and posts nothing.
  assert.equal((await hook({ id: "m1", from: "u1", text: "fix the flaky test" })).statusCode, 200)
  await settle()
  assert.equal(turns.length, 1)
  assert.equal(created.length, 1)
  assert.equal(pager.sent.length, before + 2)

  // The turn keeps the owner's access only under the link it was queued with.
  await pager.turnAccess(session, turn.message!.source)
  await assert.rejects(pager.turnAccess(session, { ...turn.message!.source, linkId: "another-link" }), WorkspaceAccessRevoked)
  await assert.rejects(pager.turnAccess(session, undefined), WorkspaceAccessRevoked)
  await assert.rejects(pager.turnAccess({ ...session, userId: "someone-else" }, turn.message!.source), WorkspaceAccessRevoked)
})

test("a second message in the same conversation is queued on the same session; another conversation gets its own", async t => {
  const { pager, hook, link, agent, created, turns } = harness(t)
  await link("u1")
  const before = pager.sent.length
  await hook({ id: "m1", from: "u1", text: "first task" })
  await until(() => turns.length === 1, "the first turn")
  // The second message arrives while the first turn is still running.
  await hook({ id: "m2", from: "u1", text: "second task" })
  await until(() => turns.length === 2, "the second turn")
  assert.equal(created.length, 1, "no second session for the same conversation")
  assert.equal(turns[1].sessionId, turns[0].sessionId)
  assert.equal(turns[1].prompt, "second task")
  assert.equal(turns[1].operationKey, "m2")
  assert.notEqual(turns[1].runId, turns[0].runId)

  // Each turn's answer is posted, whichever finishes first.
  await agent(turns[1], "assistant_message", { text: "second done" })
  await until(() => pager.sent.length === before + 1, "the second answer")
  await agent(turns[0], "assistant_message", { text: "first done" })
  await until(() => pager.sent.length === before + 2, "the first answer")
  assert.deepEqual(pager.texts().slice(before), ["second done", "first done"])

  // A message with no text is answered without starting a turn.
  await hook({ id: "m3", from: "u1", text: "   " })
  await until(() => pager.sent.length === before + 3, "the empty-message reply")
  assert.equal(pager.sent.at(-1)!.reply.text, "Send a text prompt to start a task.")
  assert.equal(turns.length, 2)

  // The same person in a shared room is a different conversation, so a different session.
  await hook({ id: "m4", from: "u1", text: "room task", room: "room-1", thread: "t-9" })
  await until(() => turns.length === 3, "the room turn")
  assert.equal(created.length, 2)
  assert.notEqual(turns[2].sessionId, turns[0].sessionId)
})

test("when the session layer can steer, a follow-up goes into the running turn instead of starting another", async t => {
  const store = new MemoryStore()
  const { sessions, turns } = fakeSessions(store)
  const steered: { prompt: string; sessionId: string }[] = []
  type Steer = NonNullable<WorkspaceSessions["steerTurn"]>
  let outcome: Awaited<ReturnType<Steer>> = "injected"
  const steerTurn: Steer = async params => {
    steered.push({ prompt: params.prompt, sessionId: params.sessionId })
    return outcome
  }
  sessions.steerTurn = steerTurn
  const pager = new PagerSurface(store, sessions)
  const surfaces = new AgentChatRegistry()
  surfaces.register(pager)
  const app = Fastify()
  registerAgentChatRoutes(app, config, surfaces)
  t.after(async () => { await surfaces.close(); await app.close() })
  const hook = (payload: PagerBody) =>
    app.inject({ method: "POST", url: "/hooks/pager/messages", headers: { authorization: "Bearer pager" }, payload })

  await hook({ id: "l1", from: "u1", text: "link" })
  await until(() => pager.sent.length === 1, "the link code")
  const code = /`([^`]+)`/.exec(pager.sent[0].reply.text)![1]
  assert.equal((await app.inject({ method: "POST", url: "/api/integrations/pager/link", payload: { code, allowTools: false } })).statusCode, 200)

  // The opening message has nothing to steer into: it starts the session's first turn.
  await hook({ id: "m1", from: "u1", text: "first task" })
  await until(() => turns.length === 1, "the first turn")
  assert.equal(steered.length, 0)

  await hook({ id: "m2", from: "u1", text: "also check the logs" })
  await until(() => steered.length === 1, "the steered follow-up")
  assert.equal(steered[0].sessionId, turns[0].sessionId)
  assert.match(steered[0].prompt, /also check the logs$/)
  await settle()
  assert.equal(turns.length, 1)
  assert.equal(pager.sent.length, 1, "an injected direction gets no immediate reply")

  // Steering that cannot be confirmed is reported rather than resent.
  outcome = "uncertain"
  await hook({ id: "m3", from: "u1", text: "and the metrics" })
  await until(() => pager.sent.length === 2, "the unconfirmed-direction reply")
  assert.equal(pager.sent[1].reply.text, "I couldn’t confirm this direction. Check the session before sending it again.")
  assert.equal(turns.length, 1)

  // With nothing running to steer, the follow-up becomes the session's next turn.
  outcome = "promptRequired"
  await hook({ id: "m4", from: "u1", text: "next task" })
  await until(() => turns.length === 2, "the next turn")
  assert.equal(turns[1].sessionId, turns[0].sessionId)
  assert.equal(turns[1].prompt, "next task")
})

test("a shared conversation: mentions start a thread's session, replies go to that thread, untagged replies follow up", async t => {
  const { pager, hook, link, agent, created, turns } = harness(t)
  const thread: ConversationRef = { surface: pagerDefinition.id, installation: "pager-bot", conversation: "room-1", direct: false, thread: "t-1" }

  // An unlinked person who mentions the bot is told to link, in the thread.
  await hook({ id: "r0", from: "u1", text: "deploy it", room: "room-1", thread: "t-1" })
  await until(() => pager.sent.length === 1, "the link instruction")
  assert.deepEqual(pager.sent[0], { ref: thread, reply: { text: "Send me `link` in a direct message to connect your Moyai account." } })
  // `link` is not a command outside a direct chat: no code is posted where others can read it.
  await hook({ id: "r0b", from: "u1", text: "link", room: "room-1", thread: "t-1" })
  await until(() => pager.sent.length === 2, "the second link instruction")
  assert.equal(pager.sent[1].reply.text, "Send me `link` in a direct message to connect your Moyai account.")

  await link("u1")
  const before = pager.sent.length
  // An untagged reply in a thread with no session is not for the bot.
  await hook({ id: "r1", from: "u1", text: "anyone around?", room: "room-1", thread: "t-1", intent: "reply" })
  // Neither is an untagged reply with no text (for example, only an attachment).
  await hook({ id: "r2", from: "u1", text: "", room: "room-1", thread: "t-1", intent: "reply" })
  await settle()
  assert.equal(turns.length, 0)
  assert.equal(pager.sent.length, before)

  await hook({ id: "r3", from: "u1", text: "deploy it", room: "room-1", thread: "t-1" })
  await until(() => turns.length === 1, "the thread's first turn")
  const { linkId: _linkId, ...source } = turns[0].message!.source as Record<string, string>
  assert.deepEqual(source, {
    kind: "pager", channel: "room-1", ts: "1700000000.000000", senderId: "u1", botUserId: "Pager", delivery: "thread", threadTs: "t-1",
  })
  await until(() => pager.typingShown.length > 0, "the typing indicator")
  assert.deepEqual(pager.typingShown[0], thread)
  await agent(turns[0], "assistant_message", { text: "deployed" })
  await until(() => pager.sent.length === before + 1, "the answer")
  assert.deepEqual(pager.sent.at(-1), { ref: thread, reply: { text: "deployed" } })

  // Once the thread has a session, an untagged reply from its owner continues it and is marked as a reply.
  await hook({ id: "r4", from: "u1", text: "roll it back", room: "room-1", thread: "t-1", intent: "reply" })
  await until(() => turns.length === 2, "the follow-up turn")
  assert.equal(turns[1].sessionId, turns[0].sessionId)
  assert.equal(created.length, 1)
  assert.equal((turns[1].message!.source as Record<string, string>).intent, "reply")
  assert.equal(turns[1].message!.text, "roll it back")

  // Another thread in the same room is its own conversation.
  await hook({ id: "r5", from: "u1", text: "other topic", room: "room-1", thread: "t-2" })
  await until(() => turns.length === 3, "the other thread's turn")
  assert.equal(created.length, 2)
  assert.notEqual(turns[2].sessionId, turns[0].sessionId)
})

test("a turn that fails, is stopped, needs approval or cannot reply tells the chat so", async t => {
  const { store, pager, hook, link, agent, turns } = harness(t)
  await link("u1")
  const before = pager.sent.length
  const ask = async (id: string) => {
    await hook({ id, from: "u1", text: `task ${id}` })
    await until(() => turns.some(turn => turn.operationKey === id), `turn ${id}`)
    return turns.find(turn => turn.operationKey === id)!
  }
  const next = async (label: string) => {
    const count = pager.sent.length
    await until(() => pager.sent.length > count, label)
    return pager.sent.at(-1)!
  }

  let turn = await ask("a1")
  let posted = next("the failure notice")
  await agent(turn, "error", { message: "boom" })
  assert.deepEqual(await posted, { ref: dm("u1"), reply: { text: "Moyai hit an error on that request. Open the session in Moyai for details." } })

  turn = await ask("a2")
  posted = next("the stopped notice")
  await agent(turn, "status", { status: "interrupted" })
  assert.equal((await posted).reply.text, "That request was stopped.")

  // An approval is linked back to the session in Moyai; the turn keeps running.
  turn = await ask("a3")
  posted = next("the approval card")
  await agent(turn, "approval_request", { approvalId: "approval-1" })
  const url = `https://moyai.example.test/sessions/${turn.sessionId}`
  assert.deepEqual((await posted).reply, {
    text: "An action needs the session owner's approval in Moyai.",
    card: { kind: "link", url, text: "An action needs the session owner's approval in Moyai.", label: "Review in Moyai" },
  })
  posted = next("the answer after approval")
  await agent(turn, "assistant_message", { text: "approved and done" })
  assert.equal((await posted).reply.text, "approved and done")

  // The agent finished but its reply could not be produced for chat.
  turn = await ask("a4")
  posted = next("the reply-unavailable notice")
  await agent(turn, "status", { code: "reply_unavailable" })
  await agent(turn, "assistant_message", { text: "" })
  assert.equal((await posted).reply.text, "I finished, but couldn't send my reply here. Open the session in Moyai to read it.")

  // A long tool wait is reported while the chat has had no reply yet.
  turn = await ask("a5")
  posted = next("the long-wait status")
  await agent(turn, "tool_call", { name: "Bash", callId: "t1" })
  await agent(turn, "status", { code: "long_wait", message: "Still running the test suite." })
  assert.equal((await posted).reply.text, "Still running the test suite.")

  await settle()
  assert.deepEqual(pager.texts().slice(before), [
    "Moyai hit an error on that request. Open the session in Moyai for details.",
    "That request was stopped.",
    "An action needs the session owner's approval in Moyai.",
    "approved and done",
    "I finished, but couldn't send my reply here. Open the session in Moyai to read it.",
    "Still running the test suite.",
  ])
  assert.ok((await store.listRuns(turn.sessionId)).length >= 5, "every message ran on the one session")
})

test("a reply the platform refuses is not lost: the final answer still arrives, and the webhook is still acknowledged", async t => {
  const { pager, hook, link, agent, turns } = harness(t)
  await link("u1")
  const before = pager.sent.length
  await hook({ id: "m1", from: "u1", text: "task" })
  await until(() => turns.length === 1, "the turn")
  // The opening line is refused; the turn goes on.
  pager.refuse = 1
  await agent(turns[0], "assistant_segment", { text: "On it." })
  await until(() => pager.refuse === 0, "the refused send")
  await agent(turns[0], "assistant_segment", { text: "Done." })
  await agent(turns[0], "assistant_message", { text: "Done." })
  await until(() => pager.texts().includes("Done."), "the final answer")
  await settle()
  // The refused opening line is retried with the later output rather than dropped.
  assert.deepEqual(pager.texts().slice(before), ["On it.", "Done."])

  // A refused immediate reply does not fail the webhook: the platform already has its 200.
  pager.refuse = 1
  assert.equal((await hook({ id: "m2", from: "u9", text: "hello" })).statusCode, 200)
  await until(() => pager.refuse === 0, "the refused link instruction")
})

test("after unlink, a running turn's output stays in Moyai", async t => {
  const { pager, hook, link, agent, turns } = harness(t)
  await link("u1")
  await link("u2")
  await hook({ id: "m1", from: "u1", text: "task" })
  await hook({ id: "m2", from: "u2", text: "other task" })
  await until(() => turns.length === 2, "both turns")
  const mine = turns.find(turn => turn.operationKey === "m1")!
  const theirs = turns.find(turn => turn.operationKey === "m2")!
  await hook({ id: "m3", from: "u1", text: "unlink" })
  await until(() => pager.texts().includes("Your Pager account is unlinked."), "the unlink reply")
  const before = pager.sent.length
  await agent(mine, "assistant_segment", { text: "On it." })
  await agent(mine, "assistant_message", { text: "secret answer" })
  // Someone who is still linked keeps getting their output.
  await agent(theirs, "assistant_message", { text: "other answer" })
  await until(() => pager.sent.length > before, "the linked person's answer")
  await settle()
  assert.deepEqual(pager.sent.slice(before), [{ ref: dm("u2"), reply: { text: "other answer" } }])
})

test("a message the owner sends from the web app is shared in the direct chat where the session started, with its answer", async t => {
  const { store, pager, surfaces, app, hook, link, agent, turns } = harness(t)
  await link("u1")
  await hook({ id: "m1", from: "u1", text: "first task" })
  await until(() => turns.length === 1, "the chat turn")
  await agent(turns[0], "assistant_message", { text: "first done" })
  await until(() => pager.texts().includes("first done"), "the chat answer")
  const session = (await store.getSession(turns[0].sessionId))!
  const before = pager.sent.length

  /** What the web app does when the owner sends a message in the session. */
  const fromWeb = async (payload: Record<string, unknown>) => {
    const run = RunSchema.parse({
      id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), prompt: String(payload.text), status: "running",
      modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
    })
    await store.createRun(run)
    const event = await store.appendEvent(session.id, run.id, "user_message", payload)
    const share = await surfaces.webMessage(session)
    await share?.onQueued(store, run.id, event.seq)
    share?.publish(run.id)
    return { share, turn: { sessionId: session.id, runId: run.id } }
  }
  const shared = async (id: string) => (await app.inject({ method: "GET", url: `/api/integrations/pager/sessions/${id}` })).json()

  assert.deepEqual(await shared(session.id), { shared: true })
  const web = await fromWeb({ text: "  go on  ", userId: devUser.id })
  assert.ok(web.share)
  await until(() => pager.sent.length === before + 1, "the shared web message")
  await agent(web.turn, "assistant_message", { text: "went on" })
  await until(() => pager.sent.length === before + 2, "the web turn's answer")
  assert.deepEqual(pager.sent.slice(before), [
    { ref: dm("u1"), reply: { text: "Sent from Moyai:\n\ngo on" } },
    { ref: dm("u1"), reply: { text: "went on" } },
  ])

  // A message that is only an attachment stays in Moyai; its answer is still posted.
  const upload = await fromWeb({ text: ATTACHMENT_PROMPT, uploads: [{ name: "a.png" }], userId: devUser.id })
  await agent(upload.turn, "assistant_message", { text: "saw the file" })
  await until(() => pager.sent.length === before + 3, "the attachment turn's answer")
  assert.equal(pager.sent.at(-1)!.reply.text, "saw the file")

  // Only the owner's own session is ever shared.
  assert.equal(await surfaces.webMessage({ ...session, userId: "someone-else" }), undefined)
  assert.equal(await surfaces.webMessage({ ...session, id: "another-session" }), undefined)
  assert.deepEqual(await shared("another-session"), { shared: false })

  // A session that started in a shared room is not shared: this surface cannot tell who can read the room.
  await hook({ id: "m2", from: "u1", text: "room task", room: "room-1" })
  await until(() => turns.length === 2, "the room turn")
  assert.deepEqual(await shared(turns[1].sessionId), { shared: false })

  // After unlink nothing is shared.
  await hook({ id: "m3", from: "u1", text: "unlink" })
  await until(() => pager.texts().includes("Your Pager account is unlinked."), "the unlink reply")
  assert.deepEqual(await shared(session.id), { shared: false })
  assert.equal(await surfaces.webMessage(session), undefined)
})

test("being added to a direct chat gets one welcome; rooms and removals get none", async t => {
  const { pager, hook } = harness(t)
  assert.equal((await hook({ from: "u1", install: "dm" })).statusCode, 200)
  await until(() => pager.sent.length === 1, "the welcome")
  assert.deepEqual(pager.sent[0], {
    ref: dm("u1"),
    reply: { text: "Hi, I'm Moyai. Send me `link` to connect your Moyai account, then message me to start a task." },
  })
  // The platform can report the same install again.
  await hook({ from: "u1", install: "dm" })
  await hook({ room: "room-1", install: "room" })
  await hook({ from: "u1", install: "removed" })
  await settle()
  assert.equal(pager.sent.length, 1)
  // Another person's chat is welcomed separately.
  await hook({ from: "u2", install: "dm" })
  await until(() => pager.sent.length === 2, "the second welcome")
  assert.deepEqual(pager.sent[1].ref, dm("u2"))

  // A surface can opt out of the welcome.
  pager.welcome = () => undefined
  await hook({ from: "u3", install: "dm" })
  await settle()
  assert.equal(pager.sent.length, 2)
})

test("typing is only shown by surfaces whose definition asks for it", async t => {
  const { pager, hook, link, agent, turns } = harness(t, { ...pagerDefinition, capabilities: { ...pagerDefinition.capabilities, threadStatus: "none" } })
  await link("u1")
  await hook({ id: "m1", from: "u1", text: "task" })
  await until(() => turns.length === 1, "the turn")
  await agent(turns[0], "assistant_message", { text: "done" })
  await until(() => pager.texts().includes("done"), "the answer")
  assert.deepEqual(pager.typingShown, [])
})

test("links, conversations and delivery receipts are stored encrypted under keys that start with the surface ID", async t => {
  const { store, pager, hook, link, agent, turns } = harness(t)
  await link("u1")
  await hook({ id: "m1", from: "u1", text: "task" })
  await until(() => turns.length === 1, "the turn")
  await agent(turns[0], "assistant_message", { text: "done" })
  await until(() => pager.texts().includes("done"), "the answer")
  // These keys are what a running deployment already has in its database, so a
  // refactor that renames them silently unlinks everyone and forgets every chat.
  const keys = async (prefix: string) => (await store.listGatewayGrants(prefix)).map(grant => grant.key)
  assert.deepEqual(await keys("pager:sender:"), ["pager:sender:pager-bot:u1"])
  assert.deepEqual(await keys("pager:conversation:"), [`pager:conversation:pager-bot:u1:${devUser.id}:dm-u1`])
  assert.ok((await keys("pager:reply:pager-bot:")).some(key => key.startsWith("pager:reply:pager-bot:link-u1-")), "the link reply's receipt")
  assert.deepEqual((await keys(`pager:turn:${turns[0].runId}:`)).length, 1, "the final answer's receipt")
  // The values are sealed with the session secret, bound to their key.
  const raw = (await store.getGatewayGrant("pager:sender:pager-bot:u1"))!
  assert.doesNotMatch(raw, /user-dev/)
  const box = new SecretBox(config.sessionSecret)
  assert.equal(box.open<{ account: { userId: string } }>("pager:sender:pager-bot:u1", raw)?.account.userId, devUser.id)
  assert.equal(box.open("pager:sender:pager-bot:u2", raw), null)
  assert.equal(new SecretBox("another-session-secret-of-32-characters").open("pager:sender:pager-bot:u1", raw), null)
})

test("the registry lists surfaces in registration order, starts them, and routes web messages to the first that shares", async () => {
  const started: string[] = []
  const asked: string[] = []
  const share = { onQueued: async () => {}, publish: () => {} }
  const stub = (id: string, shares: boolean, readable = true) => ({
    id,
    start() { started.push(id) },
    close: async () => {},
    webMessage: async () => { asked.push(id); return shares ? share : undefined },
    sharesWebMessages: async () => readable,
  }) as unknown as AgentChatSurface
  const registry = new AgentChatRegistry()
  const session = { id: "s1", userId: "u1", teamId: null }
  assert.deepEqual(registry.list(), [])
  assert.equal(await registry.webMessage(session), undefined)
  const first = registry.register(stub("first", false))
  const second = registry.register(stub("second", true))
  const third = registry.register(stub("third", true, false))
  assert.deepEqual(registry.list(), [first, second, third])
  assert.equal(registry.get("second"), second)
  registry.start()
  assert.deepEqual(started, ["first", "second", "third"])

  assert.equal(await registry.webMessage(session), share)
  assert.deepEqual(asked, ["first", "second"], "surfaces after the one that shares are not asked")
  assert.equal(await registry.sharesWebMessages(second, session), true)
  assert.equal(await registry.sharesWebMessages(first, session), false)
  assert.equal(await registry.sharesWebMessages(third, session), false, "another surface holds this session's conversation")
})

test("deliverOnce checks authority before sending, and a failed check leaves the message free to send later", async () => {
  const store = new MemoryStore()
  const box = new SecretBox("agentchat delivery")
  const policy: AgentChatDeliveryPolicy = { name: "Pager", rejected: () => false }
  const order: string[] = []
  const send = async () => { order.push("send"); return { id: "m1" } }
  await assert.rejects(deliverOnce(policy, store, box, "k", { text: "hi" }, send, async () => { order.push("check"); throw new Error("withheld") }), /withheld/)
  assert.deepEqual(order, ["check"])
  assert.deepEqual(await deliverOnce(policy, store, box, "k", { text: "hi" }, send, async () => { order.push("check") }), { id: "m1" })
  assert.deepEqual(order, ["check", "check", "send"])
  // A replayed delivery returns its receipt without checking or sending again.
  assert.deepEqual(await deliverOnce(policy, store, box, "k", { text: "hi" }, send, async () => { order.push("check") }), { id: "m1" })
  assert.deepEqual(order, ["check", "check", "send"])
})

test("every built-in surface ID has a definition, and reply rules come only from the named surface", () => {
  assert.deepEqual([...chatSurfaceIds], ["slack", "teams"])
  assert.deepEqual(Object.keys(chatSurfaces).sort(), [...chatSurfaceIds].sort())
  for (const id of chatSurfaceIds) {
    assert.equal(chatSurfaces[id].id, id)
    assert.ok(chatSurfaces[id].displayName)
    for (const delivery of ["dm", "thread"] as const) {
      const rules = chatReplyStyle(id, { delivery })
      assert.deepEqual(rules, chatSurfaces[id].replyStyle({ delivery }))
      assert.ok(rules.length > 0 && rules.every(rule => typeof rule === "string" && rule.length > 0))
    }
  }
  assert.deepEqual(chatReplyStyle("pager", { delivery: "dm" }), [])
  assert.deepEqual(chatReplyStyle("web", { delivery: "thread" }), [])
})

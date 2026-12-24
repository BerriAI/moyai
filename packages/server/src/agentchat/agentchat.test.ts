import assert from "node:assert/strict"
import { test } from "node:test"
import { WebAPIPlatformError } from "@slack/web-api"
import { MemoryStore } from "../db/store.js"
import { SecretBox, WorkspaceError, workspaceDirection } from "../workspace/messages.js"
import { workspaceReply } from "../workspace/reply.js"
import Fastify from "fastify"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { registerAgentChatRoutes } from "../routes/agentchat.js"
import { slackDefinition } from "../slack/definition.js"
import { SlackWorkspace } from "../slack/workspace.js"
import { renderSlackCard, signInBlocks, slackBlocks } from "../slack/cards.js"
import { deliverOnce, DeliveryError, type AgentChatDeliveryPolicy } from "./delivery.js"
import { AgentChatRegistry } from "./registry.js"
import { AgentChatSurface } from "./surface.js"
import { isChatSurfaceId, type AgentChatReply, type ConversationRef, type InboundEvent, type RawRequest } from "./types.js"

const slackConfig = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})

const policy: AgentChatDeliveryPolicy = {
  name: "Chat",
  rejected: error => error instanceof Error && error.message === "rejected",
  rejection: error => error instanceof Error && error.message === "rejected" ? "Chat rejected this." : undefined,
}

test("deliverOnce sends once and replays the receipt for the same key and payload", async () => {
  const store = new MemoryStore()
  const box = new SecretBox("agentchat delivery")
  let sends = 0
  const send = async () => ({ id: `m${++sends}` })
  assert.deepEqual(await deliverOnce(policy, store, box, "k", { text: "hi" }, send), { id: "m1" })
  assert.deepEqual(await deliverOnce(policy, store, box, "k", { text: "hi" }, send), { id: "m1" })
  assert.equal(sends, 1)
  await assert.rejects(deliverOnce(policy, store, box, "k", { text: "other" }, send), /Chat request ID was reused/)
})

test("deliverOnce releases a rejected send but holds an uncertain one", async () => {
  const store = new MemoryStore()
  const box = new SecretBox("agentchat delivery")
  await assert.rejects(deliverOnce(policy, store, box, "rejected", {}, async () => { throw new Error("rejected") }),
    (error: unknown) => error instanceof DeliveryError && error.message === "Chat rejected this.")
  assert.deepEqual(await deliverOnce(policy, store, box, "rejected", {}, async () => ({ ok: true })), { ok: true })

  await assert.rejects(deliverOnce(policy, store, box, "uncertain", {}, async () => { throw new Error("timeout") }),
    (error: unknown) => error instanceof DeliveryError && error.statusCode === 409 && /Check Chat before sending again/.test(error.message))
  let retried = false
  await assert.rejects(deliverOnce(policy, store, box, "uncertain", {}, async () => { retried = true; return {} }), /unconfirmed/)
  assert.equal(retried, false)

  await assert.rejects(deliverOnce(policy, store, box, "forbidden", {}, async () => { throw new WorkspaceError("no", 403) }), /no/)
  assert.deepEqual(await deliverOnce(policy, store, box, "forbidden", {}, async () => ({ ok: 1 })), { ok: 1 })
})

test("the Slack card renderer matches the sign-in blocks the engine used to build", () => {
  const card = { kind: "signIn" as const, nonce: "n1", url: "https://moyai.test/#x", text: "Sign in please", label: "Sign in to Moyai" }
  assert.deepEqual(renderSlackCard(card), signInBlocks("n1", "https://moyai.test/#x", "Sign in please", "Sign in to Moyai"))
  assert.deepEqual(slackBlocks({ text: "fallback", card }), { text: "fallback", blocks: signInBlocks(card.nonce, card.url, card.text, card.label) })
  // Native blocks from a Slack command win over a card.
  const native = [{ type: "divider" }]
  assert.deepEqual(slackBlocks({ text: "t", blocks: native, card }), { text: "t", blocks: native })
  assert.deepEqual(slackBlocks("plain"), { text: "plain" })
})

test("SlackWorkspace fills in the AgentChat hooks with the same Slack calls as before", async () => {
  const posts: unknown[][] = []
  const updates: unknown[] = []
  const workspace = new SlackWorkspace(new MemoryStore(), slackConfig, {} as never, undefined, undefined, undefined, undefined,
    (async (...args: unknown[]) => { posts.push(args); return "171.5" }) as never)
  const ref = { surface: "slack" as const, installation: "T1", conversation: "C1", thread: "170.1", direct: false }
  await assert.rejects(workspace.sendReply(ref, { text: "hi" }), /Slack is disconnected/)
  Object.assign(workspace, {
    activeBotToken: async (installation: string) => installation === "T1" ? "xoxb-1" : null,
    botClient: async () => ({ chat: { update: async (args: unknown) => { updates.push(args); return { ok: true } } } }),
  })
  assert.deepEqual(await workspace.sendReply(ref, { text: "hi" }), { ref, messageId: "171.5" })
  assert.deepEqual(posts[0], ["xoxb-1", { channel: "C1", threadTs: "170.1", senderId: "" }, "hi", undefined, undefined])
  await workspace.editReply({ ref, messageId: "171.5" }, { text: "edited" })
  assert.deepEqual(updates, [{ channel: "C1", ts: "171.5", text: "edited", blocks: [] }])
  assert.equal(workspace.id, "slack")
  assert.equal(workspace.receivesWebhooks, false)
  await workspace.close()
})

test("Slack's rejection rules are unchanged", () => {
  const platform = (code: string) => Object.assign(Object.create(WebAPIPlatformError.prototype), { data: { error: code } })
  const workspace = new SlackWorkspace(new MemoryStore(), slackConfig, {} as never)
  assert.equal(workspace.isRejected(platform("channel_not_found")), true)
  assert.equal(workspace.isRejected(platform("internal_error")), false)
  assert.equal(workspace.isRejected(new Error("x")), false)
  assert.match(workspace.rejectionMessage(platform("msg_too_long"))!, /too long/)
  assert.equal(workspace.rejectionMessage(platform("missing_scope")), undefined)
})

/**
 * The smallest possible webhook surface: it fills in only the required hooks
 * and gets the shared chat loop, delivery and routes from AgentChatSurface.
 */
class EchoSurface extends AgentChatSurface {
  readonly installation = "echo-bot"
  readonly sent: { ref: ConversationRef; reply: AgentChatReply }[] = []

  constructor(store: MemoryStore) {
    super({ ...slackDefinition, id: "echo" as never, displayName: "Echo", replyStyle: () => [] }, store, slackConfig, {} as never)
  }

  async verifyRequest(request: RawRequest) {
    return request.headers.authorization === "Bearer echo"
  }

  async parseRequest(request: RawRequest): Promise<InboundEvent[]> {
    this.lastBody = request.body.toString()
    const body = JSON.parse(this.lastBody) as { id: string; from: string; text: string }
    const ref: ConversationRef = { surface: this.id, installation: this.installation, conversation: `dm-${body.from}`, direct: true }
    return [{ type: "message", message: {
      id: body.id, ref, sender: { id: body.from }, text: body.text, mentioned: false, intent: "dm", files: [], receivedAt: Date.now(),
    } }]
  }

  reject = 0
  lastBody: string | undefined
  // Off by default so tests can see a single rejection; one test turns it on.
  retryDelaysMs: readonly number[] = []

  remember(ref: ConversationRef, data: object) { return this.rememberConversation(ref, data) }
  /** Records a turn's owner the way the engine's onQueued callback does. */
  owned(runId: string, senderId: string, linkId: string) { this.owners.set(runId, { senderId, linkId }) }
  /** Stands in for a linked owner, for tests that are not about linking. */
  linkedOwner() {
    this.messages.linkedSender = async () => ({ linkId: "link-1" }) as never
  }
  notify(ref: ConversationRef, runId: string, notice: unknown) {
    return (this as unknown as { notifyTurn(...args: unknown[]): Promise<void> }).notifyTurn(ref, runId, notice)
  }
  recall(ref: ConversationRef) { return this.recallConversation(ref) }

  async sendReply(ref: ConversationRef, reply: AgentChatReply) {
    if (this.reject > 0 && this.reject--) throw new Error("rejected")
    this.sent.push({ ref, reply })
    return { ref, messageId: `m${this.sent.length}` }
  }

  isRejected(error: unknown) {
    return error instanceof Error && error.message === "rejected"
  }
}

test("a surface that fills in the hooks gets the shared webhook, linking and replies", async t => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const surfaces = new AgentChatRegistry()
  surfaces.register(echo)
  const app = Fastify()
  registerAgentChatRoutes(app, slackConfig as never, surfaces)
  t.after(async () => { await app.close(); await surfaces.close() })
  const post = (authorization: string, text: string, id: string) =>
    app.inject({ method: "POST", url: "/hooks/echo/messages", headers: { authorization }, payload: { id, from: "u1", text } })

  assert.equal((await post("Bearer nope", "link", "1")).statusCode, 401)
  assert.equal(echo.sent.length, 0)
  // The surface gets the bytes the platform sent, so it can check a signature over them.
  const raw = '{"id":"2",  "from":"u1","text":"link","n":12345678901234567890}'
  const accepted = await app.inject({
    method: "POST", url: "/hooks/echo/messages", headers: { authorization: "Bearer echo", "content-type": "application/json" }, payload: raw,
  })
  assert.equal(accepted.statusCode, 200)
  assert.equal(echo.lastBody, raw)
  assert.equal((await app.inject({
    method: "POST", url: "/hooks/echo/messages", headers: { authorization: "Bearer echo", "content-type": "application/json" }, payload: "[1]",
  })).statusCode, 400)
  for (let i = 0; i < 100 && !echo.sent.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(echo.sent.length, 1)
  assert.equal(echo.sent[0].ref.conversation, "dm-u1")
  assert.match(echo.sent[0].reply.text, /Settings → Connections → Your accounts → Echo\. Paste this private code within five minutes: `u1\.[0-9a-f]{32}`/)
  // The shared linking route binds the code to the signed-in Moyai user (dev auth here).
  const code = /`([^`]+)`/.exec(echo.sent[0].reply.text)![1]
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/integrations/echo" })).json(), { available: true, linked: false })
  assert.equal((await app.inject({ method: "POST", url: "/api/integrations/echo/link", payload: { code: "bad", allowTools: false } })).statusCode, 400)
  // One tools choice covers DMs and channels unless the client sends both, as Slack's web link does.
  const link = echo.messages.link.bind(echo.messages)
  const choices: unknown[][] = []
  echo.messages.link = (async (...args: Parameters<typeof link>) => { choices.push(args.slice(3)); return link(...args) }) as typeof link
  const linked = await app.inject({ method: "POST", url: "/api/integrations/echo/link", payload: { code, allowTools: false } })
  assert.deepEqual(choices, [[false, false]])
  assert.equal(linked.statusCode, 200, linked.body)
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/integrations/echo" })).json(), { available: true, linked: true })

  // A running turn's output posts while its owner stays linked, and stops once they unlink.
  const { run } = await echoTurn(store, "user-dev", "team-default")
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "dm-u1", direct: true }
  echo.owned(run.id, "u1", (await echo.messages.profileId("echo-bot", "u1"))!)
  await echo.notify(ref, run.id, { approvalId: "a1" })
  assert.equal(echo.sent.at(-1)?.reply.text, "An action needs the session owner's approval in Moyai.")
  assert.equal((await post("Bearer echo", "unlink", "3")).statusCode, 200)
  for (let i = 0; i < 100 && !/unlinked/.test(echo.sent.at(-1)!.reply.text); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(echo.sent.at(-1)?.reply.text, "Your Echo account is unlinked.")
  const before = echo.sent.length
  await assert.rejects(echo.notify(ref, run.id, "failed"), /no longer linked/)
  assert.equal(echo.sent.length, before)
})

test("reply instructions add surface rules only for that surface", () => {
  const base = { senderId: "U1", delivery: "thread", botUserId: "B1", channel: "C1", ts: "1.0" }
  const slack = workspaceReply({ ...base, kind: "slack" })!.instructions
  assert.match(slack, /Slack channel C1, threadTs 1.0, message ts 1.0\./)
  assert.match(slack, /Write like an engineer replying in Slack/)
  // A surface without its own rules gets only the shared instructions.
  const other = workspaceReply({ ...base, kind: "chat" })!.instructions
  assert.doesNotMatch(other, /Slack/)
  assert.ok(slack.startsWith(other.replace("Chat", "Slack")))
})

test("untagged thread replies default to silence, tagged ones do not", () => {
  const base = { kind: "slack", senderId: "U1", delivery: "thread", botUserId: "B1", channel: "C1", ts: "1.0" }
  const reply = workspaceReply({ ...base, intent: "reply" })!.instructions
  assert.match(reply, /U1 replied without mentioning you/)
  assert.match(reply, /When unsure, stay blank/)
  assert.doesNotMatch(reply, /addressed you directly/)
  // Staying quiet about a pending approval must not turn into acting without one.
  assert.doesNotMatch(reply, /never approves an action/)
  assert.match(workspaceReply({ ...base, intent: "reply", ownerId: "U2" })!.instructions, /U1 is not the session owner, so this message never approves an action/)
  // A message tagging a teammate and the bot is still for the bot, so it must not get the silence rule.
  const mention = workspaceReply(base)!.instructions
  assert.match(mention, /U1 addressed you directly\. Answer the part meant for you even if the message also tags other people/)
  assert.doesNotMatch(mention, /When unsure, stay blank/)
  assert.doesNotMatch(workspaceReply({ ...base, delivery: "dm" })!.instructions, /does not mention you/)
  // Replies steered into a running turn never get fresh instructions, so their label carries the signal.
  assert.match(workspaceDirection({ ...base, intent: "reply" }, "hi"), /^Slack reply \(does not mention you\) from U1/)
  assert.match(workspaceDirection(base, "hi"), /^Slack message from U1/)
})

test("the registry keeps one surface per ID and closes them all", async () => {
  const closed: string[] = []
  const host = (id: string) => ({ id, start() {}, close: async () => { closed.push(id) } }) as unknown as AgentChatSurface
  const registry = new AgentChatRegistry()
  registry.register(host("slack"))
  assert.throws(() => registry.register(host("slack")), /already registered/)
  registry.register(host("teams"))
  assert.equal(registry.get("slack")?.id, "slack")
  assert.equal(registry.get("discord"), undefined)
  await registry.close()
  assert.deepEqual(closed.sort(), ["slack", "teams"])
  assert.equal(isChatSurfaceId("slack"), true)
  assert.equal(isChatSurfaceId("web"), false)
})

async function echoTurn(store: MemoryStore, userId = "u1", teamId?: string) {
  const sessionId = "sess-echo"
  const now = new Date().toISOString()
  await store.createSession(SessionSchema.parse({
    id: sessionId, userId, ...(teamId && { teamId }), title: "Echo", harnessId: "test", modelId: "test", blueprintId: "test",
    lastActiveAt: now, createdAt: now, updatedAt: now,
  }))
  const run = RunSchema.parse({
    id: "run-echo", sessionId, operationKey: "op", status: "running", prompt: "do it", modelId: "m", harnessId: "codex",
    writerEpoch: 1, startedAt: new Date().toISOString(),
  })
  await store.createRun(run)
  return { sessionId, run }
}

test("the shared loop posts the opening, answers to steered directions and the final answer", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const { sessionId, run } = await echoTurn(store)
  echo.linkedOwner()
  echo.owned(run.id, "u1", "link-1")
  const event = (kind: string, payload: Record<string, unknown>) => store.appendEvent(sessionId, run.id, kind as never, payload)
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  const notify = (notice: "message" | "completed") => echo.notify(ref, run.id, notice)
  const texts = () => echo.sent.map(item => item.reply.text)

  // A tool lookup before the opening line does not suppress it.
  await event("tool_call", { name: "ToolSearch", callId: "t1" })
  await event("assistant_segment", { text: "On it." })
  await event("tool_call", { name: "Bash", callId: "t2" })
  await event("assistant_segment", { text: "Private progress." })
  // A rejected send is retried by the next notice.
  echo.reject = 1
  await assert.rejects(notify("message"), /rejected/)
  assert.deepEqual(texts(), [])
  await notify("message")
  assert.deepEqual(texts(), ["On it."])

  // An answer to a direction steered into the running turn is posted.
  await event("user_message", { text: "also check X", steered: true })
  await event("assistant_segment", { text: "Checked X too." })
  await notify("message")
  assert.deepEqual(texts(), ["On it.", "Checked X too."])

  // A failed earlier reply does not hold back the final answer.
  await event("user_message", { text: "and Y?", steered: true })
  await event("assistant_segment", { text: "Y is fine." })
  await event("assistant_segment", { text: "Done: here is the answer." })
  await event("assistant_message", { text: "Done: here is the answer." })
  echo.reject = 1
  await assert.rejects(notify("completed"), /rejected/)
  assert.deepEqual(texts(), ["On it.", "Checked X too.", "Done: here is the answer."])
  // Completion forgets the turn's owner; a test-only second completion records it again.
  echo.owned(run.id, "u1", "link-1")
  await notify("completed")
  assert.deepEqual(texts(), ["On it.", "Checked X too.", "Done: here is the answer.", "Y is fine."])
  await echo.close()
})

test("the shared loop posts a wait that came before a reply, even when both arrive in one pass", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const { sessionId, run } = await echoTurn(store)
  echo.linkedOwner()
  echo.owned(run.id, "u1", "link-1")
  const event = (kind: string, payload: Record<string, unknown>) => store.appendEvent(sessionId, run.id, kind as never, payload)
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  await event("tool_call", { name: "Bash", callId: "t1" })
  await event("status", { code: "long_wait", message: "Still installing." })
  await event("user_message", { text: "status?", steered: true })
  await event("assistant_segment", { text: "Almost done." })
  await echo.notify(ref, run.id, "message")
  assert.deepEqual(echo.sent.map(item => item.reply.text), ["Still installing.", "Almost done."])
  await echo.close()
})

test("a wait whose send failed is not posted after the reply it preceded", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const { sessionId, run } = await echoTurn(store)
  echo.linkedOwner()
  echo.owned(run.id, "u1", "link-1")
  const event = (kind: string, payload: Record<string, unknown>) => store.appendEvent(sessionId, run.id, kind as never, payload)
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  await event("tool_call", { name: "Bash", callId: "t1" })
  await event("status", { code: "long_wait", message: "Still installing." })
  await event("user_message", { text: "status?", steered: true })
  await event("assistant_segment", { text: "Almost done." })
  echo.reject = 1
  await assert.rejects(echo.notify(ref, run.id, "message"), /rejected/)
  await echo.notify(ref, run.id, "message")
  assert.deepEqual(echo.sent.map(item => item.reply.text), ["Almost done."])
  await echo.close()
})

test("a failed wait is not posted after any later reply", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const { sessionId, run } = await echoTurn(store)
  echo.linkedOwner()
  echo.owned(run.id, "u1", "link-1")
  const event = (kind: string, payload: Record<string, unknown>) => store.appendEvent(sessionId, run.id, kind as never, payload)
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  await event("tool_call", { name: "Bash", callId: "t1" })
  await event("status", { code: "long_wait", message: "Still installing." })
  await event("user_message", { text: "first?", steered: true })
  await event("assistant_segment", { text: "First answer." })
  await event("user_message", { text: "second?", steered: true })
  await event("assistant_segment", { text: "Second answer." })
  // The wait and the first answer are refused; only the second answer posts.
  echo.reject = 2
  await assert.rejects(echo.notify(ref, run.id, "message"), /rejected/)
  assert.deepEqual(echo.sent.map(item => item.reply.text), ["Second answer."])
  await echo.notify(ref, run.id, "message")
  assert.deepEqual(echo.sent.map(item => item.reply.text), ["Second answer.", "First answer."])
  await echo.close()
})

test("the shared loop reports a long tool wait until the chat gets a reply", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const { sessionId, run } = await echoTurn(store)
  echo.linkedOwner()
  echo.owned(run.id, "u1", "link-1")
  const event = (kind: string, payload: Record<string, unknown>) => store.appendEvent(sessionId, run.id, kind as never, payload)
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  const texts = () => echo.sent.map(item => item.reply.text)
  await event("tool_call", { name: "Bash", callId: "t1" })
  await event("status", { code: "long_wait", message: "Still running the test suite." })
  await echo.notify(ref, run.id, "message")
  assert.deepEqual(texts(), ["Still running the test suite."])
  // Once the chat has a reply, later waits stay in Moyai.
  await event("user_message", { text: "how far?", steered: true })
  await event("assistant_segment", { text: "Halfway." })
  await event("status", { code: "long_wait", message: "Still waiting." })
  await echo.notify(ref, run.id, "message")
  assert.deepEqual(texts(), ["Still running the test suite.", "Halfway."])
  await echo.close()
})

test("the shared sign-in route names the surface in its errors", async t => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  const surfaces = new AgentChatRegistry()
  surfaces.register(echo)
  const app = Fastify()
  registerAgentChatRoutes(app, slackConfig as never, surfaces)
  t.after(async () => { await app.close(); await surfaces.close() })
  for (const payload of [{}, { token: "not-a-real-token" }]) {
    const response = await app.inject({ method: "POST", url: "/api/integrations/echo/sign-in", payload })
    assert.equal(response.statusCode, 400)
    assert.match(response.body, /This Echo link is invalid or expired/)
  }
})

test("the shared loop retries a rejected final answer within its claim", async () => {
  const store = new MemoryStore()
  const echo = new EchoSurface(store)
  echo.retryDelaysMs = [0, 0]
  const { run } = await echoTurn(store)
  echo.linkedOwner()
  const ref: ConversationRef = { surface: echo.id, installation: "echo-bot", conversation: "c1", direct: true }
  const notify = (notice: string) => {
    echo.owned(run.id, "u1", "link-1")
    return echo.notify(ref, run.id, notice)
  }
  // A terminal notice gets no later notice, so it must retry by itself.
  echo.reject = 2
  await notify("failed")
  assert.equal(echo.sent.length, 1)
  // A transient failure checking the owner's link is retried, not treated as an unlink.
  let checks = 0
  echo.messages.linkedSender = async () => {
    if (checks++ === 0) throw new Error("gateway renewal failed")
    return { linkId: "link-1" } as never
  }
  await notify("timeout")
  assert.equal(echo.sent.length, 2)
  echo.linkedOwner()
  // It gives up after the configured retries, and leaves the claim released rather than unconfirmed.
  echo.reject = 3
  await assert.rejects(notify("interrupted"), /rejected/)
  await notify("interrupted")
  assert.equal(echo.sent.length, 3)
  await echo.close()
})

test("conversation data is read from the store, so another replica's update is seen", async () => {
  const store = new MemoryStore()
  const one = new EchoSurface(store)
  const two = new EchoSurface(store)
  const ref: ConversationRef = { surface: one.id, installation: "echo-bot", conversation: "c1", direct: true }
  await one.remember(ref, { serviceUrl: "https://a" })
  assert.deepEqual(await one.recall(ref), { serviceUrl: "https://a" })
  await two.remember(ref, { serviceUrl: "https://b" })
  assert.deepEqual(await one.recall(ref), { serviceUrl: "https://b" })
  await one.close()
  await two.close()
})

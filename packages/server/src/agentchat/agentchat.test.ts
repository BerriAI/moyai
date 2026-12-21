import assert from "node:assert/strict"
import { test } from "node:test"
import { WebAPIPlatformError } from "@slack/web-api"
import { MemoryStore } from "../db/store.js"
import { SecretBox, WorkspaceError } from "../workspace/messages.js"
import { workspaceReply } from "../workspace/reply.js"
import { SlackAdapter } from "../slack/adapter.js"
import { renderSlackCard, signInBlocks, slackBlocks } from "../slack/cards.js"
import { deliverOnce, DeliveryError } from "./delivery.js"
import { AgentChatRegistry } from "./registry.js"
import { isChatSurfaceId } from "./types.js"
import type { AgentChatDeliveryPolicy } from "./adapter.js"
import type { AgentChatHost } from "./host.js"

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

test("the Slack adapter posts to the conversation's thread and edits by ts", async () => {
  const posts: unknown[][] = []
  const updates: unknown[] = []
  const client = (token?: string) => ({ chat: { update: async (args: unknown) => { updates.push({ token, args }); return { ok: true } } } })
  const adapter = new SlackAdapter(async (...args) => { posts.push(args); return "171.5" }, client as never)
  const ref = { surface: "slack" as const, installation: "T1", conversation: "C1", thread: "170.1", direct: false }
  await assert.rejects(adapter.send(ref, { text: "hi" }), /Slack is disconnected/)
  adapter.connect(async installation => installation === "T1" ? "xoxb-1" : null)
  assert.deepEqual(await adapter.send(ref, { text: "hi" }), { ref, messageId: "171.5" })
  assert.deepEqual(posts[0], ["xoxb-1", { channel: "C1", threadTs: "170.1", senderId: "" }, "hi", undefined, undefined])
  await adapter.update({ ref, messageId: "171.5" }, { text: "edited" })
  assert.deepEqual(updates, [{ token: "xoxb-1", args: { channel: "C1", ts: "171.5", text: "edited", blocks: [] } }])
  assert.equal(adapter.mention({ id: "U1" }), "<@U1>")
  assert.equal(adapter.delivery.rejected(new Error("x")), false)
})

test("Slack's delivery policy keeps its rejection messages", () => {
  const platform = (code: string) => Object.assign(Object.create(WebAPIPlatformError.prototype), { data: { error: code } })
  const adapter = new SlackAdapter(async () => undefined)
  assert.equal(adapter.delivery.rejected(platform("channel_not_found")), true)
  assert.equal(adapter.delivery.rejected(platform("internal_error")), false)
  assert.match(adapter.delivery.rejection!(platform("msg_too_long"))!, /too long/)
  assert.equal(adapter.delivery.rejection!(platform("missing_scope")), undefined)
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

test("the registry keeps one host per surface and closes them all", async () => {
  const closed: string[] = []
  const host = (surface: string) => ({ surface, start() {}, close: async () => { closed.push(surface) } }) as unknown as AgentChatHost
  const registry = new AgentChatRegistry()
  registry.register(host("slack"))
  assert.throws(() => registry.register(host("slack")), /already registered/)
  registry.register(host("teams"))
  assert.equal(registry.get("slack")?.surface, "slack")
  assert.equal(registry.get("discord"), undefined)
  await registry.close()
  assert.deepEqual(closed.sort(), ["slack", "teams"])
  assert.equal(isChatSurfaceId("teams"), true)
  assert.equal(isChatSurfaceId("web"), false)
})

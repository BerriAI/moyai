import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox } from "../workspace/messages.js"
import { slackContinuation } from "./turn-watch.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long",
})
const box = new SecretBox(config.sessionSecret)
const installation = "inst-1"

async function fixture(channel: string, link: Record<string, unknown> | null, correction?: Partial<Record<string, string>>) {
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner", teamId: "team" })
  const linkId = randomUUID()
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "completed",
    prompt: "Check tomorrow", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  })
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "Check tomorrow",
    source: {
      kind: "slack", channel, senderId: "U2", linkId, delivery: channel.startsWith("D") ? "dm" : "thread",
      botUserId: "U1", ts: "1700.1", ...(channel.startsWith("D") ? {} : { threadTs: "1700.1" }),
    },
  })
  if (correction) await store.appendEvent(session.id, run.id, "user_message", {
    text: "Post to <#C5>", source: { kind: "slack", senderId: "U2", linkId, channel, threadTs: "1700.1", ...correction },
  })
  await store.updateGatewayGrant("slack:workspace", async () =>
    box.seal("slack:workspace", { installation, revision: "1", botToken: "bot-token", botUserId: "U1" }))
  if (link) {
    const key = `slack:sender:${installation}:U2`
    await store.updateGatewayGrant(key, async () => box.seal(key, { linkId, ...link }))
  }
  return slackContinuation(store, box, (await store.getSession(session.id))!, run.id, "Scheduled check")
}

test("a continuation carries the owner's current tool consent for its destination", async () => {
  const owner = { account: { userId: "owner", teamId: "team" } }
  const channelToolsOn = await fixture("C1", { ...owner, allowChannelTools: true })
  assert.equal(channelToolsOn?.ownerTools, true)
  const channelToolsOff = await fixture("C1", { ...owner, allowTools: true })
  assert.equal(channelToolsOff?.ownerTools, false)
  const dmToolsOn = await fixture("D1", { ...owner, allowTools: true })
  assert.equal(dmToolsOn?.ownerTools, true)
  const dmToolsOff = await fixture("D1", { ...owner, allowChannelTools: true })
  assert.equal(dmToolsOff?.ownerTools, false)
})

test("a relinked, missing or foreign Slack profile never carries tools into a wake", async () => {
  const missing = await fixture("C1", null)
  assert.ok(missing)
  assert.equal(missing.ownerTools, false)
  const relinked = await fixture("C1", { linkId: randomUUID(), account: { userId: "owner", teamId: "team" }, allowChannelTools: true })
  assert.equal(relinked?.ownerTools, false)
  const foreign = await fixture("C1", { account: { userId: "someone-else", teamId: "team" }, allowChannelTools: true })
  assert.equal(foreign?.ownerTools, false)
  const otherTeam = await fixture("C1", { account: { userId: "owner", teamId: "other" }, allowChannelTools: true })
  assert.equal(otherTeam?.ownerTools, false)
})

test("a correction can select recipients only for the same Slack owner and thread", async () => {
  const owner = { account: { userId: "owner", teamId: "team" }, allowChannelTools: true }
  const corrected = await fixture("C1", owner, { ts: "1700.2" })
  assert.equal(corrected?.ownerText, "Post to <#C5>")
  assert.equal(corrected?.message.source.ts, "1700.2")
  for (const change of [{ senderId: "U3" }, { channel: "C2" }, { threadTs: "1700.3" }, { linkId: "other" }]) {
    const wake = await fixture("C1", owner, change)
    assert.equal(wake?.ownerText, "Scheduled Slack task.")
  }
})

test("a wake's inherited owner request stays authorization evidence without replaying as its text", async () => {
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const { id } = await sessions.createSession({ userId: "owner", teamId: "team" })
  const source = { kind: "slack", channel: "C1", senderId: "U2", linkId: "link", threadTs: "1700.1", ts: "1700.2" }
  await store.appendEvent(id, "wake-run", "user_message", {
    text: "Scheduled for 2026-12-21T08:00:00Z\n\nCheck the deploy", authorizedText: "Post to <#C5>", source, automatic: true,
  })
  // Destination checks and chained wakes read the owner's request, not the wake prompt.
  assert.equal((await store.latestUserMessage(id, "wake-run"))?.text, "Post to <#C5>")
  // The transcript keeps the wake prompt, so the owner's old message is not shown as re-sent.
  const event = (await store.listEvents(id)).find(e => e.runId === "wake-run")
  assert.equal(event?.payload.text, "Scheduled for 2026-12-21T08:00:00Z\n\nCheck the deploy")
  await store.appendEvent(id, "live-run", "user_message", { text: "Post in <#C9>", source })
  assert.equal((await store.latestUserMessage(id, "live-run"))?.text, "Post in <#C9>")
})
